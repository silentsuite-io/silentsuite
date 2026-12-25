// SPDX-License-Identifier: AGPL-3.0-only
using System.Globalization;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;
using Microsoft.UI.Xaml.Input;
using Microsoft.UI.Xaml.Media;
using SilentSuite.Core;

namespace SilentSuite;

public sealed partial class CalendarSection : Section
{
    // All of the month and of the weeks at its ends, as the sidebar shows it.
    private DayEvents[] days = [];
    private DateOnly shownDay; // The one that `days` were read for.
    private SelectorBarItem shownView;
    private DateOnly day = Dates.Today; // The day the period on screen is around.
    private object? lastOpened; // The button the editor was opened from.
    private int latestRequest;

    internal CalendarSection(CoreClient core, MainPage page) : base(core, page)
    {
        InitializeComponent();
        Month.NewRequested += date => NewEvent(date.ToDateTime(new TimeOnly(9, 0)));
        Week.NewRequested += NewEvent;
        Views.SelectedItem = shownView = MonthItem;
        Views.SelectionChanged += (_, _) => GoTo(day);
        ShowTitle();
    }

    // Another day, other events or other calendars.
    internal event Action? Shown;

    internal DateOnly Day => day;

    internal DateOnly FirstDay => Dates.StartOfWeek(FirstOfMonth(day));

    private protected override Button New => NewButton;
    private protected override CoreChange CollectionsChange => CoreChange.Calendars;
    private protected override CoreChange ItemsChange => CoreChange.Events;

    private protected override async Task<ItemList[]> ReadCollections() =>
        [.. (await Core.Calendars()).Select(c => new ItemList(c.Id, c.Name, c.Color, c.CanWrite))];

    internal override async Task<EditorForm?> FormFor(WaitingChange change)
    {
        if (change.Content is not WaitingContent.ForEvent kept) return null;
        EventDetails? details = null;
        try
        {
            if (kept.OccurrenceId is { } id) details = await Core.EventDetails(id);
        }
        catch (CoreException.NotFound) when (kept.Draft is not null)
        {
            // It is gone, so this becomes a new event.
        }
        if (kept.Draft is not null && details is not null && MustMove(details.Draft.CalendarId, details.CanWrite)) details = null;
        var draft = kept.Draft ?? details!.Draft;
        // The draft of a single occurrence has the rule of its series, which must not start again.
        if (details is null && kept.Scope == EditScope.ThisOccurrence) draft = draft with { Repeat = new RepeatRule.Never() };
        // The occurrence and the draft fit this version. Without one the next save is a conflict.
        if (details is not null) details = details with { Revision = kept.Revision ?? "" };
        return new EventForm(Core, Collections, details, draft, kept.ScheduleReplaced);
    }

    private protected override async Task LoadItems()
    {
        var (request, wanted, view) = (++latestRequest, day, Views.SelectedItem);
        var answer = await Core.Days(FirstDay.ToCivil(), MonthView.DayCount, Dates.Zone);
        // The user may have gone on meanwhile.
        if (request != latestRequest) return;
        (days, shownDay, shownView) = (answer, wanted, view);
        ShowItems();
    }

    internal void GoTo(DateOnly newDay)
    {
        day = newDay;
        ShowTitle();
        Shown?.Invoke();
        Page.Try(LoadItems);
    }

    internal void GoToMonth(int direction) => GoTo(FirstOfMonth(day).AddMonths(direction));

    private static DateOnly FirstOfMonth(DateOnly day) => new(day.Year, day.Month, 1);

    // The colors of what is shown on a day, each once.
    internal Brush[] BrushesOf(DateOnly date)
    {
        var at = date.DayNumber - Dates.StartOfWeek(FirstOfMonth(shownDay)).DayNumber;
        if (at < 0 || at >= days.Length) return [];
        var brushes = Collections.Where(c => c.IsShown).ToDictionary(c => c.Id, c => (Brush)c.Brush);
        return [.. days[at].Occurrences.Select(item => brushes.GetValueOrDefault(item.CalendarId)).OfType<Brush>().Distinct()];
    }

    private void ShowTitle()
    {
        var culture = CultureInfo.CurrentCulture;
        var (start, end) = (Dates.StartOfWeek(day), Dates.StartOfWeek(day).AddDays(6));
        PeriodTitle.Text = Views.SelectedItem != WeekItem || start.Month == end.Month
            ? day.ToString("Y", culture)
            : $"{start.ToString("MMM yyyy", culture)} – {end.ToString("MMM yyyy", culture)}";
    }

    private void Step(int direction) => GoTo(
        Views.SelectedItem == WeekItem ? day.AddDays(7 * direction) : day.AddMonths(direction));

    internal override void ShowItems()
    {
        if (days.Length == 0) return;
        var focused = XamlRoot is null ? null : (FocusManager.GetFocusedElement(XamlRoot) as Button)?.Tag;
        var buttons = new EventButtons(
            Collections.Where(c => c.IsShown).ToDictionary(c => c.Id), OpenEvent, focused ?? lastOpened);
        if (!Page.IsEditing) lastOpened = null;

        var first = FirstOfMonth(shownDay);
        var from = Dates.StartOfWeek(first);
        Month.Visibility = VisibleIf(shownView == MonthItem);
        Week.Visibility = VisibleIf(shownView == WeekItem);
        Agenda.Visibility = VisibleIf(shownView == AgendaItem);
        if (shownView == MonthItem)
        {
            Month.Show(first, days, buttons);
        }
        else if (shownView == WeekItem)
        {
            var start = Dates.StartOfWeek(shownDay).DayNumber - from.DayNumber;
            Week.Show(days[start..(start + 7)], buttons);
        }
        else
        {
            var start = first.DayNumber - from.DayNumber;
            Agenda.Show(shownDay, days[start..(start + DateTime.DaysInMonth(first.Year, first.Month))], buttons);
        }
        Shown?.Invoke();
    }

    internal override void OnEditorClosed()
    {
        base.OnEditorClosed();
        ShowItems();
    }

    private void OpenEvent(Occurrence item) => Page.Try(() => Open(item.Id));

    internal override async Task Open(string id)
    {
        var details = await Core.EventDetails(id);
        if (Page.IsEditing) return;
        lastOpened = XamlRoot is null ? null : (FocusManager.GetFocusedElement(XamlRoot) as Button)?.Tag;
        Page.Edit(new EventForm(Core, Collections, details, details.Draft));
    }

    private void NewEvent(DateTime start)
    {
        var calendar = Collections.FirstOrDefault(c => c.CanWrite && c.IsShown)
            ?? Collections.FirstOrDefault(c => c.CanWrite);
        if (calendar is null || Page.IsEditing) return;
        Page.Edit(new EventForm(Core, Collections, null, new EventDraft(
            CalendarId: calendar.Id, Title: "", Location: "", Description: "",
            Span: new EventSpan.Timed(
                start.ToCivilTime(), start.AddHours(1).ToCivilTime(), Dates.Zone),
            Repeat: new RepeatRule.Never())));
    }

    // Keyboard shortcuts reach these also while the editor covers the calendar.
    private void OnPrevious(object sender, RoutedEventArgs e) => MainPage.Unless(Page.IsEditing, () => Step(-1));

    private void OnNext(object sender, RoutedEventArgs e) => MainPage.Unless(Page.IsEditing, () => Step(1));

    private void OnToday(object sender, RoutedEventArgs e) => MainPage.Unless(Page.IsEditing, () => GoTo(Dates.Today));

    private void OnNew(object sender, RoutedEventArgs e) => NewEvent(
        day == Dates.Today ? Dates.Now.Date.AddHours(Dates.Now.Hour + 1) : day.ToDateTime(new TimeOnly(9, 0)));

    // Tab goes to the view that is shown, not to the one that had the focus last.
    private void OnViewsFocus(UIElement sender, GettingFocusEventArgs e)
    {
        if (e.FocusState != FocusState.Keyboard || e.OldFocusedElement is SelectorBarItem) return;
        e.TrySetNewFocusedElement(Views.SelectedItem);
    }

    private void OnMonthKey(KeyboardAccelerator sender, KeyboardAcceleratorInvokedEventArgs e) => Select(MonthItem, e);

    private void OnWeekKey(KeyboardAccelerator sender, KeyboardAcceleratorInvokedEventArgs e) => Select(WeekItem, e);

    private void OnAgendaKey(KeyboardAccelerator sender, KeyboardAcceleratorInvokedEventArgs e) =>
        Select(AgendaItem, e);

    private void Select(SelectorBarItem view, KeyboardAcceleratorInvokedEventArgs e)
    {
        e.Handled = true;
        MainPage.Unless(Page.IsEditing, () => Views.SelectedItem = view);
    }
}

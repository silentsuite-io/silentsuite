// SPDX-License-Identifier: AGPL-3.0-only
using System.Globalization;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;
using Microsoft.UI.Xaml.Input;
using SilentSuite.Core;

namespace SilentSuite;

public sealed partial class CalendarSection : Section
{
    private DayEvents[] days = [];
    private DateOnly shownFrom; // The first of `days`.
    private DateOnly day = Dates.Today; // The day the period on screen is around.
    private object? lastOpened; // The button the editor was opened from.
    private int latestRequest;

    internal CalendarSection(CoreClient core, MainPage page) : base(core, page)
    {
        InitializeComponent();
        Month.NewRequested += date => NewEvent(date.ToDateTime(new TimeOnly(9, 0)));
        Week.NewRequested += NewEvent;
        Views.SelectedItem = MonthItem;
        Views.SelectionChanged += (_, _) => GoTo(day);
        ShowTitle();
    }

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
        var request = ++latestRequest;
        var first = new DateOnly(day.Year, day.Month, 1);
        var (from, count) = Views.SelectedItem == WeekItem ? (Dates.StartOfWeek(day), 7)
            : Views.SelectedItem == AgendaItem ? (first, DateTime.DaysInMonth(day.Year, day.Month))
            : (Dates.StartOfWeek(first), MonthView.DayCount);
        var answer = await Core.Days(from.ToCivil(), count, SilentsuiteCoreMethods.DeviceZone());
        // The user may have gone on meanwhile.
        if (request != latestRequest) return;
        (days, shownFrom) = (answer, from);
        ShowItems();
    }

    private void GoTo(DateOnly newDay)
    {
        day = newDay;
        ShowTitle();
        Page.Try(LoadItems);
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

        Month.Visibility = VisibleIf(days.Length == MonthView.DayCount);
        Week.Visibility = VisibleIf(days.Length == 7);
        Agenda.Visibility = VisibleIf(days.Length is not MonthView.DayCount and not 7);
        if (Month.Visibility == Visibility.Visible)
        {
            // The first whole week belongs to the month on screen.
            var inMonth = shownFrom.AddDays(7);
            Month.Show(new DateOnly(inMonth.Year, inMonth.Month, 1), days, buttons);
        }
        else if (Week.Visibility == Visibility.Visible)
        {
            Week.Show(days, buttons);
        }
        else
        {
            Agenda.Show(day, days, buttons);
        }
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
                start.ToCivilTime(), start.AddHours(1).ToCivilTime(), SilentsuiteCoreMethods.DeviceZone()),
            Repeat: new RepeatRule.Never())));
    }

    // Keyboard shortcuts reach these also while the editor covers the calendar.
    private void OnPrevious(object sender, RoutedEventArgs e) => MainPage.Unless(Page.IsEditing, () => Step(-1));

    private void OnNext(object sender, RoutedEventArgs e) => MainPage.Unless(Page.IsEditing, () => Step(1));

    private void OnToday(object sender, RoutedEventArgs e) => MainPage.Unless(Page.IsEditing, () => GoTo(Dates.Today));

    private void OnNew(object sender, RoutedEventArgs e) => NewEvent(
        day == Dates.Today ? DateTime.Today.AddHours(DateTime.Now.Hour + 1) : day.ToDateTime(new TimeOnly(9, 0)));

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

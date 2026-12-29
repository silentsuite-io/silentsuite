// SPDX-License-Identifier: AGPL-3.0-only
using System.Globalization;
using Microsoft.UI.Text;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Automation;
using Microsoft.UI.Xaml.Controls;
using Microsoft.UI.Xaml.Controls.Primitives;
using SilentSuite.Core;
using Windows.System;

namespace SilentSuite;

public sealed partial class EventForm : EditorForm
{
    private const int Never = 0;
    private const int Custom = 5;

    private readonly CoreClient core;
    private readonly Collection[] collections;
    private readonly EventDetails? opened; // Null for a new event.
    private readonly EventDraft original; // What is stored. For a new event, what it started with.
    private readonly EventDraft shown; // What the fields started with.
    private readonly TextField title;
    private readonly TextField location;
    private readonly TextField description;
    private readonly MomentField start;
    private readonly MomentField end;
    private readonly Dictionary<Weekday, ToggleButton> weekdays = [];
    private RepeatEnd.OnDate? storedEnd;
    private DateTimeOffset? untilShown;
    private bool repeatExpanded;
    private DateTime lastStart;
    internal override LabelEditor LabelInput => LabelChips;
    private readonly bool keptDraft;
    private readonly bool connected;
    private bool restoreMidnight;
    internal static readonly (string Value, string Label)[] ReminderOptions =
    [
        ("none", "None"), ("5", "5 minutes before"), ("15", "15 minutes before"),
        ("30", "30 minutes before"), ("60", "1 hour before"), ("1440", "1 day before"),
    ];
    private readonly ReminderDraft reminders;

    // `draft` is not what is stored if it comes from a change that was not saved.
    // A schedule reset can also mean the core kept the server’s conflicting alarm rows.
    internal EventForm(
        CoreClient core, Collection[] collections, EventDetails? opened, EventDraft draft, bool scheduleReplaced = false, bool keptDraft = false)
    {
        this.core = core;
        this.collections = collections;
        this.opened = opened;
        original = opened?.Draft ?? draft;
        connected = collections.Any(c => c.Id == original.CalendarId && c.Provider is not null);
        shown = draft;
        this.keptDraft = keptDraft;
        InitializeComponent();

        LabelChips.Fill(draft.Labels ?? original.Labels ?? [], CanWrite);
        title = new TextField(TitleBox, draft.Title);
        TitleBox.TextChanged += (_, _) => SaveStateChanged?.Invoke();
        location = new TextField(LocationBox, draft.Location);
        description = new TextField(DescriptionBox, draft.Description);

        FillCalendars(original.CalendarId);

        if (draft.Span is EventSpan.Timed timed)
        {
            start = new MomentField(StartDate, StartTime, timed.Start);
            end = new MomentField(EndDate, EndTime, timed.End);
            eventZone = timed.Zone;
        }
        else
        {
            var days = (EventSpan.AllDay)draft.Span;
            start = new MomentField(StartDate, StartTime, days.FirstDay.ToDate().ToDateTime(new(9, 0)).ToCivilTime());
            end = new MomentField(EndDate, EndTime, days.LastDay.ToDate().ToDateTime(new(10, 0)).ToCivilTime());
            AllDayBox.IsChecked = true;
        }
        ShowZone();
        Loaded += LoadZones;
        if (scheduleReplaced)
        {
            ReplacedText.Visibility = Visibility.Visible;
            AutomationProperties.GetDescribedBy(StartDate).Add(ReplacedText);
            AutomationProperties.GetDescribedBy(TitleBox).Add(ReplacedText);
        }
        lastStart = start.Value.ToDateTime();
        FillRepeat(draft.Repeat);
        reminders = new ReminderDraft(draft.Reminders ?? original.Reminders, IsAllDay);
        ShowReminders();

        if (!CanWrite) MakeReadOnly();

        AllDayBox.Checked += (_, _) => OnAllDayChanged();
        AllDayBox.Unchecked += (_, _) => OnAllDayChanged();
        RepeatBox.SelectionChanged += (_, _) => ShowFields();
        IntervalBox.ValueChanged += (_, _) => ShowInterval();
        var choices = new[] { EndsNever, EndsAfter, EndsOn };
        foreach (var choice in choices)
        {
            choice.Checked += (_, _) => ShowEnd(choice);
            // Keep arrow navigation within the radios, past the intervening number and date fields.
            choice.PreviewKeyDown += (_, e) =>
            {
                if (e.Key is not (VirtualKey.Up or VirtualKey.Down)) return;
                e.Handled = true;
                var step = e.Key == VirtualKey.Up ? -1 : 1;
                var next = choices[(Array.IndexOf(choices, choice) + step + choices.Length) % choices.Length];
                next.IsChecked = true;
                next.Focus(FocusState.Keyboard);
            };
        }
        StartDate.DateChanged += (_, _) => OnStartChanged();
        StartTime.SelectedTimeChanged += (_, _) => OnStartChanged();
        ShowFields();
    }

    internal void ShowBirthday(MainPage page, bool visible, Action open)
    {
        BirthdayHint.Text = page.Translate("This birthday comes from your contacts. Edit the contact to change it.");
        OpenBirthdayContact.Content = page.Translate(visible ? "Open contact" : "Open Contacts");
        OpenBirthdayContact.Click += (_, _) =>
        {
            if (IsLoaded && !Moving && !ZoneOpen && (!CanWrite || !HasChanges(false))) open();
        };
        BirthdayLink.Visibility = Visibility.Visible;
    }

    internal void ShowSchedule(Action<string> show)
    {
        void Update()
        {
            var first = start.Value;
            var last = end.Value;
            var day = Dates.Date(first.Date.ToDate(), "ddd, MMM d, yyyy");
            var until = first.Date == last.Date ? "" : Dates.Date(last.Date.ToDate(), "ddd, MMM d, yyyy");
            if (IsAllDay) show(until.Length == 0 ? day : $"{day} – {until}");
            else show($"{day}, {Dates.Time(first)} – {(until.Length == 0 ? "" : until + ", ")}{Dates.Time(last)}");
        }
        StartDate.DateChanged += (_, _) => Update();
        EndDate.DateChanged += (_, _) => Update();
        StartTime.SelectedTimeChanged += (_, _) => Update();
        EndTime.SelectedTimeChanged += (_, _) => Update();
        AllDayBox.Checked += (_, _) => Update();
        AllDayBox.Unchecked += (_, _) => Update();
        Update();
    }

    internal override string Kind => "event";
    internal override bool IsNew => opened is null;
    internal override bool CanWrite => !connected && (opened?.CanWrite ?? true);
    internal override string? Revision => opened?.Revision;
    internal bool HasTitle => !string.IsNullOrWhiteSpace(title.Value);
    internal override Control FirstField => TitleBox;

    private bool IsAllDay => AllDayBox.IsChecked == true;
    private Weekday StartWeekday => start.Value.Date.ToDate().DayOfWeek.ToWeekday();
    private string CalendarId => selectedCalendar ?? CollectionField.Id ?? original.CalendarId;

    private Weekday OriginalWeekday => WeekdayOf(original.Span);

    private static Weekday WeekdayOf(EventSpan span)
    {
        var day = span is EventSpan.Timed timed ? timed.Start.Date : ((EventSpan.AllDay)span).FirstDay;
        return day.ToDate().DayOfWeek.ToWeekday();
    }

    private void FillRepeat(RepeatRule rule)
    {
        RepeatBox.ItemsSource = rule is RepeatRule.Custom
            ? new[] { "Does not repeat", "Daily", "Weekly", "Monthly", "Yearly", "Custom" }
            : new[] { "Does not repeat", "Daily", "Weekly", "Monthly", "Yearly" };

        var names = CultureInfo.CurrentCulture.DateTimeFormat;
        for (var i = 0; i < 7; i++)
        {
            var day = (DayOfWeek)(((int)Dates.FirstDay + i) % 7);
            var button = new ToggleButton { Content = names.GetAbbreviatedDayName(day) };
            AutomationProperties.SetName(button, names.GetDayName(day));
            weekdays[day.ToWeekday()] = button;
            WeekdayButtons.Children.Add(button);
        }

        var every = rule as RepeatRule.Every;
        var pattern = rule as RepeatRule.Pattern;
        var frequency = every?.Frequency ?? pattern?.Frequency;
        RepeatBox.SelectedIndex = rule is RepeatRule.Custom ? Custom
            : frequency is { } selected ? 1 + (int)selected : Never;
        IntervalBox.Value = every?.Interval ?? pattern?.Interval ?? 1;
        foreach (var day in every is { Weekdays.Length: > 0 } ? every.Weekdays : [WeekdayOf(shown.Span)])
        {
            weekdays[day].IsChecked = true;
        }
        var ends = every?.Ends ?? pattern?.Ends;
        var choice = ends switch
        {
            RepeatEnd.AfterCount => EndsAfter,
            RepeatEnd.OnDate => EndsOn,
            _ => EndsNever,
        };
        choice.IsChecked = true;
        CountBox.Value = (ends as RepeatEnd.AfterCount)?.Count ?? 10;
        storedEnd = ends as RepeatEnd.OnDate;
        UntilDate.Date = MomentField.ToPicker(storedEnd?.LastDay.ToDate() ?? start.Value.Date.ToDate().AddMonths(1));
        untilShown = UntilDate.Date;
        MomentField.KeepDate(UntilDate);
        ShowEnd(choice);
    }

    private void OnRepeatToggle(object sender, RoutedEventArgs e)
    {
        // An automation invocation can collapse the fields while a number still has focus.
        if (repeatExpanded) RepeatToggle.Focus(FocusState.Programmatic);
        repeatExpanded = !repeatExpanded;
        ShowFields();
    }

    // Only the stored rule owns day selectors the editor cannot describe.
    private RepeatRule.Pattern? StoredPattern =>
        opened?.Draft.Repeat is RepeatRule.Pattern pattern && RepeatBox.SelectedIndex == 1 + (int)pattern.Frequency
            ? pattern : null;

    private void ShowFields()
    {
        StartTime.Visibility = EndTime.Visibility = ZoneRow.Visibility = VisibleIf(!IsAllDay);
        var adjustable = RepeatBox.SelectedIndex is > Never and < Custom;
        if (!adjustable) repeatExpanded = false;
        RepeatToggle.Visibility = VisibleIf(adjustable);
        RepeatToggle.Content = repeatExpanded ? "Simple" : "Custom";
        AutomationProperties.SetHelpText(RepeatToggle, repeatExpanded ? "Hide repeat options" : "Show repeat options");
        RepeatFields.Visibility = VisibleIf(repeatExpanded);
        PatternNote.Visibility = VisibleIf(StoredPattern is not null);
        WeekdayButtons.Visibility = VisibleIf(StoredPattern is null && RepeatBox.SelectedIndex == 1 + (int)RepeatFrequency.Weekly);
        ShowInterval();
    }

    private void ShowInterval()
    {
        var unit = RepeatBox.SelectedIndex switch
        {
            1 => "day",
            2 => "week",
            3 => "month",
            _ => "year",
        };
        IntervalUnit.Text = IntervalBox.Value == 1 ? unit : unit + "s";
        AutomationProperties.SetName(IntervalBox, $"Repeat interval in {unit}s");
    }

    private void ShowEnd(RadioButton choice)
    {
        CountBox.IsEnabled = CanWrite && choice == EndsAfter;
        UntilDate.IsEnabled = CanWrite && choice == EndsOn;
    }

    // Text can still be selected and copied.
    private void MakeReadOnly()
    {
        TitleBox.IsReadOnly = LocationBox.IsReadOnly = DescriptionBox.IsReadOnly = true;
        foreach (var control in new Control[]
        {
            AllDayBox, StartDate, StartTime, EndDate, EndTime, RepeatBox, IntervalBox,
            EndsNever, EndsAfter, EndsOn,
        })
        {
            control.IsEnabled = false;
        }
        foreach (var button in weekdays.Values) button.IsEnabled = false;
    }

    private void OnAllDayChanged()
    {
        if (reminders.AllDay == IsAllDay) return;
        if (!reminders.Switch(IsAllDay))
        {
            AllDayBox.IsChecked = reminders.AllDay;
            ReminderError.Text = MinuteError;
            ReminderError.Visibility = Visibility.Visible;
            return;
        }
        ShowReminders();
        var current = end.Value.ToDateTime();
        var next = Dates.ToggleAllDayEnd(start.Value.ToDateTime(), current, IsAllDay, ref restoreMidnight);
        if (next != current) end.Move(next - current);
        ShowFields();
    }

    // The end keeps its distance from the start, and so does the weekday of a weekly event.
    private void OnStartChanged()
    {
        var now = start.Value.ToDateTime();
        if (now == lastStart) return;
        var before = lastStart.DayOfWeek.ToWeekday();
        end.Move(Dates.StartDelta(lastStart, now, IsAllDay));
        lastStart = now;
        if (CheckedWeekdays() is [var only] && only == before)
        {
            weekdays[before].IsChecked = false;
            weekdays[StartWeekday].IsChecked = true;
        }
    }

    private Weekday[] CheckedWeekdays() =>
        [.. weekdays.Where(d => d.Value.IsChecked == true).Select(d => d.Key).Order()];

    private EventSpan ReadSpan()
    {
        if (IsAllDay) return new EventSpan.AllDay(start.Value.Date, end.Value.Date);
        return new EventSpan.Timed(start.Value, end.Value, eventZone);
    }

    private bool EndsBeforeStart => IsAllDay
        ? end.Value.Date.ToDate() < start.Value.Date.ToDate()
        : end.Value.ToDateTime() < start.Value.ToDateTime();

    private RepeatRule ReadRepeat()
    {
        if (RepeatBox.SelectedIndex == Never) return new RepeatRule.Never();
        if (RepeatBox.SelectedIndex == Custom) return new RepeatRule.Custom();
        var frequency = (RepeatFrequency)(RepeatBox.SelectedIndex - 1);
        var interval = NumberField.Read(IntervalBox);
        RepeatEnd ends = new RepeatEnd.Forever();
        if (EndsAfter.IsChecked == true) ends = new RepeatEnd.AfterCount(NumberField.Read(CountBox));
        else if (EndsOn.IsChecked == true)
        {
            // The picker can clamp a distant date. Let the core preserve the stored cutoff time.
            if (storedEnd is not null && UntilDate.Date == untilShown) ends = storedEnd;
            else if (UntilDate.Date is { } until) ends = new RepeatEnd.OnDate(MomentField.FromPicker(until).ToCivil());
        }
        if (StoredPattern is { } kept) return kept with { Interval = interval, Ends = ends };
        return new RepeatRule.Every(frequency, interval, frequency == RepeatFrequency.Weekly ? ReadWeekdays() : [], ends);
    }

    // The core compares the weekdays with the stored ones, to tell whether the user changed them. So
    // the same days go back in the order they came in.
    private Weekday[] ReadWeekdays()
    {
        var days = CheckedWeekdays();
        return original.Repeat is RepeatRule.Every { Weekdays: { Length: > 0 } stored } && days.SequenceEqual(stored.Order())
            ? stored : days;
    }

    private bool RepeatChanged => !HasRepeatOf(original);

    private bool HasRepeatOf(EventDraft draft) =>
        Same(draft.Repeat, WeekdayOf(draft.Span), ReadRepeat(), StartWeekday);

    // Generated records compare their lists by reference. A weekly rule on the start's own weekday
    // is the same as one without weekdays.
    private static bool Same(RepeatRule one, Weekday oneStart, RepeatRule other, Weekday otherStart)
    {
        if (one is not RepeatRule.Every a || other is not RepeatRule.Every b) return one == other;
        return a.Frequency == b.Frequency && a.Interval == b.Interval && a.Ends == b.Ends
            && Days(a, oneStart).SequenceEqual(Days(b, otherStart));

        static Weekday[] Days(RepeatRule.Every rule, Weekday start) =>
            rule.Weekdays is [var only] && only == start ? [] : [.. rule.Weekdays.Order()];
    }

    private EventDraft Read(EditScope scope)
    {
        // An untouched rule goes back as it came. One occurrence has no rule or calendar of its own.
        var keepRule = scope == EditScope.ThisOccurrence || (!RepeatChanged && StartWeekday == OriginalWeekday);
        return new EventDraft(
            CalendarId: scope == EditScope.ThisOccurrence ? original.CalendarId : CalendarId,
            Title: title.Value,
            Location: location.Value,
            Description: description.Value,
            Span: ReadSpan(),
            Repeat: keepRule ? original.Repeat : ReadRepeat(),
            Labels: LabelData.EventChange(original.Labels, shown.Labels, LabelChips.Value, keptDraft),
            Reminders: reminders.Read(keptDraft ? shown.Reminders is not null : IsNew));
    }

    internal override bool HasChanges(bool isKept)
    {
        var safe = isKept ? shown : original;
        return !reminders.Matches(safe.Reminders ?? original.Reminders) || !HasRepeatOf(safe)
            || !LabelChips.Value.SequenceEqual(safe.Labels ?? original.Labels ?? [])
            || Read(EditScope.AllOccurrences) with { Repeat = safe.Repeat, Labels = safe.Labels, Reminders = safe.Reminders } != safe;
    }

    internal override string? Mistake => EndsBeforeStart ? "The end is before the start."
        : !reminders.Valid ? MinuteError : null;

    internal override string InvalidText => opened?.Repeats == true && !reminders.Matches(original.Reminders)
        ? "Check the repeat dates and reminders. To edit reminders for all events, open an unchanged occurrence."
        : "With this last day, the event never takes place.";

    // Kept changes are never a starting point for a new cut.
    private MainPage? Owner { get; set; }
    internal bool Splitting { get; private set; }

    private bool CanSplit => !keptDraft && opened is { CanWrite: true, FutureChanges: not null }
        && Owner?.CanChangeOccurrence(opened) == true;

    internal override void Save(Button at, Action<Func<string?, Task<SaveResult>>> submit)
    {
        if (opened is null)
        {
            var draft = Read(EditScope.AllOccurrences);
            submit(replaces => core.CreateEvent(draft, replaces));
        }
        else if (opened.Repeats && !Moving)
        {
            var canBeThis = !RepeatChanged;
            AskScope(at, deleting: false, canBeThis, Update);
        }
        else
        {
            Update(EditScope.AllOccurrences);
        }

        async void Update(EditScope scope)
        {
            var current = opened!;
            var draft = Read(scope);
            var future = scope == EditScope.ThisAndFuture;
            var session = Owner?.TaskSession;
            if (current.Repeats && scope != EditScope.ThisOccurrence)
            {
                if (original.Repeat is RepeatRule.Pattern && draft.Repeat is RepeatRule.Every)
                {
                    if (!await Messages.Confirm(XamlRoot, "Replace the original repeat days?",
                        future ? "Changing the frequency removes the original day pattern from this and all future events."
                            : "Changing the frequency removes the original day pattern from the whole series.",
                        "Replace repeat days")) return;
                }
                if (draft.Repeat is RepeatRule.Never)
                {
                    if (!await Messages.Confirm(XamlRoot, "Stop repeating?",
                        (original.Repeat is RepeatRule.Pattern ? "The original repeat days are removed. " : "") +
                        (future ? "This event stays. All later dates are deleted. Earlier dates stay unchanged."
                            : "Only the first event in the series remains. All later dates and all individual edits are deleted."),
                        "Stop repeating")) return;
                }
                else if ((draft.Span is EventSpan.AllDay) != (original.Span is EventSpan.AllDay))
                {
                    if (!await Messages.Confirm(XamlRoot, future ? "Change this and all future events?" : "Change all events?",
                        future ? "This changes the schedule from this event onward. Earlier dates stay unchanged."
                            : "Saving all events removes changes you made to individual dates.",
                        future ? "Save this and future events" : "Save all events")) return;
                }
            }
            if (!IsLoaded || !CanWrite || session != Owner?.TaskSession || (future && !CanSplit)) return;
            if (draft.CalendarId != original.CalendarId)
            {
                if (scope == EditScope.AllOccurrences) ConfirmMove(at, draft);
                return;
            }
            Splitting = future;
            submit(replaces => core.UpdateEvent(current.OccurrenceId, current.Revision, draft, scope, replaces));
        }
    }

    internal override void Delete(Button at, Action<Func<string?, Task<SaveResult>>> submit)
    {
        if (Moving) return;
        if (opened!.Repeats) AskScope(at, deleting: true, canBeThis: true, Delete);
        else ConfirmDelete(at, () => Delete(EditScope.AllOccurrences));

        async void Delete(EditScope scope)
        {
            var future = scope == EditScope.ThisAndFuture;
            var session = Owner?.TaskSession;
            if (future && opened!.FutureChanges is { } count && count > 0)
            {
                var warning = count == 1 ? "1 individually changed event will also be deleted."
                    : $"{count} individually changed events will also be deleted.";
                if (!await Messages.Confirm(XamlRoot, "Delete this and all future events?",
                    warning + " Earlier events stay unchanged.", "Delete future events"))
                {
                    if (at.IsLoaded) at.Focus(FocusState.Keyboard);
                    return;
                }
            }
            if (!IsLoaded || !CanWrite || session != Owner?.TaskSession || (future && !CanSplit)) return;
            Splitting = future;
            submit(replaces => core.DeleteEvent(opened!.OccurrenceId, opened.Revision, scope, replaces));
        }
    }

    internal override async Task<StoredItem> ReadStored()
    {
        var stored = await core.EventDetails(opened!.OccurrenceId);
        return new StoredItem(
            stored.Revision, stored.CanWrite, () => new EventForm(core, collections, stored, stored.Draft));
    }

    private async void AskScope(Button at, bool deleting, bool canBeThis, Action<EditScope> then)
    {
        if (Messages.IsAsking || !CanWrite) return;
        var session = Owner?.TaskSession;
        using var dismiss = new CancellationTokenSource();
        EditScope? selected = null;
        var choices = new StackPanel { Spacing = 8 };
        choices.Children.Add(new TextBlock
        {
            Text = deleting ? "This is a recurring event. Choose how broadly to delete it."
                : "This is a recurring event. Choose how broadly to edit it.",
            TextWrapping = TextWrapping.Wrap, Margin = new Thickness(0, 4, 0, 8),
        });
        var rule = (Style)Resources["ScopeRule"];
        choices.Children.Add(new Border { Style = rule, Margin = new Thickness(0, 0, 0, 8) });
        Add(EditScope.ThisOccurrence, "This event",
            deleting ? "Only remove this single occurrence" : "Only modify this single occurrence");
        if (CanSplit)
            Add(EditScope.ThisAndFuture, "This and all future events",
                deleting ? "Remove this and all future occurrences" : "Modify this and all future occurrences");
        Add(EditScope.AllOccurrences, "All events",
            deleting ? "Permanently delete all occurrences" : "Modify every occurrence of this event");

        choices.Children.Add(new Border { Style = rule, Margin = new Thickness(0, 8, 0, 0) });
        Unloaded += Dismiss;
        try
        {
            await Messages.PickScope(XamlRoot, deleting ? "Delete recurring event" : "Edit recurring event",
                choices, dismiss.Token);
        }
        finally
        {
            Unloaded -= Dismiss;
        }
        if (!IsLoaded || !at.IsLoaded || session != Owner?.TaskSession) return;
        at.Focus(FocusState.Keyboard);
        if (selected is { } scope && at.IsEnabled && (scope != EditScope.ThisAndFuture || CanSplit)) then(scope);

        void Dismiss(object sender, RoutedEventArgs args) => dismiss.Cancel();

        void Add(EditScope value, string name, string detail)
        {
            var label = new StackPanel { Spacing = 2 };
            label.Children.Add(new TextBlock { Text = name, FontWeight = FontWeights.SemiBold, TextWrapping = TextWrapping.Wrap });
            label.Children.Add(new TextBlock { Text = detail, Style = (Style)Resources["ScopeDetail"] });
            var button = new Button
            {
                Content = label,
                Style = (Style)Resources[deleting && value == EditScope.AllOccurrences ? "DeleteSeries" : "ScopeChoice"],
                IsEnabled = canBeThis || value != EditScope.ThisOccurrence,
            };
            AutomationProperties.SetName(button, name);
            AutomationProperties.SetHelpText(button, detail);
            button.Click += (_, _) =>
            {
                if (dismiss.IsCancellationRequested) return;
                selected = value;
                dismiss.Cancel();
            };
            choices.Children.Add(button);
        }
    }
}

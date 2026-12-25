// SPDX-License-Identifier: AGPL-3.0-only
using System.Globalization;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Automation;
using Microsoft.UI.Xaml.Controls;
using Microsoft.UI.Xaml.Controls.Primitives;
using SilentSuite.Core;

namespace SilentSuite;

public sealed partial class EventForm : EditorForm
{
    private const int Never = 0;
    private const int Custom = 5;

    private readonly CoreClient core;
    private readonly CalendarItem[] calendars;
    private readonly EventDetails? opened; // Null for a new event.
    private readonly EventDraft original; // What is stored. For a new event, what it started with.
    private readonly EventDraft shown; // What the fields started with.
    private readonly TextField title;
    private readonly TextField location;
    private readonly TextField description;
    private readonly MomentField start;
    private readonly MomentField end;
    private readonly Dictionary<Weekday, ToggleButton> weekdays = [];
    private DateTimeOffset? untilShown;
    private DateTime lastStart;

    // `draft` is not what is stored if it comes from a change that was not saved.
    internal EventForm(CoreClient core, CalendarItem[] calendars, EventDetails? opened, EventDraft draft)
    {
        this.core = core;
        this.calendars = calendars;
        this.opened = opened;
        original = opened?.Draft ?? draft;
        shown = draft;
        InitializeComponent();

        title = new TextField(TitleBox, draft.Title);
        location = new TextField(LocationBox, draft.Location);
        description = new TextField(DescriptionBox, draft.Description);

        var choices = calendars.Where(c => opened is null ? c.CanWrite : c.Id == draft.CalendarId).ToArray();
        CalendarBox.ItemsSource = choices;
        CalendarBox.SelectedItem = choices.FirstOrDefault(c => c.Id == draft.CalendarId) ?? choices.FirstOrDefault();
        CalendarBox.IsEnabled = opened is null; // The core cannot move an event to another calendar yet.

        string? zone = null;
        if (draft.Span is EventSpan.Timed timed)
        {
            start = new MomentField(StartDate, StartTime, timed.Start);
            end = new MomentField(EndDate, EndTime, timed.End);
            zone = timed.Zone;
        }
        else
        {
            var days = (EventSpan.AllDay)draft.Span;
            start = new MomentField(StartDate, StartTime, days.FirstDay.ToDate().ToDateTime(new(9, 0)).ToCivilTime());
            end = new MomentField(EndDate, EndTime, days.LastDay.ToDate().ToDateTime(new(10, 0)).ToCivilTime());
            AllDayBox.IsChecked = true;
        }
        if (zone is not null && zone != SilentsuiteCoreMethods.DeviceZone())
        {
            ZoneText.Text = zone;
            ZoneText.Visibility = Visibility.Visible;
        }
        lastStart = start.Value.ToDateTime();
        FillRepeat(draft.Repeat);

        if (!CanWrite) MakeReadOnly();

        AllDayBox.Checked += (_, _) => ShowFields();
        AllDayBox.Unchecked += (_, _) => ShowFields();
        RepeatBox.SelectionChanged += (_, _) => ShowFields();
        EndsBox.SelectionChanged += (_, _) => ShowFields();
        StartDate.DateChanged += (_, _) => OnStartChanged();
        StartTime.SelectedTimeChanged += (_, _) => OnStartChanged();
        ShowFields();
    }

    internal override string Heading => opened is null ? "New event" : CanWrite ? "Event" : "Event (read-only)";
    internal override bool IsNew => opened is null;
    internal override bool CanWrite => opened?.CanWrite ?? true;
    internal override string? Revision => opened?.Revision;
    internal override Control FirstField => TitleBox;

    private bool IsAllDay => AllDayBox.IsChecked == true;
    private Weekday StartWeekday => start.Value.Date.ToDate().DayOfWeek.ToWeekday();
    private string CalendarId => (CalendarBox.SelectedItem as CalendarItem)?.Id ?? original.CalendarId;

    private Weekday OriginalWeekday => WeekdayOf(original.Span);

    private static Weekday WeekdayOf(EventSpan span)
    {
        var day = span is EventSpan.Timed timed ? timed.Start.Date : ((EventSpan.AllDay)span).FirstDay;
        return day.ToDate().DayOfWeek.ToWeekday();
    }

    private void FillRepeat(RepeatRule rule)
    {
        RepeatBox.ItemsSource = rule is RepeatRule.Custom
            ? new[] { "Never", "Daily", "Weekly", "Monthly", "Yearly", "Custom" }
            : new[] { "Never", "Daily", "Weekly", "Monthly", "Yearly" };
        EndsBox.ItemsSource = new[] { "Never", "After", "On" };

        var names = CultureInfo.CurrentCulture.DateTimeFormat;
        for (var i = 0; i < 7; i++)
        {
            var day = (DayOfWeek)(((int)names.FirstDayOfWeek + i) % 7);
            var button = new ToggleButton { Content = names.GetAbbreviatedDayName(day) };
            AutomationProperties.SetName(button, names.GetDayName(day));
            weekdays[day.ToWeekday()] = button;
            WeekdayButtons.Children.Add(button);
        }

        var every = rule as RepeatRule.Every;
        RepeatBox.SelectedIndex = rule is RepeatRule.Custom ? Custom
            : every is null ? Never : 1 + (int)every.Frequency;
        IntervalBox.Value = every?.Interval ?? 1;
        foreach (var day in every is { Weekdays.Length: > 0 } ? every.Weekdays : [WeekdayOf(shown.Span)])
        {
            weekdays[day].IsChecked = true;
        }
        EndsBox.SelectedIndex = every?.Ends switch
        {
            RepeatEnd.AfterCount => 1,
            RepeatEnd.OnDate => 2,
            _ => 0,
        };
        CountBox.Value = (every?.Ends as RepeatEnd.AfterCount)?.Count ?? 10;
        UntilDate.Date = MomentField.ToPicker(
            (every?.Ends as RepeatEnd.OnDate)?.LastDay.ToDate() ?? start.Value.Date.ToDate().AddMonths(1));
        untilShown = UntilDate.Date;
        MomentField.KeepDate(UntilDate);
    }

    private void ShowFields()
    {
        StartTime.Visibility = EndTime.Visibility = VisibleIf(!IsAllDay);
        RepeatFields.Visibility = VisibleIf(RepeatBox.SelectedIndex is > Never and < Custom);
        IntervalBox.Header = RepeatBox.SelectedIndex switch
        {
            1 => "Every (… days)",
            2 => "Every (… weeks)",
            3 => "Every (… months)",
            _ => "Every (… years)",
        };
        WeekdayButtons.Visibility = VisibleIf(RepeatBox.SelectedIndex == 1 + (int)RepeatFrequency.Weekly);
        CountBox.Visibility = VisibleIf(EndsBox.SelectedIndex == 1);
        UntilDate.Visibility = VisibleIf(EndsBox.SelectedIndex == 2);
    }

    // Text can still be selected and copied.
    private void MakeReadOnly()
    {
        TitleBox.IsReadOnly = LocationBox.IsReadOnly = DescriptionBox.IsReadOnly = true;
        foreach (var control in new Control[]
        {
            CalendarBox, AllDayBox, StartDate, StartTime, EndDate, EndTime, RepeatBox, IntervalBox, EndsBox,
            CountBox, UntilDate,
        })
        {
            control.IsEnabled = false;
        }
        foreach (var button in weekdays.Values) button.IsEnabled = false;
    }

    // The end keeps its distance from the start, and so does the weekday of a weekly event.
    private void OnStartChanged()
    {
        var now = start.Value.ToDateTime();
        if (now == lastStart) return;
        var before = lastStart.DayOfWeek.ToWeekday();
        end.Move(now - lastStart);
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
        // A new event and one that was all-day get the zone of this device. No zone is a choice too.
        var zone = shown.Span is EventSpan.Timed timed ? timed.Zone : SilentsuiteCoreMethods.DeviceZone();
        return new EventSpan.Timed(start.Value, end.Value, zone);
    }

    private bool EndsBeforeStart => IsAllDay
        ? end.Value.Date.ToDate() < start.Value.Date.ToDate()
        : end.Value.ToDateTime() < start.Value.ToDateTime();

    private RepeatRule ReadRepeat()
    {
        if (RepeatBox.SelectedIndex == Never) return new RepeatRule.Never();
        if (RepeatBox.SelectedIndex == Custom) return new RepeatRule.Custom();
        var frequency = (RepeatFrequency)(RepeatBox.SelectedIndex - 1);
        RepeatEnd ends = EndsBox.SelectedIndex switch
        {
            1 => new RepeatEnd.AfterCount(NumberField.Read(CountBox)),
            2 when UntilDate.Date == untilShown && shown.Repeat is RepeatRule.Every { Ends: RepeatEnd.OnDate same } => same,
            2 when UntilDate.Date is { } until => new RepeatEnd.OnDate(MomentField.FromPicker(until).ToCivil()),
            _ => new RepeatEnd.Forever(),
        };
        return new RepeatRule.Every(
            frequency, NumberField.Read(IntervalBox), frequency == RepeatFrequency.Weekly ? ReadWeekdays() : [], ends);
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
            Repeat: keepRule ? original.Repeat : ReadRepeat());
    }

    internal override bool HasChanges(bool isKept)
    {
        var safe = isKept ? shown : original;
        return !HasRepeatOf(safe) || Read(EditScope.AllOccurrences) with { Repeat = safe.Repeat } != safe;
    }

    internal override string? Mistake => EndsBeforeStart ? "The end is before the start." : null;

    // Everything else the core refuses cannot be entered here.
    internal override string InvalidText => "With this last day, the event never takes place.";

    internal override void Save(Button at, Action<Func<string?, Task<SaveResult>>> submit)
    {
        if (opened is null)
        {
            submit(replaces => core.CreateEvent(Read(EditScope.AllOccurrences), replaces));
        }
        else if (opened.Repeats)
        {
            var forAll = RepeatChanged || CalendarId != original.CalendarId;
            AskScope(at, canBeThis: !forAll, Update);
        }
        else
        {
            Update(EditScope.AllOccurrences);
        }

        void Update(EditScope scope) => submit(
            replaces => core.UpdateEvent(opened!.OccurrenceId, opened.Revision, Read(scope), scope, replaces));
    }

    internal override void Delete(Button at, Action<Func<string?, Task<SaveResult>>> submit)
    {
        if (opened!.Repeats) AskScope(at, canBeThis: true, Delete);
        else ConfirmDelete(at, "Delete event", () => Delete(EditScope.AllOccurrences));

        void Delete(EditScope scope) =>
            submit(replaces => core.DeleteEvent(opened!.OccurrenceId, opened.Revision, scope, replaces));
    }

    internal override async Task<StoredItem> ReadStored()
    {
        var stored = await core.EventDetails(opened!.OccurrenceId);
        return new StoredItem(
            stored.Revision, stored.CanWrite, () => new EventForm(core, calendars, stored, stored.Draft));
    }

    private static void AskScope(Button at, bool canBeThis, Action<EditScope> then)
    {
        var flyout = new MenuFlyout();
        var single = MenuItem("This event", () => then(EditScope.ThisOccurrence));
        single.IsEnabled = canBeThis;
        flyout.Items.Add(single);
        flyout.Items.Add(MenuItem("All events", () => then(EditScope.AllOccurrences)));
        flyout.ShowAt(at);
    }
}

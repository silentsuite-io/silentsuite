// SPDX-License-Identifier: AGPL-3.0-only
using System.Globalization;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Automation;
using Microsoft.UI.Xaml.Controls;
using Microsoft.UI.Xaml.Controls.Primitives;
using Microsoft.UI.Xaml.Input;
using Microsoft.UI.Xaml.Media;
using SilentSuite.Core;

namespace SilentSuite;

// Edits one event. It stays open with what the user typed until the core answers `Saved`.
public sealed partial class EventEditor : UserControl
{
    private const int Never = 0;
    private const int Custom = 5;

    private readonly CoreClient core;
    private readonly EventDetails? opened; // Null for a new event.
    private readonly EventDraft original; // What is stored. For a new event, what it started with.
    private readonly EventDraft shown; // What the fields started with.
    private readonly bool canWrite;
    private readonly bool isKeptDraft;
    private readonly TextField title;
    private readonly TextField location;
    private readonly TextField description;
    private readonly MomentField start;
    private readonly MomentField end;
    private readonly Dictionary<Weekday, ToggleButton> weekdays = [];
    private DateTimeOffset? untilShown;
    private DateTime lastStart;
    private bool restoreMidnight;
    private string? unconfirmedSave;
    private string? replaces;
    private bool sessionEnded;
    private bool isBusy;
    private bool isLookingAgain;

    // After a save, or when the user leaves.
    internal event Action? Closed;

    // The user gives up the edit for what is stored now.
    internal event Action<EventDetails>? Reopened;

    // The session ended. The editor stays as it is meanwhile.
    internal event Action? SignInRequested;

    // `replaces` is the change that was not saved, if `draft` comes from one. The core keeps it until
    // this editor has saved or the user discards it.
    internal EventEditor(
        CoreClient core, CalendarItem[] calendars, EventDetails? opened, EventDraft draft, string? replaces = null)
    {
        this.core = core;
        this.opened = opened;
        this.replaces = replaces;
        isKeptDraft = replaces is not null;
        original = opened?.Draft ?? draft;
        shown = draft;
        canWrite = opened?.CanWrite ?? true;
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

        Heading.Text = opened is null ? "New event" : canWrite ? "Event" : "Event (read-only)";
        SaveButton.Visibility = VisibleIf(canWrite);
        DeleteButton.Visibility = VisibleIf(canWrite && opened is not null);
        if (!canWrite) MakeReadOnly();

        AllDayBox.Checked += (_, _) => OnAllDayChanged();
        AllDayBox.Unchecked += (_, _) => OnAllDayChanged();
        RepeatBox.SelectionChanged += (_, _) => ShowFields();
        EndsBox.SelectionChanged += (_, _) => ShowFields();
        StartDate.DateChanged += (_, _) => OnStartChanged();
        StartTime.SelectedTimeChanged += (_, _) => OnStartChanged();
        ShowFields();
        if (replaces is not null && opened is not null)
        {
            Tell(InfoBarSeverity.Warning, "Your changes are not saved.", "Discard and reload", ShowStored);
        }

        FrameworkElement first = canWrite ? TitleBox : CloseButton;
        first.Loaded += (_, _) => first.Focus(FocusState.Programmatic);
    }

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

    private void OnAllDayChanged()
    {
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
            1 => new RepeatEnd.AfterCount(Number(CountBox)),
            2 when UntilDate.Date == untilShown && shown.Repeat is RepeatRule.Every { Ends: RepeatEnd.OnDate same } => same,
            2 when UntilDate.Date is { } until => new RepeatEnd.OnDate(MomentField.FromPicker(until).ToCivil()),
            _ => new RepeatEnd.Forever(),
        };
        return new RepeatRule.Every(
            frequency, Number(IntervalBox), frequency == RepeatFrequency.Weekly ? ReadWeekdays() : [], ends);
    }

    // The core compares the weekdays with the stored ones, to tell whether the user changed them. So
    // the same days go back in the order they came in.
    private Weekday[] ReadWeekdays()
    {
        var days = CheckedWeekdays();
        return original.Repeat is RepeatRule.Every { Weekdays: { Length: > 0 } stored } && days.SequenceEqual(stored.Order())
            ? stored : days;
    }

    // `Value` is what was typed only after the box has lost the focus, and Ctrl+S and Escape do not
    // move it. An emptied box has no number.
    private static int Number(NumberBox box)
    {
        var value = TypedText(box) is not { } typed ? box.Value
            : string.IsNullOrWhiteSpace(typed) ? box.Minimum
            : double.TryParse(typed, NumberStyles.Number, CultureInfo.CurrentCulture, out var number) ? number
            : box.Value;
        return double.IsNaN(value) ? 1 : (int)Math.Clamp(value, box.Minimum, Math.Min(box.Maximum, int.MaxValue));
    }

    // Null as long as the box was never on screen.
    private static string? TypedText(DependencyObject parent)
    {
        for (var i = 0; i < VisualTreeHelper.GetChildrenCount(parent); i++)
        {
            var child = VisualTreeHelper.GetChild(parent, i);
            var text = child is TextBox box ? box.Text : TypedText(child);
            if (text is not null) return text;
        }
        return null;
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

    private bool HasChanges
    {
        get
        {
            if (!canWrite) return false;
            // The core has the kept draft until it is replaced. After that only this editor has it.
            if (isKeptDraft && replaces is null && opened is null) return true;
            var safe = replaces is null ? original : shown;
            return !HasRepeatOf(safe) || Read(EditScope.AllOccurrences) with { Repeat = safe.Repeat } != safe;
        }
    }

    internal bool IsBusy => isBusy;
    internal bool IsUnconfirmed => unconfirmedSave is not null;

    // The core keeps an unconfirmed change, and the calendar shows it.
    internal bool HasUnsavedText => !IsUnconfirmed && HasChanges;

    // Such a series has no event at all, and the core would save it. A last day that the user left as
    // it was moves along with the series, and one occurrence may go past it.
    private bool LastDayBeforeStart =>
        ReadRepeat() is RepeatRule.Every { Ends: RepeatEnd.OnDate until }
        && (opened is null || (original.Repeat as RepeatRule.Every)?.Ends != until)
        && until.LastDay.ToDate() < start.Value.Date.ToDate();

    private void OnSave(object sender, RoutedEventArgs e)
    {
        if (!canWrite || !SaveButton.IsEnabled) return;
        if (EndsBeforeStart)
        {
            Tell(InfoBarSeverity.Error, "The end is before the start.");
            return;
        }
        if (LastDayBeforeStart)
        {
            Tell(InfoBarSeverity.Error, "The last day is before the start.");
            return;
        }
        if (opened is null)
        {
            Submit(() => core.CreateEvent(Read(EditScope.AllOccurrences)));
        }
        else if (opened.Repeats)
        {
            var forAll = RepeatChanged || CalendarId != original.CalendarId;
            AskScope(SaveButton, canBeThis: !forAll, Update);
        }
        else
        {
            Update(EditScope.AllOccurrences);
        }

        async void Update(EditScope scope)
        {
            var current = opened!;
            var draft = Read(scope);
            if (current.Repeats && scope == EditScope.AllOccurrences)
            {
                if (draft.Repeat is RepeatRule.Never)
                {
                    if (!await Messages.Confirm(XamlRoot, "Stop repeating?",
                        "Only the first event in the series remains. All later dates and all individual edits are deleted.",
                        "Stop repeating")) return;
                }
                else if ((draft.Span is EventSpan.AllDay) != (original.Span is EventSpan.AllDay))
                {
                    if (!await Messages.Confirm(XamlRoot, "Change all events?",
                        "Saving all events removes changes you made to individual dates.", "Save all events")) return;
                }
            }
            Submit(() => core.UpdateEvent(current.OccurrenceId, current.Revision, draft, scope));
        }
    }

    private void OnDelete(object sender, RoutedEventArgs e)
    {
        if (opened is null) return;
        if (opened.Repeats)
        {
            AskScope(DeleteButton, canBeThis: true, Delete);
            return;
        }
        var flyout = new MenuFlyout();
        flyout.Items.Add(Item("Delete event", () => Delete(EditScope.AllOccurrences)));
        flyout.ShowAt(DeleteButton);

        void Delete(EditScope scope) =>
            Submit(() => core.DeleteEvent(opened!.OccurrenceId, opened.Revision, scope));
    }

    private static void AskScope(Button at, bool canBeThis, Action<EditScope> then)
    {
        var flyout = new MenuFlyout();
        var single = Item("This event", () => then(EditScope.ThisOccurrence));
        single.IsEnabled = canBeThis;
        flyout.Items.Add(single);
        flyout.Items.Add(Item("All events", () => then(EditScope.AllOccurrences)));
        flyout.ShowAt(at);
    }

    private static MenuFlyoutItem Item(string text, Action chosen)
    {
        var item = new MenuFlyoutItem { Text = text };
        item.Click += (_, _) => chosen();
        return item;
    }

    private async void Submit(Func<Task<SaveResult>> call)
    {
        if (isBusy) return;
        isBusy = true;
        UpdateEnabled();
        try
        {
            var result = await call();
            unconfirmedSave = (result as SaveResult.Unconfirmed)?.SaveId;
            // An unconfirmed change is kept by the core as well, so the older one is not needed.
            if (result is SaveResult.Saved or SaveResult.Unconfirmed) await DropReplaced();
            switch (result)
            {
                case SaveResult.Saved:
                    Closed?.Invoke();
                    return;
                case SaveResult.Conflict when opened is not null:
                    TellConflict("This event was changed elsewhere. Your changes are not saved.");
                    break;
                case SaveResult.Unconfirmed:
                    TellUnconfirmed("The server did not answer. The change may already be saved.");
                    break;
                case SaveResult.Refused { Reason: RefusalReason.RepeatDaysFixed }:
                    Tell(InfoBarSeverity.Error, "Change the repeat days to move all events, or save only this event.");
                    break;
                default:
                    Tell(InfoBarSeverity.Error, "The change was not saved.");
                    break;
            }
        }
        catch (CoreException.SessionEnded)
        {
            sessionEnded = true;
            Tell(InfoBarSeverity.Warning, "Your session ended. Sign in to save.", "Sign in",
                () => SignInRequested?.Invoke());
        }
        catch (CoreException error)
        {
            if (unconfirmedSave is null) Tell(InfoBarSeverity.Error, Messages.For(error));
            else TellUnconfirmed(Messages.For(error));
        }
        isBusy = false;
        UpdateEnabled();
    }

    private void TellUnconfirmed(string text) =>
        Tell(InfoBarSeverity.Warning, text, "Check again", () => Submit(CheckAgain));

    private async Task<SaveResult> CheckAgain()
    {
        var saveId = unconfirmedSave!;
        var result = await core.CheckSave(saveId);
        // From here on it is an ordinary failed save, and only this editor holds what was typed.
        if (result is SaveResult.Conflict or SaveResult.Refused) await core.DismissSave(saveId);
        return result;
    }

    // A sync can find the change that got no answer. This asks anew, because a list the page has read
    // before that save does not have it either.
    internal async void OnSync()
    {
        if (isBusy || unconfirmedSave is not { } saveId) return;
        try
        {
            var waiting = await core.UnconfirmedSaves();
            if (isBusy || unconfirmedSave != saveId || waiting.Any(save => save.SaveId == saveId)) return;
            unconfirmedSave = null;
            Closed?.Invoke();
        }
        catch (CoreException)
        {
            // The user can still check.
        }
    }

    // An event opened before the hosted service has answered, or after the session ended, is
    // read-only, so nothing was typed yet.
    internal async void OnAccessChanged()
    {
        if (canWrite || replaces is not null || isLookingAgain) return;
        isLookingAgain = true;
        try
        {
            var current = await core.EventDetails(opened!.OccurrenceId);
            if (current.CanWrite && IsLoaded) Reopened?.Invoke(current);
        }
        catch (CoreException)
        {
            // It stays as it is.
        }
        isLookingAgain = false;
    }

    internal void OnSignedIn()
    {
        if (!sessionEnded) return;
        sessionEnded = false;
        Result.IsOpen = false;
        if (unconfirmedSave is not null) TellUnconfirmed("The change is not confirmed by the server.");
    }

    private async void Reload()
    {
        if (isBusy) return;
        isBusy = true;
        UpdateEnabled();
        try
        {
            var stored = await core.EventDetails(opened!.OccurrenceId);
            // The core fetches the other version only after it has reported the conflict. With the old
            // one the next save would conflict again.
            for (var wait = 0; stored.Revision == opened.Revision && wait < 100; wait++)
            {
                await Task.Delay(100);
                stored = await core.EventDetails(opened.OccurrenceId);
            }
            if (stored.Revision != opened.Revision)
            {
                await DropReplaced();
                Reopened?.Invoke(stored);
                return;
            }
            TellConflict("The other version is not here yet. Try again.");
        }
        catch (CoreException.NotFound error)
        {
            Tell(InfoBarSeverity.Error, Messages.For(error));
        }
        catch (CoreException error)
        {
            TellConflict(Messages.For(error));
        }
        isBusy = false;
        UpdateEnabled();
    }

    private void TellConflict(string text) =>
        Tell(InfoBarSeverity.Warning, text, "Discard and reload", Reload);

    private async void ShowStored()
    {
        if (isBusy) return;
        isBusy = true; // Until the page has replaced this editor.
        UpdateEnabled();
        await DropReplaced();
        Reopened?.Invoke(opened!);
    }

    private async Task DropReplaced()
    {
        if (replaces is not { } saveId) return;
        replaces = null;
        try
        {
            await core.DismissSave(saveId);
        }
        catch (CoreException)
        {
            // It is gone already, for example with a sign-out.
        }
    }

    private void Tell(InfoBarSeverity severity, string text, string? action = null, Action? run = null)
    {
        Result.Severity = severity;
        Result.Message = text;
        Result.ActionButton = null;
        if (action is not null)
        {
            var button = new Button { Content = action };
            button.Click += (_, _) => run?.Invoke();
            Result.ActionButton = button;
        }
        Result.IsOpen = true;
    }

    // Saving again while a save is unconfirmed could make a second event.
    private void UpdateEnabled()
    {
        var canEdit = !isBusy && unconfirmedSave is null;
        Fields.IsEnabled = SaveButton.IsEnabled = DeleteButton.IsEnabled = canEdit;
        CloseButton.IsEnabled = !isBusy;
        if (Result.ActionButton is { } button) button.IsEnabled = !isBusy;
    }

    private void OnEscape(KeyboardAccelerator sender, KeyboardAcceleratorInvokedEventArgs args)
    {
        args.Handled = true;
        Close();
    }

    private void OnClose(object sender, RoutedEventArgs e) => Close();

    private async void Close()
    {
        if (isBusy) return;
        if (!HasUnsavedText || await Messages.Confirm(XamlRoot, "Discard changes?", null, "Discard", "Keep editing"))
        {
            Closed?.Invoke();
        }
    }

    private static Visibility VisibleIf(bool visible) => visible ? Visibility.Visible : Visibility.Collapsed;

    // A text box changes line ends, and a single-line one cuts at the first. Text the user did not
    // touch must go back exactly as it came.
    private sealed class TextField
    {
        private readonly TextBox box;
        private readonly string original;
        private readonly string shown;

        public TextField(TextBox box, string original)
        {
            this.box = box;
            this.original = original;
            box.Text = original;
            shown = box.Text;
        }

        public string Value => box.Text == shown
            ? original
            : box.Text.Replace("\r\n", "\n").Replace('\r', '\n');
    }

    // A date and a time picker for one moment. The pickers have no seconds and a limited range of
    // years, so an untouched moment goes back as it came.
    private sealed class MomentField
    {
        private readonly CalendarDatePicker date;
        private readonly TimePicker time;
        private readonly CivilDateTime original;
        private readonly (DateTimeOffset?, TimeSpan?) shown;

        public MomentField(CalendarDatePicker date, TimePicker time, CivilDateTime original)
        {
            this.date = date;
            this.time = time;
            this.original = original;
            Show(original.ToDateTime());
            shown = (date.Date, time.SelectedTime);
            KeepDate(date);
        }

        public CivilDateTime Value
        {
            get
            {
                if ((date.Date, time.SelectedTime) == shown) return original;
                var day = date.Date is { } picked ? FromPicker(picked) : original.Date.ToDate();
                var clock = time.SelectedTime ?? TimeSpan.Zero;
                return new CivilDateTime(day.ToCivil(), clock.Hours, clock.Minutes, 0);
            }
        }

        public void Move(TimeSpan by) => Show(Value.ToDateTime() + by);

        // Choosing the chosen day again would clear a picker.
        public static void KeepDate(CalendarDatePicker date) => date.DateChanged += (picker, change) =>
        {
            if (change.NewDate is null) picker.Date = change.OldDate;
        };

        // Noon, because some zones skip midnight when the clocks change.
        public static DateTimeOffset ToPicker(DateOnly day) => new(day.ToDateTime(new TimeOnly(12, 0)));

        public static DateOnly FromPicker(DateTimeOffset picked) => DateOnly.FromDateTime(picked.LocalDateTime);

        private void Show(DateTime moment)
        {
            date.Date = ToPicker(DateOnly.FromDateTime(moment));
            time.SelectedTime = new TimeSpan(moment.Hour, moment.Minute, 0);
        }
    }
}

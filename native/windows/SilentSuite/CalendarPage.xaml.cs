// SPDX-License-Identifier: AGPL-3.0-only
using System.Globalization;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Automation;
using Microsoft.UI.Xaml.Controls;
using Microsoft.UI.Xaml.Input;
using SilentSuite.Core;

namespace SilentSuite;

// Everything after sign-in. It reads again only when the core says that something changed, also
// after the user's own edits, so there is one way in which the screen is brought up to date.
public sealed partial class CalendarPage : UserControl
{
    private readonly CoreClient core;
    private readonly Action signInAgain;
    private CalendarItem[] calendars = [];
    private DayEvents[] days = [];
    private DateOnly shownFrom; // The first of `days`.
    private DateOnly day = Dates.Today; // The day the period on screen is around.
    private WaitingChange[] waiting = [];
    private bool isOffline;
    private SessionState session = new SessionState.Opening();
    private bool isStored = true;
    private OfflineCopy copyState = OfflineCopy.Kept;
    // Each start is without access until the hosted service has answered. Only a long wait is shown.
    private readonly DispatcherTimer accessWait = new() { Interval = TimeSpan.FromSeconds(5) };
    private bool isAccessLate;
    private object? lastOpened; // The button the editor was opened from.
    private int latestRequest;

    internal CalendarPage(CoreClient core, Action signInAgain)
    {
        this.core = core;
        this.signInAgain = signInAgain;
        InitializeComponent();
        Month.NewRequested += date => NewEvent(date.ToDateTime(new TimeOnly(9, 0)));
        Week.NewRequested += NewEvent;
        Views.SelectedItem = MonthItem;
        Views.SelectionChanged += (_, _) => GoTo(day);
        Waiting.OpenRequested += OpenWaiting;
        Waiting.DiscardRequested += Discard;
        Waiting.Retry = Retry;
        accessWait.Tick += (_, _) =>
        {
            accessWait.Stop();
            isAccessLate = true;
            ShowAccount();
        };
        LoadCalendars();
        LoadSync();
        GoTo(day);
    }

    private ItemEditor? Editor => EditorArea.Content as ItemEditor;
    private bool IsEditing => Editor is not null;

    internal bool HasUnsavedText => Editor?.HasUnsavedText == true;

    // What would be lost if the app ended now. Null if nothing.
    internal string? WhatIsLost()
    {
        var count = waiting.Count(change => !change.Stored);
        var lost = new[]
        {
            Editor?.IsSaving == true ? "A change is still being saved."
                : HasUnsavedText ? "The open event is not saved." : null,
            count > 0 ? NotConfirmed(count) : null,
        };
        return lost.Any(text => text is not null) ? string.Join(' ', lost.OfType<string>()) : null;
    }

    private static string NotConfirmed(int count) =>
        $"{(count == 1 ? "1 change is" : $"{count} changes are")} not confirmed by the server.";

    internal void SetSession(SessionState newSession, bool isNowStored)
    {
        (session, isStored) = (newSession, isNowStored);
        ShowAccount();
        if (session is SessionState.SignedIn) Editor?.OnSignedIn();
    }

    private void ShowAccount()
    {
        var (name, note) = session switch
        {
            SessionState.SignedIn { Access: AccountAccess.ReadOnly } s => (s.Username, "This account is read-only."),
            SessionState.SignedIn { Access: AccountAccess.Unconfirmed } s =>
                (s.Username, "Access is not confirmed yet. Changes are off."),
            SessionState.SignedIn s when !isStored =>
                (s.Username, "Windows could not store your session. Sign in again at the next start."),
            SessionState.SignedIn s when copyState == OfflineCopy.Failed =>
                (s.Username, "Windows could not store your data. New changes are not kept on this device."),
            SessionState.SignedIn s => (s.Username, null),
            SessionState.Ended s => (s.Username, "Your session ended. Sign in to sync and make changes."),
            _ => ("", (string?)null),
        };
        AccountButton.Content = new TextBlock { Text = name, TextTrimming = TextTrimming.CharacterEllipsis };
        AutomationProperties.SetName(AccountButton, name);
        ToolTipService.SetToolTip(AccountButton, name);
        AccountNote.Message = note;
        AccountNote.IsClosable = session is SessionState.SignedIn { Access: AccountAccess.ReadWrite };
        var isWaiting = session is SessionState.SignedIn { Access: AccountAccess.Unconfirmed };
        if (!isWaiting)
        {
            accessWait.Stop();
            isAccessLate = false;
        }
        else if (!isAccessLate && !accessWait.IsEnabled)
        {
            accessWait.Start();
        }
        // While locked, the text in the middle says it already.
        var isLocked = copyState == OfflineCopy.Locked;
        AccountNote.IsOpen = note is not null && (!isWaiting || (isAccessLate && !isLocked));
        SignInButton.Visibility = VisibleIf(session is SessionState.Ended);

        // The lists are empty then, and an empty calendar would look like lost data.
        LockedText.Visibility = VisibleIf(isLocked);
        ViewArea.Visibility = VisibleIf(!isLocked);
    }

    internal void OnCoreChanged(CoreChange change)
    {
        if (change == CoreChange.Calendars) LoadCalendars();
        if (change == CoreChange.Events) LoadDays();
        // After signing in again, an open event is only there again once it was read.
        if (change is CoreChange.Calendars or CoreChange.Events) Editor?.OnAccessChanged();
        if (change == CoreChange.Sync) LoadSync();
    }

    private void LoadCalendars() => Try(async () =>
    {
        var answer = await core.Calendars();
        var hidden = calendars.Where(c => !c.IsShown).Select(c => c.Id).ToHashSet();
        // If nothing can be changed at all, that is about the account, and a note says it.
        var canWrite = answer.Any(c => c.CanWrite);
        calendars = [.. answer.Select(c => new CalendarItem(c, !hidden.Contains(c.Id), canWrite && !c.CanWrite))];
        CalendarList.ItemsSource = calendars;
        NewButton.IsEnabled = calendars.Any(c => c.CanWrite);
        ShowDays();
    });

    private void LoadDays() => Try(async () =>
    {
        var request = ++latestRequest;
        var first = new DateOnly(day.Year, day.Month, 1);
        var (from, count) = Views.SelectedItem == WeekItem ? (Dates.StartOfWeek(day), 7)
            : Views.SelectedItem == AgendaItem ? (first, DateTime.DaysInMonth(day.Year, day.Month))
            : (Dates.StartOfWeek(first), MonthView.DayCount);
        var answer = await core.Days(from.ToCivil(), count, SilentsuiteCoreMethods.DeviceZone());
        // The user may have gone on meanwhile.
        if (request != latestRequest) return;
        (days, shownFrom) = (answer, from);
        ShowDays();
    });

    private void LoadSync() => Try(async () =>
    {
        var status = await core.SyncStatus();
        var syncing = status.Phase == SyncPhase.Syncing;
        SyncRing.IsActive = syncing;
        SyncIcon.Visibility = VisibleIf(!syncing);
        SyncIcon.Glyph = status.Phase is SyncPhase.Offline or SyncPhase.Failed ? "" : "";
        var text = status.Phase switch
        {
            SyncPhase.Syncing => "Syncing",
            SyncPhase.Offline => "Offline",
            SyncPhase.Failed => "Sync failed",
            _ => status.LastSynced is { } last
                ? $"Synced {last.ToLocalTime().ToString("t", CultureInfo.CurrentCulture)}" : "Sync",
        };
        if (status.WaitingChanges > 0) text += $", {status.WaitingChanges} not confirmed";
        AutomationProperties.SetName(SyncButton, text);
        ToolTipService.SetToolTip(SyncButton, $"{text} (F5)");

        if (status.CopyState != copyState)
        {
            copyState = status.CopyState;
            ShowAccount();
        }
        waiting = await core.WaitingChanges();
        // Each try to sync without a connection begins as if there was one.
        if (!syncing) isOffline = status.Phase == SyncPhase.Offline;
        // Without a connection it is no news that changes wait. While locked, nothing can be done.
        Waiting.Show(copyState == OfflineCopy.Locked ? []
            : [.. waiting.Where(change => !isOffline || change.State is not WaitingState.Waiting)]);
        Editor?.OnWaiting(waiting);
    });

    private void GoTo(DateOnly newDay)
    {
        day = newDay;
        var culture = CultureInfo.CurrentCulture;
        var (start, end) = (Dates.StartOfWeek(day), Dates.StartOfWeek(day).AddDays(6));
        PeriodTitle.Text = Views.SelectedItem != WeekItem || start.Month == end.Month
            ? day.ToString("Y", culture)
            : $"{start.ToString("MMM yyyy", culture)} – {end.ToString("MMM yyyy", culture)}";
        LoadDays();
    }

    private void Step(int direction) => GoTo(
        Views.SelectedItem == WeekItem ? day.AddDays(7 * direction) : day.AddMonths(direction));

    private void ShowDays()
    {
        if (days.Length == 0) return;
        var focused = XamlRoot is null ? null : (FocusManager.GetFocusedElement(XamlRoot) as Button)?.Tag;
        var buttons = new EventButtons(
            calendars.Where(c => c.IsShown).ToDictionary(c => c.Id), OpenEvent, focused ?? lastOpened);
        if (!IsEditing) lastOpened = null;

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

    private void OpenEvent(Occurrence item) => Try(async () =>
    {
        var details = await core.EventDetails(item.Id);
        if (IsEditing) return;
        lastOpened = (FocusManager.GetFocusedElement(XamlRoot) as Button)?.Tag;
        Edit(new EventForm(core, calendars, details, details.Draft));
    });

    private void NewEvent(DateTime start)
    {
        var calendar = calendars.FirstOrDefault(c => c.CanWrite && c.IsShown)
            ?? calendars.FirstOrDefault(c => c.CanWrite);
        if (calendar is null || IsEditing) return;
        Edit(new EventForm(core, calendars, null, new EventDraft(
            CalendarId: calendar.Id, Title: "", Location: "", Description: "",
            Span: new EventSpan.Timed(
                start.ToCivilTime(), start.AddHours(1).ToCivilTime(), SilentsuiteCoreMethods.DeviceZone()),
            Repeat: new RepeatRule.Never())));
    }

    private void Edit(EditorForm form, string? replaces = null)
    {
        Problem.IsOpen = false;
        var editor = new ItemEditor(core, form, replaces);
        // An answer may come after the user has left this editor and opened another one.
        editor.Closed += () => Unless(Editor != editor, CloseEditor);
        editor.Reopened += stored => Unless(Editor != editor, () => Edit(stored));
        editor.SignInRequested += signInAgain;
        EditorArea.Content = editor;
        ShowPane(false);
    }

    private void CloseEditor()
    {
        EditorArea.Content = null;
        ShowPane(true);
        UpdateLayout();
        // Back to where the user was, or to a place that is always there.
        NewButton.Focus(FocusState.Programmatic);
        ShowDays();
    }

    // The editor has the whole width. Signing out from the pane would lose what it holds.
    private void ShowPane(bool show)
    {
        CalendarArea.Visibility = Pane.Visibility = VisibleIf(show);
        Grid.SetColumn(Main, show ? 1 : 0);
        Grid.SetColumnSpan(Main, show ? 1 : 2);
    }

    private void OnSignOut(object sender, RoutedEventArgs e) => Try(async () =>
    {
        if (!await Messages.Confirm(XamlRoot, "Sign out?", "Your data is removed from this device.", "Sign out")) return;
        try
        {
            await core.SignOut(discardWaitingChanges: false);
        }
        catch (CoreException.WaitingChanges waiting)
        {
            if (await Messages.Confirm(
                XamlRoot, "Lose unsaved changes?", NotConfirmed(waiting.count), "Sign out anyway"))
            {
                await core.SignOut(discardWaitingChanges: true);
            }
        }
    });

    // Runs work the user or the core started, and shows what went wrong.
    private async void Try(Func<Task> work) => await Run(work);

    private async Task Run(Func<Task> work)
    {
        try
        {
            await work();
        }
        catch (CoreException.NotSignedIn)
        {
            // The window is about to show the sign-in view.
        }
        catch (CoreException error)
        {
            Problem.Message = Messages.For(error);
            Problem.IsOpen = true;
        }
    }

    // Keyboard shortcuts reach these also while the editor covers the calendar.
    private void OnPrevious(object sender, RoutedEventArgs e) => Unless(IsEditing, () => Step(-1));

    private void OnNext(object sender, RoutedEventArgs e) => Unless(IsEditing, () => Step(1));

    private void OnToday(object sender, RoutedEventArgs e) => Unless(IsEditing, () => GoTo(Dates.Today));

    // Shows what was typed on top of what is there now.
    private void OpenWaiting(WaitingChange change) => Try(async () =>
    {
        if (IsEditing) return;
        // The note may be older than the last sync.
        waiting = await core.WaitingChanges();
        var entry = waiting.FirstOrDefault(entry => entry.ChangeId == change.ChangeId);
        if (entry?.Content is not WaitingContent.ForEvent kept) return;
        EventDetails? details = null;
        try
        {
            if (kept.OccurrenceId is { } id) details = await core.EventDetails(id);
        }
        catch (CoreException.NotFound) when (kept.Draft is not null)
        {
            // It is gone, so this becomes a new event.
        }
        // If its calendar became read-only, it can be saved in another one as something new.
        if (kept.Draft is not null && details is { CanWrite: false } && calendars.Any(c => c.CanWrite)
            && calendars.FirstOrDefault(c => c.Id == details.Draft.CalendarId)?.CanWrite != true) details = null;
        var draft = kept.Draft ?? details!.Draft;
        // The draft of a single occurrence has the rule of its series, which must not start again.
        if (details is null && kept.Scope == EditScope.ThisOccurrence) draft = draft with { Repeat = new RepeatRule.Never() };
        if (!IsEditing) Edit(new EventForm(core, calendars, details, draft), change.ChangeId);
    });

    private Task Retry(WaitingChange change) => Run(async () =>
    {
        Problem.IsOpen = false;
        try
        {
            if (await core.RetryChange(change.ChangeId) is not SaveResult.Waiting) return;
            Problem.Message = "The server did not answer.";
            Problem.IsOpen = true;
        }
        catch (CoreException.NotFound)
        {
            // It is settled already.
        }
    });

    private void Discard(WaitingChange change) => Try(async () =>
    {
        // This is the only place that still has what was typed.
        var hasText = change.Content is WaitingContent.ForEvent { Draft: not null }
            or WaitingContent.ForTask { Draft: not null } or WaitingContent.ForContact { Draft: not null };
        if (hasText && !await Messages.Confirm(XamlRoot, "Discard changes?", null, "Discard")) return;
        try
        {
            await core.DiscardChange(change.ChangeId);
        }
        catch (CoreException.NotFound)
        {
            // It is settled already.
        }
    });

    private void OnSync(object sender, RoutedEventArgs e) => Try(core.SyncNow);

    private void OnNew(object sender, RoutedEventArgs e) => NewEvent(
        day == Dates.Today ? DateTime.Today.AddHours(DateTime.Now.Hour + 1) : day.ToDateTime(new TimeOnly(9, 0)));

    private void OnSignInAgain(object sender, RoutedEventArgs e) => signInAgain();

    private void OnMonthKey(KeyboardAccelerator sender, KeyboardAcceleratorInvokedEventArgs e) => Select(MonthItem, e);

    private void OnWeekKey(KeyboardAccelerator sender, KeyboardAcceleratorInvokedEventArgs e) => Select(WeekItem, e);

    private void OnAgendaKey(KeyboardAccelerator sender, KeyboardAcceleratorInvokedEventArgs e) =>
        Select(AgendaItem, e);

    private void Select(SelectorBarItem view, KeyboardAcceleratorInvokedEventArgs e)
    {
        e.Handled = true;
        Unless(IsEditing, () => Views.SelectedItem = view);
    }

    private void OnCalendarToggled(object sender, RoutedEventArgs e)
    {
        var box = (CheckBox)sender;
        // The first Checked event comes from the binding, not from the user.
        if (box.DataContext is not CalendarItem item || item.IsShown == (box.IsChecked == true)) return;
        item.IsShown = box.IsChecked == true;
        ShowDays();
    }

    private static void Unless(bool condition, Action action)
    {
        if (!condition) action();
    }

    private static Visibility VisibleIf(bool visible) => visible ? Visibility.Visible : Visibility.Collapsed;
}

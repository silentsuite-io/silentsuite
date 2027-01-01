// SPDX-License-Identifier: AGPL-3.0-only
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;
using Microsoft.UI.Xaml.Input;
using SilentSuite.Core;

namespace SilentSuite;

// Everything after sign-in. It reads again only when the core says that something changed, also
// after the user's own edits, so there is one way in which the screen is brought up to date.
public sealed partial class MainPage : UserControl
{
    private const double WideWindow = 1280;

    private readonly CoreClient core;
    private readonly Reminders reminders;
    private readonly Action signInAgain;
    private readonly WindowChoices choices;
    private readonly Dictionary<Place, Section> sections;
    private Place place = Place.Calendar;
    private WaitingChange[] waiting = [];
    private bool isOffline = true; // Until the server has answered.
    private SessionState session = new SessionState.Opening();
    private bool isStored = true;
    private bool awaitingFirstSync;
    private bool checkedConnections;
    private OfflineCopy copyState = OfflineCopy.NotKept;
    private int syncRequest;
    internal SyncStatus? CopyStatus { get; private set; }
    internal bool HasPlanWait => !IsLocked && session is SessionState.SignedIn { Hosted: true } &&
        CopyStatus is { WaitingChanges: > 0 } && waiting.Any(WaitingNotes.IsPlanWait);

    // A start can be without access until the hosted service has answered. Only a long wait is shown.
    private readonly DispatcherTimer accessWait = new() { Interval = TimeSpan.FromSeconds(5) };
    private bool isAccessLate;

    internal MainPage(CoreClient core, Reminders reminders, WindowChoices choices, Action signInAgain, bool firstLogin)
    {
        this.core = core;
        this.reminders = reminders;
        this.choices = choices;
        this.signInAgain = signInAgain;
        InitializeComponent();
        Waiting.OpenRequested += OpenWaiting;
        Waiting.DiscardRequested += Discard;
        Waiting.Retry = Retry;
        accessWait.Tick += (_, _) =>
        {
            accessWait.Stop();
            isAccessLate = true;
            ShowAccount();
        };
        var calendar = new CalendarSection(core, this);
        sections = new()
        {
            [Place.Calendar] = calendar,
            [Place.Tasks] = new TaskSection(core, this),
            [Place.Notes] = new NoteSection(core, this),
            [Place.Contacts] = new ContactSection(core, this),
        };
        Planner.Connect(this, core, calendar);
        SizeChanged += (_, _) => ShowPlanning();
        KeyDown += (_, e) =>
        {
            if (e.Key == Windows.System.VirtualKey.Escape && !IsEditing && !PlanningBusy)
                e.Handled = Planner.Cancel();
        };
        Side.Translate(choices.Translate);
        Skip.Content = choices.Translate("Skip to content");
        ShowSidebar(calendar);
        checkWelcome = firstLogin;
        Loaded += (_, _) =>
        {
            ReadSettings();
            ReadPlanning();
            ReadHolidays();
            RefreshAccountNotice();
            CheckWelcome();
            RefreshNoteLinks();
        };
        Unloaded += (_, _) =>
        {
            CancelPlanningQuestion();
            StopAccountNotice();
            ClearNoteLinks();
        };
        Top.SyncRequested += () => Try(core.SyncNow);
        Top.ThemeChosen += theme => choices.Theme = theme;
        Top.SettingsRequested += () => Side.Choose(Place.Settings);
        Top.SignOutRequested += SignOut;
        choices.ThemeChanged += () => Top.SetTheme(choices.Theme);
        Top.SetTheme(choices.Theme);
    }

    private void ShowSidebar(CalendarSection calendar)
    {
        Side.PlaceChosen += Navigate;
        Side.TrialRequested += () => OpenNoticeSettings(fromTrial: true);
        EndedPlan.Click += (_, _) => OpenNoticeSettings();
        EndedExport.Click += (_, _) => OpenNoticeSettings(export: true);
        Side.ListToggled += list =>
        {
            if (Current == Notes) Try(() => Notes.ChangeFilter(list, visibility: true));
            else if (Tasks.LeaveRow() && Contacts.Leave()) Current?.Toggle(list);
            else ShowLists();
        };
        Side.ActionsRequested += row => Try(() => ListMenu(row));
        Side.AddRequested += AddList;
        Side.NotebookNameCancelled += () => CheckFirstNotebook();
        Side.AllRequested += () => Try(() => Notes.ChangeFilter(null));
        Side.BookSelected += (book, additive) => Try(() => Notes.ChangeFilter(book, additive));
        Side.CreateNoteRequested += book =>
        {
            if (place == Place.Notes && !Side.EditingNotebook && !SetupPending && !writingList
                && Notes.Collections.Any(b => b.Id == book.Id)) Try(() => Notes.CreateIn(book.Id));
        };
        Notes.Loaded += (_, _) => CheckFirstNotebook();
        Side.Collapsed += collapsed =>
        {
            choices.IsCollapsed = collapsed;
            Notes.ShowManageNotebooks(collapsed);
        };
        // The web app starts without it in a window that is not wide.
        Loaded += (_, _) =>
        {
            var collapsed = choices.IsCollapsed ?? XamlRoot.Size.Width < WideWindow;
            Side.SetCollapsed(collapsed);
            Notes.ShowManageNotebooks(collapsed);
            // Or Windows would choose something, and draw a ring around it.
            if (!IsEditing) Side.FocusOn(place);
        };
        Side.Month.DayPicked += day =>
        {
            Side.Choose(Place.Calendar);
            calendar.GoTo(day);
        };
        Side.Month.Stepped += calendar.GoToMonth;
        calendar.Shown += () => Side.Month.Show(calendar.FirstDay, calendar.Day, calendar.BrushesOf);
        Side.Choose(Place.Calendar);
    }

    private void OnSkipFocus(object sender, RoutedEventArgs e)
    {
        SkipOffset.Y = Skip.FocusState == FocusState.Unfocused ? -80 : 0;
    }

    private void OnSkip(object sender, RoutedEventArgs e)
    {
        if (FocusManager.FindFirstFocusableElement(ListArea) is UIElement first) first.Focus(FocusState.Keyboard);
    }

    // The page on screen has another name.
    internal event Action? Renamed;

    internal string Title => choices.Translate(place.Title);
    internal string Translate(string text) => choices.Translate(text);

    internal string AppLanguage
    {
        get => choices.Language;
        set
        {
            choices.Language = value;
            Side.Translate(choices.Translate);
            ShowAccountNotice();
            Skip.Content = Translate("Skip to content");
            Top.Title = Title;
            Renamed?.Invoke();
        }
    }

    private Section? Current => sections.GetValueOrDefault(place);

    // The data cannot be read any more until the app has a connection.
    internal event Action? Locked;

    internal bool IsLocked => copyState == OfflineCopy.Locked;

    internal NoteSection Notes => (NoteSection)sections[Place.Notes];
    private ContactSection Contacts => (ContactSection)sections[Place.Contacts];
    private TaskSection Tasks => (TaskSection)sections[Place.Tasks];
    internal SessionState TaskSession => session;

    // A refreshed session object or an expired login does not change who owns
    // locally readable notes. Use the same account boundary as MainWindow.
    internal bool CanReadNotes(SessionState owner)
    {
        static (string User, string Server, bool Hosted)? Account(SessionState state) => state switch
        {
            SessionState.SignedIn s => (s.Username, s.ServerUrl, s.Hosted),
            SessionState.Ended s => (s.Username, s.ServerUrl, s.Hosted),
            _ => null,
        };
        return !IsLocked && Account(session) is { } account && Account(owner) is { } source && account == source;
    }

    private ItemEditor? Editor => EditorArea.Content as ItemEditor ?? Notes.InlineEditor ?? Tasks.InlineEditor ?? Contacts.InlineEditor;
    internal bool IsEditing => Editor is not null || WelcomePage is not null;
    internal bool CanManageLists => session is SessionState.SignedIn { Hosted: false, Access: AccountAccess.ReadWrite };

    internal bool HasUnsavedText => Editor?.HasUnsavedText == true;
    internal bool CanDeleteKept(SessionState.Ended owner) =>
        ReferenceEquals(session, owner) && !IsLocked && !IsEditing && !HasUnsavedText && !Side.EditingList &&
        !IsSaving && !SavingLabel && !writingList && CopyStatus is { CopyState: not (OfflineCopy.Locked or OfflineCopy.Failed) };
    internal bool WritingExport { get; set; }
    internal bool IsSaving => settingUpNotebook || WritingExport || HoldingSettings || savingSettings || Editor?.IsSaving == true;
    internal Task<bool> FlushNote() => Editor?.FlushNote() ?? Task.FromResult(true);

    internal string? TextIsLost() => HasUnsavedText ? $"The open {Editor!.Kind} is not saved." : null;

    // What would be lost if the app ended now. Null if nothing.
    internal string? WhatIsLost()
    {
        var count = waiting.Count(change => !change.Stored);
        var lost = new[]
        {
            IsSaving || SavingLabel ? "A change is still being saved." : TextIsLost(),
            count > 0 ? NotConfirmed(count) : null,
        };
        return lost.Any(text => text is not null) ? string.Join(' ', lost.OfType<string>()) : null;
    }

    private static string NotConfirmed(int count) =>
        $"{(count == 1 ? "1 change is" : $"{count} changes are")} not confirmed by the server.";

    internal void SetSession(SessionState newSession, bool isNowStored)
    {
        ClearAccountNotice();
        var wasSignedIn = session is SessionState.SignedIn;
        welcomeRequest++;
        WelcomeEntry.Visibility = Visibility.Collapsed;
        if (!ReferenceEquals(session, newSession)) CloseWelcome();
        if (!CanReadNotes(newSession))
        {
            Notes.ResetFilter();
            Notes.ClearPreview();
            Editor?.ResetNotePreview();
        }
        Editor?.Labels?.DismissSuggestions();
        ClearNoteLinks();
        if (!SameOwnerForConnections(newSession)) checkedConnections = false;
        (session, isStored) = (newSession, isNowStored);
        LoadLabelColors();
        CopyStatus = null;
        ReadPlanning();
        ReadHolidays();
        LoadSync();
        if (place == Place.Admin && wasSignedIn != (session is SessionState.SignedIn)) Show(place);
        ((NoteSection)sections[Place.Notes]).ShowAccess();
        Side.AllowListCreation(CanManageLists && !SetupPending);
        if (SectionArea.Content is SettingsPage settings) settings.SetSession(session);
        ShowAccount();
        if (session is SessionState.SignedIn)
        {
            Editor?.OnSignedIn();
            Contacts.RefreshPreview();
            RefreshNoteLinks();
            if (IsLoaded && Dates.Settings is null) ReadSettings();
        }
        else settingsRequest++;
    }

    private void ShowAccount()
    {
        ShowWorkspace();
        var (name, note) = session switch
        {
            SessionState.SignedIn { Access: AccountAccess.ReadOnly } s => (s.Username, null),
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
        // Each MainPage belongs to just one account. Hide its move notice while signed out or locked.
        MoveFeedback.Visibility = VisibleIf(session is SessionState.SignedIn && !IsLocked);
        Top.SetAccount(name);
        Side.SetAccount(session is SessionState.SignedIn { Hosted: true } or SessionState.Ended { Hosted: true });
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
        // ShowEndedBanner owns both the confirmed notice and its generic read-only fallback.
        if (session is not SessionState.SignedIn { Access: AccountAccess.ReadOnly })
        {
            AccountNote.Message = note;
            AccountNote.IsOpen = note is not null && (!isWaiting || (isAccessLate && !isLocked));
        }
        SignInButton.Visibility = VisibleIf(session is SessionState.Ended);

        ShowEndedBanner();
        if (Current is CalendarSection calendar && calendar.Collections.Any(c => c.Provider is not null))
        {
            calendar.ShowProviders();
            ShowLists();
        }
        Tasks.ShowLock(isLocked);
        Contacts.ShowLock(isLocked);
        if (EditorArea.Content is ItemEditor modal) modal.SetContactLocked(isLocked);
        ShowSectionAvailability();
    }

    private void ShowSectionAvailability()
    {
        // An offline start can restore the queue without any lists. Keep Settings
        // and open drafts reachable, and never hide data already read in this run.
        var missing = awaitingFirstSync && Current is { Collections.Length: 0 };
        var hide = (IsLocked || missing) && Current is not null && Notes.InlineEditor is null && Tasks.InlineEditor is null
            && !Contacts.HasLockedDraft;
        if (hide)
        {
            var queued = CopyStatus?.WaitingChanges ?? waiting.Length;
            var count = queued switch
            {
                0 => "",
                1 => " 1 change is pending.",
                _ => $" {queued} changes are pending.",
            };
            UnavailableText.Text = IsLocked ? "Connect to the internet to see your data."
                : CopyStatus?.Phase == SyncPhase.Failed ? $"Could not load your data. Try syncing again.{count}"
                : CopyStatus?.Phase == SyncPhase.Syncing ? $"Loading your data…{count}"
                : $"You’re offline. Reconnect to load your data.{count}";
        }
        UnavailableText.Visibility = VisibleIf(hide);
        SectionArea.Visibility = VisibleIf(!hide);
    }

    internal void OnCoreChanged(CoreChange change)
    {
        foreach (var section in sections.Values) section.OnCoreChanged(change);
        if (change == CoreChange.Contacts) Contacts.RefreshPreview();
        // The editor keeps its links through Markdown autosaves. Sync still
        // checks for changes from another device.
        if (change is CoreChange.Contacts or CoreChange.Notes)
            RefreshNoteLinks(force: change != CoreChange.Notes || Notes.InlineEditor is null);
        if (change == CoreChange.Tasks) ShowPlanning(reload: true);
        // After signing in again, what was open is only there again once it was read.
        // Inline contacts also need revision and photo refreshes, handled above.
        if (change is not (CoreChange.Session or CoreChange.Sync) && Editor != Contacts.InlineEditor)
            Editor?.OnAccessChanged();
        if (change == CoreChange.Sync) LoadSync();
    }

    private void LoadSync()
    {
        // The switch waits for its own readback before restoring keyboard focus.
        // Coalesce notifications until that read has completed.
        if (ChangingOfflineCopy) deferredSync = true;
        else Try(RefreshSync);
    }

    private bool SameOwnerForConnections(SessionState next) =>
        session is SessionState.SignedIn a && next is SessionState.SignedIn b &&
        a.Username == b.Username && a.ServerUrl == b.ServerUrl && a.Hosted == b.Hosted &&
        b.Access != AccountAccess.Unconfirmed;

    // Discover sources once after login or unlock. The core handles refreshes
    // only after the server has confirmed support.
    private async Task DiscoverConnections()
    {
        try { await core.CalendarConnections(); }
        catch (CoreException) { } // Settings offers an explicit check with error reporting.
    }

    private async Task RefreshSync()
    {
        // A notification can race the explicit read after changing the offline copy.
        var request = ++syncRequest;
        var status = await core.SyncStatus();
        if (request != syncRequest) return;
        var previous = CopyStatus;
        var couldReview = PlanningSynced;
        CopyStatus = status;
        if (couldReview != PlanningSynced && Current is CalendarSection calendar) calendar.ShowProviders();
        if (status.CopyState == OfflineCopy.Locked) checkedConnections = false;
        else if (!checkedConnections && status.Phase == SyncPhase.Idle && status.LastSynced is not null &&
                 session is SessionState.SignedIn { Access: not AccountAccess.Unconfirmed })
        {
            checkedConnections = true;
            Try(DiscoverConnections);
        }
        var syncing = status.Phase == SyncPhase.Syncing;
        if (syncing) Notes.InlineEditor?.RefreshNoteMoves();
        // Keep the explanation visible during automatic retries. Turning on a
        // copy while offline also cannot populate it until the first sync.
        awaitingFirstSync = status.Phase != SyncPhase.Idle && status.LastSynced is null;
        if (status.CopyState != copyState)
        {
            copyState = status.CopyState;
            if (IsLocked) ClearNoteLinks();
            ReadPlanning();
            ReadHolidays();
            LoadLabelColors();
            if (SectionArea.Content is SettingsPage settings) settings.ShowDetails();
            ShowAccount();
            if (IsLocked)
            {
                Editor?.Labels?.DismissSuggestions();
                Notes.ClearPreview();
                Editor?.ResetNotePreview();
                Locked?.Invoke();
            }
            else if (IsLoaded && Dates.Settings is null) ReadSettings();
        }
        else
        {
            ShowSectionAvailability();
            if (SectionArea.Content is SettingsPage current)
            {
                current.ShowOfflineCopy();
                current.ShowImportAccess(ManagedList.SyncFinished(previous, status));
                current.RefreshSubscription(previous, status);
                current.ShowInviteAccess();
                current.RefreshInboxAccess();
                current.RefreshTwoFactorAccess();
                current.OnBirthdaySync(previous, status);
            }
        }
        ShowPlanning();
        // A notice-only change may arrive as Sync with unchanged counters.
        RefreshAccountNotice();
        if (IsLocked || copyState == OfflineCopy.Failed) CloseWelcome();
        else WelcomePage?.ShowImportAccess();
        var changes = await core.WaitingChanges();
        if (request != syncRequest) return;
        couldReview = PlanningSynced;
        waiting = changes;
        if (couldReview != PlanningSynced && Current is CalendarSection currentCalendar) currentCalendar.ShowProviders();
        RefreshNoteLinks(force: ManagedList.SyncFinished(previous, status));
        // The reason can change without a new count or sync phase.
        if (SectionArea.Content is SettingsPage subscription)
        {
            subscription.ShowPlanWait();
            subscription.ShowBirthdayAccess();
        }
        Top.ShowSync(status, needsAnswer: waiting.Any(change => change.State is not WaitingState.Waiting));
        // Each try to sync without a connection begins as if there was one.
        if (!syncing)
        {
            var wasOffline = isOffline;
            isOffline = status.Phase == SyncPhase.Offline;
            if (IsLoaded && wasOffline && !isOffline && !HasDayBounds) ReadSettings();
        }
        // Offline waits need no notice unless a plan limit also prevents sync.
        Waiting.Show(copyState == OfflineCopy.Locked ? []
            : [.. waiting.Where(change => !isOffline || change.State is not WaitingState.Waiting ||
                (session is SessionState.SignedIn && WaitingNotes.IsPlanWait(change)))]);
        Editor?.OnWaiting(waiting);
        ShowPlanning();
        CheckFirstNotebook();
        CheckWelcome();
    }

    internal bool CanChangeOccurrence(EventDetails item) =>
        !IsLocked && session is SessionState.SignedIn { Access: AccountAccess.ReadWrite }
        && Current is CalendarSection calendar && !calendar.IsPending(item)
        && !waiting.Any(change => change.State is WaitingState.Waiting
            && change.Content is WaitingContent.ForEvent pending
            && (pending.Revision == item.Revision || pending.OccurrenceId == item.OccurrenceId));

    internal bool CanMoveEvent(SessionState owner, EventDetails item) =>
        CanMoveBetweenLists(owner) && CanChangeOccurrence(item)
        && Current is CalendarSection calendar && !unconfirmedLists.ContainsKey(calendar);

    internal void OnTasksLoaded() => Editor?.OnTasksLoaded();

    internal bool CanMoveTask(SessionState owner, TaskDetails task, ItemEditor editor) =>
        Editor == editor && Current == Tasks && CanMoveBetweenLists(owner) && waiting.Length == 0
        && !unconfirmedLists.ContainsKey(Tasks) && Tasks.CanMove(task);

    internal bool CanMoveNote(SessionState owner, NoteDetails note, bool allowSyncing = false) =>
        CanMoveBetweenLists(owner, allowSyncing) && Current == Notes && !unconfirmedLists.ContainsKey(Notes)
        && note.CanWrite && !Notes.IsPending(note) && !waiting.Any(change => change.Content is WaitingContent.ForNote pending
            && (pending.NoteId == note.NoteId || pending.Revision == note.Revision));

    private bool CanMoveBetweenLists(SessionState owner, bool allowSyncing = false) =>
        ReferenceEquals(owner, session) && CanManageLists && owner is SessionState.SignedIn { Remembered: true }
        && isStored && !writingList && !HoldingSettings && !IsLocked
        && CopyStatus is { LastSynced: not null, WaitingChanges: 0,
            CopyState: not (OfflineCopy.Locked or OfflineCopy.Failed) } status
        && (status.Phase == SyncPhase.Idle || (allowSyncing && status.Phase == SyncPhase.Syncing));

    internal void ShowMoveWarning(string message)
    {
        MoveWarning.Message = message;
        MoveWarning.IsOpen = true;
    }

    internal void Edit(EditorForm form, string? replaces = null, bool refreshingContact = false)
    {
        if (!refreshingContact) HideWelcomeEntry();
        if (WelcomePage is not null || PlanningBusy) return;
        if (!refreshingContact)
        {
            Planner.Cancel();
            Problem.IsOpen = false;
        }
        form.LabelInput?.Connect(this);
        if (form is NoteForm note) note.PreviewPage = this;
        if (form is EventForm events && replaces is null) events.Connect(this);
        var editor = new ItemEditor(core, form, replaces, focusFirst: !refreshingContact);
        if (IsLocked) editor.SetContactLocked(true);
        // An answer may come after the user has left this editor and opened another one.
        editor.Closed += () => Unless(Editor != editor, CloseEditor);
        editor.Reopened += stored =>
        {
            if (Editor != editor) return;
            if (Tasks.InlineEditor == editor) CloseEditor();
            Edit(stored);
        };
        editor.SignInRequested += signInAgain;
        if (form is ContactForm contact && !form.IsNew && replaces is null && Current == Contacts && EditorArea.Content is null)
        {
            contact.PhotoPickFinished += () =>
            {
                if (IsLocked && Contacts.InlineEditor == editor) ShowAccount();
            };
            if (refreshingContact && Contacts.InlineEditor is { } previous) editor.KeepContactPosition(previous);
            contact.PreviewChanged += () => RefreshNoteLinks();
            Contacts.Host(editor);
            RefreshNoteLinks();
            if (IsLocked) ShowAccount();
            return;
        }
        if (form is TaskExpansion row)
        {
            Tasks.Host(row.Line, editor);
            return;
        }
        if (form is NoteForm && Current == Notes)
        {
            if (replaces is null) editor.ConnectNote(this);
            Notes.Host(editor);
            RefreshNoteLinks();
            return;
        }
        if (form is TaskForm task)
        {
            if (replaces is null) task.Connect(this, editor);
            else task.ExplainKeptTask();
        }
        EditorArea.Content = editor;
        ShowPane(false, form is EventForm or TaskForm or ContactForm { IsNew: true });
    }

    internal void CloseEditor()
    {
        if (!IsEditing) return;
        EditorArea.Content = null;
        if (Contacts.InlineEditor is not null)
        {
            Contacts.Host(null);
            if (Problem.Message == ContactSection.DraftWarning) Problem.IsOpen = false;
            ShowSectionAvailability();
        }
        if (Tasks.InlineEditor is not null)
        {
            Tasks.CloseRow();
            if (Problem.Message == TaskSection.DraftWarning) Problem.IsOpen = false;
            ShowAccount();
        }
        if (Notes.InlineEditor is not null)
        {
            Notes.Host(null);
            ShowAccount();
        }
        ShowPane(true);
        UpdateLayout();
        Current?.OnEditorClosed();
        RefreshNoteLinks();
    }

    // The workspace is only a backdrop. Its shortcuts and sign-out controls
    // must not be reachable behind an event or task draft.
    private void ShowPane(bool show, bool modal = false)
    {
        Workspace.IsEnabled = Workspace.IsHitTestVisible = show;
        EditorLayer.Visibility = VisibleIf(!show);
        Shade.Visibility = VisibleIf(modal);
        EditorArea.MaxWidth = modal ? 672 : double.PositiveInfinity;
        EditorArea.MaxHeight = modal ? 704 : double.PositiveInfinity;
        EditorArea.Margin = modal ? new Thickness(16) : new Thickness(16, 12, 16, 16);
        ShowWorkspace();
    }

    private void ShowWorkspace() =>
        Workspace.Visibility = VisibleIf(EditorArea.Content is null ||
            (Shade.Visibility == Visibility.Visible && !IsLocked && session is SessionState.SignedIn));

    private void SignOut() => Try(async () =>
    {
        if (PlanningBusy) return;
        if (settingUpNotebook) { Tell(Translate("Wait for notebook setup to finish before logging out.")); return; }
        if (Importing) { Tell("Finish or cancel the import before logging out."); return; }
        if (WritingExport) { Tell("Wait for the export to finish before logging out."); return; }
        if (savingSettings || SavingLabel || ChangingOfflineCopy || ChoosingFree || SendingInvite || ChangingTwoFactor) { Tell("Wait for settings to finish saving before logging out."); return; }
        if (!Contacts.Leave() || !Tasks.LeaveRow() || !await LeaveNote()) return;
        var warning = Dates.Settings switch
        {
            { Unsent: true } => "Logging out discards unsent settings and removes your data from this device.",
            null => "Settings could not be verified. Logging out discards any unsent settings and removes your data from this device.",
            _ => "Your data is removed from this device.",
        };
        if (!await Messages.Confirm(XamlRoot, "Log out?", warning, "Log out") || PlanningBusy) return;
        try
        {
            await core.SignOut(discardWaitingChanges: false);
        }
        catch (CoreException.WaitingChanges waiting)
        {
            if (await Messages.Confirm(
                XamlRoot, "Lose unsaved changes?", NotConfirmed(waiting.count), "Log out anyway"))
            {
                await core.SignOut(discardWaitingChanges: true);
            }
        }
    });

    // Runs work the user or the core started, and shows what went wrong.
    internal async void Try(Func<Task> work) => await Run(work);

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
            Tell(Messages.For(error));
        }
    }

    internal void Tell(string problem)
    {
        Problem.Message = problem;
        Problem.IsOpen = true;
    }

    // Unlike a page error this warning still applies after leaving Settings or opening an editor.
    internal void ShowNotificationWarning(bool blocked)
    {
        NotificationWarning.Message = Messages.NoNotifications;
        NotificationWarning.IsOpen = blocked;
    }

    internal void OnTimeChanged()
    {
        ClearAccountNotice();
        foreach (var section in sections.Values) section.OnTimeChanged();
        LoadSync();
    }

    internal async Task<bool> VisibleContact(SessionState owner, string id)
    {
        bool CurrentOwner() => IsLoaded && !IsLocked && ReferenceEquals(session, owner);
        if (!CurrentOwner()) return false;
        try
        {
            await Contacts.LoadCollections();
            if (!CurrentOwner()) return false;
            var details = await core.ContactDetails(id);
            return CurrentOwner() && Contacts.Collections.Any(book => book.IsShown && book.Id == details.Draft.BookId);
        }
        catch (CoreException) { return false; }
    }

    internal void OpenBirthdayContact(SessionState owner, string? id)
    {
        if (!IsLoaded || IsLocked || !ReferenceEquals(session, owner) || owner is not SessionState.SignedIn ||
            place != Place.Calendar || Editor is not { Kind: "event", HasUnsavedText: false } ||
            IsSaving || SavingLabel || writingList || Messages.IsAsking || !Contacts.Leave()) return;
        CloseEditor();
        Side.Choose(Place.Contacts);
        if (id is not null) WhenSectionLoaded(Contacts, owner, () => Contacts.OpenLinked(id, owner));
    }

    // Unless an editor is open: what was typed there comes first.
    internal void Open(ReminderTarget target) => Try(async () =>
    {
        HideWelcomeEntry();
        if (WelcomePage is not null && !Importing) CloseWelcome();
        if (!Contacts.Leave() || Editor is not null) return;
        if (HoldingSettings)
        {
            // Resume the most recent reminder click only in this same session.
            deferredReminder = target;
            return;
        }
        var (page, id) = target switch
        {
            ReminderTarget.ForTask task => (Place.Tasks, task.TaskId),
            ReminderTarget.ForEvent item => (Place.Calendar, item.OccurrenceId),
            _ => throw new InvalidOperationException(),
        };
        Side.Choose(page);
        // After a start without a window they may not be there yet.
        await sections[page].LoadCollections();
        if (HoldingSettings) deferredReminder ??= target;
        else if (place == page && !IsEditing) await sections[page].Open(id);
    });

    internal bool ReminderSound => reminders.ReminderSound;
    internal bool SetReminderSound(bool enabled) => reminders.SetReminderSound(enabled);
    internal int SnoozeMinutes => reminders.SnoozeMinutes;
    internal bool SetSnoozeMinutes(int minutes) => reminders.SetSnoozeMinutes(minutes);

    private async void OpenReminders() => await Messages.Show(XamlRoot, "Reminders", new SettingsView(reminders));

    // Shows what was typed on top of what is there now.
    private void OpenWaiting(WaitingChange change) => Try(async () =>
    {
        if (HoldingSettings || IsLocked || !Contacts.Leave() || IsEditing) return;
        var owner = session;
        // The note may be older than the last sync, and the change saved or on its way again.
        var changes = await core.WaitingChanges();
        if (HoldingSettings || IsLocked || IsEditing || !ReferenceEquals(session, owner) ||
            changes.FirstOrDefault(entry => entry.ChangeId == change.ChangeId)
            is not { State: not WaitingState.Waiting } entry) return;
        var page = entry.Content switch
        {
            WaitingContent.ForTask => Place.Tasks,
            WaitingContent.ForContact => Place.Contacts,
            WaitingContent.ForNote => Place.Notes,
            _ => Place.Calendar,
        };
        Side.Choose(page);
        var section = sections[page];
        await section.LoadCollections();
        var form = await section.FormFor(entry);
        if (form is not null && place == page && !IsEditing && !HoldingSettings && !IsLocked &&
            ReferenceEquals(session, owner)) Edit(form, entry.ChangeId);
    });

    // A change made in a list. False if it was not saved, and then a note says so.
    internal async Task<bool> Save(string title, Func<Task<SaveResult>> call)
    {
        var isSaved = false;
        await Run(async () =>
        {
            Problem.IsOpen = false;
            var result = await call();
            isSaved = result is SaveResult.Saved or SaveResult.Waiting;
            if (isSaved) return;
            Tell(result is SaveResult.Refused refused
                ? Messages.NotSaved(Messages.Quoted(title), refused.Reason)
                : $"{Messages.Quoted(title)} was changed elsewhere. Try again.");
        });
        return isSaved;
    }

    private Task Retry(WaitingChange change) => Run(async () =>
    {
        Problem.IsOpen = false;
        try
        {
            if (IsLocked) return;
            if (session is SessionState.Ended)
            {
                Tell("Your session ended. Sign in again.");
                return;
            }
            if (session is not SessionState.SignedIn owner) return;
            if (await core.RetryChange(change.ChangeId) is not SaveResult.Waiting pending) return;
            // A manual check can reveal a plan limit for a previously unanswered change.
            // Use the current queue entry, not the banner that initiated the check.
            if (!IsLoaded || IsLocked || !ReferenceEquals(session, owner)) return;
            var entry = (await core.WaitingChanges()).FirstOrDefault(row => row.ChangeId == pending.ChangeId);
            if (!IsLoaded || IsLocked || !ReferenceEquals(session, owner) ||
                entry is not { State: WaitingState.Waiting } || WaitingNotes.IsPlanWait(entry)) return;
            Tell("The server did not answer.");
        }
        catch (CoreException.NotFound)
        {
            // It is settled already.
        }
    });

    private void Discard(WaitingChange change) => Try(async () =>
    {
        // This is the only place that still has what was typed, also if it cannot be read.
        if (!WaitingNotes.IsDeletion(change) && !await Messages.Confirm(XamlRoot, "Discard changes?", null, "Discard")) return;
        try
        {
            await core.DiscardChange(change.ChangeId);
        }
        catch (CoreException.NotFound)
        {
            // It is settled already.
        }
    });

    private void OnSignInAgain(object sender, RoutedEventArgs e) => signInAgain();

    internal async Task<bool> LeaveNote()
    {
        if (Contacts.InlineEditor is not null) return Contacts.Leave();
        if (Notes.InlineEditor is not { } editor) return !IsEditing;
        if (!await editor.FlushNote() || Editor != editor || editor.HasUnsavedText) return false;
        CloseEditor();
        return true;
    }

    private async void Navigate(Place chosen)
    {
        HideWelcomeEntry();
        if (HoldingSettings || WelcomePage is not null)
        {
            if (chosen != place) Side.Choose(place);
            return;
        }
        if (Contacts.InlineEditor is not null)
        {
            if (chosen == place) return;
            if (!Contacts.Leave())
            {
                Side.Choose(place);
                return;
            }
        }
        if (Tasks.InlineEditor is not null)
        {
            if (chosen == place) return;
            if (!Tasks.LeaveRow())
            {
                Side.Choose(place);
                return;
            }
        }
        if (chosen == place && Notes.InlineEditor is not null) return;
        if (Notes.InlineEditor is not null)
        {
            Side.Choose(place);
            if (await LeaveNote()) Side.Choose(chosen);
            return;
        }
        Show(chosen);
    }

    private void Show(Place chosen)
    {
        if (chosen != place)
        {
            if (place == Place.Notes) Notes.ResetFilter();
            notesVisit++;
            sawNotebook = false;
        }
        place = chosen;
        Problem.IsOpen = false;
        SectionArea.Content = Current is { } section ? section
            : place == Place.Admin && session is SessionState.SignedIn { Hosted: false } account
                ? new AdminPage(core, this, account.ServerUrl)
            : place == Place.Settings ? new SettingsPage(core, this, session, OpenReminders) : new NotYetView(place);
        Top.Title = Title;
        ShowLists();
        ShowAccount();
        Current?.Start();
        RefreshNoteLinks();
        ShowPlanning(reload: true);
        CheckFirstNotebook();
        Renamed?.Invoke();
    }

    // The lists of this section, or how much is in them, may be others than before.
    internal void ShowCollections(Section section)
    {
        if (section == Notes)
        {
            readNotebooks = true;
            Notes.ShowBooks();
        }
        if (section != Current) return;
        if (section is CalendarSection) ShowPlanning();
        ShowSectionAvailability();
        ShowLists();
        CheckFirstNotebook();
    }

    internal void RevealNotebooks()
    {
        if (Current == Notes) Side.RevealNotebooks();
    }

    internal void MarkNotebooks()
    {
        if (Current == Notes) Side.MarkBooks(Notes.Filter);
    }

    private void ShowLists()
    {
        Side.AllowListCreation(CanManageLists && !SetupPending);
        var lists = Current?.Collections ?? [];
        if (Current is CalendarSection calendar && !calendar.CanShowProviders)
            lists = [.. lists.Where(list => list.Provider is null)];
        Side.ShowLists(place, lists, Current?.Preferred, listId => Current?.CountOf(listId),
            CanManageLists && !IsLocked, Notes.Filter);
        if (Current is { } section && unconfirmedLists.TryGetValue(section, out var pending)
            && section.Collections.Any(list => list.Id == pending.Id)) unconfirmedLists.Remove(section);
    }

    internal static void Unless(bool condition, Action action)
    {
        if (!condition) action();
    }

    private static Visibility VisibleIf(bool visible) => visible ? Visibility.Visible : Visibility.Collapsed;
}

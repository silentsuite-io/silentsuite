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
public sealed partial class MainPage : UserControl
{
    private readonly CoreClient core;
    private readonly Reminders reminders;
    private readonly Action signInAgain;
    private readonly Section[] sections; // In the order of the pane.
    private Section current;
    private WaitingChange[] waiting = [];
    private bool isOffline = true; // Until the server has answered.
    private SessionState session = new SessionState.Opening();
    private bool isStored = true;
    private OfflineCopy copyState = OfflineCopy.Kept;
    // A start can be without access until the hosted service has answered. Only a long wait is shown.
    private readonly DispatcherTimer accessWait = new() { Interval = TimeSpan.FromSeconds(5) };
    private bool isAccessLate;

    internal MainPage(CoreClient core, Reminders reminders, Action signInAgain)
    {
        this.core = core;
        this.reminders = reminders;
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
        sections = [new CalendarSection(core, this), new TaskSection(core, this), new ContactSection(core, this)];
        current = sections[0];
        Sections.SelectedIndex = 0;
        ShowSection();
        LoadSync();
    }

    // The data cannot be read any more until the app has a connection.
    internal event Action? Locked;

    internal bool IsLocked => copyState == OfflineCopy.Locked;

    private ItemEditor? Editor => EditorArea.Content as ItemEditor;
    internal bool IsEditing => Editor is not null;

    internal bool HasUnsavedText => Editor?.HasUnsavedText == true;
    internal bool IsSaving => Editor?.IsSaving == true;

    internal string? TextIsLost() => HasUnsavedText ? $"The open {Editor!.Kind} is not saved." : null;

    // What would be lost if the app ended now. Null if nothing.
    internal string? WhatIsLost()
    {
        var count = waiting.Count(change => !change.Stored);
        var lost = new[]
        {
            IsSaving ? "A change is still being saved." : TextIsLost(),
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
        SectionArea.Visibility = VisibleIf(!isLocked);
    }

    internal void OnCoreChanged(CoreChange change)
    {
        foreach (var section in sections) section.OnCoreChanged(change);
        // After signing in again, what was open is only there again once it was read.
        if (change is not (CoreChange.Session or CoreChange.Sync)) Editor?.OnAccessChanged();
        if (change == CoreChange.Sync) LoadSync();
    }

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
            if (IsLocked) Locked?.Invoke();
        }
        waiting = await core.WaitingChanges();
        // Each try to sync without a connection begins as if there was one.
        if (!syncing) isOffline = status.Phase == SyncPhase.Offline;
        // Without a connection it is no news that changes wait. While locked, nothing can be done.
        Waiting.Show(copyState == OfflineCopy.Locked ? []
            : [.. waiting.Where(change => !isOffline || change.State is not WaitingState.Waiting)]);
        Editor?.OnWaiting(waiting);
    });

    internal void Edit(EditorForm form, string? replaces = null)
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

    internal void CloseEditor()
    {
        if (!IsEditing) return;
        EditorArea.Content = null;
        ShowPane(true);
        UpdateLayout();
        current.OnEditorClosed();
    }

    // The editor has the whole width. Signing out from the pane would lose what it holds.
    private void ShowPane(bool show)
    {
        ListArea.Visibility = Pane.Visibility = VisibleIf(show);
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

    internal void TakeBack(string problem)
    {
        if (Problem.Message == problem) Problem.IsOpen = false;
    }

    internal void OnTimeChanged()
    {
        foreach (var section in sections) section.OnTimeChanged();
        LoadSync();
    }

    // Unless an editor is open: what was typed there comes first.
    internal void Open(ReminderTarget target) => Try(async () =>
    {
        if (IsEditing) return;
        var (index, id) = target switch
        {
            ReminderTarget.ForTask task => (1, task.TaskId),
            ReminderTarget.ForEvent item => (0, item.OccurrenceId),
            _ => throw new InvalidOperationException(),
        };
        Sections.SelectedIndex = index;
        // After a start without a window they may not be there yet.
        await sections[index].LoadCollections();
        await sections[index].Open(id);
    });

    private async void OnSettings(object sender, RoutedEventArgs e) =>
        await Messages.Show(XamlRoot, "Settings", new SettingsView(reminders));

    // Shows what was typed on top of what is there now.
    private void OpenWaiting(WaitingChange change) => Try(async () =>
    {
        if (IsEditing) return;
        // The note may be older than the last sync, and the change saved or on its way again.
        waiting = await core.WaitingChanges();
        if (waiting.FirstOrDefault(entry => entry.ChangeId == change.ChangeId)
            is not { State: not WaitingState.Waiting } entry) return;
        Sections.SelectedIndex = entry.Content switch
        {
            WaitingContent.ForTask => 1,
            WaitingContent.ForContact => 2,
            _ => 0,
        };
        var section = sections[Sections.SelectedIndex];
        await section.LoadCollections();
        var form = await section.FormFor(entry);
        if (form is not null && !IsEditing) Edit(form, entry.ChangeId);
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
            if (await core.RetryChange(change.ChangeId) is not SaveResult.Waiting) return;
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

    private void OnSync(object sender, RoutedEventArgs e) => Try(core.SyncNow);

    private void OnSignInAgain(object sender, RoutedEventArgs e) => signInAgain();

    private void OnSectionSelected(object sender, SelectionChangedEventArgs e)
    {
        // Ctrl and a click would leave none selected.
        if (Sections.SelectedIndex < 0) Sections.SelectedIndex = Array.IndexOf(sections, current);
        else if (current != sections[Sections.SelectedIndex]) ShowSection();
    }

    private void ShowSection()
    {
        current = sections[Sections.SelectedIndex];
        Problem.IsOpen = false;
        SectionArea.Content = current;
        ShowCollections(current);
        current.Start();
    }

    internal void ShowCollections(Section section)
    {
        if (section == current) CollectionList.ItemsSource = section.Collections;
    }

    private void OnCollectionToggled(object sender, RoutedEventArgs e)
    {
        var box = (CheckBox)sender;
        // The first Checked event comes from the binding, not from the user.
        if (box.DataContext is not Collection item || item.IsShown == (box.IsChecked == true)) return;
        item.IsShown = box.IsChecked == true;
        current.ShowItems();
    }

    internal static void Unless(bool condition, Action action)
    {
        if (!condition) action();
    }

    private static Visibility VisibleIf(bool visible) => visible ? Visibility.Visible : Visibility.Collapsed;
}

// SPDX-License-Identifier: AGPL-3.0-only
using Microsoft.UI.Dispatching;
using Microsoft.UI.Windowing;
using Microsoft.UI.Xaml;
using SilentSuite.Core;

namespace SilentSuite;

public sealed partial class MainWindow : Window
{
    private readonly CoreClient core;
    private readonly SessionFile? stored; // Null for the made-up account.
    private CalendarPage? calendar;
    private (string Name, string Server) account; // The one `calendar` shows.
    private SessionState? session;
    private bool mayClose;
    private bool isClosed;

    internal MainWindow(CoreClient core, SessionFile? stored = null)
    {
        this.core = core;
        this.stored = stored;
        InitializeComponent();
        ExtendsContentIntoTitleBar = true;
        SetTitleBar(AppTitleBar);
        AppWindow.SetIcon(Path.Combine(AppContext.BaseDirectory, "Assets", "SilentSuite.ico"));

        core.SetListener(new UiListener(DispatcherQueue, OnCoreChanged));
        AppWindow.Closing += OnClosing;
        Closed += (_, _) =>
        {
            isClosed = true;
            core.ClearListener();
            core.Dispose();
        };
        ShowSession();
    }

    internal void BringForward()
    {
        if (isClosed) return;
        if (AppWindow.Presenter is OverlappedPresenter { State: OverlappedPresenterState.Minimized } window)
        {
            window.Restore();
        }
        Activate();
        SingleInstance.SetForegroundWindow(WinRT.Interop.WindowNative.GetWindowHandle(this));
    }

    private void OnCoreChanged(CoreChange change)
    {
        if (isClosed) return;
        if (change == CoreChange.Session) ShowSession();
        else calendar?.OnCoreChanged(change);
    }

    private async void ShowSession()
    {
        session = await core.SessionState();
        if (isClosed) return;
        if (session is SessionState.Opening) return; // The window stays empty for this moment.
        if (session is SessionState.SignedOut)
        {
            calendar = null;
            Body.Content = new SignInView(core, isUnreadable: stored?.IsUnreadable == true);
            return;
        }
        var now = session switch
        {
            SessionState.SignedIn s => (s.Username, s.ServerUrl),
            SessionState.Ended s => (s.Username, s.ServerUrl),
            _ => default,
        };
        // After a session ended, someone else may sign in.
        if (calendar is null || now != account) calendar = new CalendarPage(core, SignInAgain);
        account = now;
        calendar.SetSession(session, isNowStored: stored?.IsNotStored != true);
        Body.Content = calendar;
    }

    private void SignInAgain() => Body.Content = new SignInView(
        core, session as SessionState.Ended, () => Body.Content = calendar, () => calendar?.HasUnsavedText == true);

    // What the core could not store is gone when it ends, and so is what was typed in an editor.
    private async void OnClosing(AppWindow sender, AppWindowClosingEventArgs e)
    {
        if (mayClose || calendar?.WhatIsLost() is not { } lost) return;
        e.Cancel = true;
        BringForward();
        if (!await Messages.Confirm(Content.XamlRoot, "Lose unsaved changes?", lost, "Close anyway")) return;
        mayClose = true;
        Close();
    }
}

// The core calls this on a thread of its own.
internal sealed class UiListener(DispatcherQueue queue, Action<CoreChange> changed) : ChangeListener
{
    public void Changed(CoreChange change) => queue.TryEnqueue(() => changed(change));
}

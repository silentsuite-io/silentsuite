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
    private SessionState? session;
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
        calendar ??= new CalendarPage(core, SignInAgain);
        calendar.SetSession(session, isStored: stored?.IsNotStored != true);
        Body.Content = calendar;
    }

    private void SignInAgain() => Body.Content =
        new SignInView(core, session as SessionState.Ended, () => Body.Content = calendar);
}

// The core calls this on a thread of its own.
internal sealed class UiListener(DispatcherQueue queue, Action<CoreChange> changed) : ChangeListener
{
    public void Changed(CoreChange change) => queue.TryEnqueue(() => changed(change));
}

// SPDX-License-Identifier: AGPL-3.0-only
using Microsoft.UI.Dispatching;
using Microsoft.UI.Xaml;
using SilentSuite.Core;

namespace SilentSuite;

public sealed partial class MainWindow : Window
{
    // The made-up account. It uses no network and keeps nothing.
    private readonly CoreClient core = CoreClient.Fake(Dates.Today.ToCivil());
    private CalendarPage? calendar;
    private SessionState? session;
    private bool isClosed;

    public MainWindow()
    {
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
        if (session is SessionState.SignedOut)
        {
            calendar = null;
            Body.Content = new SignInView(core);
            return;
        }
        calendar ??= new CalendarPage(core, SignInAgain);
        calendar.SetSession(session);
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

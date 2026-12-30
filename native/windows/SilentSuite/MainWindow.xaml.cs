// SPDX-License-Identifier: AGPL-3.0-only
using System.Runtime.InteropServices;
using Microsoft.UI.Dispatching;
using Microsoft.UI.Windowing;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Media;
using SilentSuite.Core;
using Windows.UI;
using WinRT.Interop;

namespace SilentSuite;

// With reminders on, closing the window hides it and the app goes on. "Quit" at the icon ends it.
public sealed partial class MainWindow : Window
{
    private readonly CoreClient core;
    private readonly SessionFile? stored; // Null for the made-up account.
    private readonly Reminders reminders;
    private readonly WindowChoices choices;
    private readonly TrayIcon icon;
    private readonly nint handle;
    private readonly WindowProcedure procedure; // Windows calls it as long as the window is there.
    private readonly nint nextProcedure;
    private MainPage? main;
    private (string Name, string Server, bool Hosted) account; // The one `main` shows.
    private SessionState? session;
    private int sessionRequest;
    private bool isBlockTold; // The user knows that Windows does not show the notifications.
    private bool mayClose;
    private bool isClosing;
    private bool isClosed;

    internal MainWindow(CoreClient core, Reminders reminders, WindowChoices choices, SessionFile? stored = null)
    {
        this.core = core;
        this.reminders = reminders;
        this.choices = choices;
        this.stored = stored;
        if (choices.AccentIndex != 0 || choices.IncreaseContrast) ApplyPalette();
        InitializeComponent();
        ShowTitle();
        ExtendsContentIntoTitleBar = true;
        SetTitleBar(Strip);
        Root.RequestedTheme = choices.Theme;
        choices.ThemeChanged += () => Root.RequestedTheme = choices.Theme;
        choices.PaletteChanged += () =>
        {
            ApplyPalette();
            ColorButtons();
        };
        Root.ActualThemeChanged += (_, _) => ColorButtons();
        ColorButtons();
        AppWindow.SetIcon(Path.Combine(AppContext.BaseDirectory, "Assets", "SilentSuite.ico"));

        handle = WindowNative.GetWindowHandle(this);
        icon = new TrayIcon(handle, BringForward, () => DispatcherQueue.TryEnqueue(Quit));
        procedure = OnMessage;
        nextProcedure = SetWindowLongPtrW(handle, -4, Marshal.GetFunctionPointerForDelegate(procedure)); // GWLP_WNDPROC
        reminders.Changed += async () =>
        {
            icon.Show(reminders.IsOn);
            await TellIfBlocked();
        };
        reminders.Opened += OpenReminder;
        reminders.Resume();
        icon.Show(reminders.IsOn);

        core.SetListener(new UiListener(DispatcherQueue, OnCoreChanged));
        Activated += (_, args) =>
        {
            if (!isClosed && !mayClose && args.WindowActivationState != WindowActivationState.Deactivated) main?.RefreshAccountNotice();
        };
        AppWindow.Closing += OnClosing;
        Closed += (_, _) =>
        {
            isClosed = true;
            main?.StopAccountNotice();
            icon.Show(false);
            reminders.Stop();
            core.ClearListener();
            core.Dispose();
        };
        ShowSession();
    }

    private void ShowTitle() =>
        Title = Body.Content is MainPage page ? $"{page.Title} | {Product.Name}" : Product.Name;

    // Windows draws these itself, in the colors of its own theme.
    private void ColorButtons()
    {
        // A final theme change can arrive while Windows tears down the title bar.
        if (mayClose || isClosed) return;
        var bar = AppWindow.TitleBar;
        bar.ButtonBackgroundColor = bar.ButtonInactiveBackgroundColor = Color.FromArgb(0, 0, 0, 0);
        bar.ButtonForegroundColor = bar.ButtonHoverForegroundColor = bar.ButtonPressedForegroundColor = ColorOf("foreground");
        bar.ButtonInactiveForegroundColor = ColorOf("muted");
        bar.ButtonHoverBackgroundColor = ColorOf("surface");
        bar.ButtonPressedBackgroundColor = ColorOf("border");
    }

    private static ResourceDictionary Tokens(string theme)
    {
        var tokens = Application.Current.Resources.MergedDictionaries.First(d => d.ThemeDictionaries.ContainsKey(theme)
            && ((ResourceDictionary)d.ThemeDictionaries[theme]).ContainsKey("primary-strong"));
        return (ResourceDictionary)tokens.ThemeDictionaries[theme];
    }

    internal static SolidColorBrush ThemeBrush(ElementTheme theme, string name) =>
        (SolidColorBrush)Tokens(theme == ElementTheme.Dark ? "Default" : "Light")[name];

    private Color ColorOf(string name) => ThemeBrush(Root.ActualTheme, name).Color;

    private void ApplyPalette()
    {
        var offset = choices.AccentIndex * 4 + (choices.IncreaseContrast ? 2 : 0);
        Apply(Tokens("Light"), offset);
        Apply(Tokens("Default"), offset + 1);

        static void Apply(ResourceDictionary resources, int variant)
        {
            // Existing controls hold these brush objects. Replacing the dictionary would leave
            // them in the old colours until the next theme change.
            foreach (var (keys, colors) in PaletteData.Brushes)
            {
                var argb = colors[variant];
                var color = Color.FromArgb((byte)(argb >> 24), (byte)(argb >> 16), (byte)(argb >> 8), (byte)argb);
                foreach (var key in keys) ((SolidColorBrush)resources[key]).Color = color;
            }
            var accent = ((SolidColorBrush)resources["primary-strong"]).Color;
            foreach (var key in PaletteData.SystemColors) resources[key] = accent;
        }
    }

    internal bool StaysWithoutWindow => reminders.IsOn;

    internal void BringForward()
    {
        if (isClosed) return;
        AppWindow.Show();
        if (AppWindow.Presenter is OverlappedPresenter { State: OverlappedPresenterState.Minimized } window)
        {
            window.Restore();
        }
        Activate();
        SingleInstance.SetForegroundWindow(handle);
    }

    // For what the user has to know, because without it there are no reminders any more.
    private void ShowIfHidden()
    {
        if (!isClosed && !AppWindow.IsVisible) BringForward();
    }

    private async void OnCoreChanged(CoreChange change)
    {
        if (mayClose || isClosed) return;
        if (change == CoreChange.Session) ShowSession();
        else if (change == CoreChange.Reminders) await reminders.ShowDue();
        else main?.OnCoreChanged(change);
        if (change == CoreChange.Sync && main is not null)
        {
            (Body.Content as SignInView)?.RefreshKept();
            icon.Show(reminders.IsOn);
            await reminders.Look();
        }
        if (change is CoreChange.Sync or CoreChange.Reminders) await TellIfBlocked();
    }

    // Once each time they are turned off in Windows. True if it was news.
    private async Task<bool> TellIfBlocked()
    {
        var isBlocked = reminders.IsOn && await reminders.FindOutIfBlocked();
        if (isClosed || main is null || isBlocked == isBlockTold) return false;
        isBlockTold = isBlocked;
        main.ShowNotificationWarning(isBlocked);
        if (!isBlocked) return false;
        ShowIfHidden();
        return true;
    }

    private async void ShowSession()
    {
        main?.ClearAccountNotice();
        var before = session;
        var request = ++sessionRequest;
        var updated = await core.SessionState();
        if (isClosed || request != sessionRequest) return;
        // Clearing the queue also announces Session. Keep the same reauthentication
        // form and its result while the exact ended account remains current.
        if (updated is SessionState.Ended && updated == session && main is not null &&
            ReferenceEquals(main.TaskSession, session) && Body.Content is SignInView reauth)
        {
            reauth.RefreshKept();
            return;
        }
        session = updated;
        if (session is SessionState.Opening) return; // The window stays empty for this moment.
        if (session is SessionState.SignedOut)
        {
            if (Registering) return;
            main = null;
            Dates.Settings = null;
            Body.Content = new SignInView(core, choices, isUnreadable: stored?.IsUnreadable == true);
            ShowTitle();
            // The next account starts without them.
            if (reminders.IsOn) await reminders.Turn(false);
            ShowIfHidden();
            return;
        }
        var now = session switch
        {
            SessionState.SignedIn s => (s.Username, s.ServerUrl, s.Hosted),
            SessionState.Ended s => (s.Username, s.ServerUrl, s.Hosted),
            _ => default,
        };
        // After a session ended, someone else may sign in.
        if (main is null || now != account)
        {
            if (main is not null && reminders.IsOn) await reminders.Turn(false);
            if (isClosed || request != sessionRequest) return;
            isBlockTold = false;
            Dates.Settings = null;
            main = new MainPage(core, reminders, choices, SignInAgain, firstLogin: main is null && Body.Content is SignInView)
            {
                IsDemo = stored is null,
            };
            main.Renamed += ShowTitle;
            main.Locked += ShowIfHidden;
            if (main.IsLocked) ShowIfHidden();
        }
        account = now;
        main.SetSession(session, isNowStored: stored?.IsNotStored != true);
        Body.Content = main;
        ShowTitle();
        if (session is SessionState.Ended && before is not SessionState.Ended) ShowIfHidden();
        await TellIfBlocked();
        await reminders.Look();
    }

    private void SignInAgain()
    {
        if (session is not SessionState.Ended ended || main is not { } page ||
            !ReferenceEquals(Body.Content, page) || isClosing || mayClose) return;
        Body.Content = new SignInView(core, choices, ended, () => Body.Content = page, editorOpen: page.IsEditing,
            canDeleteKept: () => !isClosing && !isClosed && !mayClose && ReferenceEquals(session, ended) &&
                ReferenceEquals(main, page) && page.CanDeleteKept(ended));
    }

    private void OpenReminder(ReminderTarget target)
    {
        BringForward();
        (Body.Content as MainPage)?.Open(target); // Not while the user signs in again.
    }

    private bool Registering => Body.Content is SignInView { Registering: true };
    private bool HoldingSignIn => Registering || Body.Content is SignInView { HoldingKept: true };

    private void OnClosing(AppWindow sender, AppWindowClosingEventArgs e)
    {
        if (mayClose) return;
        // Close only the modal first, so its focus returns to the sharing page.
        if (HoldingSignIn || main?.InterceptSecurityClose() == true || main?.DismissInvite() == true) { e.Cancel = true; return; }
        main?.CancelPlanningQuestion();
        if (reminders.IsOn)
        {
            e.Cancel = true;
            HideWindow();
        }
        else if (main?.WhatIsLost() is not null)
        {
            e.Cancel = true;
            Quit();
        }
        else if (!e.Cancel)
        {
            // A normal close skips Quit. Stop title bar updates before Closed fires here too.
            mayClose = true;
        }
    }

    // Why there can be no reminders, as the window shows it.
    private (bool HasEnded, bool IsLocked) Reasons => (session is SessionState.Ended, main?.IsLocked == true);

    // Everything but the text in an open editor is as safe as with the window open.
    private async void HideWindow()
    {
        if (isClosing) return;
        isClosing = true;
        if (main is { } page && !await page.FlushNote())
        {
            isClosing = false;
            BringForward();
            return;
        }
        var (wasSaving, before) = (main?.IsSaving == true, Reasons);
        main?.StopImport();
        main?.NotifyCopyClosing();
        while (main?.IsSaving == true || main?.SavingLabel == true) await Task.Delay(100);
        // An editor that is still open says what went wrong, and that must be seen.
        var isFree = !(wasSaving && main?.IsEditing == true) && (main?.TextIsLost() is not { } lost
            || await Messages.Confirm(Content.XamlRoot, "Lose unsaved changes?", lost, "Discard"));
        var isNews = await TellIfBlocked();
        isClosing = false;
        // The same for what has happened meanwhile. Signing out has turned reminders off.
        isNews |= (Reasons.HasEnded && !before.HasEnded) || (Reasons.IsLocked && !before.IsLocked);
        if (!isFree || isNews || isClosed || !reminders.IsOn || main?.ChangingTwoFactor == true) return;
        main?.CloseEditor();
        AppWindow.Hide();
    }

    // What the core could not store is gone when it ends, and so is what was typed in an editor.
    private async void Quit()
    {
        if (isClosed || HoldingSignIn || main?.InterceptSecurityClose() == true || main?.DismissInvite() == true) return;
        main?.CancelPlanningQuestion();
        // Let the writer finish or remove its temporary file before disposing the core.
        main?.StopImport();
        main?.NotifyCopyClosing();
        while (main?.WritingExport == true || main?.HoldingSettings == true || main?.SavingLabel == true) await Task.Delay(100);
        if (isClosed) return;
        if (main is { } page && !await page.FlushNote())
        {
            BringForward();
            return;
        }
        if (main?.WhatIsLost() is { } lost)
        {
            BringForward();
            if (!await Messages.Confirm(Content.XamlRoot, "Lose unsaved changes?", lost, "Close anyway")) return;
        }
        if (HoldingSignIn || main?.ChangingTwoFactor == true) return;
        mayClose = true;
        Close();
    }

    // What WinUI does not tell the app. When Windows shuts down, `Closing` is not raised.
    private nint OnMessage(nint window, uint message, nint w, nint l)
    {
        const uint getMinMaxInfo = 0x24, queryEnd = 0x11, end = 0x16, timeChange = 0x1E;
        switch (message)
        {
            case getMinMaxInfo:
                // Windows measures the minimum tracking size in physical pixels. Keep its height.
                var result = CallWindowProcW(nextProcedure, window, message, w, l);
                const int minWidthOffset = 3 * 2 * sizeof(int); // MINMAXINFO.ptMinTrackSize.x
                var width = (int)Math.Ceiling(768 * GetDpiForWindow(window) / 96.0);
                Marshal.WriteInt32(l, minWidthOffset, Math.Max(width, Marshal.ReadInt32(l, minWidthOffset)));
                return result;
            case queryEnd when (main?.WhatIsLost() ?? (Registering
                ? choices.Translate("Wait for account creation to finish before closing SilentSuite.") : HoldingSignIn
                ? choices.Translate("Finish reviewing kept changes before closing SilentSuite.") : null)) is { } lost:
                // Windows shows this and lets the user decide.
                ShutdownBlockReasonCreate(handle, lost);
                DispatcherQueue.TryEnqueue(BringForward);
                return 0;
            case end when w == 0:
                ShutdownBlockReasonDestroy(handle);
                break;
            case end when reminders.IsOn:
                reminders.Clear();
                break;
            case timeChange:
                // .NET remembers the time zone, and this comes with a new one, too.
                TimeZoneInfo.ClearCachedData();
                DispatcherQueue.TryEnqueue(() => main?.OnTimeChanged());
                break;
        }
        return icon.OnMessage(message, w, l) ? 0 : CallWindowProcW(nextProcedure, window, message, w, l);
    }

    [DllImport("user32.dll")]
    private static extern uint GetDpiForWindow(nint window);

    private delegate nint WindowProcedure(nint window, uint message, nint w, nint l);

    [DllImport("user32.dll")]
    private static extern nint SetWindowLongPtrW(nint window, int index, nint value);

    [DllImport("user32.dll")]
    private static extern nint CallWindowProcW(nint procedure, nint window, uint message, nint w, nint l);

    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    private static extern bool ShutdownBlockReasonCreate(nint window, string reason);

    [DllImport("user32.dll")]
    private static extern bool ShutdownBlockReasonDestroy(nint window);
}

// The core calls this on a thread of its own.
internal sealed class UiListener(DispatcherQueue queue, Action<CoreChange> changed) : ChangeListener
{
    public void Changed(CoreChange change) => queue.TryEnqueue(() => changed(change));
}

// SPDX-License-Identifier: AGPL-3.0-only
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Automation;
using Microsoft.UI.Xaml.Controls;
using Microsoft.UI.Xaml.Input;
using SilentSuite.Core;
using Windows.System;

namespace SilentSuite;

// The window leaves this view when the core says that the session changed.
public sealed partial class SignInView : UserControl
{
    private readonly CoreClient core;
    private readonly SessionState.Ended? editorSession;
    private readonly Action? cancel;
    private TwoFactorMethod method = TwoFactorMethod.AuthenticatorCode;

    // With `ended`, signs in again to a session that ended. `cancel` goes back to its calendar, where
    // an editor may still have text.
    internal SignInView(
        CoreClient core, WindowChoices choices, SessionState.Ended? ended = null, Action? cancel = null, bool editorOpen = false,
        bool isUnreadable = false)
    {
        this.core = core;
        editorSession = editorOpen ? ended : null;
        this.cancel = cancel;
        InitializeComponent();
        void ShowTheme()
        {
            var dark = ActualTheme == ElementTheme.Dark;
            SignInTheme.Tag = dark ? "sun" : "moon";
            var label = dark ? "Switch to light mode" : "Switch to dark mode";
            AutomationProperties.SetName(SignInTheme, label);
            ToolTipService.SetToolTip(SignInTheme, label);
        }
        ActualThemeChanged += (_, _) => ShowTheme();
        ShowTheme();
        SignInTheme.Click += (_, _) =>
            choices.Theme = ActualTheme == ElementTheme.Dark ? ElementTheme.Light : ElementTheme.Dark;
        CancelButton.Visibility = VisibleIf(cancel is not null);
        Problem.Message = "Your session could not be read. Sign in again.";
        Problem.IsOpen = isUnreadable;
        if (ended is not null)
        {
            AdvancedSettings.Visibility = Visibility.Collapsed;
            OwnServer.Visibility = Visibility.Visible;
            ServerField.Header = null;
            NameField.Text = ended.Username;
            if (!ended.Hosted) (OwnServer.IsChecked, ServerField.Text) = (true, ended.ServerUrl);
        }
        else AutomationProperties.SetName(ServerField, "Own server URL");
        Control first = ended is null ? NameField : PasswordField;
        first.Loaded += (_, _) => first.Focus(FocusState.Programmatic);
    }

    private void OnRevealChanged(object sender, RoutedEventArgs e)
    {
        var visible = RevealPassword.IsChecked == true;
        PasswordField.PasswordRevealMode = visible ? PasswordRevealMode.Visible : PasswordRevealMode.Hidden;
        RevealIcon.Symbol = visible ? "eye" : "eye-off";
        var label = visible ? "Hide password" : "Show password";
        AutomationProperties.SetName(RevealPassword, label);
        ToolTipService.SetToolTip(RevealPassword, label);
    }

    private void OnSignIn(object sender, RoutedEventArgs e) => Run(async () =>
    {
        RevealPassword.IsChecked = false;
        var username = NameField.Text.Trim();
        var ownServer = OwnServer.IsChecked == true;
        var url = ServerField.Text.Trim();
        // Even an unchanged editor holds account-specific items. Server paths are case-sensitive.
        if (editorSession is { } previous && (username != previous.Username || ownServer == previous.Hosted
            || (ownServer && url != previous.ServerUrl)))
        {
            Tell("Use the same account and server to continue editing. Close the editor to switch accounts.");
            return;
        }
        ServerChoice server = ownServer ? new ServerChoice.SelfHosted(url) : new ServerChoice.Hosted();
        var step = await core.SignIn(
            server, username, PasswordField.Password, remember: RememberBox.IsChecked == true);
        PasswordField.Password = "";
        if (step == SignInStep.TwoFactorNeeded) ShowCodeStep(true);
    });

    private void OnConfirm(object sender, RoutedEventArgs e) => Run(async () =>
    {
        try
        {
            await core.ConfirmTwoFactor(method, CodeField.Text.Trim());
        }
        catch (CoreException error) when (error is CoreException.NoSignInWaiting or CoreException.NoHostedAccess)
        {
            ShowCodeStep(false);
            throw;
        }
    });

    private async void Run(Func<Task> work)
    {
        if (!SignInButton.IsEnabled) return;
        SetBusy(true);
        Problem.IsOpen = false;
        try
        {
            await work();
        }
        catch (CoreException error)
        {
            Tell(Messages.For(error));
        }
        SetBusy(false);
    }

    private void Tell(string problem)
    {
        Problem.Message = problem;
        Problem.IsOpen = true;
    }

    private void SetBusy(bool busy)
    {
        RevealPassword.IsEnabled = !busy;
        AdvancedSettings.IsEnabled = !busy;
        if (AdvancedSettings.Visibility == Visibility.Visible) ServerField.IsEnabled = !busy;
        foreach (var button in new[] { SignInButton, ConfirmButton, BackButton, CancelButton })
        {
            button.IsEnabled = !busy;
        }
    }

    private void ShowCodeStep(bool show)
    {
        PasswordStep.Visibility = VisibleIf(!show);
        CodeStep.Visibility = VisibleIf(show);
        CodeField.Text = "";
        // A collapsed control takes no focus until it has been laid out.
        UpdateLayout();
        if (show) CodeField.Focus(FocusState.Programmatic);
        else PasswordField.Focus(FocusState.Programmatic);
    }

    private void OnMethodChanged(object sender, RoutedEventArgs e)
    {
        var recovery = method == TwoFactorMethod.AuthenticatorCode;
        method = recovery ? TwoFactorMethod.RecoveryCode : TwoFactorMethod.AuthenticatorCode;
        CodeField.Header = recovery ? "Recovery code" : "Code from your authenticator app";
        MethodButton.Content = recovery ? "Use an authenticator app" : "Use a recovery code";
        CodeField.Focus(FocusState.Programmatic);
    }

    private void OnBack(object sender, RoutedEventArgs e)
    {
        Problem.IsOpen = false;
        ShowCodeStep(false);
    }

    private void OnCancel(object sender, RoutedEventArgs e) => cancel?.Invoke();

    private void OnAdvancedSettings(object sender, RoutedEventArgs e)
    {
        // Closing the disclosure explicitly returns to hosted sign-in. Never hide an active server.
        OwnServer.IsChecked = OwnServer.IsChecked != true;
        UpdateLayout();
        (OwnServer.IsChecked == true ? ServerField : NameField).Focus(FocusState.Programmatic);
    }

    private void OnOwnServerChanged(object sender, RoutedEventArgs e)
    {
        var own = OwnServer.IsChecked == true;
        ServerField.Visibility = VisibleIf(own);
        if (AdvancedSettings.Visibility == Visibility.Collapsed) return;

        ServerChevron.Symbol = own ? "chevron-down" : "chevron-right";
        ServerAction.Text = own ? "Use SilentSuite instead" : "Advanced Settings";
        AutomationProperties.SetName(AdvancedSettings, ServerAction.Text);
        ToolTipService.SetToolTip(AdvancedSettings, own ? "Use SilentSuite" : "Sign in to your own server");
        SignInButton.Content = own ? "Log in to own server" : "Log in";
    }

    private void OnPasswordStepKey(object sender, KeyRoutedEventArgs e)
    {
        if (e.Key == VirtualKey.Enter) OnSignIn(sender, e);
    }

    private void OnCodeStepKey(object sender, KeyRoutedEventArgs e)
    {
        if (e.Key == VirtualKey.Enter) OnConfirm(sender, e);
    }

    private static Visibility VisibleIf(bool visible) => visible ? Visibility.Visible : Visibility.Collapsed;
}

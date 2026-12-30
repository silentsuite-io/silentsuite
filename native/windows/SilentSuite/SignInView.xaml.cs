// SPDX-License-Identifier: AGPL-3.0-only
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;
using Microsoft.UI.Xaml.Input;
using SilentSuite.Core;
using Windows.System;

namespace SilentSuite;

// The window leaves this view when the core says that the session changed.
public sealed partial class SignInView : UserControl
{
    private readonly CoreClient core;
    private readonly SessionState.Ended? ended;
    private readonly Action? cancel;
    private readonly Func<bool>? hasUnsavedText;
    private TwoFactorMethod method = TwoFactorMethod.AuthenticatorCode;

    // With `ended`, signs in again to a session that ended. `cancel` goes back to its calendar, where
    // an editor may still have text.
    internal SignInView(
        CoreClient core, SessionState.Ended? ended = null, Action? cancel = null, Func<bool>? hasUnsavedText = null,
        bool isUnreadable = false)
    {
        this.core = core;
        this.ended = ended;
        this.cancel = cancel;
        this.hasUnsavedText = hasUnsavedText;
        InitializeComponent();
        CancelButton.Visibility = VisibleIf(cancel is not null);
        Problem.Message = "Your session could not be read. Sign in again.";
        Problem.IsOpen = isUnreadable;
        if (ended is not null)
        {
            NameField.Text = ended.Username;
            if (!ended.Hosted) (OwnServer.IsChecked, ServerField.Text) = (true, ended.ServerUrl);
        }
        Control first = ended is null ? NameField : PasswordField;
        first.Loaded += (_, _) => first.Focus(FocusState.Programmatic);
    }

    private void OnSignIn(object sender, RoutedEventArgs e) => Run(async () =>
    {
        // The core only knows of changes that were sent.
        if (IsOtherAccount && hasUnsavedText?.Invoke() == true)
        {
            Tell(Messages.OtherAccount);
            return;
        }
        ServerChoice server = OwnServer.IsChecked == true
            ? new ServerChoice.SelfHosted(ServerField.Text.Trim())
            : new ServerChoice.Hosted();
        var step = await core.SignIn(
            server, NameField.Text.Trim(), PasswordField.Password, remember: RememberBox.IsChecked == true);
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

    private bool IsOtherAccount => ended is not null
        && (!IsSame(NameField.Text, ended.Username)
            || (OwnServer.IsChecked == true ? ended.Hosted || !SameServer(ServerField.Text, ended.ServerUrl) : !ended.Hosted));

    private static bool SameServer(string typed, string known)
    {
        // Hosts ignore case. Compare the original paths exactly, including percent escapes.
        static (string Origin, string Path) Parts(string url)
        {
            var start = url.IndexOf("://", StringComparison.Ordinal);
            var path = start < 0 ? 0 : url.IndexOf('/', start + 3);
            return path < 0 ? (url, "") : (url[..path], url[path..]);
        }

        var left = Parts(typed.Trim().TrimEnd('/'));
        var right = Parts(known.TrimEnd('/'));
        return string.Equals(left.Origin, right.Origin, StringComparison.OrdinalIgnoreCase)
            && left.Path == right.Path;
    }

    private static bool IsSame(string typed, string known) =>
        string.Equals(typed.Trim().TrimEnd('/'), known.TrimEnd('/'), StringComparison.OrdinalIgnoreCase);

    private void SetBusy(bool busy)
    {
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

    private void OnOwnServerChanged(object sender, RoutedEventArgs e) =>
        ServerField.Visibility = VisibleIf(OwnServer.IsChecked == true);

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

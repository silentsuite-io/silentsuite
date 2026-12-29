// SPDX-License-Identifier: AGPL-3.0-only
using System.Globalization;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Automation;
using Microsoft.UI.Xaml.Controls;
using SilentSuite.Core;

namespace SilentSuite;

public sealed partial class SettingsPage
{
    private bool checkingTwoFactor;

    private void OnRefreshTwoFactor(object sender, RoutedEventArgs e) => LoadTwoFactor();

    private void LoadTwoFactor()
    {
        if (checkingTwoFactor || page.ChangingTwoFactor || !IsLoaded || overview || selected != "Security" || !signedIn || page.IsLocked
            || page.TaskSession is not SessionState.SignedIn owner) return;

        ResetTwoFactorActions();
        Description.Text = page.Translate("To manage two-factor authentication or change your password, open Settings → Security in the web app.");
        TwoFactorCard.Visibility = Visibility.Visible;
        TwoFactorTitle.Text = page.Translate("Two-factor authentication");
        RefreshTwoFactor.Content = page.Translate("Refresh");
        AutomationProperties.SetName(RefreshTwoFactor, page.Translate("Refresh two-factor status"));
        RefreshTwoFactor.IsEnabled = owner.Access != AccountAccess.Unconfirmed;
        TwoFactorHint.Visibility = Visibility.Collapsed;
        TwoFactorHint.Text = "";
        var failed = page.Translate("Couldn't check two-factor status.");
        if (!RefreshTwoFactor.IsEnabled)
        {
            TwoFactorMessage.Text = failed;
            return;
        }

        // Keep keyboard focus on Refresh while suppressing repeated requests.
        checkingTwoFactor = true;
        TwoFactorMessage.Text = page.Translate("Checking two-factor status…");
        var request = detailRequest;
        bool Current() => request == detailRequest && IsLoaded && !overview && selected == "Security"
            && signedIn && !page.IsLocked && ReferenceEquals(page.TaskSession, owner);
        page.Try(async () =>
        {
            var message = failed;
            try
            {
                if (await core.SessionState() != owner || !Current()) return;
                var status = await core.TwoFactorStatus(owner);
                if (!Current() || (await core.SyncStatus()).CopyState == OfflineCopy.Locked
                    || await core.SessionState() != owner || !Current()) return;
                if (status is null)
                {
                    message = page.Translate("This server does not report two-factor status.");
                    return;
                }
                message = page.Translate(status.Enabled ? "On" : "Off");
                if (status.Enabled)
                {
                    var count = status.RecoveryCodesRemaining;
                    var hint = count <= 2 && !page.IsDemo && page.CanManageLists
                        ? "Recovery codes left: {n}. Create new ones."
                        : count <= 2
                        ? "Recovery codes left: {n}. Create new ones in the web app."
                        : "Recovery codes left: {n}";
                    TwoFactorHint.Text = page.Translate(hint).Replace("{n}", count.ToString(CultureInfo.CurrentCulture));
                }
                else
                {
                    TwoFactorHint.Text = page.Translate(status.EnrollmentAvailable
                        ? "An authenticator code protects sign-in, and your password still unlocks your encrypted data."
                        : "Two-factor setup is unavailable on this server.");
                }
                TwoFactorHint.Visibility = Visibility.Visible;
                if (!page.IsDemo && page.CanManageLists && (status.Enabled || status.EnrollmentAvailable))
                    ShowTwoFactorActions(owner, status);
            }
            catch (CoreException)
            {
                message = failed;
            }
            finally
            {
                if (Current())
                {
                    checkingTwoFactor = false;
                    TwoFactorMessage.Text = message;
                }
            }
        });
    }

    private enum SecurityAction { Enable, Replace, Disable }

    private SessionState.SignedIn? securityOwner;
    private TwoFactorStatus? securityStatus;
    private CancellationTokenSource? securityStop;
    private bool securityPrompt;

    internal void DismissSecurityPrompt()
    {
        // Close only a cancellable prompt. A pending write or the one-time
        // recovery screen must finish before the window can close.
        if (securityPrompt) securityStop?.Cancel();
    }

    private void ResetTwoFactorActions()
    {
        securityOwner = null;
        securityStatus = null;
        TwoFactorActions.Visibility = Visibility.Collapsed;
    }

    private void ShowTwoFactorActions(SessionState.SignedIn owner, TwoFactorStatus status)
    {
        securityOwner = owner;
        securityStatus = status;
        Description.Text = page.Translate("To change your password, open Settings → Security in the web app.");
        EnableTwoFactor.Content = page.Translate("Turn on");
        ReplaceCodes.Content = page.Translate("New recovery codes");
        DisableTwoFactor.Content = page.Translate("Turn off");
        EnableTwoFactor.Visibility = status.Enabled ? Visibility.Collapsed : Visibility.Visible;
        ReplaceCodes.Visibility = DisableTwoFactor.Visibility = status.Enabled ? Visibility.Visible : Visibility.Collapsed;
        TwoFactorActions.Visibility = Visibility.Visible;
        RefreshTwoFactorAccess();
    }

    internal void RefreshTwoFactorAccess()
    {
        if (securityOwner is null) return;
        var ready = page.CanChangeTwoFactor && ReferenceEquals(page.TaskSession, securityOwner);
        EnableTwoFactor.IsEnabled = ReplaceCodes.IsEnabled = DisableTwoFactor.IsEnabled = ready;
        TwoFactorWait.Text = page.Translate(page.ChangingTwoFactor
            ? "Please wait…" : "Finish syncing all changes before changing two-factor authentication.");
        TwoFactorWait.Visibility = ready ? Visibility.Collapsed : Visibility.Visible;
    }

    private void StartSecurityChange(SecurityAction action)
    {
        if (securityStop is not null || Messages.IsAsking || checkingTwoFactor ||
            securityOwner is not { Hosted: false, Access: AccountAccess.ReadWrite } owner ||
            !ReferenceEquals(page.TaskSession, owner) || securityStatus is not { } status ||
            (action == SecurityAction.Enable ? status.Enabled || !status.EnrollmentAvailable : !status.Enabled) ||
            !IsLoaded || overview || selected != "Security" || !page.BeginTwoFactor(this)) return;
        page.Try(() => ChangeSecurity(action, owner, status));
    }

    private async Task ChangeSecurity(SecurityAction action, SessionState.SignedIn owner, TwoFactorStatus status)
    {
        using var stop = new CancellationTokenSource();
        securityStop = stop;
        var request = detailRequest;
        bool Current() => request == detailRequest && !stop.IsCancellationRequested && IsLoaded &&
            selected == "Security" && !overview && !page.IsLocked && ReferenceEquals(page.TaskSession, owner);
        async Task<bool> SameOwner() => Current() && (await core.SyncStatus()).CopyState != OfflineCopy.Locked &&
            await core.SessionState() == owner && Current();

        // The dialog can stay open across a sync. Check both the account and
        // the setting the user reviewed before each explicit submission.
        async Task<bool> Ready()
        {
            if (!await SameOwner() || await core.TwoFactorStatus(owner) is not { } latest ||
                latest.Enabled != status.Enabled || latest.EnrollmentAvailable != status.EnrollmentAvailable ||
                latest.RecoveryCodesRemaining != status.RecoveryCodesRemaining || !Current()) return false;
            return await core.SyncStatus() is { Phase: SyncPhase.Idle, LastSynced: not null, WaitingChanges: 0,
                CopyState: not OfflineCopy.Locked } && Current() && await core.SessionState() == owner && Current();
        }

        string? setupId = null;
        string? report = null;
        var awaitingReply = false;
        var expired = false;
        var expiredMessage = page.Translate("This setup took too long. Start again.");
        var expiry = new DispatcherTimer { Interval = TimeSpan.FromMinutes(15) };
        expiry.Tick += (_, _) =>
        {
            expiry.Stop();
            expired = true;
            if (!awaitingReply) stop.Cancel();
        };
        var later = page.Translate("You will need to sign in again when this session expires.");
        var unconfirmed = page.Translate(action switch
        {
            SecurityAction.Enable => "Recovery codes may have been created without being shown. Create new codes and save them.",
            SecurityAction.Replace => "New recovery codes may have replaced your old ones. Create new codes and save them.",
            _ => "Couldn’t confirm whether two-factor authentication was turned off. Check the status before trying again.",
        });
        if (action == SecurityAction.Enable)
            unconfirmed = page.Translate("Check whether two-factor authentication is on.") + " " + unconfirmed;
        var unavailable = page.Translate("Couldn’t verify the account and settings. No change was sent.");
        try
        {
            RefreshTwoFactor.IsEnabled = false;
            RefreshTwoFactorAccess();
            string? key = null;
            if (action == SecurityAction.Enable)
            {
                var warning = page.Translate("Turning on 2FA signs you out on all your other devices.") + " " + later +
                    "\n\n" + page.Translate("Older versions of the Android app and Bridge can't sign in with 2FA. Update them first.");
                securityPrompt = true;
                var start = await Messages.Confirm(XamlRoot, page.Translate("Turn on two-factor authentication?"), warning,
                    page.Translate("Continue"), page.Translate("Cancel"), stop.Token);
                securityPrompt = false;
                if (!start || !Current()) return;
                report = unavailable;
                if (!await Ready()) return;
                report = page.Translate("Couldn’t start setup. Check your connection and try again.");
                var setup = await core.StartTwoFactor(owner);
                setupId = setup.SetupId;
                expiry.Start();
                if (!await SameOwner()) return;
                key = setup.Secret;
            }
            TwoFactorChange result;
            var wrongCode = false;
            while (true)
            {
                if (expired) { report = expiredMessage; return; }
                report = null;
                securityPrompt = true;
                var input = await ConfirmFactor(action, key, status.RecoveryCodesRemaining > 0, later, wrongCode, stop.Token);
                securityPrompt = false;
                if (input is not { } factor) return;
                report = unavailable;
                if (!await Ready()) return;

                report = unconfirmed;
                awaitingReply = true;
                try
                {
                    result = action switch
                    {
                        SecurityAction.Enable => await core.ConfirmTwoFactorSetup(owner, setupId!, factor.Code),
                        SecurityAction.Replace => await core.RenewRecoveryCodes(owner, factor.Method, factor.Code),
                        _ => await core.TurnOffTwoFactor(owner, factor.Method, factor.Code),
                    };
                    break;
                }
                catch (CoreException.WrongTwoFactorCode) when (setupId is not null && Current())
                {
                    // Only an explicit rejection keeps this enrollment. Reopen
                    // with an empty field and require a new confirmation.
                    awaitingReply = false;
                    wrongCode = true;
                }
            }
            expiry.Stop();
            expired = false;
            key = null;
            awaitingReply = false;
            if (result is TwoFactorChange.Unconfirmed) return;
            if (result is TwoFactorChange.Disabled)
                report = page.Translate("Two-factor authentication is off.") + " " + later;
            else if (result is TwoFactorChange.Enabled enabled)
            {
                var confirmed = page.Translate(action == SecurityAction.Enable
                    ? "Two-factor authentication is on." : "Your recovery codes have been replaced.") + " " + later;
                report = confirmed + " " + page.Translate("If you didn’t save the recovery codes, create new ones.");
                if (await SameOwner() && await AcknowledgeCodes(enabled.RecoveryCodes, stop.Token))
                    report = confirmed;
            }
        }
        catch (CoreException error)
        {
            report = error switch
            {
                CoreException.WrongTwoFactorCode => page.Translate("That code didn't work. Try again."),
                CoreException.TooManyAttempts => page.Translate("Too many attempts. Wait a moment and try again."),
                CoreException.InvalidInput { detail: "two-factor setup expired" } => expiredMessage,
                CoreException.InvalidInput { detail: "two-factor status changed" } =>
                    page.Translate("Two-factor settings changed. Check the current status before trying again."),
                CoreException.Unsupported => page.Translate("Two-factor setup is unavailable on this server."),
                CoreException.ServerUnreachable when awaitingReply => unavailable,
                CoreException.AccessUnconfirmed or CoreException.WaitingChanges or CoreException.ReadOnly when awaitingReply => unavailable,
                _ => report ?? unavailable,
            };
        }
        catch (System.Runtime.InteropServices.COMException)
        {
            // A dialog can lose its XAML root while the account view is being replaced.
            report ??= unavailable;
        }
        finally
        {
            expiry.Stop();
            securityPrompt = false;
            if (expired && stop.IsCancellationRequested && !awaitingReply) report = expiredMessage;
            if (setupId is not null)
            {
                try { await core.CancelTwoFactorSetup(setupId); }
                catch (CoreException) { /* The setup is session-scoped and expires in core. */ }
            }
            securityStop = null;
            var here = page.EndTwoFactor(this, owner);
            if (here && IsLoaded && selected == "Security" && !overview) ShowDetails();
            // MainPage belongs to one account. Only a summary can follow a
            // deferred reminder or a refreshed session, never the key or codes.
            if (report is not null && page.IsLoaded) page.ShowImportSummary(report);
        }
    }

    private ContentDialog SecurityDialog(string title, string action, StackPanel body)
    {
        var styles = Application.Current.Resources;
        return new ContentDialog
        {
            XamlRoot = XamlRoot, RequestedTheme = ((FrameworkElement)XamlRoot.Content).RequestedTheme,
            Style = (Style)styles["Question"], MinWidth = 448,
            Title = page.Translate(title), Content = body,
            PrimaryButtonText = page.Translate(action), PrimaryButtonStyle = (Style)styles["MainButton"],
            DefaultButton = ContentDialogButton.None, IsPrimaryButtonEnabled = false,
        };
    }

    // Keys and recovery codes are transcribed by hand to keep them out of clipboard history.
    private static TextBlock SecurityText(string text) => new()
    {
        Text = text, TextWrapping = TextWrapping.Wrap, IsTextSelectionEnabled = false,
    };

    private async Task<(TwoFactorMethod Method, string Code)?> ConfirmFactor(SecurityAction action, string? key,
        bool recoveryAvailable, string later, bool wrongCode, CancellationToken stop)
    {
        var body = new StackPanel { Spacing = 12 };
        var dialog = SecurityDialog(action switch
        {
            SecurityAction.Enable => "Turn on two-factor authentication?",
            SecurityAction.Replace => "New recovery codes",
            _ => "Turn off two-factor authentication?",
        }, "Confirm", body);
        dialog.CloseButtonText = page.Translate("Cancel");
        var warning = page.Translate(action switch
        {
            SecurityAction.Enable => "Turning on 2FA signs you out on all your other devices.",
            SecurityAction.Replace => "Your old recovery codes stop working, and you are signed out on all your other devices.",
            _ => "Turning off 2FA signs you out on all your other devices. This also removes any registered security keys.",
        });
        body.Children.Add(SecurityText(warning + " " + later));
        var manualKey = SecurityText("");
        if (key is not null)
        {
            body.Children.Add(SecurityText(page.Translate("Enter this key manually in your authenticator app.")));
            manualKey.Text = key;
            manualKey.FontFamily = new Microsoft.UI.Xaml.Media.FontFamily("Consolas");
            body.Children.Add(manualKey);
        }
        if (wrongCode) body.Children.Add(SecurityText(page.Translate("That code didn't work. Try again.")));
        var method = TwoFactorMethod.AuthenticatorCode;
        var prompt = SecurityText("");
        var field = new PasswordBox { PasswordRevealMode = PasswordRevealMode.Hidden };
        AutomationProperties.SetAutomationId(field, "SecurityFactor");
        var toggle = new Button { Style = (Style)Resources["ManageButton"] };
        body.Children.Add(prompt);
        body.Children.Add(field);
        if (action != SecurityAction.Enable && recoveryAvailable) body.Children.Add(toggle);
        void ShowMethod()
        {
            field.Password = "";
            dialog.IsPrimaryButtonEnabled = false;
            var recovery = method == TwoFactorMethod.RecoveryCode;
            prompt.Text = page.Translate(recovery ? "Enter one of your recovery codes."
                : "Enter the 6-digit code from your authenticator app.");
            AutomationProperties.SetName(field, prompt.Text);
            toggle.Content = page.Translate(recovery ? "Use a code from your app instead" : "Use a recovery code");
        }
        bool Valid() => method == TwoFactorMethod.RecoveryCode ? !string.IsNullOrWhiteSpace(field.Password)
            : field.Password.Length == 6 && field.Password.All(char.IsAsciiDigit);
        ShowMethod();
        toggle.Click += (_, _) =>
        {
            method = method == TwoFactorMethod.AuthenticatorCode
                ? TwoFactorMethod.RecoveryCode : TwoFactorMethod.AuthenticatorCode;
            ShowMethod();
            field.Focus(FocusState.Keyboard);
        };
        field.PasswordChanged += (_, _) => dialog.IsPrimaryButtonEnabled = Valid();
        void Clear()
        {
            manualKey.Text = "";
            field.Password = "";
        }
        using var guard = stop.Register(Clear);
        try
        {
            if (!await Messages.ShowDialog(dialog, stop) || stop.IsCancellationRequested || !Valid()) return null;
            return (method, field.Password.Trim());
        }
        finally { Clear(); }
    }

    private async Task<bool> AcknowledgeCodes(IEnumerable<string> codes, CancellationToken stop)
    {
        var body = new StackPanel { Spacing = 12 };
        var dialog = SecurityDialog("Save your recovery codes", "Done", body);
        body.Children.Add(SecurityText(page.Translate("Each code works once. Use one when you can't use your authenticator app. You won't see these codes again.")));
        var list = SecurityText(string.Join("\n", codes));
        list.FontFamily = new Microsoft.UI.Xaml.Media.FontFamily("Consolas");
        body.Children.Add(list);
        var acknowledgement = page.Translate("I've saved my recovery codes");
        var saved = new CheckBox { Content = SecurityText(acknowledgement) };
        AutomationProperties.SetName(saved, acknowledgement);
        body.Children.Add(saved);
        saved.Checked += (_, _) => dialog.IsPrimaryButtonEnabled = true;
        saved.Unchecked += (_, _) => dialog.IsPrimaryButtonEnabled = false;
        // Escape and outside clicks must not lose the only copy. A lock or
        // account change must still clear it immediately without acknowledgement.
        dialog.Closing += (_, e) => e.Cancel = !stop.IsCancellationRequested &&
            (e.Result != ContentDialogResult.Primary || saved.IsChecked != true);
        using var guard = stop.Register(() => list.Text = "");
        try { return await Messages.ShowDialog(dialog, stop) && saved.IsChecked == true && !stop.IsCancellationRequested; }
        finally { list.Text = ""; }
    }
}

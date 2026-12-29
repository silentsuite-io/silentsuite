// SPDX-License-Identifier: AGPL-3.0-only
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;
using SilentSuite.Core;

namespace SilentSuite;

internal static class Messages
{
    public const string OtherAccount = "The other account still has unsaved changes. Log out of it first.";

    public const string NoNotifications = "Notifications are off for this app in Windows.";

    public const string NotAvailable = "Not available yet";

    public const string UseWeb = "Use the web app for this.";

    internal static bool IsAsking => isAsking;
    private static bool isAsking; // A window can show one dialog at a time.

    // The `detail` some errors carry is for bug reports and is not shown.
    public static string For(CoreException error) => error switch
    {
        CoreException.NotSignedIn => "You are signed out.",
        CoreException.SessionEnded => "Your session ended. Sign in again.",
        CoreException.WrongCredentials => "Wrong name or password.",
        CoreException.WrongTwoFactorCode => "Wrong code.",
        CoreException.TooManyAttempts { retryAfterSeconds: { } seconds } =>
            $"Too many attempts. Try again in {Math.Max(1, (seconds + 59) / 60)} min.",
        CoreException.TooManyAttempts => "Too many attempts. Try again later.",
        CoreException.SessionStillStored =>
            "You are still signed in. Windows could not remove the session. Try again.",
        CoreException.WaitingChanges => OtherAccount, // Signing out handles this itself.
        CoreException.NoSignInWaiting => "That took too long. Sign in again.",
        CoreException.InvalidServer => "Check the address. It starts with https://.",
        CoreException.ServerUnreachable => "The server cannot be reached.",
        CoreException.NoHostedAccess => "This account has no access.",
        CoreException.ReadOnly => "This is read-only.",
        CoreException.AccessUnconfirmed => "Access is not confirmed yet. Try again later.",
        CoreException.NotFound => "This no longer exists.",
        CoreException.Unsupported => "This is not supported yet.",
        _ => "Something went wrong.",
    };

    public static string Quoted(string title) => string.IsNullOrWhiteSpace(title) ? "A change" : $"“{title}”";

    public static string NotSaved(string what, RefusalReason reason, bool isDeletion = false)
    {
        var why = reason switch
        {
            RefusalReason.RepeatDaysFixed => " Change the repeat days to move all events, or save only this event.",
            RefusalReason.NotWritable => " It is read-only now.",
            RefusalReason.PlanLimit => " Your plan does not allow it.",
            RefusalReason.NotStored => " Check device storage and try again.",
            _ => "",
        };
        return $"{what} was not {(isDeletion ? "deleted" : "saved")}.{why}";
    }

    // True if the user chose `action`. Enter and Escape both choose the safe answer.
    public static Task<bool> Confirm(XamlRoot root, string title, string? text, string action,
        string cancel = "Cancel", CancellationToken stop = default) =>
        Ask(root, title, text, action, cancel, "QuietButton", stop);

    public static Task<bool> Choose(XamlRoot root, string title, UIElement content, bool applyOnEnter = false) =>
        Ask(root, title, content, "Apply", "Cancel", "QuietButton", applyOnEnter: applyOnEnter);

    public static Task Show(XamlRoot root, string title, UIElement content) => Ask(root, title, content, "", "Close", "QuietButton");

    public static Task PickScope(XamlRoot root, string title, UIElement choices, CancellationToken stop) =>
        Ask(root, title, choices, "", "Cancel", "ScopeCancel", stop, scopePicker: true);

    public static Task NotYet(XamlRoot root) => Ask(root, NotAvailable, UseWeb, "", "OK", "MainButton");

    private static async Task<bool> Ask(
        XamlRoot root, string title, object? content, string action, string cancel, string cancelStyle, CancellationToken stop = default,
        bool applyOnEnter = false, bool scopePicker = false)
    {
        if (isAsking) return false;
        var styles = Application.Current.Resources;
        var dialog = new ContentDialog
        {
            XamlRoot = root,
            // It does not get this from the window.
            RequestedTheme = ((FrameworkElement)root.Content).RequestedTheme,
            Style = (Style)styles["Question"],
            CloseButtonStyle = (Style)styles[cancelStyle],
            Title = title,
            Content = content,
            PrimaryButtonText = action,
            CloseButtonText = cancel,
            DefaultButton = scopePicker ? ContentDialogButton.None : applyOnEnter ? ContentDialogButton.Primary : ContentDialogButton.Close,
        };
        if (scopePicker)
        {
            dialog.MinWidth = 448;
            dialog.CornerRadius = new CornerRadius(24);
        }
        return await ShowDialog(dialog, stop);
    }

    internal static async Task<bool> ShowDialog(ContentDialog dialog, CancellationToken stop)
    {
        if (isAsking || stop.IsCancellationRequested) return false;
        isAsking = true;
        try
        {
            // An account change or quit must dismiss a pending destructive confirmation.
            using var registration = stop.Register(dialog.Hide);
            return await dialog.ShowAsync() == ContentDialogResult.Primary;
        }
        finally
        {
            isAsking = false;
        }
    }
}

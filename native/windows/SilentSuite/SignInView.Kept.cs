// SPDX-License-Identifier: AGPL-3.0-only
using System.Globalization;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Automation;
using Microsoft.UI.Xaml.Controls;
using SilentSuite.Core;

namespace SilentSuite;

public sealed partial class SignInView
{
    private SessionState.Ended? endedOwner;
    private WindowChoices? keptChoices;
    private Func<bool>? canDeleteKept;
    private KeptChanges? keptReview;
    private int keptRequest;
    private bool noKeptChanges;
    private CancellationTokenSource? keptConfirmation;
    private bool deletingKept;
    internal bool HoldingKept => keptConfirmation is not null || deletingKept;

    private void ConnectKept(SessionState.Ended owner, WindowChoices choices, Func<bool>? canDelete)
    {
        endedOwner = owner;
        keptChoices = choices;
        canDeleteKept = canDelete;
        KeptHeading.Text = choices.Translate("Changes kept on this device");
        DeleteKept.Content = choices.Translate("Delete now");
        Loaded += (_, _) => RefreshKept();
        Unloaded += (_, _) => ClearKept();
        NameField.TextChanged += (_, _) => ShowKept();
        ServerField.TextChanged += (_, _) => ShowKept();
        OwnServer.Checked += (_, _) => ShowKept();
        OwnServer.Unchecked += (_, _) => ShowKept();
    }

    private bool MatchesOwner(SessionState.Ended owner) => IsLoaded && ReferenceEquals(owner, endedOwner) &&
        NameField.Text.Trim() == owner.Username && (OwnServer.IsChecked == true) != owner.Hosted &&
        (owner.Hosted || ServerField.Text.Trim() == owner.ServerUrl);

    private void ClearKept()
    {
        keptRequest++;
        keptConfirmation?.Cancel();
        keptReview = null;
        noKeptChanges = false;
        KeptSummary.Text = KeptResult.Text = "";
        ShowKept();
    }

    private void ShowKept()
    {
        var match = endedOwner is { } owner && MatchesOwner(owner);
        if (!match) keptConfirmation?.Cancel();
        AutomationProperties.SetItemStatus(SignInButton, match && noKeptChanges && keptChoices is { } choices
            ? choices.Translate("No kept changes on this device.") : "");
        var visible = match && keptReview is not null;
        KeptNotice.Visibility = VisibleIf(visible);
        DeleteKept.Visibility = VisibleIf(visible && editorSession is null && canDeleteKept?.Invoke() == true);
        KeptResult.Visibility = VisibleIf(match && KeptResult.Text.Length != 0);
    }

    // Only the local summary is available here. Never load titles or bodies to
    // build a notice on a sign-in screen.
    internal async void RefreshKept()
    {
        if (!IsLoaded || deletingKept || endedOwner is not { } owner || keptChoices is not { } choices) return;
        var request = ++keptRequest;
        noKeptChanges = false;
        AutomationProperties.SetItemStatus(SignInButton, "");
        KeptChanges? review;
        var unavailable = choices.Translate("Could not check for kept changes. You can still sign in.");
        try { review = await core.KeptChanges(owner); }
        catch (CoreException)
        {
            if (!IsLoaded || request != keptRequest) return;
            keptConfirmation?.Cancel();
            keptReview = null;
            KeptSummary.Text = "";
            if (KeptResult.Text.Length == 0) KeptResult.Text = unavailable;
            ShowKept();
            return;
        }
        if (!IsLoaded || request != keptRequest) return;
        noKeptChanges = review is null;
        if (KeptResult.Text == unavailable) KeptResult.Text = "";
        if (review != keptReview) keptConfirmation?.Cancel();
        keptReview = null;
        KeptSummary.Text = "";
        if (review is { Count: > 0, StoredCount: >= 0 } && review.StoredCount <= review.Count &&
            review.EndedAtMs >= DateTimeOffset.MinValue.ToUnixTimeMilliseconds() &&
            review.EndedAtMs <= DateTimeOffset.MaxValue.ToUnixTimeMilliseconds())
        {
            var culture = CultureInfo.GetCultureInfo(choices.Language switch { "de" => "de-DE", "it" => "it-IT", _ => "en-US" });
            var date = DateTimeOffset.FromUnixTimeMilliseconds(review.EndedAtMs).ToLocalTime().ToString("d MMM yyyy", culture);
            var text = choices.Translate("This device detected the end of your session on {date}.").Replace("{date}", date);
            text += " " + choices.Translate(review.Count == 1
                ? "Sign in to the same account to send 1 unconfirmed change."
                : "Sign in to the same account to send {count} unconfirmed changes.").Replace("{count}", review.Count.ToString(culture));
            var temporary = review.Count - review.StoredCount;
            if (temporary > 0)
                text += " " + choices.Translate(temporary == 1
                    ? "1 change will be lost if you quit before signing in."
                    : "{count} changes will be lost if you quit before signing in.").Replace("{count}", temporary.ToString(culture));
            keptReview = review;
            KeptSummary.Text = text;
        }
        ShowKept();
    }

    private bool CanDelete(SessionState.Ended owner, KeptChanges review) =>
        MatchesOwner(owner) && editorSession is null && canDeleteKept?.Invoke() == true &&
        PasswordStep.Visibility == Visibility.Visible &&
        SignInButton.IsEnabled && keptReview == review;

    private async void OnDeleteKept(object sender, RoutedEventArgs args)
    {
        if (HoldingKept || Messages.IsAsking || endedOwner is not { } owner || keptChoices is not { } choices ||
            keptReview is not { } review || !CanDelete(owner, review)) return;
        using var stop = new CancellationTokenSource();
        keptConfirmation = stop;
        var title = choices.Translate(review.Count == 1 ? "Delete 1 kept change?" : "Delete {count} kept changes?")
            .Replace("{count}", review.Count.ToString());
        bool confirmed;
        try
        {
            confirmed = await Messages.Confirm(XamlRoot, title,
                choices.Translate("These changes will be deleted from this device. This cannot be undone."),
                choices.Translate("Delete"), choices.Translate("Cancel"), stop.Token);
        }
        finally { keptConfirmation = null; }
        if (!confirmed || stop.IsCancellationRequested || !CanDelete(owner, review))
        {
            if (CanDelete(owner, review)) DeleteKept.Focus(FocusState.Keyboard);
            return;
        }

        // Freeze login and navigation before yielding. The core compares the
        // exact reviewed counts, end time and owner again in the local write.
        deletingKept = true;
        keptRequest++;
        IsEnabled = false;
        var deleted = false;
        try
        {
            await core.DeleteKeptChanges(owner, review);
            deleted = true;
        }
        catch (CoreException) { /* Read back the current summary without retrying the write. */ }
        finally
        {
            IsEnabled = true;
            deletingKept = false;
        }
        if (!MatchesOwner(owner)) return;
        ClearKept();
        KeptResult.Text = choices.Translate(deleted ? "The kept changes were deleted from this device."
            : "The kept changes couldn't be deleted. Try again.");
        ShowKept();
        PasswordField.Focus(FocusState.Keyboard);
        if (!deleted) RefreshKept();
    }
}

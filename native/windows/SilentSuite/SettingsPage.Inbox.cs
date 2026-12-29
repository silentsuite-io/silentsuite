// SPDX-License-Identifier: AGPL-3.0-only
using Microsoft.UI.Text;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Automation;
using Microsoft.UI.Xaml.Controls;
using SilentSuite.Core;

namespace SilentSuite;

public sealed partial class SettingsPage
{
    private bool inboxAfterSync;

    internal void RefreshInboxAccess()
    {
        if (!SharingActive) return;
        InboxArea.IsEnabled = page.CanInvite && RefreshSharing.IsEnabled;
        UpdateAccessButtons();
        if (inboxAfterSync && page.CanInvite && inviteStop is null)
            ReloadSharing(InviteReport.Text);
    }

    private void ReloadSharing(string message)
    {
        ShowDetails();
        if (message.Length == 0) return;
        InviteReport.Text = message;
        InviteReport.Visibility = Visibility.Visible;
    }

    private void InboxHint(string message) => InboxStatus(page.Translate(message), "Label");

    private void InboxStatus(string text, string style)
    {
        var status = new TextBlock { Text = text, Style = (Style)Resources[style] };
        AutomationProperties.SetAutomationId(status, "InboxStatus");
        InboxRows.Children.Add(status);
        InboxArea.Visibility = Visibility.Visible;
    }

    private void ShowInbox(int request, SessionState.SignedIn owner, ReceivedInvitation[]? inbox)
    {
        if (inbox is null)
        {
            InboxHint("Couldn’t load invitations. Refresh to try again.");
            return;
        }
        if (inbox.Length == 0) return;
        var title = inbox.Length == 1 ? page.Translate("Invitation for you")
            : string.Format(page.Translate("Invitations for you ({0})"), inbox.Length);
        InboxStatus(title, "ConnectionName");
        var card = new StackPanel { Style = (Style)Resources["Card"], Padding = new Thickness(0), Spacing = 0 };
        var labels = ChoiceNames(inbox.Select(InvitationLabel), page.Translate("Shared collection"));
        foreach (var (invitation, label) in inbox.Zip(labels))
        {
            var row = new Grid
            {
                Style = (Style)Resources["ManagedRow"], ColumnSpacing = 8, CornerRadius = new CornerRadius(0),
                BorderThickness = new Thickness(0, card.Children.Count == 0 ? 0 : 1, 0, 0),
            };
            row.ColumnDefinitions.Add(new ColumnDefinition());
            row.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });
            var text = new StackPanel { VerticalAlignment = VerticalAlignment.Center, Spacing = 4 };
            text.Children.Add(new TextBlock { Text = label, TextWrapping = TextWrapping.Wrap });
            row.Children.Add(text);
            var actions = new StackPanel { Orientation = Orientation.Horizontal, Spacing = 8, VerticalAlignment = VerticalAlignment.Center };
            Grid.SetColumn(actions, 1);
            row.Children.Add(actions);
            void ActionButton(bool review)
            {
                var action = page.Translate(review ? "Review" : "Decline");
                var button = new Button
                {
                    Content = action, Style = review ? (Style)Application.Current.Resources["MainButton"] : (Style)Resources["ManageButton"],
                    MinHeight = 32, FontSize = 12, Padding = new Thickness(12, 0, 12, 0),
                };
                AutomationProperties.SetName(button, action + " · " + label);
                button.Click += (_, _) => page.Try(() => Answer(request, owner, invitation, label, review));
                actions.Children.Add(button);
            }
            if (CanDecline(invitation)) ActionButton(false);
            if (CanReview(invitation)) ActionButton(true);
            else text.Children.Add(new TextBlock
            {
                Style = (Style)Resources["Label"],
                Text = InvitationWarning(invitation),
            });
            card.Children.Add(row);
        }
        InboxRows.Children.Add(card);
    }

    private string InvitationLabel(ReceivedInvitation invitation)
    {
        var sender = string.IsNullOrWhiteSpace(invitation.Sender) ? page.Translate("Unknown sender") : invitation.Sender;
        return $"{sender} · {SharingKind(invitation.Kind)} · {RoleName(invitation.Role)}";
    }

    private string InvitationWarning(ReceivedInvitation invitation) => page.Translate(invitation.Problem switch
    {
        InvitationProblem.MissingIdentity => "The sender’s identity could not be verified.",
        InvitationProblem.Unreadable => "This invitation cannot be opened.",
        null when invitation.Kind is null => "This invitation is for a kind of collection the app does not use.",
        null => "Sender key unavailable",
        _ => "This invitation cannot be uniquely identified. No action is available.",
    });

    private string SharingKind(ListKind? kind) => page.Translate(kind switch
    {
        ListKind.Event => "Calendar",
        ListKind.Task => "Task list",
        ListKind.Contact => "Address book",
        ListKind.Note => "Notebook",
        _ => "Shared collection",
    });

    private static bool CanDecline(ReceivedInvitation invitation) =>
        invitation.Problem is null or InvitationProblem.MissingIdentity or InvitationProblem.Unreadable;

    private static bool CanReview(ReceivedInvitation invitation) =>
        invitation.Problem is null && invitation.Kind is not null &&
        !string.IsNullOrWhiteSpace(invitation.Sender) && !string.IsNullOrWhiteSpace(invitation.Fingerprint);

    private async Task<bool> CompareSender(ReceivedInvitation invitation, string label, CancellationToken stop)
    {
        var review = new StackPanel { Spacing = 12 };
        review.Children.Add(new TextBlock { Text = label, TextWrapping = TextWrapping.Wrap });
        var fingerprint = new TextBlock
        {
            Text = invitation.Fingerprint, TextWrapping = TextWrapping.Wrap, FontWeight = FontWeights.SemiBold,
        };
        AutomationProperties.SetAutomationId(fingerprint, "SenderFingerprint");
        review.Children.Add(fingerprint);
        review.Children.Add(new TextBlock
        {
            Text = page.Translate("The sender name is supplied by the server and is not verified. Ask the sender to read you the account fingerprint from Settings → Security in person or on a call. Accept only if every character matches."),
            TextWrapping = TextWrapping.Wrap,
        });
        var match = new CheckBox { Content = page.Translate("Fingerprint matches") };
        AutomationProperties.SetAutomationId(match, "SenderMatches");
        review.Children.Add(match);
        var styles = Application.Current.Resources;
        var dialog = new ContentDialog
        {
            XamlRoot = XamlRoot, RequestedTheme = ((FrameworkElement)XamlRoot.Content).RequestedTheme,
            Style = (Style)styles["Question"], MinWidth = 512, Content = review,
            Title = page.Translate("Verify sender fingerprint"),
            CloseButtonText = page.Translate("Cancel"), CloseButtonStyle = (Style)styles["OutlineButton"],
            PrimaryButtonText = page.Translate("Accept"), PrimaryButtonStyle = (Style)styles["MainButton"],
            DefaultButton = ContentDialogButton.None, IsPrimaryButtonEnabled = false,
        };
        match.Checked += (_, _) => dialog.IsPrimaryButtonEnabled = true;
        match.Unchecked += (_, _) => dialog.IsPrimaryButtonEnabled = false;
        return await Messages.ShowDialog(dialog, stop) && match.IsChecked == true && !stop.IsCancellationRequested;
    }

    private async Task Answer(int request, SessionState.SignedIn owner, ReceivedInvitation invitation, string label, bool accept)
    {
        if (inviteStop is not null || Messages.IsAsking || !CurrentInvite(request, owner) || !InboxArea.IsEnabled ||
            !page.CanInvite || !CanDecline(invitation) || (accept && !CanReview(invitation))) return;
        using var stop = new CancellationTokenSource();
        inviteStop = stop;
        bool Current() => !stop.IsCancellationRequested && CurrentInvite(request, owner);
        try
        {
            if (accept)
            {
                if (!await CompareSender(invitation, label, stop.Token)) return;
            }
            else if (invitation.Problem is not null &&
                !await Messages.Confirm(XamlRoot, page.Translate("Decline invitation?"),
                    label + "\n" + InvitationWarning(invitation), page.Translate("Decline"), page.Translate("Cancel"), stop.Token))
                return;
            if (!Current()) return;
            if (!page.BeginInvite(this))
            {
                ReloadSharing(page.Translate("Sync to check for invitations."));
                return;
            }
            InboxArea.IsEnabled = false;
            UpdateAccessButtons();
            ShowInviteAccess();
            var showDeclinedSender = false;
            var message = page.Translate("Couldn’t verify access. No change was sent.");
            try
            {
                // A second inbox read replaces every check. The core compares the
                // original invitation with the server and consumes this check once.
                if (!await SharingWriteReady(owner, Current) || !Current()) return;
                message = page.Translate("Couldn’t confirm your response. Refresh and check before trying again.");
                var result = await core.AnswerInvitation(owner, invitation.CheckId, accept);
                showDeclinedSender = !accept && result == ListStatus.Done && invitation.Problem is null;
                message = page.Translate(result switch
                {
                    ListStatus.Done when accept => "Invitation accepted. Shared collections are refreshing now.",
                    ListStatus.Done => "Invitation declined.",
                    ListStatus.Conflict => "The invitation changed or is no longer available.",
                    ListStatus.Refused when accept => "The invitation was not accepted. Refresh and compare the fingerprint again before retrying.",
                    ListStatus.Refused => "The invitation was not declined. Refresh and try again.",
                    ListStatus.Unconfirmed when accept => "Acceptance unconfirmed. Sync and check your shared collections before trying again.",
                    ListStatus.Unconfirmed => "Decline unconfirmed. Refresh to check the invitation before trying again.",
                    _ => "Couldn’t confirm your response. Refresh and check before trying again.",
                });
            }
            catch (CoreException) { /* An error is not proof that the server saw no answer. */ }
            finally
            {
                FinishSharing(owner, Current, message, showDeclinedSender
                    ? string.Format(page.Translate("Declined the invitation from {0}."), invitation.Sender)
                    : null);
            }
        }
        finally
        {
            if (ReferenceEquals(inviteStop, stop)) inviteStop = null;
            ShowInviteAccess();
        }
    }
}

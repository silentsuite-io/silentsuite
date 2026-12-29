// SPDX-License-Identifier: AGPL-3.0-only
using Microsoft.UI.Text;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Automation;
using Microsoft.UI.Xaml.Controls;
using SilentSuite.Core;

namespace SilentSuite;

public sealed partial class SettingsPage
{
    private SharingRow[] inviteRows = [];
    private CancellationTokenSource? inviteStop;

    internal bool DismissInvite()
    {
        if (inviteStop is null || page.SendingInvite) return false;
        inviteStop.Cancel();
        return true;
    }

    internal void ShowInviteAccess()
    {
        if (!SharingActive || inviteRows.Length == 0) return;
        ShareButton.Visibility = Visibility.Visible;
        ShareButton.IsEnabled = page.CanInvite && inviteStop is null;
        foreach (var row in inviteRows)
            if (row.AddButton is { } add) add.IsEnabled = ShareButton.IsEnabled;
    }

    private void OnShare(object sender, RoutedEventArgs e) => StartInvite(null);

    private bool CurrentInvite(int request, SessionState.SignedIn owner) =>
        request == detailRequest && SharingActive && signedIn && !page.IsLocked &&
        ReferenceEquals(page.TaskSession, owner) && owner is { Hosted: false, Access: AccountAccess.ReadWrite };

    private void StartInvite(SharingRow? preset)
    {
        if (inviteStop is not null || Messages.IsAsking || !page.CanInvite || inviteRows.Length == 0 ||
            page.TaskSession is not SessionState.SignedIn owner || !CurrentInvite(detailRequest, owner) ||
            (preset is not null && !inviteRows.Contains(preset))) return;
        page.Try(() => InviteDialog(detailRequest, owner, preset));
    }

    private sealed record Invitation(string Username, SharingRole Role, SharingRow[] Targets);

    private async Task<bool> InviteReady(SessionState.SignedIn owner, Invitation invitation, Func<bool> current)
    {
        if (!current() || await core.SessionState() != owner || !current()) return false;
        var lists = await core.SharingLists(owner);
        if (!current() || invitation.Targets.Length == 0 || !invitation.Targets.All(row =>
            row.List is { Role: SharingRole.Admin, Managed: false } && row.Recipients?.Contains(invitation.Username) == false &&
            lists.Contains(row.List))) return false;
        return await core.SyncStatus() is { Phase: SyncPhase.Idle, WaitingChanges: 0, CopyState: not OfflineCopy.Locked }
            && current() && await core.SessionState() == owner && current();
    }

    private async Task InviteDialog(int request, SessionState.SignedIn owner, SharingRow? preset)
    {
        using var stop = new CancellationTokenSource();
        inviteStop = stop;
        ShowInviteAccess();
        bool Active() => !stop.IsCancellationRequested && CurrentInvite(request, owner);
        string T(string key) => page.Translate(key);
        var styles = Application.Current.Resources;
        var form = new StackPanel { Spacing = 12 };
        var recipient = new TextBox { Header = T("Share with"), PlaceholderText = T("e.g. friend@example.com") };
        AutomationProperties.SetAutomationId(recipient, "ShareRecipient");
        AutomationProperties.SetName(recipient, T("Share with"));
        var accessBox = new ComboBox { Header = T("Access"), HorizontalAlignment = HorizontalAlignment.Stretch };
        AutomationProperties.SetAutomationId(accessBox, "ShareRole");
        AutomationProperties.SetName(accessBox, T("Access"));
        SharingRole[] roles = [SharingRole.Reader, SharingRole.Editor, SharingRole.Admin];
        foreach (var role in roles) accessBox.Items.Add(new ComboBoxItem { Content = RoleName(role) });
        accessBox.SelectedIndex = 0;
        form.Children.Add(recipient);
        form.Children.Add(accessBox);
        var status = new TextBlock { TextWrapping = TextWrapping.Wrap, Visibility = Visibility.Collapsed };
        AutomationProperties.SetLiveSetting(status, Microsoft.UI.Xaml.Automation.Peers.AutomationLiveSetting.Polite);
        form.Children.Add(status);
        form.Children.Add(new TextBlock { Text = T("Collections"), FontWeight = FontWeights.SemiBold });
        var boxes = new Dictionary<SharingRow, CheckBox>();
        var all = new Dictionary<ListKind, CheckBox>();
        var dialog = new ContentDialog
        {
            XamlRoot = XamlRoot, RequestedTheme = ((FrameworkElement)XamlRoot.Content).RequestedTheme,
            Style = (Style)styles["Question"], MinWidth = 512, Content = form, Title = T("Share"),
            CloseButtonText = T("Cancel"), CloseButtonStyle = (Style)styles["OutlineButton"],
            PrimaryButtonText = T("Continue"), PrimaryButtonStyle = (Style)styles["MainButton"],
            DefaultButton = ContentDialogButton.None, IsPrimaryButtonEnabled = false,
        };
        bool matched = false;
        InviteCheck? check = null;
        Invitation? pending = null;
        int version = 0;
        bool updating = false, preparing = false;
        string Username() => recipient.Text.Trim();
        SharingRow[] Selected() => boxes.Where(pair => pair.Value is { IsChecked: true, IsEnabled: true })
            .Select(pair => pair.Key).ToArray();

        void Discard()
        {
            if (check is { } old) page.Try(() => core.DiscardInvite(old.CheckId));
            check = null;
            pending = null;
            matched = false;
        }

        void Update(string message = "")
        {
            updating = true;
            var username = Username();
            var self = username.Equals(owner.Username, StringComparison.OrdinalIgnoreCase);
            foreach (var (row, box) in boxes)
            {
                var known = row.Recipients!.Contains(username);
                box.IsEnabled = !known;
                // Keep the choice while typing. Selected excludes any disabled row.
                var text = row.Name + (known ? " · " + T("already shared") : "");
                ((TextBlock)box.Content).Text = text;
                AutomationProperties.SetName(box, row.Title + (known ? " · " + T("already shared") : ""));
            }
            foreach (var (kind, select) in all)
            {
                var group = boxes.Where(p => p.Key.List.Kind == kind && p.Value.IsEnabled).ToArray();
                select.IsEnabled = group.Length > 0;
                select.IsChecked = select.IsEnabled && group.All(p => p.Value.IsChecked == true);
            }
            dialog.IsPrimaryButtonEnabled = !preparing && !self && username.Length > 0 && !username.Any(char.IsControl) &&
                accessBox.SelectedIndex >= 0 && Selected().Length > 0;
            status.Text = self ? T("You can’t share with your own account.") : message;
            status.Visibility = status.Text.Length == 0 ? Visibility.Collapsed : Visibility.Visible;
            updating = false;
        }

        void Edit()
        {
            if (updating || !Active()) return;
            version++;
            if (check is not null)
            {
                Discard();
                dialog.Content = form;
                dialog.Title = T("Share");
                dialog.PrimaryButtonText = T("Continue");
            }
            Update();
        }

        foreach (var (kind, title) in SharingGroups)
        {
            var group = inviteRows.Where(row => row.List.Kind == kind).ToArray();
            if (group.Length == 0) continue;
            var section = new StackPanel();
            var heading = new Grid();
            heading.Children.Add(new TextBlock { Text = T(title).ToUpperInvariant(), Style = (Style)Resources["ManagedHeading"],
                VerticalAlignment = VerticalAlignment.Center });
            var select = new CheckBox { Content = T("Select all"), MinHeight = 24, HorizontalAlignment = HorizontalAlignment.Right };
            AutomationProperties.SetName(select, T("Select all") + " · " + T(title));
            all.Add(kind, select);
            heading.Children.Add(select);
            section.Children.Add(heading);
            foreach (var row in group)
            {
                var box = new CheckBox { Content = new TextBlock { TextWrapping = TextWrapping.Wrap }, MinHeight = 24,
                    IsChecked = row == preset, HorizontalAlignment = HorizontalAlignment.Stretch };
                boxes.Add(row, box);
                box.Checked += (_, _) => Edit();
                box.Unchecked += (_, _) => Edit();
                section.Children.Add(box);
            }
            void SelectGroup(object sender, RoutedEventArgs args)
            {
                if (updating) return;
                updating = true;
                foreach (var row in group)
                    if (boxes[row].IsEnabled) boxes[row].IsChecked = select.IsChecked;
                updating = false;
                Edit();
            }
            select.Checked += SelectGroup;
            select.Unchecked += SelectGroup;
            form.Children.Add(section);
        }
        recipient.TextChanged += (_, _) => Edit();
        accessBox.SelectionChanged += (_, _) => Edit();
        dialog.Opened += (_, _) => recipient.Focus(FocusState.Keyboard);
        Update();

        void Compare(Invitation offer, InviteCheck result)
        {
            pending = offer;
            check = result;
            var review = new StackPanel { Spacing = 12 };
            void Line(string text) => review.Children.Add(new TextBlock { Text = text, TextWrapping = TextWrapping.Wrap });
            Line(string.Format(T("Sharing {0} with {1} as {2}."), string.Join(", ", offer.Targets.Select(row => row.Title)),
                offer.Username, RoleName(offer.Role)));
            Line(string.Format(T("Ask {0} to open Settings → Security → Account fingerprint and read it to you over a channel other than SilentSuite, such as in person or on a call. Continue only if every character matches."), offer.Username));
            var fingerprint = new TextBlock { Text = result.Fingerprint, TextWrapping = TextWrapping.Wrap, FontWeight = FontWeights.SemiBold };
            AutomationProperties.SetAutomationId(fingerprint, "InviteFingerprint");
            review.Children.Add(fingerprint);
            Line(T("The username is supplied by the server and is not verified. Confirming without comparing gives no assurance that the right person receives access."));
            var back = new Button { Content = T("Edit") };
            AutomationProperties.SetAutomationId(back, "EditShare");
            back.Click += (_, _) => { Edit(); recipient.Focus(FocusState.Keyboard); };
            review.Children.Add(back);
            var match = new CheckBox { Content = T("Fingerprint matches") };
            AutomationProperties.SetAutomationId(match, "FingerprintMatches");
            void MatchChanged(object sender, RoutedEventArgs args)
            {
                if (!Active() || check != result) return;
                matched = match.IsChecked == true;
                dialog.IsPrimaryButtonEnabled = matched;
            }
            match.Checked += MatchChanged;
            match.Unchecked += MatchChanged;
            review.Children.Add(match);
            dialog.Content = review;
            dialog.Title = T("Verify security fingerprint");
            dialog.PrimaryButtonText = T(offer.Targets.Length == 1 ? "Send invitation" : "Send invitations");
            dialog.IsPrimaryButtonEnabled = false;
            match.Focus(FocusState.Keyboard);
        }

        async Task Prepare(Invitation offer, int revision)
        {
            bool Current() => Active() && version == revision;
            var failure = T("Couldn’t verify the recipient and collections. Nothing was sent.");
            preparing = true;
            Update(T("Loading…"));
            try
            {
                if (!page.CanInvite || !await InviteReady(owner, offer, Current) || !page.CanInvite) return;
                var result = await core.PrepareInvite(owner, offer.Targets.Select(r => r.List.ListId).ToArray(),
                    offer.Username, offer.Role);
                if (!Current() || !page.CanInvite || string.IsNullOrWhiteSpace(result.Fingerprint))
                {
                    await core.DiscardInvite(result.CheckId);
                    return;
                }
                Compare(offer, result);
            }
            catch (CoreException error)
            {
                if (error is CoreException.Unsupported) failure = T("Sharing requires a server. Nothing was sent.");
            }
            finally
            {
                preparing = false;
                if (Active() && check is null) Update(Current() ? failure : "");
            }
        }

        dialog.PrimaryButtonClick += (_, args) =>
        {
            args.Cancel = true;
            if (!Active() || preparing || !dialog.IsPrimaryButtonEnabled) return;
            if (check is not null)
            {
                if (!page.CanInvite)
                {
                    Edit();
                    Update(T("Couldn’t verify the recipient and collections. Nothing was sent."));
                    return;
                }
                if (matched && pending is not null) args.Cancel = false;
                return;
            }
            var index = accessBox.SelectedIndex;
            if (index >= 0 && index < roles.Length)
                page.Try(() => Prepare(new Invitation(Username(), roles[index], Selected()), version));
        };

        try
        {
            if (!await Messages.ShowDialog(dialog, stop.Token) || !Active() || check is not { } verified ||
                pending is not { } offer || !matched || !page.BeginInvite(this)) return;
            var fallback = T("Couldn’t verify the recipient and collections. Nothing was sent.");
            var message = fallback;
            try
            {
                InviteReport.Text = T("Sending invitation…");
                InviteReport.Visibility = Visibility.Visible;
                var id = verified.CheckId;
                bool Current() => Active() && check?.CheckId == id && pending == offer;
                try
                {
                    if (await InviteReady(owner, offer, Current))
                    {
                        // Only the explicit confirmation consumes this check. Never resubmit after an uncertain result.
                        check = null;
                        fallback = message = T("Delivery unconfirmed. Refresh and check before sending again.");
                        var outcomes = await core.SendInvite(owner, id);
                        // A reminder or renewed session may replace this page. Keep totals without names.
                        var sent = outcomes.Count(o => o.Status == ListStatus.Done);
                        var refused = outcomes.Count(o => o.Status is ListStatus.Refused or ListStatus.Conflict);
                        fallback = string.Format(T("Invitations sent: {0}. Not sent: {1}. Unconfirmed: {2}."),
                            sent, refused, offer.Targets.Length - sent - refused);
                        message = string.Join("\n", offer.Targets.Select(row =>
                        {
                            var result = outcomes.FirstOrDefault(o => o.Id == row.List.ListId);
                            return result?.Status switch
                            {
                                ListStatus.Done => string.Format(T("Shared {0} with {1}."), row.Title, offer.Username),
                                ListStatus.Refused or ListStatus.Conflict => string.Format(T("Not sent: {0}."), row.Title),
                                _ => row.Title + " · " + T("Delivery unconfirmed. Refresh and check before sending again."),
                            };
                        }));
                    }
                }
                catch (CoreException) { /* Keep the preflight or uncertain-delivery message. */ }
            }
            finally
            {
                if (page.EndInvite(this, owner) && SharingActive)
                {
                    var report = Active() ? message : "";
                    ShowDetails();
                    if (report.Length > 0 && !page.IsLocked && ReferenceEquals(page.TaskSession, owner))
                    {
                        InviteReport.Text = report;
                        InviteReport.Visibility = Visibility.Visible;
                    }
                    else page.ShowImportSummary(fallback);
                }
                else page.ShowImportSummary(fallback);
            }
        }
        finally
        {
            if (ReferenceEquals(inviteStop, stop)) inviteStop = null;
            stop.Cancel();
            Discard();
            ShowInviteAccess();
        }
    }
}

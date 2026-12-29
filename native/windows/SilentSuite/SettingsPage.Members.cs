// SPDX-License-Identifier: AGPL-3.0-only
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Automation;
using Microsoft.UI.Xaml.Controls;
using SilentSuite.Core;

namespace SilentSuite;

public sealed partial class SettingsPage
{
    private readonly List<Button> accessButtons = [];

    // A missing page of members or sent invites must not turn a partial
    // summary into a management dialog. Only admins can read the member list.
    private static bool CanManageAccess(SharingRow row) =>
        !row.List.Managed && row.Sent is not null && (row.List.Role switch
        {
            SharingRole.Admin => row.Members is not null && (row.Members.Length > 0 || row.Sent.Length > 0),
            SharingRole.Reader or SharingRole.Editor => true,
            _ => false,
        });

    private void UpdateAccessButtons()
    {
        foreach (var button in accessButtons)
            button.IsEnabled = page.CanInvite && RefreshSharing.IsEnabled;
    }

    private Button AccessButton(SharingRow row, int request, SessionState.SignedIn owner)
    {
        var title = $"{row.Name} · {SharingKind(row.List.Kind)}";
        var button = new Button
        {
            Style = (Style)Application.Current.Resources["QuietButton"],
            Content = new Icon { Symbol = "chevron-right", FontSize = 16 },
            Padding = new Thickness(4), MinWidth = 32, MinHeight = 32, IsEnabled = false,
        };
        AutomationProperties.SetName(button, page.Translate("People with access") + " · " + title);
        button.Click += (_, _) => page.Try(() => ManageAccess(request, owner, row, title));
        accessButtons.Add(button);
        return button;
    }

    private sealed record AccessChange(Func<Task<ListStatus>> Apply, string Success,
        string? ConfirmAction = null, string? Warning = null);

    private async Task ManageAccess(int request, SessionState.SignedIn owner, SharingRow row, string title)
    {
        if (inviteStop is not null || Messages.IsAsking || !RefreshSharing.IsEnabled || !page.CanInvite ||
            !CurrentInvite(request, owner) || !CanManageAccess(row)) return;
        using var stop = new CancellationTokenSource();
        inviteStop = stop;
        bool Current() => !stop.IsCancellationRequested && CurrentInvite(request, owner);
        try
        {
            var change = await ChooseAccessChange(owner, row, title, stop.Token);
            if (change is null || !Current()) return;
            if (change.ConfirmAction is { } action && !await Messages.Confirm(XamlRoot, title, change.Warning,
                    action, page.Translate("Cancel"), stop.Token)) return;
            if (!Current()) return;
            if (!page.BeginInvite(this))
            {
                ReloadSharing(page.Translate("Sync before changing who has access."));
                return;
            }
            var fallback = page.Translate("Couldn’t verify access. No change was sent.");
            var done = false;
            try
            {
                UpdateAccessButtons();
                InboxArea.IsEnabled = false;
                ShowInviteAccess();
                InviteReport.Text = page.Translate("Updating access…");
                InviteReport.Visibility = Visibility.Visible;
                if (!await SharingWriteReady(owner, Current, row.List) || !Current()) return;

                // Pass the reviewed records unchanged. Core checks them against the
                // server before the one write. Never repeat an unanswered request.
                fallback = page.Translate("Change unconfirmed. Sync and check access before trying again.");
                var result = await change.Apply();
                done = result == ListStatus.Done;
                fallback = result switch
                {
                    ListStatus.Done => page.Translate("Sharing updated."),
                    ListStatus.Conflict => page.Translate("Sharing changed. Refresh and review access again."),
                    ListStatus.Refused => page.Translate("Sharing could not be changed. Refresh and check access."),
                    _ => fallback,
                };
            }
            catch (CoreException) { /* Keep the preflight or unconfirmed status. */ }
            finally
            {
                FinishSharing(owner, Current, fallback, done ? change.Success : null);
            }
        }
        finally
        {
            if (ReferenceEquals(inviteStop, stop)) inviteStop = null;
            ShowInviteAccess();
        }
    }

    private async Task<AccessChange?> ChooseAccessChange(SessionState.SignedIn owner, SharingRow row,
        string title, CancellationToken stop)
    {
        string T(string key) => page.Translate(key);
        string Format(string key, params object[] values) => string.Format(T(key), values);
        var styles = Application.Current.Resources;
        var panel = new StackPanel { Spacing = 12 };
        var dialog = new ContentDialog
        {
            XamlRoot = XamlRoot, RequestedTheme = ((FrameworkElement)XamlRoot.Content).RequestedTheme,
            Style = (Style)styles["Question"], MinWidth = 512, Content = panel, Title = title,
            CloseButtonText = T("Close"), DefaultButton = ContentDialogButton.None,
        };
        AccessChange? selected = null;
        void Choose(AccessChange change)
        {
            if (selected is not null || stop.IsCancellationRequested) return;
            selected = change;
            dialog.Hide();
        }

        Button Action(string caption, string name, AccessChange change)
        {
            var button = new Button { Style = (Style)Resources["ManageButton"], Content = T(caption) };
            AutomationProperties.SetName(button, name);
            button.Click += (_, _) => Choose(change);
            return button;
        }

        if (row.List.Role != SharingRole.Admin)
        {
            panel.Children.Add(new TextBlock
            {
                Text = Format("Shared with you · {0}. Only its admins can change who has access.", RoleName(row.List.Role)),
                TextWrapping = TextWrapping.Wrap,
            });
            panel.Children.Add(Action("Leave", T("Leave"), new AccessChange(
                () => core.LeaveList(owner, row.List), Format("Left {0}.", title), T("Leave"),
                Format("Leave shared {0}? This removes it from this account.", title))));
        }
        else
        {
            panel.Children.Add(new TextBlock { Text = T("People with access"), Style = (Style)Resources["ConnectionName"] });
            var card = new StackPanel { Style = (Style)Resources["Card"], Padding = new Thickness(0), Spacing = 0 };
            panel.Children.Add(card);
            void Line(string text, params FrameworkElement[] actions)
            {
                var line = new Grid { Style = (Style)Resources["ManagedRow"], ColumnSpacing = 8,
                    BorderThickness = new Thickness(0, card.Children.Count == 0 ? 0 : 1, 0, 0) };
                line.ColumnDefinitions.Add(new ColumnDefinition());
                line.Children.Add(new TextBlock { Text = text, TextWrapping = TextWrapping.Wrap, VerticalAlignment = VerticalAlignment.Center });
                foreach (var control in actions)
                {
                    Grid.SetColumn(control, line.ColumnDefinitions.Count);
                    line.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });
                    line.Children.Add(control);
                }
                card.Children.Add(line);
            }

            Line(T("You"), new TextBlock { Text = RoleName(SharingRole.Admin), Style = (Style)Resources["Label"] });
            foreach (var member in row.Members!)
            {
                var name = member.Username;
                if (string.Equals(name.Trim(), owner.Username.Trim(), StringComparison.OrdinalIgnoreCase)) continue;
                var menu = new MenuFlyout();
                foreach (var role in new[] { SharingRole.Reader, SharingRole.Editor, SharingRole.Admin })
                {
                    var item = new MenuFlyoutItem { Text = RoleName(role), IsEnabled = member.Role != role };
                    var message = role switch
                    {
                        SharingRole.Admin => "{0} is now an admin of {1}.",
                        SharingRole.Editor => "{0} can now edit {1}.",
                        _ => "{0} can now only view {1}.",
                    };
                    if (role != member.Role) item.Click += (_, _) => Choose(new AccessChange(
                        () => core.ChangeMember(owner, row.List.ListId, member, role), Format(message, name, title),
                        role == SharingRole.Admin ? T("Make admin") : null,
                        role == SharingRole.Admin ? Format("Make {0} an admin of {1}? Admins can invite and remove people, including you.", name, title) : null));
                    menu.Items.Add(item);
                }
                var picker = new DropDownButton { Content = RoleName(member.Role), Flyout = menu, MinHeight = 32 };
                AutomationProperties.SetName(picker, Format("Access for {0}", name) + " · " + RoleName(member.Role));
                dialog.Closing += (_, _) => menu.Hide();
                Line(name, picker, Action("Remove", Format("Remove {0}", name), new AccessChange(
                    () => core.ChangeMember(owner, row.List.ListId, member, null), Format("Removed {0} from {1}.", name, title),
                    T("Remove"), Format("Remove {0} from {1}? Removing someone does not revoke a key they already received.", name, title))));
            }
            foreach (var sent in row.Sent!)
            {
                var text = sent.Username + " · " + Format("Invited · {0}", RoleName(sent.Role));
                Line(text, Action("Cancel", Format("Cancel invite for {0}", sent.Username), new AccessChange(
                    () => core.CancelInvitation(owner, sent), Format("Cancelled the invite for {0} to {1}.", sent.Username, title))));
            }
        }
        await Messages.ShowDialog(dialog, stop);
        return selected;
    }
}

// SPDX-License-Identifier: AGPL-3.0-only
using Microsoft.UI.Text;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Automation;
using Microsoft.UI.Xaml.Controls;
using Microsoft.UI.Xaml.Documents;
using SilentSuite.Core;

namespace SilentSuite;

public sealed partial class SettingsPage
{
    private enum SharingState { Checking, Shared, Unknown, Unshared }

    private sealed class SharingRow(SharingList list)
    {
        public SharingList List { get; } = list;
        public SharingState State { get; set; }
        public string Summary { get; set; } = "";
        public TextBlock? Label { get; set; }
        public string Name { get; set; } = "";
        public string Title { get; set; } = "";
        public Button? AddButton { get; set; }
        public HashSet<string>? Recipients { get; set; }
        public SharingMember[]? Members { get; set; }
        public SentInvitation[]? Sent { get; set; }
    }

    private bool SharingActive => IsLoaded && !overview && selected == "Sharing";

    private async Task<bool> SharingWriteReady(SessionState.SignedIn owner, Func<bool> current, SharingList? reviewed = null)
    {
        if (await core.SessionState() != owner || !current()) return false;
        if (reviewed is not null && (!(await core.SharingLists(owner)).Contains(reviewed) || !current())) return false;
        return await core.SyncStatus() is { Phase: SyncPhase.Idle, WaitingChanges: 0, CopyState: not OfflineCopy.Locked }
            && current();
    }

    private void FinishSharing(SessionState.SignedIn owner, Func<bool> current, string fallback, string? detail = null)
    {
        var here = page.EndInvite(this, owner) && SharingActive;
        if (here && current()) ReloadSharing(detail ?? fallback);
        else
        {
            // A reminder, lock or session replacement must not expose names on a different screen.
            if (here) ShowDetails();
            page.ShowImportSummary(fallback);
        }
    }

    private void ClearSharing()
    {
        inviteStop?.Cancel();
        inviteRows = [];
        accessButtons.Clear();
        inboxAfterSync = false;
        InboxArea.Visibility = Visibility.Collapsed;
        InboxArea.IsEnabled = false;
        InboxRows.Children.Clear();
        ShareButton.Visibility = InviteReport.Visibility = Visibility.Collapsed;
        InviteReport.Text = "";
        SharingRows.Children.Clear();
        UnsharedRows.Children.Clear();
        ShowUnshared.Visibility = UnsharedRows.Visibility = RefreshSharing.Visibility = Visibility.Collapsed;
        SharingMessage.Text = "";
    }

    private void OnSharingSecurity(object sender, RoutedEventArgs e)
    {
        if (!SharingActive || page.HoldingSettings) return;
        selected = "Security";
        Show();
        (narrow ? Back : links[selected]).Focus(FocusState.Keyboard);
    }

    private void OnRefreshSharing(object sender, RoutedEventArgs e)
    {
        if (SharingActive && RefreshSharing.IsEnabled && !page.HoldingSettings) ShowDetails();
    }

    private void OnShowUnshared(object sender, RoutedEventArgs e)
    {
        if (SharingActive && signedIn && !page.IsLocked)
            ExpandUnshared(UnsharedRows.Visibility != Visibility.Visible);
    }

    private void ExpandUnshared(bool open)
    {
        UnsharedRows.Visibility = open ? Visibility.Visible : Visibility.Collapsed;
        UnsharedArrow.Symbol = open ? "chevron-down" : "chevron-right";
        AutomationProperties.SetItemStatus(ShowUnshared, page.Translate(open ? "Expanded" : "Collapsed"));
    }

    private void SharingStatus(string message)
    {
        SharingMessage.Text = page.Translate(message);
        SharingMessage.Visibility = message.Length > 0 ? Visibility.Visible : Visibility.Collapsed;
    }

    private void LoadSharing()
    {
        SharingTitle.Text = page.Translate("Sharing");
        ShareLabel.Text = page.Translate("Share");
        AutomationProperties.SetName(ShareButton, ShareLabel.Text);
        if (page.SendingInvite) return;
        SharingEncryption.Text = page.Translate("End-to-end encrypted");
        SharingHint.Text = page.Translate("Your own fingerprint is under Settings → Security.");
        AutomationProperties.SetName(SharingSecurity, SharingHint.Text);
        SharedTitle.Text = page.Translate("Shared");
        SharingRefreshLabel.Text = page.Translate("Refresh");
        AutomationProperties.SetName(RefreshSharing, SharingRefreshLabel.Text);
        if (!signedIn || page.TaskSession is not SessionState.SignedIn owner)
        {
            SharingStatus("Sign in before managing shared calendars, task lists, address books, or notebooks.");
            return;
        }
        if (page.IsLocked || owner.Access == AccountAccess.Unconfirmed)
        {
            SharingStatus("Connect and sync to see sharing details.");
            return;
        }
        RefreshSharing.Visibility = Visibility.Visible;
        RefreshSharing.IsEnabled = false;
        SharingStatus("Checking who has access…");
        var request = detailRequest;
        page.Try(() => ReadSharing(request, owner));
    }

    private async Task ReadSharing(int request, SessionState.SignedIn owner)
    {
        bool Current() => request == detailRequest && SharingActive && signedIn && !page.IsLocked &&
            ReferenceEquals(page.TaskSession, owner);

        bool idle = false;
        async Task<bool> Confirm()
        {
            if (!Current()) return false;
            var session = await core.SessionState();
            if (!Current()) return false;
            var sync = await core.SyncStatus();
            if (!Current()) return false;
            idle = sync is { Phase: SyncPhase.Idle, WaitingChanges: 0 };
            if (session != owner || sync.CopyState == OfflineCopy.Locked)
            {
                if (Current())
                {
                    ClearSharing();
                    SharingStatus("Connect and sync to see sharing details.");
                }
                return false;
            }
            if (inboxAfterSync && idle)
            {
                // Sync may have finished between the status read and the UI notification.
                ReloadSharing(InviteReport.Text);
                return false;
            }
            return Current();
        }

        // Authentication and access failures invalidate the whole view. Other
        // read failures leave the independent member and invitation checks useful.
        static bool Partial(CoreException error) => error is CoreException.ServerUnreachable
            or CoreException.NotFound or CoreException.ReadOnly or CoreException.Internal;

        try
        {
            if (!await Confirm()) return;
            var writable = owner is { Hosted: false, Access: AccountAccess.ReadWrite };
            // Accepting an invitation starts a sync. If the inventory precedes that
            // download, read it again when idle, without repeating the answer.
            inboxAfterSync = writable && !idle;
            var lists = await core.SharingLists(owner);
            if (!await Confirm()) return;
            var rows = lists.Select(list => new SharingRow(list)).ToArray();
            foreach (var (kind, title) in SharingGroups)
            {
                var group = rows.Where(r => r.List.Kind == kind).ToArray();
                var names = ChoiceNames(group.Select(r => r.List.Name), page.Translate("Shared collection"));
                for (var i = 0; i < group.Length; i++)
                {
                    group[i].Name = names[i];
                    group[i].Title = page.Translate(title) + " · " + names[i];
                }
            }
            foreach (var row in rows)
            {
                if (row.List.Managed)
                    SetSharing(row, SharingState.Unshared, page.Translate("Generated from your contacts · can’t be shared"));
                else if (row.List.Role != SharingRole.Admin)
                    SetSharing(row, SharingState.Shared, string.Format(page.Translate("Shared with you · {0}"), RoleName(row.List.Role)));
                else
                    SetSharing(row, SharingState.Checking, page.Translate("Checking who has access…"));
            }
            RenderSharing(rows);

            if (writable)
            {
                if (idle && !inboxAfterSync)
                {
                    ReceivedInvitation[]? inbox = null;
                    try { inbox = await core.ReceivedInvitations(owner); }
                    catch (CoreException error) when (Partial(error) || error is CoreException.AccessUnconfirmed) { }
                    if (!await Confirm()) return;
                    ShowInbox(request, owner, inbox);
                }
                else
                {
                    inboxAfterSync = true;
                    InboxHint("Sync to check for invitations.");
                }
            }

            var admins = rows.Where(r => r.State == SharingState.Checking).ToArray();
            if (admins.Length == 0 && (!writable || rows.All(row => row.List.Managed))) return;
            ILookup<string, SentInvitation>? sent = null;
            try { sent = (await core.SentInvitations(owner)).ToLookup(i => i.ListId); }
            catch (CoreException error) when (Partial(error)) { }
            if (!await Confirm()) return;
            foreach (var row in admins)
            {
                SharingMember[]? members = null;
                try { members = await core.SharingMembers(owner, row.List.ListId); }
                catch (CoreException error) when (Partial(error)) { }
                if (!await Confirm()) return;

                var details = new List<string>();
                if (members is not null)
                    details.AddRange(members.Select(m => $"{m.Username} · {RoleName(m.Role)}"));
                if (sent is not null)
                    foreach (var invite in sent[row.List.ListId])
                        details.Add(invite.Username + " · " + string.Format(page.Translate("Invited · {0}"), RoleName(invite.Role)));

                if (members is not null && sent is not null)
                {
                    row.Members = members;
                    row.Sent = sent[row.List.ListId].ToArray();
                    row.Recipients = members.Select(m => m.Username).Concat(row.Sent.Select(i => i.Username))
                        .Select(name => name.Trim()).ToHashSet(StringComparer.OrdinalIgnoreCase);
                }

                // Partial reads can prove sharing, but never privacy.
                var shared = details.Count > 0;
                if (members is null) details.Add(page.Translate("Couldn’t check who else has access."));
                if (sent is null) details.Add(page.Translate("Couldn’t load sent invitations."));
                if (details.Count == 0)
                    SetSharing(row, SharingState.Unshared, page.Translate("Only you"));
                else
                    SetSharing(row, shared ? SharingState.Shared : SharingState.Unknown, string.Join("\n", details));
            }
            if (writable && sent is not null)
            {
                inviteRows = admins.Where(row => row.Recipients is not null).ToArray();
                foreach (var row in rows.Where(row => row.List.Role != SharingRole.Admin && !row.List.Managed))
                    row.Sent = sent[row.List.ListId].ToArray();
            }
            RenderSharing(rows);
            ShowInviteAccess();
        }
        catch (CoreException error)
        {
            if (!Current()) return;
            ClearSharing();
            var reconnect = error is CoreException.AccessUnconfirmed;
            SharingStatus(reconnect ? "Connect and sync to see sharing details." : "Couldn’t load collections.");
            if (reconnect || Partial(error))
                RefreshSharing.Visibility = Visibility.Visible;
        }
        finally
        {
            if (Current())
            {
                RefreshSharing.IsEnabled = true;
                InboxArea.IsEnabled = page.CanInvite;
                UpdateAccessButtons();
            }
        }
    }

    private string RoleName(SharingRole role) => page.Translate(role switch
    {
        SharingRole.Admin => "Admin",
        SharingRole.Editor => "Read/write",
        _ => "Read-only",
    });

    private void SetSharing(SharingRow row, SharingState state, string summary)
    {
        row.State = state;
        row.Summary = summary;
        if (row.Label is null) return;
        var name = row.Name;
        row.Label.Inlines.Clear();
        row.Label.Inlines.Add(new Run { Text = name, FontWeight = FontWeights.Medium });
        row.Label.Inlines.Add(new Run { Text = "  " + summary, FontSize = 12 });
        AutomationProperties.SetName(row.Label, name + ", " + summary);
    }

    private static readonly (ListKind Kind, string Title)[] SharingGroups =
        [(ListKind.Event, "Calendars"), (ListKind.Contact, "Address books"),
         (ListKind.Task, "Task lists"), (ListKind.Note, "Notebooks")];

    private void RenderSharing(SharingRow[] rows)
    {
        SharingRows.Children.Clear();
        UnsharedRows.Children.Clear();
        var loading = rows.Any(r => r.State == SharingState.Checking);
        SharingStatus(loading ? "Checking who has access…" : rows.All(r => r.State == SharingState.Unshared) ? "Nothing shared yet." : "");
        foreach (var state in new[] { SharingState.Shared, SharingState.Checking, SharingState.Unknown, SharingState.Unshared })
        {
            var group = rows.Where(r => r.State == state).ToArray();
            if (group.Length == 0 || (loading && state == SharingState.Unshared)) continue;
            var panel = SharingRows;
            if (state == SharingState.Unknown)
                panel.Children.Add(new TextBlock { Text = page.Translate("Couldn’t check who has access"), Style = (Style)Resources["ConnectionName"] });
            if (state == SharingState.Unshared)
            {
                panel = UnsharedRows;
                UnsharedLabel.Text = string.Format(page.Translate("Not shared ({0})"), group.Length);
                AutomationProperties.SetName(ShowUnshared, UnsharedLabel.Text);
                ShowUnshared.Visibility = Visibility.Visible;
                ExpandUnshared(false);
            }
            foreach (var (kind, title) in SharingGroups)
            {
                var items = group.Where(r => r.List.Kind == kind).ToArray();
                if (items.Length == 0) continue;
                var section = new StackPanel();
                section.Children.Add(new TextBlock { Style = (Style)Resources["ManagedHeading"], Text = page.Translate(title).ToUpperInvariant() });
                var card = new StackPanel { Style = (Style)Resources["Card"], Padding = new Thickness(0), Spacing = 0 };
                foreach (var row in items)
                {
                    var line = new Grid { Style = (Style)Resources["ManagedRow"], CornerRadius = new CornerRadius(0),
                        BorderThickness = new Thickness(0, card.Children.Count == 0 ? 0 : 1, 0, 0), MinHeight = 40 };
                    var label = new TextBlock { TextWrapping = TextWrapping.Wrap, VerticalAlignment = VerticalAlignment.Center };
                    row.Label = label;
                    SetSharing(row, row.State, row.Summary);
                    line.Children.Add(label);
                    void AddAction(Button action)
                    {
                        if (line.ColumnDefinitions.Count == 0)
                        {
                            line.ColumnSpacing = 8;
                            line.ColumnDefinitions.Add(new ColumnDefinition());
                        }
                        Grid.SetColumn(action, line.ColumnDefinitions.Count);
                        line.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });
                        line.Children.Add(action);
                    }
                    if (row.Recipients is not null && !hostedSession && page.CanManageLists)
                    {
                        var add = new Button { Style = (Style)Resources["ManageButton"], Content = page.Translate("Add someone") };
                        AutomationProperties.SetName(add, page.Translate("Add someone") + " · " + row.Title);
                        add.Click += (_, _) => StartInvite(row);
                        AddAction(add);
                        row.AddButton = add;
                    }
                    if (CanManageAccess(row) && page.TaskSession is SessionState.SignedIn owner && CurrentInvite(detailRequest, owner))
                        AddAction(AccessButton(row, detailRequest, owner));
                    card.Children.Add(line);
                }
                section.Children.Add(card);
                panel.Children.Add(section);
            }
        }
    }
}

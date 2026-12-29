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
    }

    private bool SharingActive => IsLoaded && !overview && selected == "Sharing";

    private void ClearSharing()
    {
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

        async Task<bool> Confirm()
        {
            if (!Current()) return false;
            var session = await core.SessionState();
            if (!Current()) return false;
            if (session != owner || (await core.SyncStatus()).CopyState == OfflineCopy.Locked)
            {
                if (Current())
                {
                    ClearSharing();
                    SharingStatus("Connect and sync to see sharing details.");
                }
                return false;
            }
            return Current();
        }

        // Authentication and access failures invalidate the whole view. Other
        // read failures leave the independent member and invitation checks useful.
        static bool Partial(CoreException error) => error is CoreException.ServerUnreachable
            or CoreException.Failed or CoreException.NotFound or CoreException.ReadOnly or CoreException.Internal;

        try
        {
            if (!await Confirm()) return;
            var lists = await core.SharingLists(owner);
            if (!await Confirm()) return;
            var rows = lists.Select(list => new SharingRow(list)).ToArray();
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

            var admins = rows.Where(r => r.State == SharingState.Checking).ToArray();
            if (admins.Length == 0) return;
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

                // Partial reads can prove sharing, but never privacy.
                var shared = details.Count > 0;
                if (members is null) details.Add(page.Translate("Couldn’t check who else has access."));
                if (sent is null) details.Add(page.Translate("Couldn’t load sent invitations."));
                if (details.Count == 0)
                    SetSharing(row, SharingState.Unshared, page.Translate("Only you"));
                else
                    SetSharing(row, shared ? SharingState.Shared : SharingState.Unknown, string.Join("\n", details));
            }
            RenderSharing(rows);
        }
        catch (CoreException error)
        {
            if (!Current()) return;
            ClearSharing();
            SharingStatus("Couldn’t load collections.");
            if (Partial(error))
                RefreshSharing.Visibility = Visibility.Visible;
        }
        finally
        {
            if (Current()) RefreshSharing.IsEnabled = true;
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
        var name = string.IsNullOrWhiteSpace(row.List.Name) ? page.Translate("Shared collection") : row.List.Name;
        row.Label.Inlines.Clear();
        row.Label.Inlines.Add(new Run { Text = name, FontWeight = FontWeights.Medium });
        row.Label.Inlines.Add(new Run { Text = "  " + summary, FontSize = 12 });
        AutomationProperties.SetName(row.Label, name + ", " + summary);
    }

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
            foreach (var (kind, title) in new[] { (ListKind.Event, "Calendars"), (ListKind.Contact, "Address books"),
                (ListKind.Task, "Task lists"), (ListKind.Note, "Notebooks") })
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
                    card.Children.Add(line);
                }
                section.Children.Add(card);
                panel.Children.Add(section);
            }
        }
    }
}

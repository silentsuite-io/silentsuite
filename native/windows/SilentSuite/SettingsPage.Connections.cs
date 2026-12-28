// SPDX-License-Identifier: AGPL-3.0-only
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Automation;
using Microsoft.UI.Xaml.Controls;
using SilentSuite.Core;

namespace SilentSuite;

public sealed partial class SettingsPage
{
    private AccountAccess? access;
    private bool loadingConnections;

    private void ClearConnections()
    {
        loadingConnections = false;
        ConnectionRows.Children.Clear();
        ConnectionsCard.Visibility = Visibility.Collapsed;
        ManageConnections.Visibility = Visibility.Collapsed;
    }

    private void OnRefreshConnections(object sender, RoutedEventArgs e)
    {
        if (!loadingConnections && selected == "Import" && !overview) ShowConnections();
    }

    private void ShowConnections()
    {
        ConnectionRows.Children.Clear();
        ManageConnections.Visibility = Visibility.Collapsed;
        ConnectionsCard.Visibility = Visibility.Visible;
        ConnectionGuidance.Visibility = Visibility.Collapsed;
        if (!signedIn || page.IsLocked || access is null or AccountAccess.Unconfirmed)
        {
            RefreshConnections.Visibility = Visibility.Collapsed;
            ConnectionStatus.Text = !signedIn ? "Sign in again to see connected calendars."
                : "Connect and sync to see connected calendars.";
            return;
        }

        RefreshConnections.Visibility = Visibility.Visible;
        ConnectionStatus.Text = "Loading connected calendars…";
        loadingConnections = true;
        var request = detailRequest;
        page.Try(async () =>
        {
            CalendarConnections? result;
            try
            {
                result = await core.CalendarConnections();
            }
            catch (CoreException error)
            {
                if (request != detailRequest) return;
                loadingConnections = false;
                ConnectionStatus.Text = error switch
                {
                    CoreException.Unsupported => "Connected calendars are unavailable on this server.",
                    CoreException.TooManyAttempts or CoreException.SessionEnded or CoreException.AccessUnconfirmed => Messages.For(error),
                    _ => "Could not load connected calendars. Check your connection and refresh.",
                };
                return;
            }
            // Navigation, session and lock changes all clear details and invalidate this request.
            if (request != detailRequest) return;
            loadingConnections = false;
            if (result is null)
            {
                ConnectionsCard.Visibility = Visibility.Collapsed;
                return;
            }

            ConnectionStatus.Text = !result.Enabled
                ? result.PremiumRequired ? "You need Premium to sync connected calendars." : "Calendar sync is unavailable."
                : !result.Sources.Any() ? "No connected calendars." : "View only in the Windows app.";
            foreach (var source in result.Sources)
            {
                var row = new StackPanel { Spacing = 4 };
                var label = new TextBlock
                {
                    Text = string.IsNullOrWhiteSpace(source.Label) ? "Calendar " + source.SourceId[..8] : source.Label,
                    Style = (Style)Resources["ConnectionName"],
                };
                AutomationProperties.SetAutomationId(label, $"ConnectionName{ConnectionRows.Children.Count}");
                row.Children.Add(label);
                var detail = new TextBlock { Text = Describe(source, result.Enabled), Style = (Style)Resources["Label"] };
                AutomationProperties.SetAutomationId(detail, $"ConnectionDetail{ConnectionRows.Children.Count}");
                row.Children.Add(detail);
                ConnectionRows.Children.Add(row);
            }
            var writable = access == AccountAccess.ReadWrite;
            ConnectionGuidance.Visibility = Visibility.Visible;
            ConnectionGuidance.Text = !writable ? "This account is read-only."
                : "Manage connections in Settings › Import in the web app. Return here and refresh to see changes.";
            // A self-hosted sync origin does not tell us the address of its web app.
            ManageConnections.Visibility = hostedSession && writable && (result.Enabled || result.Sources.Any())
                ? Visibility.Visible : Visibility.Collapsed;
        });
    }

    private static string Describe(CalendarConnection source, bool enabled)
    {
        var state = !enabled ? "Unavailable" : source.State switch
        {
            "initializing" when source.SyncIssue is not null => "Sync interrupted",
            "initializing" => source.Progress is null ? "Starting sync" : "First sync in progress",
            "active" => source.Stale ? "Out of date" : "Syncing",
            "paused" => "Paused",
            "expired" => "Expired",
            "unavailable" => "Unavailable",
            "unauthorized" => "Sign in again",
            "uncertain" => "Checking calendar",
            "disconnecting" => "Disconnecting",
            _ => "Needs attention",
        };
        if (DateTimeOffset.TryParse(source.LastSuccess, out var synced))
            state += $" · Last synced {synced.ToLocalTime():g}";
        if (source.Pending > 0) state += $" · {source.Pending} pending";
        if (enabled && source.Overflow is { } limit)
        {
            state += limit.Blocked ? "\nSync couldn’t update this calendar." : "\nSome events are missing. This copy is read-only.";
            if (limit.Oversized > 0) state += $"\nFiles above 1 MiB: {limit.Oversized}.";
            if (limit.Excess > 0) state += $"\nFiles over the 2,000-file limit: {limit.Excess}.";
            if (limit.FileLabel is { Length: > 0 } file) state += $"\nCheck \u2068{file}\u2069 at your provider.";
            state += "\nSharing is paused until a complete sync succeeds.";
        }
        else if (enabled && source.State == "initializing")
        {
            if (source.Progress is { } progress)
                state += $"\n{progress.Done} of {progress.Total} calendar files checked. Refresh to see progress.";
            if (source.SyncIssue is not null)
            {
                state += source.SyncIssue == "unsupported" ? "\nThe calendar is too large or contains unsupported data."
                    : "\nCouldn’t finish syncing with the provider.";
                if (DateTimeOffset.TryParse(source.NextPoll, out var next)) state += $" Next attempt after {next.ToLocalTime():g}.";
            }
        }
        if (source.AtCapacity) state += "\nChange history is full. Disconnect and reconnect to make edits again.";
        return state;
    }
}

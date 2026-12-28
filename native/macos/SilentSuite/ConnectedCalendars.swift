// SPDX-License-Identifier: AGPL-3.0-only
import SwiftUI

/// The signed-in server lists connections. Only the web app can manage them.
struct ConnectedCalendars: View {
    let model: AppModel
    let state: WindowState
    let account: AppModel.Account
    let access: AccountAccess

    @Environment(\.openURL) private var openURL
    @State private var list: CalendarConnections?
    @State private var confirmed = false
    @State private var problem: String?
    @State private var request = 0
    @State private var loading = true
    @State private var returningFromBrowser = false

    static func supportsOrigin(_ server: String) -> Bool {
        guard let url = URLComponents(string: server) else { return false }
        return url.scheme?.lowercased() == "https" && url.host?.isEmpty == false &&
            url.user == nil && url.password == nil && url.query == nil && url.fragment == nil &&
            (url.percentEncodedPath.isEmpty || url.percentEncodedPath == "/")
    }

    private var current: Bool {
        guard case .signedIn(_, _, _, let actual, _) = model.session else { return false }
        return model.account == account && access == actual && actual != .unconfirmed &&
            !model.isLocked && !model.preferences.signingOut &&
            state.area == .settings && state.settingsTopic == .import
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            // Self-hosted servers must confirm support before the section appears.
            if current && (account.hosted || confirmed) {
                section.padding(.bottom, 32)
            }
        }
        .task(id: current ? request : nil) { await load(request) }
        .onReceive(NotificationCenter.default.publisher(for: NSApplication.didBecomeActiveNotification)) { _ in
            guard returningFromBrowser else { return }
            returningFromBrowser = false
            refresh()
        }
    }

    private var section: some View {
        VStack(alignment: .leading, spacing: 12) {
            Text("Connected calendars").line(.base, .semibold).accessibilityAddTraits(.isHeader)
            Text("Connect a calendar from another provider to keep it in sync. Importing a file copies events once.")
                .paragraph(.sm).foregroundStyle(Look.muted)
            if access == .readOnly {
                Text("This account is read-only.").paragraph(.sm).accessibilityIdentifier("connections-read-only")
            }
            if let list {
                if !list.enabled {
                    Text(list.premiumRequired ? "You need Premium to sync connected calendars." : "Calendar sync is unavailable.")
                        .paragraph(.sm)
                } else if list.sources.isEmpty {
                    Text("No connected calendars.").paragraph(.sm)
                } else if list.sources.count == 8 {
                    Text("The calendar limit has been reached.").paragraph(.sm)
                }
                ForEach(Array(list.sources.enumerated()), id: \.element.sourceId) { index, source in
                    ConnectionRow(source: source, number: index + 1, enabled: list.enabled)
                }
            }
            if let problem {
                Text(verbatim: problem).paragraph(.sm).foregroundStyle(Look.dangerText)
                    .accessibilityIdentifier("connections-error")
            }
            if canManage && !account.hosted {
                Text("To manage connections, open Settings › Import › Connected calendars in your server’s web app, then refresh here.")
                    .paragraph(.sm).foregroundStyle(Look.muted)
            }
            HStack(spacing: 8) {
                if account.hosted && canManage { manageButton }
                Button("Refresh", action: refresh)
                    .buttonStyle(WebButton())
                    .accessibilityLabel("Refresh connected calendars")
                    .accessibilityIdentifier("connections-refresh")
                if loading {
                    ProgressView().controlSize(.small).accessibilityLabel("Loading connected calendars")
                } else if request > 0 && list != nil {
                    Text("Refreshed").line(.xs).foregroundStyle(Look.muted)
                }
            }
            .disabled(loading)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    private var canManage: Bool {
        guard access == .readWrite, let list else { return false }
        return list.enabled || !list.sources.isEmpty
    }

    private var manageButton: some View {
        // A self-hosted sync endpoint does not tell us the approved web origin.
        let url = URL(string: "https://app.silentsuite.io/settings/import#caldav-connections")!
        return Button {
            guard current, canManage, account.hosted, !loading else { return }
            returningFromBrowser = true
            openURL(url)
        } label: {
            HStack(spacing: 8) {
                Text("Manage in the web app")
                Icon(.externalLink, 16)
            }
        }
        .buttonStyle(WebButton(kind: .main))
        .accessibilityLabel("Manage connected calendars in the web app")
        .accessibilityValue(Text(verbatim: url.absoluteString))
        .accessibilityIdentifier("connections-manage")
        .help(url.absoluteString)
    }

    private func refresh() {
        guard current, !loading else { return }
        loading = true
        problem = nil
        request += 1
    }

    private func load(_ ticket: Int) async {
        guard current, !Task.isCancelled else { return }
        loading = true
        let scope = model.preferences
        var result: CalendarConnections?
        var failure: String?
        do {
            result = try await model.client.calendarConnections()
            if result == nil { failure = String(localized: "Connected calendars are unavailable on this server.") }
        } catch CoreError.Unsupported {
            failure = String(localized: "Connected calendars are unavailable on this server.")
        } catch CoreError.ServerUnreachable {
            failure = String(localized: "Couldn’t load connected calendars. Check your connection and refresh.")
        } catch {
            failure = message(for: error)
        }
        guard !Task.isCancelled, current, model.preferences === scope, ticket == request else { return }
        // Keep Refresh available after a temporary failure, without stale labels.
        if result != nil { confirmed = true }
        list = result
        problem = failure
        loading = false
    }
}

private struct ConnectionRow: View {
    let source: CalendarConnection
    let number: Int
    let enabled: Bool

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            Look.border.frame(height: 1).padding(.bottom, 4)
            if let label = source.label, !label.isEmpty {
                Text(verbatim: label).paragraph(.sm, .medium)
            } else {
                Text("Calendar \(number)").paragraph(.sm, .medium)
            }
            Text(verbatim: summary).paragraph(.sm).foregroundStyle(Look.muted)
            if enabled, let overflow = source.overflow {
                limits(overflow)
            } else if enabled && source.state == "initializing" {
                if let progress = source.progress {
                    Text("\(progress.done) of \(progress.total) calendar files checked. Refresh to see progress.")
                        .paragraph(.sm)
                }
                if let issue = source.syncIssue {
                    Text(issue == "unsupported"
                         ? "Sync stopped because the calendar is too large or contains unsupported data."
                         : "Couldn’t finish syncing with the provider.").paragraph(.sm)
                    if let next = date(source.nextPoll) {
                        Text("Next attempt after \(next).").paragraph(.sm)
                    }
                }
            }
            if source.atCapacity {
                Text("Change history is full. Disconnect and reconnect to make edits again.").paragraph(.sm)
            }
        }
    }

    private func date(_ raw: String?) -> String? {
        guard let raw else { return nil }
        let value = (try? Date.ISO8601FormatStyle(includingFractionalSeconds: true).parse(raw))
            ?? (try? Date.ISO8601FormatStyle().parse(raw))
        return value?.formatted(date: .abbreviated, time: .shortened)
    }

    private var summary: String {
        var parts = [String(localized: status)]
        if let last = date(source.lastSuccess) { parts.append(String(localized: "Last synced \(last)")) }
        if source.pending > 0 { parts.append(String(localized: "\(source.pending) pending")) }
        return parts.joined(separator: " · ")
    }

    private var status: LocalizedStringResource {
        guard enabled else { return "Unavailable" }
        switch source.state {
        case "initializing" where source.syncIssue != nil: return "Sync interrupted"
        case "initializing" where source.progress != nil: return "First sync in progress"
        case "initializing": return "Starting sync"
        case "active": return source.stale ? "Out of date" : "Syncing"
        case "paused": return "Paused"
        case "expired": return "Expired"
        case "unavailable": return "Unavailable"
        case "unauthorized": return "Sign in again"
        case "uncertain": return "Checking calendar"
        case "disconnecting": return "Disconnecting"
        default: return "Needs attention"
        }
    }

    @ViewBuilder private func limits(_ issue: ConnectionOverflow) -> some View {
        Text(issue.blocked ? "Sync couldn’t update this calendar." : "Some events are missing. This copy is read-only.")
            .paragraph(.sm)
        if issue.oversized > 0 {
            Text(issue.oversized == 1 ? "One file exceeds the 1 MiB limit." : "\(issue.oversized) files exceed the 1 MiB limit.")
                .paragraph(.sm)
        }
        if issue.excess > 0 {
            Text(issue.excess == 1 ? "One file is over the 2,000-file limit." : "\(issue.excess) files are over the 2,000-file limit.")
                .paragraph(.sm)
        }
        if let file = issue.fileLabel, !file.isEmpty {
            Text("Check \u{2068}\(file)\u{2069} at your provider.").paragraph(.sm)
        }
        Text("Sharing is paused until a complete sync succeeds.").paragraph(.sm)
    }
}

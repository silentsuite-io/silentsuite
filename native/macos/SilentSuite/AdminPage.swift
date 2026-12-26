// SPDX-License-Identifier: AGPL-3.0-only
import SwiftUI

struct AdminPage: View {
    let model: AppModel
    let account: AppModel.Account
    var contentFocused: FocusState<Bool>.Binding
    @Environment(\.openURL) private var openURL
    @State private var request = 0
    @State private var responded: Bool?
    @State private var checked: Date?

    private var dashboard: URL? {
        guard var base = URLComponents(string: account.server), base.scheme?.lowercased() == "https",
              base.host?.isEmpty == false, base.user == nil, base.password == nil,
              base.query == nil, base.fragment == nil else { return nil }
        // Keep any deployment prefix, including its original case and percent escapes.
        let path = base.percentEncodedPath
        base.percentEncodedPath = path + (path.hasSuffix("/") ? "admin/" : "/admin/")
        return base.url
    }

    private var current: Bool {
        model.account == account && !account.hosted && !model.isLocked && !model.hasEnded
    }

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 24) {
                Text("Self-Hosted Admin").line(.lg, .semibold).accessibilityAddTraits(.isHeader)
                HStack(spacing: 20) {
                    HStack(spacing: 8) {
                        Circle().fill(responded == nil ? Look.muted : responded == true ? Look.success : Look.dangerText)
                            .frame(width: 10, height: 10)
                        Text(responded == nil ? "Checking..." : responded == true ? "Server responded" : "Server unreachable")
                            .line(.xs, .medium)
                            .foregroundStyle(responded == nil ? Look.muted : responded == true ? Look.successText : Look.dangerText)
                    }
                    HStack(spacing: 4) {
                        Icon(.activity, 12)
                        Text("Last check \(checked?.formatted(date: .omitted, time: .standard) ?? "–")").line(.xs)
                    }
                    .foregroundStyle(Look.muted)
                    Spacer(minLength: 0)
                    Button {
                        responded = nil
                        request += 1
                    } label: {
                        HStack(spacing: 6) { Icon(.refreshCw, 12); Text("Re-check") }
                    }
                    .buttonStyle(WebButton(isSmall: true))
                    .focused(contentFocused)
                    .disabled(responded == nil)
                }
                .padding(16)
                .panel(Look.surface, line: Look.border, radius: 8)
                VStack(alignment: .leading, spacing: 16) {
                    HStack(spacing: 12) {
                        Icon(.users, 20).foregroundStyle(Look.primaryText)
                            .frame(width: 40, height: 40).background(Look.primary.opacity(0.1), in: .rect(cornerRadius: 8))
                        Text("User Management").line(.sm, .medium)
                    }
                    Text("View, create and delete users in the server’s admin panel. It is off by default. The setup guide shows how to turn it on.")
                        .paragraph(.sm)
                    HStack(spacing: 12) {
                        if let url = dashboard {
                            Button {
                                if current { openURL(url) }
                            } label: {
                                HStack(spacing: 8) { Icon(.externalLink, 16); Text("Open admin panel") }
                            }
                            .buttonStyle(WebButton(kind: .main))
                            .accessibilityValue(Text(verbatim: url.absoluteString))
                            .help(url.absoluteString)
                        }
                        Link("Setup guide", destination: URL(string: "https://docs.silentsuite.io/self-hosting/admin-dashboard")!)
                            .foregroundStyle(Look.primaryText)
                    }
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                .padding(20)
                .panel(Look.surface, line: Look.border, radius: 8)
            }
            .foregroundStyle(Look.foreground)
            .frame(maxWidth: 896)
            .padding(Look.Layout.contentPadding)
            .frame(maxWidth: .infinity)
        }
        .task(id: request) {
            guard current else { return }
            let ok = (try? await model.client.checkServer()) ?? false
            guard !Task.isCancelled, current else { return }
            checked = .now
            responded = ok
        }
    }
}

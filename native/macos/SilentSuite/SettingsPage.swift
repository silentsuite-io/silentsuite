// SPDX-License-Identifier: AGPL-3.0-only
import SwiftUI

enum SettingsTopic: String {
    case account, security, subscription, region, calendar, appearance, extras, sharing, `import`, export, mobile, desktop, experimental, report

    var title: LocalizedStringResource {
        switch self {
        case .account: "Account"
        case .security: "Security"
        case .subscription: "Subscription"
        case .region: "Language and time"
        case .calendar: "Calendar"
        case .appearance: "Appearance"
        case .extras: "Extras"
        case .sharing: "Sharing"
        case .import: "Import"
        case .export: "Export"
        case .mobile: "Mobile app"
        case .desktop: "Desktop bridge"
        case .experimental: "Experimental"
        case .report: "Report a problem"
        }
    }

    var hint: LocalizedStringResource {
        switch self {
        case .account: "Profile"
        case .region: "Date, time zone and formats"
        case .calendar: "Day hours and reminders"
        case .appearance: "Theme, colour and notifications"
        case .extras: "Calendar views"
        case .security: "Password & account fingerprint"
        case .subscription: "Plan & billing"
        case .sharing: "Invitations & members"
        case .import: "Calendars, tasks & contacts"
        case .export: "Download your data"
        case .mobile: "Android install options"
        case .desktop: "Use desktop calendar clients"
        case .experimental: "Optional features in development"
        case .report: "Problems & feature requests"
        }
    }
}

struct SettingsPage: View {
    let model: AppModel
    let state: WindowState
    let contentFocused: FocusState<Bool>.Binding
    @State private var hovered: SettingsTopic?
    @State private var details: DesktopAccount?
    @State private var loading = true

    var body: some View {
        GeometryReader { proxy in
            let sidebar = state.isCollapsed ? Look.Layout.sidebarCollapsed : Look.Layout.sidebarExpanded
            let wide = proxy.size.width + sidebar >= 1024
            let topic = state.settingsTopic ?? .account
            ScrollViewReader { reader in
                ScrollView {
                    VStack(alignment: .leading, spacing: 24) {
                        if !wide && state.settingsTopic != nil {
                            Button { state.settingsTopic = nil } label: {
                                HStack(spacing: 4) {
                                    Icon(.chevronLeft, 16)
                                    Text("Settings").line(.sm, .medium)
                                }
                                .foregroundStyle(Look.muted)
                                .frame(height: 44)
                                .focusMark()
                            }
                            .buttonStyle(Bare())
                            .accessibilityLabel("Back to Settings")
                            .focused(contentFocused)
                        } else {
                            Text("Settings").line(.lg, .semibold).accessibilityAddTraits(.isHeader)
                        }
                        HStack(alignment: .top, spacing: 32) {
                            if wide || state.settingsTopic == nil {
                                navigation(wide, topic)
                                    .frame(width: wide ? 200 : nil)
                                    .focusSection()
                            }
                            if wide || state.settingsTopic != nil {
                                SettingsDetail(model: model, state: state, topic: topic, details: details, loading: loading)
                                    .id(topic)
                                    .frame(maxWidth: .infinity, alignment: .leading)
                                    .focusSection()
                            }
                        }
                    }
                    .frame(maxWidth: wide ? 896 : 672, alignment: .leading)
                    .padding(.horizontal, 16)
                    .padding(.vertical, 40)
                    .frame(maxWidth: .infinity)
                    .id("settings-top")
                }
                .onChange(of: state.settingsTopic) { reader.scrollTo("settings-top", anchor: .top) }
            }
        }
        .task {
            defer { loading = false }
            guard !model.hasEnded, !model.isLocked, let owner = model.account else { return }
            let account = try? await model.client.accountDetails()
            guard !Task.isCancelled, owner == model.account, !model.hasEnded, !model.isLocked else { return }
            details = account
        }
        .background(Look.background)
        .foregroundStyle(Look.foreground)
    }

    private func navigation(_ wide: Bool, _ topic: SettingsTopic) -> some View {
        VStack(alignment: .leading, spacing: wide ? 16 : 24) {
            group("Account", model.isHosted ? [.account, .security, .subscription] : [.account, .security], wide, topic)
            group("Preferences", [.region, .calendar, .appearance, .extras], wide, topic)
            group("Data", [.sharing, .import, .export], wide, topic)
            group("Get the apps", [.mobile, .desktop], wide, topic)
            group("Advanced", [.experimental], wide, topic)
            group("Help", [.report], wide, topic)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    private func group(_ title: LocalizedStringResource, _ topics: [SettingsTopic], _ wide: Bool,
                       _ current: SettingsTopic) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            Text(state.language.text(title)).textCase(.uppercase).tracking(0.3)
                .line(.xs, .semibold).foregroundStyle(Look.muted)
                .padding(.horizontal, wide ? 12 : 0)
                .accessibilityAddTraits(.isHeader)
            VStack(spacing: wide ? 4 : 0) {
                ForEach(topics, id: \.self) { topic in
                    let selected = wide && current == topic
                    let over = hovered == topic
                    if !wide && topic != topics.first { Look.border.frame(height: 1) }
                    Button { state.settingsTopic = topic } label: {
                        HStack {
                            VStack(alignment: .leading, spacing: 2) {
                                HStack(spacing: 4) {
                                    Text(state.language.text(topic.title)).line(.sm, selected || !wide ? .medium : .normal)
                                        .foregroundStyle(selected || over || !wide ? Look.foreground : Look.muted)
                                    if topic == .subscription, let days = details?.trialDaysLeft {
                                        Text(days == 1 ? "· 1 day left" : "· \(days) days left")
                                            .line(.xs).foregroundStyle(Look.Shade.amber500)
                                    }
                                }
                                if !wide { Text(state.language.text(topic.hint)).paragraph(.xs).foregroundStyle(Look.muted) }
                            }
                            Spacer(minLength: 0)
                            if !wide { Icon(.chevronRight, 16).foregroundStyle(Look.muted) }
                        }
                        .padding(.horizontal, wide ? 14 : 16)
                        .padding(.vertical, wide ? 0 : 12)
                        .frame(minHeight: 44)
                        .background(selected ? Look.primary.opacity(0.1) : over ? Look.surface : .clear)
                        .overlay(alignment: .leading) { if selected { Look.primaryText.frame(width: 2) } }
                        .clipShape(.rect(cornerRadius: 6))
                        .contentShape(.rect)
                        .focusMark()
                    }
                    .buttonStyle(Bare())
                    .modifier(SettingsFocus(first: topic == .account, focused: contentFocused))
                    .accessibilityLabel(Text(state.language.text(topic.title)))
                    .accessibilityHint(Text(state.language.text(topic.hint)))
                    .accessibilityIdentifier("settings-" + topic.rawValue)
                    .accessibilityAddTraits(selected ? .isSelected : [])
                    .onHover { hovered = $0 ? topic : nil }
                }
            }
            .panel(wide ? .clear : Look.surface, line: wide ? .clear : Look.border, radius: 8)
        }
    }
}

private struct SettingsFocus: ViewModifier {
    let first: Bool
    let focused: FocusState<Bool>.Binding

    @ViewBuilder func body(content: Content) -> some View {
        if first { content.focused(focused) } else { content }
    }
}

// SPDX-License-Identifier: AGPL-3.0-only
import SwiftUI

/// Above every page: its name, what the sync does, and the menus for the theme and the account.
struct PageBar: View {
    let model: AppModel
    let state: WindowState
    @State private var width: CGFloat = 1040

    var body: some View {
        HStack(spacing: 4) {
            Text(state.language.text(state.area.title))
                .line(.sm, .semibold)
                .foregroundStyle(Look.foreground)
                .accessibilityAddTraits(.isHeader)
            Icon(.lock, 16, label: "End-to-end encrypted")
                .foregroundStyle(Look.Shade.success500)
                .padding(.leading, 4)
                .help("End-to-end encrypted")
            Spacer(minLength: 8)
            SyncState(model: model, hasWords: width >= 768)
            MenuButton(name: "Theme options", width: 144) {
                Theme.allCases.map { theme in
                    WebMenu.Item(icon: theme.icon, title: theme.title, isChecked: theme == state.theme) {
                        state.choose(theme, model.settings)
                    }
                }
            } label: { Icon(.sunMoon, 16, label: "Toggle theme").frame(width: 32, height: 32) }
                .buttonStyle(IconFace(kind: .bar))
                .accessibilityLabel("Toggle theme")
            account
        }
        .padding(.horizontal, Look.Layout.headerPaddingX)
        .frame(height: Look.Layout.headerHeight - 2)
        .padding(.vertical, 1)
        .overlay(alignment: .bottom) { Look.border.frame(height: 1) }
        .onGeometryChange(for: CGFloat.self, of: \.size.width) { width = $0 }
    }

    private var account: some View {
        MenuButton(name: "User menu", width: 192, head: model.username) {
            [
                .init(icon: .settings, title: "Account settings") {
                    state.area = .settings
                    state.settingsTopic = .account
                },
                .init(icon: .logOut, title: "Log out") { Task { await state.signOut(model) } },
            ]
        } label: {
            HStack(spacing: 4) {
                if width >= 640 {
                    Text(model.username ?? "").line(.xs).truncationMode(.tail).frame(maxWidth: 140)
                        .fixedSize(horizontal: true, vertical: false)
                }
                Icon(.menu, 16)
            }
            .foregroundStyle(Look.muted)
            .padding(.horizontal, 8)
            .padding(.vertical, 6)
        }
        .buttonStyle(IconFace(kind: .bar))
        .accessibilityLabel("User menu")
    }
}

/// The dot, the button that syncs, and words if something is wrong.
private struct SyncState: View {
    let model: AppModel
    let hasWords: Bool
    @Environment(Layers.self) private var layers
    @State private var frame = CGRect.zero

    var body: some View {
        let phase = model.sync?.phase
        HStack(spacing: 6) {
            Circle()
                .fill(color)
                .frame(width: 8, height: 8)
                .shadow(color: glow, radius: 3)
                .overlay(alignment: .topTrailing) {
                    if !model.waiting.isEmpty {
                        Text(verbatim: model.waiting.count > 9 ? "9+" : "\(model.waiting.count)")
                            .inter(.px8, .bold)
                            .foregroundStyle(.white)
                            .frame(width: 14, height: 14)
                            .background(Look.Shade.amber500, in: .circle)
                            .offset(x: 6, y: -6)
                    }
                }
                .animation(.easeInOut(duration: 0.3), value: phase)
                .accessibilityElement(children: .ignore)
                .accessibilityLabel(Text(name))
                .accessibilityAddTraits(.isStaticText)
            if hasWords, let words {
                Text(words).line(.xs).foregroundStyle(phase == .failed ? Look.Shade.rose400 : Look.Shade.amber400)
            }
            Button {
                guard phase != .syncing else { return }
                Task {
                    do {
                        try await model.client.syncNow()
                    } catch {
                        layers.say(String(localized: "Sync failed. Check your connection."))
                    }
                }
            } label: {
                TimelineView(.animation(paused: phase != .syncing)) { time in
                    let turn = time.date.timeIntervalSinceReferenceDate.truncatingRemainder(dividingBy: 1)
                    Icon(.refreshCw, 14, label: "Sync now").rotationEffect(.degrees(phase == .syncing ? turn * 360 : 0))
                }
                .frame(width: 26, height: 26)
            }
            .buttonStyle(IconFace(kind: .quiet))
            // It stays on, so that it does not lose the focus and one can always try.
            .opacity(phase == .syncing || phase == .offline ? 0.4 : 1)
            .accessibilityLabel("Sync now")
            .accessibilityValue(Self.text(model.sync))
        }
        .place($frame)
        .onHover { isOver in
            layers.hint = isOver ? Layers.Hint(side: .below, text: { Self.text(model.sync) }, frame: frame) : nil
        }
    }

    private var needsAnswer: Bool {
        model.planWaitMessage != nil || model.waiting.contains { $0.state != .waiting }
    }

    private var color: Color {
        switch model.sync?.phase {
        case .syncing: Look.Shade.amber400
        case .offline: Look.Shade.gray400
        case .failed: Look.Shade.red500
        case .idle, nil: needsAnswer ? Look.Shade.amber400 : Look.Shade.success500
        }
    }

    private var glow: Color {
        switch model.sync?.phase {
        case .syncing, .offline: .clear
        case .failed: Look.Shade.red500.opacity(0.5)
        case .idle, nil: color.opacity(needsAnswer ? 0.45 : 0.5)
        }
    }

    private var name: LocalizedStringResource {
        switch model.sync?.phase {
        case .syncing: "Sync status: syncing"
        case .offline: "Sync status: offline"
        case .failed: "Sync status: error"
        case .idle, nil: needsAnswer ? "Sync status: changes need your attention" : "Sync status: synced"
        }
    }

    private var words: LocalizedStringResource? {
        if model.sync?.phase == .failed { return "Sync error" }
        return model.waiting.isEmpty ? nil : "\(model.waiting.count) pending"
    }

    /// What the web app says about the last sync, or about the one that is running.
    private static func text(_ sync: SyncStatus?) -> String {
        let last = sync?.lastSynced.map { time in
            // The real time, also where the clock of the made-up account stands still.
            let seconds = max(0, Int(-time.timeIntervalSinceNow))
            return switch seconds {
            case 0..<5: String(localized: "Synced just now")
            case 5..<60: String(localized: "Synced \(seconds)s ago")
            case 60..<3600: String(localized: "Synced \(seconds / 60) min ago")
            case 3600..<86400: String(localized: "Synced \(seconds / 3600) hr ago")
            default: String(localized: "Synced \(seconds / 86400)d ago")
            }
        }
        let state: String? = switch sync?.phase {
        case .syncing: String(localized: "Syncing...")
        case .offline: String(localized: "Offline")
        case .failed: String(localized: "Sync failed")
        case .idle, nil: nil
        }
        let parts = [state, sync?.phase == .syncing ? nil : last].compactMap(\.self)
        return parts.isEmpty ? String(localized: "Not synced yet") : parts.joined(separator: " · ")
    }
}

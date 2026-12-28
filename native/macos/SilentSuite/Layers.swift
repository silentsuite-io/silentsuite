// SPDX-License-Identifier: AGPL-3.0-only
import SwiftUI

struct WebMenu {
    struct Item {
        enum Kind { case normal, danger, star }
        var icon: Lucide?
        let title: LocalizedStringResource
        var kind = Kind.normal
        var isOn = true
        var isChecked = false
        let action: @MainActor () -> Void
    }

    var name: LocalizedStringResource = "Menu"
    let width: CGFloat
    /// Belongs to a row of the sidebar.
    var isSmall = false
    var head: String?
    let items: [Item]
    var hint: LocalizedStringResource?

    /// How high it is with the lines around it.
    fileprivate var height: CGFloat {
        CGFloat(items.count) * (isSmall ? 28 : 36) + 10 + (head == nil ? 0 : 33) + (hint == nil ? 0 : 32)
    }
}

/// What lies over the page and the sidebar: one menu, one hint, and messages that go away.
@MainActor @Observable
final class Layers {
    nonisolated static let space = "window"

    struct Hint {
        enum Side { case trailing, below }
        let side: Side
        let text: @MainActor () -> String
        let frame: CGRect
    }

    struct Toast: Identifiable {
        let id = UUID()
        let text: String
    }

    fileprivate(set) var menu: (menu: WebMenu, frame: CGRect, owner: UUID)?
    var hint: Hint?
    private(set) var toasts: [Toast] = []

    func isOpen(_ owner: UUID) -> Bool { menu?.owner == owner }

    fileprivate func closeMenu() {
        // The opener keeps keyboard focus while the menu handles keys. Refocusing it
        // here races Tab and sends focus back after the window has advanced it.
        menu = nil
    }

    /// At most three. The same text again takes the place of the first one.
    func say(_ text: String) {
        toasts.removeAll { $0.text == text }
        let toast = Toast(text: text)
        toasts = (toasts + [toast]).suffix(3)
        Task {
            try? await Task.sleep(for: .seconds(5))
            withAnimation(.linear(duration: 0.3)) { close(toast.id) }
        }
    }

    fileprivate func close(_ toast: UUID) { toasts.removeAll { $0.id == toast } }
}

/// Opens a menu under itself, or under what is around it.
struct MenuButton<Label: View>: View {
    var name: LocalizedStringResource = "Menu"
    let width: CGFloat
    var isSmall = false
    var head: String?
    var hint: LocalizedStringResource?
    /// Where what is around it is, and its name in `Layers.isOpen`.
    var around: (frame: CGRect, owner: UUID)?
    let items: () -> [WebMenu.Item]
    @ViewBuilder let label: Label

    @Environment(Layers.self) private var layers
    @State private var frame = CGRect.zero
    @State private var owner = UUID()
    @FocusState private var isFocused: Bool

    var body: some View {
        Button(action: open) { label }
            .focused($isFocused)
            .onKeyPress(.return) {
                open()
                return .handled
            }
            .place($frame)
            .onDisappear {
                if layers.isOpen(owner) { layers.closeMenu() }
            }
    }

    private func open() {
        let menu = WebMenu(name: name, width: width, isSmall: isSmall, head: head, items: items(), hint: hint)
        isFocused = true
        layers.menu = (menu, around?.frame ?? frame, around?.owner ?? owner)
    }
}

extension View {
    /// Keeps where the view is in the window.
    func place(_ frame: Binding<CGRect>) -> some View {
        onGeometryChange(for: CGRect.self) { $0.frame(in: .named(Layers.space)) } action: { frame.wrappedValue = $0 }
    }

    /// Room for menus, hints and messages over the view.
    func layered(_ layers: Layers) -> some View {
        overlay { LayersView(layers: layers) }
            .coordinateSpace(.named(Layers.space))
            .environment(layers)
    }
}

private struct LayersView: View {
    let layers: Layers

    var body: some View {
        GeometryReader { window in
            ZStack(alignment: .topLeading) {
                Color.clear
                if let open = layers.menu {
                    Color.clear
                        .contentShape(.rect)
                        .onTapGesture { layers.closeMenu() }
                        .accessibilityHidden(true)
                    let y = min(open.frame.maxY + 4, window.size.height - open.menu.height - 8)
                    MenuView(menu: open.menu) { layers.closeMenu() }
                        .id(open.owner)
                        .offset(x: open.frame.maxX - open.menu.width, y: y)
                }
                if let hint = layers.hint, layers.menu == nil {
                    HintView(hint: hint)
                }
                VStack(alignment: .trailing, spacing: 8) {
                    ForEach(layers.toasts) { toast in ToastView(text: toast.text) { layers.close(toast.id) } }
                }
                .padding(16)
                .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .bottomTrailing)
            }
        }
    }
}

/// All keys are for the menu while it is open, as in a menu of macOS. The arrows go round.
private struct MenuView: View {
    let menu: WebMenu
    let close: () -> Void
    @State private var current: Int?
    @State private var keys: Any?
    @AccessibilityFocusState private var spoken: Int?

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            if let head = menu.head {
                Text(head)
                    .line(.xs)
                    .foregroundStyle(Look.muted)
                    .padding(.horizontal, 12)
                    .padding(.vertical, 8)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .overlay(alignment: .bottom) { Look.border.frame(height: 1) }
            }
            ForEach(menu.items.indices, id: \.self) { index in
                Button { choose(index) } label: { row(menu.items[index]) }
                    .buttonStyle(MenuFace(isSmall: menu.isSmall, isDanger: menu.items[index].kind == .danger,
                                          isCurrent: current == index))
                    .focusable(false)
                    .accessibilityFocused($spoken, equals: index)
                    .disabled(!menu.items[index].isOn)
                    .accessibilityAddTraits(menu.items[index].isChecked ? .isSelected : [])
            }
            if let hint = menu.hint {
                Text(hint).paragraph(.px10).foregroundStyle(Look.muted).padding(.horizontal, 12).padding(.top, 2)
            }
        }
        .padding(.vertical, 5)
        .padding(.horizontal, 1)
        .frame(width: menu.width)
        .panel(Look.background, radius: Look.Radius.lg, shadows: Look.Shadows.lg)
        .accessibilityElement(children: .contain)
        .accessibilityLabel(Text(menu.name))
        .onAppear {
            current = usable.first
            keys = NSEvent.addLocalMonitorForEvents(matching: .keyDown) { press($0) ? nil : $0 }
        }
        .onChange(of: current) { spoken = current }
        .onDisappear { keys.map(NSEvent.removeMonitor) }
    }

    private var usable: [Int] { menu.items.indices.filter { menu.items[$0].isOn } }

    private func choose(_ index: Int) {
        close()
        menu.items[index].action()
    }

    /// Whether the key was for the menu.
    private func press(_ event: NSEvent) -> Bool {
        // A command of the menu bar goes on to there.
        guard event.modifierFlags.isDisjoint(with: [.command, .control, .option]) else {
            close()
            return false
        }
        let now = usable.firstIndex { $0 == current }
        switch event.specialKey {
        case .downArrow: current = now.map { usable[($0 + 1) % usable.count] } ?? usable.first
        case .upArrow: current = now.map { usable[($0 + usable.count - 1) % usable.count] } ?? usable.last
        case .home where !menu.isSmall: current = usable.first
        case .end where !menu.isSmall: current = usable.last
        case .carriageReturn, .enter: if let current { choose(current) }
        case .tab, .backTab:
            // Leave Tab to the window so it moves past the opener in the same keystroke.
            close()
            return false
        default:
            switch event.characters {
            case " ": if let current { choose(current) }
            case "\u{1B}": close()
            default: break
            }
        }
        return true
    }

    private func row(_ item: WebMenu.Item) -> some View {
        HStack(spacing: 8) {
            if let icon = item.icon {
                Icon(icon, menu.isSmall ? 14 : 16, isFilled: item.kind == .star)
                    .foregroundStyle(item.kind == .star ? Look.star : item.kind == .danger ? Look.dangerText
                        : menu.isSmall ? Look.muted : Look.foreground)
            }
            Text(item.title)
                .line(menu.isSmall ? .xs : .sm)
                .foregroundStyle(!item.isOn ? Look.muted : item.kind == .danger ? Look.dangerText : Look.foreground)
            Spacer(minLength: 0)
            if item.isChecked { Icon(.check, 16).foregroundStyle(Look.primaryText) }
        }
    }
}

private struct MenuFace: ButtonStyle {
    let isSmall: Bool
    let isDanger: Bool
    let isCurrent: Bool
    @Environment(\.isEnabled) private var isEnabled
    @State private var isHovered = false

    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .padding(.horizontal, 12)
            .padding(.vertical, isSmall ? 6 : 8)
            .background(isEnabled && (isHovered || isCurrent) ? isDanger ? Look.Shade.red500.opacity(0.1) : Look.surface : .clear)
            .overlay {
                if isSmall && isCurrent && KeyUse.shared.isOn {
                    RoundedRectangle(cornerRadius: Look.Radius.base).strokeBorder(Look.focusRing, lineWidth: 2)
                }
            }
            .contentShape(.rect)
            .onHover { isHovered = $0 }
    }
}

private struct HintView: View {
    let hint: Layers.Hint

    var body: some View {
        // As large as what it is about, to stand in the middle beside it or below it.
        Color.clear
            .frame(width: hint.frame.width, height: hint.frame.height)
            .overlay(alignment: hint.side == .below ? .top : .leading) {
                TimelineView(.periodic(from: .now, by: 1)) { _ in bubble }
                    .fixedSize()
                    .offset(x: hint.side == .below ? 0 : hint.frame.width + 8,
                            y: hint.side == .below ? hint.frame.height + 8 : 0)
            }
            .offset(x: hint.frame.minX, y: hint.frame.minY)
            .allowsHitTesting(false)
            .accessibilityHidden(true)
    }

    @ViewBuilder private var bubble: some View {
        let text = Text(hint.text()).line(.xs)
        if hint.side == .below {
            text.foregroundStyle(Look.foreground)
                .padding(.horizontal, 10)
                .padding(.vertical, 7)
                .panel(Look.background, radius: Look.Radius.md, shadows: Look.Shadows.md)
                .overlay(alignment: .top) {
                    Path { path in
                        path.move(to: CGPoint(x: 0, y: 4))
                        path.addLine(to: CGPoint(x: 4, y: 0))
                        path.addLine(to: CGPoint(x: 8, y: 4))
                    }
                    .fill(Look.border)
                    .frame(width: 8, height: 4)
                    .offset(y: -4)
                }
        } else {
            text.foregroundStyle(Look.background)
                .padding(.horizontal, 8)
                .padding(.vertical, 4)
                .panel(Look.foreground, line: .clear, radius: Look.Radius.md, shadows: Look.Shadows.lg)
        }
    }
}

/// Dark in both themes.
private struct ToastView: View {
    let text: String
    let close: () -> Void

    var body: some View {
        HStack(spacing: 8) {
            Icon(.circleAlert, 16).foregroundStyle(Look.Shade.rose400)
            Text(text).line(.sm).foregroundStyle(Color(0xFECDD3))
            Button(action: close) { Icon(.x, 14).foregroundStyle(Color(0xFECDD3)) }
                .buttonStyle(Bare())
                .accessibilityLabel("Dismiss")
        }
        .padding(.horizontal, 17)
        .padding(.vertical, 11)
        .panel(Color(0x1E293B), line: Color(0xF43F5E).opacity(0.3), radius: Look.Radius.lg, shadows: Look.Shadows.lg)
        .onAppear { AccessibilityNotification.Announcement(text).post() }
    }
}

extension Look {
    /// The default list.
    static let star = Color(light: 0x92400E, dark: 0xFBBF24)
}

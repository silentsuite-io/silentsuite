// SPDX-License-Identifier: AGPL-3.0-only
import SwiftUI

extension View {
    /// The small text that says what a button with only a symbol does, as in the web app: it comes when the
    /// pointer has rested there or the keyboard has moved the focus there, and goes with the next click or key.
    /// The help text of macOS comes later, looks different and does not follow the keyboard.
    func hint(_ text: LocalizedStringResource) -> some View {
        hint { String(localized: text) }
    }

    /// For a text that changes while it shows, such as a time. Without a text there is none.
    func hint(_ side: HintWindow.Side = .below, text: @escaping @MainActor () -> String?) -> some View {
        modifier(Hinted(side: side, text: text))
    }
}

private struct Hinted: ViewModifier {
    let side: HintWindow.Side
    let text: @MainActor () -> String?
    @State private var anchor = HintAnchor()
    @FocusState private var isFocused: Bool

    func body(content: Content) -> some View {
        content
            .focused($isFocused)
            .background { AnchorView(anchor: anchor).accessibilityHidden(true) }
            .onHover { isOver in
                if isOver {
                    HintWindow.shared.wait(for: anchor, side, text)
                } else {
                    HintWindow.shared.hide(anchor)
                }
            }
            .onChange(of: isFocused) {
                if isFocused && KeyUse.shared.isOn {
                    HintWindow.shared.show(for: anchor, side, text)
                } else {
                    HintWindow.shared.hide(anchor)
                }
            }
            .onDisappear { HintWindow.shared.hide(anchor) }
    }
}

@MainActor
final class HintAnchor {
    fileprivate weak var view: NSView?
}

private struct AnchorView: NSViewRepresentable {
    let anchor: HintAnchor

    final class Place: NSView {
        override func hitTest(_ point: NSPoint) -> NSView? { nil }
    }

    func makeNSView(context: Context) -> Place { Place() }
    func updateNSView(_ view: Place, context: Context) { anchor.view = view }
}

/// The one hint there is. It has a window of its own, so that no list, sheet or edge cuts it off.
@MainActor
final class HintWindow {
    enum Side { case trailing, below }

    static let shared = HintWindow()
    /// Around the text, for its shadow.
    fileprivate static let margin: CGFloat = 16

    private var anchor: HintAnchor?
    private var waiting: Task<Void, Never>?
    private var panel: NSPanel?
    private var presses: Any?

    fileprivate func wait(for anchor: HintAnchor, _ side: Side, _ text: @escaping @MainActor () -> String?) {
        hide()
        self.anchor = anchor
        waiting = Task {
            try? await Task.sleep(for: .milliseconds(400))
            if !Task.isCancelled { show(for: anchor, side, text) }
        }
    }

    fileprivate func show(for anchor: HintAnchor, _ side: Side, _ text: @escaping @MainActor () -> String?) {
        hide()
        guard let view = anchor.view, let window = view.window, let screen = window.screen, let words = text() else { return }
        self.anchor = anchor
        var hosting = NSHostingView(rootView: HintText(text: text))
        if hosting.fittingSize.width > 288 + 2 * Self.margin {
            hosting = NSHostingView(rootView: HintText(text: text, width: 288 - 2 * 8))
        }
        let size = hosting.fittingSize
        // From here on the panel keeps its size, also when a time in the text changes.
        hosting.sizingOptions = []
        let panel = NSPanel(contentRect: .zero, styleMask: [.borderless, .nonactivatingPanel], backing: .buffered, defer: false)
        panel.contentView = hosting
        panel.isReleasedWhenClosed = false
        panel.backgroundColor = .clear
        panel.isOpaque = false
        panel.hasShadow = false
        panel.ignoresMouseEvents = true
        panel.hidesOnDeactivate = true
        panel.setAccessibilityRole(.helpTag)
        panel.setAccessibilityLabel(words)

        let button = window.convertToScreen(view.convert(view.bounds, to: nil))
        // From the button to the edge of the panel, which begins with the room for the shadow.
        let gap = 6 - Self.margin
        var origin = switch side {
        case .below: CGPoint(x: button.midX - size.width / 2, y: button.minY - gap - size.height)
        case .trailing: CGPoint(x: button.maxX + gap, y: button.midY - size.height / 2)
        }
        let room = screen.visibleFrame.insetBy(dx: 8 - Self.margin, dy: 8 - Self.margin)
        if origin.y < room.minY { origin.y = button.maxY + gap }
        origin.x = max(room.minX, min(origin.x, room.maxX - size.width))
        panel.setFrame(CGRect(origin: origin, size: size), display: true)
        window.addChildWindow(panel, ordered: .above)
        self.panel = panel
        presses = NSEvent.addLocalMonitorForEvents(
            matching: [.leftMouseDown, .rightMouseDown, .otherMouseDown, .keyDown, .scrollWheel]
        ) { event in
            Self.shared.hide()
            return event
        }
    }

    /// Only the hint of this one.
    fileprivate func hide(_ anchor: HintAnchor) {
        if self.anchor === anchor { hide() }
    }

    private func hide() {
        waiting?.cancel()
        waiting = nil
        anchor = nil
        if let presses { NSEvent.removeMonitor(presses) }
        presses = nil
        if let panel {
            panel.parent?.removeChildWindow(panel)
            panel.close()
        }
        panel = nil
    }
}

private struct HintText: View {
    let text: @MainActor () -> String?
    /// For a text that is too long for one line.
    var width: CGFloat?

    var body: some View {
        TimelineView(.periodic(from: .now, by: 1)) { _ in
            Text(text() ?? "").paragraph(.px11, .medium, height: 16)
                .frame(width: width, alignment: .leading)
                .foregroundStyle(Look.background)
                .padding(.horizontal, 8)
                .padding(.vertical, 4)
                .panel(Look.foreground, line: .clear, radius: Look.Radius.md, shadows: Look.Shadows.lg)
        }
        .fixedSize()
        .padding(HintWindow.margin)
    }
}

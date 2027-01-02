// SPDX-License-Identifier: AGPL-3.0-only
import SwiftUI

// The controls of the web app. The numbers are in native/parity/tokens.json under "components"; borders
// count inside the size.

/// The mark of the focus, for use with the keys only: a line of 2 around the control. While it is there the
/// corners are those of `Look.Radius.base`, as in the web app.
private struct FocusMark: ViewModifier {
    @Environment(\.isFocused) private var isFocused
    @Environment(\.buttonFocused) private var buttonFocused
    var focused: Bool?
    var gap: CGFloat = 0
    var color = Look.accentLine500

    func body(content: Content) -> some View {
        content.overlay {
            if (focused ?? (isFocused || buttonFocused)) && KeyUse.shared.isOn {
                RoundedRectangle(cornerRadius: Look.Radius.base + gap + 2, style: .circular)
                    .strokeBorder(color, lineWidth: 2)
                    .padding(-gap - 2)
                    .allowsHitTesting(false)
            }
        }
    }
}

extension View {
    func focusMark(focused: Bool? = nil, gap: CGFloat = 0, color: Color = Look.accentLine500) -> some View {
        modifier(FocusMark(focused: focused, gap: gap, color: color))
    }

    /// For a button that the keyboard does not need. `focusable(true)` would put an empty stop beside it.
    @ViewBuilder func skippedByTab(_ isSkipped: Bool) -> some View {
        if isSkipped { focusable(false) } else { self }
    }

    /// Gives a control of a sheet or popover the focus once it is there. macOS 27 ignores a request made while
    /// the view still appears, and `defaultFocus`, and then the first button of the sheet has the focus.
    func focusWhenShown(_ isFocused: FocusState<Bool>.Binding) -> some View {
        task {
            await KeyUse.afterViewUpdate()
            if !Task.isCancelled { isFocused.wrappedValue = true }
        }
    }
}

extension EnvironmentValues {
    @Entry var buttonFocused = false
}

/// On the Mac a button does not tell its style or its label that it has the focus: `isFocused` stays false in
/// both. These styles ask the button itself and pass it on, for `focusMark`.
protocol FocusButtonStyle: PrimitiveButtonStyle {
    associatedtype Drawn: View
    /// A style that reads the environment or has a state itself would not follow them here.
    @ViewBuilder func face(_ configuration: ButtonStyleConfiguration, isEnabled: Bool) -> Drawn
}

extension FocusButtonStyle {
    func makeBody(configuration: Configuration) -> some View {
        FocusButton(configuration: configuration, style: self)
    }
}

private struct FocusButton<Style: FocusButtonStyle>: View {
    let configuration: PrimitiveButtonStyleConfiguration
    let style: Style
    @FocusState private var isFocused: Bool

    var body: some View {
        Button(configuration)
            .buttonStyle(FaceStyle(style: style))
            .focused($isFocused)
            .environment(\.buttonFocused, isFocused)
    }
}

private struct FaceStyle<Style: FocusButtonStyle>: ButtonStyle {
    let style: Style
    @Environment(\.isEnabled) private var isEnabled

    func makeBody(configuration: Configuration) -> some View { style.face(configuration, isEnabled: isEnabled) }
}

/// What a button looks like while the pointer is on it, or it has the focus.
private struct Face<Content: View>: View {
    @Environment(\.buttonFocused) private var isFocused
    @State private var isHovered = false
    @ViewBuilder let content: (_ isHovered: Bool, _ isMarked: Bool) -> Content

    var body: some View {
        content(isHovered, isFocused && KeyUse.shared.isOn)
            .contentShape(.rect)
            .onHover { isHovered = $0 }
            .animation(.timingCurve(0.4, 0, 0.2, 1, duration: 0.15), value: isHovered)
    }
}

struct WebButton: FocusButtonStyle {
    enum Kind { case main, outline, quiet, danger }
    var kind = Kind.outline
    /// As at the head of a page.
    var isSmall = false
    var radius = Look.Radius.lg
    var calendar = false
    var large = false

    func face(_ configuration: ButtonStyleConfiguration, isEnabled: Bool) -> some View {
        Face { isHovered, isMarked in
            configuration.label
                .line(large ? .base : .sm, .medium)
                .foregroundStyle(isFilled ? .white : Look.foreground)
                .padding(.horizontal, calendar ? (kind == .outline ? 15 : 14) : isSmall ? 12 : 16)
                .padding(.vertical, padding)
                .panel(fill(isHovered && isEnabled), line: kind == .outline ? Look.border : .clear,
                       radius: calendar ? Look.Radius.xl : isMarked ? Look.Radius.base : radius)
        }
        .focusMark(gap: 2, color: Look.focusRing)
        .opacity(isEnabled ? 1 : 0.5)
    }

    private var isFilled: Bool { kind == .main || kind == .danger }

    /// The line around it is one more on each side.
    private var padding: CGFloat { (calendar || large) ? 10 : (isSmall ? 6 : 8) + (kind == .outline ? 1 : 0) }

    private func fill(_ isHovered: Bool) -> Color {
        switch kind {
        case .main: isHovered ? Look.primaryStrongHover : Look.primaryStrong
        case .danger: isHovered ? Look.Shade.red500 : Look.Shade.red600
        case .outline, .quiet: isHovered ? Look.surface : .clear
        }
    }
}

/// Only an icon. In the bar the pointer fills its square, on the sidebar it makes the icon darker.
struct IconButton: View {
    enum Kind { case bar, quiet, tiny, calendar }
    let icon: Lucide
    let name: LocalizedStringResource
    var kind = Kind.bar
    var size: CGFloat = 16
    var box: CGFloat = 32
    /// What the eye reads, if that is less than the name.
    var hint: LocalizedStringResource?
    let action: () -> Void

    var body: some View {
        Button(action: action) {
            Icon(icon, size, label: name).frame(width: box, height: box)
        }
        .buttonStyle(IconFace(kind: kind))
        .accessibilityLabel(Text(name))
        .hint(hint ?? name)
    }
}

/// `quiet` and `tiny` are paler until the pointer is on them.
struct IconFace: FocusButtonStyle {
    let kind: IconButton.Kind

    func face(_ configuration: ButtonStyleConfiguration, isEnabled: Bool) -> some View {
        Face { isHovered, isMarked in
            configuration.label
                .foregroundStyle(kind == .bar || isHovered ? Look.foreground : Look.muted)
                .background(kind != .tiny && isHovered ? Look.surface : .clear,
                            in: .rect(cornerRadius: kind == .calendar ? Look.Radius.xl :
                                isMarked || kind == .tiny ? Look.Radius.base : Look.Radius.md))
        }
        .focusMark(gap: kind == .calendar ? 2 : 0, color: kind == .calendar ? Look.focusRing : Look.accentLine500)
    }
}

/// What `Segments` and `Select` offer.
struct Choice<Value: Hashable>: Identifiable {
    let value: Value
    let title: LocalizedStringResource
    var id: Value { value }
}

/// Week, Month and so on.
struct Segments<Value: Hashable>: View {
    let choices: [Choice<Value>]
    @Binding var selection: Value
    var calendar = false
    private var radius: CGFloat { calendar ? Look.Radius.xl : Look.Radius.lg }

    var body: some View {
        HStack(spacing: 0) {
            ForEach(choices) { choice in
                let isActive = choice.value == selection
                Button { selection = choice.value } label: { Text(choice.title) }
                    .buttonStyle(SegmentFace(isActive: isActive, calendar: calendar))
                    .accessibilityAddTraits(isActive ? .isSelected : [])
            }
        }
        .padding(1)
        .clipShape(.rect(cornerRadius: radius, style: .circular))
        .overlay {
            RoundedRectangle(cornerRadius: radius, style: .circular).strokeBorder(Look.border, lineWidth: 1)
        }
    }
}

private struct SegmentFace: FocusButtonStyle {
    let isActive: Bool
    let calendar: Bool

    func face(_ configuration: ButtonStyleConfiguration, isEnabled: Bool) -> some View {
        Face { isHovered, _ in
            configuration.label
                .line(.sm, .medium)
                .foregroundStyle(isActive ? .white : isHovered ? Look.foreground : Look.muted)
                .padding(.horizontal, calendar ? 14 : 12)
                .padding(.vertical, calendar ? 10 : 6)
                .background(isActive ? Look.primaryStrong : configuration.isPressed ? Look.border : Look.surface)
        }
        .focusMark(gap: -4, color: isActive ? .white : calendar ? Look.focusRing : Look.accentLine500)
    }
}

/// A field for text around SwiftUI's own, which must have the plain style. It shows the focus always.
private struct FieldFace: ViewModifier {
    let isFocused: Bool
    @Environment(\.isEnabled) private var isEnabled

    func body(content: Content) -> some View {
        content
            .textFieldStyle(.plain)
            .inter(.sm)
            .foregroundStyle(Look.foreground)
            .frame(height: 20)
            .padding(.horizontal, 12)
            .padding(.vertical, 9)
            .panel(Look.surface, line: isFocused ? .clear : Look.border,
                   radius: isFocused ? Look.Radius.base : Look.Radius.lg)
            .overlay {
                if isFocused {
                    RoundedRectangle(cornerRadius: Look.Radius.base, style: .circular)
                        .stroke(Look.accentLine500, lineWidth: 2)
                }
            }
            .opacity(isEnabled ? 1 : 0.5)
    }
}

extension View {
    // AppKit dims a native placeholder even when given a foreground color.
    // Keep its own placeholder while editing, including during input composition.
    func idlePrompt(_ prompt: LocalizedStringResource, show: Bool) -> some View {
        overlay(alignment: .leading) {
            if show {
                Text(prompt).line(.sm).foregroundStyle(Look.muted)
                    .allowsHitTesting(false).accessibilityHidden(true)
            }
        }
    }

    func field(isFocused: Bool) -> some View { modifier(FieldFace(isFocused: isFocused)) }
}

struct SearchField: View {
    @Binding var text: String
    /// Goes up when the user asks for the field.
    let requests: Int
    var prompt: LocalizedStringResource = "Search"
    var close: (() -> Void)? = nil
    @FocusState private var isFocused: Bool

    var body: some View {
        HStack(spacing: 8) {
            Icon(.search, 16).foregroundStyle(Look.muted)
            TextField("Search", text: $text, prompt: isFocused ? Text(prompt) : Text(""))
                .idlePrompt(prompt, show: text.isEmpty && !isFocused)
                .focused($isFocused)
                .accessibilityLabel(Text(prompt))
                .accessibilityIdentifier("search")
        }
        .field(isFocused: isFocused)
        .onChange(of: requests) { isFocused = true }
        .task {
            guard close != nil else { return }
            await KeyUse.afterViewUpdate()
            if !Task.isCancelled { isFocused = true }
        }
        .onExitCommand {
            text = ""
            close?()
        }
    }
}

/// The box that the web app's browser draws, with the accent as the fill. A switch is only larger.
struct WebCheckbox: ToggleStyle {
    var box: CGFloat = 16
    var trailing = false

    func makeBody(configuration: Configuration) -> some View {
        Button { configuration.isOn.toggle() } label: {
            HStack(spacing: 8) {
                if trailing {
                    configuration.label.inter(.sm)
                    Spacer()
                }
                RoundedRectangle(cornerRadius: 3, style: .circular)
                    .fill(configuration.isOn ? Look.Shade.accent600 : Look.background)
                    .overlay {
                        if configuration.isOn {
                            Icon(.check, box - 4).foregroundStyle(.white)
                        } else {
                            RoundedRectangle(cornerRadius: 3, style: .circular).strokeBorder(Look.muted, lineWidth: 1)
                        }
                    }
                    .frame(width: box, height: box)
                if !trailing { configuration.label.inter(.sm) }
            }
            .contentShape(.rect)
            .focusMark(gap: 2, color: Look.focusRing)
        }
        .buttonStyle(Bare())
        // For screen readers it is what it is on every Mac.
        .accessibilityRepresentation {
            Toggle(isOn: configuration.$isOn) { configuration.label }.toggleStyle(.checkbox)
        }
    }
}

/// Nothing of its own, also not while it is pressed or off.
struct Bare: FocusButtonStyle {
    func face(_ configuration: ButtonStyleConfiguration, isEnabled: Bool) -> some View {
        configuration.label.opacity(isEnabled ? 1 : 0.5)
    }
}

/// `Bare` for a `Menu` of macOS, which draws its own button when it gets a `FocusButtonStyle`.
struct BareMenu: ButtonStyle {
    func makeBody(configuration: Configuration) -> some View { configuration.label }
}

/// One of a few. It opens a menu of the window, not one of macOS.
struct Select<Value: Hashable>: View {
    let name: LocalizedStringResource
    let choices: [Choice<Value>]
    @Binding var selection: Value

    var body: some View {
        MenuButton(width: 200) {
            choices.map { choice in
                WebMenu.Item(title: choice.title, isChecked: choice.value == selection) { selection = choice.value }
            }
        } label: {
            HStack(spacing: 8) {
                if let chosen = choices.first(where: { $0.value == selection }) { Text(chosen.title).line(.sm) }
                Spacer()
                Icon(.chevronDown, 16).foregroundStyle(Look.muted)
            }
            .foregroundStyle(Look.foreground)
            .padding(.horizontal, 12)
            .padding(.vertical, 9)
            .panel(Look.surface, radius: Look.Radius.md)
            .focusMark()
        }
        .buttonStyle(Bare())
        .accessibilityLabel(Text(name))
        .accessibilityValue(Text(choices.first { $0.value == selection }?.title ?? ""))
    }
}

/// Under the bar, in amber. It pushes the page down.
struct Banner<Content: View>: View {
    let icon: Lucide
    var multiline = false
    @ViewBuilder let content: Content

    private var row: some View {
        HStack(spacing: 8) {
            Icon(icon, 16).foregroundStyle(Color(light: 0xD97706, dark: 0xFBBF24))
            content
        }
    }

    var body: some View {
        Group {
            if multiline { row.paragraph(.sm) } else { row.line(.sm) }
        }
        .foregroundStyle(Color(light: 0x92400E, dark: 0xFDE68A))
        .buttonStyle(BannerButton())
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(.horizontal, 12)
        .padding(.vertical, 8)
        .panel(Look.Shade.amber500.opacity(0.1), line: Look.Shade.amber500.opacity(0.3), radius: Look.Radius.lg)
        .padding(.top, Look.Layout.bannerMarginTop)
        .padding(.horizontal, Look.Layout.bannerMarginX)
    }
}

private struct BannerButton: FocusButtonStyle {
    func face(_ configuration: ButtonStyleConfiguration, isEnabled: Bool) -> some View {
        Face { isHovered, isMarked in
            configuration.label
                .line(.xs, .medium)
                .padding(.horizontal, 10)
                .padding(.vertical, 2)
                .panel(isHovered ? Look.Shade.amber500.opacity(0.2) : .clear, line: Look.Shade.amber600.opacity(0.4),
                       radius: isMarked ? Look.Radius.base : Look.Radius.md)
        }
        .focusMark(gap: 2, color: Look.focusRing)
        .opacity(isEnabled ? 1 : 0.5)
    }
}

/// A page, or a part of one, that has nothing to show.
struct EmptyPage<Actions: View>: View {
    let icon: Lucide
    let title: LocalizedStringResource
    let text: LocalizedStringResource?
    @ViewBuilder let actions: Actions

    init(_ icon: Lucide, _ title: LocalizedStringResource, _ text: LocalizedStringResource? = nil,
         @ViewBuilder actions: () -> Actions) {
        self.icon = icon
        self.title = title
        self.text = text
        self.actions = actions()
    }

    var body: some View {
        VStack(spacing: 0) {
            Icon(icon, 32)
                .foregroundStyle(Look.primaryText.opacity(0.6))
                .frame(width: 64, height: 64)
                .background(Look.primary.opacity(0.1), in: .rect(cornerRadius: Look.Radius.xxl, style: .circular))
                .padding(.bottom, 16)
            Text(title).line(.base, .medium).foregroundStyle(Look.foreground)
            if let text {
                Text(text)
                    .paragraph(.sm, height: 22.75)
                    .foregroundStyle(Look.muted)
                    .multilineTextAlignment(.center)
                    .frame(maxWidth: 280)
                    .padding(.top, 6)
            }
            actions.padding(.top, 20)
        }
        .padding(.vertical, 64)
        .padding(.horizontal, 24)
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background(Look.background)
    }
}

extension EmptyPage where Actions == EmptyView {
    init(_ icon: Lucide, _ title: LocalizedStringResource, _ text: LocalizedStringResource? = nil) {
        self.init(icon, title, text) { EmptyView() }
    }
}

/// Gives every scroll bar in the window the thin one of the web app. SwiftUI has no way to draw them.
struct ScrollBars: NSViewRepresentable {
    /// Another page has others.
    let page: WindowArea

    func makeNSView(context: Context) -> NSView { NSView() }

    func updateNSView(_ view: NSView, context: Context) {
        DispatchQueue.main.async { if let content = view.window?.contentView { Self.replace(in: content) } }
    }

    private static func replace(in view: NSView) {
        if let scroll = view as? NSScrollView, scroll.hasVerticalScroller, !(scroll.verticalScroller is WebScroller) {
            scroll.verticalScroller = WebScroller()
        }
        view.subviews.forEach(replace)
    }
}

private final class WebScroller: NSScroller {
    override class var isCompatibleWithOverlayScrollers: Bool { true }

    override func drawKnobSlot(in slotRect: NSRect, highlight flag: Bool) {}

    override func drawKnob() {
        let knob = rect(for: .knob)
        let shown = NSRect(x: bounds.maxX - 8, y: knob.minY, width: 6, height: knob.height)
        NSColor(Look.muted).withAlphaComponent(0.2).setFill()
        NSBezierPath(roundedRect: shown, xRadius: 3, yRadius: 3).fill()
    }
}

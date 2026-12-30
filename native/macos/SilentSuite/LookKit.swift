// SPDX-License-Identifier: AGPL-3.0-only
import SwiftUI

// What Look.swift and Lucide.swift, which are made from the web app's values, need to be drawn.

extension Color {
    init(_ rgb: UInt32) {
        self.init(.sRGB, red: Double(rgb >> 16 & 0xFF) / 255, green: Double(rgb >> 8 & 0xFF) / 255,
                  blue: Double(rgb & 0xFF) / 255)
    }

    init(light: UInt32, dark: UInt32) {
        self.init(nsColor: NSColor(name: nil) { appearance in
            NSColor(Color(appearance.bestMatch(from: [.aqua, .darkAqua]) == .darkAqua ? dark : light))
        })
    }

    /// `hex` is `#RRGGBB`, as the core writes every colour.
    init(hex: String) { self.init(UInt32(hex.dropFirst(), radix: 16) ?? 0x808080) }
}

/// As in CSS, where the blur is twice what SwiftUI calls its radius.
struct Shadow {
    let y: CGFloat
    let blur: CGFloat
    let spread: CGFloat
    let opacity: Double
}

enum Theme: String, CaseIterable {
    case light, dark, system

    var title: LocalizedStringResource {
        switch self {
        case .light: "Light"
        case .dark: "Dark"
        case .system: "System"
        }
    }

    var icon: Lucide {
        switch self {
        case .light: .sun
        case .dark: .moon
        case .system: .monitor
        }
    }

    /// For every window of the app at once.
    @MainActor func apply() {
        NSApp.appearance = switch self {
        case .light: NSAppearance(named: .aqua)
        case .dark: NSAppearance(named: .darkAqua)
        case .system: nil
        }
    }
}

/// The web app's own font, from the file in the app. No other app sees it.
@MainActor
enum Inter {
    enum Weight: Int { case normal = 400, medium = 500, semibold = 600, bold = 700 }

    private struct Key: Hashable {
        let points: CGFloat
        let weight: Weight
    }

    private static var fonts: [Key: Font] = [:]

    private static let descriptor: CTFontDescriptor? = {
        guard let file = Bundle.main.url(forResource: "InterVariable", withExtension: "ttf") else { return nil }
        CTFontManagerRegisterFontsForURL(file as CFURL, .process, nil)
        return (CTFontManagerCreateFontDescriptorsFromURL(file as CFURL) as? [CTFontDescriptor])?.first
    }()

    static func font(_ points: CGFloat, _ weight: Weight) -> Font {
        let key = Key(points: points, weight: weight)
        if let font = fonts[key] { return font }
        guard let descriptor else { return .system(size: points) }
        // The axes "wght" and "opsz". The file of the web app has no second one: it is always the one for text.
        let axes = [0x7767_6874: weight.rawValue, 0x6F70_737A: 14]
        let varied = CTFontDescriptorCreateCopyWithAttributes(
            descriptor, [kCTFontVariationAttribute: axes] as CFDictionary)
        let font = Font(CTFontCreateWithFontDescriptor(varied, points, nil))
        fonts[key] = font
        return font
    }
}

extension View {
    func inter(_ size: TextSize, _ weight: Inter.Weight = .normal) -> some View {
        font(Inter.font(size.points, weight))
    }

    /// One line, which is as high as in the web app.
    func line(_ size: TextSize, _ weight: Inter.Weight = .normal) -> some View {
        // The odd pixel is under the text there, and not over it.
        inter(size, weight).lineLimit(1)
            .padding(.top, ((size.height - (size.points * 1.21).rounded(.up)) / 2).rounded(.down))
            .frame(height: size.height, alignment: .top)
    }

    /// Text over several lines.
    func paragraph(_ size: TextSize, _ weight: Inter.Weight = .normal, height: CGFloat? = nil) -> some View {
        // Inter's own lines are 1.21 times its size.
        let space = (height ?? size.height) - (size.points * 1.21).rounded(.up)
        return inter(size, weight).lineSpacing(space).padding(.vertical, space / 2)
            .fixedSize(horizontal: false, vertical: true)
    }

    /// A filled shape with a line inside its edge, and shadows under it.
    func panel(_ fill: Color, line: Color = Look.border, radius: CGFloat, shadows: [Shadow] = []) -> some View {
        background {
            let shape = RoundedRectangle(cornerRadius: radius, style: .circular)
            ZStack {
                ForEach(shadows.indices, id: \.self) { index in
                    let shadow = shadows[index]
                    shape.inset(by: -shadow.spread)
                        .fill(.black.opacity(shadow.opacity))
                        .blur(radius: shadow.blur / 2)
                        .offset(y: shadow.y)
                }
                shape.fill(fill)
                shape.strokeBorder(line, lineWidth: 1)
            }
        }
    }
}

struct Icon: View {
    let shape: Lucide
    let size: CGFloat
    var isFilled = false
    let label: LocalizedStringResource?

    init(_ shape: Lucide, _ size: CGFloat, isFilled: Bool = false, label: LocalizedStringResource? = nil) {
        self.shape = shape
        self.size = size
        self.isFilled = isFilled
        self.label = label
    }

    var body: some View {
        let image = Image(nsImage: Self.image(shape, size, isFilled))
            .renderingMode(.template)
            .frame(width: size, height: size)
        // Hiding the only label of a button also hides its keyboard focus from VoiceOver.
        if let label {
            image.accessibilityLabel(Text(label))
        } else {
            image.accessibilityHidden(true)
        }
    }

    private struct Key: Hashable {
        let shape: Lucide
        let size: CGFloat
        let isFilled: Bool
    }

    private static var images: [Key: NSImage] = [:]

    /// One for each size: SwiftUI would draw a larger one smaller, which is not as sharp.
    private static func image(_ shape: Lucide, _ size: CGFloat, _ isFilled: Bool) -> NSImage {
        let key = Key(shape: shape, size: size, isFilled: isFilled)
        if let image = images[key] { return image }
        let text = """
            <svg xmlns='http://www.w3.org/2000/svg' width='\(size)' height='\(size)' viewBox='0 0 24 24' \
            fill='\(isFilled ? "#000" : "none")' stroke='#000' stroke-width='2' stroke-linecap='round' \
            stroke-linejoin='round'>\(shape.rawValue)</svg>
            """
        let image = NSImage(data: Data(text.replacing("currentColor", with: "#000").utf8)) ?? NSImage()
        image.size = NSSize(width: size, height: size)
        image.isTemplate = true
        images[key] = image
        return image
    }
}

/// The arrows on their dark tile, the same in both themes.
struct Logo: View {
    let size: CGFloat

    private static let file = Bundle.main.url(forResource: "logo-shield", withExtension: "svg")

    var body: some View {
        Image(nsImage: image).accessibilityHidden(true)
    }

    private var image: NSImage {
        let image = Self.file.flatMap(NSImage.init(contentsOf:)) ?? NSImage()
        image.size = NSSize(width: size, height: size)
        return image
    }
}

/// Whether the user goes through the window with the keys. Only then the focus is shown.
@MainActor @Observable
final class KeyUse {
    static let shared = KeyUse()
    private(set) var isOn = false

    // A task yield can resume inside the update that removes the old responder.
    // Queue the focus request behind that update so AppKit sees the new controls.
    static func afterViewUpdate() async {
        await withCheckedContinuation { continuation in
            DispatchQueue.main.async { continuation.resume() }
        }
    }

    private init() {
        NSEvent.addLocalMonitorForEvents(matching: [.keyDown, .leftMouseDown, .rightMouseDown]) { event in
            let isKey = event.type == .keyDown
            // Navigation and keyboard activation should both reveal focus.
            if !isKey || [36, 48, 49, 53, 76, 115, 119, 123, 124, 125, 126].contains(event.keyCode), Self.shared.isOn != isKey {
                Self.shared.isOn = isKey
            }
            return event
        }
    }
}

/// Shared by the main window, editors and reminder settings. Never changes collection colours.
@MainActor @Observable
final class LocalPalette {
    static let shared = LocalPalette()
    @ObservationIgnored private var settings: UserDefaults?
    private(set) var accent = 0
    var contrast = false {
        didSet { settings?.set(contrast, forKey: "moreContrast") }
    }

    // The generator emits the normal and higher contrast pair for each accent.
    var index: Int { accent * 2 + (contrast ? 1 : 0) }

    func load(_ defaults: UserDefaults) {
        settings = defaults
        accent = Look.accents.firstIndex(of: defaults.string(forKey: "accent") ?? "") ?? 0
        contrast = defaults.bool(forKey: "moreContrast")
    }

    func choose(_ next: Int) {
        accent = next
        settings?.set(Look.accents[next], forKey: "accent")
    }
}

struct LocalColours: View {
    @Bindable private var palette = LocalPalette.shared

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            VStack(alignment: .leading, spacing: 4) {
                Toggle("Increase contrast", isOn: $palette.contrast)
                    .toggleStyle(WebCheckbox(box: 20, trailing: true))
                    .accessibilityIdentifier("moreContrast")
                    .accessibilityHint("Stronger text, borders and focus outlines.")
                Text("Stronger text, borders and focus outlines.").paragraph(.sm).foregroundStyle(Look.muted)
            }
            Look.border.frame(height: 1)
            Text("Accent colour").paragraph(.sm, .medium)
            LazyVGrid(columns: [GridItem(.flexible(), alignment: .leading), GridItem(.flexible(), alignment: .leading)], spacing: 4) {
                ForEach(Look.accents.indices, id: \.self) { i in
                    let name = i == 0 ? "Emerald (original)" : Look.accents[i].capitalized
                    Button { palette.choose(i) } label: {
                        HStack(spacing: 12) {
                            Circle().strokeBorder(palette.accent == i ? Look.focusRing : Look.muted)
                                .overlay { if palette.accent == i { Circle().fill(Look.focusRing).padding(3) } }
                                .frame(width: 16, height: 16)
                            Circle().fill(Look.swatches[i]).frame(width: 20, height: 20)
                            Text(name).line(.sm)
                        }
                        .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
                        .contentShape(.rect).focusMark()
                    }
                    .buttonStyle(Bare())
                    .accessibilityLabel(Text(name))
                    .accessibilityIdentifier("accent-" + Look.accents[i])
                    .accessibilityAddTraits(palette.accent == i ? .isSelected : [])
                }
            }
        }
    }
}

@MainActor
extension Binding where Value == String {
    // The system picker sends intermediate colours while dragging. Commit only on Apply.
    func rgb(fallback: String) -> Binding<Color> {
        Binding<Color>(get: { Color(hex: ListChoices.validColor(wrappedValue) ? wrappedValue : fallback) }, set: { color in
            guard let rgb = NSColor(color).usingColorSpace(.sRGB) else { return }
            wrappedValue = String(format: "#%02x%02x%02x", Int((rgb.redComponent * 255).rounded()),
                                 Int((rgb.greenComponent * 255).rounded()), Int((rgb.blueComponent * 255).rounded()))
        })
    }
}

// SPDX-License-Identifier: AGPL-3.0-only
import SwiftUI

/// A bounded text preview. Never create an attachment, HTML view or remote image.
@MainActor
enum NotePreviewText {
    nonisolated static func allowed(_ url: URL) -> Bool {
        switch url.scheme?.lowercased() {
        case "http", "https": url.host?.isEmpty == false
        case "mailto": !url.path.isEmpty
        default: false
        }
    }

    static func format(_ source: String) -> AttributedString? {
        guard source.utf8.count <= 65_536 else { return nil }
        let lines = source.components(separatedBy: "\n")
        guard lines.count <= 500, lines.allSatisfy({ $0.utf8.count <= 4096 }) else { return nil }
        var result = AttributedString()
        var code = false
        for (index, line) in lines.enumerated() {
            if line.hasPrefix("```") {
                code.toggle()
                continue
            }
            if code {
                var literal = AttributedString(line)
                literal.font = Font.system(size: 13, design: .monospaced)
                result.append(literal)
            } else if line.hasPrefix("|"), line.hasSuffix("|"), !line.contains("["), !line.contains("<") {
                // Keep pre-aligned pipe tables readable while leaving links to the inline parser.
                let cells = line.dropFirst().dropLast().split(separator: "|", omittingEmptySubsequences: false)
                let separator = cells.allSatisfy {
                    $0.contains("-") && $0.allSatisfy { " :-".contains($0) }
                }
                var row = AttributedString(line)
                row.font = Font.system(size: 14, design: .monospaced)
                if separator { row.foregroundColor = Look.muted }
                result.append(row)
            } else if line.isEmpty && index > 0 {
                // A short blank line separates blocks without doubling the body line height.
                var gap = AttributedString("\n")
                gap.font = Font.system(size: 6)
                result.append(gap)
                continue
            } else {
                result.append(paragraph(line))
            }
            result.append(AttributedString("\n"))
        }
        return result
    }

    private static func paragraph(_ line: String) -> AttributedString {
        // Keep HTML literal. Handle images before the inline parser, including
        // reference-style images whose destination is on another line.
        if line.contains("<") { return AttributedString(line) }
        if line.contains("![") {
            var rest = line[...]
            var result = AttributedString()
            while let start = rest.range(of: "!["), let close = rest[start.upperBound...].firstIndex(of: "]") {
                result.append(AttributedString(String(rest[..<start.lowerBound])))
                let alt = String(rest[start.upperBound..<close])
                let label = alt.isEmpty ? String(localized: "Image not shown") : String(localized: "Image not shown: \(alt)")
                var blocked = AttributedString(label)
                blocked.font = Inter.font(15, .normal).italic()
                blocked.foregroundColor = Look.muted
                result.append(blocked)
                rest = rest[rest.index(after: close)...]
                if let delimiter = rest.first, delimiter == "(" || delimiter == "[",
                   let end = rest.firstIndex(of: delimiter == "(" ? ")" : "]") {
                    rest = rest[rest.index(after: end)...]
                }
            }
            result.append(AttributedString(String(rest)))
            return result
        }
        var text = line
        let hashes = line.prefix { $0 == "#" }.count
        let heading = (1...6).contains(hashes) && line.dropFirst(hashes).first == " "
        let quote = line.hasPrefix("> ")
        if heading { text.removeFirst(hashes + 1) }
        if quote { text = "│  " + text.dropFirst(2) }
        for (marker, bullet) in [("- [x] ", "    ☑ "), ("- [X] ", "    ☑ "), ("- [ ] ", "    ☐  "),
                                 ("  - ", "    •  "), ("- ", "    •  "), ("* ", "    •  ")] {
            if text.hasPrefix(marker) {
                text = bullet + text.dropFirst(marker.count)
                break
            }
        }
        guard var value = try? AttributedString(markdown: text, options: .init(
            interpretedSyntax: .inlineOnlyPreservingWhitespace
        )) else { return AttributedString(line) }
        for run in value.runs {
            guard let url = run.link else { continue }
            if !allowed(url) {
                value[run.range].link = nil
            } else {
                value[run.range].underlineStyle = .single
            }
        }
        if heading { value.font = Inter.font([20, 18, 16, 15, 13, 13][hashes - 1], .semibold) }
        if quote || (heading && hashes == 6) { value.foregroundColor = Look.muted }
        return value
    }
}

/// Both the reader and the editor use the same bounded, text-only rendering.
struct NoteReading: View {
    let text: String
    let source: Bool
    @State private var formatted: AttributedString?
    @State private var ready = false

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            if ready && !source && formatted == nil && !text.isEmpty {
                Text("Shown as plain text: this note is too complex to format.")
                    .paragraph(.xs).foregroundStyle(Look.muted)
            }
            ScrollView {
                if ready || source {
                    let literal = AttributedString(text.isEmpty ? String(localized: "Empty note") : text)
                    Text(source ? literal : (formatted ?? literal))
                        .font(Inter.font(15, .normal))
                        .lineSpacing(5)
                        .foregroundStyle(Look.foreground)
                        .tint(Look.primaryText)
                        .environment(\.openURL, OpenURLAction { url in
                            NotePreviewText.allowed(url) ? .systemAction : .discarded
                        })
                        .textSelection(.enabled)
                        .accessibilityIdentifier("note-text")
                        .frame(maxWidth: 540, alignment: .leading)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .padding(13)
                }
            }
            .panel(Look.surface, radius: 6)
        }
        .task(id: text) {
            formatted = text.isEmpty ? nil : NotePreviewText.format(text)
            ready = true
        }
    }
}

struct NoteBookLabel: View {
    let book: ItemList

    var body: some View {
        HStack(spacing: 6) {
            Circle().fill(Color(hex: book.color)).frame(width: 10, height: 10)
            Text(verbatim: book.name).line(.xs)
                .padding(.horizontal, 12)
                .frame(maxWidth: 141, minHeight: 40, alignment: .leading)
                .panel(Look.surface, radius: 6)
                .help(book.name)
        }
    }
}

struct NotePreviewButton: View {
    let active: Bool
    let action: () -> Void

    var body: some View {
        Button(action: action) {
            HStack(spacing: 6) {
                Icon(.eye, 16)
                Text("Preview").line(.sm)
            }
            .padding(.horizontal, 12).frame(height: 40)
            .panel(active ? Look.accentLine500.opacity(0.1) : .clear,
                   line: active ? Look.accentLine500.opacity(0.4) : Look.border, radius: 8)
            .contentShape(.rect).focusMark()
        }
        .buttonStyle(Bare())
        .accessibilityLabel(active ? "Show source" : "Preview")
        .accessibilityAddTraits(active ? .isSelected : [])
        .help(active ? "Show source" : "Preview")
    }
}

struct ExpandNoteButton: View {
    @Binding var expanded: Bool

    var body: some View {
        IconButton(icon: expanded ? .panelRightClose : .panelRightOpen,
                   name: expanded ? "Show note list" : "Expand note", kind: .quiet, box: 40) {
            expanded.toggle()
        }
        .accessibilityIdentifier("expand-note")
        .help(expanded ? "Show note list" : "Expand note")
    }
}

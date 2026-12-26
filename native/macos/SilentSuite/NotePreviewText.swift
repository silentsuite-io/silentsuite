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
        for line in lines {
            if line.hasPrefix("```") {
                code.toggle()
                continue
            }
            if code {
                var literal = AttributedString(line)
                literal.font = Font.system(size: 13, design: .monospaced)
                result.append(literal)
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
        for (marker, bullet) in [("- [x] ", "☑ "), ("- [X] ", "☑ "), ("- [ ] ", "☐ "), ("- ", "• "), ("* ", "• ")] {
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

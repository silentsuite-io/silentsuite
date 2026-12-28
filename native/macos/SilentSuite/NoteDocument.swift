// SPDX-License-Identifier: AGPL-3.0-only
import Foundation

/// Plain values only. Fonts, colors and the visible cells are resolved by the view.
struct NoteDocument: Sendable {
    struct Style: Sendable, Equatable {
        var bold = false
        var italic = false
        var struck = false
        var code = false
        var placeholder = false
        var link: URL?
    }

    struct Span: Sendable {
        var text: String
        var style = Style()
    }

    enum Marker: Sendable {
        case bullet, number(UInt64), task(Bool)
    }

    struct Table: Sendable {
        enum Side: Sendable { case left, center, right }
        let sides: [Side]
        let widths: [Int]
        let cells: [[Span]]
    }

    struct Block: Sendable {
        enum Content: Sendable {
            case text([Span]), table(Table), rule
        }

        let content: Content
        var heading = 0
        var code = false
        var quotes = 0
        var depth = 0
        var marker: Marker?
    }

    let blocks: [Block]
    var fallback = false

    static func allowed(_ url: URL) -> Bool {
        let target = url.absoluteString
        guard target.utf8.count <= 8192 else { return false }
        let prefix = target.prefix(8).lowercased()
        switch url.scheme?.lowercased() {
        case "http", "https":
            return (prefix.hasPrefix("https://") || prefix.hasPrefix("http://")) && url.host?.isEmpty == false
        case "mailto": return prefix.hasPrefix("mailto:") && !url.path.isEmpty
        default: return false
        }
    }

    // Avoid laying out an entire megabyte as a single Text on the UI thread.
    static func literal(_ text: String, fallback: Bool) -> Self {
        let value = fallback ? text.replacingOccurrences(of: "\0", with: "\u{fffd}") : text
        var remaining = value[...]
        var blocks: [Block] = []
        while !remaining.isEmpty && !Task.isCancelled {
            // Keep normal notes selectable as one string. In larger notes,
            // prefer a real line or word boundary to a mid-word visual break.
            let page = remaining.prefix(16_384)
            var end = page.endIndex
            if end != remaining.endIndex {
                let tail = page.suffix(4096)
                if let split = tail.lastIndex(where: \.isNewline) ?? tail.lastIndex(where: \.isWhitespace) {
                    end = remaining.index(after: split)
                }
            }
            blocks.append(Block(content: .text([Span(text: String(remaining[..<end]))])))
            remaining = remaining[end...]
        }
        return Self(blocks: blocks, fallback: fallback)
    }
}

/// Serialize CPU work so quickly changing notes cannot pile up concurrent parses.
/// Cancellation skips queued work and stops stream conversion between events.
actor NoteFormatter {
    static let shared = NoteFormatter()

    func render(_ text: String, source: Bool) -> NoteDocument? {
        guard !Task.isCancelled else { return nil }
        if source || text.isEmpty { return .literal(text, fallback: false) }
        if let parts = noteBlocks(text: text) {
            var builder = NoteDocument.Builder()
            if let document = builder.build(parts) { return document }
        }
        guard !Task.isCancelled else { return nil }
        return .literal(text, fallback: true)
    }
}

extension NoteDocument {
    /// Consume the core's balanced stream iteratively. Nesting does not build
    /// a recursive SwiftUI tree, even at the profile's 100 supported levels.
    fileprivate struct Builder {
        init() {}

        private var stack: [(part: NotePart, style: Style)] = []
        private var counters: [UInt64?] = []
        private var style = Style()
        private var heading = 0
        private var code = false
        private var quotes = 0
        private var marker: Marker?
        private var spans: [Span] = []
        private var bytes = 0
        private var blocks: [Block] = []
        private var cells: [[Span]] = []
        private var columns = 0
        private var rowStart = 0
        private var totalCells = 0

        mutating func build(_ parts: [NotePart]) -> NoteDocument? {
            guard parts.count <= 65_536 else { return nil }
            for part in parts {
                guard !Task.isCancelled else { return nil }
                switch part {
                case .end:
                    guard let frame = stack.popLast() else { return nil }
                    style = frame.style
                    switch frame.part {
                    case .headerRow, .row:
                        // The core includes empty cells through the delimiter width.
                        guard cells.count - rowStart == columns else { return nil }
                    case .cell:
                        totalCells += 1
                        guard totalCells <= 10_000 else { return nil }
                        cells.append(spans)
                        spans = []
                        bytes = 0
                    case .table(let alignment):
                        guard !cells.isEmpty, cells.count.isMultiple(of: alignment.count) else { return nil }
                        let grid = table(alignment)
                        emit(.table(grid))
                        cells = []
                        columns = 0
                    case .paragraph, .htmlBlock: flush()
                    case .heading: flush(); heading = 0
                    case .codeBlock: flush(); code = false
                    case .quote: flush(); quotes -= 1
                    case .item:
                        if marker != nil && spans.isEmpty { append("") }
                        flush()
                    case .list:
                        flush()
                        guard !counters.isEmpty else { return nil }
                        counters.removeLast()
                    default: break
                    }
                case .text(let value): append(value)
                case .hardBreak: append("\n")
                case .code(let value):
                    var literal = style
                    literal.code = true
                    append(value, literal)
                case .image(let alt):
                    let name = alt.trimmingCharacters(in: .whitespacesAndNewlines)
                    var placeholder = style
                    placeholder.italic = true
                    placeholder.placeholder = true
                    let label = name.isEmpty ? String(localized: "Image not shown")
                        : String(localized: "Image not shown: \(name)")
                    append(label, placeholder)
                case .checkbox(let checked): marker = .task(checked)
                case .rule: flush(); emit(.rule)
                default:
                    guard stack.count < 256 else { return nil }
                    stack.append((part, style))
                    switch part {
                    case .strong: style.bold = true
                    case .emphasis: style.italic = true
                    case .strike: style.struck = true
                    case .link(let target):
                        style.link = nil
                        if let target, let url = URL(string: target), NoteDocument.allowed(url) { style.link = url }
                    case .heading(let level): flush(); heading = Int(level)
                    case .quote: flush(); quotes += 1
                    case .codeBlock: flush(); code = true
                    case .list(let start):
                        // A nested list can be the first content of an item ("- - a").
                        if marker != nil && spans.isEmpty { append("") }
                        flush()
                        counters.append(start)
                    case .item:
                        flush()
                        guard !counters.isEmpty else { return nil }
                        let last = counters.count - 1
                        if let number = counters[last] {
                            marker = .number(number)
                            counters[last] = number &+ 1
                        } else {
                            marker = .bullet
                        }
                    case .table(let alignment):
                        guard columns == 0, !alignment.isEmpty else { return nil }
                        flush()
                        columns = alignment.count
                    case .headerRow, .row: rowStart = cells.count
                    case .cell: guard columns > 0 else { return nil }
                    case .paragraph, .htmlBlock: flush()
                    default: return nil
                    }
                }
                // Bound the attributed string construction for any single visible
                // paragraph or cell, independently of the aggregate table budget.
                guard bytes <= 16_384, spans.count <= 512 else { return nil }
            }
            guard stack.isEmpty else { return nil }
            flush()
            return NoteDocument(blocks: blocks)
        }

        private mutating func append(_ value: String, _ custom: Style? = nil) {
            bytes += value.utf8.count
            let attributes = custom ?? style
            // A soft break or code line need not cost another attributed run.
            if spans.last?.style == attributes {
                spans[spans.count - 1].text.append(contentsOf: value)
            } else {
                spans.append(Span(text: value, style: attributes))
            }
        }

        private mutating func flush() {
            guard !spans.isEmpty else { return }
            emit(.text(spans))
            spans = []
            bytes = 0
        }

        private mutating func emit(_ content: Block.Content) {
            blocks.append(Block(content: content, heading: heading, code: code, quotes: quotes,
                                depth: counters.count, marker: marker))
            marker = nil
        }

        private func table(_ alignment: [NoteAlignment]) -> Table {
            let sides: [Table.Side] = alignment.map {
                switch $0 {
                case .left: .left
                case .right: .right
                case .center: .center
                }
            }
            var widths = Array(repeating: 32, count: sides.count)
            for (index, cell) in cells.enumerated() {
                let column = index % sides.count
                let length = cell.reduce(0) { $0 + $1.text.count }
                widths[column] = max(widths[column], min(300, 20 + 9 * length))
            }
            return Table(sides: sides, widths: widths, cells: cells)
        }
    }
}

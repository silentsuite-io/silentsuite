// SPDX-License-Identifier: AGPL-3.0-only
import SwiftUI

/// The reader and the editor overlay share the same inert Markdown preview.
struct NoteReading: View {
    let model: AppModel
    let noteID: String?
    let text: String
    let source: Bool

    private struct Request: Equatable {
        let owner: ObjectIdentifier
        let session: SessionState
        let noteID: String?
        let text: String
        let source: Bool

        // Two canonically equivalent strings can have different literal source.
        static func == (lhs: Self, rhs: Self) -> Bool {
            lhs.owner == rhs.owner && lhs.session == rhs.session && lhs.noteID == rhs.noteID &&
                lhs.source == rhs.source && lhs.text.utf8.elementsEqual(rhs.text.utf8)
        }
    }

    private var request: Request? {
        // An ended session can still read this account's unlocked copy and
        // preview unsent edits. A lock or account replacement must hide them.
        guard let session = model.session, model.account != nil, !model.isLocked else { return nil }
        return Request(owner: ObjectIdentifier(model.preferences), session: session,
                       noteID: noteID, text: text, source: source)
    }

    @State private var rendered: (Request, NoteDocument)?

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            if let request, let (key, document) = rendered, key == request {
                if document.fallback {
                    Text("Shown as plain text: this note is too complex to format.")
                        .paragraph(.xs).foregroundStyle(Look.muted)
                        .accessibilityIdentifier("note-plain-warning")
                }
                ScrollView {
                    contents(document)
                        .font(Inter.font(15, .normal))
                        .foregroundStyle(Look.foreground)
                        .tint(Look.primaryText)
                        .textSelection(.enabled)
                        .environment(\.openURL, OpenURLAction { url in
                            NoteDocument.allowed(url) ? .systemAction : .discarded
                        })
                        .frame(maxWidth: 540, alignment: .leading)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .padding(13)
                }
                .panel(Look.surface, radius: 6)
            } else {
                ProgressView().frame(maxWidth: .infinity, maxHeight: .infinity)
            }
        }
        .task(id: request) {
            guard !Task.isCancelled else { return }
            rendered = nil
            let owner = model.preferences
            guard let key = request, let document = await NoteFormatter.shared.render(key.text, source: key.source),
                  !Task.isCancelled, owner === model.preferences, key == request else { return }
            rendered = (key, document)
        }
    }

    private func spacing(in document: NoteDocument, at index: Int) -> CGFloat {
        guard !source, !document.fallback, index > 0 else { return 0 }
        let block = document.blocks[index]
        if block.heading > 0 { return 16 }
        if block.depth > 0 && document.blocks[index - 1].depth > 0 { return 0 }
        return 8
    }

    @ViewBuilder private func contents(_ document: NoteDocument) -> some View {
        if document.blocks.isEmpty {
            Text("Empty note").accessibilityIdentifier("note-text")
        } else {
            LazyVStack(alignment: .leading, spacing: 0) {
                ForEach(document.blocks.indices, id: \.self) { index in
                    let block = document.blocks[index]
                    NoteBlockView(block: block, first: index == 0)
                        .padding(.top, spacing(in: document, at: index))
                }
            }
        }
    }
}

private struct NoteBlockView: View {
    let block: NoteDocument.Block
    let first: Bool

    var body: some View {
        HStack(alignment: .top, spacing: 0) {
            if block.quotes > 0 {
                Look.border.frame(width: 2)
                    .padding(.leading, CGFloat(min(5, block.quotes - 1)) * 12)
                    .padding(.trailing, 12)
            }
            if let marker = block.marker { label(marker) }
            contents
        }
        .padding(.leading, CGFloat(min(6, max(0, block.depth - 1))) * 20)
        .foregroundStyle(block.quotes > 0 || block.heading == 6 ? Look.muted : Look.foreground)
    }

    @ViewBuilder private func label(_ marker: NoteDocument.Marker) -> some View {
        switch marker {
        case .task(let checked):
            Image(systemName: "checkmark")
                .font(.system(size: 10, weight: .bold))
                .foregroundStyle(checked ? Color.white : Color.clear)
                .frame(width: 14, height: 14)
                .panel(checked ? Look.accentLine600 : .clear, line: checked ? .clear : Look.muted, radius: 2)
                .frame(width: 14, height: 24)
                .padding(.leading, 20).padding(.trailing, 10)
                .accessibilityHidden(false)
                .accessibilityLabel(checked ? "Checked" : "Not checked")
                .accessibilityIdentifier(checked ? "note-task-checked" : "note-task-unchecked")
        case .bullet:
            Text("•").frame(width: 20, height: 24)
        case .number(let value):
            Text(verbatim: "\(value).").fixedSize()
                .frame(minWidth: 16, minHeight: 24, alignment: .trailing).padding(.trailing, 4)
        }
    }

    @ViewBuilder private var contents: some View {
        switch block.content {
        case .rule:
            Look.border.frame(height: 1).padding(.vertical, 4)
                .accessibilityHidden(true)
        case .table(let table):
            NoteTable(table: table)
        case .text(let spans):
            if block.code {
                ScrollView(.horizontal) {
                    Text(verbatim: spans.map(\.text).joined())
                        .font(.system(size: 13, design: .monospaced))
                        .lineSpacing(5).fixedSize().padding(12)
                        .accessibilityIdentifier(first ? "note-text" : "note-code")
                }
                .background(Look.background, in: .rect(cornerRadius: 6))
            } else {
                let sizes: [CGFloat] = [15, 20, 18, 16, 15, 13, 13]
                let size = sizes[min(block.heading, 6)]
                Text(styled(spans, size: size, bold: block.heading > 0))
                    .lineSpacing(5).fixedSize(horizontal: false, vertical: true)
                    .frame(maxWidth: .infinity, minHeight: 24, alignment: .leading)
                    .padding(.bottom, block.heading == 2 ? 6 : 0)
                    .overlay(alignment: .bottom) {
                        if block.heading == 2 { Look.border.frame(height: 1) }
                    }
                    .accessibilityAddTraits(block.heading > 0 ? .isHeader : [])
                    .accessibilityIdentifier(first ? "note-text" : "note-paragraph")
            }
        }
    }
}

/// All text is literal. In particular, never pass HTML, alt text or source back
/// through SwiftUI's own Markdown parser or attachment handling.
@MainActor private func styled(_ spans: [NoteDocument.Span], size: CGFloat = 15, bold: Bool = false) -> AttributedString {
    var result = AttributedString()
    for span in spans {
        let style = span.style
        var run = AttributedString(span.text)
        var font = Inter.font(size, style.bold ? .bold : bold ? .semibold : .normal)
        if style.code {
            font = .system(size: 13, weight: style.bold ? .bold : .regular, design: .monospaced)
            run.backgroundColor = Look.background
        }
        run.font = style.italic ? font.italic() : font
        if style.struck { run.strikethroughStyle = .single }
        if style.placeholder { run.foregroundColor = Look.muted }
        if let link = style.link {
            run.link = link
            run.foregroundColor = Look.primaryText
            run.underlineStyle = .single
        }
        result.append(run)
    }
    return result
}

private struct NoteTable: View {
    let table: NoteDocument.Table

    private var columns: Int { table.sides.count }
    private var rows: Int { table.cells.count / columns }

    // Virtualize in the longer direction. Even a single row of 10,000 cells
    // must not materialize 10,000 Text views to measure its column widths.
    var body: some View {
        Group {
            if columns > 100 {
                ScrollView(.horizontal) {
                    LazyHGrid(rows: Array(repeating: GridItem(.fixed(32), spacing: 1), count: rows), spacing: 1) {
                        ForEach(table.cells.indices, id: \.self) { position in
                            let index = (position % rows) * columns + position / rows
                            cell(index)
                        }
                    }
                    .padding(1).background(Look.border)
                }
            } else if rows > 12 {
                ScrollView([.horizontal, .vertical]) { vertical }
                    .frame(height: 384)
            } else {
                ScrollView(.horizontal) { vertical }
            }
        }
        .accessibilityElement(children: .contain)
        .accessibilityLabel("Table, \(rows) rows, \(columns) columns")
        .accessibilityIdentifier("note-table")
    }

    private var vertical: some View {
        let layout = table.widths.map { GridItem(.fixed(CGFloat($0)), spacing: 1) }
        return LazyVGrid(columns: layout, spacing: 1) {
            ForEach(table.cells.indices, id: \.self) { index in cell(index) }
        }
        .frame(width: CGFloat(table.widths.reduce(0, +) + columns - 1))
        .padding(1).background(Look.border)
    }

    private func cell(_ index: Int) -> some View {
        let header = index < columns
        let column = index % columns
        let alignment: Alignment = switch table.sides[column] {
        case .left: .leading
        case .center: .center
        case .right: .trailing
        }
        return Text(styled(table.cells[index], bold: header))
            .multilineTextAlignment(alignment == .leading ? .leading : alignment == .trailing ? .trailing : .center)
            .fixedSize(horizontal: columns > 100, vertical: true)
            .padding(.horizontal, 8).padding(.vertical, 4)
            .frame(width: columns > 100 ? nil : CGFloat(table.widths[column]), alignment: alignment)
            .frame(minHeight: 31, maxHeight: .infinity, alignment: alignment)
            .background(header ? Look.background : Look.surface)
            .accessibilityAddTraits(header ? .isHeader : [])
            .accessibilityIdentifier("note-cell-\(index / columns)-\(column)")
    }
}

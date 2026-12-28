// SPDX-License-Identifier: AGPL-3.0-only
import SwiftUI

struct NotesView: View {
    let model: AppModel
    let state: WindowState

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            HStack {
                Text("Notes").line(.lg, .semibold).foregroundStyle(Look.foreground)
                    .accessibilityAddTraits(.isHeader)
                Spacer()
                if model.allowsNoteWrites {
                    Button("New note") { state.createNew() }
                        .buttonStyle(WebButton(kind: .main, isSmall: true))
                        .disabled(state.editor != nil || !state.canCreateNew(model))
                } else {
                    Text("Read-only").line(.xs).foregroundStyle(Look.muted)
                }
            }
            .frame(height: 40)

            GeometryReader { proxy in
                let editing = state.noteInPane != nil
                HStack(spacing: 16) {
                    // On resize, remove only the list. The editor keeps its draft and pending save.
                    if !model.isLocked && (!editing || proxy.size.width >= 820) {
                        // Only the list and preview are rebuilt by sync, including our own saves.
                        NotesContent(model: model, state: state)
                            .id(model.notesGeneration)
                            .frame(width: editing ? 320 : nil)
                            .disabled(editing)
                            .allowsHitTesting(!editing)
                    }
                    if let target = state.noteInPane {
                        NoteEditor(model: model, state: state, target: target, inline: true)
                    }
                }
            }
        }
        .padding(16)
    }
}

private struct NotesContent: View {
    let model: AppModel
    let state: WindowState
    @State private var ready = false
    @State private var failed = false
    @State private var retry = 0

    var body: some View {
        Group {
            if failed {
                EmptyPage(.triangleAlert, "Couldn’t load your notes") {
                    Button("Try again") { retry += 1 }.buttonStyle(WebButton())
                }
            } else if ready {
                let books = model.notebooks.filter { book in
                    model.listChoices.hidden[.notes]?.contains(book.id) != true && (state.notebook == nil || state.notebook == book.id)
                }
                if model.notebooks.isEmpty {
                    EmptyPage(.stickyNote, "No notes yet")
                } else {
                    NoteBrowser(model: model, state: state, books: books)
                }
            } else {
                ProgressView().frame(maxWidth: .infinity, maxHeight: .infinity)
            }
        }
        .task(id: retry) {
            failed = false
            do {
                try await model.readNotebooks()
                if !Task.isCancelled { ready = true }
            } catch {
                if !Task.isCancelled { failed = true }
            }
        }
    }
}

private struct NoteBrowser: View {
    let model: AppModel
    @Bindable var state: WindowState
    let books: [ItemList]
    @State private var shown: [NoteEntry] = []
    @State private var selection: String?
    @State private var opened: String?
    @State private var loaded: Query?
    @State private var failed = false
    @State private var retry = 0
    @FocusState private var listFocused: Bool

    private struct Query: Equatable {
        let search: String
        let ids: [String]
        let retry: Int
    }

    private var query: Query {
        Query(search: state.search, ids: books.map(\.id), retry: retry)
    }

    var body: some View {
        let request = query
        GeometryReader { proxy in
            let editing = state.noteInPane != nil
            let wide = editing || proxy.size.width >= 680
            let current = loaded == request ? shown.first { $0.id == opened } : nil
            HStack(spacing: 16) {
                if wide || current == nil {
                    VStack(alignment: .leading, spacing: 8) {
                        if let book = books.first, state.notebook != nil {
                            HStack {
                                Circle().fill(Color(hex: book.color)).frame(width: 8, height: 8)
                                Text(book.name).line(.xs, .medium).foregroundStyle(Look.primaryText)
                                Spacer()
                                IconButton(icon: .x, name: "Show all notebooks", kind: .quiet, size: 16) {
                                    state.notebook = nil
                                }
                            }
                            .padding(.leading, 8)
                            .background(Look.primary.opacity(0.1), in: .rect(cornerRadius: 8))
                        }
                        SearchField(text: $state.search, requests: state.searchRequests, prompt: "Search notes")
                        results
                    }
                    .padding(.trailing, wide ? 16 : 0)
                    .frame(width: wide ? 320 : nil)
                    .overlay(alignment: .trailing) { if wide { Look.border.frame(width: 1) } }
                    .focusSection()
                }
                if !editing, let current {
                    NotePreview(model: model, note: current, wide: wide, edit: { details in
                        guard state.editor == nil, !model.preferences.signingOut, !state.isAskingToQuit,
                              !state.isSigningInAgain, !state.isChecking, model.allowsNoteWrites else { return }
                        state.editor = .note(details)
                    }) {
                        opened = nil
                        listFocused = true
                    }
                    .id(current.id)
                    .focusSection()
                } else if wide && !editing {
                    Text("Select a note to read.").line(.sm).foregroundStyle(Look.muted)
                        .frame(maxWidth: .infinity, maxHeight: .infinity)
                        .overlay {
                            RoundedRectangle(cornerRadius: 8)
                                .strokeBorder(Look.border, style: StrokeStyle(lineWidth: 1, dash: [4]))
                        }
                }
            }
            .onChange(of: state.searchRequests) { if !wide { opened = nil } }
        }
        .task(id: request) {
            opened = nil
            selection = nil
            loaded = nil
            shown = []
            failed = false
            do {
                let entries = try await model.client.notes(search: request.search, notebookIds: request.ids)
                guard !Task.isCancelled, request == query else { return }
                shown = entries
                loaded = request
            } catch {
                if !Task.isCancelled && request == query { failed = true }
            }
        }
    }

    @ViewBuilder private var results: some View {
        if failed {
            EmptyPage(.triangleAlert, "Couldn’t load your notes") {
                Button("Try again") { retry += 1 }.buttonStyle(WebButton())
            }
        } else if books.isEmpty {
            EmptyPage(.stickyNote, "No visible notes", "Show a notebook to see its notes here.")
        } else if loaded != query {
            ProgressView().frame(maxWidth: .infinity, maxHeight: .infinity)
        } else if shown.isEmpty {
            if state.search.isEmpty {
                EmptyPage(.stickyNote, "No notes yet")
            } else {
                EmptyPage(.search, "No matching notes", "Search looks at titles and text of the notes shown here, on this device only.")
            }
        } else {
            ScrollViewReader { proxy in
                List(shown, id: \.id, selection: $selection) { note in
                    let book = books.count > 1 ? books.first { $0.id == note.notebookId } : nil
                    NoteRow(note: note, book: book, display: state.display, selected: (state.activeNote?.id ?? opened) == note.id)
                        .contentShape(.rect)
                        .onTapGesture {
                            selection = note.id
                            opened = note.id
                        }
                        .listRowInsets(EdgeInsets(top: 0, leading: 0, bottom: 6, trailing: 0))
                        .listRowSeparator(.hidden)
                        .listRowBackground(Color.clear)
                }
                .listStyle(.plain)
                .scrollContentBackground(.hidden)
                .accessibilityLabel("Notes")
                .focused($listFocused)
                .onKeyPress(keys: [.home, .end, .return, .space], phases: .down) { key in
                    if key.key == .home || key.key == .end {
                        selection = key.key == .home ? shown.first?.id : shown.last?.id
                        if let selection { proxy.scrollTo(selection) }
                    } else {
                        opened = selection
                    }
                    return .handled
                }
            }
        }
    }
}

private struct NoteRow: View {
    let note: NoteEntry
    let book: ItemList?
    let display: CalendarDisplay
    let selected: Bool
    @State private var hovered = false

    private var excerpt: String {
        let line = note.excerpt.split(whereSeparator: \.isWhitespace).joined(separator: " ")
        return line.isEmpty ? String(localized: "Empty note") : line
    }

    private var date: String {
        let edited = Date(timeIntervalSince1970: Double(note.editedMs) / 1000)
        let calendar = display.clock
        let wall = edited.addingTimeInterval(Double(calendar.timeZone.secondsFromGMT(for: edited)))
        if calendar.isDate(edited, inSameDayAs: Clock.now) {
            return display.time(CivilDateTime(gmt: wall))
        }
        let short = calendar.isDate(edited, equalTo: Clock.now, toGranularity: .year)
        let style = Date.FormatStyle(timeZone: .gmt).month(.abbreviated).day()
        return display.date(CivilDate(gmt: wall), fallback: wall.formatted(short ? style : style.year()))
    }

    var body: some View {
        HStack(alignment: .top, spacing: 8) {
            Icon(.stickyNote, 16).padding(.top, 2)
            VStack(alignment: .leading, spacing: 2) {
                HStack(spacing: 8) {
                    Text(verbatim: note.title).line(.sm, .medium).foregroundStyle(Look.foreground)
                    Spacer(minLength: 0)
                    Text(date).line(.px11).fixedSize()
                }
                HStack(spacing: 4) {
                    if let book {
                        Circle().fill(Color(hex: book.color)).frame(width: 8, height: 8)
                        Text(verbatim: book.name).line(.xs).frame(maxWidth: 110, alignment: .leading)
                            .fixedSize(horizontal: true, vertical: false)
                        Text("·")
                    }
                    Text(verbatim: excerpt).line(.xs)
                }
            }
        }
        .foregroundStyle(Look.muted)
        .padding(.vertical, 11)
        .padding(.horizontal, 12)
        .panel(selected ? Look.accentLine500.opacity(0.1) : Look.surface,
               line: selected ? Look.accentLine500.opacity(0.4) : hovered ? Look.muted.opacity(0.3) : Look.border,
               radius: 8)
        .onHover { hovered = $0 }
    }
}

private struct NotePreview: View {
    let model: AppModel
    let note: NoteEntry
    let wide: Bool
    let edit: (NoteDetails) -> Void
    let back: () -> Void
    @State private var details: NoteDetails?
    @State private var preview: AttributedString?
    @State private var source = false
    @State private var failed = false

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack {
                if !wide { IconButton(icon: .arrowLeft, name: "Back to notes", kind: .quiet, size: 20, action: back) }
                Text(verbatim: note.title).line(.lg, .semibold).foregroundStyle(Look.foreground)
                Spacer()
                if preview != nil {
                    Button(source ? "Preview" : "Show source") { source.toggle() }.buttonStyle(WebButton())
                }
                if let details, details.canWrite, model.allowsNoteWrites {
                    Button("Edit") { edit(details) }.buttonStyle(WebButton())
                }
            }
            if let text = details?.draft.text {
                if preview == nil && !text.isEmpty {
                    Text("Shown as plain text: this note is too complex to format.").line(.xs).foregroundStyle(Look.muted)
                }
                ScrollView {
                    let literal = AttributedString(text.isEmpty ? String(localized: "Empty note") : text)
                    Text(source ? literal : (preview ?? literal))
                        .font(Inter.font(15, .normal)).foregroundStyle(Look.foreground)
                        .tint(Look.primaryText)
                        .environment(\.openURL, OpenURLAction { url in
                            NotePreviewText.allowed(url) ? .systemAction : .discarded
                        })
                        .textSelection(.enabled)
                        .accessibilityIdentifier("note-text")
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .padding(12)
                }
                .panel(Look.surface, radius: 8)
            } else if failed {
                Text("Couldn’t open this note.").foregroundStyle(Look.dangerText)
            } else {
                ProgressView()
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
        .task(id: note.revision) {
            do {
                let details = try await model.client.noteDetails(noteId: note.id)
                guard !Task.isCancelled else { return }
                guard details.noteId == note.id, details.revision == note.revision,
                      details.draft.notebookId == note.notebookId else {
                    failed = true
                    return
                }
                preview = details.draft.text.isEmpty ? nil : NotePreviewText.format(details.draft.text)
                self.details = details
            } catch {
                if !Task.isCancelled { failed = true }
            }
        }
    }
}

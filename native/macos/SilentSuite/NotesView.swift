// SPDX-License-Identifier: AGPL-3.0-only
import SwiftUI

// A 320-point list, 16-point gutter and at least 344 points for the note.
private let notesSplitWidth: CGFloat = 680

private func notebookSummary(_ first: ItemList, count: Int) -> String {
    count == 1 ? first.name : String(localized: "\(first.name) and \(count - 1) more")
}

struct NotesView: View {
    let model: AppModel
    let state: WindowState
    // Deleting the last notebook elsewhere must not create one in an open page.
    @State private var sawNotebook = false
    // A session ending refreshes the list. Retain only the selection, and
    // require a new list match and details read before showing any text.
    @State private var reading: (owner: AccountPreferences, id: String)?

    private var opened: Binding<String?> {
        let owner = model.preferences
        return Binding(get: {
            guard !model.isLocked, owner === model.preferences, reading?.owner === owner else { return nil }
            return reading?.id
        }, set: { id in
            guard owner === model.preferences, !model.isLocked else { return }
            reading = id.map { (owner, $0) }
        })
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            HStack {
                Text("Notes").line(.lg, .semibold).foregroundStyle(Look.foreground)
                    .accessibilityAddTraits(.isHeader)
                Spacer()
                if state.isCollapsed && !model.isLocked {
                    IconButton(icon: .folder, name: "Manage notebooks", kind: .quiet, size: 20, box: 40) {
                        state.toggleSidebar(model.settings)
                    }
                    .help("Manage notebooks")
                    .onKeyPress(.return) {
                        state.toggleSidebar(model.settings)
                        return .handled
                    }
                }
                if model.allowsNoteWrites {
                    NewNoteButton(model: model, state: state)
                } else {
                    Text("Read-only").line(.xs).foregroundStyle(Look.muted)
                }
            }
            .frame(height: 40)

            GeometryReader { proxy in
                let editing = state.noteInPane != nil
                HStack(spacing: 16) {
                    // On resize, remove only the list. The editor keeps its draft and pending save.
                    if !model.isLocked && (!editing || proxy.size.width >= notesSplitWidth) {
                        // A save refreshes results without replacing the focused search field.
                        NotesContent(model: model, state: state, sawNotebook: $sawNotebook, opened: opened)
                            .id(ObjectIdentifier(model.preferences))
                            .frame(width: editing ? 320 : nil)
                    }
                    if let target = state.noteInPane {
                        NoteEditor(model: model, state: state, target: target, inline: true)
                    }
                }
                .onChange(of: editing) { wasEditing, isEditing in
                    if wasEditing && !isEditing && proxy.size.width < notesSplitWidth {
                        reading = nil
                    }
                }
            }
        }
        .padding(16)
        .onAppear {
            guard let link = state.linkedNote else { return }
            state.linkedNote = nil
            // The browser verifies the ID against its fresh visible results before opening it.
            if link.owner == ObjectIdentifier(model.preferences), !model.isLocked { opened.wrappedValue = link.id }
        }
        .onChange(of: model.isLocked) { if model.isLocked { reading = nil } }
        .onChange(of: model.account) { reading = nil }
        .onChange(of: state.selectedNotebooks) { _, ids in
            guard state.area == .notes, !model.isLocked, model.account != nil else { return }
            let books = model.orderedNotebooks.filter { ids.contains($0.id) }
            guard books.count == ids.count else { return }
            let message: String
            if let first = books.first {
                let summary = notebookSummary(first, count: books.count)
                message = String(localized: "Showing notes in \(summary)")
            } else {
                message = String(localized: "Showing notes from all notebooks")
            }
            AccessibilityNotification.Announcement(message).post()
        }
    }
}

private struct NotesContent: View {
    let model: AppModel
    let state: WindowState
    @Binding var sawNotebook: Bool
    @Binding var opened: String?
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
                let books = model.orderedNotebooks.filter { book in
                    model.listChoices.hidden[.notes]?.contains(book.id) != true &&
                        (state.selectedNotebooks.isEmpty || state.selectedNotebooks.contains(book.id))
                }
                if !model.notebooks.isEmpty {
                    NoteBrowser(model: model, state: state, books: books, opened: $opened)
                        .task(id: model.listChoices.firstNotebook.busy) {
                            await model.listChoices.firstNotebook.observedBook(model)
                        }
                } else if !sawNotebook, case .signedIn(_, _, false, _, _) = model.session {
                    FirstNotebookView(model: model, state: state, setup: model.listChoices.firstNotebook)
                } else {
                    EmptyPage(.stickyNote, "No notes yet")
                }
            } else {
                ProgressView().frame(maxWidth: .infinity, maxHeight: .infinity)
            }
        }
        .task(id: [retry, model.notesGeneration]) {
            failed = false
            do {
                let generation = model.notesGeneration
                let owner = model.listChoices
                try await model.readNotebooks()
                if !Task.isCancelled, owner === model.listChoices, generation == model.notesGeneration {
                    // Session refresh temporarily empties the model. Prune only after a full read.
                    state.selectedNotebooks.formIntersection(model.notebooks.map(\.id))
                    state.selectedNotebooks.subtract(model.listChoices.hidden[.notes] ?? [])
                    if !model.notebooks.isEmpty { sawNotebook = true }
                    ready = true
                }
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
    @Binding var opened: String?
    @State private var loaded: Refresh?
    @State private var failed = false
    @State private var retry = 0
    @FocusState private var listFocused: Bool
    @AccessibilityFocusState private var spokenRow: String?

    private struct Refresh: Equatable {
        let query: Query
        let session: SessionState?
        let generation: Int
    }

    private struct Query: Equatable {
        let search: String
        let ids: [String]
        let retry: Int
    }

    private var query: Query {
        Query(search: state.search, ids: books.map(\.id), retry: retry)
    }

    private var requested: Refresh {
        Refresh(query: query, session: model.session, generation: model.notesGeneration)
    }

    var body: some View {
        let refresh = requested
        let request = refresh.query
        GeometryReader { proxy in
            let editing = state.noteInPane != nil
            let wide = editing || proxy.size.width >= notesSplitWidth
            // Keep the preview mounted during a same-session list refresh, with its actions disabled.
            let sameList = loaded?.query == request && loaded?.session == model.session
            let current = sameList ? shown.first { $0.id == opened } : nil
            HStack(spacing: 16) {
                if wide || current == nil {
                    VStack(alignment: .leading, spacing: 8) {
                        if !state.selectedNotebooks.isEmpty, let first = books.first {
                            filterLabel(first)
                        }
                        SearchField(text: $state.search, requests: state.searchRequests, prompt: "Search notes")
                        results
                    }
                    .padding(.trailing, wide ? 17 : 0)
                    .frame(width: wide ? 320 : nil)
                    .overlay(alignment: .trailing) { if wide { Look.border.frame(width: 1) } }
                    .focusSection()
                }
                if !editing, let current {
                    NotePreview(model: model, state: state, note: current, wide: wide, edit: { details in
                        guard loaded == requested, state.editor == nil, !model.preferences.signingOut,
                              !state.isAskingToQuit, !state.isSigningInAgain, !state.isChecking,
                              model.allowsNoteWrites else { return }
                        state.editor = .note(details)
                    }) {
                        opened = nil
                        listFocused = true
                    }
                    .id(current.id)
                    .disabled(loaded != refresh)
                    .focusSection()
                } else if wide && !editing {
                    Text(model.allowsNoteWrites ? "Select a note to edit, or create a new one." : "Select a note to read.")
                        .line(.sm).foregroundStyle(Look.muted)
                        .frame(maxWidth: .infinity, maxHeight: .infinity)
                        .overlay {
                            RoundedRectangle(cornerRadius: 8)
                                .strokeBorder(Look.border, style: StrokeStyle(lineWidth: 1, dash: [4]))
                        }
                }
            }
            .onChange(of: current?.id, initial: true) {
                state.previewNotebook = current?.notebookId
            }
            .onChange(of: state.searchRequests) {
                if !wide { opened = nil }
            }
        }
        .task(id: refresh) {
            guard !Task.isCancelled else { return }
            // A save rebuilds the list. Keep the requested row through that
            // reload, then verify it is still in the refreshed search below.
            if let loaded, loaded.query != request { opened = nil }
            selection = nil
            if loaded?.query != request || loaded?.session != refresh.session {
                loaded = nil
                shown = []
            }
            failed = false
            do {
                let entries = try await model.client.notes(search: request.search, notebookIds: request.ids)
                guard !Task.isCancelled, refresh == requested else { return }
                if let id = opened, !entries.contains(where: { $0.id == id }) { opened = nil }
                shown = entries
                loaded = refresh
            } catch {
                guard !Task.isCancelled, refresh == requested else { return }
                loaded = nil
                shown = []
                failed = true
            }
        }
    }

    private func openRow(_ id: String) {
        guard loaded == requested, !state.isSigningInAgain, !state.isChecking else { return }
        if let note = state.activeNote {
            // Switching rows must not retry a refused save or abandon a proposed move.
            guard note.id != id, note.moveTarget == nil, note.problem == nil,
                  !note.conflict, !note.blocked else { return }
        }
        let originalQuery = query
        state.changeNotebooks(model, stillCurrent: {
            originalQuery == query && state.activeNote?.moveTarget == nil && !state.isChecking
        }) {
            selection = id
            opened = id
        }
    }

    private func filterLabel(_ first: ItemList) -> some View {
        let names = books.map(\.name).joined(separator: ", ")
        return HStack(spacing: 8) {
            HStack(spacing: 2) {
                ForEach(books.prefix(3), id: \.id) { book in
                    Circle().fill(Color(hex: book.color)).frame(width: 8, height: 8)
                }
            }
            .accessibilityHidden(true)
            Text(verbatim: notebookSummary(first, count: books.count))
                .line(.xs, .medium)
                .frame(maxWidth: .infinity, alignment: .leading)
                .accessibilityLabel(Text(verbatim: names))
            IconButton(icon: .x, name: "Show all notebooks", kind: .quiet, size: 16, box: 28) {
                state.changeNotebooks(model) {
                    state.selectedNotebooks = []
                    state.searchRequests += 1
                }
            }
            .help("Show all notebooks")
        }
        .foregroundStyle(Look.primaryText)
        .padding(4).padding(.leading, 8)
        .background(Look.primary.opacity(0.1), in: .rect(cornerRadius: 8))
        .accessibilityElement(children: .contain)
        .accessibilityLabel("Show notes from")
        .help(names)
    }

    @ViewBuilder private var results: some View {
        if failed {
            EmptyPage(.triangleAlert, "Couldn’t load your notes") {
                Button("Try again") { retry += 1 }.buttonStyle(WebButton())
            }
        } else if books.isEmpty {
            EmptyPage(.stickyNote, "No visible notes", "Show a notebook to see its notes here.")
        } else if loaded != requested {
            ProgressView().frame(maxWidth: .infinity, maxHeight: .infinity)
        } else if shown.isEmpty {
            if state.search.isEmpty, state.selectedNotebooks.count == 1, let book = books.first {
                EmptyPage(.stickyNote, "No notes in \(book.name)",
                          book.canWrite && model.allowsNoteWrites ? "New notes go here while this notebook is selected." : nil)
            } else if state.search.isEmpty && state.selectedNotebooks.count > 1 {
                EmptyPage(.stickyNote, "No notes in the selected notebooks",
                          state.newNoteTarget(model) == nil ? nil : "New notes go to the notebook named on New note.")
            } else if state.search.isEmpty {
                EmptyPage(.stickyNote, "No notes yet")
            } else {
                EmptyPage(.search, "No matching notes", "Search looks at titles and text of the notes shown here, on this device only.")
            }
        } else {
            ScrollViewReader { proxy in
                ScrollView {
                    LazyVStack(spacing: 6) {
                        ForEach(shown, id: \.id) { note in
                            let book = books.count > 1 ? books.first { $0.id == note.notebookId } : nil
                            let current = (state.activeNote?.id ?? opened) == note.id
                            let highlighted = listFocused && selection == note.id
                            let row = NoteRow(note: note, book: book, display: state.display, selected: current)
                            Button {
                                listFocused = true
                                openRow(note.id)
                            } label: {
                                row
                                    .contentShape(.rect)
                                    .focusMark(focused: highlighted, gap: -2)
                            }
                            .buttonStyle(Bare())
                            // One tab stop for the list. VoiceOver follows the keyboard row.
                            .focusable(false)
                            .accessibilityLabel(Text(verbatim: note.title))
                            .accessibilityValue(Text(verbatim: [book?.name, row.date, note.excerpt].compactMap { $0 }.joined(separator: ", ")))
                            .accessibilityIdentifier("note-row")
                            .accessibilityAddTraits((listFocused ? highlighted : current) ? .isSelected : [])
                            .accessibilityFocused($spokenRow, equals: note.id)
                            // End can scroll to a row the lazy stack has not mounted yet.
                            .onAppear {
                                if listFocused && selection == note.id { spokenRow = note.id }
                            }
                        }
                    }
                }
                .accessibilityLabel("Notes")
                .focusable()
                .focused($listFocused)
                .onChange(of: listFocused) {
                    if listFocused {
                        if selection == nil { selection = shown.first?.id }
                        spokenRow = selection
                    }
                }
                .onKeyPress(keys: [.home, .end, .upArrow, .downArrow, .return, .space],
                            phases: [.down, .repeat]) { key in
                    guard key.modifiers.isDisjoint(with: [.command, .control, .option, .shift]),
                          !shown.isEmpty else { return .ignored }
                    let index = shown.firstIndex { $0.id == selection } ?? 0
                    switch key.key {
                    case .home: selection = shown.first?.id
                    case .end: selection = shown.last?.id
                    case .upArrow: selection = shown[max(0, index - 1)].id
                    case .downArrow: selection = shown[min(shown.count - 1, index + 1)].id
                    default:
                        if key.phase == .down, let selection { openRow(selection) }
                        return .handled
                    }
                    if let selection {
                        proxy.scrollTo(selection)
                        spokenRow = selection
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

    var date: String {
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
    let state: WindowState
    let note: NoteEntry
    let wide: Bool
    let edit: (NoteDetails) -> Void
    let back: () -> Void
    @State private var details: NoteDetails?
    @State private var source = false
    @State private var failed = false

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            NoteToolbar {
                if !wide {
                    IconButton(icon: .arrowLeft, name: "Back to notes", kind: .quiet, size: 20, action: back)
                }
                if let book = model.notebooks.first(where: { $0.id == note.notebookId }) {
                    NoteBookLabel(book: book)
                }
            } actions: {
                if let details, details.revision == note.revision {
                    NotePreviewButton(active: !source) { source.toggle() }
                    if details.canWrite, model.allowsNoteWrites {
                        Button("Edit") { edit(details) }.buttonStyle(WebButton())
                    }
                }
            }
            Text(verbatim: note.title).lineLimit(1)
                .modifier(NoteTitleRow(inline: true))
                .help(note.title)
            if !note.waiting, details != nil {
                NoteLinks(model: model, state: state, source: .note(id: note.id, revision: note.revision,
                                                                   notebook: note.notebookId))
                    .disabled(details?.revision != note.revision)
            }
            if let details, details.revision == note.revision {
                let text = details.draft.text
                NoteReading(model: model, noteID: note.id, text: text, source: source).padding(.top, 4)
            } else if failed {
                Text("Couldn’t open this note.").foregroundStyle(Look.dangerText)
            } else {
                ProgressView()
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
        .task(id: note.revision) {
            let scope = model.preferences
            let session = model.session
            guard !Task.isCancelled, !model.isLocked else { return }
            do {
                let details = try await model.client.noteDetails(noteId: note.id)
                guard !Task.isCancelled, scope === model.preferences,
                      model.session == session, !model.isLocked else { return }
                guard details.noteId == note.id, details.revision == note.revision,
                      details.draft.notebookId == note.notebookId else {
                    self.details = nil
                    failed = true
                    return
                }
                self.details = details
                failed = false
            } catch {
                if !Task.isCancelled, scope === model.preferences, model.session == session {
                    details = nil
                    failed = true
                }
            }
        }
    }
}

private struct NewNoteButton: View {
    let model: AppModel
    let state: WindowState
    @State private var choosing = false
    @FocusState private var pickerFocused: Bool

    private var books: [ItemList] { state.writableNotebooks(model) }
    private var enabled: Bool {
        state.area == .notes && state.editor == nil && !state.isAskingToQuit && !state.isSigningInAgain &&
            !model.preferences.signingOut && !model.hasEnded && !books.isEmpty
    }

    var body: some View {
        let target = state.newNoteTarget(model)
        HStack(spacing: 0) {
            Button {
                guard enabled else { return }
                state.createNew(model)
            } label: {
                HStack(spacing: 6) {
                    Icon(.plus, 16)
                    Text("New note").line(.sm, .semibold)
                }
                .padding(.horizontal, 12).frame(height: 40).contentShape(.rect).focusMark()
            }
            .accessibilityLabel("New note")
            .onKeyPress(.return) {
                guard enabled else { return .ignored }
                state.createNew(model)
                return .handled
            }
            if let target {
                Color.white.opacity(0.25).frame(width: 1, height: 40)
                Button { choosing = true } label: {
                    HStack(spacing: 6) {
                        Circle().fill(Color(hex: target.color)).frame(width: 10, height: 10)
                            .overlay(Circle().strokeBorder(.white, lineWidth: 1))
                        Text(verbatim: target.name).line(.sm, .semibold)
                        Icon(.chevronDown, 16)
                    }
                    .padding(.horizontal, 8).frame(maxWidth: 198).fixedSize(horizontal: true, vertical: false)
                    .frame(height: 40).contentShape(.rect).focusMark()
                }
                .focused($pickerFocused)
                .accessibilityLabel("New note in \(target.name)")
                .accessibilityIdentifier("new-note-in")
                .onKeyPress(keys: [.upArrow, .downArrow, .return], phases: .down) { _ in
                    choosing = true
                    return .handled
                }
                .popover(isPresented: $choosing, arrowEdge: .bottom) {
                    NewNotePicker(books: books, current: target.id) { id in
                        guard enabled, choosing, books.contains(where: { $0.id == id }) else { return }
                        choosing = false
                        state.revealNote(in: id)
                        state.editor = .newNote(notebookID: id)
                    }
                    .onDisappear { if state.editor == nil { pickerFocused = true } }
                }
            }
        }
        .buttonStyle(Bare())
        .foregroundStyle(.white)
        .background(Look.primaryStrong, in: .rect(cornerRadius: 8))
        .disabled(!enabled)
        .onChange(of: enabled) { if !enabled { choosing = false } }
        .onChange(of: model.account) { choosing = false }
    }
}

private struct NewNotePicker: View {
    let books: [ItemList]
    let current: String
    let choose: (String) -> Void
    @Environment(\.dismiss) private var dismiss
    @FocusState private var searching: Bool
    @State private var search = ""
    @State private var highlighted: String?
    @AccessibilityFocusState private var spokenBook: String?

    var body: some View {
        let results = books.filter { search.isEmpty || $0.name.localizedCaseInsensitiveContains(search) }
        VStack(alignment: .leading, spacing: 8) {
            Text("New note in").line(.sm, .semibold)
            TextField("Find a notebook", text: $search)
                .textFieldStyle(.roundedBorder)
                .focused($searching)
                .accessibilityIdentifier("new-note-search")
                .accessibilityHint("Use arrow keys to select a notebook, Return to create a note or Escape to cancel.")
                .onSubmit {
                    if let id = highlighted, results.contains(where: { $0.id == id }) { choose(id) }
                }
                .onKeyPress(keys: [.upArrow, .downArrow], phases: [.down, .repeat]) { key in
                    guard !results.isEmpty else { return .ignored }
                    let index = results.firstIndex { $0.id == highlighted } ?? 0
                    highlighted = results[min(results.count - 1, max(0, index + (key.key == .downArrow ? 1 : -1)))].id
                    spokenBook = highlighted
                    return .handled
                }
            if results.isEmpty { Text("No matching notebooks").line(.sm).foregroundStyle(Look.muted) }
            ScrollViewReader { reader in
                ScrollView {
                    LazyVStack(spacing: 0) {
                        ForEach(results, id: \.id) { book in
                            Button { choose(book.id) } label: {
                                HStack(spacing: 8) {
                                    Icon(.check, 16).opacity(current == book.id ? 1 : 0)
                                    Circle().fill(Color(hex: book.color)).frame(width: 10, height: 10)
                                    Text(verbatim: book.name).line(.sm)
                                    Spacer()
                                }
                                .padding(.horizontal, 6).frame(height: 32)
                                .background(highlighted == book.id ? Look.primary.opacity(0.12) : .clear,
                                            in: .rect(cornerRadius: 6))
                                .contentShape(.rect).focusMark()
                            }
                            .buttonStyle(Bare())
                            .accessibilityLabel(Text(verbatim: book.name))
                            .accessibilityAddTraits(current == book.id ? .isSelected : [])
                            .accessibilityFocused($spokenBook, equals: book.id)
                        }
                    }
                }
                .frame(height: CGFloat(min(results.count, 8)) * 32)
                .onChange(of: highlighted) { if let highlighted { reader.scrollTo(highlighted) } }
            }
        }
        .padding(12).frame(width: 288)
        .foregroundStyle(Look.foreground)
        .background(Look.surface)
        .onAppear { highlighted = current }
        .focusWhenShown($searching)
        .onChange(of: search) { highlighted = results.first?.id }
        .onExitCommand { dismiss() }
    }
}

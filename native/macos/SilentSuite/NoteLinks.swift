// SPDX-License-Identifier: AGPL-3.0-only
import SwiftUI

/// The link inventory belongs to the account, never to the note body or contact card.
struct NoteLinks: View {
    enum Source: Equatable {
        case note(id: String, revision: String, notebook: String)
        case contact(id: String, revision: String, book: String)

        var isNote: Bool { if case .note = self { true } else { false } }
    }

    let model: AppModel
    let state: WindowState
    let source: Source
    var editor: NoteSession? = nil

    private struct Request: Equatable {
        let owner: ObjectIdentifier
        let session: SessionState
        let source: Source
        let contacts: Int
        let notes: Int
        let hiddenBooks: Set<String>
        let hiddenNotebooks: Set<String>
        let refresh: Int
        let offline: Bool

        // A revision or sync generation change still requires a fresh read before any action.
        func canDisplay(_ previous: Request?) -> Bool {
            guard let previous, owner == previous.owner, session == previous.session,
                  hiddenBooks == previous.hiddenBooks, hiddenNotebooks == previous.hiddenNotebooks else { return false }
            switch (source, previous.source) {
            case let (.note(id, _, book), .note(oldID, _, oldBook)),
                 let (.contact(id, _, book), .contact(oldID, _, oldBook)):
                return id == oldID && book == oldBook
            default:
                return false
            }
        }
    }

    private struct Row: Identifiable {
        let id: String
        let revision: String
        let name: String
        let detail: String
        let linked: Bool
        var editedMs: Int64? = nil
    }

    @State private var refresh = 0
    @State private var displayed: Request?
    @State private var loaded: Request?
    @State private var unsent: [String: String] = [:]
    @State private var failed: Request?
    @State private var rows: [Row] = []
    private struct Selection: Identifiable {
        let id = UUID()
        let key: Request
    }
    @State private var selection: Selection?
    @State private var query = ""
    @State private var selected: Set<String> = []
    @FocusState private var searching: Bool

    private var language: AppLanguage { state.language }

    private var request: Request? {
        guard !CommandLine.arguments.contains("--demo"), !model.isLocked, !model.failed,
              model.listChoices.ready, !model.contactsFailed, !model.preferences.signingOut,
              let session = model.session, case .signedIn(_, _, false, let access, _) = session,
              access != .unconfirmed, model.sync?.lastSynced != nil else { return nil }
        let hiddenBooks = model.listChoices.hidden[.contacts] ?? []
        let hiddenNotebooks = model.listChoices.hidden[.notes] ?? []
        switch source {
        case .note(_, _, let book):
            guard state.area == .notes, !hiddenNotebooks.contains(book),
                  model.notebooks.contains(where: { $0.id == book }) else { return nil }
            if let editor, editor.linkSource != source || editor !== state.activeNote || state.noteInPane == nil {
                return nil
            }
        case .contact(let id, let revision, let book):
            guard state.area == .contacts, !hiddenBooks.contains(book),
                  model.contacts.contains(where: {
                      $0.id == id && $0.revision == revision && $0.bookId == book && !$0.waiting
                  }) else { return nil }
        }
        return Request(owner: ObjectIdentifier(model.preferences), session: session, source: source,
                       contacts: model.contactsGeneration, notes: model.notesGeneration,
                       hiddenBooks: hiddenBooks, hiddenNotebooks: hiddenNotebooks, refresh: refresh,
                       offline: model.sync?.phase == .offline)
    }

    private func inventory(_ key: Request) async throws -> [Row] {
        let links = try await model.client.noteLinks(session: key.session)
        guard !Task.isCancelled, request == key else { throw CancellationError() }
        switch source {
        case .note(let id, _, _):
            let linked = Set(links.filter { $0.noteId == id }.map(\.contactId))
            return model.contacts.compactMap { contact in
                guard !contact.waiting, !key.hiddenBooks.contains(contact.bookId),
                      let book = model.addressBooks.first(where: { $0.id == contact.bookId }) else { return nil }
                let detail = [book.name, contact.email, contact.phone].filter { !$0.isEmpty }.joined(separator: " · ")
                return Row(id: contact.id, revision: contact.revision,
                           name: contact.name.isEmpty ? language.string("links.unnamedContact") : contact.name,
                           detail: detail, linked: linked.contains(contact.id))
            }
        case .contact(let id, _, _):
            let linked = Set(links.filter { $0.contactId == id }.map(\.noteId))
            guard !linked.isEmpty else { return [] }
            let books = try await model.client.notebooks().filter { !key.hiddenNotebooks.contains($0.id) }
            guard !books.isEmpty else { return [] }
            let notes = try await model.client.notes(search: "", notebookIds: books.map(\.id))
            return notes.compactMap { note in
                guard linked.contains(note.id), !note.waiting,
                      let book = books.first(where: { $0.id == note.notebookId }) else { return nil }
                return Row(id: note.id, revision: note.revision, name: note.title, detail: book.name,
                           linked: true, editedMs: note.editedMs)
            }
        }
    }

    private func load(_ key: Request) async {
        guard !Task.isCancelled, request == key else { return }
        // Keep the chips in place through autosave, but never let them authorize a stale action.
        loaded = nil
        failed = nil
        let sameRecord = key.canDisplay(displayed)
        if !sameRecord { rows = [] }
        else { rows.removeAll { !$0.linked } }
        if !sameRecord || displayed?.source != key.source { unsent = [:] }
        displayed = key
        selection = nil
        selected = []
        query = ""
        guard !key.offline else { return }
        do {
            let result = try await inventory(key)
            // Let the loopback UI test inspect the editor between autosave and publication.
            if editor != nil, !rows.isEmpty, CommandLine.arguments.contains("--slow-link-refresh") {
                try await Task.sleep(for: .seconds(4))
            }
            guard !Task.isCancelled, request == key else { return }
            rows = result
            loaded = key
        } catch {
            guard !Task.isCancelled, request == key else { return }
            rows = []
            failed = key
        }
    }

    private func ready(_ key: Request, writing: Bool) -> Bool {
        guard key == request, loaded == key, !key.offline, !state.isSigningInAgain, !state.isAskingToQuit,
              !model.preferences.busy, state.securitySheet == nil,
              state.canLeavePage(model, closing: editor == nil ? nil : state.noteInPane),
              editor?.readyForLinks != false else { return false }
        if !writing { return true }
        guard case .signedIn(_, _, false, .readWrite, _) = key.session,
              let sync = model.sync, sync.phase == .idle, sync.waitingChanges == 0,
              sync.copyState == .kept || sync.copyState == .notKept, model.waiting.isEmpty else { return false }
        return true
    }

    private func pair(_ row: Row) -> NoteContactLink {
        switch source {
        case .note(let id, _, _): NoteContactLink(noteId: id, contactId: row.id)
        case .contact(let id, _, _): NoteContactLink(noteId: row.id, contactId: id)
        }
    }

    private func current(_ key: Request, _ row: Row, writing: Bool) async throws -> Bool {
        let link = pair(row)
        let client = model.client
        guard ready(key, writing: writing), try await client.sessionState() == key.session else { return false }
        let links = try await client.noteLinks(session: key.session)
        guard links.contains(where: { $0.noteId == link.noteId && $0.contactId == link.contactId }) == row.linked,
              ready(key, writing: writing) else { return false }
        let note = try await client.noteDetails(noteId: link.noteId)
        let contact = try await client.contactDetails(contactId: link.contactId)
        guard note.noteId == link.noteId, contact.contactId == link.contactId,
              !key.hiddenNotebooks.contains(note.draft.notebookId),
              !key.hiddenBooks.contains(contact.draft.bookId) else { return false }
        switch source {
        case .note(_, let revision, let book):
            guard note.revision == revision, note.draft.notebookId == book,
                  contact.revision == row.revision else { return false }
        case .contact(_, let revision, let book):
            guard contact.revision == revision, contact.draft.bookId == book,
                  note.revision == row.revision else { return false }
        }
        if writing {
            let sync = try await client.syncStatus()
            guard sync.phase == .idle, sync.waitingChanges == 0, sync.lastSynced != nil,
                  sync.copyState == .kept || sync.copyState == .notKept else { return false }
        }
        return try await client.sessionState() == key.session && ready(key, writing: writing)
    }

    private enum Action { case open, link, unlink }

    private func perform(_ action: Action, _ key: Request, _ choices: [Row]) {
        let writing = action != .open
        guard !state.navigationBlocked, !choices.isEmpty, ready(key, writing: writing),
              choices.allSatisfy({ $0.linked == (action != .link) }) else { return }
        let owner = model.preferences
        state.changingNoteLinks = true
        if action == .link {
            unsent = Dictionary(uniqueKeysWithValues: choices.map { ($0.id, $0.revision) })
        }
        selection = nil
        Task {
            defer {
                refresh += 1
                state.changingNoteLinks = false
            }
            for row in choices {
                guard (try? await current(key, row, writing: writing)) == true,
                      ready(key, writing: writing) else {
                    owner.noteLinkNotice = "links.changed"
                    return
                }
                if action == .open {
                    if source.isNote {
                        state.linkedContact = (key.owner, row.id)
                        state.editor = nil
                        state.area = .contacts
                    } else {
                        state.linkedNote = (key.owner, row.id)
                        state.area = .notes
                    }
                    return
                }
                // A missing acknowledgement must never preselect a submitted change for another attempt.
                if action == .link { unsent.removeValue(forKey: row.id) }
                let result = try? await model.client.setNoteLink(session: key.session, link: pair(row),
                                                                 active: action == .link)
                switch result {
                case .done:
                    if action == .unlink, key.canDisplay(displayed) {
                        rows.removeAll { $0.id == row.id }
                    }
                    continue
                case .conflict: owner.noteLinkNotice = "links.changed"
                case .refused: owner.noteLinkNotice = "links.refused"
                case .unconfirmed, nil: owner.noteLinkNotice = "links.uncertain"
                }
                return
            }
        }
    }

    var body: some View {
        if let key = request { content(key) }
    }

    private func beginPicking(_ key: Request) {
        guard ready(key, writing: true), !state.navigationBlocked else { return }
        query = ""
        selected = Set(rows.filter { !$0.linked && unsent[$0.id] == $0.revision }.map(\.id))
        unsent = [:]
        selection = Selection(key: key)
    }

    private func content(_ key: Request) -> some View {
        let writable = ready(key, writing: true)
        return VStack(alignment: .leading, spacing: 6) {
            if key == failed {
                Text(language.text("links.loadFailed")).paragraph(.sm)
                Button { refresh += 1 } label: { Text(language.text("links.reloadLinks")) }
                    .buttonStyle(WebButton(isSmall: true))
            } else if state.changingNoteLinks {
                ProgressView().controlSize(.small)
            } else {
                let linked = rows.filter(\.linked)
                if source.isNote && editor == nil {
                    Button { beginPicking(key) } label: {
                        HStack(spacing: 6) {
                            Icon(.users, 16)
                            Text(language.text("links.linkContactsItem")).line(.sm, .medium)
                        }.frame(minHeight: 28).focusMark()
                    }
                    .buttonStyle(Bare())
                    .foregroundStyle(Look.primaryText)
                    .accessibilityIdentifier("link-contacts")
                    .disabled(!writable)
                }
                if key.canDisplay(displayed), !linked.isEmpty {
                    let title = language.text(source.isNote ? "links.linkedContacts" : "links.linkedNotes")
                    if source.isNote {
                        ScrollView(.horizontal) {
                            HStack {
                                ForEach(linked) { row in link(key, row, writable) }
                            }
                        }
                        .frame(height: 36)
                        .accessibilityLabel(Text(title))
                    } else {
                        VStack(alignment: .leading, spacing: 6) {
                            HStack {
                                Icon(.stickyNote, 16)
                                Text(title).textCase(.uppercase).line(.xs, .medium)
                            }.foregroundStyle(Look.muted)
                            ForEach(linked) { row in link(key, row, writable) }
                        }
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .padding(14).panel(Look.surface, radius: 8).padding(.top, 20)
                    }
                }
            }
        }
        .task(id: key) { await load(key) }
        .onChange(of: writable, initial: true) { editor?.canLinkContacts = writable }
        .onChange(of: editor?.contactPickerRequests) { beginPicking(key) }
        .onDisappear {
            editor?.canLinkContacts = nil
            displayed = nil
            failed = nil
            unsent = [:]
            loaded = nil
            rows = []
            query = ""
            selected = []
            selection = nil
        }
        .onChange(of: model.sync?.lastSynced) {
            // A private link can change without either endpoint changing.
            if selection == nil && !state.changingNoteLinks { refresh += 1 }
        }
        .sheet(item: $selection) { choice in
            if choice.key == request, loaded == choice.key {
                picker(choice.key)
            }
        }
    }

    private func editedDate(_ milliseconds: Int64) -> String {
        let date = Date(timeIntervalSince1970: Double(milliseconds) / 1000)
        let zone = state.display.clock.timeZone
        let wall = date.addingTimeInterval(Double(zone.secondsFromGMT(for: date)))
        let style = Date.FormatStyle(timeZone: .gmt).year().month(.abbreviated).day()
        return state.display.date(CivilDate(gmt: wall), fallback: wall.formatted(style))
    }

    private func link(_ key: Request, _ row: Row, _ writable: Bool) -> some View {
        HStack(spacing: 4) {
            Button { perform(.open, key, [row]) } label: {
                VStack(alignment: .leading, spacing: 2) {
                    Text(verbatim: row.name).line(.sm, .medium).lineLimit(1).foregroundStyle(Look.primaryText)
                    if let ms = row.editedMs {
                        Text(language.text("Edited \(editedDate(ms))")).line(.xs).foregroundStyle(Look.muted)
                    }
                }
                .padding(.vertical, 4)
                // The center of a two-line link can fall between its two text views.
                .contentShape(.rect)
                .focusMark()
            }
            .buttonStyle(Bare())
            .accessibilityLabel(Text(verbatim: row.name))
            .accessibilityIdentifier(source.isNote ? "linked-contact" : "linked-note")
            .accessibilityValue(Text(verbatim: row.detail))
            .help(row.detail)
            .disabled(!ready(key, writing: false))
            IconButton(icon: .x, name: language.text("Remove link to \(row.name)"), kind: .quiet, size: 14, box: 28) {
                perform(.unlink, key, [row])
            }
            .accessibilityIdentifier("remove-note-link")
            .disabled(!writable)
        }
        .padding(.leading, 10).padding(.trailing, 2)
        .panel(Look.background, radius: 8)
    }

    private func picker(_ key: Request) -> some View {
        let choices = rows.filter { !$0.linked }
        let term = query.trimmingCharacters(in: .whitespacesAndNewlines)
        let filtered = choices.filter {
            term.isEmpty || $0.name.localizedStandardContains(term) || $0.detail.localizedStandardContains(term)
        }
        let chosen = choices.filter { selected.contains($0.id) }
        return VStack(alignment: .leading, spacing: 12) {
            Text(language.text("links.linkContacts")).line(.lg, .semibold)
            Text(language.text("links.privateLinks")).paragraph(.sm).foregroundStyle(Look.muted)
            TextField(String(localized: language.text("links.searchContacts")), text: $query)
                .textFieldStyle(.plain)
                .focused($searching).field(isFocused: searching)
                .accessibilityIdentifier("link-search")
                .onAppear { searching = true }
            ScrollView {
                LazyVStack(alignment: .leading, spacing: 6) {
                    if filtered.isEmpty {
                        Text(language.text(choices.isEmpty ? "links.noContacts" : "links.noMatches")).paragraph(.sm)
                    }
                    ForEach(filtered) { row in
                        Toggle(isOn: Binding(get: { selected.contains(row.id) }, set: { on in
                            if on { selected.insert(row.id) } else { selected.remove(row.id) }
                        })) {
                            VStack(alignment: .leading, spacing: 2) {
                                Text(verbatim: row.name).line(.sm, .medium)
                                Text(verbatim: row.detail).line(.xs).foregroundStyle(Look.muted)
                            }.frame(maxWidth: .infinity, alignment: .leading)
                        }
                        .toggleStyle(WebCheckbox())
                        .accessibilityLabel(Text(verbatim: row.name))
                        .accessibilityHint(Text(verbatim: row.detail))
                        .padding(6)
                    }
                }
            }
            HStack {
                Spacer()
                Button { selection = nil } label: { Text(language.text("links.cancel")) }
                    .keyboardShortcut(.cancelAction).buttonStyle(WebButton())
                Button { perform(.link, key, chosen) } label: {
                    Text(language.text(chosen.count == 1 ? "Link 1 contact" : "Link \(chosen.count) contacts"))
                }
                .buttonStyle(WebButton(kind: .main))
                .accessibilityIdentifier("confirm-links")
                .disabled(chosen.isEmpty || !ready(key, writing: true) || state.navigationBlocked)
            }
        }
        .padding(24).frame(width: 480, height: 440).background(Look.background)
    }
}

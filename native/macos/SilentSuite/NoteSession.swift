// SPDX-License-Identifier: AGPL-3.0-only
import SwiftUI

/// The editor outlives refreshes of the list. Only a response to this editor's
/// own save can advance its revision. Sync never replaces text being typed.
@MainActor @Observable
final class NoteSession {
    let model: AppModel
    let account: AppModel.Account?
    let books: [ItemList]
    @ObservationIgnored private weak var window: WindowState?
    private let owner: AccountPreferences
    private let session: SessionState?
    private let stored: Bool
    private(set) var moving = false
    private(set) var moveError: String?
    // Selecting a notebook never changes the draft used by autosave.
    private(set) var moveTarget: ItemList?
    private(set) var moveBooks: [ItemList] = []
    private var checked: MoveRequest?
    var draft: NoteDraft
    private var saved: NoteDraft
    private(set) var id: String?
    private var revision: String?
    private var keptID: String?
    private(set) var conflict = false
    private(set) var queued = false
    private(set) var problem: String?
    private(set) var blocked = false
    private(set) var deleting = false
    private(set) var deleted = false
    private var pending: Task<Void, Never>?

    init(model: AppModel, state: WindowState, target: EditorTarget) {
        self.model = model
        window = state
        account = model.account
        owner = model.preferences
        session = model.session
        if case .note = target { stored = true } else { stored = false }
        let lists = state.writableNotebooks(model)
        if case .newNote(let id, true) = target { books = lists.filter { $0.id == id } }
        else { books = lists }
        let initial: NoteDraft
        switch target {
        case .newNote(let requested, _):
            // A disappearing destination must not redirect a new draft to the default notebook.
            initial = NoteDraft(notebookId: requested, title: "", text: "")
            if !lists.contains(where: { $0.id == requested }) {
                blocked = true
                problem = String(localized: "This notebook is no longer available.")
            }
        case .note(let note):
            initial = note.draft
            id = note.noteId
            revision = note.revision
            blocked = !note.canWrite
        case .kept(let change, _):
            guard case .forNote(let noteID, _, let stored?) = change.content else {
                preconditionFailure("Expected a kept note")
            }
            initial = stored
            id = noteID
            keptID = change.changeId
            conflict = true
        default:
            preconditionFailure("Expected a note editor target")
        }
        draft = initial
        saved = initial
    }

    var busy: Bool { pending != nil || deleting || moving }
    var changed: Bool {
        if id == nil && !conflict && draft.title.isEmpty && draft.text.isEmpty { return false }
        return draft != saved
    }
    var canPreview: Bool { owner === model.preferences && account == model.account && !model.isLocked }
    var canWrite: Bool {
        !blocked && !deleted && account == model.account && model.allowsNoteWrites && !model.hasEnded
    }

    // The editor menu is separate from the link rows and picker.
    var canLinkContacts: Bool?
    var contactPickerRequests = 0

    var linkSource: NoteLinks.Source? {
        guard stored, canPreview, session == model.session, let id, let revision,
              keptID == nil, !queued, !deleted, !conflict, !blocked else { return nil }
        return .note(id: id, revision: revision, notebook: saved.notebookId)
    }

    var readyForLinks: Bool {
        !busy && !changed && problem == nil && moveTarget == nil && linkSource != nil
    }

    func invalidate() {
        blocked = true
    }

    func edited() {
        if !blocked { problem = nil }
        if !moving { moveError = nil }
    }

    /// Wait for the earlier write before taking another snapshot. Cancelling a
    /// debounce timer must never cancel an already submitted create.
    func flush(copy: Bool = false) async {
        guard !moving else { return }
        await write(copy: copy)
    }

    private func write(copy: Bool, forMove: Bool = false) async {
        if let pending {
            if copy { return }
            await pending.value
            if problem != nil { return }
        }
        guard !Task.isCancelled, moving == forMove, pending == nil, !deleting, canWrite,
              conflict == copy, changed || copy else { return }
        let snapshot = draft
        let task = Task {
            defer { pending = nil }
            guard canWrite, !forMove || eligible else { return }
            problem = nil
            var sent = snapshot
            if sent.title.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty { sent.title = "Untitled" }
            let suffix = " (conflicted copy)"
            if copy && !sent.title.hasSuffix(suffix) { sent.title += suffix }
            do {
                let response: NoteSave
                if copy || id == nil {
                    response = try await model.client.createNote(draft: sent, replaces: copy ? keptID : nil)
                } else if let id, let revision {
                    response = try await model.client.updateNote(noteId: id, revision: revision, draft: sent, replaces: nil)
                } else {
                    conflict = true
                    return
                }
                if CommandLine.arguments.contains("--demo") && CommandLine.arguments.contains("--slow-note-response") {
                    try? await Task.sleep(for: .seconds(3))
                }
                guard !blocked, account == model.account else { return }
                switch response.result {
                case .saved, .waiting:
                    if (id == nil || copy), let window, window.activeNote === self, owner === model.preferences {
                        window.revealNote(in: sent.notebookId, clearSearch: !copy)
                    }
                    if case .waiting = response.result { queued = true } else { queued = false }
                    conflict = false
                    keptID = nil
                    saved = sent
                    if draft.title == snapshot.title { draft.title = sent.title }
                    guard let current = response.current else {
                        // Retrying a successful create without its ID would duplicate it.
                        blocked = true
                        problem = String(localized: "Saved, but the revision is unavailable. Copy any further edits before closing.")
                        return
                    }
                    id = current.noteId
                    revision = current.revision
                    blocked = !current.canWrite
                    if blocked { problem = String(localized: "This notebook is read-only.") }
                case .conflict: conflict = true
                case .refused(let reason, _): problem = message(for: reason)
                }
            } catch CoreError.NotFound {
                if id != nil && !copy {
                    conflict = true
                } else {
                    problem = message(for: CoreError.NotFound)
                }
            } catch CoreError.SessionEnded {
                // Keep the draft and let the user sign back in.
            } catch {
                problem = message(for: error)
            }
        }
        pending = task
        await task.value
    }

    func delete() async {
        guard !busy, canWrite, !conflict, let id, let revision else { return }
        deleting = true
        defer { deleting = false }
        do {
            switch try await model.client.deleteNote(noteId: id, revision: revision, replaces: nil) {
            case .saved, .waiting: deleted = true
            case .conflict: conflict = true
            case .refused(let reason, _): problem = message(for: reason)
            }
        } catch {
            problem = message(for: error)
        }
    }
}

extension NoteSession {
    struct MoveRequest: Equatable {
        let books: [ItemList]
        let generation: Int
        let source: String
    }

    // Same remembered, idle own-server requirement as imports. A notebook
    // filter narrows the browser, but does not hide other move destinations.
    private var eligible: Bool {
        stored && canWrite && !conflict && !queued && !deleting && keptID == nil &&
            owner === model.preferences && model.session == session && model.canImportFiles &&
            model.importID == nil && model.sync?.waitingChanges == 0 && model.waiting.isEmpty
    }

    var moveRequest: MoveRequest? {
        guard eligible, !moving else { return nil }
        let visible = model.notebooks.filter {
            $0.canWrite && model.listChoices.hidden[.notes]?.contains($0.id) != true
        }
        guard visible.count > 1, visible.contains(where: { $0.id == saved.notebookId }) else { return nil }
        return MoveRequest(books: visible, generation: model.notesGeneration, source: saved.notebookId)
    }

    // A note save changes the generation even when the visible notebooks are identical.
    // Keep an open popup mounted during that check. Only the fresh result can authorize Move.
    var canChooseNotebook: Bool {
        guard let request = moveRequest, let checked else { return false }
        return checked.source == request.source && checked.books == request.books && moveBooks.count > 1
    }

    var offersMove: Bool {
        guard let request = moveRequest else { return false }
        return checked == request && moveBooks.count > 1
    }

    func chooseNotebook(_ id: String?) {
        guard !moving else { return }
        moveTarget = canChooseNotebook ? moveBooks.first { $0.id == id && $0.id != saved.notebookId } : nil
        moveError = nil
    }

    func loadMoveBooks() async {
        guard !moving else { return }
        guard let request = moveRequest else {
            checked = nil
            moveBooks = []
            moveTarget = nil
            return
        }
        var allowed: [ItemList] = []
        for book in request.books {
            guard !Task.isCancelled, moveRequest == request else { return }
            if let info = try? await model.client.listControls(id: book.id), info.canEdit, info.deleteBlock == nil {
                allowed.append(book)
            }
        }
        guard !Task.isCancelled, moveRequest == request else { return }
        moveBooks = allowed.contains(where: { $0.id == request.source }) ? allowed : []
        if let moveTarget, !moveBooks.contains(moveTarget) { self.moveTarget = nil }
        checked = request
    }

    private func current(_ window: WindowState, source: ItemList, destination: ItemList) -> Bool {
        guard eligible, window.activeNote === self, window.noteInPane != nil, !window.isAskingToQuit,
              !window.isSigningInAgain, moveTarget == destination, source.id != destination.id,
              saved.notebookId == source.id, draft.notebookId == source.id else { return false }
        return [source, destination].allSatisfy {
            model.notebooks.contains($0) && model.listChoices.hidden[.notes]?.contains($0.id) != true
        }
    }

    /// Keep the editor on the original until the core confirms a move. A true
    /// return closes it when neither another save nor another move is safe.
    func move(in window: WindowState) async -> Bool {
        guard offersMove, !moving, let id, let session, let destination = moveTarget,
              let source = moveBooks.first(where: { $0.id == saved.notebookId }),
              current(window, source: source, destination: destination) else { return false }
        moving = true
        moveError = nil
        defer {
            moveTarget = nil
            moving = false
        }
        let client = model.client
        let unavailable = String(localized: "Couldn’t move the note. Sync and review both notebooks.")
        let stale = String(localized: "This note changed elsewhere. Review the latest version before moving it.")
        do {
            // A running autosave owns its revision until its reply. Do not retry
            // a failed save, and never write text to the proposed destination.
            if let pending { await pending.value }
            guard problem == nil, try await client.sessionState() == session,
                  current(window, source: source, destination: destination) else {
                moveError = unavailable
                return false
            }
            if changed { await write(copy: false, forMove: true) }
            guard !changed, problem == nil, self.id == id, let revision,
                  current(window, source: source, destination: destination) else {
                moveError = unavailable
                return false
            }

            let books = try await client.notebooks()
            for book in [source, destination] {
                let info = try await client.listControls(id: book.id)
                guard books.contains(book), info.canEdit, info.deleteBlock == nil else {
                    moveError = unavailable
                    return false
                }
            }
            let opened = try await client.noteDetails(noteId: id)
            guard opened.canWrite, opened.noteId == id, opened.revision == revision,
                  opened.draft == saved else {
                moveError = stale
                return false
            }
            let sync = try await client.syncStatus()
            guard sync.phase == .idle, sync.waitingChanges == 0,
                  sync.copyState == .kept || sync.copyState == .notKept,
                  try await client.sessionState() == session, self.revision == revision,
                  !changed, current(window, source: source, destination: destination) else {
                moveError = unavailable
                return false
            }
            let result = try await client.moveNote(noteId: id, revision: revision, notebookId: destination.id)
            // Autosave may have finished before confirmation. Exercise the busy state on the move itself.
            if CommandLine.arguments.contains("--demo") && CommandLine.arguments.contains("--slow-note-response") {
                try? await Task.sleep(for: .seconds(3))
            }
            switch result.outcome {
            case .conflict:
                moveError = stale
                return false
            case .refused(let reason):
                moveError = String(localized: "\(message(for: reason)) Sync and review both notebooks.")
                return false
            case .copyPending:
                owner.noteMoveNotice = String(localized: "The original note stays. A copy may still arrive. Check both notebooks after sync. Don’t repeat the move.")
            case .removalPending:
                owner.noteMoveNotice = String(localized: "The note was copied. Removing the original is pending. Check both notebooks after sync. Don’t repeat the move.")
            case .checkBoth:
                owner.noteMoveNotice = String(localized: "The note was copied. Removal of the original is uncertain. Check both notebooks after sync. Don’t repeat the move.")
            case .saved(let newID):
                if !result.linksConfirmed {
                    owner.noteMoveNotice = window.language.string("links.moved")
                }
                guard let moved = try? await client.noteDetails(noteId: newID),
                      moved.noteId == newID, moved.draft.notebookId == destination.id, moved.canWrite,
                      owner === model.preferences, model.session == session, !model.isLocked,
                      window.activeNote === self, !blocked else {
                    if result.linksConfirmed {
                        owner.noteMoveNotice = String(localized: "The note moved. Sync and reopen it in the new notebook.")
                    }
                    return true
                }
                self.id = moved.noteId
                self.revision = moved.revision
                saved = moved.draft
                draft = moved.draft
                window.revealNote(in: destination.id)
                window.editor = .note(moved)
                return false
            }
            if !result.linksConfirmed { owner.noteLinkNotice = "links.partial" }
            return true
        } catch {
            moveError = unavailable
            return false
        }
    }
}

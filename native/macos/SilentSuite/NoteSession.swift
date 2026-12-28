// SPDX-License-Identifier: AGPL-3.0-only
import SwiftUI

/// The editor outlives refreshes of the list. Only a response to this editor's
/// own save can advance its revision. Sync never replaces text being typed.
@MainActor @Observable
final class NoteSession {
    let model: AppModel
    let account: AppModel.Account?
    let books: [ItemList]
    var expanded = false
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
        account = model.account
        let lists = state.writableNotebooks(model)
        books = lists
        let initial: NoteDraft
        switch target {
        case .newNote(let requested?):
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
            let preferred = lists.first { $0.id == model.listChoices.defaults[.notes] }
            initial = NoteDraft(notebookId: preferred?.id ?? lists.first?.id ?? "", title: "", text: "")
            blocked = lists.isEmpty
        }
        draft = initial
        saved = initial
    }

    var busy: Bool { pending != nil || deleting }
    var changed: Bool {
        if id == nil && !conflict && draft.title.isEmpty && draft.text.isEmpty { return false }
        return draft != saved
    }
    var canWrite: Bool {
        !blocked && !deleted && account == model.account && model.allowsNoteWrites && !model.hasEnded
    }

    func invalidate() {
        blocked = true
    }

    func edited() {
        if !blocked { problem = nil }
    }

    /// Wait for the earlier write before taking another snapshot. Cancelling a
    /// debounce timer must never cancel an already submitted create.
    func flush(copy: Bool = false) async {
        if let pending {
            if copy { return }
            await pending.value
            if problem != nil { return }
        }
        guard !Task.isCancelled, !busy, canWrite, conflict == copy, changed || copy else { return }
        let snapshot = draft
        let task = Task {
            defer { pending = nil }
            guard canWrite else { return }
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

// SPDX-License-Identifier: AGPL-3.0-only
import SwiftUI

struct NoteEditor: View {
    let state: WindowState
    @State private var note: NoteSession
    @State private var signingIn = false
    @State private var discard = false
    @State private var deleting = false
    @State private var leaving = false
    @FocusState private var focus: Field?
    @Environment(\.dismiss) private var dismiss
    private enum Field { case title, body }

    init(model: AppModel, state: WindowState, target: EditorTarget) {
        self.state = state
        _note = State(initialValue: NoteSession(model: model, state: state, target: target))
    }

    private var covered: Bool { signingIn || discard || deleting || state.isAskingToQuit || leaving }

    var body: some View {
        @Bindable var session = note
        VStack(alignment: .leading, spacing: 12) {
            HStack {
                if note.id == nil && !note.conflict && note.books.count > 1 {
                    Picker("Notebook", selection: $session.draft.notebookId) {
                        ForEach(note.books, id: \.id) { Text($0.name).tag($0.id) }
                    }
                    .disabled(note.busy)
                    .frame(maxWidth: 250)
                } else if let book = note.books.first(where: { $0.id == note.draft.notebookId }) {
                    Text(book.name).line(.sm, .medium)
                }
                Spacer()
                status.line(.xs).foregroundStyle(Look.muted)
            }
            Group {
                TextField("Note title", text: $session.draft.title)
                    .textFieldStyle(.plain)
                    .font(.title3.weight(.semibold))
                    .accessibilityIdentifier("title")
                    .focused($focus, equals: .title)
                    .onSubmit { focus = .body }
                TextEditor(text: $session.draft.text)
                    .focused($focus, equals: .body)
                    .accessibilityLabel("Note text")
                    .accessibilityIdentifier("note-body")
                    .scrollContentBackground(.hidden)
                    .inter(.sm)
                    .padding(12)
                    .panel(Look.surface, radius: 6)
            }
            .disabled(note.deleting || leaving)
            if note.model.hasEnded {
                HStack {
                    Text("Your session has ended.")
                    Spacer()
                    Button("Sign In") { signingIn = true }
                }
            }
            if note.conflict {
                Text("This note changed elsewhere. Your text is still here and won’t overwrite the other version.")
                    .fixedSize(horizontal: false, vertical: true)
                    .accessibilityIdentifier("note-conflict")
                Button("Save as a copy") { Task { await note.flush(copy: true) } }
                    .disabled(!note.canWrite || note.busy || covered)
            }
            if let problem = note.problem {
                Text(problem).foregroundStyle(Look.dangerText)
                    .fixedSize(horizontal: false, vertical: true)
                    .accessibilityIdentifier("problem")
            }
            buttons
        }
        .padding(16)
        .frame(width: 580, height: 440)
        .background(Look.background)
        .interactiveDismissDisabled()
        .onAppear {
            state.activeNote = note
            focus = note.id == nil ? .title : .body
        }
        .onDisappear {
            if state.activeNote === note {
                note.invalidate()
                state.activeNote = nil
            }
        }
        .onChange(of: note.draft) { note.edited() }
        .task(id: note.changed ? note.draft : nil) {
            guard note.changed, !note.conflict else { return }
            do { try await Task.sleep(for: .milliseconds(1500)) } catch { return }
            if !covered && note.problem == nil { await note.flush() }
        }
        .onReceive(NotificationCenter.default.publisher(for: NSApplication.didResignActiveNotification)) { _ in
            if !covered && note.problem == nil { Task { await note.flush() } }
        }
        .sheet(isPresented: $signingIn) {
            SignInView(client: note.model.client, session: note.model.session, editing: true,
                       isCovered: state.isAskingToQuit) { signingIn = false }
        }
        .confirmationDialog("Discard unsaved edits?", isPresented: $discard) {
            Button("Discard Changes", role: .destructive) {
                note.invalidate()
                dismiss()
            }
        }
        .confirmationDialog("Delete this note and its edits?", isPresented: $deleting) {
            Button("Delete Note", role: .destructive) {
                Task {
                    await note.delete()
                    if note.deleted { dismiss() }
                }
            }
        }
    }

    @ViewBuilder private var status: some View {
        if note.busy { Text("Saving…") }
        else if note.conflict || note.problem != nil { Text("Not saved") }
        else if note.changed { Text("Unsaved changes") }
        else if note.queued { Text("Saved on this device. Waiting for a connection.") }
        else if note.id != nil { Text("Saved") }
    }

    private var buttons: some View {
        HStack {
            if note.id != nil && !note.conflict {
                Button("Delete", role: .destructive) { deleting = true }
                    .buttonStyle(WebButton(kind: .danger))
                    .disabled(!note.canWrite || note.busy)
            }
            Spacer()
            if note.changed && (note.problem != nil || note.conflict || !note.canWrite) {
                Button("Discard…") { discard = true }.disabled(note.busy)
            }
            Button("Save") { Task { await note.flush() } }
                .keyboardShortcut("s", modifiers: .command)
                .disabled(!note.canWrite || note.busy || !note.changed || note.conflict)
            Button("Done") {
                leaving = true
                Task {
                    await note.flush()
                    if !note.changed && !note.busy { dismiss() }
                    leaving = false
                }
            }
            .buttonStyle(WebButton(kind: .main))
            .keyboardShortcut(.cancelAction)
            .disabled(note.deleting)
        }
        .disabled(covered)
    }
}

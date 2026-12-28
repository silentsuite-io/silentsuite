// SPDX-License-Identifier: AGPL-3.0-only
import SwiftUI

struct NoteEditor: View {
    let state: WindowState
    let inline: Bool
    @State private var note: NoteSession
    @State private var signingIn = false
    @State private var discard = false
    @State private var deleting = false
    @State private var leaving = false
    @FocusState private var focus: Field?
    @Environment(\.dismiss) private var dismiss
    private enum Field { case title, body }

    init(model: AppModel, state: WindowState, target: EditorTarget, inline: Bool = false) {
        self.inline = inline
        self.state = state
        _note = State(initialValue: NoteSession(model: model, state: state, target: target))
    }

    private var covered: Bool { signingIn || discard || deleting || state.isAskingToQuit || leaving }

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            if note.model.isLocked {
                Spacer()
                Text("Connect to the internet to see your data.")
                Button("Try Again") { Task { try? await note.model.client.syncNow() } }
                Spacer()
            } else {
                fields
            }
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
            if !inline || note.model.isLocked { buttons }
        }
        .padding(inline ? 0 : 16)
        .frame(width: inline ? nil : 580, height: inline ? nil : 440)
        .frame(maxWidth: inline ? .infinity : nil, maxHeight: inline ? .infinity : nil, alignment: .topLeading)
        .background(Look.background)
        .interactiveDismissDisabled(!inline)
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
                closeEditor()
            }
        }
        .confirmationDialog("Delete this note and its edits?", isPresented: $deleting) {
            Button("Delete Note", role: .destructive) {
                Task {
                    await note.delete()
                    if note.deleted { closeEditor() }
                }
            }
        }
    }

    private func closeEditor() {
        guard state.activeNote === note else { return }
        if inline { state.editor = nil } else { dismiss() }
    }

    @ViewBuilder private var fields: some View {
        @Bindable var session = note
        HStack {
            if note.id == nil && !note.conflict && note.books.count > 1 {
                Picker("Notebook", selection: $session.draft.notebookId) {
                    ForEach(note.books, id: \.id) { Text($0.name).tag($0.id) }
                }
                .disabled(note.busy)
                .frame(maxWidth: 250)
            } else if let book = note.books.first(where: { $0.id == note.draft.notebookId }) {
                if inline {
                    Circle().fill(Color(hex: book.color)).frame(width: 10, height: 10)
                    Text(book.name).line(.xs, .medium).padding(10).panel(Look.surface, radius: 6)
                } else {
                    Text(book.name).line(.sm, .medium)
                }
            }
            Spacer()
            status.line(.xs).foregroundStyle(Look.muted)
            if inline { buttons }
        }
        .frame(height: inline ? 40 : nil)
        Group {
            TextField("Note title", text: $session.draft.title)
                .textFieldStyle(.plain)
                .font(inline ? Inter.font(18, .semibold) : .title3.weight(.semibold))
                .padding(.bottom, inline ? 10 : 0)
                .overlay(alignment: .bottom) { if inline { Look.border.frame(height: 1) } }
                .accessibilityIdentifier("title")
                .focused($focus, equals: .title)
                .onSubmit { focus = .body }
            TextEditor(text: $session.draft.text)
                .focused($focus, equals: .body)
                .accessibilityLabel("Note text")
                .accessibilityIdentifier("note-body")
                .scrollContentBackground(.hidden)
                .inter(inline ? .px15 : .sm)
                .lineSpacing(inline ? 5 : 0)
                .padding(inline ? 8 : 12)
                .panel(Look.surface, radius: 6)
                .padding(.top, inline ? 4 : 0)
        }
        .disabled(note.deleting || leaving)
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
                if inline {
                    IconButton(icon: .trash2, name: "Delete", kind: .quiet) { deleting = true }
                        .disabled(!note.canWrite || note.busy)
                } else {
                    Button("Delete", role: .destructive) { deleting = true }
                        .buttonStyle(WebButton(kind: .danger))
                        .disabled(!note.canWrite || note.busy)
                }
            }
            if !inline { Spacer() }
            if note.changed && (note.problem != nil || note.conflict || !note.canWrite) {
                Button("Discard…") { discard = true }.disabled(note.busy)
            }
            Button("Save") { Task { await note.flush() } }
                .keyboardShortcut("s", modifiers: .command)
                .disabled(!note.canWrite || note.busy || !note.changed || note.conflict)
            Button("Done") {
                guard !covered, !note.deleting else { return }
                leaving = true
                Task {
                    await note.flush()
                    if !note.changed && !note.busy { closeEditor() }
                    leaving = false
                }
            }
            .buttonStyle(WebButton(kind: inline ? .outline : .main))
            .keyboardShortcut(.cancelAction)
            .disabled(note.deleting)
        }
        .disabled(covered)
    }
}

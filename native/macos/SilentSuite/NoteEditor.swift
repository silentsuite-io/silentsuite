// SPDX-License-Identifier: AGPL-3.0-only
import SwiftUI

struct NoteEditor: View {
    let state: WindowState
    let inline: Bool
    @State private var note: NoteSession
    @State private var preview = false
    @State private var signingIn = false
    @State private var discard = false
    @State private var deleting = false
    @State private var leaving = false
    @FocusState private var focus: Field?
    @Environment(\.dismiss) private var dismiss
    @State private var refocusNotebook = false
    private enum Field { case title, body, notebook, move }

    init(model: AppModel, state: WindowState, target: EditorTarget, inline: Bool = false) {
        self.inline = inline
        self.state = state
        _note = State(initialValue: NoteSession(model: model, state: state, target: target))
    }

    private var covered: Bool { signingIn || discard || deleting || state.isAskingToQuit || leaving || note.moving }

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            if note.model.isLocked {
                Spacer()
                Text("Connect to the internet to see your data.")
                Button("Try Again") { Task { try? await note.model.client.syncNow() } }
                    .disabled(note.moving)
                Spacer()
            } else {
                fields
            }
            if note.model.hasEnded {
                HStack {
                    Text("Your session has ended.")
                    Spacer()
                    Button("Sign In") { signingIn = true }.disabled(note.moving)
                }
            }
            if note.conflict {
                Text("This note changed elsewhere. Your text is still here and won’t overwrite the other version.")
                    .fixedSize(horizontal: false, vertical: true)
                    .accessibilityIdentifier("note-conflict")
                Button("Save as a copy") { Task { await note.flush(copy: true) } }
                    .disabled(!note.canWrite || note.busy || covered)
            }
            if let error = note.moveError, !note.model.isLocked {
                Text(error).foregroundStyle(Look.dangerText)
                    .fixedSize(horizontal: false, vertical: true)
                    .accessibilityIdentifier("note-move-error")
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
        .task(id: note.moveRequest) {
            guard inline else { return }
            await note.loadMoveBooks()
            if !Task.isCancelled, refocusNotebook && note.offersMove {
                refocusNotebook = false
                focus = .notebook
            }
        }
        .onChange(of: focus) {
            if focus == .title || focus == .body {
                refocusNotebook = false
            }
        }
        .onChange(of: note.draft) { note.edited() }
        // Resume the debounce if a move stopped before it could flush the original.
        .task(id: note.changed && !note.moving ? note.draft : nil) {
            guard note.changed, !note.moving, !note.conflict else { return }
            do { try await Task.sleep(for: .milliseconds(1500)) } catch { return }
            if !covered && note.problem == nil { await note.flush() }
        }
        .onReceive(NotificationCenter.default.publisher(for: NSApplication.didResignActiveNotification)) { _ in
            if !covered && note.problem == nil { Task { await note.flush() } }
        }
        .sheet(isPresented: $signingIn) {
            SignInView(model: note.model, state: state, editing: true,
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
                    guard state.activeNote === note, !state.isAskingToQuit else { return }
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
        NoteToolbar {
            if inline && note.canChooseNotebook {
                movePicker
            } else if note.id == nil && !note.conflict && note.books.count > 1 {
                Picker("Notebook", selection: $session.draft.notebookId) {
                    ForEach(note.books, id: \.id) { Text($0.name).tag($0.id) }
                }
                .pickerStyle(.menu)
                .accessibilityIdentifier("note-notebook")
                .disabled(note.busy || !note.canWrite)
                // The 548-point sheet also needs the status (128), actions (176) and gaps (12).
                .frame(maxWidth: 232)
            } else if let book = note.model.notebooks.first(where: { $0.id == note.draft.notebookId })
                        ?? note.books.first(where: { $0.id == note.draft.notebookId }) {
                NoteBookLabel(book: book)
            }
            if !note.queued {
                // Reserve "Unsaved changes" before the first keystroke and throughout autosave.
                status.line(.xs).foregroundStyle(Look.muted)
                    .frame(width: 128, alignment: .leading)
            }
        } actions: {
            if inline { buttons }
            NotePreviewButton(active: preview) {
                preview.toggle()
                focus = preview ? nil : .body
            }
            .disabled(covered || note.deleting)
            if inline { actions }
        }
        if inline, let source = note.linkSource {
            NoteLinks(model: note.model, state: state, source: source, editor: note)
                .disabled(covered)
        }
        if note.queued { status.paragraph(.xs).foregroundStyle(Look.muted) }
        if inline && note.canChooseNotebook, let destination = note.moveTarget {
            HStack {
                Text("Move to “\(destination.name)”?").paragraph(.sm)
                Spacer()
                Button("Cancel move") {
                    note.chooseNotebook(nil)
                    focus = .notebook
                }
                .keyboardShortcut(.cancelAction)
                Button("Move", action: move)
                    .buttonStyle(WebButton(kind: .main))
                    .focused($focus, equals: .move)
                    .accessibilityIdentifier("move-note")
                    .disabled(!note.offersMove)
                    .onKeyPress(.return) { move(); return .handled }
            }
            .disabled(covered)
        }
        if inline && canDiscard {
            Button("Discard…") { discard = true }.disabled(note.busy || covered)
        }
        Group {
            TextField("Note title", text: $session.draft.title)
                .textFieldStyle(.plain)
                .modifier(NoteTitleRow(inline: inline))
                .accessibilityIdentifier("title")
                .focused($focus, equals: .title)
                .onSubmit { preview = false; focus = .body }
            TextEditor(text: $session.draft.text)
                .focused($focus, equals: .body)
                .accessibilityLabel("Note text")
                .accessibilityIdentifier("note-body")
                .background {
                    MarkdownTyping(focused: focus == .body)
                        .frame(maxWidth: .infinity, maxHeight: .infinity)
                        .allowsHitTesting(false)
                }
                .scrollContentBackground(.hidden)
                .inter(inline ? .px15 : .sm)
                .lineSpacing(inline ? 5 : 0)
                .padding(.horizontal, inline ? 8 : 12)
                .padding(.vertical, inline ? 13 : 12)
                .panel(Look.surface, radius: 6)
                // Keep the text view mounted so toggling Preview preserves its undo stack.
                .opacity(preview ? 0 : 1)
                .disabled(preview)
                .accessibilityHidden(preview)
                .overlay {
                    if preview, note.canPreview {
                        NoteReading(model: note.model, noteID: note.id, text: note.draft.text, source: false)
                    }
                }
                .padding(.top, inline ? 4 : 0)
        }
        .disabled(note.deleting || leaving || note.moving)
    }

    private var movePicker: some View {
        let source = note.draft.notebookId
        let book = note.moveTarget ?? note.moveBooks.first { $0.id == source }
        let selection = Binding(get: { note.moveTarget?.id ?? source }, set: { note.chooseNotebook($0) })
        return HStack(spacing: 6) {
            if let book { Circle().fill(Color(hex: book.color)).frame(width: 10, height: 10) }
            Picker("Notebook", selection: selection) {
                ForEach(note.moveBooks, id: \.id) { Text(verbatim: $0.name).tag($0.id) }
            }
            .labelsHidden()
            .pickerStyle(.menu)
            .controlSize(.large)
            .focused($focus, equals: .notebook)
            .frame(width: 141, height: 40)
            .contentShape(.rect)
            .clipShape(.rect(cornerRadius: 6))
            .overlay {
                // Keep the native popup and its keyboard and VoiceOver behavior.
                if let book {
                    NotebookFace(name: book.name, selectable: true)
                        .allowsHitTesting(false)
                        .accessibilityHidden(true)
                }
            }
            .focusMark(focused: focus == .notebook)
            .help(book?.name ?? "Notebook")
            .accessibilityIdentifier("move-notebook")
            .accessibilityHint("Choose a notebook, then press Move to confirm.")
            .opacity(covered ? 0.5 : 1)
            .disabled(covered)
        }
    }

    private func move() {
        guard !covered, note.offersMove, note.moveTarget != nil else { return }
        Task {
            guard !covered, state.activeNote === note else { return }
            refocusNotebook = true
            if await note.move(in: state), state.activeNote === note { closeEditor() }
        }
    }

    @ViewBuilder private var status: some View {
        if note.moving { Text("Moving…") }
        else if note.busy { Text("Saving…") }
        else if note.conflict || note.problem != nil { Text("Not saved") }
        else if note.changed { Text("Unsaved changes") }
        else if note.queued { Text("Saved on this device. Waiting for a connection.") }
        else if note.id != nil { Text("Saved") }
        else { Text(verbatim: "").hidden() }
    }

    private var canDiscard: Bool {
        note.changed && (note.problem != nil || note.conflict || !note.canWrite)
    }

    private var canSave: Bool {
        note.canWrite && !note.busy && note.changed && !note.conflict && !covered
    }

    private func save() {
        Task {
            guard state.activeNote === note, canSave else { return }
            await note.flush()
        }
    }

    private var actions: some View {
        MenuButton(name: "Note actions", width: 240) {
            var items: [WebMenu.Item] = []
            items.append(.init(icon: .eye, title: preview ? "Edit text" : "Show preview") {
                guard state.activeNote === note, !covered, !note.deleting else { return }
                preview.toggle()
                focus = preview ? nil : .body
            })
            if let canLink = note.canLinkContacts {
                items.append(.init(icon: .users, title: state.language.text("links.linkContactsItem"), isOn: canLink) {
                    guard state.activeNote === note, !covered, note.canLinkContacts == true else { return }
                    note.contactPickerRequests += 1
                })
            }
            items.append(.init(icon: .check, title: "Save note", isOn: canSave, action: save))
            if note.id != nil && !note.conflict {
                items.append(.init(icon: .trash2, title: "Delete note…", kind: .danger,
                                   isOn: note.canWrite && !note.busy) {
                    guard state.activeNote === note, !covered, note.canWrite,
                          !note.busy, !note.conflict else { return }
                    deleting = true
                })
            }
            return items
        } label: {
            Icon(.ellipsis, 16, label: "Note actions").frame(width: 40, height: 40)
                .panel(Look.background, radius: 8).contentShape(.rect).focusMark()
        }
        .buttonStyle(Bare())
        .accessibilityLabel("Note actions")
        .hint("Note actions")
        .disabled(covered || note.deleting)
    }

    private var buttons: some View {
        HStack {
            if !inline && note.id != nil && !note.conflict {
                Button("Delete", role: .destructive) { deleting = true }
                    .buttonStyle(WebButton(kind: .danger))
                    .disabled(!note.canWrite || note.busy)
            }
            if !inline { Spacer() }
            if (!inline || note.model.isLocked) && canDiscard {
                Button("Discard…") { discard = true }.disabled(note.busy)
            }
            // Keep the native button's measured width through the whole autosave cycle.
            let showSave = !inline || note.changed || !note.canWrite || note.conflict
            Button("Save", action: save)
                .keyboardShortcut("s", modifiers: .command)
                .disabled(!canSave)
                .opacity(showSave ? 1 : 0)
                .accessibilityHidden(!showSave)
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
            .keyboardShortcut(note.moveTarget == nil || !note.canChooseNotebook ? .cancelAction : nil)
            .disabled(note.deleting)
        }
        .disabled(covered)
    }
}

// SwiftUI's TextEditor inherits smart punctuation. Only change the NSTextView
// underneath this body, never a shared field editor or an application default.
private struct MarkdownTyping: NSViewRepresentable {
    let focused: Bool

    func makeNSView(context: Context) -> NSView { NSView() }

    func updateNSView(_ anchor: NSView, context: Context) {
        guard focused else { return }
        // SwiftUI applies the first responder change after this update.
        DispatchQueue.main.async {
            guard let body = anchor.window?.firstResponder as? NSTextView, !body.isFieldEditor,
                  let scroll = body.enclosingScrollView else { return }
            let center = NSPoint(x: anchor.bounds.midX, y: anchor.bounds.midY)
            guard scroll.bounds.contains(scroll.convert(center, from: anchor)) else { return }
            body.isAutomaticDashSubstitutionEnabled = false
            body.isAutomaticQuoteSubstitutionEnabled = false
        }
    }
}

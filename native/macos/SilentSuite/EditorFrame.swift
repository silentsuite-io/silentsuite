// SPDX-License-Identifier: AGPL-3.0-only
import SwiftUI

/// What the editors of events, tasks and contacts have in common. An editor closes when the core has the
/// change, saved or waiting for the server, or when the user closes it; until then the fields keep
/// what was typed.
@MainActor @Observable
final class EditorState {
    let model: AppModel
    let window: WindowState
    var canWrite = true
    var choosingLabelColor = false
    var choosingEventZone = false
    private(set) var isBusy = false
    var problem: SaveProblem?
    /// The change this editor was opened for. The core keeps it until this editor has saved, so
    /// closing the editor loses nothing.
    var keptID: String?
    /// The version the fields were filled from.
    var revision: String?
    private(set) var isClosed = false
    /// The version the server no longer takes changes to.
    private var outdated: String?

    init(_ model: AppModel, _ window: WindowState) {
        self.model = model
        self.window = window
    }

    var canEdit: Bool { canWrite && !isBusy }

    /// Nothing is left to do for the kept change.
    var isSettled: Bool {
        guard let keptID, !isBusy else { return false }
        return !model.waiting.contains { $0.changeId == keptID }
    }

    func close() { isClosed = true }

    /// Closes without saving, because the fields say what is stored already.
    func closeUnchanged() {
        Task {
            do {
                if let keptID { try await model.client.discardChange(changeId: keptID) }
            } catch {
                if let why = discardProblem(error) {
                    problem = .other(why)
                    return
                }
            }
            close()
        }
    }

    func load(_ read: @MainActor () async throws -> Void) async {
        isBusy = true
        defer { isBusy = false }
        do {
            try await read()
        } catch {
            problem = .other(message(for: error))
        }
    }

    /// Shows what is on the server instead of what the user typed. After a conflict the core still
    /// has to fetch that; if it does not come, everything stays as it is. `show` gets the outdated
    /// version and says whether there was another one.
    func reload(_ show: @escaping @MainActor (String?) async throws -> Bool) {
        guard !isBusy else { return }
        isBusy = true
        Task {
            defer { isBusy = false }
            for _ in 0..<40 {
                do {
                    if try await show(outdated) {
                        problem = nil
                        return
                    }
                } catch CoreError.NotFound {
                    problem = .other(message(for: CoreError.NotFound))
                    return
                } catch {}
                try? await Task.sleep(for: .milliseconds(250))
            }
        }
    }

    func run(splitting: Bool = false, moving: Bool = false, _ change: @escaping @MainActor () async throws -> SaveResult) {
        guard !isBusy else { return }
        isBusy = true
        problem = nil
        Task {
            defer { isBusy = false }
            do {
                switch try await change() {
                case .saved, .waiting: close()
                case .conflict:
                    // A destination collision leaves the source revision unchanged.
                    // Discard can reload it immediately. Any later save still checks its revision.
                    outdated = moving ? nil : revision
                    problem = .conflict
                case .refused(let reason, _): problem = .refused(reason)
                }
            } catch is TaskEditor.LinkedTask {
                problem = .other(String(localized: "Task not moved. It now has a related task. Your edits are still here."))
            } catch CoreError.SessionEnded {
                // Another bar says so, with a way to sign in.
            } catch CoreError.NotFound where keptID != nil && revision == nil {
                // The kept change is gone, because the server has the new item after all.
                problem = .conflict
            } catch CoreError.InvalidInput("unknown time zone"), CoreError.Unsupported("unknown time zone") {
                // The picker list omits valid fixed offsets. Only the core can reject a zone.
                if revision == nil {
                    problem = .other(String(localized: "Unknown time zone. Choose a listed time zone for this new event."))
                } else {
                    problem = .other(String(localized: "Unknown time zone. You can only edit text for the whole event or series. Keep the original schedule and reminders."))
                }
            } catch CoreError.Unsupported where splitting, CoreError.InvalidInput where splitting {
                problem = .other(String(localized: "This series can’t be split safely. Review the schedule or choose another option."))
            } catch {
                if moving, case .task = window.editor {
                    problem = .other(String(localized: "Cannot confirm this move. Sync and review both task lists."))
                } else {
                    problem = .other(moving
                        ? String(localized: "Cannot confirm this move. Sync and review both calendars before trying again.")
                        : message(for: error))
                }
            }
        }
    }
}

/// The fields of an editor with what is below them: a session that ended, what went wrong, buttons.
struct EditorFrame<Fields: View>: View {
    let editor: EditorState
    let isFilled: Bool
    var canSave = true
    let hasTyped: Bool
    /// Whether it is about something that is stored, and not about something new.
    let isStored: Bool
    let save: () -> Void
    let delete: () -> Void
    let reload: () -> Void
    /// The server has the kept new item after all, and the user has typed more since. Looks for that
    /// item, so that the next save changes it, and then takes `keptID` away. Until then a save goes on
    /// naming the kept change, which the core refuses: one that names none would make a second item.
    let adopt: () async -> Void
    var eventHeader: (summary: String, cancel: FocusState<Bool>.Binding)? = nil
    var movingEvent = false
    var connectedEvent = false
    var birthdayEvent: EventDetails? = nil
    var taskEditor = false
    var movingTask = false
    @ViewBuilder let fields: Fields

    @Environment(\.dismiss) private var dismiss
    @State private var isSigningIn = false

    var body: some View {
        VStack(spacing: 0) {
            if let eventHeader {
                eventActions(eventHeader.summary, cancel: eventHeader.cancel).focusSection()
                Look.border.frame(height: 1)
                if let birthdayEvent {
                    BirthdayContactLink(editor: editor, event: birthdayEvent)
                        .disabled(isCovered || editor.isBusy || hasTyped)
                }
            } else if taskEditor {
                taskHeader
                Look.border.frame(height: 1)
            }
            if isFilled {
                fields.environment(editor).disabled(!editor.canEdit)
            } else if editor.problem == nil {
                ProgressView().frame(maxWidth: .infinity, maxHeight: .infinity)
            } else {
                Color.clear
            }
            if editor.model.hasEnded && editor.canWrite {
                HStack {
                    Text("Your session has ended.")
                    Spacer()
                    Button("Sign In") { isSigningIn = true }
                }
                .padding(12)
            }
            if let problem = editor.problem {
                problemBar(problem)
            }
            if eventHeader == nil && !taskEditor {
                Look.border.frame(height: 1)
                buttons
            }
        }
        .frame(width: taskEditor ? 512 : eventHeader == nil ? 460 : 672, height: sheetHeight)
        .background(Look.background)
        .sheet(isPresented: $isSigningIn) {
            SignInView(model: editor.model, state: editor.window, editing: true,
                       isCovered: editor.window.isAskingToQuit) {
                isSigningIn = false
            }
        }
        .onChange(of: editor.isBusy || hasTyped, initial: true) { _, hasChanges in
            editor.window.editorHasChanges = hasChanges
        }
        .onDisappear { editor.window.editorHasChanges = false }
        .onChange(of: editor.isClosed) { _, isClosed in if isClosed { dismiss() } }
        .onChange(of: editor.isSettled) { _, isSettled in
            guard isSettled else { return }
            if !hasTyped {
                dismiss()
            } else if editor.revision != nil {
                editor.keptID = nil
            } else {
                Task { await adopt() }
            }
        }
    }

    private var sheetHeight: CGFloat {
        let available = max(440, (NSScreen.main?.visibleFrame.height ?? 800) - 88)
        if taskEditor { return min(584, available) }
        return eventHeader == nil ? 540 : min(704, available)
    }

    private var canSend: Bool { editor.canEdit && !editor.model.hasEnded && !isCovered }

    /// While something is on top of the editor, Escape and Return must not reach its buttons.
    private var isCovered: Bool {
        isSigningIn || editor.choosingLabelColor || editor.choosingEventZone || editor.window.isAskingToQuit
    }

    private var editingStoredTask: Bool {
        if case .some(.task) = editor.window.editor { return true }
        return isStored
    }

    private var taskHeader: some View {
        HStack(spacing: 8) {
            if editor.canWrite {
                Button("Cancel") { dismiss() }
                    .buttonStyle(WebButton(kind: .quiet, isSmall: true))
                    .keyboardShortcut(.cancelAction)
                    .disabled(editor.isBusy || isCovered)
            }
            Spacer()
            if editor.isBusy {
                ProgressView().controlSize(.small)
            } else if isStored && editor.canWrite {
                Button("Delete", role: .destructive, action: delete)
                    .buttonStyle(WebButton(kind: .quiet, isSmall: true))
                    .disabled(!canSend || movingTask)
            }
            if editor.canWrite {
                Button("Save", action: save)
                    .buttonStyle(WebButton(kind: .main, isSmall: true))
                    .keyboardShortcut(.defaultAction)
                    .disabled(!isFilled || !canSave || !canSend)
            } else {
                Button("Done") { dismiss() }
                    .buttonStyle(WebButton(kind: .main, isSmall: true))
                    .keyboardShortcut(.defaultAction)
                    .disabled(isCovered)
            }
        }
        .padding(.horizontal, 16)
        .frame(height: 52)
        .overlay {
            Text(editingStoredTask ? "Edit Task" : "New Task")
                .line(.sm, .semibold)
                .accessibilityAddTraits(.isHeader)
                .accessibilityIdentifier("task-heading")
        }
    }

    private func eventActions(_ summary: String, cancel: FocusState<Bool>.Binding) -> some View {
        HStack(spacing: 8) {
            HStack(spacing: 4) {
                if editor.canWrite {
                    Button("Cancel") { dismiss() }
                        .buttonStyle(WebButton(kind: .quiet))
                        .keyboardShortcut(.cancelAction)
                        .focused(cancel)
                        .disabled(editor.isBusy || isCovered)
                }
            }
            .frame(width: isStored ? 162 : 104, alignment: .leading)
            VStack(spacing: 2) {
                Group {
                    if connectedEvent {
                        Text(editor.window.language.text("provider.event")).paragraph(.sm, .semibold)
                            .multilineTextAlignment(.center)
                            .accessibilityLabel(Text(editor.window.language.text("provider.event")))
                    } else {
                        Text(isStored ? "Edit event" : "New event").line(.base, .semibold)
                    }
                }
                .accessibilityAddTraits(.isHeader)
                .accessibilityIdentifier("event-heading")
                Text(verbatim: summary).line(.sm).foregroundStyle(Look.muted).help(summary)
            }
            .frame(maxWidth: .infinity)
            HStack {
                if editor.isBusy {
                    ProgressView().controlSize(.small)
                } else if isStored && editor.canWrite {
                    Button("Delete", role: .destructive, action: delete)
                        .buttonStyle(WebButton(kind: .outline))
                        .disabled(!canSend || movingEvent)
                }
                if editor.canWrite {
                    Button(movingEvent ? "Move…" : "Done", action: save)
                        .buttonStyle(WebButton(kind: .main, radius: 20))
                        .accessibilityIdentifier("Save")
                        .keyboardShortcut(.defaultAction)
                        .disabled(!isFilled || !canSave || !canSend)
                } else {
                    Button("Done") { dismiss() }
                        .buttonStyle(WebButton(kind: .main, radius: 20))
                        .keyboardShortcut(.defaultAction)
                        .disabled(isCovered)
                }
            }
            .frame(width: isStored ? 162 : 104, alignment: .trailing)
        }
        .padding(.horizontal, 24)
        .frame(height: 79)
    }

    private var buttons: some View {
        HStack {
            if isStored && editor.canWrite {
                Button("Delete", role: .destructive, action: delete)
                    .buttonStyle(WebButton(kind: .danger))
                    .disabled(!canSend)
            }
            Spacer()
            if editor.isBusy { ProgressView().controlSize(.small) }
            if editor.canWrite {
                Button("Cancel") { dismiss() }
                    .buttonStyle(WebButton(kind: .quiet))
                    .keyboardShortcut(.cancelAction)
                    .disabled(editor.isBusy || isCovered)
                Button("Save", action: save)
                    .buttonStyle(WebButton(kind: .main))
                    .keyboardShortcut(.defaultAction)
                    .disabled(!isFilled || !canSave || !canSend)
            } else {
                Button("Done") { dismiss() }
                    .buttonStyle(WebButton(kind: .main))
                    .keyboardShortcut(.defaultAction)
                    .disabled(isCovered)
            }
        }
        .padding(12)
    }

    private func problemBar(_ problem: SaveProblem) -> some View {
        HStack {
            Icon(.triangleAlert, 16).foregroundStyle(Look.Shade.amber500)
            Group {
                switch problem {
                case .conflict where movingTask:
                    Text("The task changed or already exists there. Sync and review both lists.")
                case .refused(let reason) where movingTask:
                    Text("\(message(for: reason)) Sync and review both task lists.")
                case .conflict where movingEvent:
                    Text("The event changed or already exists there. Sync and review both calendars.")
                case .refused(let reason) where movingEvent:
                    Text("\(message(for: reason)) Sync and review both calendars.")
                case .conflict: Text("This was changed elsewhere. Your change is not saved.")
                case .refused(let reason): Text(message(for: reason))
                case .other(let text): Text(text)
                }
            }
            .fixedSize(horizontal: false, vertical: true)
            .accessibilityIdentifier("problem")
            Spacer()
            if problem == .conflict && isStored {
                Button("Discard and Reload", action: reload)
                    // It could not be changed then.
                    .disabled(editor.model.hasEnded)
            }
        }
        .disabled(editor.isBusy)
        .padding(12)
    }
}

/// Labels, and the one that is being typed.
struct LabelsForm: Equatable {
    var labels: [String]
    var typed = ""

    var all: [String] {
        let new = typed.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !new.isEmpty else { return labels }
        let key = labelStyle(label: new, custom: nil).key
        guard !key.isEmpty, !labels.contains(where: { labelStyle(label: $0, custom: nil).key == key }) else { return labels }
        return labels + [new]
    }

    mutating func add() {
        labels = all
        typed = ""
    }
}

struct EditableLabels: View {
    let model: AppModel
    @Binding var form: LabelsForm

    var body: some View {
        ScrollView(.horizontal) {
            HStack(spacing: 6) {
                ForEach(Array(form.labels.enumerated()), id: \.offset) { index, label in
                    LabelChip(model: model, label: label) {
                        guard form.labels.indices.contains(index), form.labels[index] == label else { return }
                        form.labels.remove(at: index)
                    }
                    .id(label)
                }
            }
        }
        .scrollIndicators(.hidden)
        .frame(height: 24)
        .focusSection()
    }
}

struct LabelsFields: View {
    let model: AppModel
    @Binding var form: LabelsForm
    @FocusState private var focused: Bool

    var body: some View {
        if !form.labels.isEmpty {
            EditableLabels(model: model, form: $form)
        }
        LabelInput(model: model, form: $form, focused: $focused)
    }
}

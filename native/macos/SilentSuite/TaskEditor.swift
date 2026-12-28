// SPDX-License-Identifier: AGPL-3.0-only
import SwiftUI

/// Creates, changes or deletes a task.
struct TaskEditor: View {
    let target: EditorTarget

    @State private var editor: EditorState
    /// Nothing for a new task.
    @State private var details: TaskDetails?
    @State private var form: TaskForm?
    /// What the fields were filled with.
    @State private var filled: TaskDraft?
    /// Those a new task can be in. See `EventEditor.calendars`.
    @State private var lists: [ItemList] = []
    @State private var isAskingToDelete = false
    @FocusState private var isTitleFocused: Bool

    init(model: AppModel, state: WindowState, target: EditorTarget) {
        self.target = target
        _editor = State(initialValue: EditorState(model, state))
    }

    private var client: CoreClient { editor.model.client }

    var body: some View {
        EditorFrame(editor: editor, isFilled: form != nil, hasTyped: form.map { $0.draft != filled } ?? false,
                    isStored: details != nil, save: save, delete: { isAskingToDelete = true }, reload: reload,
                    adopt: findSaved) {
            if let form = Binding($form) { fields(form) }
        }
        .confirmationDialog("Delete this task?", isPresented: $isAskingToDelete) {
            Button("Delete Task", role: .destructive, action: delete)
        }
        .task {
            lists = editor.model.taskLists.filter(\.canWrite)
            switch target {
            case .task(let id, let readOnly):
                await editor.load {
                    show(try await client.taskDetails(taskId: id))
                    // Only the recovery flow can replace a pending change.
                    if readOnly || editor.model.tasks.contains(where: { $0.id == id && $0.waiting }) {
                        editor.canWrite = false
                    }
                }
            case .kept(let change, let problem):
                await editor.load { try await reopen(change, problem) }
            default:
                let preferred = editor.model.listChoices.defaults[.tasks]
                guard let list = lists.first(where: { $0.id == preferred }) ?? lists.first else { return editor.close() }
                fill(TaskForm(listID: list.id))
                isTitleFocused = true
            }
        }
    }

    private func fields(_ form: Binding<TaskForm>) -> some View {
        Form {
            Section {
                TextField("Title", text: form.title)
                    .focused($isTitleFocused)
                    .accessibilityIdentifier("title")
            }
            Section {
                day("Start", form.start, "start")
                day("Due", form.due, "due")
                if details?.repeats == true {
                    Label("Repeats", systemImage: "repeat").foregroundStyle(.secondary)
                }
            }
            Section {
                Picker("Status", selection: Binding(get: { form.wrappedValue.progress },
                                                    set: { form.wrappedValue.setProgress($0) })) {
                    Text("Needs Action").tag(TaskProgress.needsAction)
                    Text("In Progress").tag(TaskProgress.inProgress)
                    Text("Completed").tag(TaskProgress.completed)
                    Text("Cancelled").tag(TaskProgress.cancelled)
                }
                .accessibilityIdentifier("status")
                if form.wrappedValue.progress != .completed {
                    LabeledContent("Progress") {
                        Text(Double(form.wrappedValue.percent) / 100, format: .percent)
                        Stepper("Progress", value: form.percent, in: 0...99, step: 10).labelsHidden()
                    }
                }
            }
            Section {
                TextField("Location", text: form.place)
                TextField("URL", text: form.link)
            }
            Section {
                Picker("Priority", selection: form.priority) {
                    Text("None").tag(TaskPriority?.none)
                    ForEach([TaskPriority.low, .medium, .high, .urgent], id: \.self) { priority in
                        Text(priority.name).tag(Optional(priority))
                    }
                }
                .accessibilityIdentifier("priority")
                // The core cannot move a task to another list yet.
                if let details {
                    LabeledContent("List", value: editor.model.taskLists.first { $0.id == details.draft.listId }?.name ?? "")
                } else {
                    Picker("List", selection: form.listID) {
                        ForEach(lists, id: \.id) { Text($0.name).tag($0.id) }
                    }
                    .accessibilityIdentifier("list")
                }
            }
            Section { LabelsFields(model: editor.model, form: form.labels) }
            Section {
                TextField("Notes", text: form.notes, axis: .vertical)
                    .lineLimit(3...8)
            }
        }
        .formStyle(.grouped)
        // The dates are in GMT.
        .environment(\.timeZone, .gmt)
        .environment(\.calendar, .pickerInGMT)
    }

    private func day(_ title: LocalizedStringKey, _ day: Binding<TaskForm.Day>, _ id: String) -> some View {
        LabeledContent(title) {
            HStack {
                if day.wrappedValue.isSet {
                    if let time = day.wrappedValue.timeText(in: editor.window.display) {
                        Text(time).foregroundStyle(.secondary)
                    }
                    DatePicker(title, selection: day.day, displayedComponents: .date)
                        .labelsHidden()
                }
                Toggle(title, isOn: day.isSet)
                    .labelsHidden()
                    .toggleStyle(.switch)
                    .controlSize(.mini)
                    .accessibilityIdentifier(id)
            }
        }
    }

    private func show(_ details: TaskDetails) {
        use(details)
        fill(TaskForm(details.draft))
    }

    private func use(_ details: TaskDetails) {
        self.details = details
        editor.canWrite = details.canWrite
        editor.revision = details.revision
    }

    private func fill(_ form: TaskForm) {
        self.form = form
        filled = form.draft
    }

    private func reload() {
        guard let id = details?.taskId else { return }
        editor.reload { outdated in
            let now = try await client.taskDetails(taskId: id)
            guard now.revision != outdated else { return false }
            show(now)
            return true
        }
    }

    /// Shows what the user typed over the task as it is now. See `EventEditor.reopen`.
    private func reopen(_ change: WaitingChange, _ problem: SaveProblem) async throws {
        guard case .forTask(let taskID, let revision, var draft?) = change.content else { return editor.close() }
        editor.keptID = change.changeId
        do {
            guard let taskID else { throw CoreError.NotFound }
            let now = try await client.taskDetails(taskId: taskID)
            guard now.canWrite || lists.isEmpty else { throw CoreError.NotFound }
            use(now)
            // The draft belongs to this version, which can be older than the one just read.
            if let revision { editor.revision = revision }
        } catch CoreError.NotFound {
            if !lists.contains(where: { $0.id == draft.listId }), let list = lists.first {
                draft.listId = list.id
            }
        }
        fill(TaskForm(draft))
        editor.problem = problem
        isTitleFocused = true
    }

    /// See `EditorFrame.adopt`. It is the task that says what the kept change said.
    private func findSaved() async {
        guard let saved = filled else { return }
        let tasks = try? await client.tasks(search: "", today: CivilDate(Clock.now), displayZone: deviceZone())
        for task in tasks ?? [] where task.listId == saved.listId && task.title == saved.title {
            guard let now = try? await client.taskDetails(taskId: task.id), now.canWrite, now.draft == saved
            else { continue }
            use(now)
            // The core cannot move it to the one the user may have chosen.
            form?.listID = saved.listId
            editor.keptID = nil
            return
        }
    }

    private func save() {
        guard let draft = form?.draft else { return }
        if let details, details.draft == draft { return editor.closeUnchanged() }
        editor.run {
            if let details {
                try await client.updateTask(
                    taskId: details.taskId, revision: editor.revision ?? details.revision, draft: draft,
                    replaces: editor.keptID)
            } else {
                try await client.createTask(draft: draft, replaces: editor.keptID)
            }
        }
    }

    private func delete() {
        guard let details else { return }
        editor.run {
            try await client.deleteTask(
                taskId: details.taskId, revision: editor.revision ?? details.revision,
                replaces: editor.keptID)
        }
    }
}

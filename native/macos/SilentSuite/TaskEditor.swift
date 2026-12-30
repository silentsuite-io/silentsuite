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
    @State private var owner: AccountPreferences?
    @State private var session: SessionState?
    @State private var checked: MoveRequest?
    @State private var destinations: [ItemList] = []
    // Keep an unconfirmed destination out of ordinary saves and recovery drafts.
    @State private var destination: ItemList?
    @State private var moveBlocked = false
    @State private var newlyLinked = false
    @FocusState private var isTitleFocused: Bool
    @FocusState private var labelFocused: Bool
    @FocusState private var notesFocused: Bool
    @FocusState private var locationFocused: Bool
    @FocusState private var linkFocused: Bool
    @FocusState private var timeFocused: Bool
    @State private var typedTime: String?

    init(model: AppModel, state: WindowState, target: EditorTarget) {
        self.target = target
        _editor = State(initialValue: EditorState(model, state))
    }

    private var client: CoreClient { editor.model.client }

    var body: some View {
        EditorFrame(editor: editor, isFilled: form != nil, canSave: datesValid && (destination == nil || canMove),
                    hasTyped: destination != nil || invalidTime || form.map { $0.draft != filled } == true,
                    isStored: details != nil, save: save, delete: { isAskingToDelete = true }, reload: reload,
                    adopt: findSaved, taskEditor: true, movingTask: destination != nil) {
            if let form = Binding($form) {
                ScrollViewReader { reader in
                    fields(form, reader: reader)
                }
            }
        }
        .confirmationDialog("Delete this task?", isPresented: $isAskingToDelete) {
            Button("Delete Task", role: .destructive, action: delete)
        }
        .task(id: moveRequest) { await loadDestinations() }
        .task {
            owner = editor.model.preferences
            session = editor.model.session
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

    private struct MoveRequest: Equatable {
        let revision: String
        let generation: Int
        let lists: [ItemList]
    }

    private var demo: Bool { CommandLine.arguments.contains("--demo") }

    private func ready(_ sync: SyncStatus) -> Bool {
        sync.phase == .idle && sync.waitingChanges == 0 && (sync.lastSynced != nil || demo) &&
            (sync.copyState == .kept || sync.copyState == .notKept)
    }

    private var moveRequest: MoveRequest? {
        let model = editor.model
        guard case .task(let id, false) = target, editor.window.editor == target,
              !editor.isClosed, editor.canWrite, editor.keptID == nil, !moveBlocked,
              let details, details.taskId == id, details.canWrite,
              editor.revision == details.revision, form?.listID == details.draft.listId,
              owner === model.preferences, session == model.session,
              case .signedIn(_, _, let hosted, .readWrite, true) = session, !hosted || demo,
              !model.preferences.signingOut, model.preferences.taskMoveNotice == nil,
              !model.isLocked, model.listChoices.ready,
              model.importID == nil, model.offlineCopyTarget == nil, !model.failed, !model.tasksFailed,
              let sync = model.sync, ready(sync), model.waiting.isEmpty,
              model.tasks.contains(where: {
                  $0.id == id && $0.revision == details.revision && $0.listId == details.draft.listId &&
                      $0.canWrite && !$0.waiting
              }) else { return nil }
        let writable = model.taskLists.filter(\.canWrite)
        guard writable.count > 1, writable.contains(where: { $0.id == details.draft.listId }) else { return nil }
        return MoveRequest(revision: details.revision, generation: model.listGeneration, lists: writable)
    }

    private func loadDestinations() async {
        checked = nil
        guard let request = moveRequest else { return }
        var allowed: [ItemList] = []
        for list in request.lists {
            guard !Task.isCancelled, moveRequest == request else { return }
            if let controls = try? await client.listControls(id: list.id), controls.canEdit, controls.deleteBlock == nil {
                allowed.append(list)
            }
        }
        guard !Task.isCancelled, moveRequest == request else { return }
        destinations = allowed
        checked = request
    }

    private var hasDestinations: Bool {
        guard let details, let request = moveRequest, checked == request else { return false }
        return destinations.count > 1 && destinations.contains { $0.id == details.draft.listId }
    }

    private var canMove: Bool {
        guard let details, !details.hasRelations, !newlyLinked, hasDestinations else { return false }
        guard let destination else { return true }
        return destination.id != details.draft.listId && destinations.contains(destination)
    }

    private func selectDestination(_ list: ItemList?) {
        guard !editor.isBusy, destination != list else { return }
        if destination != nil { editor.problem = nil }
        destination = list
    }

    @ViewBuilder private func listField(_ details: TaskDetails) -> some View {
        let source = details.draft.listId
        if canMove {
            TaskListSelection(lists: destinations, source: source, taskID: details.taskId,
                              destination: Binding(get: { destination }, set: { selectDestination($0) }))
        } else {
            let name = editor.model.taskLists.first { $0.id == source }?.name ?? lists.first { $0.id == source }?.name
            LabeledContent("List", value: name ?? "")
            if (details.hasRelations && hasDestinations) || newlyLinked {
                Text("Subtasks and tasks with subtasks can't be moved.")
                    .foregroundStyle(.secondary).accessibilityIdentifier("task-linked")
            }
            if destination != nil {
                Button("Cancel move and keep edits") { selectDestination(nil) }
                    .accessibilityIdentifier("cancel-task-move")
            }
        }
    }

    private func fields(_ form: Binding<TaskForm>, reader: ScrollViewProxy) -> some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 16) {
                TextField("Title", text: form.title)
                    .textFieldStyle(.plain)
                    .inter(.base, .medium)
                    .focused($isTitleFocused)
                    .accessibilityLabel("Title")
                    .accessibilityIdentifier("title")
                    .frame(height: 33)
                    .overlay(alignment: .bottom) {
                        (isTitleFocused ? Look.focusRing : Look.border).frame(height: isTitleFocused ? 2 : 1)
                    }
                VStack(alignment: .leading, spacing: 12) {
                    day("Start", form.start, "start")
                    day("Due", form.due, "due")
                    if form.wrappedValue.due.date?.clock != nil { reminder(form) }
                    if replacesAnchor {
                        Text("Clear the start date to save. This task repeats from its due date.")
                            .foregroundStyle(Look.dangerText)
                    } else if invalidTime {
                        Text(editor.window.display.uses24Hours ? "Enter a time like 18:30." : "Enter a time like 6:30 PM.")
                            .foregroundStyle(Look.dangerText)
                    } else if missingTime {
                        Text("This task needs a due time because its start has a time.")
                            .foregroundStyle(Look.dangerText)
                    }
                    if details?.repeats == true {
                        Label("Repeats", systemImage: "repeat").foregroundStyle(Look.muted)
                    }
                }
                progress(form)
                HStack(spacing: 12) {
                    icon(.mapPin)
                    TextField("Location", text: form.place)
                        .accessibilityLabel("Location")
                        .focused($locationFocused)
                        .field(isFocused: locationFocused)
                    icon(.link)
                    TextField("URL", text: form.link)
                        .accessibilityLabel("URL")
                        .focused($linkFocused)
                        .field(isFocused: linkFocused)
                }
                priorityAndList(form)
                labels(form.labels)
                    .id("task-labels")
                    .onGeometryChange(for: CGFloat.self, of: \.size.height) { height in
                        // Suggestions arrive after focus and can extend below the sheet.
                        if labelFocused && height > 38 { reader.scrollTo("task-labels", anchor: .center) }
                    }
                HStack(alignment: .top, spacing: 12) {
                    icon(.alignLeft).padding(.top, 9)
                    TextField("Notes", text: form.notes, axis: .vertical)
                        .textFieldStyle(.plain)
                        .accessibilityLabel("Notes")
                        .accessibilityIdentifier("task-notes")
                        .focused($notesFocused)
                        .lineLimit(3...8)
                        .padding(.horizontal, 12).padding(.vertical, 9)
                        .frame(maxWidth: .infinity, minHeight: notesHeight, alignment: .topLeading)
                        .panel(Look.surface, line: notesFocused ? Look.focusRing : Look.border, radius: 6)
                }
            }
            .inter(.sm)
            .foregroundStyle(Look.foreground)
            .padding(16)
        }
        // The dates are in GMT.
        .environment(\.timeZone, .gmt)
        .environment(\.calendar, .pickerInGMT)
    }

    private func labels(_ labels: Binding<LabelsForm>) -> some View {
        HStack(alignment: .top, spacing: 12) {
            icon(.tag).padding(.top, 11)
            HStack(alignment: .top, spacing: 6) {
                if !labels.wrappedValue.labels.isEmpty {
                    EditableLabels(model: editor.model, form: labels)
                        .layoutPriority(1)
                }
                LabelInput(model: editor.model, form: labels, focused: $labelFocused)
                    .textFieldStyle(.plain)
                    .frame(minWidth: 156, minHeight: 24)
            }
            .padding(.horizontal, 9).padding(.vertical, 7)
            .panel(Look.surface, line: labelFocused ? Look.focusRing : Look.border, radius: 6)
        }
    }

    private func icon(_ shape: Lucide) -> some View {
        Icon(shape, 16).foregroundStyle(Look.muted)
    }

    private func progress(_ form: Binding<TaskForm>) -> some View {
        HStack(spacing: 12) {
            icon(.circleDot)
            Picker("Status", selection: Binding(get: { form.wrappedValue.progress },
                                                set: { form.wrappedValue.setProgress($0) })) {
                Text("Needs Action").tag(TaskProgress.needsAction)
                Text("In Progress").tag(TaskProgress.inProgress)
                Text("Completed").tag(TaskProgress.completed)
                Text("Cancelled").tag(TaskProgress.cancelled)
            }
            .labelsHidden()
            .accessibilityLabel("Status")
            .accessibilityIdentifier("status")
            .frame(maxWidth: .infinity)
            .controlSize(.large)
            if form.wrappedValue.progress != .completed {
                HStack(spacing: 8) {
                    icon(.barChart3)
                    Text("Progress").foregroundStyle(Look.muted)
                    HStack {
                        Text(Double(form.wrappedValue.percent) / 100, format: .percent)
                            .monospacedDigit()
                        Stepper("Progress", value: form.percent, in: 0...99, step: 10)
                            .labelsHidden()
                            .accessibilityLabel("Progress")
                            .accessibilityValue(Text(Double(form.wrappedValue.percent) / 100, format: .percent))
                    }
                    .frame(width: 80, height: 34)
                    .panel(Look.surface, radius: 6)
                }
                .fixedSize()
            }
        }
        .frame(minHeight: 37)
    }

    @ViewBuilder private func priorityAndList(_ form: Binding<TaskForm>) -> some View {
        HStack(spacing: 12) {
            icon(.flag)
            Picker("Priority", selection: form.priority) {
                Text("None").tag(TaskPriority?.none)
                ForEach([TaskPriority.low, .medium, .high, .urgent], id: \.self) { priority in
                    Text(priority.name).tag(Optional(priority))
                }
            }
            .labelsHidden()
            .accessibilityLabel("Priority")
            .accessibilityIdentifier("priority")
            .frame(width: 234)
        }
        .frame(minHeight: 30)
        HStack(alignment: .top, spacing: 12) {
            icon(.list).padding(.top, 7)
            VStack(alignment: .leading, spacing: 6) {
                if let details {
                    listField(details)
                } else {
                    Picker("List", selection: form.listID) {
                        ForEach(lists, id: \.id) { Text($0.name).tag($0.id) }
                    }
                    .accessibilityIdentifier("list")
                }
            }
            .frame(maxWidth: .infinity, minHeight: 30, alignment: .leading)
        }
    }

    private var notesHeight: CGFloat {
        if form?.due.date?.clock != nil { return 60 }
        return destination == nil ? 98 : 76
    }

    private var repeats: Bool { details?.repeats == true }

    private var replacesAnchor: Bool {
        repeats && details?.draft.start == nil && details?.draft.due?.clock != nil && form?.start.isSet == true
    }

    private var requiresTime: Bool {
        if repeats && details?.draft.due?.clock != nil { return true }
        return form?.start.date?.requiresTimedDue(repeats: repeats) == true
    }

    private var missingTime: Bool {
        guard let due = form?.due.date else { return false }
        // A pre-existing mixed pair can still be renamed without rewriting either date.
        return requiresTime && due.clock == nil && due != details?.draft.due
    }

    private var invalidTime: Bool {
        guard let typedTime else { return false }
        if typedTime.trimmingCharacters(in: .whitespaces).isEmpty {
            return requiresTime && form?.due.date?.clock != nil
        }
        return TaskForm.parseTime(typedTime, uses24Hours: editor.window.display.uses24Hours) == nil
    }

    private var datesValid: Bool { !replacesAnchor && !missingTime && !invalidTime }

    private var timeField: some View {
        let display = editor.window.display
        let text = Binding<String>(get: {
            typedTime ?? form?.due.date?.clock.map { display.time($0) } ?? ""
        }, set: { input in
            typedTime = input
            if let time = TaskForm.parseTime(input, uses24Hours: display.uses24Hours) {
                form?.setDueTime(time)
            } else if input.trimmingCharacters(in: .whitespaces).isEmpty && !requiresTime {
                form?.setDueTime(nil)
            }
        })
        return TextField("Time", text: text)
            .textFieldStyle(.plain)
            .monospacedDigit()
            .focused($timeFocused)
            .accessibilityLabel("Due time")
            .accessibilityIdentifier("task-due-time")
            .padding(.horizontal, 8)
            .frame(width: display.uses24Hours ? 68 : 96, height: 28)
            .panel(Look.background, line: invalidTime ? Look.dangerText : timeFocused ? Look.focusRing : Look.border, radius: 6)
            .onChange(of: timeFocused) {
                // Formatting while typing would move the caret. Required clocks revert on blur.
                if !timeFocused && (!invalidTime || (requiresTime && form?.due.date?.clock != nil)) {
                    typedTime = nil
                }
            }
    }

    private func reminder(_ form: Binding<TaskForm>) -> some View {
        HStack(spacing: 12) {
            icon(.bell)
            if form.wrappedValue.reminder == .imported {
                Text("Reminder set in another app").foregroundStyle(Look.muted)
                    .accessibilityIdentifier("task-reminder-imported")
            } else {
                Picker("Reminder", selection: form.reminder) {
                    Text("At due time").tag(TaskReminder.before(minutes: 0))
                    ForEach([15, 60, 1440] as [Int32], id: \.self) { minutes in
                        ReminderOptions.title(String(minutes)).tag(TaskReminder.before(minutes: minutes))
                    }
                    Text("No reminder").tag(TaskReminder.off)
                    if let custom = form.wrappedValue.customReminder {
                        if custom % 1440 == 0 {
                            Text("\(Int(custom / 1440)) days before").tag(TaskReminder.before(minutes: custom))
                        } else {
                            Text("\(Int(custom)) minutes before").tag(TaskReminder.before(minutes: custom))
                        }
                    }
                }
                .labelsHidden()
                .accessibilityLabel("Reminder")
                .accessibilityIdentifier("task-reminder")
                .controlSize(.large)
            }
        }
        .frame(minHeight: 30)
    }

    private func day(_ title: LocalizedStringKey, _ day: Binding<TaskForm.Day>, _ id: String) -> some View {
        HStack(spacing: 8) {
            Text(title).foregroundStyle(Look.muted).frame(width: 48, alignment: .leading)
            HStack(spacing: 8) {
                icon(.calendarDays)
                if day.wrappedValue.isSet {
                    DatePicker(title, selection: day.day, displayedComponents: .date)
                        .labelsHidden()
                        .accessibilityLabel(Text(title))
                        .fixedSize()
                    if id == "due" {
                        if case .timed(_, let zone?)? = day.wrappedValue.date, zone != editor.window.display.zone {
                            Text(verbatim: zone).lineLimit(1).truncationMode(.middle).foregroundStyle(Look.muted)
                        }
                    } else if let time = day.wrappedValue.timeText(in: editor.window.display) {
                        Text(time).foregroundStyle(Look.muted)
                            .fixedSize(horizontal: false, vertical: true)
                    }
                }
                Spacer(minLength: 0)
                // A repeating date-only due cannot change form. A timed series without a due can add one.
                if id == "due", day.wrappedValue.isSet,
                   !repeats || day.wrappedValue.date?.clock != nil || (details?.draft.due == nil && requiresTime) {
                    timeField
                }
                Toggle(title, isOn: day.isSet)
                    .labelsHidden()
                    .toggleStyle(.switch)
                    .controlSize(.mini)
                    .accessibilityLabel(Text(title))
                    .accessibilityIdentifier(id)
                    .onChange(of: day.wrappedValue.isSet) {
                        if id == "due" && !day.wrappedValue.isSet {
                            if invalidTime && !requiresTime { form?.setDueTime(nil) }
                            typedTime = nil
                        }
                    }
            }
            .padding(.horizontal, 9)
            .frame(minHeight: 34)
            .panel(Look.surface, radius: 6)
        }
    }

    private func show(_ details: TaskDetails) {
        destination = nil
        newlyLinked = false
        moveBlocked = false
        use(details)
        fill(TaskForm(details.draft))
    }

    private func use(_ details: TaskDetails) {
        self.details = details
        editor.canWrite = details.canWrite
        editor.revision = details.revision
    }

    private func fill(_ form: TaskForm) {
        typedTime = nil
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
            // A recovered change never authorizes a move.
            form?.listID = saved.listId
            editor.keptID = nil
            return
        }
    }

    private func save() {
        guard datesValid, editor.canEdit, !editor.isClosed, let draft = form?.draft else { return }
        if let destination {
            guard canMove, let request = moveRequest, let details, let session, let owner else { return }
            editor.run(moving: true) {
                try await move(details, draft, destination, request, session, owner)
            }
            return
        }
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

    private struct MoveUnavailable: Error {}
    struct LinkedTask: Error {}

    private func move(_ original: TaskDetails, _ edits: TaskDraft, _ list: ItemList, _ request: MoveRequest,
                      _ session: SessionState, _ owner: AccountPreferences) async throws -> SaveResult {
        let model = editor.model
        let current = try await client.taskLists()
        for id in [original.draft.listId, list.id] {
            guard let named = request.lists.first(where: { $0.id == id }), current.contains(named) else {
                throw MoveUnavailable()
            }
            let controls = try await client.listControls(id: id)
            guard controls.canEdit, controls.deleteBlock == nil else { throw MoveUnavailable() }
        }
        // A new child can link an otherwise unchanged parent since the editor opened.
        let latest = try await client.taskDetails(taskId: original.taskId)
        guard owner === model.preferences, model.session == session, editor.window.editor == target,
              !model.isLocked, !owner.signingOut, !editor.isClosed else { throw MoveUnavailable() }
        if latest.hasRelations {
            newlyLinked = true
            moveBlocked = true
            destination = nil
            throw LinkedTask()
        }
        guard latest.canWrite, latest.taskId == original.taskId, latest.revision == original.revision,
              latest.draft == original.draft else { return .conflict }
        let sync = try await client.syncStatus()
        guard ready(sync), try await client.sessionState() == session, owner === model.preferences,
              request == moveRequest, canMove, destination == list, form?.draft == edits,
              !editor.window.isAskingToQuit, !editor.window.isSigningInAgain, !Task.isCancelled else {
            throw MoveUnavailable()
        }

        var draft = edits
        draft.listId = list.id
        let result: MoveResult
        do {
            result = try await client.moveTask(taskId: original.taskId, revision: original.revision, draft: draft)
        } catch {
            // No second copy on a later Save if delivery could not be established.
            moveBlocked = true
            destination = nil
            throw error
        }
        switch result {
        case .saved:
            if owner === model.preferences, model.session == session, !model.isLocked, !owner.signingOut {
                model.listChoices.show(list.id, true, in: .tasks, model: model)
            }
        case .copyPending:
            owner.taskMoveNotice = String(localized: "The original task stays. A copy may still arrive. Check both lists after sync. Don’t repeat the move.")
        case .removalPending:
            owner.taskMoveNotice = String(localized: "The task was copied. Removing the original is pending. Check both lists after sync. Don’t repeat the move.")
        case .checkBoth:
            owner.taskMoveNotice = String(localized: "The task was copied. Removal of the original is uncertain. Check both lists after sync. Don’t repeat the move.")
        case .conflict: return .conflict
        case .refused(let reason): return .refused(reason: reason, detail: "")
        }
        return .saved
    }

    private func delete() {
        guard destination == nil, let details else { return }
        editor.run {
            try await client.deleteTask(
                taskId: details.taskId, revision: editor.revision ?? details.revision,
                replaces: editor.keptID)
        }
    }
}

/// As in the event editor, fall back to a menu before a long list name is clipped.
private struct TaskListSelection: View {
    let lists: [ItemList]
    let source: String
    let taskID: String
    @Binding var destination: ItemList?

    private var selected: String { destination?.id ?? source }

    private func select(_ id: String) {
        destination = id == source ? nil : lists.first { $0.id == id }
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            HStack(spacing: 8) {
                Text("List").fixedSize().accessibilityIdentifier("task-destinations-" + taskID)
                ViewThatFits(in: .horizontal) {
                    if lists.count <= 4 {
                        HStack(spacing: 6) {
                            ForEach(lists, id: \.id) { list in choice(list) }
                        }
                        .fixedSize(horizontal: true, vertical: false)
                    }
                    Picker("List", selection: Binding(get: { selected }, set: { select($0) })) {
                        ForEach(lists, id: \.id) { list in Text(verbatim: list.name).tag(list.id) }
                    }
                    .labelsHidden()
                    .accessibilityLabel("List")
                    .accessibilityIdentifier("move-task-list")
                }
            }
            if let destination {
                Text("Save moves this task to “\(destination.name)” with your edits.")
                    .font(.caption).foregroundStyle(.secondary)
                    .accessibilityIdentifier("task-move-summary")
            }
        }
    }

    private func choice(_ list: ItemList) -> some View {
        let chosen = list.id == selected
        let color = Color(hex: list.color)
        let ink = Color(hex: SilentSuite.labelStyle(label: list.name, custom: list.color).foreground)
        return Button { select(list.id) } label: {
            HStack(spacing: 8) {
                Circle().fill(color).frame(width: 10, height: 10)
                    .overlay(Circle().stroke(Color.white.opacity(0.4), lineWidth: 1))
                Text(verbatim: list.name).line(.xs, chosen ? .semibold : .medium)
            }
            .foregroundStyle(chosen ? ink : Look.muted)
            .padding(.horizontal, 13)
            .frame(height: 30)
            .panel(chosen ? color : Look.surface, line: chosen ? .clear : Look.border, radius: 15)
            .contentShape(.capsule).focusMark()
        }
        .buttonStyle(Bare())
        .accessibilityLabel(Text(verbatim: list.name))
        .accessibilityIdentifier("task-list-" + list.id)
        .accessibilityAddTraits(chosen ? .isSelected : [])
    }
}

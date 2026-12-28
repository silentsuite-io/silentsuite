// SPDX-License-Identifier: AGPL-3.0-only
import SwiftUI

/// The task page has a quick entry above its search field.
struct TaskTools: View {
    let model: AppModel
    @Bindable var state: WindowState
    @State private var title = ""
    @State private var due = TaskForm.Day(nil)
    @State private var choosing = false
    @State private var selectedDay = Date()
    @FocusState private var adding: Bool
    @FocusState private var searching: Bool

    private var destination: ItemList? {
        guard model.canChangeTasks else { return nil }
        let preferred = model.listChoices.defaults[.tasks]
        let writable = model.taskLists.filter(\.canWrite)
        return writable.first { $0.id == preferred } ?? writable.first
    }

    private var trimmed: String { title.trimmingCharacters(in: .whitespacesAndNewlines) }
    private static let addID = "quick-add-task"
    private var pending: Bool { state.changing.contains(Self.addID) }

    var body: some View {
        HStack(spacing: 8) {
            TextField("Add a task", text: $title,
                      prompt: Text(destination == nil ? "Read-only" : "Add a task...").foregroundStyle(Look.muted))
                .focused($adding)
                .field(isFocused: adding)
                .accessibilityLabel("Add a task")
                .accessibilityIdentifier("quick-task")
                .onSubmit(add)
            dueControl
            if due.isSet {
                IconButton(icon: .x, name: "Clear due date", kind: .quiet, box: 24) { due.isSet = false }
            }
            Button("Add", action: add)
                .buttonStyle(WebButton(kind: .main))
                .disabled(trimmed.isEmpty)
        }
        .disabled(destination == nil || pending)
        .onChange(of: model.account) {
            title = ""
            due.isSet = false
            choosing = false
        }
        TextField("Search tasks", text: $state.search, prompt: Text("Search tasks").foregroundStyle(Look.muted))
            .focused($searching)
            .field(isFocused: searching)
            .accessibilityLabel("Search tasks")
            .accessibilityIdentifier("search")
            .onChange(of: state.searchRequests) { searching = true }
            .onExitCommand { state.search = "" }
    }

    private var dueControl: some View {
        MenuButton(name: "Due", width: 160) {
            let today = CivilDate(state.display.today).gmtDate()
            return [
                .init(title: state.language.text("Today")) { setDue(today) },
                .init(title: "Tomorrow") {
                    if let tomorrow = SystemCalendar.gmt.date(byAdding: .day, value: 1, to: today) { setDue(tomorrow) }
                },
                .init(title: "Choose date...") {
                    selectedDay = due.isSet ? due.day : today
                    choosing = true
                }
            ]
        } label: {
            HStack(spacing: 6) {
                Icon(.calendar, 16)
                if due.isSet {
                    let date = due.day.formatted(Date.FormatStyle(locale: state.language.locale, timeZone: .gmt).weekday(.abbreviated).month(.abbreviated).day())
                    Text("Due \(date)")
                } else {
                    Text("Due")
                }
            }
        }
        .buttonStyle(WebButton())
        .accessibilityIdentifier("quick-due")
        .popover(isPresented: $choosing) {
            VStack(spacing: 12) {
                DatePicker("Due date", selection: $selectedDay, displayedComponents: .date)
                    .datePickerStyle(.graphical)
                    .labelsHidden()
                    .environment(\.timeZone, .gmt)
                    .environment(\.calendar, .pickerInGMT)
                Button("Apply") { setDue(selectedDay) }
                    .buttonStyle(WebButton(kind: .main, isSmall: true))
            }
            .fixedSize()
            .padding(12)
        }
    }

    private func setDue(_ date: Date) {
        due.day = date
        due.isSet = true
        choosing = false
    }

    private func add() {
        guard !pending, !trimmed.isEmpty, let list = destination, let account = model.account else { return }
        var form = TaskForm(listID: list.id)
        form.title = trimmed
        form.due = due
        let draft = form.draft
        Task {
            guard model.account == account, destination?.id == list.id, trimmed == draft.title else { return }
            await state.change(Self.addID, draft.title, read: model.readTasks) {
                let result = try await model.client.createTask(draft: draft, replaces: nil)
                // A waiting create is already kept by the core. Retrying it here would duplicate it.
                switch result {
                case .saved, .waiting:
                    if model.account == account {
                        title = ""
                        due.isSet = false
                    }
                case .refused, .conflict: break
                }
                return result
            }
        }
    }
}

private extension AppModel {
    var canChangeTasks: Bool {
        account != nil && !isLocked && !hasEnded && !tasksFailed && !preferences.signingOut
    }
}

/// The tasks of all lists that are shown, under the headings the core puts them in.
struct TasksView: View {
    let model: AppModel
    let state: WindowState
    @State private var selection: String?
    @State private var hovered: String?
    @State private var expanded: ExpandedTask?
    @FocusState private var listFocused: Bool
    @FocusState private var input: Input?
    private enum Input { case description, label }
    private var opened: Set<TaskGroup> {
        var groups = Set<TaskGroup>()
        if model.preferences.value?.tasksCompletedExpanded == true { groups.insert(.completed) }
        if model.preferences.value?.tasksCancelledExpanded == true { groups.insert(.cancelled) }
        if let expanded, expanded.editing { groups.insert(expanded.row.group) }
        return groups
    }

    private struct Heading: Identifiable {
        let id: TaskGroup
        let tasks: [TaskEntry]
    }

    var body: some View {
        let groups = self.groups
        List(selection: $selection) {
            ForEach(groups) { group in
                if group.id == .completed || group.id == .cancelled {
                    DisclosureGroup(isExpanded: isOpen(group.id)) {
                        rows(group)
                    } label: {
                        heading(group)
                    }
                } else {
                    heading(group)
                        .selectionDisabled()
                        .listRowInsets(EdgeInsets())
                        .listRowSeparator(.hidden)
                    rows(group)
                }
            }
        }
        .listStyle(.plain)
        .focused($listFocused)
        .environment(\.defaultMinListRowHeight, 0)
        .scrollContentBackground(.hidden)
        // The outline reserves space for the Completed and Cancelled disclosure triangles.
        .padding(.bottom, Look.Layout.contentPadding)
        .accessibilityLabel("Tasks")
        .contextMenu(forSelectionType: String.self) { ids in
            Button("Open") { open(ids.first) }
        } primaryAction: { ids in
            if input == nil { open(ids.first) }
        }
        .onKeyPress(.return) {
            guard input == nil, state.editor == nil, let task = selected(in: groups) else { return .ignored }
            open(task.id)
            return .handled
        }
        .onKeyPress(.space) {
            guard input == nil, state.editor == nil, let task = selected(in: groups), editable(task) else { return .ignored }
            setDone(task, task.progress != .completed)
            return .handled
        }
        .overlay {
            if model.isLocked, let expanded, expanded.editing {
                VStack {
                    Text("Connect to the internet to see your data.")
                    Button("Try Again") { Task { try? await model.client.syncNow() } }
                    actions(expanded)
                }
                .padding()
            } else if groups.isEmpty && !model.isLocked {
                if state.search.isEmpty {
                    EmptyPage(.squareCheckBig, "No Tasks")
                } else {
                    Text("No tasks match your search").line(.sm).foregroundStyle(Look.foreground)
                        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
                        .padding(.horizontal, Look.Layout.contentPadding)
                }
            }
        }
        .task(id: expanded?.token) { await expanded?.load() }
        .onChange(of: expanded?.editor.isClosed) {
            if expanded?.editor.isClosed == true { collapse() }
        }
        .onChange(of: expanded?.current) {
            if expanded?.current == false && !state.editingTaskRow { collapse() }
        }
        .onChange(of: model.account) { collapse() }
        .onDisappear {
            if !state.editingTaskRow { collapse() }
        }
        .onChange(of: state.editor) {
            if state.sheetEditor != nil { collapse() }
        }
        // The headings depend on the day.
        .task(id: state.today) { await model.readTasks() }
        .onChange(of: state.display.zone) { Task { await model.readTasks() } }
        .task(id: state.search) { await model.findTasks(state.search) }
    }

    private var groups: [Heading] {
        guard !model.isLocked else { return [] }
        var shown = model.tasks.filter { model.listChoices.hidden[.tasks]?.contains($0.listId) != true }
        // Keep the original row visible during a remote move, deletion or list reload.
        if let expanded, expanded.editing {
            if let index = shown.firstIndex(where: { $0.id == expanded.row.id }) {
                shown[index] = expanded.row
            } else {
                shown.append(expanded.row)
            }
        }
        let byGroup = Dictionary(grouping: shown, by: \.group)
        return TaskGroup.inOrder.compactMap { id in byGroup[id].map { Heading(id: id, tasks: $0) } }
    }

    /// The list keeps the selection of a task that is no longer on screen.
    private func selected(in groups: [Heading]) -> TaskEntry? {
        groups.filter { ($0.id != .completed && $0.id != .cancelled) || opened.contains($0.id) }
            .flatMap(\.tasks).first { $0.id == selection }
    }

    private func isOpen(_ group: TaskGroup) -> Binding<Bool> {
        Binding(get: { opened.contains(group) }, set: { expanded in
            guard !state.editingTaskRow else { return }
            let key = group == .completed ? "tasksCompletedExpanded" : "tasksCancelledExpanded"
            model.preferences.change(key, String(expanded), model: model)
        })
    }

    private func toggle(_ task: TaskEntry) {
        guard state.editor == nil, !model.isLocked, let account = model.account else { return }
        let alreadyOpen = expanded?.row.id == task.id
        collapse()
        selection = task.id
        listFocused = true
        if !alreadyOpen { expanded = ExpandedTask(task, account: account, model: model, state: state) }
    }

    private func collapse() {
        if expanded?.editing == true {
            state.editorHasChanges = false
            state.editor = nil
        }
        expanded?.editor.close()
        expanded = nil
        input = nil
    }

    private func open(_ id: String?) {
        guard state.editor == nil, !model.preferences.signingOut, !model.isLocked, let id, !state.changing.contains(id),
              let task = model.tasks.first(where: { $0.id == id }) else { return }
        collapse()
        state.editor = .task(id: id, readOnly: task.waiting)
    }

    private func setDone(_ task: TaskEntry, _ done: Bool) {
        guard let account = model.account else { return }
        Task {
            guard account == model.account, stillEditable(task) else { return }
            await state.change(task.id, task.title, read: model.readTasks) {
                try await model.client.setTaskDone(taskId: task.id, revision: task.revision, done: done)
            }
        }
    }

    private func editable(_ task: TaskEntry) -> Bool {
        state.editor == nil && model.canChangeTasks && task.canWrite && !task.waiting && !state.changing.contains(task.id)
    }

    private func stillEditable(_ task: TaskEntry) -> Bool {
        guard let current = model.tasks.first(where: { $0.id == task.id }) else { return false }
        return current.revision == task.revision && editable(current)
    }

    private func remove(_ task: TaskEntry) {
        guard let account = model.account, editable(task) else { return }
        Task {
            let alert = NSAlert()
            alert.messageText = String(localized: "Delete this task?")
            alert.informativeText = String(localized: "“\(task.title)” will be permanently deleted. This cannot be undone.")
            let delete = alert.addButton(withTitle: String(localized: "Delete Task"))
            delete.hasDestructiveAction = true
            delete.keyEquivalent = ""
            alert.addButton(withTitle: String(localized: "Cancel")).keyEquivalent = "\u{1b}"
            guard await alert.ask() == delete, account == model.account, stillEditable(task) else { return }
            await state.change(task.id, task.title, read: model.readTasks) {
                try await model.client.deleteTask(taskId: task.id, revision: task.revision, replaces: nil)
            }
        }
    }

    private func heading(_ group: Heading) -> some View {
        HStack(spacing: 4) {
            Text(state.language.text(group.id.name)).accessibilityIdentifier(state.language.string(group.id.name))
            Text("· \(group.tasks.count)")
        }
        .line(.xs, .medium)
        .foregroundStyle(Look.muted)
        .padding(.leading, 4)
        .padding(.bottom, 8)
    }

    private func rows(_ group: Heading) -> some View {
        ForEach(group.tasks, id: \.id) { task in
            let gap: CGFloat = task.id == group.tasks.last?.id ? 18 : 6
            row(task)
                // Cover the native selection fill in the outline gutter and row gap.
                // The card border still identifies the keyboard selection.
                .background {
                    // Completed and cancelled rows have an extra disclosure indent.
                    Look.background.padding(.horizontal, -64).padding(.bottom, -gap)
                        .allowsHitTesting(false)
                }
                .tag(task.id)
                .listRowSeparator(.hidden)
                .listRowBackground(Look.background)
                .listRowInsets(EdgeInsets(top: 0, leading: 0, bottom: gap, trailing: 2))
        }
    }

    private func row(_ task: TaskEntry) -> some View {
        let opened = expanded?.row.id == task.id
        return VStack(spacing: 0) {
            summary(task, opened: opened)
            if let expanded, opened {
                Look.border.frame(height: 1)
                detail(expanded)
            }
        }
        .panel(Look.surface, line: hovered == task.id ? Look.muted.opacity(0.3) : Look.border, radius: 8)
        .overlay {
            if selection == task.id && listFocused {
                RoundedRectangle(cornerRadius: 8, style: .circular)
                    .strokeBorder(Look.focusRing, lineWidth: 2)
                    .allowsHitTesting(false)
            }
        }
        .onHover { inside in
            if inside { hovered = task.id }
            else if hovered == task.id { hovered = nil }
        }
    }

    private func summary(_ task: TaskEntry, opened: Bool) -> some View {
        let closed = task.group == .completed || task.group == .cancelled
        let title = task.title.isEmpty ? String(localized: "Untitled") : task.title
        let active = !state.editingTaskRow && (hovered == task.id || (!opened && hovered == nil && selection == task.id))
        return HStack(spacing: 12) {
            Toggle(title, isOn: Binding(get: { task.progress == .completed }, set: { setDone(task, $0) }))
                .toggleStyle(TaskCheck())
                .disabled(!editable(task))
            VStack(alignment: .leading, spacing: 4) {
                HStack(spacing: 6) {
                    Text(title).line(.sm).strikethrough(closed)
                        .foregroundStyle(closed ? Look.muted : Look.foreground)
                    if task.repeats { Icon(.repeat2, 12, label: "Repeats").foregroundStyle(Look.muted) }
                    if task.waiting { ColorDot(color: Look.primary, isWaiting: true, size: 10) }
                }
                if !opened && !task.labels.isEmpty {
                    HStack(spacing: 4) {
                        ForEach(task.labels, id: \.self) { label in
                            HStack(spacing: 4) {
                                Icon(.tag, 12)
                                Text(label).line(.xs, .medium)
                            }
                            .foregroundStyle(.white)
                            .padding(.vertical, 2)
                            .padding(.horizontal, 8)
                            .background(labelColor(label), in: .capsule)
                        }
                    }
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .contentShape(.rect)
            .onTapGesture(count: 2) { open(task.id) }
            .onTapGesture { toggle(task) }
            .accessibilityAction(named: Text(opened ? "Collapse task" : "Expand task")) { toggle(task) }
            HStack(spacing: 8) {
                if !opened, let due = task.due {
                    Text(due.summary(in: state.display, language: state.language, closed: closed))
                        .accessibilityIdentifier("task-due")
                        .line(.xs)
                        .foregroundStyle(task.group == .overdue ? Look.dangerText :
                                         task.group == .today ? Color(light: 0xb45309, dark: 0xfbbf24) : Look.muted)
                }
                if !opened, let priority = task.priority {
                    Text(priority.name).line(.xs, .medium)
                        .foregroundStyle(priority.color)
                        .padding(.horizontal, 6).padding(.vertical, 2)
                        .background(priority.color.opacity(0.13), in: .rect(cornerRadius: 6))
                }
                HStack(spacing: 12) {
                    IconButton(icon: .pencil, name: "Edit task", kind: .quiet, box: 24) { open(task.id) }
                        .disabled(state.changing.contains(task.id))
                    if editable(task) {
                        IconButton(icon: .x, name: "Delete task", kind: .quiet, box: 24) { remove(task) }
                    }
                }
                .opacity(active ? 1 : 0)
                .disabled(!active)
                .accessibilityHidden(!active)
            }
            .fixedSize()
        }
        .padding(.horizontal, 13)
        .padding(.vertical, 11)
    }

    private func detail(_ task: ExpandedTask) -> some View {
        let form = task.fields
        return VStack(alignment: .leading, spacing: 12) {
            if task.details != nil {
                Group {
                    HStack(spacing: 16) {
                        TaskDueButton(due: form.due, display: state.display)
                            .disabled(!task.canChangeDueDay)
                        priority(form.priority)
                        Spacer(minLength: 0)
                    }
                    if !task.canChangeDueDay {
                        Text("This task needs a due time because its start has a time.")
                            .paragraph(.xs).foregroundStyle(Look.muted)
                    } else if task.details?.draft.due != nil && !form.wrappedValue.due.isSet {
                        Text("Removing the due date may also remove reminders tied to it.")
                            .paragraph(.xs).foregroundStyle(Look.muted)
                    }
                    TextEditor(text: form.notes)
                        .focused($input, equals: .description)
                        .accessibilityLabel("Description")
                        .accessibilityIdentifier("task-description")
                        .scrollContentBackground(.hidden)
                        .inter(.sm)
                        .padding(8)
                        .frame(height: 78)
                        .panel(Look.background, line: input == .description ? Look.primary : Look.border, radius: 6)
                    labels(form.labels)
                }
                .disabled(!task.canEdit)
            } else if task.editor.isBusy {
                ProgressView().controlSize(.small)
            }
            if let problem = task.editor.problem {
                Group {
                    switch problem {
                    case .conflict: Text("This was changed elsewhere. Your change is not saved.")
                    case .refused(let reason): Text(message(for: reason))
                    case .other(let text): Text(text)
                    }
                }
                .foregroundStyle(Look.dangerText)
                .accessibilityIdentifier("problem")
            } else if task.editing && !task.canEdit && !task.editor.isBusy && !model.hasEnded && !task.covered {
                Text("This task is no longer available for editing. Your changes have not been saved.")
                    .foregroundStyle(Look.dangerText)
            }
            if task.editing { actions(task) }
        }
        .padding(12)
    }

    private func actions(_ task: ExpandedTask) -> some View {
        HStack {
            if model.hasEnded {
                Button("Sign In") { state.isSigningInAgain = true }
            }
            Spacer()
            if task.editor.isBusy { ProgressView().controlSize(.small) }
            Button("Discard") {
                guard expanded === task, !task.editor.isBusy, !task.covered else { return }
                collapse()
            }
            .buttonStyle(WebButton(kind: .quiet, isSmall: true))
            .accessibilityIdentifier("discard-task-changes")
            Button("Save") { task.save() }
                .buttonStyle(WebButton(kind: .main, isSmall: true))
                .keyboardShortcut("s", modifiers: .command)
                .accessibilityIdentifier("save-task-changes")
                .disabled(!task.canEdit)
        }
        .disabled(task.editor.isBusy || task.covered)
    }

    private func priority(_ choice: Binding<TaskPriority?>) -> some View {
        let value = choice.wrappedValue
        let color = value?.color ?? Look.muted
        return MenuButton(name: "Priority", width: 128, isSmall: true) {
            [TaskPriority.urgent, .high, .medium, .low].map { item in
                WebMenu.Item(title: item.name, isChecked: value == item) { choice.wrappedValue = item }
            }
        } label: {
            HStack(spacing: 4) {
                Icon(.flag, 12)
                Text(value?.name ?? "Priority").line(.xs, .medium)
                Icon(.chevronDown, 12)
            }
            .foregroundStyle(color)
            .padding(.horizontal, 8).padding(.vertical, 2)
            .background(color.opacity(0.13), in: .rect(cornerRadius: 6))
            .focusMark()
        }
        .buttonStyle(Bare())
        .accessibilityLabel("Priority")
        .accessibilityValue(Text(value?.name ?? "None"))
        .accessibilityIdentifier("task-priority")
    }

    private func labels(_ form: Binding<LabelsForm>) -> some View {
        HStack(spacing: 8) {
            Icon(.tag, 14).foregroundStyle(Look.muted)
            HStack(spacing: 6) {
                if !form.wrappedValue.labels.isEmpty {
                    ScrollView(.horizontal) {
                        HStack(spacing: 6) {
                            ForEach(form.wrappedValue.labels, id: \.self) { label in
                                HStack(spacing: 4) {
                                    Icon(.tag, 12)
                                    Text(label).line(.xs, .medium)
                                    Button {
                                        form.wrappedValue.labels.removeAll { $0 == label }
                                    } label: {
                                        Icon(.x, 12, label: "Remove \(label)").frame(width: 16, height: 20).focusMark()
                                    }
                                    .buttonStyle(Bare())
                                    .accessibilityLabel("Remove \(label)")
                                }
                                .foregroundStyle(.white)
                                .padding(.horizontal, 8).padding(.vertical, 2)
                                .background(labelColor(label), in: .capsule)
                            }
                        }
                    }
                    .scrollIndicators(.hidden)
                    .frame(height: 24)
                }
                TextField("Add Label", text: form.typed, prompt: Text(verbatim: ""))
                    .textFieldStyle(.plain)
                    .accessibilityLabel("Add Label")
                    .accessibilityIdentifier("task-label")
                    .focused($input, equals: .label)
                    .onSubmit { form.wrappedValue.add() }
                    .frame(minWidth: 100)
            }
            .padding(.horizontal, 8)
            .frame(height: 38)
            .panel(Look.surface, line: input == .label ? Look.primary : Look.border, radius: 6)
        }
    }

    // Match the web default for labels without a user-assigned colour.
    private func labelColor(_ label: String) -> Color {
        let key = label.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        let hash = key.utf16.reduce(Int32(0)) { ($0 &* 31) &+ Int32($1) }
        let palette = WindowArea.calendar.palette
        return Color(hex: palette[Int(hash.magnitude) % palette.count].hex)
    }
}

private struct TaskDueButton: View {
    @Binding var due: TaskForm.Day
    let display: CalendarDisplay
    @State private var choosing = false
    @State private var proposed = Date()

    private var value: String {
        guard let day = due.date?.day else { return String(localized: "Due date") }
        let date = String(format: "%04d-%02d-%02d", day.year, day.month, day.day)
        return [date, due.timeText(in: display)].compactMap { $0 }.joined(separator: " ")
    }

    private func apply(_ date: Date) {
        var changed = due
        changed.day = date
        changed.isSet = true
        due = changed
        choosing = false
    }

    var body: some View {
        Button {
            proposed = due.isSet ? due.day : CivilDate(display.today).gmtDate()
            choosing = true
        } label: {
            HStack(spacing: 8) {
                Text(verbatim: value).lineLimit(1).truncationMode(.middle)
                Spacer(minLength: 0)
                Icon(.calendar, 16).foregroundStyle(Look.muted)
                    .frame(width: 34, height: 30).panel(Look.surface, radius: 6)
            }
            .inter(.xs)
            .padding(.leading, 8)
            .frame(minWidth: 152, maxWidth: due.timeText(in: display) == nil ? 152 : 260)
            .contentShape(.rect)
            .focusMark()
        }
        .buttonStyle(Bare())
        .accessibilityLabel("Due date")
        .accessibilityValue(Text(verbatim: value))
        .accessibilityIdentifier("task-date")
        .popover(isPresented: $choosing) {
            VStack(spacing: 12) {
                DatePicker("Due date", selection: $proposed, displayedComponents: .date)
                    .datePickerStyle(.graphical)
                    .labelsHidden()
                    .environment(\.timeZone, .gmt)
                    .environment(\.calendar, .pickerInGMT)
                HStack {
                    if due.isSet {
                        Button("Clear due date") {
                            due.isSet = false
                            choosing = false
                        }
                    }
                    Button("Tomorrow") {
                        let today = CivilDate(display.today).gmtDate()
                        if let tomorrow = SystemCalendar.gmt.date(byAdding: .day, value: 1, to: today) { apply(tomorrow) }
                    }
                    Button("Apply") { apply(proposed) }
                        .buttonStyle(WebButton(kind: .main, isSmall: true))
                }
            }
            .fixedSize()
            .padding(12)
        }
    }
}

private struct TaskCheck: ToggleStyle {
    func makeBody(configuration: Configuration) -> some View {
        Button { configuration.isOn.toggle() } label: {
            Circle()
                .strokeBorder(configuration.isOn ? Look.accentSolid : Look.muted.opacity(0.5), lineWidth: 2)
                .background(configuration.isOn ? Look.accentSolid : .clear, in: .circle)
                .overlay {
                    if configuration.isOn { Icon(.check, 12).foregroundStyle(.white) }
                }
                .frame(width: 20, height: 20)
                .contentShape(Rectangle())
                .focusMark()
        }
        .buttonStyle(Bare())
        .accessibilityRepresentation {
            Toggle(isOn: configuration.$isOn) { configuration.label }.toggleStyle(.checkbox).labelsHidden()
        }
    }
}

private extension TaskDate {
    func summary(in display: CalendarDisplay, language: AppLanguage, closed: Bool) -> String {
        let date = day.gmtDate()
        let today = CivilDate(display.today).gmtDate()
        let offset = SystemCalendar.gmt.dateComponents([.day], from: today, to: date).day ?? 0
        let label: String
        switch offset {
        case -1: label = String(localized: "Yesterday")
        case 0: label = language.string("Today")
        case 1: label = String(localized: "Tomorrow")
        case 2...6: label = String(localized: "In \(offset)d")
        default:
            if offset < -1 && !closed { return String(localized: "\(-offset)d overdue") }
            label = date.formatted(Date.FormatStyle(locale: language.locale, timeZone: .gmt).month(.abbreviated).day())
        }
        if case .timed(let at, _) = self { return label + " " + display.time(at) }
        return label
    }
}

extension TaskGroup {
    static let inOrder: [TaskGroup] = [.overdue, .today, .nextDays, .later, .noDate, .completed, .cancelled]

    var name: LocalizedStringResource {
        switch self {
        case .overdue: "Overdue"
        case .today: "Today"
        case .nextDays: "Next 7 days"
        case .later: "Later"
        case .noDate: "No date"
        case .completed: "Completed"
        case .cancelled: "Cancelled"
        }
    }
}

extension TaskPriority {
    var name: LocalizedStringResource {
        switch self {
        case .low: "Low"
        case .medium: "Medium"
        case .high: "High"
        case .urgent: "Urgent"
        }
    }

    @MainActor var color: Color {
        switch self {
        case .low: Look.primaryText
        case .medium: Color(light: 0xb45309, dark: 0xfbbf24)
        case .high: Color(light: 0xc2410c, dark: 0xfb923c)
        case .urgent: Look.dangerText
        }
    }
}

/// The list can recreate a cell or remove it during sync. Keep the draft with the page,
/// and reserve the window's editor slot as soon as the user actually changes a field.
@MainActor @Observable
private final class ExpandedTask {
    let token = UUID()
    let row: TaskEntry
    let account: AppModel.Account
    let editor: EditorState
    private(set) var details: TaskDetails?
    private var form: TaskForm
    private var model: AppModel { editor.model }
    private var state: WindowState { editor.window }

    init(_ row: TaskEntry, account: AppModel.Account, model: AppModel, state: WindowState) {
        self.row = row
        self.account = account
        editor = EditorState(model, state)
        form = TaskForm(listID: row.listId)
    }

    var editing: Bool { state.editor == .taskInRow(token) }
    var covered: Bool { state.isAskingToQuit || state.isSigningInAgain }
    var current: Bool {
        account == model.account && model.tasks.contains {
            $0.id == row.id && $0.revision == row.revision && $0.listId == row.listId &&
            $0.canWrite == row.canWrite && $0.waiting == row.waiting
        }
    }

    // A date-only picker cannot supply a missing time without changing the start.
    var canChangeDueDay: Bool {
        guard case .timed? = details?.draft.start else { return true }
        if case .timed? = details?.draft.due { return true }
        return false
    }

    private var writable: Bool {
        guard current, model.canChangeTasks, row.canWrite, !row.waiting, details?.canWrite == true,
              state.area == .tasks, !state.changing.contains(row.id), !state.isChecking,
              model.taskLists.contains(where: { $0.id == row.listId && $0.canWrite }) else { return false }
        return !model.waiting.contains { change in
            if case .forTask(let id, _, _) = change.content { return id == row.id }
            return false
        }
    }

    var canEdit: Bool {
        !editor.isClosed && !editor.isBusy && !covered && (state.editor == nil || editing) &&
            editor.problem != .conflict && writable
    }

    func load() async {
        guard details == nil, !editor.isBusy, current else { return }
        await editor.load {
            let item = try await model.client.taskDetails(taskId: row.id)
            guard !Task.isCancelled, !editor.isClosed, current, item.taskId == row.id,
                  item.revision == row.revision, item.draft.listId == row.listId else {
                editor.problem = .conflict
                return
            }
            details = item
            editor.revision = item.revision
            form = TaskForm(item.draft)
        }
    }

    var fields: Binding<TaskForm> {
        Binding(get: { self.form }, set: { next in
            guard self.canEdit, next.draft != self.form.draft || next.labels != self.form.labels else { return }
            if !self.editing {
                self.state.editor = .taskInRow(self.token)
                self.state.editorHasChanges = true
            }
            self.form = next
            self.editor.problem = nil
        })
    }

    func save() {
        guard editing, canEdit, let details else { return }
        let draft = form.draft
        guard draft != details.draft else { return editor.close() }
        editor.run {
            guard self.editing, self.writable else { return .conflict }
            let result = try await self.model.client.updateTask(
                taskId: details.taskId, revision: details.revision, draft: draft, replaces: nil)
            switch result {
            case .saved, .waiting: await self.model.readTasks()
            case .conflict, .refused: break
            }
            return result
        }
    }
}

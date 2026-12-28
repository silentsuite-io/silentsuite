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
    private var opened: Set<TaskGroup> {
        var groups = Set<TaskGroup>()
        if model.preferences.value?.tasksCompletedExpanded == true { groups.insert(.completed) }
        if model.preferences.value?.tasksCancelledExpanded == true { groups.insert(.cancelled) }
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
        .environment(\.defaultMinListRowHeight, 0)
        .scrollContentBackground(.hidden)
        // The outline reserves space for the Completed and Cancelled disclosure triangles.
        .padding(.bottom, Look.Layout.contentPadding)
        .accessibilityLabel("Tasks")
        .contextMenu(forSelectionType: String.self) { ids in
            Button("Open") { open(ids.first) }
        } primaryAction: { ids in
            open(ids.first)
        }
        .onKeyPress(.return) {
            guard let task = selected(in: groups) else { return .ignored }
            open(task.id)
            return .handled
        }
        .onKeyPress(.space) {
            guard let task = selected(in: groups), editable(task) else { return .ignored }
            setDone(task, task.progress != .completed)
            return .handled
        }
        .overlay {
            if groups.isEmpty {
                if state.search.isEmpty {
                    EmptyPage(.squareCheckBig, "No Tasks")
                } else {
                    Text("No tasks match your search").line(.sm).foregroundStyle(Look.foreground)
                        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
                        .padding(.horizontal, Look.Layout.contentPadding)
                }
            }
        }
        // The headings depend on the day.
        .task(id: state.today) { await model.readTasks() }
        .onChange(of: state.display.zone) { Task { await model.readTasks() } }
        .task(id: state.search) { await model.findTasks(state.search) }
    }

    private var groups: [Heading] {
        let shown = model.tasks.filter { model.listChoices.hidden[.tasks]?.contains($0.listId) != true }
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
            let key = group == .completed ? "tasksCompletedExpanded" : "tasksCancelledExpanded"
            model.preferences.change(key, String(expanded), model: model)
        })
    }

    private func open(_ id: String?) {
        guard let id, !state.changing.contains(id),
              let task = model.tasks.first(where: { $0.id == id }) else { return }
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
        model.canChangeTasks && task.canWrite && !task.waiting && !state.changing.contains(task.id)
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
            row(task)
                .tag(task.id)
                .listRowSeparator(.hidden)
                .listRowBackground(Color.clear)
                .listRowInsets(EdgeInsets(top: 0, leading: 0,
                                         bottom: task.id == group.tasks.last?.id ? 18 : 6, trailing: 2))
        }
    }

    private func row(_ task: TaskEntry) -> some View {
        let closed = task.group == .completed || task.group == .cancelled
        let title = task.title.isEmpty ? String(localized: "Untitled") : task.title
        let active = hovered == task.id || (hovered == nil && selection == task.id)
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
                if !task.labels.isEmpty {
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
            HStack(spacing: 8) {
                if let due = task.due {
                    Text(due.summary(in: state.display, language: state.language, closed: closed))
                        .accessibilityIdentifier("task-due")
                        .line(.xs)
                        .foregroundStyle(task.group == .overdue ? Look.dangerText :
                                         task.group == .today ? Color(light: 0xb45309, dark: 0xfbbf24) : Look.muted)
                }
                if let priority = task.priority {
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
        .panel(Look.surface, line: selection == task.id ? Look.primary :
               active ? Look.muted.opacity(0.3) : Look.border, radius: 8)
        .onHover { inside in
            if inside { hovered = task.id }
            else if hovered == task.id { hovered = nil }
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

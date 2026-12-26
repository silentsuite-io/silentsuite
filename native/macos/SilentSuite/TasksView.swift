// SPDX-License-Identifier: AGPL-3.0-only
import SwiftUI

/// The tasks of all lists that are shown, under the headings the core puts them in.
struct TasksView: View {
    let model: AppModel
    let state: WindowState
    @State private var selection: String?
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
                        Text(group.id.name).foregroundStyle(.secondary)
                    }
                } else {
                    Section { rows(group) } header: { Text(group.id.name) }
                }
            }
        }
        .scrollContentBackground(.hidden)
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
            guard let task = selected(in: groups), task.canWrite else { return .ignored }
            setDone(task, task.progress != .completed)
            return .handled
        }
        .overlay {
            if groups.isEmpty {
                if state.search.isEmpty {
                    EmptyPage(.squareCheckBig, "No Tasks")
                } else {
                    EmptyPage(.search, "No Results")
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
        if let id { state.editor = .task(id: id) }
    }

    private func setDone(_ task: TaskEntry, _ done: Bool) {
        Task {
            await state.change(task.id, task.title, read: model.readTasks) {
                try await model.client.setTaskDone(taskId: task.id, revision: task.revision, done: done)
            }
        }
    }

    private func rows(_ group: Heading) -> some View {
        ForEach(group.tasks, id: \.id) { task in row(task).tag(task.id) }
    }

    private func row(_ task: TaskEntry) -> some View {
        let isClosed = task.group == .completed || task.group == .cancelled
        let title = task.title.isEmpty ? String(localized: "Untitled") : task.title
        return HStack(spacing: 8) {
            Toggle(title, isOn: Binding(get: { task.progress == .completed }, set: { setDone(task, $0) }))
                .toggleStyle(.checkbox)
                .labelsHidden()
                .disabled(!task.canWrite)
            ColorDot(color: color(of: task), isWaiting: task.waiting, size: 8)
            Text(title)
                .strikethrough(isClosed)
                .foregroundStyle(isClosed ? .secondary : .primary)
            if task.repeats {
                Image(systemName: "repeat")
                    .foregroundStyle(.secondary)
                    .accessibilityLabel("Repeats")
            }
            Spacer()
            ForEach(task.labels, id: \.self) { label in
                Text(label)
                    .inter(.xs)
                    .padding(.horizontal, 6)
                    .padding(.vertical, 1)
                    .background(Look.primary.opacity(0.1), in: .capsule)
            }
            if let due = task.due {
                Text(due.text(in: state.display)).foregroundStyle(task.group == .overdue ? AnyShapeStyle(Look.dangerText) : AnyShapeStyle(.secondary))
            }
            if let priority = task.priority {
                Image(systemName: "flag.fill")
                    .foregroundStyle(priority.color)
                    .help(Text(priority.name))
                    .accessibilityLabel(Text(priority.name))
            }
        }
        .lineLimit(1)
    }

    private func color(of task: TaskEntry) -> Color {
        model.taskLists.first { $0.id == task.listId }.map { Color(hex: $0.color) } ?? .secondary
    }
}

extension TaskGroup {
    static let inOrder: [TaskGroup] = [.overdue, .today, .nextDays, .later, .noDate, .completed, .cancelled]

    var name: LocalizedStringResource {
        switch self {
        case .overdue: "Overdue"
        case .today: "Today"
        case .nextDays: "Next 7 Days"
        case .later: "Later"
        case .noDate: "No Date"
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

    var color: Color {
        switch self {
        case .low: .green
        case .medium: .yellow
        case .high: .orange
        case .urgent: .red
        }
    }
}

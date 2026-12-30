// SPDX-License-Identifier: AGPL-3.0-only
import SwiftUI

struct PlanningPanel: View {
    let model: AppModel
    let state: WindowState
    @Bindable var plan: TaskPlanning

    private enum Focus: Hashable {
        case open, close, place(String), date, filter
    }

    private struct Request: Equatable {
        let generation: Int
        let refresh: Int
        let zone: String
        let today: Date
    }

    @FocusState private var focus: Focus?
    @GestureState private var dragging = false
    @State private var drag: TaskPlanning.Slot?
    @State private var dragGrid: TaskPlanning.Grid?
    @State private var cancelled = false
    @State private var keys: Any?

    var body: some View {
        Group {
            if plan.open {
                panel
                    .frame(width: 288)
                    .task(id: Request(generation: model.listGeneration, refresh: plan.refresh,
                                      zone: state.display.zone, today: state.today)) {
                        await plan.readTasks(model, state)
                    }
            } else {
                VStack {
                    Button {
                        plan.open = true
                        focus = .close
                    } label: {
                        VStack(spacing: 8) {
                            Icon(.panelRightOpen, 20, label: "Show tasks sidebar")
                            Text("Tasks").line(.xs, .medium).fixedSize().rotationEffect(.degrees(90))
                                .frame(width: 20, height: 36)
                        }
                        .padding(8).foregroundStyle(Look.muted).contentShape(.rect).focusMark()
                    }
                    .buttonStyle(Bare())
                    .help("Show tasks")
                    .accessibilityLabel("Show tasks sidebar")
                    .accessibilityIdentifier("planning-open")
                    .focused($focus, equals: .open)
                    Spacer()
                }
                .padding(.top, 12).frame(width: 56)
            }
        }
        .frame(maxHeight: .infinity, alignment: .top)
        .background(Look.surface)
        .overlay(alignment: .leading) { Look.border.frame(width: 1) }
        .onChange(of: state.mode) { cancel() }
        .onChange(of: state.display.zone) { cancel() }
        .onChange(of: state.editor != nil || state.listEditing.field != nil) { _, editing in
            if editing { cancel() }
        }
        .onChange(of: plan.refresh) {
            DispatchQueue.main.async {
                if plan.open && !state.planningBusy && plan.armed == nil && KeyUse.shared.isOn { focus = .filter }
            }
        }
        .onChange(of: dragging) {
            if dragging {
                keys = NSEvent.addLocalMonitorForEvents(matching: .keyDown) { event in
                    guard event.keyCode == 53, drag != nil else { return event }
                    cancelled = true
                    drag = nil
                    return nil
                }
            } else {
                resetDrag()
            }
        }
        .onDisappear {
            plan.armed = nil
            resetDrag()
        }
    }

    private var panel: some View {
        VStack(alignment: .leading, spacing: 12) {
            VStack(alignment: .leading, spacing: 4) {
                HStack {
                    Text("Tasks").line(.sm, .semibold).accessibilityAddTraits(.isHeader)
                    Spacer()
                    IconButton(icon: .panelRightClose, name: "Hide tasks sidebar", kind: .quiet, box: 24) {
                        cancel()
                        plan.open = false
                        focus = .open
                    }
                    .help("Hide tasks")
                    .accessibilityIdentifier("planning-close")
                    .focused($focus, equals: .close)
                }
                hint.paragraph(.xs).foregroundStyle(Look.muted)
                if let note = plan.note {
                    Text(verbatim: note).paragraph(.xs).accessibilityIdentifier("planning-result")
                }
            }
            .padding(.bottom, 8)
            VStack(alignment: .leading, spacing: 4) {
                Text("Add events to").line(.xs).foregroundStyle(Look.muted)
                calendar(Binding(get: { plan.selected(model) ?? "" }, set: { plan.calendarID = $0 }),
                         name: "Add events to", id: "planning-calendar")
                    .controlSize(.large)
                    .disabled(plan.armed != nil)
            }
            Toggle("Show tasks labelled “Scheduled”", isOn: $plan.showScheduled)
                .toggleStyle(.checkbox).inter(.xs).foregroundStyle(Look.muted)
                .accessibilityIdentifier("planning-scheduled")
                .focused($focus, equals: .filter)
                .onChange(of: plan.showScheduled) { cancel() }
            ScrollViewReader { reader in
                ScrollView {
                    VStack(alignment: .leading, spacing: 4) {
                        let tasks = plan.listed(model)
                        if plan.readFailed {
                            Text("Couldn’t load tasks. Close and reopen the panel.").paragraph(.xs)
                        } else if tasks.isEmpty {
                            Text("No open tasks to plan.").paragraph(.xs)
                        }
                        ForEach(tasks, id: \.id) { task in row(task).id(task.id) }
                    }
                    .padding(3)
                }
                .padding(-3)
                .onChange(of: plan.armed?.task.id) { previous, id in
                    if let id {
                        reader.scrollTo(id)
                        focus = .date
                    } else if let previous, !state.planningBusy, state.editor == nil, state.listEditing.field == nil {
                        // The Place button replaces Cancel as the date field disappears.
                        DispatchQueue.main.async {
                            guard plan.armed == nil, !state.planningBusy, plan.canPlace(model, state),
                                  state.editor == nil, state.listEditing.field == nil else { return }
                            focus = .place(previous)
                        }
                    }
                }
            }
        }
        .padding(12)
        .accessibilityElement(children: .contain)
        .accessibilityLabel("Tasks to plan")
    }

    private var hint: Text {
        if state.mode != .week { return Text("Switch to the week view to place tasks in a time slot.") }
        if drag != nil { return Text("Drop on a time slot. Press Escape to cancel.") }
        if !plan.canPlace(model, state) && !state.planningBusy {
            return Text("Finish editing, review any warnings and sync changes before placing tasks.")
        }
        return Text("Drag a task into a time slot, or choose Place and then click a slot.")
    }

    private func calendar(_ binding: Binding<String>, name: LocalizedStringKey, id: String) -> some View {
        let calendars = plan.calendars(model)
        return Picker(name, selection: binding) {
            if !calendars.contains(where: { $0.id == binding.wrappedValue }) {
                Text(calendars.isEmpty ? "No calendar available" : "Choose calendar").tag(binding.wrappedValue)
            }
            ForEach(calendars, id: \.id) { calendar in
                Text(verbatim: calendar.name).tag(calendar.id)
            }
        }
        .labelsHidden()
        .accessibilityLabel(Text(name))
        .accessibilityIdentifier(id)
        .disabled(calendars.isEmpty)
    }

    private func row(_ task: TaskEntry) -> some View {
        let armed = plan.armed?.task.id == task.id
        let usable = plan.canPlace(model, state) && task.canWrite && !task.waiting &&
            !task.repeats && plan.selected(model) != nil
        let title = task.title.isEmpty ? "Untitled" : task.title
        return VStack(alignment: .leading, spacing: 2) {
            HStack(spacing: 6) {
                HStack(alignment: .firstTextBaseline, spacing: 3) {
                    Text(verbatim: title).line(.sm)
                    if let due = task.due {
                        Text(verbatim: "· Due " + dueLabel(due)).line(.xs).fixedSize()
                            .foregroundStyle(task.group == .overdue ? Look.dangerText : Look.muted)
                    }
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                .contentShape(.rect)
                .help(title)
                .gesture(localDrag(task), including: usable && plan.armed == nil ? .all : .none)
                if armed {
                    Button { cancel() } label: { action("Cancel") }
                        .keyboardShortcut(.cancelAction)
                        .accessibilityLabel(Text(verbatim: "Cancel placing " + title))
                        .accessibilityIdentifier("planning-cancel")
                } else {
                    Button {
                        guard let slot = plan.slot(for: task, model, state) else { return }
                        plan.note = nil
                        plan.armed = slot
                    } label: { action("Place") }
                    .accessibilityLabel(Text(verbatim: "Place " + title))
                    .accessibilityIdentifier("planning-place-" + task.id)
                    .focused($focus, equals: .place(task.id))
                    .disabled(!usable)
                }
            }
            .buttonStyle(Bare())
            if task.repeats {
                Text("Repeating tasks can’t be planned yet.").paragraph(.xs).foregroundStyle(Look.muted)
            } else if !task.canWrite {
                let readOnly = model.taskLists.first { $0.id == task.listId }?.canWrite == false
                Text(readOnly ? "This task list is read-only." : "This task is read-only.")
                    .paragraph(.xs).foregroundStyle(Look.muted)
            }
            if armed, let slot = plan.armed {
                // Pickers may read or commit while SwiftUI removes the form. Never
                // unwrap a cleared slot or apply its final edit to a reopened form.
                form(Binding(get: {
                    guard let current = plan.armed, current.id == slot.id else { return slot }
                    return current
                }, set: { updated in
                    if plan.armed?.id == slot.id { plan.armed = updated }
                }))
                .id(slot.id)
            }
        }
        .padding(.horizontal, 9).padding(.vertical, 7)
        .panel(armed ? Look.primary.opacity(0.1) : Look.background,
               line: armed ? Look.primary : Look.border, radius: 6)
        .opacity(usable || armed ? 1 : 0.65)
    }

    private func action(_ label: LocalizedStringKey) -> some View {
        Text(label).line(.xs, .medium).foregroundStyle(Look.primaryText)
            .padding(.horizontal, 6).frame(height: 20).contentShape(.rect).focusMark()
    }

    private func dueLabel(_ due: TaskDate) -> String {
        let day = due.day.gmtDate()
        let today = CivilDate(state.today).gmtDate()
        let distance = SystemCalendar.gmt.dateComponents([.day], from: today, to: day).day ?? 0
        switch distance {
        case -1: return "yesterday"
        case 0: return "today"
        case 1: return "tomorrow"
        case 2...6: return day.formatted(Date.FormatStyle(timeZone: .gmt).weekday(.abbreviated))
        default: return day.formatted(Date.FormatStyle(timeZone: .gmt).month(.abbreviated).day())
        }
    }

    private func form(_ slot: Binding<TaskPlanning.Slot>) -> some View {
        VStack(alignment: .leading, spacing: 4) {
            line("Date") {
                DatePicker("Date", selection: slot.start, displayedComponents: .date)
                    .labelsHidden().accessibilityLabel("Date")
                    .accessibilityIdentifier("planning-date")
                    .focused($focus, equals: .date)
            }
            line("Start") {
                DatePicker("Start", selection: slot.start, displayedComponents: .hourAndMinute)
                    .labelsHidden().accessibilityLabel("Start")
                    .accessibilityIdentifier("planning-start")
            }
            line("Duration") {
                TextField("Duration", text: slot.duration)
                    .accessibilityLabel("Duration in minutes")
                    .accessibilityIdentifier("planning-duration")
                    .frame(width: 64)
                Text("minutes").line(.xs).foregroundStyle(Look.muted)
            }
            line("Calendar") {
                calendar(slot.calendarID, name: "Calendar", id: "planning-target")
            }
            if slot.wrappedValue.minutes == nil {
                Text("Enter a whole number of minutes from 5 to 1440.").paragraph(.xs).foregroundStyle(Look.dangerText)
            }
            HStack {
                Button("Add") {
                    if let current = plan.armed { plan.place(current, model, state) }
                }
                .buttonStyle(WebButton(kind: .main, isSmall: true))
                .accessibilityIdentifier("planning-add")
                .disabled(slot.wrappedValue.minutes == nil || !plan.canPlace(model, state) ||
                          !plan.calendars(model).contains { $0.id == slot.wrappedValue.calendarID })
                Text("Or click a time slot. Press Escape to cancel.").paragraph(.xs).foregroundStyle(Look.muted)
            }
        }
        .environment(\.timeZone, .gmt)
        .environment(\.calendar, .pickerInGMT)
    }

    private func line(_ label: LocalizedStringKey, @ViewBuilder content: () -> some View) -> some View {
        HStack(spacing: 4) {
            Text(label).line(.xs).foregroundStyle(Look.muted).frame(width: 56, alignment: .leading)
            content()
        }
        .frame(minHeight: 23)
    }

    private func cancel() {
        plan.armed = nil
        if dragging { cancelled = true }
        drag = nil
    }

    private func resetDrag() {
        keys.map(NSEvent.removeMonitor)
        keys = nil
        drag = nil
        dragGrid = nil
        cancelled = false
    }

    private func localDrag(_ task: TaskEntry) -> some Gesture {
        DragGesture(minimumDistance: 8, coordinateSpace: .global)
            .updating($dragging) { _, value, _ in value = true }
            .onChanged { _ in
                guard !cancelled, drag == nil, plan.armed == nil else { return }
                drag = plan.slot(for: task, model, state)
                dragGrid = plan.grid
            }
            .onEnded { value in
                guard !cancelled, var slot = drag, slot.task == task, plan.armed == nil,
                      let grid = dragGrid, plan.viewport.contains(value.location) else { return }
                guard grid == plan.grid, grid.zone == state.display.zone,
                      grid.days == state.days(for: .week), let date = grid.date(at: value.location) else {
                    plan.note = String(localized: "The calendar changed. Drop the task again. No event was added.")
                    return
                }
                slot.start = date
                plan.place(slot, model, state)
            }
    }
}

// SPDX-License-Identifier: AGPL-3.0-only
import SwiftUI

extension AppModel {
    var planningSession: SessionState? {
        guard case .signedIn(_, _, false, .readWrite, true) = session,
              !isLocked, !preferences.signingOut, listChoices.ready else { return nil }
        return session
    }
}

/// One instance per login, owned by ListChoices. No task identifier leaves this window during a drag.
@MainActor @Observable
final class TaskPlanning {
    static let key = "calendar.planning"
    private var session: SessionState?
    private(set) var enabled = false
    private(set) var action = PlannedTaskAction.label
    private(set) var minutes = 30
    private(set) var settingsError: String?
    var needsSettingsRead: Bool { session == nil && settingsError != nil }
    var open = false
    var showScheduled = false
    var calendarID: String?
    var warning: String?
    var note: String?
    private(set) var tasks: [TaskEntry] = []
    private(set) var readFailed = false
    private(set) var refresh = 0

    struct Slot {
        let id = UUID()
        let task: TaskEntry
        let zone: String
        var start: Date  // Wall clock in GMT, like the event editor.
        var duration: String
        var calendarID: String

        var minutes: Int32? {
            guard let minutes = Int32(duration), (5...1440).contains(minutes) else { return nil }
            return minutes
        }
    }

    var armed: Slot?

    // Coordinates belong to the same window and never go on the system pasteboard.
    struct Grid: Equatable {
        let frame: CGRect
        let days: [Date]
        let first: Int
        let count: Int
        let zone: String

        func date(at point: CGPoint) -> Date? {
            guard frame.contains(point), frame.width > 0, frame.height > 0 else { return nil }
            let index = Int((point.x - frame.minX) * CGFloat(days.count) / frame.width)
            guard days.indices.contains(index) else { return nil }
            let halfHours = (point.y - frame.minY) * CGFloat(count * 2) / frame.height
            let minutes = first * 60 + min(count * 2 - 1, Int(halfHours.rounded())) * 30
            return CivilDate(days[index]).gmtDate().addingTimeInterval(Double(minutes * 60))
        }
    }

    @ObservationIgnored var grid: Grid?
    @ObservationIgnored var viewport = CGRect.zero

    private func owns(_ model: AppModel, _ owner: SessionState) -> Bool {
        model.listChoices.planning === self && model.planningSession == owner
    }

    func visible(_ model: AppModel) -> Bool {
        guard let session else { return false }
        return enabled && owns(model, session)
    }

    func load(_ model: AppModel) async {
        guard let owner = model.planningSession else {
            session = nil
            enabled = false
            armed = nil
            open = false
            tasks = []
            return
        }
        guard session != owner else { return }
        settingsError = nil
        do {
            let on = try await model.client.deviceValue(name: Self.key)
            let choice = try await model.client.deviceValue(name: Self.key + ".action")
            let length = try await model.client.deviceValue(name: Self.key + ".minutes")
            guard !Task.isCancelled, owns(model, owner) else { return }
            enabled = on == "true"
            action = choice == "delete" ? .delete : choice == "complete" ? .complete : .label
            minutes = Int(length ?? "").flatMap { (5...1440).contains($0) ? $0 : nil } ?? 30
            session = owner
            settingsError = nil
        } catch {
            guard !Task.isCancelled, owns(model, owner) else { return }
            settingsError = "Couldn’t read planning settings on this Mac."
        }
    }

    private func ready(_ sync: SyncStatus) -> Bool {
        guard sync.phase == .idle, sync.waitingChanges == 0,
              sync.copyState == .kept || sync.copyState == .notKept else { return false }
        if sync.lastSynced != nil { return true }
        // Only the built-in sample starts populated without a first sync.
        guard case .signedIn("demo@example.com", "https://sync.example.com", false, .readWrite, true) = session
        else { return false }
        return CommandLine.arguments.contains("--demo")
    }

    private func available(_ model: AppModel, _ state: WindowState) -> Bool {
        guard let session, owns(model, session), let sync = model.sync, ready(sync),
              model.waiting.isEmpty, !model.failed, !model.tasksFailed, !model.preferences.busy,
              state.canOpenAccountSettings(model), state.activeNote == nil else { return false }
        return true
    }

    func canConfigure(_ model: AppModel, _ state: WindowState) -> Bool {
        !state.planningBusy && available(model, state) && state.area == .settings &&
            (state.settingsTopic == .experimental || state.settingsTopic == .extras)
    }

    enum Change {
        case enabled(Bool), action(PlannedTaskAction), minutes(Int)
    }

    func change(_ change: Change, _ model: AppModel, _ state: WindowState) {
        guard let session, canConfigure(model, state) else { return }
        let name: String
        let value: String
        switch change {
        case .enabled(let on):
            guard !on || state.settingsTopic == .experimental else { return }
            name = Self.key
            value = on ? "true" : "false"
        case .action(let choice):
            guard enabled else { return }
            name = Self.key + ".action"
            value = choice == .delete ? "delete" : choice == .complete ? "complete" : "label"
        case .minutes(let length):
            guard enabled, (5...1440).contains(length) else { return }
            name = Self.key + ".minutes"
            value = String(length)
        }
        state.planningBusy = true
        Task {
            defer { state.planningBusy = false }
            do {
                guard ready(try await model.client.syncStatus()),
                      try await model.client.sessionState() == session, owns(model, session),
                      available(model, state) else { throw CoreError.AccessUnconfirmed }
                try await model.client.setDeviceValue(name: name, value: value)
                guard owns(model, session) else { return }
                switch change {
                case .enabled(let on):
                    enabled = on
                    open = false
                    armed = nil
                case .action(let choice): action = choice
                case .minutes(let length): minutes = length
                }
                settingsError = nil
            } catch {
                guard owns(model, session) else { return }
                settingsError = "Couldn’t save this planning setting. Check your connection and account."
            }
        }
    }

    func calendars(_ model: AppModel) -> [Calendar] {
        // A writable share can accept events without granting permission to rename the calendar.
        model.calendars.filter(\.canWrite)
    }

    func selected(_ model: AppModel) -> String? {
        let choices = calendars(model)
        if let calendarID { return choices.contains { $0.id == calendarID } ? calendarID : nil }
        let preferred = model.listChoices.defaults[.calendar]
        return choices.first { $0.id == preferred }?.id ?? choices.first?.id
    }

    func listed(_ model: AppModel) -> [TaskEntry] {
        tasks.filter {
            $0.progress != .completed && $0.progress != .cancelled &&
                model.listChoices.hidden[.tasks]?.contains($0.listId) != true &&
                (showScheduled || !$0.labels.contains { $0.lowercased() == "scheduled" })
        }
    }

    func readTasks(_ model: AppModel, _ state: WindowState) async {
        guard visible(model), open else { return }
        let zone = state.display.zone
        do {
            // The Tasks page may still have a search applied.
            let rows = try await model.client.tasks(search: "", today: CivilDate(state.today), displayZone: zone)
            guard !Task.isCancelled, visible(model), open, state.display.zone == zone else { return }
            tasks = rows
            readFailed = false
            if let armed, !listed(model).contains(armed.task) {
                self.armed = nil
                note = "The task changed. Check it before placing it."
            }
        } catch {
            guard !Task.isCancelled, visible(model) else { return }
            tasks = []
            armed = nil
            readFailed = true
        }
    }

    func canPlace(_ model: AppModel, _ state: WindowState) -> Bool {
        visible(model) && open && state.area == .calendar && state.mode == .week &&
            warning == nil && available(model, state) && state.display.zone == model.display.zone
    }

    func slot(for task: TaskEntry, _ model: AppModel, _ state: WindowState) -> Slot? {
        guard !state.planningBusy, canPlace(model, state), let id = selected(model),
              task.canWrite, !task.waiting, !task.repeats, listed(model).contains(task) else { return nil }
        let day = state.dayForNewEvent
        let hour = state.isToday(day) ? state.display.clock.component(.hour, from: Clock.now) + 1 : 9
        return Slot(task: task, zone: state.display.zone,
                    start: CivilDate(day).gmtDate().addingTimeInterval(Double(hour * 3600)),
                    duration: String(minutes), calendarID: id)
    }

    private func valid(_ slot: Slot, _ model: AppModel, _ state: WindowState) -> Bool {
        canPlace(model, state) && slot.zone == state.display.zone && slot.task.canWrite &&
            !slot.task.waiting && !slot.task.repeats && listed(model).contains(slot.task) &&
            calendars(model).contains { $0.id == slot.calendarID }
    }

    func place(_ slot: Slot, _ model: AppModel, _ state: WindowState) {
        guard !state.planningBusy, let session, valid(slot, model, state) else { return }
        guard let length = slot.minutes else {
            note = "Enter a whole number of minutes from 5 to 1440."
            return
        }
        let placement = TaskPlacement(calendarId: slot.calendarID, start: CivilDateTime(gmt: slot.start),
                                      zone: slot.zone, minutes: length, action: action)
        state.planningBusy = true
        armed = nil
        note = "Adding…"
        // This save must finish even if the user resizes the window or the panel goes away.
        Task {
            defer {
                state.planningBusy = false
                refresh += 1
            }
            let client = model.client
            let task = slot.task
            var submitted = false
            do {
                guard owns(model, session), valid(slot, model, state) else { throw CoreError.AccessUnconfirmed }
                let current = try await client.taskDetails(taskId: task.id)
                guard owns(model, session), current.taskId == task.id, current.revision == task.revision,
                      current.canWrite, !current.repeats, current.draft.listId == task.listId,
                      current.draft.progress != .completed, current.draft.progress != .cancelled else {
                    note = "Task changed. No event was added."
                    return
                }
                if placement.action == .delete {
                    guard !current.hasRelations else {
                        note = "Linked tasks can’t be deleted. Choose a different action in Settings."
                        return
                    }
                    guard owns(model, session), valid(slot, model, state) else { throw CoreError.AccessUnconfirmed }
                    let alert = NSAlert()
                    alert.messageText = "Delete “\(task.title)” after adding the event?"
                    alert.informativeText = Self.deleteWarning
                    alert.addButton(withTitle: "Cancel").keyEquivalent = "\u{1b}"
                    let remove = alert.addButton(withTitle: "Add and Delete Task")
                    remove.hasDestructiveAction = true
                    guard await alert.ask() == remove else {
                        note = nil
                        return
                    }
                }
                guard owns(model, session), valid(slot, model, state) else { throw CoreError.AccessUnconfirmed }
                let targets = try await client.calendars()
                guard let target = targets.first(where: { $0.id == slot.calendarID && $0.canWrite }),
                      ready(try await client.syncStatus()), try await client.sessionState() == session,
                      owns(model, session), valid(slot, model, state), action == placement.action else {
                    throw CoreError.AccessUnconfirmed
                }
                submitted = true
                let result = try await client.planTask(session: session, taskId: task.id,
                                                       revision: task.revision, placement: placement)
                guard model.listChoices.planning === self else { return }
                // Never offer the pre-save revision again while the task list refreshes.
                tasks.removeAll { $0.id == task.id && $0.revision == task.revision }
                let day = slot.start.formatted(Date.FormatStyle(timeZone: .gmt).month(.abbreviated).day())
                let when = day + " " + state.display.time(placement.start) + " " + placement.zone
                let hidden = model.listChoices.hidden[.calendar]?.contains(target.id) == true
                let name = target.name.isEmpty ? "the calendar" : target.name
                let added = "Added \(when) to \(name)." + (hidden ? " This calendar is hidden." : "")
                finish(result, added: added, action: placement.action)
            } catch {
                guard model.listChoices.planning === self else { return }
                note = nil
                let notAdded = String(localized: "Couldn’t verify this placement. Check the task, calendar and sync status. No event was added.")
                let uncertain = String(localized: "Event not confirmed. Check the calendar and task after sync. Don’t repeat this placement.")
                if !submitted {
                    note = notAdded
                } else if let core = error as? CoreError {
                    switch core {
                    case .InvalidInput:
                        note = String(localized: "Choose a valid, unambiguous start and end time in the calendar time zone.")
                    case .ReadOnly, .AccessUnconfirmed, .Unsupported, .NotFound, .WaitingChanges:
                        note = notAdded
                    default:
                        warning = uncertain
                    }
                } else {
                    warning = uncertain
                }
            }
        }
    }

    static let deleteWarning = "Deleting removes the original task. Other task details, including the due date and priority, will be lost."

    // The two writes are independent. Never turn a task failure into a second calendar write.
    private func finish(_ result: TaskPlacementResult, added: String, action: PlannedTaskAction) {
        note = nil
        switch result.event {
        case .conflict: note = "Task changed. No event was added."
        case .refused(let reason, _): note = "No event was added. " + message(for: reason)
        case .waiting:
            warning = "Event queued for sync. The task was left unchanged. Don’t repeat this placement."
        case .saved:
            switch result.task {
            case .saved?:
                switch action {
                case .label: note = added + " Task still open, labelled “Scheduled”."
                case .complete: note = added + " Task marked completed."
                case .delete: note = added + " Task deleted."
                }
            case .waiting?:
                warning = added + " Task change queued for sync. Don’t repeat this placement."
            case .conflict?, .refused?:
                warning = added + " The task wasn’t updated. Check the task. Don’t repeat this placement."
            case nil:
                warning = added + " Task update not confirmed. Check the task after sync. Don’t repeat this placement."
            }
        }
    }
}

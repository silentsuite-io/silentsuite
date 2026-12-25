// SPDX-License-Identifier: AGPL-3.0-only
import AppKit
import Observation

enum CalendarMode: CaseIterable {
    case month, week, agenda

    var title: LocalizedStringResource {
        switch self {
        case .month: "Month"
        case .week: "Week"
        case .agenda: "Agenda"
        }
    }
}

/// What the window is about, as the sidebar offers it.
enum WindowArea: CaseIterable {
    case calendar, tasks, contacts

    var title: LocalizedStringResource {
        switch self {
        case .calendar: "Calendar"
        case .tasks: "Tasks"
        case .contacts: "Contacts"
        }
    }

    var symbol: String {
        switch self {
        case .calendar: "calendar"
        case .tasks: "checklist"
        case .contacts: "person.2"
        }
    }

    /// For screen readers: the calendars, task lists or address books in the sidebar.
    var collectionsTitle: LocalizedStringResource {
        switch self {
        case .calendar: "Shown Calendars"
        case .tasks: "Shown Tasks"
        case .contacts: "Shown Contacts"
        }
    }

    var newTitle: LocalizedStringResource {
        switch self {
        case .calendar: "New Event"
        case .tasks: "New Task"
        case .contacts: "New Contact"
        }
    }
}

/// Why a change is not saved.
enum SaveProblem: Hashable {
    case conflict
    case refused(RefusalReason)
    case other(String)
}

enum EditorTarget: Hashable, Identifiable {
    case new(Date)
    case existing(occurrenceID: String)
    case newTask
    case task(id: String)
    case newContact
    case contact(id: String)
    /// A change that the core keeps because it was not saved, and why.
    case kept(WaitingChange, SaveProblem)

    var id: Self { self }
}

/// What the window shows. The toolbar, the menu bar and the views share it.
@MainActor @Observable
final class WindowState {
    var area = WindowArea.calendar {
        didSet { if area != oldValue { search = "" } }
    }
    var search = ""
    var mode = CalendarMode.month
    var date = Date.now
    var today = Date.now
    var hidden: Set<String> = []
    var editor: EditorTarget?
    /// Whether closing the editor now loses what was typed, or the result of a save.
    var editorHasChanges = false
    var isAskingToQuit = false
    var isSigningInAgain = false
    /// Set while the user is asked about changes that signing out would delete.
    var changesLostBySignOut: Int32?
    /// Goes up when the user asks for the search field.
    var searchRequests = 0
    /// The tasks and contacts that are being changed without an editor.
    private(set) var changing: Set<String> = []
    /// While the changes that wait are sent again.
    private(set) var isChecking = false

    private var calendar: SystemCalendar { .current }

    /// The days the current view covers.
    var days: [Date] {
        let month = calendar.dateInterval(of: .month, for: date)!
        let week = calendar.dateInterval(of: .weekOfYear, for: mode == .month ? month.start : date)!
        var day = mode == .agenda ? month.start : week.start
        let end = mode == .week ? week.end : month.end
        var days: [Date] = []
        // The month grid is made of whole weeks.
        while day < end || (mode == .month && days.count % 7 != 0) {
            days.append(day)
            day = calendar.date(byAdding: .day, value: 1, to: day)!
        }
        return days
    }

    var title: String {
        guard mode == .week, let first = days.first, let last = days.last else {
            return date.formatted(.dateTime.month(.wide).year())
        }
        return (first..<last).formatted(.interval.day().month(.abbreviated).year())
    }

    /// Today if it is on screen, otherwise the first day that belongs to the view.
    var dayForNewEvent: Date {
        let granularity: SystemCalendar.Component = mode == .week ? .weekOfYear : .month
        if calendar.isDate(today, equalTo: date, toGranularity: granularity) { return today }
        return calendar.dateInterval(of: granularity, for: date)!.start
    }

    func move(by step: Int) {
        // From the first day, so that stepping from the 31st never skips a month.
        let unit: SystemCalendar.Component = mode == .week ? .weekOfYear : .month
        date = calendar.date(byAdding: unit, value: step, to: calendar.dateInterval(of: unit, for: date)!.start)!
    }

    func isToday(_ day: Date) -> Bool { calendar.isDate(day, inSameDayAs: today) }

    func createNew() {
        editor = switch area {
        case .calendar: .new(dayForNewEvent)
        case .tasks: .newTask
        case .contacts: .newContact
        }
    }

    func canCreateNew(_ model: AppModel) -> Bool {
        switch area {
        case .calendar: model.canCreate
        case .tasks: model.taskLists.contains(where: \.canWrite)
        case .contacts: model.addressBooks.contains(where: \.canWrite)
        }
    }

    /// For a change to the task or contact `id` that is made without an editor. Only what went wrong is
    /// shown. Until `read` has the new version, another click would change one that is not there any more.
    func change(_ id: String, _ title: String, read: @MainActor () async -> Void,
                _ change: @MainActor () async throws -> SaveResult) async {
        guard changing.insert(id).inserted else { return }
        var reason: String?
        do {
            switch try await change() {
            case .saved, .waiting: break
            case .conflict: reason = String(localized: "It was changed elsewhere.")
            case .refused(let why, _): reason = message(for: why)
            }
        } catch {
            reason = message(for: error)
        }
        await read()
        changing.remove(id)
        if let reason { await NSAlert.say(String(localized: "“\(title)” was not saved"), reason) }
    }

    func checkAgain(_ model: AppModel) async {
        isChecking = true
        let unanswered = await checkAll(model)
        isChecking = false
        if let unanswered, editor == nil { await NSAlert.say(unanswered) }
    }

    /// Gives why there was no answer for some. What was not saved can be edited or discarded without a
    /// connection as well.
    private func checkAll(_ model: AppModel) async -> String? {
        var unanswered: String?
        for change in model.waiting {
            var problem: SaveProblem? = switch change.state {
            case .conflict: .conflict
            case .refused(let reason): .refused(reason)
            case .waiting, .unreadable: nil
            }
            // Without an answer for one there is none for the others.
            if change.state != .unreadable && unanswered == nil {
                do {
                    switch try await model.client.retryChange(changeId: change.changeId) {
                    case .saved: continue
                    case .conflict: problem = .conflict
                    case .refused(let reason, _): problem = .refused(reason)
                    case .waiting:
                        // It waits again, also if it was refused before, and what waits cannot be edited.
                        problem = nil
                        unanswered = String(localized: "The server did not answer.")
                    }
                } catch CoreError.NotFound {
                    // Nothing is left to do for it, for example because a sync has sent it.
                    continue
                } catch {
                    unanswered = message(for: error)
                    // The error may have come after it was made to wait again.
                    let now = try? await model.client.waitingChanges()
                    if now?.first(where: { $0.changeId == change.changeId })?.state == .waiting { problem = nil }
                }
            }
            // While the account is locked the core does not say what they are about.
            if change.state != .unreadable && (problem == nil || change.content == .unknown) { continue }
            // Nothing may come over an editor that was opened meanwhile. The change stays in the list.
            if await isEdited(change, problem, model) { return nil }
        }
        return unanswered
    }

    /// Asks what to do with a change that was not saved. Unless the user discards it, or edits and
    /// then saves it, the core keeps it. Without a problem it is one that cannot be read.
    private func isEdited(_ change: WaitingChange, _ problem: SaveProblem?, _ model: AppModel) async -> Bool {
        guard editor == nil else { return true }
        let alert = NSAlert()
        var canEdit = false
        switch change.content {
        case .forEvent(_, _, _, nil, _), .forTask(_, _, nil), .forContact(_, _, nil, _, _):
            alert.messageText = String(localized: "“\(change.title)” was not deleted")
        case .unknown:
            alert.messageText = String(localized: "Changes on this Mac could not be read")
        case .forEvent:
            alert.messageText = String(localized: "“\(change.title)” was not saved")
            canEdit = model.canCreate
        case .forTask:
            alert.messageText = String(localized: "“\(change.title)” was not saved")
            canEdit = model.taskLists.contains(where: \.canWrite)
        case .forContact:
            alert.messageText = String(localized: "“\(change.title)” was not saved")
            canEdit = model.addressBooks.contains(where: \.canWrite)
        }
        switch problem {
        case .conflict: alert.informativeText = String(localized: "It was changed elsewhere.")
        case .refused(let reason): alert.informativeText = message(for: reason)
        case .other, nil: break
        }
        let edit = canEdit ? alert.addButton(withTitle: String(localized: "Edit")) : nil
        // Esc is the shortcut of a button with this name only in English.
        alert.addButton(withTitle: String(localized: "Cancel")).keyEquivalent = "\u{1b}"
        let discard = alert.addButton(withTitle: String(localized: "Discard"))
        discard.hasDestructiveAction = true

        let chosen = await alert.ask()
        if chosen == discard {
            do {
                try await model.client.discardChange(changeId: change.changeId)
            } catch {
                if let why = discardProblem(error), editor == nil { await NSAlert.say(why) }
            }
        } else if let edit, chosen == edit, let problem, editor == nil {
            // Read again: the core fits the draft to what is on the server now.
            let waiting = try? await model.client.waitingChanges()
            guard let now = waiting?.first(where: { $0.changeId == change.changeId }), editor == nil else { return false }
            editor = .kept(now, problem)
            return true
        }
        return false
    }

    func signOut(_ client: CoreClient, discardingChanges: Bool = false) async {
        do {
            try await client.signOut(discardWaitingChanges: discardingChanges)
            hidden = []
            search = ""
            date = .now
        } catch CoreError.WaitingChanges(let count) {
            changesLostBySignOut = count
        } catch CoreError.SessionStillStored {
            await NSAlert.say(
                String(localized: "You are still signed in"),
                String(localized: "The stored session could not be deleted. Try again."))
        } catch {
            await NSAlert.say(message(for: error))
        }
    }
}

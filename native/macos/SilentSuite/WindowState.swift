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

/// Why a change is not saved, or not known to be.
enum SaveProblem: Hashable {
    case conflict
    case refused(RefusalReason)
    /// The change may have been saved, so it must not be sent again as a new one.
    case unconfirmed(saveID: String)
    case other(String)
}

enum EditorTarget: Hashable, Identifiable {
    case new(Date)
    case existing(occurrenceID: String)
    /// A change that was not saved, and why.
    case unsaved(UnconfirmedSave, SaveProblem)

    var id: Self { self }
}

/// What the window shows. The toolbar, the menu bar and the views share it.
@MainActor @Observable
final class WindowState {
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
    /// While changes without an answer are looked for on the server.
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

    func checkAgain(_ model: AppModel) async {
        isChecking = true
        defer { isChecking = false }
        for save in model.unconfirmed {
            do {
                let result = try await model.client.retrySave(saveId: save.saveId)
                // Nothing may come over an editor that was opened meanwhile. The change stays in the list.
                if result != .saved && editor != nil { return }
                switch result {
                case .saved: break
                case .conflict:
                    if await isEdited(save, .conflict, model) { return }
                case .refused(let reason, _):
                    if await isEdited(save, .refused(reason), model) { return }
                // It stays in the list, and after an error as well.
                case .unconfirmed: return await NSAlert.say(String(localized: "The server did not answer."))
                }
            } catch CoreError.NotFound {
                // A sync has found it on the server meanwhile.
            } catch {
                if editor == nil { await NSAlert.say(message(for: error)) }
                return
            }
        }
    }

    /// Asks what to do with a change that was not saved. Unless the user discards it, or edits and
    /// then saves it, the core keeps it.
    private func isEdited(_ save: UnconfirmedSave, _ problem: SaveProblem, _ model: AppModel) async -> Bool {
        let alert = NSAlert()
        alert.messageText = save.draft == nil
            ? String(localized: "“\(save.title)” was not deleted")
            : String(localized: "“\(save.title)” was not saved")
        alert.informativeText = String(localized: "The server refused the change, or the event was changed elsewhere.")
        let edit = save.draft != nil && model.canCreate ? alert.addButton(withTitle: String(localized: "Edit")) : nil
        // Esc is the shortcut of a button with this name only in English.
        alert.addButton(withTitle: String(localized: "Cancel")).keyEquivalent = "\u{1b}"
        let discard = alert.addButton(withTitle: String(localized: "Discard"))
        discard.hasDestructiveAction = true

        let chosen = await alert.ask()
        if chosen == discard {
            // It fails only if a sync has found the change on the server meanwhile.
            try? await model.client.dismissSave(saveId: save.saveId)
        } else if let edit, chosen == edit, editor == nil {
            editor = .unsaved(save, problem)
            return true
        }
        return false
    }

    func signOut(_ client: CoreClient, discardingChanges: Bool = false) async {
        do {
            try await client.signOut(discardWaitingChanges: discardingChanges)
            hidden = []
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

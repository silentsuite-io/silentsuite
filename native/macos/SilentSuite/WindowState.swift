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

enum EditorTarget: Hashable, Identifiable {
    case new(Date)
    case existing(occurrenceID: String)
    /// A new event from a change that was not saved.
    case unsaved(saveID: String, draft: EventDraft)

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
            switch try? await model.client.retrySave(saveId: save.saveId) {
            case .conflict, .refused:
                if await isEditedInstead(save, model) { return }
            // Without an answer it stays in the list.
            case .saved, .unconfirmed, nil: break
            }
        }
    }

    /// Asks what to do with a change that was not saved. Unless the user discards it, or saves it as
    /// a new event, the core keeps it.
    private func isEditedInstead(_ save: UnconfirmedSave, _ model: AppModel) async -> Bool {
        // Several of these can follow each other, which SwiftUI's alerts cannot do.
        let alert = NSAlert()
        alert.messageText = save.draft == nil
            ? String(localized: "“\(save.title)” was not deleted")
            : String(localized: "“\(save.title)” was not saved")
        alert.informativeText = String(localized: "The server refused the change, or the event was changed elsewhere.")
        let draft = model.canCreate ? save.draft : nil
        if draft != nil { alert.addButton(withTitle: String(localized: "Save as New Event")) }
        let cancel = alert.addButton(withTitle: String(localized: "Cancel"))
        cancel.keyEquivalent = "\u{1b}"
        let discard = alert.addButton(withTitle: String(localized: "Discard"))
        discard.hasDestructiveAction = true

        let answer: NSApplication.ModalResponse
        if let window = NSApp.mainWindow {
            answer = await alert.beginSheetModal(for: window)
            // Makes room for the editor.
            alert.window.orderOut(nil)
        } else {
            answer = alert.runModal()
        }
        let index = answer.rawValue - NSApplication.ModalResponse.alertFirstButtonReturn.rawValue
        guard alert.buttons.indices.contains(index) else { return false }
        let chosen = alert.buttons[index]
        if chosen == discard {
            // It fails only if a sync has found the change on the server meanwhile.
            try? await model.client.dismissSave(saveId: save.saveId)
        } else if chosen != cancel, let draft {
            editor = .unsaved(saveID: save.saveId, draft: draft)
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
        } catch {}
    }
}

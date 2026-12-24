// SPDX-License-Identifier: AGPL-3.0-only
import Foundation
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
    /// The title of a change that turned out not to be saved after its editor was closed.
    var notSaved: String?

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

    func checkAgain(_ saves: [UnconfirmedSave], _ client: CoreClient) async {
        for save in saves {
            switch try? await client.retrySave(saveId: save.saveId) {
            case .conflict, .refused: notSaved = save.title
            // Without an answer it stays in the list.
            case .saved, .unconfirmed, nil: break
            }
        }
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

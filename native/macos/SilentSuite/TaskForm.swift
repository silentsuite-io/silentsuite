// SPDX-License-Identifier: AGPL-3.0-only
import Foundation

/// The task editor's fields. A draft that goes in comes out unchanged unless the user changed it.
struct TaskForm {
    /// A change of day keeps the original wall clock, seconds and zone.
    struct Day {
        private let stored: TaskDate?
        var isSet: Bool
        /// As a date in GMT, see `SystemCalendar.gmt`.
        var day: Date

        init(_ stored: TaskDate?) {
            self.stored = stored
            isSet = stored != nil
            day = (stored?.day ?? CivilDate(Clock.now)).gmtDate()
        }

        var date: TaskDate? {
            guard isSet else { return nil }
            let day = CivilDate(gmt: day)
            if case .timed(var at, let zone)? = stored {
                at.date = day
                return .timed(at: at, zone: zone)
            }
            return .day(on: day)
        }

        /// The time it keeps.
        func timeText(in display: CalendarDisplay) -> String? {
            guard case .timed(let at, let zone)? = date else { return nil }
            guard let zone, zone != display.zone else { return display.time(at) }
            return display.time(at) + " " + zone
        }
    }

    var title = ""
    var start = Day(nil)
    var due = Day(nil)
    private(set) var progress = TaskProgress.needsAction
    var percent: Int32 = 0
    var place = ""
    var link = ""
    var priority: TaskPriority?
    var listID: String
    var labels = LabelsForm(labels: [])
    var notes = ""

    init(listID: String) {
        self.listID = listID
    }

    init(_ draft: TaskDraft) {
        title = draft.title
        start = Day(draft.start)
        due = Day(draft.due)
        progress = draft.progress
        percent = draft.percent
        place = draft.place
        link = draft.link
        priority = draft.priority
        listID = draft.listId
        labels = LabelsForm(labels: draft.labels)
        notes = draft.notes
    }

    var draft: TaskDraft {
        TaskDraft(listId: listID, title: title, notes: notes, place: place, link: link, start: start.date,
                  due: due.date, priority: priority, progress: progress, percent: percent, labels: labels.all)
    }

    /// A task that is taken up again starts from nothing, as with the box in the list.
    mutating func setProgress(_ new: TaskProgress) {
        if progress == .completed && new != .completed { percent = 0 }
        progress = new
    }
}

extension TaskDate {
    var day: CivilDate {
        switch self {
        case .day(let on): on
        case .timed(let at, _): at.date
        }
    }

    /// For the list: today and its neighbours by name, and the time if there is one.
    func text(in display: CalendarDisplay) -> String {
        // At noon, which exists on every day in every zone.
        let noon = SystemCalendar(identifier: .gregorian).date(from: DateComponents(
            year: Int(day.year), month: Int(day.month), day: Int(day.day), hour: 12)) ?? Clock.now
        let days = DateFormatter()
        days.dateStyle = .medium
        days.timeStyle = .none
        days.doesRelativeDateFormatting = true
        let date = display.date(day, fallback: days.string(from: noon))
        guard case .timed(let at, _) = self else { return date }
        return date + ", " + display.time(at)
    }
}

// SPDX-License-Identifier: AGPL-3.0-only
import Foundation

/// The task editor's fields. A draft that goes in comes out unchanged unless the user changed it.
struct TaskForm {
    /// A change of day keeps the original wall clock, seconds and zone.
    struct Day {
        fileprivate var value: TaskDate?
        var isSet: Bool
        /// As a date in GMT, see `SystemCalendar.gmt`.
        var day: Date

        init(_ stored: TaskDate?) {
            value = stored
            isSet = stored != nil
            day = (stored?.day ?? CivilDate(Clock.now)).gmtDate()
        }

        var date: TaskDate? {
            guard isSet else { return nil }
            let day = CivilDate(gmt: day)
            if case .timed(var at, let zone)? = value {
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
    var reminder: TaskReminder = .off
    private var originalReminder: TaskReminder = .off
    private var originalDue: TaskDate?
    private var reminderChosen = false

    init(listID: String) {
        self.listID = listID
    }

    init(_ draft: TaskDraft) {
        title = draft.title
        start = Day(draft.start)
        due = Day(draft.due)
        originalDue = draft.due
        reminder = draft.reminder
        originalReminder = draft.reminder
        reminderChosen = draft.due?.clock != nil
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
                  due: due.date, priority: priority, progress: progress, percent: percent, labels: labels.all,
                  reminder: savedReminder)
    }

    // Clearing a timed due also clears its editable alarm. A date-only task may already
    // have an alarm from another app, even though no time field has ever been filled.
    private var savedReminder: TaskReminder {
        if due.date?.clock != nil { return reminder }
        return originalDue?.clock == nil || originalReminder == .imported ? originalReminder : .off
    }

    var customReminder: Int32? {
        guard case .before(let minutes) = originalReminder, ![0, 15, 60, 1440].contains(minutes) else { return nil }
        return minutes
    }

    mutating func setDueTime(_ time: (hour: Int32, minute: Int32)?) {
        guard let time else {
            due.value = nil
            return
        }
        let zone: String?
        // A floating time has a deliberate nil zone. Only use the device zone for a new clock.
        if case .timed(_, let existing)? = originalDue {
            zone = existing
        } else if case .timed(_, let inherited)? = start.date {
            zone = inherited
        } else {
            zone = deviceZone()
        }
        let old = originalDue?.clock
        let seconds = old?.hour == time.hour && old?.minute == time.minute ? (old?.second ?? 0) : 0
        let at = CivilDateTime(date: CivilDate(gmt: due.day), hour: time.hour, minute: time.minute, second: seconds)
        due.value = .timed(at: at, zone: zone)
        if !reminderChosen {
            reminderChosen = true
            if reminder == .off { reminder = .before(minutes: 0) }
        }
    }

    // Accept the same wall clocks as the web time field. A bare 1–12 is ambiguous in 12-hour mode.
    static func parseTime(_ input: String, uses24Hours: Bool) -> (hour: Int32, minute: Int32)? {
        let text = input.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        if let match = text.wholeMatch(of: #/([0-9]{1,2})(?::([0-5][0-9]))?\s*([ap])\.?m\.?/#),
           let hour = Int32(match.1), (1...12).contains(hour) {
            return (hour % 12 + (match.3 == "p" ? 12 : 0), Int32(match.2 ?? "00") ?? 0)
        }
        guard let match = text.wholeMatch(of: #/([0-9]{1,2}):([0-5][0-9])/#),
              let hour = Int32(match.1), hour < 24, uses24Hours || !(1...12).contains(hour),
              let minute = Int32(match.2) else { return nil }
        return (hour, minute)
    }

    /// A task that is taken up again starts from nothing, as with the box in the list.
    mutating func setProgress(_ new: TaskProgress) {
        if progress == .completed && new != .completed { percent = 0 }
        progress = new
    }
}

extension TaskDate {
    var clock: CivilDateTime? {
        if case .timed(let at, _) = self { return at }
        return nil
    }

    func requiresTimedDue(repeats: Bool) -> Bool {
        guard let clock else { return false }
        return repeats || clock.hour != 0 || clock.minute != 0 || clock.second != 0
    }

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

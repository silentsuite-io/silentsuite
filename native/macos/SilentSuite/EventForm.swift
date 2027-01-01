// SPDX-License-Identifier: AGPL-3.0-only
import Foundation

/// The editor's fields. A draft that goes in comes out unchanged unless the user changed it.
struct EventForm {
    enum Repeat: Hashable {
        case never
        case every(RepeatFrequency)
        /// A rule the editor cannot show. It is kept as it is.
        case custom
    }

    enum Ending: Hashable { case never, afterCount, onDate }

    var title: String
    var location: String
    var notes: String
    var labels = LabelsForm(labels: [])
    private var originalLabels: [String]?
    var reminders: [EventReminder] = []
    // Fresh events and explicit removals send a list, even when empty.
    private var hadReminderList = true
    var validReminders: Bool { reminders.allSatisfy(\.valid) }
    var calendarID: String
    var isAllDay: Bool
    /// Clock times in the event's own zone, as dates in GMT. See `SystemCalendar.gmt`.
    var start: Date
    var end: Date
    var zone: String?

    var repeats = Repeat.never
    // Only the stored frequency can reuse the original calendar days. Switching back
    // before Save restores them, even if a different frequency has weekday selections.
    private var patternFrequency: RepeatFrequency?
    var keepsPattern: Bool {
        guard case .every(let frequency) = repeats else { return false }
        return frequency == patternFrequency
    }

    var interval = "1"
    var weekdays: [Weekday] = []
    var ending = Ending.never
    var count = "10"
    var lastDay: Date

    var validSchedule: Bool { validReminders && validRepeat }
    var canSave: Bool { validSchedule && !title.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }

    var validRepeat: Bool {
        guard case .every = repeats else { return true }
        return (1...999).contains(intervalValue) && (ending != .afterCount || countValue > 0)
    }

    private var intervalValue: Int32 { Int32(interval) ?? 0 }
    private var countValue: Int32 { Int32(count) ?? 0 }

    init(newOn day: Date, minutes: Range<Int>?, calendarID: String, display: CalendarDisplay, defaultReminder: String) {
        let calendar = display.clock
        let now = Clock.now
        let time = calendar.component(.hour, from: now) * 60 + calendar.component(.minute, from: now)
        let snapped = SystemCalendar.current.isDate(day, inSameDayAs: display.today) ? min(1410, (time + 15) / 30 * 30) : 540
        let slot = minutes ?? (snapped..<(snapped + 60))
        title = ""
        location = ""
        notes = ""
        self.calendarID = calendarID
        isAllDay = false
        if let offset = Int32(defaultReminder) {
            reminders = [EventReminder(ReminderRow(storedRow: nil, minutes: offset), allDay: false)]
        }
        start = CivilDate(day).gmtDate().addingTimeInterval(Double(slot.lowerBound) * 60)
        end = start.addingTimeInterval(Double(slot.count) * 60)
        zone = display.zone
        lastDay = start
    }

    init(_ draft: EventDraft, displayZone: String) {
        title = draft.title
        location = draft.location
        notes = draft.description
        originalLabels = draft.labels
        labels = LabelsForm(labels: draft.labels ?? [])
        calendarID = draft.calendarId
        switch draft.span {
        case .allDay(let firstDay, let lastDay):
            isAllDay = true
            // The hours the event gets if the user turns All Day off.
            start = firstDay.gmtDate(hour: 9)
            end = lastDay.gmtDate(hour: 10)
            zone = displayZone
        case .timed(let start, let end, let zone):
            isAllDay = false
            self.start = start.gmtDate
            self.end = end.gmtDate
            self.zone = zone
        }
        hadReminderList = draft.reminders != nil
        let allDay = isAllDay
        reminders = (draft.reminders ?? []).map { EventReminder($0, allDay: allDay) }
        lastDay = start
        let limit: RepeatEnd
        switch draft.repeat {
        case .never: return
        case .custom:
            repeats = .custom
            return
        case .pattern(let frequency, let interval, let ends):
            patternFrequency = frequency
            repeats = .every(frequency)
            self.interval = String(interval)
            limit = ends
        case .every(let frequency, let interval, let weekdays, let ends):
            repeats = .every(frequency)
            self.interval = String(interval)
            self.weekdays = weekdays
            limit = ends
        }
        switch limit {
        case .forever: break
        case .afterCount(let count):
            ending = .afterCount
            self.count = String(count)
        case .onDate(let day):
            ending = .onDate
            lastDay = day.gmtDate()
        }
    }

    var draft: EventDraft {
        let all = labels.all
        return EventDraft(calendarId: calendarID, title: title, location: location, description: notes,
                          span: span, repeat: rule, labels: all == (originalLabels ?? []) ? originalLabels : all,
                          reminders: reminders.isEmpty && !hadReminderList ? nil : reminders.map(\.row))
    }

    private var span: EventSpan {
        isAllDay
            ? .allDay(firstDay: CivilDate(gmt: start), lastDay: CivilDate(gmt: end))
            : .timed(start: CivilDateTime(gmt: start), end: CivilDateTime(gmt: end), zone: zone)
    }

    private var rule: RepeatRule {
        switch repeats {
        case .never: .never
        case .custom: .custom
        case .every(let frequency):
            if keepsPattern {
                .pattern(frequency: frequency, interval: intervalValue, ends: ends)
            } else {
                .every(frequency: frequency, interval: intervalValue,
                       weekdays: frequency == .weekly ? weekdays : [], ends: ends)
            }
        }
    }

    private var ends: RepeatEnd {
        switch ending {
        case .never: .forever
        case .afterCount: .afterCount(count: countValue)
        case .onDate: .onDate(lastDay: CivilDate(gmt: lastDay))
        }
    }

    /// The length stays when the start moves.
    mutating func moveStart(to date: Date) {
        end = date.addingTimeInterval(end.timeIntervalSince(start))
        start = date
    }

    /// An event that ends at midnight is not on the day that starts then. The second is given back
    /// when the event gets its times again.
    mutating func setAllDay(_ allDay: Bool) throws {
        guard allDay != isAllDay, validReminders else { return }
        // Convert every editable row before changing any part of the schedule.
        var converted = reminders
        for index in converted.indices { try converted[index].switchType(toAllDay: allDay) }
        reminders = converted
        let time = SystemCalendar.gmt.dateComponents([.hour, .minute, .second], from: end)
        if allDay && !isAllDay && time == DateComponents(hour: 0, minute: 0, second: 0) && end > start {
            end.addTimeInterval(-1)
        } else if !allDay && isAllDay {
            if time == DateComponents(hour: 23, minute: 59, second: 59) {
                end.addTimeInterval(1)
            } else if time == DateComponents(hour: 0, minute: 0, second: 0) && end > start {
                // A zero-length midnight event was extended to another inclusive day.
                end.addTimeInterval(86400)
            }
        }
        isAllDay = allDay
    }

    /// Whether the user chose a last day before the day it starts on. `old` is the rule it had. One
    /// that the user left alone is fine: it moves with the series, and an event that was moved on
    /// its own can be after it.
    func endsTooEarly(old: RepeatRule?) -> Bool {
        guard case .every = repeats, ending == .onDate else { return false }
        switch old {
        case .every(_, _, _, let oldEnds), .pattern(_, _, let oldEnds):
            if ends == oldEnds { return false }
        default: break
        }
        return SystemCalendar.gmt.startOfDay(for: lastDay) < SystemCalendar.gmt.startOfDay(for: start)
    }

    /// Without any weekday the event repeats on the one it starts on.
    func isOn(_ weekday: Weekday) -> Bool {
        weekdays.isEmpty ? weekday == startWeekday : weekdays.contains(weekday)
    }

    mutating func set(_ weekday: Weekday, on: Bool) {
        var chosen = weekdays.isEmpty ? [startWeekday] : weekdays
        chosen.removeAll { $0 == weekday }
        if on { chosen.append(weekday) }
        weekdays = Weekday.all.filter(chosen.contains)
    }

    private var startWeekday: Weekday {
        Weekday(number: SystemCalendar.gmt.component(.weekday, from: start))
    }
}

extension Weekday {
    static let all: [Weekday] = [.monday, .tuesday, .wednesday, .thursday, .friday, .saturday, .sunday]

    /// `number` counts from 1 for Sunday, as Foundation does.
    init(number: Int) { self = Self.all[(number + 5) % 7] }

    var number: Int { (Self.all.firstIndex(of: self)! + 1) % 7 + 1 }

    /// In the order of the user's region.
    static var inRegionOrder: [Weekday] {
        (0..<7).map { Weekday(number: (SystemCalendar.current.firstWeekday - 1 + $0) % 7 + 1) }
    }
}

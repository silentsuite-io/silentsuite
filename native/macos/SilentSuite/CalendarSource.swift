// SPDX-License-Identifier: AGPL-3.0-only
import Foundation

// Stand-in for the shared core's interface, with synthetic data. Delete this file when the
// app links the core.

struct CalendarInfo: Identifiable {
    let id: String
    let name: String
    let color: UInt32
}

struct Occurrence: Identifiable {
    let id: String
    let calendarID: String
    let title: String
    let start: Date
    /// Exclusive.
    let end: Date
    let isAllDay: Bool
}

protocol CalendarSource {
    var calendars: [CalendarInfo] { get }
    func occurrences(in range: DateInterval) -> [Occurrence]
}

struct SampleCalendar: CalendarSource {
    let calendars = [
        CalendarInfo(id: "personal", name: "Personal", color: 0x10B981),
        CalendarInfo(id: "work", name: "Work", color: 0x3B82F6),
        CalendarInfo(id: "family", name: "Family", color: 0xF59E0B),
    ]

    func occurrences(in range: DateInterval) -> [Occurrence] {
        let calendar = Calendar.current
        var result: [Occurrence] = []

        func add(_ calendarID: String, _ title: String, _ day: Date, hour: Int?, minutes: Int = 60, days: Int = 1) {
            let start = hour.map { calendar.date(bySettingHour: $0, minute: 0, second: 0, of: day)! } ?? day
            let end = hour == nil
                ? calendar.date(byAdding: .day, value: days, to: start)!
                : start.addingTimeInterval(Double(minutes) * 60)
            guard start < range.end, end > range.start else { return }
            result.append(Occurrence(id: "\(title)-\(start.timeIntervalSince1970)", calendarID: calendarID,
                                     title: title, start: start, end: end, isAllDay: hour == nil))
        }

        var month = calendar.dateInterval(of: .month, for: range.start)!.start
        while month < range.end {
            for offset in calendar.range(of: .day, in: .month, for: month)! {
                let day = calendar.date(byAdding: .day, value: offset - 1, to: month)!
                if calendar.component(.weekday, from: day) == 2 {
                    add("work", "Team meeting", day, hour: 10)
                }
                switch offset {
                case 5: add("family", "Weekend away", day, hour: nil, days: 3)
                case 12: add("personal", "Dentist", day, hour: 14, minutes: 45)
                case 16:
                    add("personal", "Run", day, hour: 7)
                    add("work", "Planning", day, hour: 9)
                    add("work", "Review", day, hour: 11)
                    add("family", "School concert", day, hour: 17)
                    add("personal", "Dinner", day, hour: 19)
                case 22: add("family", "Birthday", day, hour: nil)
                default: break
                }
            }
            month = calendar.date(byAdding: .month, value: 1, to: month)!
        }
        return result.sorted { ($0.isAllDay ? 0 : 1, $0.start) < ($1.isAllDay ? 0 : 1, $1.start) }
    }
}

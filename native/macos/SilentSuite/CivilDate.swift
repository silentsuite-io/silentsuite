// SPDX-License-Identifier: AGPL-3.0-only
import Foundation

// The core's `Calendar` record hides Foundation's type of the same name in this module.
typealias SystemCalendar = Foundation.Calendar

extension SystemCalendar {
    /// The core counts in the Gregorian calendar, whichever one the user's region has. Clock times
    /// are turned into a `Date` in GMT because it has no skipped or repeated hours.
    static let gmt: SystemCalendar = {
        var calendar = SystemCalendar(identifier: .gregorian)
        calendar.timeZone = .gmt
        return calendar
    }()

    /// For date pickers over such dates, with the user's own calendar.
    static var pickerInGMT: SystemCalendar {
        var calendar = SystemCalendar.current
        calendar.timeZone = .gmt
        return calendar
    }
}

extension CivilDate {
    /// The day `date` falls on in this Mac's time zone.
    init(_ date: Date) {
        self.init(date, in: SystemCalendar(identifier: .gregorian))
    }

    init(gmt date: Date) {
        self.init(date, in: .gmt)
    }

    private init(_ date: Date, in calendar: SystemCalendar) {
        let parts = calendar.dateComponents([.year, .month, .day], from: date)
        self.init(year: Int32(parts.year!), month: Int32(parts.month!), day: Int32(parts.day!))
    }

    func gmtDate(hour: Int32 = 0, minute: Int32 = 0, second: Int32 = 0) -> Date {
        SystemCalendar.gmt.date(from: DateComponents(
            year: Int(year), month: Int(month), day: Int(day),
            hour: Int(hour), minute: Int(minute), second: Int(second)))!
    }
}

extension CivilDateTime {
    init(gmt date: Date) {
        let parts = SystemCalendar.gmt.dateComponents([.hour, .minute, .second], from: date)
        self.init(date: CivilDate(gmt: date),
                  hour: Int32(parts.hour!), minute: Int32(parts.minute!), second: Int32(parts.second!))
    }

    var gmtDate: Date { date.gmtDate(hour: hour, minute: minute, second: second) }

    /// The clock time in the user's format.
    var timeText: String {
        var style = Date.FormatStyle(date: .omitted, time: .shortened)
        style.timeZone = .gmt
        return gmtDate.formatted(style)
    }
}

/// Editors store wall clocks in GMT. Resolve the displayed local time before changing
/// zones. A skipped or repeated clock time cannot safely identify one instant.
func eventClock(_ displayed: Date, zone: String?) -> Date? {
    guard let zone else { return displayed }
    guard let target = TimeZone(identifier: zone) else { return nil }
    let local = SystemCalendar(identifier: .gregorian)
    let parts: Set<SystemCalendar.Component> = [.year, .month, .day, .hour, .minute, .second]
    let wall = SystemCalendar.gmt.dateComponents(parts, from: displayed)
    guard let instant = local.date(from: wall),
          local.dateComponents(parts, from: instant) == wall else { return nil }
    let shifted = instant.addingTimeInterval(Double(target.secondsFromGMT(for: instant)))
    for clock in [local.timeZone, target] {
        let offset = clock.secondsFromGMT(for: instant)
        for hours in [-24.0, 24.0] {
            let other = clock.secondsFromGMT(for: instant.addingTimeInterval(hours * 3600))
            if other != offset && clock.secondsFromGMT(for: instant.addingTimeInterval(Double(offset - other))) == other {
                return nil
            }
        }
    }
    return shifted
}

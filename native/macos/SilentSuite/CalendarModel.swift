// SPDX-License-Identifier: AGPL-3.0-only
import Foundation
import Observation

// The core's `Calendar` record hides Foundation's type of the same name in this module.
typealias SystemCalendar = Foundation.Calendar

/// What the calendar window shows, read from the core.
@MainActor @Observable
final class CalendarModel {
    private(set) var calendars: [Calendar] = []
    private(set) var occurrences: [CivilDate: [Occurrence]] = [:]
    private(set) var failed = false

    @ObservationIgnored private let client: CoreClient?
    @ObservationIgnored private var latestRequest = 0

    init() {
        client = try? CoreClient.fake(today: CivilDate(.now))
        failed = client == nil
    }

    func load(firstDay: CivilDate, dayCount: Int) async {
        guard let client else { return }
        latestRequest += 1
        let request = latestRequest
        do {
            let calendars = try await client.calendars()
            let days = try await client.days(
                firstDay: firstDay, dayCount: Int32(dayCount), displayZone: deviceZone())
            // The user may have moved on to another month meanwhile.
            guard request == latestRequest else { return }
            self.calendars = calendars
            occurrences = Dictionary(uniqueKeysWithValues: days.map { ($0.date, $0.occurrences) })
            failed = false
        } catch {
            if request == latestRequest { failed = true }
        }
    }
}

extension CivilDate {
    /// The day `date` falls on in this Mac's time zone. The core counts in the Gregorian
    /// calendar, whichever calendar the user's region has.
    init(_ date: Date) {
        let parts = SystemCalendar(identifier: .gregorian).dateComponents([.year, .month, .day], from: date)
        self.init(year: Int32(parts.year!), month: Int32(parts.month!), day: Int32(parts.day!))
    }
}

extension CivilDateTime {
    /// The clock time in the user's format. Formatted in UTC, which has no skipped hours.
    var timeText: String {
        var calendar = SystemCalendar(identifier: .gregorian)
        calendar.timeZone = .gmt
        let time = calendar.date(from: DateComponents(
            year: Int(date.year), month: Int(date.month), day: Int(date.day),
            hour: Int(hour), minute: Int(minute)))!
        var style = Date.FormatStyle(date: .omitted, time: .shortened)
        style.timeZone = .gmt
        return time.formatted(style)
    }
}

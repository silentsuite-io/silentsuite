// SPDX-License-Identifier: AGPL-3.0-only
import Foundation

/// The time. In the made-up account a test can choose the day and the time zone, so that its pictures can
/// be laid beside those of the web app: SILENTSUITE_DEMO_NOW=2026-12-24T10:05 and
/// SILENTSUITE_DEMO_ZONE=Europe/Berlin. Then the clock stands still.
enum Clock {
    static var now: Date { stopped ?? .now }

    private static let stopped: Date? = {
        let environment = ProcessInfo.processInfo.environment
        guard CommandLine.arguments.contains("--demo"), let text = environment["SILENTSUITE_DEMO_NOW"] else { return nil }
        let format = DateFormatter()
        format.locale = Locale(identifier: "en_US_POSIX")
        format.dateFormat = "yyyy-MM-dd'T'HH:mm"
        return format.date(from: text)
    }()

    /// Before anything asks for the time zone. The core and Foundation both read it from here.
    static func setDemoZone() {
        guard let zone = ProcessInfo.processInfo.environment["SILENTSUITE_DEMO_ZONE"] else { return }
        setenv("TZ", zone, 1)
        tzset()
        NSTimeZone.resetSystemTimeZone()
    }
}

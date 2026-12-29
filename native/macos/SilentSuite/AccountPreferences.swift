// SPDX-License-Identifier: AGPL-3.0-only
import SwiftUI

/// A change is always local. Only the explicit send action writes to the server.
/// The core reports loaded=false for a local change, even after a successful read.
@MainActor @Observable
final class AccountPreferences {
    private(set) var value: DesktopSettings?
    private(set) var pending: Task<Void, Never>?
    var busy: Bool { pending != nil }
    var signingOut = false
    // A partial move outlives its editor, but never this account.
    var moveNotice: String?
    var noteMoveNotice: String?
    var noteLinkNotice: LocalizedStringResource?
    var taskMoveNotice: String?
    // A reply may arrive as a session ends. Retain the outcome only for this account.
    var invitationResults: [LocalizedStringResource] = []
    var twoFactorNotice: LocalizedStringResource?
    var lastBirthdays: Bool?
    var birthdayNotice: LocalizedStringResource?
    private(set) var problem: String?
    private(set) var status: LocalizedStringResource?
    private(set) var reachedServer = false
    private(set) var needsRefresh = false

    func canSend(_ model: AppModel) -> Bool {
        !model.isHosted
    }

    private func run(_ model: AppModel, _ operation: @escaping @MainActor () async throws -> Void) {
        guard !busy, !signingOut, model.preferences === self, let account = model.account, !model.isLocked, !model.hasEnded else { return }
        problem = nil
        status = nil
        pending = Task {
            defer { pending = nil }
            guard model.preferences === self, account == model.account else { return }
            do { try await operation() } catch { problem = message(for: error) }
        }
    }

    func read(_ model: AppModel) {
        run(model) {
            let current = try await model.client.settings()
            self.reachedServer = current.loaded
            if current.loaded { self.needsRefresh = false }
            self.value = current
        }
    }

    func change(_ key: String, _ raw: String, model: AppModel) {
        guard value != nil else { return }
        if (key == "dayStartHour" || key == "dayEndHour") && !reachedServer { return }
        run(model) {
            self.value = try await model.client.changeSetting(key: key, value: raw)
            self.status = "Saved on this Mac"
        }
    }

    func send(_ model: AppModel) {
        guard !needsRefresh, value?.unsent == true, canSend(model) else { return }
        run(model) {
            switch try await model.client.sendSettings() {
            case .done:
                guard model.preferences === self else { return }
                let current = try await model.client.settings()
                self.reachedServer = current.loaded
                self.value = current
                if !current.unsent { self.status = "Preferences sent" }
            case .unconfirmed:
                self.needsRefresh = true
                self.problem = String(localized: "The server did not confirm the change. Refresh before sending again.")
            case .conflict:
                self.needsRefresh = true
                self.problem = String(localized: "Preferences changed elsewhere. Refresh before sending again.")
            case .refused: self.problem = String(localized: "The server refused these changes.")
            }
        }
    }
}

/// Dates used for grid navigation represent calendar days on the Mac. Only
/// convert real instants to the display zone, never shift an all-day date.
struct CalendarDisplay: Hashable {
    let uses24Hours: Bool
    let firstWeekday: Int
    let zone: String
    let dateFormat: String
    let startHour: Int
    let endHour: Int

    init(_ settings: DesktopSettings? = nil) {
        uses24Hours = settings?.timeFormat == "24h"
        firstWeekday = settings?.firstDayOfWeek == "sunday" ? 1 : 2
        let chosen = settings?.defaultTimezone ?? "system"
        zone = chosen != "system" && TimeZone(identifier: chosen) != nil ? chosen : deviceZone()
        dateFormat = settings?.dateFormat ?? "system"
        startHour = Int(settings?.dayStartHour ?? 7)
        endHour = Int(settings?.dayEndHour ?? 23)
    }

    var clock: SystemCalendar {
        var calendar = SystemCalendar(identifier: .gregorian)
        calendar.timeZone = TimeZone(identifier: zone) ?? .current
        return calendar
    }

    var today: Date {
        let parts = clock.dateComponents([.year, .month, .day], from: Clock.now)
        return SystemCalendar(identifier: .gregorian).date(from: parts) ?? Clock.now
    }

    func time(_ at: CivilDateTime, hourOnly: Bool = false) -> String {
        if uses24Hours { return String(format: "%02d:%02d", at.hour, at.minute) }
        let hour = (at.hour + 11) % 12 + 1
        let minutes = hourOnly ? "" : String(format: ":%02d", at.minute)
        return "\(hour)\(minutes) " + (at.hour < 12 ? "AM" : "PM")
    }

    func date(_ day: CivilDate, fallback: @autoclosure () -> String) -> String {
        guard dateFormat != "system" else { return fallback() }
        return dateFormat.replacingOccurrences(of: "DD", with: String(format: "%02d", day.day))
            .replacingOccurrences(of: "MM", with: String(format: "%02d", day.month))
            .replacingOccurrences(of: "YYYY", with: String(format: "%04d", day.year))
    }
}

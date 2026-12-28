// SPDX-License-Identifier: AGPL-3.0-only
import AppKit
import CryptoKit
import Observation
import ServiceManagement
import UserNotifications

/// Shows what the core says is due, and keeps what the user chose about it.
@MainActor @Observable
final class Reminders {
    /// The account they are on for, so nobody else who signs in gets them. See `identity(of:)`.
    private var onFor: String? {
        didSet { if onFor != oldValue { changed() } }
    }
    private var account: String?
    /// macOS shows nothing of this app: the user has not decided yet, or has turned the notifications off
    /// in System Settings, or the places for them. Also until macOS has said so.
    private(set) var isBlocked = true {
        didSet { if isBlocked != oldValue { changed() } }
    }
    /// Called when `areShown` may have changed.
    @ObservationIgnored var changed: () -> Void = {}
    private(set) var startsAtLogin = SMAppService.mainApp.status == .enabled
    var playSound: Bool {
        didSet { settings.set(playSound, forKey: "reminderSound") }
    }

    var snoozeMinutes: Int {
        didSet { settings.set(snoozeMinutes, forKey: "snoozeMinutes") }
    }

    var showsTitles: Bool {
        didSet {
            settings.set(showsTitles, forKey: Self.titlesKey)
            // The titles that are shown already.
            if !showsTitles { UNUserNotificationCenter.current().removeAllDeliveredNotifications() }
        }
    }

    @ObservationIgnored private let client: CoreClient
    @ObservationIgnored private let settings: UserDefaults
    /// What was due before they were turned on is not shown.
    @ObservationIgnored private var dropsNext = false
    @ObservationIgnored private var activity: (any NSObjectProtocol)?

    private static let accountKey = "remindersAccount"
    private static let titlesKey = "remindersShowTitles"

    init(_ client: CoreClient, _ settings: UserDefaults) {
        self.client = client
        self.settings = settings
        playSound = settings.object(forKey: "reminderSound") as? Bool ?? true
        let minutes = settings.integer(forKey: "snoozeMinutes")
        snoozeMinutes = [10, 60].contains(minutes) ? minutes : 5
        onFor = settings.string(forKey: Self.accountKey)
        showsTitles = settings.object(forKey: Self.titlesKey) as? Bool ?? true
    }

    /// Whether there is an account to turn them on for.
    var display = CalendarDisplay()
    var canBeOn: Bool { account != nil }

    var isOn: Bool { account != nil && account == onFor }

    /// Only then the app keeps running without its window.
    var areShown: Bool { isOn && !isBlocked }

    /// Turns them off when the user signs out, or somebody else signs in after the session ended.
    func follow(_ session: SessionState) {
        let before = account
        account = Self.identity(of: session)
        // Without an account since the start, the same user may sign in again.
        if onFor != nil && onFor != account && (account != nil || before != nil) { turnOff() }
        guard isOn else { return }
        if account == before { Task { await showDue() } } else { start() }
    }

    func turnOn() {
        onFor = account
        settings.set(account, forKey: Self.accountKey)
        dropsNext = true
        start()
    }

    func turnOff() {
        onFor = nil
        settings.removeObject(forKey: Self.accountKey)
        clearNotifications()
        if let activity { ProcessInfo.processInfo.endActivity(activity) }
        activity = nil
        if [.enabled, .requiresApproval].contains(SMAppService.mainApp.status) { setStartsAtLogin(false) }
    }

    private func start() {
        // Otherwise macOS slows the app down while it has no window. The Mac may sleep all the same.
        activity = activity ?? ProcessInfo.processInfo.beginActivity(
            options: .userInitiatedAllowingIdleSystemSleep, reason: "Reminders")
        // Until the user has answered, this does not come back. After that macOS does not ask again.
        Task {
            _ = try? await UNUserNotificationCenter.current().requestAuthorization(options: [.alert, .sound])
            await showDue()
        }
    }

    /// Also finds out whether macOS shows them. If not, the core is not asked, and what is due waits.
    func showDue() async {
        isBlocked = await !Self.mayShow()
        guard areShown else { return }
        let started = generation
        let due = (try? await client.takeDueReminders(displayZone: display.zone)) ?? []
        // They may have been turned off meanwhile.
        guard isOn, generation == started else { return }
        if dropsNext {
            dropsNext = false
        } else {
            for reminder in due { show(reminder) }
        }
    }

    /// The lock screen alone is no place: nobody would see what is due while the Mac is in use.
    private static func mayShow() async -> Bool {
        await withCheckedContinuation { answer in
            UNUserNotificationCenter.current().getNotificationSettings { @Sendable settings in
                let hasPlace = settings.alertStyle != .none || settings.notificationCenterSetting == .enabled
                answer.resume(returning: hasPlace
                    && [.authorized, .provisional].contains(settings.authorizationStatus))
            }
        }
    }

    // Keep postponements in the running app. Never store titles in a scheduled notification.
    @ObservationIgnored private var postponed: [String: Task<Void, Never>] = [:]
    private var generation = UUID().uuidString

    private func clearNotifications() {
        generation = UUID().uuidString
        for work in postponed.values { work.cancel() }
        postponed.removeAll()
        UNUserNotificationCenter.current().removeAllDeliveredNotifications()
    }

    func snooze(id: String, title: String, body: String, info: [String: String]) {
        guard isOn, info["generation"] == generation else { return }
        postponed[id]?.cancel()
        let seconds = snoozeMinutes * 60
        postponed[id] = Task { [weak self] in
            do { try await Task.sleep(for: .seconds(seconds)) } catch { return }
            while await !Self.mayShow() {
                do { try await Task.sleep(for: .seconds(60)) } catch { return }
            }
            guard let self, !Task.isCancelled, self.isOn else { return }
            self.postponed[id] = nil
            let generic = info["task"] == nil ? String(localized: "Event") : String(localized: "Task due")
            // With titles hidden the heading may already be “Event at 10:00” and the body empty.
            let keepHeading = self.showsTitles || info["generic"] == "1"
            self.deliver(id: id, title: keepHeading ? title : generic, body: body, info: info)
        }
    }

    private func show(_ reminder: Reminder) {
        let (title, body) = words(for: reminder)
        var info: [String: String] = switch reminder.target {
        case .forEvent(let id): ["event": id]
        case .forTask(let id): ["task": id]
        }
        if !showsTitles || reminder.title.isEmpty { info["generic"] = "1" }
        deliver(id: reminder.id, title: title, body: body, info: info)
    }

    private func deliver(id: String, title: String, body: String, info: [String: String]) {
        let content = UNMutableNotificationContent()
        content.title = title
        content.body = body
        if playSound { content.sound = .default }
        content.categoryIdentifier = "reminder"
        content.userInfo = info
        content.userInfo["generation"] = generation
        UNUserNotificationCenter.current().add(
            UNNotificationRequest(identifier: id, content: content, trigger: nil))
    }

    private func words(for reminder: Reminder) -> (String, String) {
        let when = reminder.when?.text(in: display) ?? ""
        if showsTitles && !reminder.title.isEmpty { return (reminder.title, when) }
        switch (reminder.target, reminder.when) {
        case (.forTask, _): return (String(localized: "Task due"), when)
        case (.forEvent, .timed(let at, _)?):
            let day = at.date == CivilDate(display.today) ? "" : TaskDate.day(on: at.date).text(in: display)
            return (String(localized: "Event at \(display.time(at))"), day)
        case (.forEvent, _): return (String(localized: "Event"), when)
        }
    }

    // MARK: Start at login

    func setStartsAtLogin(_ starts: Bool) {
        let app = SMAppService.mainApp
        do {
            if starts { try app.register() } else { try app.unregister() }
        } catch {
            // Without approval it is an error too, and the settings of macOS open below.
            if app.status != .requiresApproval {
                Task { await NSAlert.say(String(localized: "Something went wrong.")) }
            }
        }
        // The user has turned it off there before, and only they can turn it on again.
        if starts && app.status == .requiresApproval { SMAppService.openSystemSettingsLoginItems() }
        readLoginItem()
    }

    /// The user can also change it in System Settings.
    func readLoginItem() { startsAtLogin = SMAppService.mainApp.status == .enabled }

    /// A checksum, because the settings of an app can be read by others.
    private static func identity(of session: SessionState) -> String? {
        switch session {
        case .signedIn(let username, let server, _, _, _), .ended(let username, let server, _):
            SHA256.hash(data: Data("\(server) \(username)".utf8)).map { String(format: "%02x", $0) }.joined()
        case .opening, .signedOut: nil
        }
    }
}

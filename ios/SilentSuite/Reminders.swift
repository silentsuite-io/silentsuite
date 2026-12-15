// SPDX-License-Identifier: AGPL-3.0-only
import UserNotifications
import WebKit

@MainActor
final class Reminders: NSObject, WKScriptMessageHandlerWithReply, UNUserNotificationCenterDelegate {
    private let center = UNUserNotificationCenter.current()
    private let identifiers = (0..<64).map { "reminder-\($0)" }
    private var update: Task<Void, Never>?

    override init() {
        super.init()
        center.delegate = self
    }

    nonisolated func userNotificationCenter(_ center: UNUserNotificationCenter,
                                            willPresent notification: UNNotification,
                                            withCompletionHandler completion: @escaping (UNNotificationPresentationOptions) -> Void) {
        completion([.banner, .sound])
    }

    func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage,
                               replyHandler: @escaping (Any?, String?) -> Void) {
        guard LocalPages.trusts(message),
              let url = message.frameInfo.request.url,
              url.scheme == "silentsuite-desktop", url.host == "app",
              url.port == nil, url.user == nil, url.password == nil else {
            replyHandler(nil, "Invalid source")
            return
        }
        if message.body as? String == "enable" {
            Task {
                let allowed = try? await center.requestAuthorization(options: [.alert, .sound])
                replyHandler(allowed == true, nil)
            }
            return
        }
        let clear = message.body as? String == "clear"
        let now = Date().timeIntervalSince1970 * 1000
        guard let alerts = clear ? [[String: Any]]() : (message.body as? [[String: Any]]),
              alerts.count <= identifiers.count else {
            replyHandler(nil, "Invalid reminders")
            return
        }
        var reminders: [(time: Double, title: String)] = []
        for alert in alerts {
            guard let time = alert["time"] as? Double, time.isFinite, time > 0, time <= now + 14 * 86400000,
                  let title = alert["title"] as? String, title.unicodeScalars.count <= 160 else {
                replyHandler(nil, "Invalid reminder")
                return
            }
            reminders.append((time, title))
        }

        // An in-flight add can finish after cancellation. Drain it before clearing the old slots.
        let previous = update
        previous?.cancel()
        update = Task {
            await previous?.value
            center.removePendingNotificationRequests(withIdentifiers: identifiers)
            if clear { center.removeDeliveredNotifications(withIdentifiers: identifiers) }
            do {
                if !reminders.isEmpty {
                    let settings = await center.notificationSettings()
                    guard settings.authorizationStatus == .authorized else {
                        replyHandler(false, nil)
                        return
                    }
                }
                for (id, reminder) in zip(identifiers, reminders) {
                    if Task.isCancelled { break }
                    let delay = reminder.time / 1000 - Date().timeIntervalSince1970
                    guard delay > 0 else { continue }
                    let content = UNMutableNotificationContent()
                    content.title = "SilentSuite"
                    content.body = reminder.title.isEmpty ? "Reminder" : reminder.title
                    content.sound = .default
                    let trigger = UNTimeIntervalNotificationTrigger(timeInterval: delay, repeats: false)
                    try await center.add(UNNotificationRequest(identifier: id, content: content, trigger: trigger))
                }
                replyHandler(true, nil)
            } catch {
                replyHandler(nil, "Could not schedule reminders")
            }
        }
    }
}

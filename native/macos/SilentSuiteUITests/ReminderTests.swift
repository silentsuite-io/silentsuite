// SPDX-License-Identifier: AGPL-3.0-only
import XCTest

/// The made-up account has two reminders, three seconds after the app has asked for the first time.
/// Something beside the tests allows the app its notifications, see native-macos.yml.
final class ReminderTests: AppTestCase {
    private lazy var center = XCUIApplication(bundleIdentifier: "com.apple.notificationcenterui")

    private func control(_ name: String, in app: XCUIApplication) -> XCUIElement {
        app.descendants(matching: .any)[name].firstMatch
    }

    private func isOn(_ name: String, in app: XCUIApplication) -> Bool {
        control(name, in: app).value.map { "\($0)" } == "1"
    }

    private func openSettings(_ app: XCUIApplication) {
        app.typeKey(",", modifierFlags: [.command, .option])
        XCTAssertTrue(control("reminders", in: app).waitForExistence(timeout: 5), app.debugDescription)
    }

    private func closeSettings(_ app: XCUIApplication) {
        app.typeKey("w", modifierFlags: .command)
        XCTAssertTrue(control("reminders", in: app).waitForNonExistence(timeout: 5), app.debugDescription)
    }

    private func set(_ name: String, to on: Bool, in app: XCUIApplication) {
        control(name, in: app).click()
        wait("\(name) does not change", in: app) { self.isOn(name, in: app) == on }
    }

    private func turnRemindersOn(_ app: XCUIApplication) {
        openSettings(app)
        set("reminders", to: true, in: app)
        // The first time macOS asks the user.
        XCTAssertTrue(text(off, in: app).waitForNonExistence(timeout: 60), app.debugDescription)
        closeSettings(app)
    }

    private let off = "Notifications are off for this app."

    private func wait(_ problem: String, for seconds: TimeInterval = 10, in app: XCUIApplication,
                      until isTrue: () -> Bool) {
        let end = Date(timeIntervalSinceNow: seconds)
        while !isTrue() {
            if Date.now > end {
                screen("whole-screen")
                return XCTFail("\(problem)\n\(app.debugDescription)")
            }
            RunLoop.current.run(until: Date(timeIntervalSinceNow: 0.2))
        }
    }

    private func notification(_ text: String) -> XCUIElement {
        center.descendants(matching: .any).matching(NSPredicate(
            format: "label CONTAINS %@ OR value CONTAINS %@ OR title CONTAINS %@", text, text, text)).firstMatch
    }

    private func screen(_ name: String) {
        let attachment = XCTAttachment(screenshot: XCUIScreen.main.screenshot())
        attachment.name = name
        attachment.lifetime = .keepAlways
        add(attachment)
    }

    private func hideWindow(_ app: XCUIApplication) {
        app.typeKey("w", modifierFlags: .command)
        XCTAssertTrue(app.windows.firstMatch.waitForNonExistence(timeout: 5), app.debugDescription)
    }

    /// The first test by name, because macOS asks only once. An app that ends before the answer takes the
    /// question with it, and macOS does not show it again. So the window stays open here.
    func testBeforeTheAnswer() throws {
        let app = launchDemo()
        openSettings(app)
        set("reminders", to: true, in: app)
        guard text(off, in: app).exists else { throw XCTSkip("The user has answered before.") }
        XCTAssertTrue(text(off, in: app).waitForNonExistence(timeout: 60), app.debugDescription)
    }

    func testEnableNotificationsFromAppearance() {
        let app = launchDemo()
        app.typeKey(",", modifierFlags: .command)
        app.buttons["settings-appearance"].click()
        let enable = app.buttons["enable-notifications"]
        XCTAssertTrue(enable.waitForExistence(timeout: 5))
        enable.click()
        XCTAssertTrue(enable.waitForNonExistence(timeout: 5))
        XCTAssertTrue(text(off, in: app).waitForNonExistence(timeout: 60))
        openSettings(app)
        XCTAssertTrue(isOn("reminders", in: app))
        set("reminders", to: false, in: app)
        closeSettings(app)
        XCTAssertTrue(enable.waitForExistence(timeout: 5))
    }

    func testClickOpensTheItem() {
        let app = launchDemo()
        turnRemindersOn(app)
        hideWindow(app)
        // macOS may show the two as a pile, with either on top.
        var shown: String?
        wait("no reminder is shown\n\(center.debugDescription)", for: 60, in: app) {
            shown = ["Stand-up", "Send the offer"].first { self.notification($0).exists }
            return shown != nil
        }
        screen("reminder")
        guard let shown else { return }
        notification(shown).click()
        XCTAssertTrue(titleField(app).waitForExistence(timeout: 10), app.debugDescription)
        XCTAssertEqual(titleField(app).value as? String, shown)
        screenshot(app, "reminder-clicked")
    }

    func testFailedQuitReopensHiddenNote() {
        let app = launchDemo()
        turnRemindersOn(app)
        app.buttons["Notes"].click()
        let row = noteRow("Planning", in: app)
        XCTAssertTrue(row.waitForExistence(timeout: 5))
        row.click()
        let edit = app.buttons["Edit"].firstMatch
        XCTAssertTrue(edit.waitForExistence(timeout: 5))
        edit.click()
        XCTAssertTrue(titleField(app).waitForExistence(timeout: 5))
        replaceTitle("refused", in: app)
        XCTAssertTrue(problem(app).waitForExistence(timeout: 6))
        hideWindow(app)
        app.typeKey("q", modifierFlags: .command)
        XCTAssertTrue(problem(app).waitForExistence(timeout: 5))
        XCTAssertEqual(titleField(app).value as? String, "refused")
    }

    func testClosingHidesTheWindow() {
        let app = launchDemo()
        // Nothing is stored for this one.
        changeAccount(to: "somebody", remember: false, in: app)
        // System notifications can cover Check Again indefinitely. Leave the right side of the
        // display clear so the test still verifies the actual button is hittable.
        let edge = app.windows["main"].coordinate(withNormalizedOffset: CGVector(dx: 1, dy: 0.5))
            .withOffset(CGVector(dx: -1, dy: 0))
        edge.click(forDuration: 0.2, thenDragTo: edge.withOffset(CGVector(dx: -410, dy: 0)))
        turnRemindersOn(app)
        // The core keeps this change, so hiding the window loses nothing.
        create("unconfirmed", in: app)
        app.typeKey("w", modifierFlags: .command)
        XCTAssertTrue(titleField(app).exists, "the window closes with an open editor")
        saveWithoutAnswer(in: app)
        hideWindow(app)

        // Closing the settings, now the last window, does not end the app.
        openSettings(app)
        closeSettings(app)
        XCTAssertFalse(app.wait(for: .notRunning, timeout: 2))

        XCUIApplication(bundleIdentifier: "com.apple.dock").dockItems
            .matching(NSPredicate(format: "label BEGINSWITH 'SilentSuite' OR title BEGINSWITH 'SilentSuite'"))
            .firstMatch.click()
        XCTAssertTrue(event("Stand-up", in: app).waitForExistence(timeout: 5), app.debugDescription)
        hideWindow(app)
        app.typeKey("q", modifierFlags: .command)
        XCTAssertTrue(text("Quit and delete changes?", in: app).waitForExistence(timeout: 5), app.debugDescription)
        XCTAssertTrue(event("Stand-up", in: app).exists, "the question comes without the window")
        app.windows.buttons["Quit"].firstMatch.click()
        XCTAssertTrue(app.wait(for: .notRunning, timeout: 10))
    }

    /// Without an account no reminder comes, and nothing else would say so.
    func testWindowComesBack() {
        let app = launchDemo()
        turnRemindersOn(app)
        let tryAgain = app.buttons["Try Again"]
        for (title, shows) in [("locked later", tryAgain), ("ended later", app.buttons["Sign In"])] {
            create(title, in: app)
            save(in: app)
            hideWindow(app)
            XCTAssertTrue(shows.waitForExistence(timeout: 20), app.debugDescription)
            if title == "locked later" {
                tryAgain.click()
                XCTAssertTrue(event("Stand-up", in: app).waitForExistence(timeout: 5), app.debugDescription)
            }
        }
    }

    func testWindowComesBackForEachReason() {
        let app = launchDemo()
        turnRemindersOn(app)
        create("locked and ended later", in: app)
        save(in: app)
        for shows in ["Try Again", "Sign In"] {
            hideWindow(app)
            XCTAssertTrue(app.buttons[shows].waitForExistence(timeout: 20), app.debugDescription)
        }
    }

    func testWindowComesBackWithoutReminders() {
        let app = launchDemo()
        turnRemindersOn(app)
        hideWindow(app)
        openSettings(app)
        set("reminders", to: false, in: app)
        XCTAssertTrue(event("Stand-up", in: app).waitForExistence(timeout: 5), app.debugDescription)
        closeSettings(app)
        app.typeKey("w", modifierFlags: .command)
        XCTAssertTrue(app.wait(for: .notRunning, timeout: 10))
    }

    func testWindowComesBackAtTheNextStart() {
        let app = launchDemo()
        turnRemindersOn(app)
        hideWindow(app)
        // As a second copy does, before it ends.
        DistributedNotificationCenter.default().postNotificationName(
            Notification.Name("io.silentsuite.macos.test.second-copy"), object: nil, userInfo: nil,
            deliverImmediately: true)
        XCTAssertTrue(event("Stand-up", in: app).waitForExistence(timeout: 5), app.debugDescription)

        // macOS itself would start without it if it was hidden at the end.
        hideWindow(app)
        app.typeKey("q", modifierFlags: .command)
        XCTAssertTrue(app.wait(for: .notRunning, timeout: 10))
        _ = launchDemo()
    }

    func testSettings() {
        var app = launchDemo()
        openSettings(app)
        for name in ["showTitles", "startAtLogin"] {
            XCTAssertFalse(control(name, in: app).isEnabled, name)
        }
        set("reminders", to: true, in: app)
        XCTAssertTrue(isOn("showTitles", in: app))
        set("showTitles", to: false, in: app)
        set("startAtLogin", to: true, in: app)
        screen("settings")
        app.terminate()

        app = launchDemo(arguments: ["--again"])
        // Without titles.
        wait("no reminder is shown\n\(center.debugDescription)", for: 60, in: app) {
            self.notification("Event at").exists || self.notification("Task due").exists
        }
        screen("reminder-without-title")
        XCTAssertFalse(notification("Stand-up").exists)
        openSettings(app)
        XCTAssertTrue(isOn("reminders", in: app))
        XCTAssertFalse(isOn("showTitles", in: app))
        // Titles that are shown already go away as well. These have none, but nobody can tell.
        set("showTitles", to: true, in: app)
        set("showTitles", to: false, in: app)
        wait("the reminders are still shown\n\(center.debugDescription)", in: app) {
            !self.notification("Event at").exists && !self.notification("Task due").exists
        }
        XCTAssertTrue(isOn("startAtLogin", in: app))
        set("reminders", to: false, in: app)
        XCTAssertFalse(isOn("startAtLogin", in: app))
        closeSettings(app)
        app.typeKey("w", modifierFlags: .command)
        XCTAssertTrue(app.wait(for: .notRunning, timeout: 10))
    }

    func testNextAccountStartsWithoutThem() {
        let app = launchDemo()
        turnRemindersOn(app)
        changeAccount(to: "somebody", in: app)
        openSettings(app)
        XCTAssertFalse(isOn("reminders", in: app))
    }
}

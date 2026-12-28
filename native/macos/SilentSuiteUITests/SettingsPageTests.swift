// SPDX-License-Identifier: AGPL-3.0-only
import XCTest

final class SettingsPageTests: AppTestCase {
    func testAdminUsesOwnServerAndDoesNotOpenAutomatically() {
        let app = launchDemo()
        app.buttons["Admin"].click()
        XCTAssertTrue(text("Server responded", in: app).waitForExistence(timeout: 5))
        XCTAssertEqual(app.state, .runningForeground)
        app.buttons["Calendar"].click()
        changeAccount(to: "offline", server: "https://sync.example.com/Team/", in: app)
        app.buttons["Admin"].click()
        XCTAssertTrue(text("Server unreachable", in: app).waitForExistence(timeout: 5))
        app.buttons["Re-check"].click()
        XCTAssertTrue(text("Server unreachable", in: app).waitForExistence(timeout: 5))
        XCTAssertEqual(app.buttons["Open admin panel"].value as? String, "https://sync.example.com/Team/admin/")
        XCTAssertEqual(app.state, .runningForeground)
        app.buttons["Calendar"].click()
        changeAccount(to: "hosted", in: app)
        XCTAssertFalse(app.buttons["Admin"].exists)
    }

    func testAccountNavigationAndShortcuts() {
        let app = launchDemo()
        app.typeKey(",", modifierFlags: .command)
        XCTAssertTrue(app.staticTexts["Profile"].waitForExistence(timeout: 5), app.debugDescription)
        XCTAssertTrue(text("Connected server", in: app).exists)
        XCTAssertFalse(app.buttons["Subscription"].exists)
        app.buttons["Security"].click()
        XCTAssertTrue(app.staticTexts["Account fingerprint"].waitForExistence(timeout: 5))
        XCTAssertFalse(app.staticTexts["Profile"].exists)
        XCTAssertTrue(text("Fingerprint unavailable", in: app).waitForExistence(timeout: 5))
        XCTAssertFalse(app.buttons["Copy fingerprint"].exists)
        app.buttons["Desktop bridge"].click()
        XCTAssertTrue(app.staticTexts["Download the bridge"].waitForExistence(timeout: 5))
        app.typeKey(",", modifierFlags: .command)
        XCTAssertTrue(app.staticTexts["Profile"].waitForExistence(timeout: 5))
        app.typeKey("1", modifierFlags: [.command, .option])
        XCTAssertTrue(app.buttons["Month"].waitForExistence(timeout: 5))
        app.buttons["Settings"].firstMatch.click()
        XCTAssertTrue(app.staticTexts["Profile"].waitForExistence(timeout: 5))
    }

    func testPreferencesChangeTheWeekAndSendOnlyOnRequest() {
        let app = XCUIApplication()
        app.launchEnvironment["SILENTSUITE_DEMO_NOW"] = "2026-12-24T10:05"
        app.launchEnvironment["SILENTSUITE_DEMO_ZONE"] = "Europe/Berlin"
        app.launchArguments = ["--demo"]
        app.launch()
        XCTAssertTrue(event("Planning", in: app).waitForExistence(timeout: 30))
        app.typeKey(",", modifierFlags: .command)
        let sunday = app.buttons["Sunday"]
        XCTAssertTrue(sunday.waitForExistence(timeout: 10), app.debugDescription)
        sunday.click()
        XCTAssertTrue(text("Saved on this Mac", in: app).waitForExistence(timeout: 5))
        app.buttons["24-hour"].click()
        let send = app.buttons["send-settings"]
        XCTAssertTrue(send.waitForExistence(timeout: 5))
        send.click()
        XCTAssertTrue(text("Preferences sent", in: app).waitForExistence(timeout: 10))
        app.typeKey("1", modifierFlags: [.command, .option])
        let planning = event("Planning", in: app)
        XCTAssertTrue(planning.waitForExistence(timeout: 5))
        XCTAssertTrue(planning.label.contains("14:00"), planning.label)
        let first = app.descendants(matching: .any).matching(NSPredicate(format: "identifier IN {'week-day','week-today'}")).firstMatch
        XCTAssertTrue(first.waitForExistence(timeout: 5))
        XCTAssertTrue(first.label.contains("Sunday") || (first.value as? String ?? "").contains("Sunday"))
        screenshot(app, "settings-week-applied")
    }

    func testDefaultReminderCanBeRemovedAndUnsentChangesBlockSignOut() {
        let app = launchDemo()
        app.typeKey(",", modifierFlags: .command)
        XCTAssertTrue(app.popUpButtons["default-reminder"].waitForExistence(timeout: 5))
        pick("1 day before", from: "default-reminder", in: app)
        XCTAssertTrue(text("Saved on this Mac", in: app).waitForExistence(timeout: 5))
        signOut(app)
        let discard = app.windows.buttons["Discard and Sign Out"].firstMatch
        XCTAssertTrue(discard.waitForExistence(timeout: 5))
        app.typeKey(.escape, modifierFlags: [])
        XCTAssertTrue(discard.waitForNonExistence(timeout: 5))
        app.typeKey("1", modifierFlags: [.command, .option])
        create("No reminder", in: app)
        XCTAssertEqual(app.popUpButtons["event-reminder"].value as? String, "1 day before")
        pick("None", from: "event-reminder", in: app)
        XCTAssertEqual(app.popUpButtons["event-reminder"].value as? String, "None")
        save(in: app)
        signOut(app)
        XCTAssertTrue(discard.waitForExistence(timeout: 5))
        discard.click()
        XCTAssertTrue(app.textFields["username"].waitForExistence(timeout: 5))
    }

    func testLanguageSwitchAndEnglishFallback() {
        let app = launchDemo()
        app.typeKey(",", modifierFlags: .command)
        XCTAssertTrue(app.buttons["Deutsch"].waitForExistence(timeout: 5))
        app.buttons["Deutsch"].click()
        XCTAssertTrue(app.buttons["Kalender"].waitForExistence(timeout: 5))
        XCTAssertTrue(app.buttons["Sicherheit"].exists)
        XCTAssertTrue(app.staticTexts["Profile"].exists)
        app.buttons["Italiano"].click()
        XCTAssertTrue(app.buttons["Calendario"].waitForExistence(timeout: 5))
        XCTAssertTrue(app.buttons["Sicurezza"].exists)
        app.buttons["English"].click()
        XCTAssertTrue(app.buttons["Calendar"].waitForExistence(timeout: 5))
        XCTAssertTrue(app.buttons["Security"].exists)
    }

    func testSubscriptionOnlyForHostedAccount() {
        let app = launchDemo()
        changeAccount(to: "hosted", in: app)
        app.typeKey(",", modifierFlags: .command)
        let subscription = app.buttons["Subscription"]
        XCTAssertTrue(subscription.waitForExistence(timeout: 5))
        XCTAssertFalse(app.buttons["send-settings"].exists)
        subscription.click()
        XCTAssertTrue(text("Account access", in: app).waitForExistence(timeout: 5))
    }
}

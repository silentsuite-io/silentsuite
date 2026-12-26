// SPDX-License-Identifier: AGPL-3.0-only
import XCTest

final class SettingsPageTests: AppTestCase {
    func testAccountNavigationAndShortcuts() {
        let app = launchDemo()
        app.typeKey(",", modifierFlags: .command)
        XCTAssertTrue(text("Profile", in: app).waitForExistence(timeout: 5), app.debugDescription)
        XCTAssertTrue(text("Connected server", in: app).exists)
        XCTAssertFalse(app.buttons["Subscription"].exists)
        app.buttons["Security"].click()
        XCTAssertTrue(text("Account fingerprint", in: app).waitForExistence(timeout: 5))
        XCTAssertFalse(text("Profile", in: app).exists)
        app.buttons["Desktop bridge"].click()
        XCTAssertTrue(text("Download the bridge", in: app).waitForExistence(timeout: 5))
        app.typeKey(",", modifierFlags: .command)
        XCTAssertTrue(text("Profile", in: app).waitForExistence(timeout: 5))
        app.typeKey("1", modifierFlags: [.command, .option])
        XCTAssertTrue(app.buttons["Month"].waitForExistence(timeout: 5))
        app.buttons["Settings"].firstMatch.click()
        XCTAssertTrue(text("Profile", in: app).waitForExistence(timeout: 5))
    }

    func testSubscriptionOnlyForHostedAccount() {
        let app = launchDemo()
        changeAccount(to: "hosted", in: app)
        app.typeKey(",", modifierFlags: .command)
        let subscription = app.buttons["Subscription"]
        XCTAssertTrue(subscription.waitForExistence(timeout: 5))
        subscription.click()
        XCTAssertTrue(text("Account access", in: app).waitForExistence(timeout: 5))
    }
}

// SPDX-License-Identifier: AGPL-3.0-only
import XCTest

@MainActor
final class MonthTests: XCTestCase {
    func testMonth() {
        continueAfterFailure = false
        let app = launch()
        let title = app.windows.firstMatch.title

        for name in ["Personal", "Work", "Familie", "Team holidays"] {
            XCTAssertTrue(app.checkBoxes[name].exists, app.debugDescription)
        }
        XCTAssertTrue(event("Zahnarzt Müller", in: app).exists, app.debugDescription)
        XCTAssertTrue(event("Lisbon", in: app).exists, app.debugDescription)
        screenshot(app, "month-light")

        app.checkBoxes["Personal"].click()
        XCTAssertTrue(event("Zahnarzt Müller", in: app).waitForNonExistence(timeout: 5))
        XCTAssertTrue(event("Lisbon", in: app).exists)
        app.checkBoxes["Personal"].click()
        XCTAssertTrue(event("Zahnarzt Müller", in: app).waitForExistence(timeout: 5))

        app.typeKey(.rightArrow, modifierFlags: .command)
        XCTAssertNotEqual(app.windows.firstMatch.title, title)
        app.typeKey("t", modifierFlags: .command)
        XCTAssertEqual(app.windows.firstMatch.title, title)
    }

    func testDark() {
        XCUIDevice.shared.appearance = .dark
        defer { XCUIDevice.shared.appearance = .light }
        screenshot(launch(), "month-dark")
    }

    private func launch() -> XCUIApplication {
        let app = XCUIApplication()
        app.launch()
        XCTAssertTrue(event("Stand-up", in: app).waitForExistence(timeout: 30), app.debugDescription)
        return app
    }

    private func event(_ title: String, in app: XCUIApplication) -> XCUIElement {
        app.descendants(matching: .any)
            .matching(NSPredicate(format: "label BEGINSWITH %@", title + ",")).firstMatch
    }

    private func screenshot(_ app: XCUIApplication, _ name: String) {
        let attachment = XCTAttachment(screenshot: app.windows.firstMatch.screenshot())
        attachment.name = name
        attachment.lifetime = .keepAlways
        add(attachment)
    }
}

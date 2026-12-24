// SPDX-License-Identifier: AGPL-3.0-only
import XCTest

/// Runs the app on the core's made-up account. The app reads again only when the core's listener
/// tells it to, so every check for a changed event, calendar or session also covers the listener.
@MainActor
final class CalendarTests: XCTestCase {
    override func tearDown() async throws {
        if let testRun, testRun.totalFailureCount > 0 {
            screenshot(XCUIApplication(), "failed-" + name.filter(\.isLetter))
        }
    }

    func testMonth() {
        let app = launch()
        let title = app.windows.firstMatch.title
        for name in ["Personal", "Work", "Familie", "Team holidays"] {
            XCTAssertTrue(app.checkBoxes[name].exists, app.debugDescription)
        }
        XCTAssertTrue(event("Lisbon", in: app).exists, app.debugDescription)
        screenshot(app, "month-light")

        app.checkBoxes["Personal"].click()
        XCTAssertTrue(event("Zahnarzt Müller", in: app).waitForNonExistence(timeout: 5))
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
        let app = launch()
        screenshot(app, "month-dark")
        app.typeKey("2", modifierFlags: .command)
        XCTAssertTrue(event("Stand-up", in: app).waitForExistence(timeout: 5))
        screenshot(app, "week-dark")
    }

    func testWeekAndAgendaByKeyboard() {
        let app = launch()
        app.typeKey("2", modifierFlags: .command)
        XCTAssertTrue(event("Stand-up", in: app).waitForExistence(timeout: 5))
        screenshot(app, "week-light")

        // The next month: the list of this one starts at today.
        app.typeKey("3", modifierFlags: .command)
        app.typeKey(.rightArrow, modifierFlags: .command)
        let row = event("Stand-up", in: app)
        XCTAssertTrue(row.waitForExistence(timeout: 5), app.debugDescription)
        screenshot(app, "agenda-light")
        row.click()
        app.typeKey(.return, modifierFlags: [])
        XCTAssertTrue(titleField(app).waitForExistence(timeout: 5), app.debugDescription)
        XCTAssertEqual(titleField(app).value as? String, "Stand-up")
        app.typeKey(.escape, modifierFlags: [])
        XCTAssertTrue(titleField(app).waitForNonExistence(timeout: 5))
    }

    /// An hour ahead of the made-up events' zone all year.
    func testOtherTimeZone() {
        let app = launch(zone: "Europe/Helsinki")
        let planning = event("Planning", in: app)
        XCTAssertTrue(planning.label.contains("3:00"), planning.label)
        planning.click()
        XCTAssertTrue(app.staticTexts["Europe/Berlin"].waitForExistence(timeout: 5), app.debugDescription)
        // The fields show 2:00, the time in the event's own zone.
        screenshot(app, "editor-other-zone")
        // Saving another field must not move the event.
        replaceTitle("Workshop", in: app)
        app.buttons["Save"].click()
        choose("All Events", in: app)
        XCTAssertTrue(event("Workshop", in: app).waitForExistence(timeout: 5), app.debugDescription)
        XCTAssertTrue(event("Workshop", in: app).label.contains("3:00"), event("Workshop", in: app).label)
    }

    func testCreateAndDelete() {
        let app = launch()
        create("Picnic", in: app)
        screenshot(app, "editor-new")
        app.buttons["Save"].click()
        XCTAssertTrue(event("Picnic", in: app).waitForExistence(timeout: 5), app.debugDescription)

        event("Picnic", in: app).click()
        XCTAssertTrue(titleField(app).waitForExistence(timeout: 5))
        app.buttons["Delete"].firstMatch.click()
        choose("Delete Event", in: app)
        XCTAssertTrue(event("Picnic", in: app).waitForNonExistence(timeout: 5))
    }

    func testRepeatingEvent() {
        let app = launch()
        let count = buttons("Stand-up", in: app).count

        event("Stand-up", in: app).click()
        XCTAssertTrue(titleField(app).waitForExistence(timeout: 5))
        screenshot(app, "editor-repeating")
        replaceTitle("Moved", in: app)
        app.buttons["Save"].click()
        XCTAssertTrue(app.buttons["Only This Event"].waitForExistence(timeout: 5), app.debugDescription)
        screenshot(app, "this-or-all")
        choose("Only This Event", in: app)
        XCTAssertTrue(event("Moved", in: app).waitForExistence(timeout: 5), app.debugDescription)
        XCTAssertEqual(buttons("Stand-up", in: app).count, count - 1)

        event("Stand-up", in: app).click()
        XCTAssertTrue(titleField(app).waitForExistence(timeout: 5))
        replaceTitle("Daily", in: app)
        app.buttons["Save"].click()
        choose("All Events", in: app)
        XCTAssertTrue(event("Stand-up", in: app).waitForNonExistence(timeout: 5))
        XCTAssertEqual(buttons("Daily", in: app).count, count - 1)

        event("Daily", in: app).click()
        XCTAssertTrue(titleField(app).waitForExistence(timeout: 5))
        app.buttons["Delete"].firstMatch.click()
        choose("All Events", in: app)
        XCTAssertTrue(event("Daily", in: app).waitForNonExistence(timeout: 5))
    }

    /// The made-up account answers with the result an event is named after.
    func testFailedSavesKeepTheFields() {
        let app = launch()
        create("refused", in: app)
        app.buttons["Save"].click()
        XCTAssertTrue(problem(app).waitForExistence(timeout: 5), app.debugDescription)
        XCTAssertEqual(titleField(app).value as? String, "refused")

        replaceTitle("conflict", in: app)
        app.buttons["Save"].click()
        waitForProblem(containing: "changed elsewhere", in: app)
        XCTAssertEqual(titleField(app).value as? String, "conflict")
        screenshot(app, "save-conflict")

        replaceTitle("unconfirmed", in: app)
        app.buttons["Save"].click()
        waitForProblem(containing: "did not answer", in: app)
        XCTAssertEqual(titleField(app).value as? String, "unconfirmed")
        // Saving again could make a second event.
        XCTAssertFalse(app.buttons["Save"].isEnabled)
        XCTAssertFalse(titleField(app).isEnabled)
        screenshot(app, "save-unconfirmed")
        // The bar behind the editor has the same button.
        app.sheets.buttons["Check Again"].click()
        XCTAssertTrue(titleField(app).waitForNonExistence(timeout: 5))
        XCTAssertTrue(event("unconfirmed", in: app).waitForExistence(timeout: 5), app.debugDescription)
        XCTAssertEqual(buttons("unconfirmed", in: app).count, 1)

        // The same after the editor is closed.
        create("unconfirmed", in: app)
        app.buttons["Save"].click()
        waitForProblem(containing: "did not answer", in: app)
        app.buttons["Close"].click()
        XCTAssertTrue(titleField(app).waitForNonExistence(timeout: 5))
        XCTAssertTrue(app.buttons["Check Again"].waitForExistence(timeout: 5), app.debugDescription)
        screenshot(app, "unconfirmed-bar")
        app.buttons["Check Again"].click()
        XCTAssertTrue(app.buttons["Check Again"].waitForNonExistence(timeout: 5))
        XCTAssertEqual(buttons("unconfirmed", in: app).count, 2)
    }

    func testConflictShowsCurrentEvent() {
        let app = launch()
        event("Zahnarzt Müller", in: app).click()
        XCTAssertTrue(titleField(app).waitForExistence(timeout: 5))
        replaceTitle("conflict", in: app)
        app.buttons["Save"].click()
        XCTAssertTrue(app.buttons["Show Current"].waitForExistence(timeout: 5), app.debugDescription)
        XCTAssertEqual(titleField(app).value as? String, "conflict")
        app.buttons["Show Current"].click()
        XCTAssertTrue(problem(app).waitForNonExistence(timeout: 5))
        XCTAssertEqual(titleField(app).value as? String, "Zahnarzt Müller")
    }

    func testReadOnlyCalendar() {
        let app = launch()
        event("Office closed", in: app).click()
        XCTAssertTrue(titleField(app).waitForExistence(timeout: 5))
        XCTAssertTrue(app.buttons["Done"].waitForExistence(timeout: 5), app.debugDescription)
        XCTAssertFalse(titleField(app).isEnabled)
        XCTAssertFalse(app.buttons["Save"].exists)
        XCTAssertFalse(app.buttons["Delete"].exists)
        screenshot(app, "editor-read-only")
    }

    func testSignOutAndIn() {
        let app = launch()
        create("unconfirmed", in: app)
        app.buttons["Save"].click()
        waitForProblem(containing: "did not answer", in: app)
        app.buttons["Close"].click()
        XCTAssertTrue(titleField(app).waitForNonExistence(timeout: 5))

        signOut(app)
        let warning = app.windows.buttons["Sign Out"].firstMatch
        XCTAssertTrue(warning.waitForExistence(timeout: 5), app.debugDescription)
        screenshot(app, "sign-out-warning")
        warning.click()

        let username = app.textFields["username"]
        XCTAssertTrue(username.waitForExistence(timeout: 5), app.debugDescription)
        XCTAssertFalse(event("Stand-up", in: app).exists)
        screenshot(app, "sign-in")

        app.descendants(matching: .any)["Own server"].firstMatch.click()
        type("http://example.com", into: app.textFields["server"])
        type("two-factor", into: username)
        type("wrong", into: app.secureTextFields["password"])
        app.buttons["Sign In"].click()
        waitForProblem(containing: "https://", in: app)
        type("https://example.com", into: app.textFields["server"])
        app.buttons["Sign In"].click()
        waitForProblem(containing: "Wrong email", in: app)
        screenshot(app, "sign-in-problem")
        type("made-up", into: app.secureTextFields["password"])
        app.buttons["Sign In"].click()

        let code = app.textFields["code"]
        XCTAssertTrue(code.waitForExistence(timeout: 5), app.debugDescription)
        screenshot(app, "two-factor")
        type("000000", into: code)
        app.buttons["Sign In"].click()
        waitForProblem(containing: "Wrong code", in: app)
        type("123456", into: code)
        app.typeKey(.return, modifierFlags: [])
        XCTAssertTrue(event("Stand-up", in: app).waitForExistence(timeout: 5), app.debugDescription)
        XCTAssertFalse(event("unconfirmed", in: app).exists)

        // Without waiting changes there is nothing to ask.
        signOut(app)
        XCTAssertTrue(username.waitForExistence(timeout: 5), app.debugDescription)
        XCTAssertEqual(username.value as? String, "")
    }

    // MARK: -

    private func launch(zone: String = "Etc/UTC") -> XCUIApplication {
        continueAfterFailure = false
        let app = XCUIApplication()
        app.launchEnvironment["TZ"] = zone
        app.launch()
        XCTAssertTrue(event("Stand-up", in: app).waitForExistence(timeout: 30), app.debugDescription)
        return app
    }

    private func event(_ title: String, in app: XCUIApplication) -> XCUIElement {
        app.descendants(matching: .any)
            .matching(NSPredicate(format: "label BEGINSWITH %@", title + ",")).firstMatch
    }

    /// Every day of the month grid that shows the event.
    private func buttons(_ title: String, in app: XCUIApplication) -> XCUIElementQuery {
        app.buttons.matching(NSPredicate(format: "label BEGINSWITH %@", title + ","))
    }

    private func titleField(_ app: XCUIApplication) -> XCUIElement { app.textFields["title"] }

    private func problem(_ app: XCUIApplication) -> XCUIElement { app.staticTexts["problem"] }

    private func waitForProblem(containing text: String, in app: XCUIApplication) {
        let shown = app.staticTexts.matching(
            NSPredicate(format: "identifier == 'problem' AND (value CONTAINS %@ OR label CONTAINS %@)", text, text))
        XCTAssertTrue(shown.firstMatch.waitForExistence(timeout: 5), app.debugDescription)
    }

    private func create(_ title: String, in app: XCUIApplication) {
        app.typeKey("n", modifierFlags: .command)
        XCTAssertTrue(titleField(app).waitForExistence(timeout: 5), app.debugDescription)
        replaceTitle(title, in: app)
    }

    private func replaceTitle(_ title: String, in app: XCUIApplication) {
        type(title, into: titleField(app))
    }

    private func type(_ text: String, into field: XCUIElement) {
        field.click()
        field.typeKey("a", modifierFlags: .command)
        field.typeText(text)
    }

    private func choose(_ button: String, in app: XCUIApplication) {
        // Dialog buttons are in the Touch Bar as well, so a click needs one of them.
        let shown = app.windows.buttons[button].firstMatch
        XCTAssertTrue(shown.waitForExistence(timeout: 5), app.debugDescription)
        shown.click()
        XCTAssertTrue(titleField(app).waitForNonExistence(timeout: 5), app.debugDescription)
    }

    private func signOut(_ app: XCUIApplication) {
        app.menuBars.menuBarItems["Account"].click()
        app.menuBars.menuItems["Sign Out"].click()
    }

    private func screenshot(_ app: XCUIApplication, _ name: String) {
        let attachment = XCTAttachment(screenshot: app.windows.firstMatch.screenshot())
        attachment.name = name
        attachment.lifetime = .keepAlways
        add(attachment)
    }
}

// SPDX-License-Identifier: AGPL-3.0-only
import XCTest

/// Runs the app on the core's made-up account. The app reads again only when the core's listener
/// tells it to, so every check for a changed event, calendar or session also covers the listener.
final class CalendarTests: AppTestCase {
    func testMonth() {
        let app = launchDemo()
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
        let app = launchDemo()
        screenshot(app, "month-dark")
        app.typeKey("2", modifierFlags: .command)
        XCTAssertTrue(event("Stand-up", in: app).waitForExistence(timeout: 5))
        screenshot(app, "week-dark")
    }

    func testWeekAndAgendaByKeyboard() {
        let app = launchDemo()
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
        let app = launchDemo(zone: "Europe/Helsinki")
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
        let app = launchDemo()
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
        let app = launchDemo()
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
        let app = launchDemo()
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

    /// The core keeps a change without an answer until the user says what to do with it.
    func testUnsavedChangeIsKept() {
        let app = launchDemo()
        let checkAgain = app.buttons["Check Again"]
        create("unconfirmed conflict", in: app)
        app.buttons["Save"].click()
        waitForProblem(containing: "did not answer", in: app)
        app.sheets.buttons["Check Again"].click()
        waitForProblem(containing: "changed elsewhere", in: app)
        XCTAssertEqual(titleField(app).value as? String, "unconfirmed conflict")
        app.sheets.buttons["Cancel"].click()
        XCTAssertTrue(titleField(app).waitForNonExistence(timeout: 5))

        checkAgain.click()
        let discard = app.windows.buttons["Discard"].firstMatch
        XCTAssertTrue(discard.waitForExistence(timeout: 5), app.debugDescription)
        screenshot(app, "not-saved")
        app.typeKey(.escape, modifierFlags: [])
        XCTAssertTrue(discard.waitForNonExistence(timeout: 5), app.debugDescription)
        checkAgain.click()
        choose("Discard", in: app)
        XCTAssertTrue(checkAgain.waitForNonExistence(timeout: 5), app.debugDescription)
        XCTAssertFalse(event("unconfirmed conflict", in: app).exists)
    }

    func testUnsavedChangeIsEditedAgain() {
        let app = launchDemo()
        failToSave("Zahnarzt Müller", in: app)
        editAgain(app)
        XCTAssertTrue(app.buttons["Show Current"].exists, app.debugDescription)
        screenshot(app, "edit-again")
        replaceTitle("Rescued", in: app)
        app.buttons["Save"].click()
        XCTAssertTrue(event("Rescued", in: app).waitForExistence(timeout: 5), app.debugDescription)
        // It is the same event, not a second one.
        XCTAssertTrue(event("Zahnarzt Müller", in: app).waitForNonExistence(timeout: 5), app.debugDescription)
        XCTAssertTrue(app.buttons["Check Again"].waitForNonExistence(timeout: 5), app.debugDescription)
    }

    func testUnsavedChangeOfAnEventThatIsGone() {
        let app = launchDemo()
        failToSave("Stand-up", scope: "Only This Event", in: app)
        event("Stand-up", in: app).click()
        XCTAssertTrue(titleField(app).waitForExistence(timeout: 5), app.debugDescription)
        app.buttons["Delete"].firstMatch.click()
        choose("All Events", in: app)
        XCTAssertTrue(event("Stand-up", in: app).waitForNonExistence(timeout: 5), app.debugDescription)

        editAgain(app)
        XCTAssertFalse(app.buttons["Show Current"].exists, app.debugDescription)
        replaceTitle("Rescued", in: app)
        app.buttons["Save"].click()
        XCTAssertTrue(event("Rescued", in: app).waitForExistence(timeout: 5), app.debugDescription)
        // One occurrence was changed, so it does not become a series.
        XCTAssertEqual(buttons("Rescued", in: app).count, 1)
        XCTAssertTrue(app.buttons["Check Again"].waitForNonExistence(timeout: 5), app.debugDescription)
    }

    /// Changes an event and closes the editor before it is known that this is not saved.
    private func failToSave(_ title: String, scope: String? = nil, in app: XCUIApplication) {
        event(title, in: app).click()
        XCTAssertTrue(titleField(app).waitForExistence(timeout: 5), app.debugDescription)
        replaceTitle("unconfirmed conflict", in: app)
        app.buttons["Save"].click()
        if let scope {
            let button = app.windows.buttons[scope].firstMatch
            XCTAssertTrue(button.waitForExistence(timeout: 5), app.debugDescription)
            button.click()
        }
        waitForProblem(containing: "did not answer", in: app)
        app.buttons["Close"].click()
        XCTAssertTrue(titleField(app).waitForNonExistence(timeout: 5), app.debugDescription)
    }

    private func editAgain(_ app: XCUIApplication) {
        app.buttons["Check Again"].click()
        let edit = app.windows.buttons["Edit"].firstMatch
        XCTAssertTrue(edit.waitForExistence(timeout: 5), app.debugDescription)
        edit.click()
        waitForProblem(containing: "changed elsewhere", in: app)
        XCTAssertEqual(titleField(app).value as? String, "unconfirmed conflict")
    }

    func testConflictShowsCurrentEvent() {
        let app = launchDemo()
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
        let app = launchDemo()
        event("Office closed", in: app).click()
        XCTAssertTrue(titleField(app).waitForExistence(timeout: 5))
        XCTAssertTrue(app.buttons["Done"].waitForExistence(timeout: 5), app.debugDescription)
        XCTAssertFalse(titleField(app).isEnabled)
        XCTAssertFalse(app.buttons["Save"].exists)
        XCTAssertFalse(app.buttons["Delete"].exists)
        screenshot(app, "editor-read-only")
    }

    func testSignOutAndIn() {
        let app = launchDemo()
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

    /// The made-up hosted service knows accounts by what is wrong with them.
    func testHostedAccounts() {
        let app = launchDemo()
        let username = app.textFields["username"]
        signOut(app)
        XCTAssertTrue(username.waitForExistence(timeout: 5), app.debugDescription)
        type("no-access", into: username)
        type("made-up", into: app.secureTextFields["password"])
        app.buttons["Sign In"].click()
        waitForProblem(containing: "no access to the app", in: app)

        for (name, text) in [("read-only", "This account is read-only"), ("unconfirmed", "not confirmed yet")] {
            type(name, into: username)
            type("made-up", into: app.secureTextFields["password"])
            // macOS offers saved passwords here, and Return can go to that menu.
            app.buttons["Sign In"].click()
            XCTAssertTrue(event("Stand-up", in: app).waitForExistence(timeout: 5), app.debugDescription)
            let bar = app.staticTexts.matching(NSPredicate(format: "value CONTAINS %@ OR label CONTAINS %@", text, text))
            XCTAssertTrue(bar.firstMatch.waitForExistence(timeout: 5), app.debugDescription)
            XCTAssertFalse(app.toolbars.buttons["New Event"].firstMatch.isEnabled, app.debugDescription)
            screenshot(app, "account-\(name)")
            signOut(app)
            XCTAssertTrue(username.waitForExistence(timeout: 5), app.debugDescription)
        }
    }
}

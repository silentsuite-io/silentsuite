// SPDX-License-Identifier: AGPL-3.0-only
import XCTest

/// The tasks of the core's made-up account.
final class TaskTests: AppTestCase {
    private func launchTasks() -> XCUIApplication {
        let app = launchDemo()
        app.typeKey("2", modifierFlags: [.command, .option])
        XCTAssertTrue(text("Tax return", in: app).waitForExistence(timeout: 5), app.debugDescription)
        return app
    }

    func testList() {
        let app = launchTasks()
        for heading in ["Overdue", "Today", "Next 7 Days", "Later", "No Date", "Completed", "Cancelled"] {
            XCTAssertTrue(app.staticTexts[heading].waitForExistence(timeout: 5), heading + app.debugDescription)
        }
        screenshot(app, "tasks-light")

        // It repeats, but marking it as done ends all of it.
        let plants = app.checkBoxes["Water the plants"]
        plants.click()
        XCTAssertTrue(plants.waitForNonExistence(timeout: 5), app.debugDescription)
        app.disclosureTriangles.firstMatch.click()
        XCTAssertTrue(plants.waitForExistence(timeout: 5), app.debugDescription)
        screenshot(app, "tasks-completed")
        plants.click()
        app.disclosureTriangles.firstMatch.click()
        XCTAssertTrue(plants.waitForExistence(timeout: 5), app.debugDescription)

        // The list may keep the selection when the task is out of sight. Space does not take it back.
        let tax = text("Tax return", in: app)
        tax.click()
        app.typeKey(.space, modifierFlags: [])
        XCTAssertTrue(tax.waitForNonExistence(timeout: 5), app.debugDescription)
        app.typeKey(.space, modifierFlags: [])
        XCTAssertFalse(tax.waitForExistence(timeout: 2), app.debugDescription)
        app.disclosureTriangles.firstMatch.click()
        app.checkBoxes["Tax return"].click()

        XCTAssertFalse(app.checkBoxes["Order coffee"].isEnabled)
        app.checkBoxes["Shared"].click()
        XCTAssertTrue(text("Order coffee", in: app).waitForNonExistence(timeout: 5), app.debugDescription)

        // Labels are found as well.
        app.textFields["search"].click()
        app.typeText("zuhause")
        XCTAssertTrue(plants.waitForNonExistence(timeout: 5), app.debugDescription)
        XCTAssertTrue(text("Tax return", in: app).exists)
    }

    func testEditorRecoveryCaseSensitiveServerPath() {
        let app = launchDemo()
        changeAccount(to: "editor", server: "https://sync.example.com/Team", in: app)
        app.typeKey("2", modifierFlags: [.command, .option])
        XCTAssertTrue(text("Tax return", in: app).waitForExistence(timeout: 5), app.debugDescription)
        create("ended", in: app)
        app.buttons["Save"].click()
        checkEditorRecovery(server: "https://sync.example.com/team", in: app)
        replaceTitle("Rescued", in: app)
        save(in: app)
    }

    func testDark() {
        XCUIDevice.shared.appearance = .dark
        defer { XCUIDevice.shared.appearance = .light }
        screenshot(launchTasks(), "tasks-dark")
    }

    func testCreateChangeAndDelete() {
        let app = launchTasks()
        create("Paint the fence", in: app)
        app.descendants(matching: .any)["due"].firstMatch.click()
        pick("High", from: "priority", in: app)
        type("Garden", into: app.textFields["label"])
        screenshot(app, "task-new")
        save(in: app)
        XCTAssertTrue(text("Garden", in: app).waitForExistence(timeout: 5), app.debugDescription)

        openTask("Paint the fence", in: app)
        pick("In Progress", from: "status", in: app)
        replaceTitle("Paint the shed", in: app)
        save(in: app)
        XCTAssertTrue(text("Paint the shed", in: app).waitForExistence(timeout: 5), app.debugDescription)
        XCTAssertFalse(text("Paint the fence", in: app).exists)

        openTask("Paint the shed", in: app)
        app.buttons["Delete"].firstMatch.click()
        choose("Delete Task", in: app)
        XCTAssertTrue(text("Paint the shed", in: app).waitForNonExistence(timeout: 5), app.debugDescription)
    }

    func testEditor() {
        let app = launchTasks()
        openTask("Tax return", in: app)
        screenshot(app, "task-editor")
        // The core cannot move a task to another list yet.
        XCTAssertFalse(app.popUpButtons["list"].exists, app.debugDescription)
        app.typeKey(.escape, modifierFlags: [])
        XCTAssertTrue(titleField(app).waitForNonExistence(timeout: 5), app.debugDescription)

        for title in ["Order coffee", "From another app"] {
            openTask(title, in: app)
            XCTAssertFalse(titleField(app).isEnabled)
            XCTAssertFalse(app.buttons["Save"].exists)
            app.buttons["Done"].click()
            XCTAssertTrue(titleField(app).waitForNonExistence(timeout: 5), app.debugDescription)
        }
    }

    func testConflict() {
        let app = launchTasks()
        openTask("Tax return", in: app)
        replaceTitle("conflict", in: app)
        app.buttons["Save"].click()
        waitForProblem(containing: "changed elsewhere", in: app)
        XCTAssertEqual(titleField(app).value as? String, "conflict")
        app.buttons["Discard and Reload"].click()
        XCTAssertTrue(problem(app).waitForNonExistence(timeout: 15), app.debugDescription)
        XCTAssertEqual(titleField(app).value as? String, "Tax return")
        replaceTitle("Rescued", in: app)
        save(in: app)
        XCTAssertTrue(text("Rescued", in: app).waitForExistence(timeout: 5), app.debugDescription)
    }

    func testUnsavedChangeIsEditedAgain() {
        let app = launchTasks()
        create("unconfirmed refused", in: app)
        saveWithoutAnswer(in: app)
        app.buttons["Check Again"].click()
        let edit = app.windows.buttons["Edit"].firstMatch
        XCTAssertTrue(edit.waitForExistence(timeout: 5), app.debugDescription)
        edit.click()
        waitForProblem(containing: "refused", in: app)
        XCTAssertEqual(titleField(app).value as? String, "unconfirmed refused")
        replaceTitle("Rescued", in: app)
        save(in: app)
        XCTAssertTrue(text("Rescued", in: app).waitForExistence(timeout: 5), app.debugDescription)
        XCTAssertTrue(app.buttons["Check Again"].waitForNonExistence(timeout: 5), app.debugDescription)
    }
}

// SPDX-License-Identifier: AGPL-3.0-only
import XCTest

extension AppTestCase {
    func planningDemo() -> XCUIApplication {
        continueAfterFailure = false
        let app = XCUIApplication()
        app.launchEnvironment["SILENTSUITE_DEMO_NOW"] = "2026-12-24T10:05"
        app.launchEnvironment["SILENTSUITE_DEMO_ZONE"] = "Europe/Berlin"
        app.launchArguments = ["--demo"]
        app.launch()
        XCTAssertTrue(event("Stand-up", in: app).waitForExistence(timeout: 30))
        XCTAssertFalse(app.buttons["planning-open"].exists)
        return app
    }

    func enablePlanning(_ app: XCUIApplication) {
        openExperimental(app)
        let toggle = app.checkBoxes["planning-enabled"]
        XCTAssertTrue(toggle.wait(for: \.isEnabled, toEqual: true, timeout: 10))
        XCTAssertEqual(toggle.value as? Int, 0)
        toggle.click()
        let enabled = NSPredicate(format: "value == 1 AND enabled == true")
        wait(for: [expectation(for: enabled, evaluatedWith: toggle)], timeout: 10)
    }

    func placeButton(_ title: String, _ app: XCUIApplication) -> XCUIElement {
        app.buttons.matching(NSPredicate(format: "label == %@", "Place " + title)).firstMatch
    }

    func showPlanning(_ app: XCUIApplication) {
        app.typeKey("1", modifierFlags: [.command, .option])
        let show = app.buttons["planning-open"]
        XCTAssertTrue(show.waitForExistence(timeout: 5))
        show.click()
        XCTAssertTrue(placeButton("Tax return", app).wait(for: \.isEnabled, toEqual: true, timeout: 5))
    }
}

final class PlanningTests: AppTestCase {
    func testPlanningRequiresOptInAndFollowsTheLogin() {
        let app = planningDemo()
        app.typeKey(",", modifierFlags: .command)
        app.buttons["settings-extras"].click()
        XCTAssertFalse(app.checkBoxes["planning-enabled"].exists)
        app.buttons["planning-experimental"].click()
        let toggle = app.checkBoxes["planning-enabled"]
        XCTAssertTrue(toggle.wait(for: \.isEnabled, toEqual: true, timeout: 5))
        toggle.click()
        XCTAssertTrue(app.radioButtons["Delete the task"].wait(for: \.isEnabled, toEqual: true, timeout: 5))
        app.buttons["settings-extras"].click()
        XCTAssertEqual(toggle.value as? Int, 1)
        app.radioButtons["Delete the task"].click()
        XCTAssertTrue(app.staticTexts["planning-delete-warning"].waitForExistence(timeout: 5))
        showPlanning(app)
        app.buttons["planning-close"].click()
        XCTAssertTrue(app.buttons["planning-open"].waitForExistence(timeout: 5))
        changeAccount(to: "hosted", shows: nil, in: app)
        openExperimental(app)
        XCTAssertTrue(app.checkBoxes["offline-copy"].waitForExistence(timeout: 5))
        XCTAssertFalse(toggle.exists)
        app.typeKey("1", modifierFlags: [.command, .option])
        XCTAssertFalse(app.buttons["planning-open"].exists)
        changeAccount(to: "own", server: "https://sync.example.com", shows: nil, in: app)
        openExperimental(app)
        XCTAssertTrue(toggle.waitForExistence(timeout: 5))
        XCTAssertEqual(toggle.value as? Int, 0)
    }

    func testFormUsesItsCalendarAndHidesScheduledTasks() {
        let app = planningDemo()
        enablePlanning(app)
        showPlanning(app)
        XCTAssertFalse(placeButton("Water the plants", app).isEnabled)
        XCTAssertFalse(placeButton("Order coffee", app).isEnabled)
        XCTAssertFalse(placeButton("From another app", app).isEnabled)
        let place = placeButton("Send the offer", app)
        app.buttons["Month"].click()
        XCTAssertFalse(place.isEnabled)
        app.buttons["Week"].click()
        app.buttons["Add calendar"].click()
        XCTAssertTrue(app.textFields["list-name"].waitForExistence(timeout: 5))
        XCTAssertFalse(place.isEnabled)
        app.buttons["cancel-list"].click()
        XCTAssertTrue(place.wait(for: \.isEnabled, toEqual: true, timeout: 5))
        place.click()
        let duration = app.textFields["planning-duration"]
        XCTAssertTrue(duration.waitForExistence(timeout: 5))
        XCTAssertEqual(duration.value as? String, "30")
        type("55", into: duration)
        app.buttons["planning-cancel"].click()
        XCTAssertTrue(duration.waitForNonExistence(timeout: 5))
        place.click()
        XCTAssertTrue(duration.waitForExistence(timeout: 5))
        XCTAssertEqual(duration.value as? String, "30")
        let add = app.buttons["planning-add"]
        for invalid in ["4", "1441"] {
            type(invalid, into: duration)
            XCTAssertFalse(add.isEnabled)
        }
        type("45", into: duration)
        pick("Work", from: "planning-target", in: app)
        XCTAssertTrue(add.isEnabled)
        add.click()
        XCTAssertTrue(event("Send the offer", in: app).waitForExistence(timeout: 5))
        XCTAssertTrue(place.waitForNonExistence(timeout: 5))
        let result = app.staticTexts["planning-result"]
        let outcome = "11:00 AM Europe/Berlin to Work. Task still open, labelled “Scheduled”."
        let added = NSPredicate(format: "value ENDSWITH %@ OR label ENDSWITH %@", outcome, outcome)
        wait(for: [expectation(for: added, evaluatedWith: result)], timeout: 5)
        app.checkBoxes["planning-scheduled"].click()
        XCTAssertTrue(place.waitForExistence(timeout: 5))
        XCTAssertEqual(app.popUpButtons["planning-calendar"].value as? String, "Personal")
    }

    func testQueueBlocksPlacementAndSettings() {
        let app = planningDemo()
        enablePlanning(app)
        showPlanning(app)
        create("waiting for plan", in: app)
        saveWithoutAnswer(in: app)
        XCTAssertTrue(placeButton("Tax return", app).wait(for: \.isEnabled, toEqual: false, timeout: 5))
        openExperimental(app)
        let toggle = app.checkBoxes["planning-enabled"]
        XCTAssertTrue(toggle.waitForExistence(timeout: 5))
        XCTAssertFalse(toggle.isEnabled)
        XCTAssertEqual(toggle.value as? Int, 1)
    }

    func testDeleteRequiresConfirmationBeforeCreatingAnEvent() {
        let app = planningDemo()
        enablePlanning(app)
        app.buttons["settings-extras"].click()
        app.radioButtons["Delete the task"].click()
        XCTAssertTrue(app.staticTexts["planning-delete-warning"].waitForExistence(timeout: 5))
        showPlanning(app)
        let place = placeButton("Tax return", app)
        place.click()
        app.buttons["planning-add"].click()
        XCTAssertTrue(app.buttons["Add and Delete Task"].waitForExistence(timeout: 5))
        choose("Cancel", in: app)
        XCTAssertTrue(place.wait(for: \.isEnabled, toEqual: true, timeout: 5))
        XCTAssertFalse(event("Tax return", in: app).exists)
        place.click()
        app.buttons["planning-add"].click()
        choose("Add and Delete Task", in: app)
        XCTAssertTrue(event("Tax return", in: app).waitForExistence(timeout: 5))
        XCTAssertTrue(place.waitForNonExistence(timeout: 5))
        app.checkBoxes["planning-scheduled"].click()
        XCTAssertFalse(place.exists)
        XCTAssertEqual(buttons("Tax return", in: app).count, 1)
    }

    func testSlotClickAndLocalDrag() {
        let app = planningDemo()
        enablePlanning(app)
        showPlanning(app)
        let meeting = event("Stand-up", in: app)
        let noon = meeting.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0))
            .withOffset(CGVector(dx: 0, dy: 120))
        placeButton("Tax return", app).click()
        XCTAssertTrue(app.buttons["planning-add"].waitForExistence(timeout: 5))
        noon.click()
        XCTAssertTrue(event("Tax return", in: app).waitForExistence(timeout: 5))
        XCTAssertFalse(titleField(app).exists)
        let source = text("Send the offer", in: app)
        XCTAssertTrue(source.wait(for: \.isHittable, toEqual: true, timeout: 5))
        source.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.5))
            .click(forDuration: 0.2, thenDragTo: noon.withOffset(CGVector(dx: 0, dy: 48)))
        XCTAssertTrue(event("Send the offer", in: app).waitForExistence(timeout: 5))
        XCTAssertTrue(placeButton("Send the offer", app).waitForNonExistence(timeout: 5))
    }
}

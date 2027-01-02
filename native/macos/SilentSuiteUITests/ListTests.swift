// SPDX-License-Identifier: AGPL-3.0-only
import XCTest

final class ListTests: AppTestCase {
    func testCalendarNamesColorAndDelete() {
        let app = launchDemo()
        let field = app.textFields["list-name"]
        app.buttons["New calendar"].click()
        XCTAssertTrue(field.waitForExistence(timeout: 5))
        XCTAssertFalse(app.buttons["create-list"].isEnabled)
        field.typeText("Choose a color")
        app.buttons["Blue"].click()
        XCTAssertTrue(field.exists)
        XCTAssertFalse(app.checkBoxes["Choose a color"].exists)
        app.buttons["new-list-color"].click()
        let hex = app.textFields["list-color-hex"]
        XCTAssertTrue(hex.waitForExistence(timeout: 5))
        type("#124589", into: hex)
        app.buttons["list-color-apply"].click()
        XCTAssertTrue(hex.waitForNonExistence(timeout: 5))
        XCTAssertTrue(app.buttons["new-list-color"].isSelected)
        app.buttons["cancel-list"].click()
        XCTAssertTrue(field.waitForNonExistence(timeout: 5))
        XCTAssertFalse(app.checkBoxes["Choose a color"].exists)
        app.buttons["New calendar"].click()
        XCTAssertTrue(field.waitForExistence(timeout: 5))
        field.typeText("Cancel this")
        app.typeKey(.escape, modifierFlags: [])
        XCTAssertTrue(field.waitForNonExistence(timeout: 5))
        XCTAssertFalse(app.checkBoxes["Cancel this"].exists)
        app.buttons["New calendar"].click()
        XCTAssertTrue(field.waitForExistence(timeout: 5))
        field.typeText("Travel")
        app.typeKey(.return, modifierFlags: [])
        XCTAssertTrue(app.checkBoxes["Travel"].waitForExistence(timeout: 5))
        app.buttons["Open Travel actions"].click()
        app.buttons["Rename"].click()
        XCTAssertTrue(field.waitForExistence(timeout: 5))
        // Rename gives the field keyboard focus and selects the whole previous name.
        app.typeText("Holidays")
        XCTAssertEqual(field.value as? String, "Holidays")
        app.typeKey(.return, modifierFlags: [])
        let row = app.checkBoxes["Holidays"]
        XCTAssertTrue(row.waitForExistence(timeout: 5))
        app.buttons["Open Holidays actions"].click()
        app.buttons["Change color"].click()
        let blue = app.buttons["Blue"]
        XCTAssertTrue(blue.waitForExistence(timeout: 5))
        XCTAssertTrue(app.buttons["Apply"].exists)
        screenshot(app, "calendar-color")
        blue.click()
        XCTAssertTrue(blue.waitForNonExistence(timeout: 5))
        app.buttons["Open Holidays actions"].click()
        app.buttons["Delete calendar"].click()
        XCTAssertTrue(app.windows.buttons["Cancel"].firstMatch.waitForExistence(timeout: 5))
        app.typeKey(.escape, modifierFlags: [])
        XCTAssertTrue(row.exists)
        app.buttons["Open Holidays actions"].click()
        app.buttons["Delete calendar"].click()
        choose("Delete calendar", in: app)
        XCTAssertTrue(row.waitForNonExistence(timeout: 5))
    }

    func testDefaultAndHiddenCalendarStayWithTheAccount() {
        let app = launchDemo()
        app.buttons["Open Work actions"].click()
        app.buttons["Set as default"].click()
        app.checkBoxes["Personal"].click()
        app.buttons["Tasks"].click()
        app.buttons["Calendar"].click()
        XCTAssertEqual(app.checkBoxes["Personal"].value as? Int, 0)
        create("New meeting", in: app)
        XCTAssertTrue(app.buttons["event-calendar-work"].isSelected)
        XCTAssertFalse(app.buttons["event-calendar-holidays"].exists)
        app.buttons["event-calendar-family"].click()
        XCTAssertTrue(app.buttons["event-calendar-family"].isSelected)
        XCTAssertFalse(app.buttons["event-calendar-work"].isSelected)
        app.buttons["Cancel"].firstMatch.click()
        changeAccount(to: "another-person", in: app)
        XCTAssertEqual(app.checkBoxes["Personal"].value as? Int, 1)
        create("Another meeting", in: app)
        XCTAssertTrue(app.buttons["event-calendar-personal"].isSelected)
    }

    func testManyCalendarsUseNamedPicker() {
        let app = launchDemo(arguments: ["--narrow-window"])
        app.buttons["Expand sidebar"].click()
        for name in ["Travel", "Lessons"] {
            app.buttons["New calendar"].click()
            let field = app.textFields["list-name"]
            XCTAssertTrue(field.waitForExistence(timeout: 5))
            field.typeText(name)
            app.typeKey(.return, modifierFlags: [])
            XCTAssertTrue(app.checkBoxes[name].waitForExistence(timeout: 5))
        }
        app.buttons["Collapse sidebar"].click()
        create("Appointment", in: app)
        let picker = app.popUpButtons["calendar"]
        XCTAssertTrue(picker.waitForExistence(timeout: 5))
        XCTAssertTrue(app.sheets.firstMatch.frame.contains(picker.frame))
        pick("Travel", from: "calendar", in: app)
        XCTAssertEqual(picker.value as? String, "Travel")
    }

    func testSharedListActionsAreDisabled() {
        let app = launchDemo()
        app.buttons["Open Team holidays actions"].click()
        XCTAssertFalse(app.buttons["Rename"].isEnabled)
        XCTAssertFalse(app.buttons["Change color"].isEnabled)
        XCTAssertFalse(app.buttons["Delete calendar"].isEnabled)
    }
}

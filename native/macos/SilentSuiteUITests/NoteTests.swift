// SPDX-License-Identifier: AGPL-3.0-only
import XCTest

final class NoteTests: AppTestCase {
    func testVisibleNotebooksAndSearch() {
        let app = launchDemo()
        app.buttons["Notes"].click()
        let trip = text("Lisbon in December", in: app)
        let work = text("Planning", in: app)
        XCTAssertTrue(trip.waitForExistence(timeout: 5), app.debugDescription)
        app.buttons["Work"].firstMatch.click()
        XCTAssertTrue(trip.waitForNonExistence(timeout: 5))
        XCTAssertTrue(work.waitForExistence(timeout: 5))
        app.buttons["All notebooks"].click()
        XCTAssertTrue(trip.waitForExistence(timeout: 5))
        app.typeKey("f", modifierFlags: .command)
        app.typeText("zoe")
        XCTAssertTrue(work.waitForNonExistence(timeout: 5))
        XCTAssertTrue(trip.waitForExistence(timeout: 5))
        trip.click()
        let note = app.staticTexts["note-text"]
        XCTAssertTrue(note.waitForExistence(timeout: 5), app.debugDescription)
        XCTAssertTrue((note.value as? String ?? note.label).contains("[example.org](https://example.org/lisbon)"))
        app.checkBoxes["Personal Notes"].click()
        XCTAssertTrue(note.waitForNonExistence(timeout: 5))
        XCTAssertTrue(text("No matching notes", in: app).waitForExistence(timeout: 5))
        app.checkBoxes["Work"].click()
        XCTAssertTrue(text("No visible notes", in: app).waitForExistence(timeout: 5))
    }

    func testKeyboardPreview() {
        let app = launchDemo()
        app.buttons["Notes"].click()
        XCTAssertTrue(text("Planning", in: app).waitForExistence(timeout: 5))
        app.typeKey("f", modifierFlags: .command)
        app.typeKey(.tab, modifierFlags: [])
        app.typeKey(.home, modifierFlags: [])
        app.typeKey(.downArrow, modifierFlags: [])
        app.typeKey(.return, modifierFlags: [])
        let note = app.staticTexts["note-text"]
        XCTAssertTrue(note.waitForExistence(timeout: 5), app.debugDescription)
        XCTAssertTrue((note.value as? String ?? note.label).contains("Room 2"))
        screenshot(app, "notes-read-only")
    }
}

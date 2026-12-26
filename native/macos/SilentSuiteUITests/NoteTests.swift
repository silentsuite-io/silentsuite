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
        XCTAssertTrue((note.value as? String ?? note.label).contains("☑ Passport"))
        screenshot(app, "notes-formatted")
        app.buttons["Show source"].click()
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

    func testTypingDuringCreateUpdatesTheSameNote() {
        let app = launchDemo(arguments: ["--slow-note-response"])
        app.buttons["Notes"].click()
        XCTAssertTrue(text("Planning", in: app).waitForExistence(timeout: 5))
        create("First version", in: app)
        XCTAssertTrue(text("Saving…", in: app).waitForExistence(timeout: 5))
        replaceTitle("Newest version", in: app)
        type("## Keep this text", into: app.textViews["note-body"])
        XCTAssertTrue(text("Saved", in: app).waitForExistence(timeout: 15), app.debugDescription)
        XCTAssertEqual(titleField(app).value as? String, "Newest version")
        screenshot(app, "notes-saved")
        app.buttons["Done"].firstMatch.click()
        let row = text("Newest version", in: app)
        XCTAssertTrue(row.waitForExistence(timeout: 5))
        XCTAssertFalse(text("First version", in: app).exists)
        row.click()
        XCTAssertTrue(app.staticTexts["note-text"].waitForExistence(timeout: 5))
        app.buttons["Edit"].firstMatch.click()
        XCTAssertTrue(titleField(app).waitForExistence(timeout: 5))
        XCTAssertEqual(app.textViews["note-body"].value as? String, "## Keep this text")
        app.buttons["Delete"].firstMatch.click()
        choose("Delete Note", in: app)
        XCTAssertTrue(row.waitForNonExistence(timeout: 5))
    }

    func testConflictRequiresExplicitCopyAndDoneFlushesEdits() {
        let app = launchDemo()
        app.buttons["Notes"].click()
        let original = text("Planning", in: app)
        XCTAssertTrue(original.waitForExistence(timeout: 5))
        original.click()
        XCTAssertTrue(app.buttons["Edit"].firstMatch.waitForExistence(timeout: 5))
        app.buttons["Edit"].firstMatch.click()
        replaceTitle("conflict", in: app)
        let copy = app.buttons["Save as a copy"]
        XCTAssertTrue(copy.waitForExistence(timeout: 6))
        XCTAssertFalse(app.buttons["Save"].isEnabled)
        type("My draft", into: app.textViews["note-body"])
        screenshot(app, "notes-conflict")
        copy.click()
        XCTAssertTrue(text("Saved", in: app).waitForExistence(timeout: 5))
        XCTAssertEqual(titleField(app).value as? String, "conflict (conflicted copy)")
        type("Last edit", into: app.textViews["note-body"])
        app.buttons["Done"].firstMatch.click()
        XCTAssertTrue(titleField(app).waitForNonExistence(timeout: 5))
        let row = text("conflict (conflicted copy)", in: app)
        XCTAssertTrue(row.waitForExistence(timeout: 5))
        row.click()
        XCTAssertTrue(app.staticTexts["note-text"].waitForExistence(timeout: 5))
        XCTAssertTrue(text("Last edit", in: app).exists)
    }

    func testQueuedConflictOnlyMakesOneCopy() {
        let app = launchDemo()
        app.buttons["Notes"].click()
        let trip = text("Lisbon in December", in: app)
        XCTAssertTrue(trip.waitForExistence(timeout: 5))
        trip.click()
        XCTAssertTrue(app.buttons["Edit"].firstMatch.waitForExistence(timeout: 5))
        app.buttons["Edit"].firstMatch.click()
        replaceTitle("unconfirmed conflict", in: app)
        XCTAssertTrue(text("Saved on this device. Waiting for a connection.", in: app).waitForExistence(timeout: 6))
        app.buttons["Done"].firstMatch.click()
        XCTAssertTrue(titleField(app).waitForNonExistence(timeout: 5))
        app.buttons["Check Again"].click()
        let edit = app.windows.buttons["Edit"].firstMatch
        XCTAssertTrue(edit.waitForExistence(timeout: 5))
        edit.click()
        let copy = app.buttons["Save as a copy"]
        XCTAssertTrue(copy.waitForExistence(timeout: 5))
        XCTAssertFalse(app.buttons["Save"].isEnabled)
        copy.click()
        XCTAssertTrue(text("Saved", in: app).waitForExistence(timeout: 5))
        XCTAssertTrue(copy.waitForNonExistence(timeout: 5))
        XCTAssertEqual(titleField(app).value as? String, "unconfirmed conflict (conflicted copy)")
        app.buttons["Done"].firstMatch.click()
        XCTAssertTrue(app.buttons["Check Again"].waitForNonExistence(timeout: 5))
    }

    func testPreviewDoesNotResolveImagesOrRawHTML() {
        let app = launchDemo()
        app.buttons["Notes"].click()
        XCTAssertTrue(text("Planning", in: app).waitForExistence(timeout: 5))
        create("Preview safety", in: app)
        type("![Map](https://example.org/map.png)\n<b>HTML</b>\n[Unsafe](file:///tmp/x)",
             into: app.textViews["note-body"])
        app.buttons["Done"].firstMatch.click()
        let row = text("Preview safety", in: app)
        XCTAssertTrue(row.waitForExistence(timeout: 5))
        row.click()
        let note = app.staticTexts["note-text"]
        XCTAssertTrue(note.waitForExistence(timeout: 5))
        let shown = note.value as? String ?? note.label
        XCTAssertTrue(shown.contains("Image not shown: Map"))
        XCTAssertTrue(shown.contains("<b>HTML</b>"))
        XCTAssertFalse(shown.contains("map.png"))
        XCTAssertFalse(app.links["Unsafe"].exists)
    }

    func testErrorAndExpiredSessionKeepDraft() {
        let app = launchDemo()
        app.buttons["Notes"].click()
        XCTAssertTrue(text("Planning", in: app).waitForExistence(timeout: 5))
        create("refused", in: app)
        type("Keep this draft", into: app.textViews["note-body"])
        XCTAssertTrue(problem(app).waitForExistence(timeout: 6))
        XCTAssertEqual(titleField(app).value as? String, "refused")
        replaceTitle("ended", in: app)
        checkEditorRecovery(as: "somebody-else", in: app)
        XCTAssertEqual(app.textViews["note-body"].value as? String, "Keep this draft")
        replaceTitle("Recovered note", in: app)
        XCTAssertTrue(text("Saved", in: app).waitForExistence(timeout: 6))
        app.buttons["Done"].firstMatch.click()
        XCTAssertTrue(text("Recovered note", in: app).waitForExistence(timeout: 5))
    }
}

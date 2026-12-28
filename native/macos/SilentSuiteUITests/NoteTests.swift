// SPDX-License-Identifier: AGPL-3.0-only
import XCTest

final class NoteTests: AppTestCase {
    func testNewNoteInNotebookByKeyboard() {
        let app = launchDemo()
        app.buttons["Notes"].click()
        XCTAssertTrue(text("Planning", in: app).waitForExistence(timeout: 5))
        let picker = app.buttons["new-note-in"]
        let search = app.textFields["new-note-search"]
        picker.click()
        XCTAssertTrue(search.waitForExistence(timeout: 5))
        app.typeKey(.escape, modifierFlags: [])
        XCTAssertTrue(search.waitForNonExistence(timeout: 5))
        XCTAssertFalse(titleField(app).exists)
        picker.click()
        XCTAssertTrue(search.waitForExistence(timeout: 5))
        type("Work", into: search)
        app.typeKey(.return, modifierFlags: [])
        XCTAssertTrue(titleField(app).waitForExistence(timeout: 5))
        XCTAssertEqual(app.popUpButtons["note-notebook"].value as? String, "Work")
        replaceTitle("Office plan", in: app)
        app.typeKey("s", modifierFlags: .command)
        XCTAssertTrue(text("Saved", in: app).waitForExistence(timeout: 6))
        app.buttons["Done"].firstMatch.click()
        XCTAssertTrue(titleField(app).waitForNonExistence(timeout: 5))
        app.buttons["Work"].firstMatch.click()
        XCTAssertTrue(text("Office plan", in: app).waitForExistence(timeout: 5))
    }

    func testActionsAndPreviewKeepUnsentDraft() {
        let app = launchDemo()
        app.buttons["Notes"].click()
        let row = text("Lisbon in December", in: app)
        XCTAssertTrue(row.waitForExistence(timeout: 5))
        row.click()
        let edit = app.buttons["Edit"].firstMatch
        XCTAssertTrue(edit.waitForExistence(timeout: 5))
        edit.click()
        let title = titleField(app)
        XCTAssertTrue(title.waitForExistence(timeout: 5))
        replaceTitle("refused", in: app)
        type("## Agenda draft", into: app.textViews["note-body"])
        XCTAssertTrue(problem(app).waitForExistence(timeout: 6))
        let actions = app.buttons["Note actions"]
        actions.click()
        let show = app.buttons["Show preview"]
        XCTAssertTrue(show.waitForExistence(timeout: 5))
        app.typeKey(.escape, modifierFlags: [])
        XCTAssertTrue(show.waitForNonExistence(timeout: 5))
        XCTAssertTrue(title.exists)
        actions.click()
        XCTAssertTrue(show.waitForExistence(timeout: 5))
        app.typeKey(.home, modifierFlags: [])
        app.typeKey(.return, modifierFlags: [])
        XCTAssertTrue(row.exists)
        let reading = app.staticTexts["note-text"]
        XCTAssertTrue(reading.waitForExistence(timeout: 5))
        XCTAssertEqual((reading.value as? String ?? reading.label).trimmingCharacters(in: .newlines), "Agenda draft")
        XCTAssertTrue(problem(app).exists)
        app.buttons["Show source"].click()
        XCTAssertEqual(app.textViews["note-body"].value as? String, "## Agenda draft")
        XCTAssertEqual(title.value as? String, "refused")
        actions.click()
        let save = app.buttons["Save note"]
        XCTAssertTrue(save.waitForExistence(timeout: 5))
        XCTAssertTrue(save.isEnabled)
        save.click()
        XCTAssertTrue(save.waitForNonExistence(timeout: 5))
        XCTAssertTrue(problem(app).waitForExistence(timeout: 5))
        XCTAssertEqual(app.textViews["note-body"].value as? String, "## Agenda draft")
        replaceTitle("Trip agenda", in: app)
        app.typeKey("s", modifierFlags: .command)
        XCTAssertTrue(text("Saved", in: app).waitForExistence(timeout: 6))
        app.buttons["Done"].firstMatch.click()
        XCTAssertTrue(text("Trip agenda", in: app).waitForExistence(timeout: 5))
    }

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

    func testExistingNoteSurvivesResizeAndFailedQuit() {
        let app = launchDemo()
        app.buttons["Notes"].click()
        let trip = text("Lisbon in December", in: app)
        XCTAssertTrue(trip.waitForExistence(timeout: 5))
        trip.click()
        let edit = app.buttons["Edit"].firstMatch
        XCTAssertTrue(edit.waitForExistence(timeout: 5))
        edit.click()
        let title = titleField(app)
        let body = app.textViews["note-body"]
        XCTAssertTrue(title.waitForExistence(timeout: 5))
        XCTAssertFalse(app.sheets.firstMatch.exists)
        XCTAssertGreaterThan(title.frame.minX, trip.frame.maxX)
        XCTAssertFalse(app.buttons["Calendar"].isEnabled)
        XCTAssertFalse(app.buttons["New note"].isEnabled)
        XCTAssertFalse(app.buttons["User menu"].isEnabled)
        replaceTitle("refused", in: app)
        type("Keep my unsaved text", into: body)
        XCTAssertTrue(problem(app).waitForExistence(timeout: 6))

        app.typeKey("2", modifierFlags: [.command, .option])
        app.typeKey("n", modifierFlags: .command)
        XCTAssertFalse(app.sheets.firstMatch.exists)
        app.menuBars.menuBarItems["Account"].click()
        XCTAssertFalse(app.menuBars.menuItems["Sign Out"].isEnabled)
        app.typeKey(.escape, modifierFlags: [])

        // Cross the split-view breakpoint with an unsaved draft.
        let window = app.windows.firstMatch
        let edge = window.coordinate(withNormalizedOffset: CGVector(dx: 1, dy: 0.5))
            .withOffset(CGVector(dx: -1, dy: 0))
        edge.click(forDuration: 0.2, thenDragTo: edge.withOffset(CGVector(dx: -350, dy: 0)))
        XCTAssertLessThan(window.frame.width, 1050)
        XCTAssertFalse(trip.exists)
        XCTAssertEqual(title.value as? String, "refused")
        XCTAssertEqual(body.value as? String, "Keep my unsaved text")
        app.typeKey("q", modifierFlags: .command)
        XCTAssertTrue(problem(app).waitForExistence(timeout: 5))
        XCTAssertEqual(body.value as? String, "Keep my unsaved text")

        replaceTitle("Recovered trip", in: app)
        app.buttons["Done"].firstMatch.click()
        XCTAssertTrue(title.waitForNonExistence(timeout: 5))
        let saved = text("Recovered trip", in: app)
        XCTAssertTrue(saved.waitForExistence(timeout: 5))
        saved.click()
        let preview = app.staticTexts["note-text"]
        XCTAssertTrue(preview.waitForExistence(timeout: 5))
        let shown = preview.value as? String ?? preview.label
        XCTAssertEqual(shown.trimmingCharacters(in: .newlines), "Keep my unsaved text")
    }

    func testExistingNoteRecoveryStaysWithItsAccount() {
        let app = launchDemo()
        app.buttons["Notes"].click()
        let row = text("Planning", in: app)
        XCTAssertTrue(row.waitForExistence(timeout: 5))
        row.click()
        let edit = app.buttons["Edit"].firstMatch
        XCTAssertTrue(edit.waitForExistence(timeout: 5))
        edit.click()
        XCTAssertTrue(titleField(app).waitForExistence(timeout: 5))
        replaceTitle("ended", in: app)
        let signIn = app.buttons["Sign In"].firstMatch
        XCTAssertTrue(signIn.waitForExistence(timeout: 6))
        type("Still here", into: app.textViews["note-body"])
        XCTAssertFalse(app.buttons["Save"].isEnabled)
        signIn.click()
        let username = app.textFields["username"]
        XCTAssertTrue(username.waitForExistence(timeout: 5))
        type("another-account", into: username)
        type("made-up", into: app.secureTextFields["password"])
        app.buttons["submit"].click()
        waitForProblem(containing: "Use the same account and server", in: app)
        app.buttons["cancel-sign-in"].click()
        XCTAssertTrue(username.waitForNonExistence(timeout: 5))
        signIn.click()
        let password = app.secureTextFields["password"]
        XCTAssertTrue(password.waitForExistence(timeout: 5))
        type("made-up", into: password)
        app.buttons["submit"].click()
        XCTAssertTrue(password.waitForNonExistence(timeout: 5))
        XCTAssertEqual(titleField(app).value as? String, "ended")
        XCTAssertEqual(app.textViews["note-body"].value as? String, "Still here")
        replaceTitle("Recovered plan", in: app)
        app.buttons["Done"].firstMatch.click()
        XCTAssertTrue(titleField(app).waitForNonExistence(timeout: 5))
        XCTAssertTrue(text("Recovered plan", in: app).waitForExistence(timeout: 5))
    }

    func testTypingDuringCreateUpdatesTheSameNote() {
        let app = launchDemo(arguments: ["--slow-note-response"])
        app.buttons["Notes"].click()
        XCTAssertTrue(text("Planning", in: app).waitForExistence(timeout: 5))
        create("First version", in: app)
        XCTAssertTrue(app.sheets.firstMatch.exists)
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
        app.buttons["Note actions"].click()
        let delete = app.buttons["Delete note…"]
        XCTAssertTrue(delete.waitForExistence(timeout: 5))
        delete.click()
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

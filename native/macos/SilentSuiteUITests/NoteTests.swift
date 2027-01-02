// SPDX-License-Identifier: AGPL-3.0-only
import XCTest

final class NoteTests: AppTestCase {
    // Headings can expose their string as the label with an empty AX value.
    private func displayedText(_ element: XCUIElement) -> String {
        if let value = element.value as? String, !value.isEmpty { return value }
        return element.label
    }

    private func assertPreviewHeading(_ expected: String, in app: XCUIApplication,
                                      file: StaticString = #filePath, line: UInt = #line) {
        let heading = app.staticTexts["note-text"]
        XCTAssertTrue(heading.waitForExistence(timeout: 5), app.debugDescription, file: file, line: line)
        XCTAssertEqual(displayedText(heading).trimmingCharacters(in: .newlines), expected, file: file, line: line)
    }

    func testFirstNotebookUsesTheLanguageAtCreationOnly() {
        let app = launchDemo()
        openEmptyCalendar(app)
        app.typeKey(",", modifierFlags: .command)
        app.buttons["settings-region"].click()
        let german = app.buttons["Deutsch"]
        XCTAssertTrue(german.waitForExistence(timeout: 5))
        german.click()
        XCTAssertTrue(app.buttons["Notizen"].firstMatch.waitForExistence(timeout: 5))
        app.buttons["Notizen"].firstMatch.click()
        let personal = app.checkBoxes["Persönliche Notizen"]
        XCTAssertTrue(personal.waitForExistence(timeout: 10), app.debugDescription)
        XCTAssertFalse(app.checkBoxes["Personal Notes"].exists)
        app.typeKey(",", modifierFlags: .command)
        app.buttons["settings-region"].click()
        app.buttons["Italiano"].click()
        XCTAssertTrue(app.buttons["Note"].firstMatch.waitForExistence(timeout: 5))
        app.buttons["Note"].firstMatch.click()
        XCTAssertTrue(personal.waitForExistence(timeout: 5))
        XCTAssertFalse(app.checkBoxes["Note personali"].exists)
        XCTAssertEqual(app.checkBoxes.matching(NSPredicate(format: "label == 'Persönliche Notizen'")).count, 1)
    }

    func testFirstNotebookNeedsExplicitRetryAfterUnconfirmedSetup() {
        let app = launchDemo(arguments: ["--pending-first-notebook"])
        openEmptyCalendar(app)
        app.buttons["Notes"].click()
        let retry = app.buttons["first-notebook-retry"]
        let personal = app.checkBoxes["Personal Notes"]
        XCTAssertTrue(retry.waitForExistence(timeout: 10))
        XCTAssertTrue(text("The server did not confirm your first notebook. Notes checks the server for it before it creates another one.", in: app).exists)
        XCTAssertFalse(personal.exists)
        XCTAssertFalse(app.buttons["New note"].isEnabled)
        app.typeKey("1", modifierFlags: [.command, .option])
        XCTAssertTrue(retry.waitForNonExistence(timeout: 5))
        app.buttons["Notes"].click()
        XCTAssertTrue(retry.waitForExistence(timeout: 5))
        XCTAssertFalse(personal.exists)
        XCTAssertTrue(retry.wait(for: \.isEnabled, toEqual: true, timeout: 5))
        retry.click()
        XCTAssertTrue(personal.waitForExistence(timeout: 10))
        XCTAssertFalse(retry.exists)
        XCTAssertTrue(app.buttons["New note"].isEnabled)
    }

    func testMoveRequiresConfirmationAndUsesTheFreshRevision() {
        let app = launchDemo(arguments: ["--slow-note-response"], readyFor: "Notes")
        app.buttons["Notes"].click()
        let row = noteRow("Lisbon in December", in: app)
        XCTAssertTrue(row.waitForExistence(timeout: 5))
        row.click()
        let edit = app.buttons["Edit"].firstMatch
        XCTAssertTrue(edit.waitForExistence(timeout: 5))
        edit.click()
        let picker = app.popUpButtons["move-notebook"]
        let move = app.buttons["move-note"]
        XCTAssertTrue(picker.waitForExistence(timeout: 5))
        XCTAssertEqual(picker.value as? String, "Personal Notes")
        pick("Work", from: "move-notebook", in: app)
        XCTAssertTrue(move.waitForExistence(timeout: 5))
        app.typeKey(.tab, modifierFlags: [])
        XCTAssertTrue(move.exists)
        app.typeKey(.escape, modifierFlags: [])
        XCTAssertTrue(move.waitForNonExistence(timeout: 5))
        XCTAssertEqual(picker.value as? String, "Personal Notes")
        pick("Work", from: "move-notebook", in: app)
        pick("Personal Notes", from: "move-notebook", in: app)
        XCTAssertFalse(move.exists)
        app.buttons["Done"].firstMatch.click()
        XCTAssertTrue(titleField(app).waitForNonExistence(timeout: 5))
        app.buttons["Personal Notes"].firstMatch.click()
        XCTAssertTrue(row.waitForExistence(timeout: 5))
        row.click()
        XCTAssertTrue(edit.waitForExistence(timeout: 5))
        edit.click()
        XCTAssertTrue(picker.waitForExistence(timeout: 5))
        let body = app.textViews["note-body"]
        type("## Team itinerary", into: body)
        pick("Work", from: "move-notebook", in: app)
        XCTAssertTrue(move.waitForExistence(timeout: 5))
        XCTAssertTrue(move.wait(for: \.isEnabled, toEqual: true, timeout: 5))
        move.click()
        let done = app.buttons["Done"].firstMatch
        XCTAssertTrue(text("Moving…", in: app).waitForExistence(timeout: 5))
        XCTAssertFalse(body.isEnabled)
        XCTAssertFalse(done.isEnabled)
        app.typeKey(.escape, modifierFlags: [])
        XCTAssertTrue(titleField(app).exists)
        XCTAssertTrue(done.wait(for: \.isEnabled, toEqual: true, timeout: 10))
        XCTAssertTrue(picker.waitForExistence(timeout: 5))
        XCTAssertEqual(picker.value as? String, "Work")
        XCTAssertEqual(body.value as? String, "## Team itinerary")
        replaceTitle("Team itinerary", in: app)
        done.click()
        XCTAssertTrue(titleField(app).waitForNonExistence(timeout: 10))
        XCTAssertTrue(noteRow("Team itinerary", in: app).waitForExistence(timeout: 5))
        XCTAssertTrue(app.buttons["Personal Notes"].firstMatch.isSelected)
        XCTAssertTrue(app.buttons["notebook-filter-work-notes"].isSelected)
        app.buttons["Personal Notes"].firstMatch.click()
        XCTAssertTrue(noteRow("Team itinerary", in: app).waitForNonExistence(timeout: 5))
        XCTAssertFalse(row.exists)
    }

    func testFailedSaveBeforeMoveKeepsOriginalAndText() {
        let app = launchDemo(readyFor: "Notes")
        app.buttons["Notes"].click()
        let row = noteRow("Planning", in: app)
        XCTAssertTrue(row.waitForExistence(timeout: 5))
        row.click()
        let edit = app.buttons["Edit"].firstMatch
        XCTAssertTrue(edit.waitForExistence(timeout: 5))
        edit.click()
        let picker = app.popUpButtons["move-notebook"]
        XCTAssertTrue(picker.waitForExistence(timeout: 5))
        replaceTitle("refused", in: app)
        pick("Personal Notes", from: "move-notebook", in: app)
        app.buttons["move-note"].click()
        XCTAssertTrue(problem(app).waitForExistence(timeout: 5))
        XCTAssertTrue(app.staticTexts["note-move-error"].waitForExistence(timeout: 5))
        XCTAssertTrue(picker.waitForExistence(timeout: 5))
        XCTAssertEqual(picker.value as? String, "Work")
        XCTAssertEqual(titleField(app).value as? String, "refused")
        XCTAssertFalse(app.buttons["move-note"].exists)
        replaceTitle("unconfirmed", in: app)
        XCTAssertTrue(text("Saved on this device. Waiting for a connection.", in: app).waitForExistence(timeout: 6))
        XCTAssertFalse(picker.exists)
    }

    func testNewNoteFromAnotherNotebookInSidebar() {
        let app = launchDemo(readyFor: "Notes")
        app.buttons["Notes"].click()
        XCTAssertTrue(noteRow("Planning", in: app).waitForExistence(timeout: 5))
        app.buttons["Personal Notes"].firstMatch.click()
        type("zoe", into: app.textFields["search"])
        app.checkBoxes["Work"].click()
        app.buttons["sidebar-new-note-work-notes"].click()
        XCTAssertTrue(titleField(app).waitForExistence(timeout: 5))
        XCTAssertTrue(app.sheets.firstMatch.staticTexts["Work"].firstMatch.waitForExistence(timeout: 5))
        XCTAssertFalse(app.popUpButtons["note-notebook"].exists)
        replaceTitle("Sidebar draft", in: app)
        app.buttons["Done"].firstMatch.click()
        XCTAssertTrue(noteRow("Sidebar draft", in: app).waitForExistence(timeout: 5))
        XCTAssertTrue(noteRow("Lisbon in December", in: app).exists)
        XCTAssertTrue(app.buttons["Personal Notes"].firstMatch.isSelected)
        XCTAssertTrue(app.buttons["notebook-filter-work-notes"].isSelected)
        XCTAssertTrue(titleField(app).waitForNonExistence(timeout: 5))
        XCTAssertTrue(noteRow("Planning", in: app).waitForExistence(timeout: 5))
    }

    func testNewNoteInNotebookByKeyboard() {
        let app = launchDemo(readyFor: "Notes")
        app.buttons["Notes"].click()
        XCTAssertTrue(noteRow("Planning", in: app).waitForExistence(timeout: 5))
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
        XCTAssertFalse(app.popUpButtons["move-notebook"].exists)
        replaceTitle("Office plan", in: app)
        app.typeKey("s", modifierFlags: .command)
        XCTAssertTrue(text("Saved", in: app).waitForExistence(timeout: 6))
        app.buttons["Done"].firstMatch.click()
        XCTAssertTrue(titleField(app).waitForNonExistence(timeout: 5))
        app.buttons["Work"].firstMatch.click()
        XCTAssertTrue(noteRow("Office plan", in: app).waitForExistence(timeout: 5))
    }

    func testActionsAndPreviewKeepUnsentDraft() {
        let app = launchDemo(readyFor: "Notes")
        app.buttons["Notes"].click()
        let row = noteRow("Lisbon in December", in: app)
        XCTAssertTrue(row.waitForExistence(timeout: 5))
        row.click()
        let edit = app.buttons["Edit"].firstMatch
        XCTAssertTrue(edit.waitForExistence(timeout: 5))
        edit.click()
        let title = titleField(app)
        XCTAssertTrue(title.waitForExistence(timeout: 5))
        XCTAssertFalse(app.buttons["link-contacts"].exists)
        replaceTitle("refused", in: app)
        type("## Agenda draft", into: app.textViews["note-body"])
        XCTAssertTrue(problem(app).waitForExistence(timeout: 6))
        let actions = app.buttons["Note actions"]
        actions.click()
        let show = app.buttons["Show preview"]
        XCTAssertTrue(show.waitForExistence(timeout: 5))
        XCTAssertFalse(app.buttons["Link contacts…"].exists)
        row.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.5)).click()
        XCTAssertTrue(show.waitForNonExistence(timeout: 5))
        actions.click()
        XCTAssertTrue(show.waitForExistence(timeout: 5))
        app.typeKey(.escape, modifierFlags: [])
        XCTAssertTrue(show.waitForNonExistence(timeout: 5))
        XCTAssertTrue(title.exists)
        actions.click()
        XCTAssertTrue(show.waitForExistence(timeout: 5))
        app.typeKey(.home, modifierFlags: [])
        app.typeKey(.return, modifierFlags: [])
        XCTAssertTrue(row.exists)
        assertPreviewHeading("Agenda draft", in: app)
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
        XCTAssertTrue(noteRow("Trip agenda", in: app).waitForExistence(timeout: 5))
    }

    func testNewNoteUsesPreviewBeforeClearingSearch() {
        let app = launchDemo(readyFor: "Notes")
        app.buttons["Notes"].click()
        let plan = noteRow("Planning", in: app)
        let trip = noteRow("Lisbon in December", in: app)
        let search = app.textFields["search"]
        for shortcut in [false, true] {
            XCTAssertTrue(trip.waitForExistence(timeout: 5))
            // Lisbon also matches "plan" in its Markdown heading.
            type("planning", into: search)
            XCTAssertTrue(trip.waitForNonExistence(timeout: 5))
            XCTAssertTrue(plan.waitForExistence(timeout: 5))
            plan.click()
            XCTAssertTrue(app.buttons["Edit"].firstMatch.waitForExistence(timeout: 5))
            XCTAssertEqual(app.buttons["new-note-in"].label, "New note in Work")
            if shortcut { app.typeKey("n", modifierFlags: .command) }
            else { app.buttons["New note"].click() }
            let picker = app.popUpButtons["note-notebook"]
            XCTAssertTrue(picker.waitForExistence(timeout: 5))
            XCTAssertEqual(picker.value as? String, "Work")
            app.buttons["Done"].firstMatch.click()
            XCTAssertTrue(picker.waitForNonExistence(timeout: 5))
        }
        XCTAssertTrue(trip.waitForExistence(timeout: 5))
    }

    func testEmptySelectionKeepsTheWayBackToOtherNotes() {
        let app = launchDemo(readyFor: "Notes")
        app.buttons["Notes"].click()
        let plan = noteRow("Planning", in: app)
        XCTAssertTrue(plan.waitForExistence(timeout: 5))
        for name in ["Alpha", "Beta"] {
            app.buttons["New notebook"].click()
            let field = app.textFields["list-name"]
            XCTAssertTrue(field.waitForExistence(timeout: 5))
            field.typeText(name)
            app.typeKey(.return, modifierFlags: [])
            XCTAssertTrue(app.buttons[name].firstMatch.waitForExistence(timeout: 5))
        }
        app.buttons["Alpha"].firstMatch.click()
        XCTAssertTrue(text("No notes in Alpha", in: app).waitForExistence(timeout: 5))
        app.buttons["Open Beta actions"].click()
        app.buttons["Add to selection"].click()
        XCTAssertTrue(text("No notes in the selected notebooks", in: app).waitForExistence(timeout: 5))
        XCTAssertFalse(text("No notes yet", in: app).exists)
        app.buttons["Show all notebooks"].click()
        XCTAssertTrue(plan.waitForExistence(timeout: 5))
    }

    func testNotebookFilterKeepsTheStarAndResetsAcrossAccounts() {
        let app = launchDemo(readyFor: "Notes")
        app.buttons["Notes"].click()
        let plan = noteRow("Planning", in: app)
        XCTAssertTrue(plan.waitForExistence(timeout: 5))
        app.buttons["Open Work actions"].click()
        app.buttons["Set as default"].click()
        let target = app.buttons["new-note-in"]
        XCTAssertEqual(target.label, "New note in Work")
        app.buttons["Personal Notes"].firstMatch.click()
        XCTAssertTrue(plan.waitForNonExistence(timeout: 5))
        XCTAssertEqual(target.label, "New note in Personal Notes")
        app.buttons["Open Work actions"].click()
        app.buttons["Add to selection"].click()
        XCTAssertTrue(plan.waitForExistence(timeout: 5))
        XCTAssertEqual(target.label, "New note in Work")
        app.checkBoxes["Work"].click()
        XCTAssertTrue(plan.waitForNonExistence(timeout: 5))
        XCTAssertEqual(target.label, "New note in Personal Notes")
        changeAccount(to: "another-person", shows: nil, in: app)
        XCTAssertTrue(app.buttons["Notes"].waitForExistence(timeout: 10))
        app.buttons["Notes"].click()
        XCTAssertTrue(plan.waitForExistence(timeout: 5))
        XCTAssertTrue(app.buttons["All notebooks"].isSelected)
        XCTAssertFalse(app.buttons["Show all notebooks"].exists)
    }

    func testDeletedNotebookLeavesSelection() {
        let app = launchDemo(readyFor: "Notes")
        app.buttons["Notes"].click()
        let plan = noteRow("Planning", in: app)
        XCTAssertTrue(plan.waitForExistence(timeout: 5))
        app.buttons["New notebook"].click()
        let name = app.textFields["list-name"]
        XCTAssertTrue(name.waitForExistence(timeout: 5))
        name.typeText("Scratch")
        app.typeKey(.return, modifierFlags: [])
        let scratch = app.buttons["Scratch"].firstMatch
        XCTAssertTrue(scratch.waitForExistence(timeout: 5))
        scratch.click()
        XCTAssertTrue(text("No notes in Scratch", in: app).waitForExistence(timeout: 5))
        app.buttons["Open Scratch actions"].click()
        app.buttons["Delete notebook"].click()
        choose("Delete notebook", in: app)
        XCTAssertTrue(scratch.waitForNonExistence(timeout: 5))
        XCTAssertTrue(plan.waitForExistence(timeout: 5))
        XCTAssertTrue(app.buttons["All notebooks"].isSelected)
        XCTAssertFalse(app.buttons["Show all notebooks"].exists)
    }

    func testNotebookSelectionAndVisibility() {
        let app = launchDemo(readyFor: "Notes")
        app.buttons["Notes"].click()
        let trip = noteRow("Lisbon in December", in: app)
        let plan = noteRow("Planning", in: app)
        let work = app.buttons["notebook-filter-work-notes"]
        let personal = app.buttons["Personal Notes"].firstMatch
        let all = app.buttons["All notebooks"]
        let clear = app.buttons["Show all notebooks"]
        XCTAssertTrue(trip.waitForExistence(timeout: 5))
        XCTAssertTrue(all.isSelected)
        work.click()
        XCTAssertTrue(trip.waitForNonExistence(timeout: 5))
        XCTAssertTrue(plan.waitForExistence(timeout: 5))
        XCTAssertTrue(work.isSelected)
        XCTAssertFalse(all.isSelected)
        XCUIElement.perform(withKeyModifiers: .command) { personal.click() }
        XCTAssertTrue(trip.waitForExistence(timeout: 5))
        XCTAssertTrue(plan.exists)
        XCTAssertTrue(personal.isSelected && work.isSelected)
        XCTAssertTrue(clear.exists)
        app.buttons["Open Work actions"].click()
        app.buttons["Remove from selection"].click()
        XCTAssertTrue(plan.waitForNonExistence(timeout: 5))
        XCTAssertTrue(personal.isSelected)
        app.buttons["Open Work actions"].click()
        app.buttons["Hide notebook"].click()
        all.click()
        XCTAssertTrue(clear.waitForNonExistence(timeout: 5))
        XCTAssertTrue(trip.waitForExistence(timeout: 5))
        XCTAssertFalse(plan.exists)
        XCTAssertEqual(app.checkBoxes["Work"].value as? Int, 0)
        work.click()
        XCTAssertTrue(plan.waitForExistence(timeout: 5))
        XCTAssertEqual(app.checkBoxes["Work"].value as? Int, 1)
        XCTAssertFalse(trip.exists)
        work.click()
        XCTAssertTrue(trip.waitForExistence(timeout: 5))
        XCTAssertTrue(all.isSelected)
        personal.click()
        app.checkBoxes["Personal Notes"].click()
        XCTAssertTrue(plan.waitForExistence(timeout: 5))
        XCTAssertTrue(all.isSelected)
        XCTAssertFalse(clear.exists)
        app.buttons["Open Personal Notes actions"].click()
        app.buttons["Show notebook"].click()
        XCTAssertTrue(trip.waitForExistence(timeout: 5))
        work.click()
        type("zoe", into: app.textFields["search"])
        XCTAssertTrue(text("No matching notes", in: app).waitForExistence(timeout: 5))
        clear.click()
        XCTAssertTrue(trip.waitForExistence(timeout: 5))
        XCTAssertFalse(plan.exists)
        XCTAssertEqual(app.textFields["search"].value as? String, "zoe")
        work.click()
        app.buttons["Tasks"].click()
        app.buttons["Notes"].click()
        XCTAssertTrue(trip.waitForExistence(timeout: 5))
        XCTAssertTrue(plan.waitForExistence(timeout: 5))
        XCTAssertTrue(all.isSelected)
    }

    func testSearchKeepsKeyboardThroughTheEditorsOwnSave() {
        let app = launchDemo(readyFor: "Notes")
        app.buttons["Notes"].click()
        let plan = noteRow("Planning", in: app)
        XCTAssertTrue(plan.waitForExistence(timeout: 5))
        plan.click()
        let edit = app.buttons["Edit"].firstMatch
        XCTAssertTrue(edit.waitForExistence(timeout: 5))
        edit.click()
        XCTAssertTrue(titleField(app).waitForExistence(timeout: 5))
        replaceTitle("Saved during search", in: app)
        let search = app.textFields["search"]
        search.click()
        app.typeText("sa")
        XCTAssertTrue(noteRow("Saved during search", in: app).waitForExistence(timeout: 8))
        // No second click. Typing must still reach the same field.
        app.typeText("ved")
        XCTAssertEqual(search.value as? String, "saved")
        XCTAssertEqual(titleField(app).value as? String, "Saved during search")
    }

    func testSwitchingRowsSavesTheEditorAndKeepsRefusedText() {
        let app = launchDemo(readyFor: "Notes")
        app.buttons["Notes"].click()
        let plan = noteRow("Planning", in: app)
        let trip = noteRow("Lisbon in December", in: app)
        XCTAssertTrue(plan.waitForExistence(timeout: 5))
        plan.click()
        let edit = app.buttons["Edit"].firstMatch
        XCTAssertTrue(edit.waitForExistence(timeout: 5))
        edit.click()
        XCTAssertTrue(titleField(app).waitForExistence(timeout: 5))
        replaceTitle("refused", in: app)
        trip.click()
        XCTAssertTrue(problem(app).waitForExistence(timeout: 5))
        XCTAssertEqual(titleField(app).value as? String, "refused")
        XCTAssertFalse(text("Passport", in: app).exists)
        replaceTitle("Before switching", in: app)
        trip.click()
        XCTAssertTrue(text("Passport", in: app).waitForExistence(timeout: 6))
        XCTAssertTrue(titleField(app).waitForNonExistence(timeout: 5))
        let renamed = noteRow("Before switching", in: app)
        XCTAssertTrue(renamed.waitForExistence(timeout: 5))
        renamed.click()
        XCTAssertTrue(text("Room 2 or the big one?", in: app).waitForExistence(timeout: 5))
    }

    func testNotebookChangeFlushesEditorAndKeepsRefusedText() {
        let app = launchDemo(readyFor: "Notes")
        app.buttons["Notes"].click()
        let plan = noteRow("Planning", in: app)
        XCTAssertTrue(plan.waitForExistence(timeout: 5))
        plan.click()
        let edit = app.buttons["Edit"].firstMatch
        XCTAssertTrue(edit.waitForExistence(timeout: 5))
        edit.click()
        XCTAssertTrue(titleField(app).waitForExistence(timeout: 5))
        replaceTitle("refused", in: app)
        app.buttons["Personal Notes"].firstMatch.click()
        XCTAssertTrue(problem(app).waitForExistence(timeout: 5))
        XCTAssertEqual(titleField(app).value as? String, "refused")
        XCTAssertTrue(app.buttons["All notebooks"].isSelected)
        replaceTitle("Revised plan", in: app)
        app.buttons["Personal Notes"].firstMatch.click()
        XCTAssertTrue(titleField(app).waitForNonExistence(timeout: 5))
        XCTAssertTrue(app.buttons["Personal Notes"].firstMatch.isSelected)
        app.buttons["Show all notebooks"].click()
        XCTAssertTrue(noteRow("Revised plan", in: app).waitForExistence(timeout: 5))
    }

    func testVisibleNotebooksAndSearch() {
        let app = launchDemo(readyFor: "Notes")
        app.buttons["Notes"].click()
        let trip = noteRow("Lisbon in December", in: app)
        let work = noteRow("Planning", in: app)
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
        // The check is an inert image alongside the selectable text.
        let passport = text("Passport", in: app)
        let checked = app.images["note-task-checked"].firstMatch
        XCTAssertTrue(passport.waitForExistence(timeout: 5))
        XCTAssertTrue(checked.waitForExistence(timeout: 5))
        XCTAssertEqual(checked.label, "Checked")
        XCTAssertEqual(checked.frame.midY, passport.frame.midY, accuracy: 5)
        XCTAssertFalse(app.checkBoxes["Passport"].exists)
        XCTAssertTrue(app.images["note-task-unchecked"].firstMatch.exists)
        screenshot(app, "notes-formatted")
        app.buttons["Show source"].click()
        XCTAssertTrue(checked.waitForNonExistence(timeout: 5))
        XCTAssertTrue(note.waitForExistence(timeout: 5))
        XCTAssertTrue(displayedText(note).contains("[example.org](https://example.org/lisbon)"))
        app.checkBoxes["Personal Notes"].click()
        XCTAssertTrue(note.waitForNonExistence(timeout: 5))
        XCTAssertTrue(text("No matching notes", in: app).waitForExistence(timeout: 5))
        app.checkBoxes["Work"].click()
        XCTAssertTrue(text("No visible notes", in: app).waitForExistence(timeout: 5))
    }

    func testKeyboardPreview() {
        let app = launchDemo(readyFor: "Notes")
        app.buttons["Notes"].click()
        XCTAssertTrue(noteRow("Planning", in: app).waitForExistence(timeout: 5))
        app.typeKey("f", modifierFlags: .command)
        app.typeKey(.tab, modifierFlags: [])
        app.typeKey(.home, modifierFlags: [])
        XCTAssertTrue(noteRow("Lisbon in December", in: app).isSelected)
        app.typeKey(.end, modifierFlags: [])
        app.typeKey(.home, modifierFlags: [])
        XCTAssertTrue(noteRow("Lisbon in December", in: app).isSelected)
        app.typeKey(.downArrow, modifierFlags: [])
        XCTAssertTrue(noteRow("Planning", in: app).isSelected)
        XCTAssertFalse(noteRow("Lisbon in December", in: app).isSelected)
        app.typeKey(.return, modifierFlags: [])
        let note = app.staticTexts["note-text"]
        XCTAssertTrue(note.waitForExistence(timeout: 5), app.debugDescription)
        XCTAssertEqual(displayedText(note), "Agenda")
        XCTAssertTrue(text("Room 2 or the big one?", in: app).waitForExistence(timeout: 5))
        screenshot(app, "notes-read-only")
    }

    func testAutosaveKeepsTheEditorStillAtIntermediateWidth() {
        let app = launchDemo(arguments: ["--narrow-window", "--slow-note-response"], readyFor: "Notes")
        app.buttons["Notes"].click()
        let trip = noteRow("Lisbon in December", in: app)
        XCTAssertTrue(trip.waitForExistence(timeout: 5))
        trip.click()
        let edit = app.buttons["Edit"].firstMatch
        XCTAssertTrue(edit.waitForExistence(timeout: 5))
        edit.click()
        XCTAssertTrue(app.popUpButtons["move-notebook"].waitForExistence(timeout: 5))
        app.buttons["Manage notebooks"].click()
        XCTAssertTrue(trip.waitForNonExistence(timeout: 5))

        // 768 minus the expanded sidebar and page insets leaves 496 points.
        // Previously only the dirty toolbar wrapped at this width.
        let title = titleField(app)
        let body = app.textViews["note-body"]
        let preview = app.buttons["Preview"]
        let done = app.buttons["Done"].firstMatch
        let save = app.buttons["Save"]
        XCTAssertTrue(text("Saved", in: app).waitForExistence(timeout: 5))
        XCTAssertEqual(title.frame.width, 496, accuracy: 2)
        XCTAssertFalse(save.exists)
        let controls = [title, body, preview, done]
        let initial = controls.map { $0.frame.origin }
        func checkPositions(_ phase: String) {
            for (control, origin) in zip(controls, initial) {
                let frame = control.frame
                XCTAssertEqual(frame.minY, origin.y, accuracy: 1, phase)
                XCTAssertEqual(frame.minX, origin.x, accuracy: 1, phase)
            }
        }

        type("Trip", into: title)
        XCTAssertTrue(text("Unsaved changes", in: app).exists)
        XCTAssertTrue(save.exists)
        checkPositions("Typing")
        XCTAssertTrue(text("Saving…", in: app).waitForExistence(timeout: 5))
        XCTAssertFalse(save.isEnabled)
        checkPositions("Saving")
        XCTAssertTrue(text("Saved", in: app).waitForExistence(timeout: 10))
        checkPositions("Saved")
        XCTAssertFalse(save.exists)
        done.click()
        XCTAssertTrue(noteRow("Trip", in: app).waitForExistence(timeout: 5))
    }

    func testManageNotebooksPreservesTheNarrowEditor() {
        let app = launchDemo(arguments: ["--narrow-window"], readyFor: "Notes")
        app.buttons["Notes"].click()
        let trip = noteRow("Lisbon in December", in: app)
        let folder = app.buttons["Manage notebooks"]
        XCTAssertTrue(trip.waitForExistence(timeout: 5))
        XCTAssertTrue(folder.isHittable)
        XCTAssertLessThanOrEqual(folder.frame.maxX, app.buttons["New note"].frame.minX)
        trip.click()
        let edit = app.buttons["Edit"].firstMatch
        XCTAssertTrue(edit.waitForExistence(timeout: 5))
        edit.click()
        XCTAssertTrue(app.popUpButtons["move-notebook"].waitForExistence(timeout: 5))
        assertNoteSplit(app, width: 768, preview: false)
        app.buttons["Preview"].click()
        assertNoteSplit(app, width: 768, preview: true)
        app.buttons["Show source"].click()
        let body = app.textViews["note-body"]
        XCTAssertTrue(body.waitForExistence(timeout: 5))
        replaceTitle("refused", in: app)
        type("Draft across both layouts", into: body)
        XCTAssertTrue(problem(app).waitForExistence(timeout: 6))
        folder.click()
        XCTAssertTrue(app.buttons["All notebooks"].waitForExistence(timeout: 5))
        XCTAssertTrue(folder.waitForNonExistence(timeout: 5))
        XCTAssertTrue(trip.waitForNonExistence(timeout: 5))
        XCTAssertEqual(titleField(app).value as? String, "refused")
        XCTAssertEqual(body.value as? String, "Draft across both layouts")
        XCTAssertFalse(app.buttons["Tasks"].isEnabled)
        app.buttons["Collapse sidebar"].click()
        XCTAssertTrue(folder.waitForExistence(timeout: 5))
        XCTAssertTrue(trip.waitForExistence(timeout: 5))
        XCTAssertGreaterThan(titleField(app).frame.minX, trip.frame.maxX)
        XCTAssertEqual(body.value as? String, "Draft across both layouts")
        XCTAssertTrue(problem(app).exists)
        replaceTitle("Saved after resizing", in: app)
        app.buttons["Done"].firstMatch.click()
        XCTAssertTrue(noteRow("Saved after resizing", in: app).waitForExistence(timeout: 5))
    }

    func testExistingNoteSurvivesResizeAndFailedQuit() {
        let app = launchDemo(readyFor: "Notes")
        app.buttons["Notes"].click()
        let trip = noteRow("Lisbon in December", in: app)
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
        XCTAssertLessThan(window.frame.width, 952)
        XCTAssertFalse(trip.exists)
        XCTAssertEqual(title.value as? String, "refused")
        XCTAssertEqual(body.value as? String, "Keep my unsaved text")
        app.typeKey("q", modifierFlags: .command)
        XCTAssertTrue(problem(app).waitForExistence(timeout: 5))
        XCTAssertEqual(body.value as? String, "Keep my unsaved text")

        replaceTitle("Recovered trip", in: app)
        app.buttons["Done"].firstMatch.click()
        XCTAssertTrue(title.waitForNonExistence(timeout: 5))
        let saved = noteRow("Recovered trip", in: app)
        XCTAssertTrue(saved.waitForExistence(timeout: 5))
        saved.click()
        let preview = app.staticTexts["note-text"]
        XCTAssertTrue(preview.waitForExistence(timeout: 5))
        let shown = displayedText(preview)
        XCTAssertEqual(shown.trimmingCharacters(in: .newlines), "Keep my unsaved text")
    }

    func testExistingNoteRecoveryStaysWithItsAccount() {
        let app = launchDemo(readyFor: "Notes")
        app.buttons["Notes"].click()
        let row = noteRow("Planning", in: app)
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
        XCTAssertTrue(noteRow("Recovered plan", in: app).waitForExistence(timeout: 5))
    }

    func testTypingDuringCreateUpdatesTheSameNote() {
        let app = launchDemo(arguments: ["--slow-note-response"], readyFor: "Notes")
        app.buttons["Notes"].click()
        XCTAssertTrue(noteRow("Planning", in: app).waitForExistence(timeout: 5))
        app.typeKey("n", modifierFlags: .command)
        let title = titleField(app)
        XCTAssertTrue(title.waitForExistence(timeout: 5), app.debugDescription)
        let sheet = app.sheets.firstMatch
        XCTAssertTrue(sheet.exists)
        let controls = [title, sheet.textViews["note-body"], sheet.buttons["Preview"]]
        let top = controls.map { $0.frame.minY }
        func checkPositions() {
            for (control, y) in zip(controls, top) {
                XCTAssertEqual(control.frame.minY, y, accuracy: 1)
            }
        }
        XCTAssertFalse(text("Saved", in: app).exists)
        replaceTitle("First version", in: app)
        XCTAssertTrue(text("Unsaved changes", in: app).exists)
        checkPositions()
        XCTAssertTrue(text("Saving…", in: app).waitForExistence(timeout: 5))
        checkPositions()
        replaceTitle("Newest version", in: app)
        type("## Keep this text", into: app.textViews["note-body"])
        XCTAssertTrue(text("Saved", in: app).waitForExistence(timeout: 15), app.debugDescription)
        XCTAssertEqual(titleField(app).value as? String, "Newest version")
        checkPositions()
        screenshot(app, "notes-saved")
        app.buttons["Done"].firstMatch.click()
        let row = noteRow("Newest version", in: app)
        XCTAssertTrue(row.waitForExistence(timeout: 5))
        XCTAssertFalse(noteRow("First version", in: app).exists)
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
        let app = launchDemo(readyFor: "Notes")
        app.buttons["Notes"].click()
        let original = noteRow("Planning", in: app)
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
        let row = noteRow("conflict (conflicted copy)", in: app)
        XCTAssertTrue(row.waitForExistence(timeout: 5))
        row.click()
        XCTAssertTrue(app.staticTexts["note-text"].waitForExistence(timeout: 5))
        XCTAssertTrue(text("Last edit", in: app).exists)
    }

    func testQueuedConflictOnlyMakesOneCopy() {
        let app = launchDemo(readyFor: "Notes")
        app.buttons["Notes"].click()
        let trip = noteRow("Lisbon in December", in: app)
        XCTAssertTrue(trip.waitForExistence(timeout: 5))
        trip.click()
        XCTAssertTrue(app.buttons["Edit"].firstMatch.waitForExistence(timeout: 5))
        app.buttons["Edit"].firstMatch.click()
        replaceTitle("unconfirmed conflict", in: app)
        XCTAssertTrue(text("Saved on this device. Waiting for a connection.", in: app).waitForExistence(timeout: 6))
        app.buttons["Done"].firstMatch.click()
        XCTAssertTrue(titleField(app).waitForNonExistence(timeout: 5))
        // Recovery can be opened from another page. Its search belongs to that page.
        app.buttons["Tasks"].click()
        let search = app.textFields["search"]
        XCTAssertTrue(search.waitForExistence(timeout: 5))
        type("Tax", into: search)
        XCTAssertTrue(text("Tax return", in: app).waitForExistence(timeout: 5))
        app.buttons["Check Again"].click()
        let edit = app.windows.buttons["Edit"].firstMatch
        XCTAssertTrue(edit.waitForExistence(timeout: 5))
        edit.click()
        let copy = app.buttons["Save as a copy"]
        XCTAssertTrue(copy.waitForExistence(timeout: 5))
        XCTAssertFalse(app.popUpButtons["move-notebook"].exists)
        XCTAssertFalse(app.buttons["Save"].isEnabled)
        copy.click()
        XCTAssertTrue(text("Saved", in: app).waitForExistence(timeout: 5))
        XCTAssertTrue(copy.waitForNonExistence(timeout: 5))
        XCTAssertEqual(titleField(app).value as? String, "unconfirmed conflict (conflicted copy)")
        app.buttons["Done"].firstMatch.click()
        XCTAssertTrue(app.buttons["Check Again"].waitForNonExistence(timeout: 5))
        XCTAssertEqual(search.value as? String, "Tax")
    }

    func testMarkdownKeepsTypedQuotesAndDashesThroughSave() {
        let app = launchDemo(readyFor: "Notes")
        app.buttons["Notes"].click()
        XCTAssertTrue(noteRow("Planning", in: app).waitForExistence(timeout: 5))
        create("Literal punctuation", in: app)
        let body = app.textViews["note-body"]
        let original = """
        "quoted" and 'single'

        --flag

        ---
        """
        XCTAssertTrue(body.waitForExistence(timeout: 5))
        type(original, into: body)
        XCTAssertEqual(body.value as? String, original)
        app.buttons["Preview"].click()
        let preview = app.staticTexts["note-text"]
        XCTAssertTrue(preview.waitForExistence(timeout: 5))
        XCTAssertEqual(displayedText(preview), #""quoted" and 'single'"#)
        app.buttons["Show source"].click()
        XCTAssertTrue(body.waitForExistence(timeout: 5))
        body.click()
        body.typeKey(.downArrow, modifierFlags: .command)
        let suffix = #" --after "preview""#
        body.typeText(suffix)
        XCTAssertEqual(body.value as? String, original + suffix)
        app.buttons["Done"].firstMatch.click()
        XCTAssertTrue(titleField(app).waitForNonExistence(timeout: 8))
        let row = noteRow("Literal punctuation", in: app)
        XCTAssertTrue(row.waitForExistence(timeout: 5))
        row.click()
        let source = app.buttons["Show source"]
        XCTAssertTrue(source.waitForExistence(timeout: 5))
        source.click()
        let saved = app.staticTexts.matching(NSPredicate(
            format: "value == %@ OR label == %@", original + suffix, original + suffix)).firstMatch
        XCTAssertTrue(saved.waitForExistence(timeout: 5))
    }

    func testExpiredSessionStillPreviewsDraftAndStoredNotes() {
        let app = launchDemo(readyFor: "Notes")
        app.buttons["Notes"].click()
        let row = noteRow("Planning", in: app)
        XCTAssertTrue(row.waitForExistence(timeout: 5))
        row.click()
        let edit = app.buttons["Edit"].firstMatch
        XCTAssertTrue(edit.waitForExistence(timeout: 5))
        edit.click()
        let body = app.textViews["note-body"]
        XCTAssertTrue(body.waitForExistence(timeout: 5))
        replaceTitle("ended", in: app)
        XCTAssertTrue(app.buttons["Sign In"].firstMatch.waitForExistence(timeout: 8))
        type("## Unsent agenda", into: body)
        app.buttons["Preview"].click()
        assertPreviewHeading("Unsent agenda", in: app)
        XCTAssertFalse(app.buttons["Save"].isEnabled)
        app.buttons["Show source"].click()
        XCTAssertEqual(body.value as? String, "## Unsent agenda")
        app.buttons["Discard…"].click()
        choose("Discard Changes", in: app)
        XCTAssertTrue(row.waitForExistence(timeout: 5))
        row.click()
        XCTAssertTrue(text("Room 2 or the big one?", in: app).waitForExistence(timeout: 5))
        assertPreviewHeading("Agenda", in: app)
        XCTAssertFalse(app.staticTexts.matching(NSPredicate(
            format: "value CONTAINS %@ OR label CONTAINS %@", "Unsent agenda", "Unsent agenda")).firstMatch.exists)
        XCTAssertTrue(app.buttons["Sign In"].firstMatch.exists)
    }

    func testOpenReaderKeepsItsSelectionWhenSessionEnds() {
        let app = launchDemo(readyFor: "Notes")
        app.buttons["Notes"].click()
        let plan = noteRow("Planning", in: app)
        XCTAssertTrue(plan.waitForExistence(timeout: 5))
        create("ended later", in: app)
        app.buttons["Done"].firstMatch.click()
        XCTAssertTrue(titleField(app).waitForNonExistence(timeout: 5))
        XCTAssertTrue(plan.waitForExistence(timeout: 5))
        plan.click()
        let agenda = text("Room 2 or the big one?", in: app)
        XCTAssertTrue(agenda.waitForExistence(timeout: 5))
        XCTAssertTrue(app.buttons["Sign In"].firstMatch.waitForExistence(timeout: 10))
        XCTAssertTrue(agenda.waitForExistence(timeout: 5))
        let source = app.buttons["Show source"]
        XCTAssertTrue(source.waitForExistence(timeout: 5))
        source.click()
        let raw = app.staticTexts.matching(NSPredicate(
            format: "identifier == 'note-text' AND (value CONTAINS %@ OR label CONTAINS %@)",
            "## Agenda", "## Agenda")).firstMatch
        XCTAssertTrue(raw.waitForExistence(timeout: 5))
    }

    func testLockHidesAnOpenMarkdownPreview() {
        let app = launchDemo(readyFor: "Notes")
        app.buttons["Notes"].click()
        let row = noteRow("Lisbon in December", in: app)
        XCTAssertTrue(row.waitForExistence(timeout: 5))
        row.click()
        let edit = app.buttons["Edit"].firstMatch
        XCTAssertTrue(edit.waitForExistence(timeout: 5))
        edit.click()
        XCTAssertTrue(titleField(app).waitForExistence(timeout: 5))
        app.buttons["Preview"].click()
        let passport = text("Passport", in: app)
        XCTAssertTrue(passport.waitForExistence(timeout: 5))
        replaceTitle("locked", in: app)
        XCTAssertTrue(text("Connect to the internet to see your data.", in: app).waitForExistence(timeout: 8))
        XCTAssertTrue(passport.waitForNonExistence(timeout: 5))
        XCTAssertFalse(app.staticTexts["note-text"].exists)
        XCTAssertFalse(app.textViews["note-body"].exists)
    }

    func testPreviewFollowsTheSelectedNoteAndLogin() {
        let app = launchDemo(readyFor: "Notes")
        app.buttons["Notes"].click()
        let trip = noteRow("Lisbon in December", in: app)
        let plan = noteRow("Planning", in: app)
        XCTAssertTrue(trip.waitForExistence(timeout: 5))
        trip.click()
        let passport = text("Passport", in: app)
        XCTAssertTrue(passport.waitForExistence(timeout: 5))
        plan.click()
        let agenda = text("Room 2 or the big one?", in: app)
        XCTAssertTrue(agenda.waitForExistence(timeout: 5))
        XCTAssertFalse(passport.exists)
        trip.click()
        plan.click()
        XCTAssertTrue(agenda.waitForExistence(timeout: 5))
        XCTAssertFalse(passport.exists)
        openEmptyCalendar(app)
        app.buttons["Notes"].click()
        XCTAssertTrue(app.checkBoxes["Personal Notes"].waitForExistence(timeout: 10))
        XCTAssertFalse(agenda.exists)
        XCTAssertFalse(passport.exists)
        XCTAssertFalse(app.staticTexts["note-text"].exists)
    }

    func testPreviewTableAndSourceAtNarrowWidth() {
        let app = launchDemo(arguments: ["--narrow-window"], readyFor: "Notes")
        app.buttons["Notes"].click()
        let trip = noteRow("Lisbon in December", in: app)
        XCTAssertTrue(trip.waitForExistence(timeout: 5))
        trip.click()
        let edit = app.buttons["Edit"].firstMatch
        XCTAssertTrue(edit.waitForExistence(timeout: 5))
        edit.click()
        let body = app.textViews["note-body"]
        let original = """
        | **Day** | Place | Cost |
        | --- | :---: | ---: |
        | Sat | *Castle* | 15 |
        | Sun | ~~Palace~~ | 20 |

        > A short
        > quote

        3. Third
        4. Fourth

        <div>**literal**</div>
        """
        XCTAssertTrue(body.waitForExistence(timeout: 5))
        type(original, into: body)
        app.buttons["Preview"].click()
        let heading = app.staticTexts["note-cell-0-0"]
        let castle = app.staticTexts["note-cell-1-1"]
        let palace = app.staticTexts["note-cell-2-1"]
        XCTAssertTrue(heading.waitForExistence(timeout: 8), app.debugDescription)
        XCTAssertEqual(displayedText(heading), "Day")
        XCTAssertEqual(displayedText(castle), "Castle")
        XCTAssertEqual(displayedText(palace), "Palace")
        XCTAssertEqual(castle.frame.midX, palace.frame.midX, accuracy: 3)
        XCTAssertGreaterThan(castle.frame.minX, heading.frame.maxX)
        XCTAssertGreaterThan(palace.frame.minY, castle.frame.minY)
        XCTAssertTrue(text("A short quote", in: app).exists)
        XCTAssertTrue(text("3.", in: app).exists)
        XCTAssertTrue(text("4.", in: app).exists)
        XCTAssertTrue(app.staticTexts.matching(NSPredicate(
            format: "value CONTAINS %@ OR label CONTAINS %@", "<div>**literal**</div>", "<div>**literal**</div>")).firstMatch.exists)
        screenshot(app, "notes-table")
        app.buttons["Show source"].click()
        XCTAssertTrue(body.waitForExistence(timeout: 5))
        XCTAssertEqual(body.value as? String, original)
        type("## Replacement", into: body)
        app.buttons["Preview"].click()
        assertPreviewHeading("Replacement", in: app)
        XCTAssertFalse(castle.exists)
    }

    func testPreviewCountsPaddedCellsAndFallsBackToLiteralSource() {
        let app = launchDemo(readyFor: "Notes")
        app.buttons["Notes"].click()
        XCTAssertTrue(noteRow("Planning", in: app).waitForExistence(timeout: 5))
        create("Cell budget", in: app)
        let body = app.textViews["note-body"]
        let header = String(repeating: "|a", count: 100) + "\n" + String(repeating: "|---", count: 100)
        let table = header + String(repeating: "\n|b|", count: 99)
        type(table, into: body)
        app.buttons["Preview"].click()
        let cell = app.staticTexts["note-cell-0-0"]
        XCTAssertTrue(cell.waitForExistence(timeout: 10), app.debugDescription)
        XCTAssertFalse(app.staticTexts["note-plain-warning"].exists)
        app.buttons["Show source"].click()
        XCTAssertTrue(body.waitForExistence(timeout: 5))
        XCTAssertEqual(body.value as? String, table)
        body.click()
        body.typeKey(.downArrow, modifierFlags: .command)
        body.typeText("\n|b|")
        app.buttons["Preview"].click()
        XCTAssertTrue(app.staticTexts["note-plain-warning"].waitForExistence(timeout: 10))
        XCTAssertFalse(cell.exists)
        let source = app.staticTexts["note-text"]
        XCTAssertEqual(displayedText(source), table + "\n|b|")
    }

    func testPreviewDoesNotResolveImagesOrRawHTML() {
        let app = launchDemo(readyFor: "Notes")
        app.buttons["Notes"].click()
        XCTAssertTrue(noteRow("Planning", in: app).waitForExistence(timeout: 5))
        create("Preview safety", in: app)
        let source = """
        ![Map](https://example.org/map.png)
        <b>HTML</b>
        [Unsafe](file:///tmp/x)
        ![**Photo**][picture]
        [Relative](//example.org/)
        [Script](javascript:alert)

        [picture]: https://example.org/tracker.png
        """
        type(source, into: app.textViews["note-body"])
        app.buttons["Done"].firstMatch.click()
        let row = noteRow("Preview safety", in: app)
        XCTAssertTrue(row.waitForExistence(timeout: 5))
        row.click()
        let note = app.staticTexts["note-text"]
        XCTAssertTrue(note.waitForExistence(timeout: 5))
        let shown = displayedText(note)
        XCTAssertTrue(shown.contains("Image not shown: Map"))
        XCTAssertTrue(shown.contains("<b>HTML</b>"))
        XCTAssertFalse(shown.contains("map.png"))
        XCTAssertTrue(shown.contains("Image not shown: Photo"))
        XCTAssertFalse(shown.contains("tracker.png"))
        XCTAssertFalse(shown.contains("file:///"))
        XCTAssertFalse(app.links["Unsafe"].exists)
        XCTAssertFalse(app.links["Relative"].exists)
        XCTAssertFalse(app.links["Script"].exists)
        app.buttons["Show source"].click()
        let raw = app.staticTexts.matching(NSPredicate(format: "value == %@ OR label == %@", source, source)).firstMatch
        XCTAssertTrue(raw.waitForExistence(timeout: 5))
        XCTAssertFalse(app.links["Unsafe"].exists)
    }

    func testErrorAndExpiredSessionKeepDraft() {
        let app = launchDemo(readyFor: "Notes")
        app.buttons["Notes"].click()
        XCTAssertTrue(noteRow("Planning", in: app).waitForExistence(timeout: 5))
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
        XCTAssertTrue(noteRow("Recovered note", in: app).waitForExistence(timeout: 5))
    }
}

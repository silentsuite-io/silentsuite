// SPDX-License-Identifier: AGPL-3.0-only
import XCTest

/// The tasks of the core's made-up account.
final class TaskTests: AppTestCase {
    private func launchTasks() -> XCUIApplication {
        let app = launchDemo(readyFor: "Tasks")
        app.typeKey("2", modifierFlags: [.command, .option])
        XCTAssertTrue(text("Tax return", in: app).waitForExistence(timeout: 5), app.debugDescription)
        return app
    }

    private func expand(_ title: String, in app: XCUIApplication) -> XCUIElement {
        let row = text(title, in: app)
        XCTAssertTrue(row.waitForExistence(timeout: 5))
        row.click()
        let field = app.textViews["task-description"]
        XCTAssertTrue(field.waitForExistence(timeout: 5), app.debugDescription)
        XCTAssertFalse(titleField(app).exists)
        return field
    }

    private func saveRow(in app: XCUIApplication) {
        let save = app.buttons["save-task-changes"]
        XCTAssertTrue(save.waitForExistence(timeout: 5))
        save.click()
        XCTAssertTrue(app.textViews["task-description"].waitForNonExistence(timeout: 10), app.debugDescription)
    }

    func testSelectedCompletedTask() {
        let app = launchTasks()
        type("Bake bread", into: app.textFields["search"])
        XCTAssertTrue(text("Tax return", in: app).waitForNonExistence(timeout: 5))
        let list = app.outlines["Tasks"]
        let triangle = list.disclosureTriangles.firstMatch
        for collapsed in [true, false] {
            let toggle = app.buttons[collapsed ? "Collapse sidebar" : "Expand sidebar"]
            if toggle.exists { toggle.click() }
            XCTAssertTrue(app.buttons[collapsed ? "Expand sidebar" : "Collapse sidebar"].waitForExistence(timeout: 5))
            XCTAssertTrue(triangle.isHittable)
            XCTAssertGreaterThanOrEqual(triangle.frame.midX, list.frame.minX + 4)
            let layout = collapsed ? "collapsed" : "expanded"
            screenshot(app, "completed-closed-\(layout)")
            triangle.click()
            XCTAssertTrue(app.checkBoxes["Bake bread"].waitForExistence(timeout: 5))
            screenshot(app, "completed-open-\(layout)")
            if collapsed {
                triangle.click()
                XCTAssertTrue(app.checkBoxes["Bake bread"].waitForNonExistence(timeout: 5))
            }
        }
        _ = expand("Bake bread", in: app)
        screenshot(app, "selected-completed-task")
        XCTAssertEqual(app.checkBoxes["Bake bread"].value as? Int, 1)
    }

    func testInlineLabelSuggestionsAndFullEditor() {
        let app = launchTasks()
        _ = expand("Tax return", in: app)
        let field = app.textFields["task-label"]
        let friends = app.buttons["label-suggestion-Friends"]
        field.click()
        XCTAssertTrue(friends.waitForExistence(timeout: 5))
        XCTAssertFalse(app.buttons["label-suggestion-Money"].exists)
        XCTAssertFalse(app.buttons["label-suggestion-Zuhause"].exists)
        XCTAssertFalse(app.buttons["save-task-changes"].exists)
        type("RIe", into: field)
        XCTAssertTrue(friends.waitForExistence(timeout: 5))
        app.typeKey(.escape, modifierFlags: [])
        XCTAssertTrue(friends.waitForNonExistence(timeout: 5))
        XCTAssertEqual(field.value as? String, "RIe")
        XCTAssertFalse(app.buttons["Calendar"].isEnabled)
        type("iEnD", into: field)
        XCTAssertTrue(friends.waitForExistence(timeout: 5))
        friends.click()
        XCTAssertTrue(app.buttons["Remove Friends"].waitForExistence(timeout: 5))
        XCTAssertFalse(app.buttons["Remove iEnD"].exists)
        XCTAssertEqual(field.value as? String, "")
        saveRow(in: app)
        openTask("Tax return", in: app)
        XCTAssertTrue(app.buttons["Remove Friends"].exists)
        app.buttons["Remove Money"].click()
        type("one", into: app.textFields["label"])
        let money = app.buttons["label-suggestion-Money"]
        XCTAssertTrue(money.waitForExistence(timeout: 5))
        app.typeKey(.return, modifierFlags: [])
        XCTAssertTrue(app.buttons["Remove Money"].waitForExistence(timeout: 5))
        XCTAssertEqual(titleField(app).value as? String, "Tax return")
    }

    func testSixSuggestionsAfterExcludingChosenLabels() {
        let app = launchTasks()
        create("Label sample", in: app)
        let field = app.textFields["label"]
        for index in 1...7 {
            type("Group \(index)", into: field)
            app.typeKey(.return, modifierFlags: [])
            XCTAssertTrue(titleField(app).exists)
        }
        save(in: app)
        XCTAssertTrue(text("Label sample", in: app).waitForExistence(timeout: 5))
        create("Another sample", in: app)
        type("roup", into: field)
        let first = app.buttons["label-suggestion-Group 1"]
        let last = app.buttons["label-suggestion-Group 7"]
        XCTAssertTrue(first.waitForExistence(timeout: 5))
        let choices = app.buttons.matching(NSPredicate(format: "identifier BEGINSWITH 'label-suggestion-'"))
        XCTAssertEqual(choices.count, 6)
        XCTAssertFalse(last.exists)
        app.typeKey(.return, modifierFlags: [])
        XCTAssertTrue(app.buttons["Remove Group 1"].waitForExistence(timeout: 5))
        type("ROUP", into: field)
        XCTAssertTrue(last.waitForExistence(timeout: 5))
        XCTAssertFalse(first.exists)
        XCTAssertEqual(choices.count, 6)
    }

    func testLabelColorAcrossTasksEventsAndAccounts() {
        let app = launchTasks()
        _ = expand("Tax return", in: app)
        setLabelColor("#fef08a", for: "Money", in: app, cancel: true)
        checkLabelColor("#10b981", text: "#ffffff", for: "Money", in: app)
        setLabelColor("#fef08a", for: "Money", in: app)
        checkLabelColor("#fef08a", text: "#0f172a", for: "Money", in: app)
        XCTAssertFalse(app.buttons["save-task-changes"].exists)
        text("Tax return", in: app).click()
        XCTAssertTrue(app.textViews["task-description"].waitForNonExistence(timeout: 5))
        XCTAssertFalse(app.buttons["Change color for Money"].exists)
        type("money", into: app.textFields["search"])
        XCTAssertTrue(text("Water the plants", in: app).waitForNonExistence(timeout: 5))
        _ = expand("Tax return", in: app)
        checkLabelColor("#fef08a", text: "#0f172a", for: "Money", in: app)

        app.typeKey("1", modifierFlags: [.command, .option])
        XCTAssertTrue(app.buttons["Month"].waitForExistence(timeout: 5))
        create("Label meeting", in: app)
        type("mOnEy", into: app.textFields["label"])
        save(in: app)
        app.typeKey("3", modifierFlags: .command)
        XCTAssertTrue(app.buttons["Agenda"].waitForExistence(timeout: 5))
        let meeting = event("Label meeting", in: app)
        XCTAssertTrue(meeting.waitForExistence(timeout: 10))
        XCTAssertTrue((meeting.label + (meeting.value as? String ?? "")).contains("mOnEy"))
        screenshot(app, "agenda-label-color")
        meeting.click()
        checkLabelColor("#fef08a", text: "#0f172a", for: "mOnEy", in: app)
        app.buttons["Remove mOnEy"].click()
        save(in: app)
        XCTAssertTrue(text("mOnEy", in: app).waitForNonExistence(timeout: 5))
        meeting.click()
        XCTAssertTrue(titleField(app).waitForExistence(timeout: 5))
        XCTAssertFalse(app.buttons["Remove mOnEy"].exists)
        app.buttons["Cancel"].firstMatch.click()
        XCTAssertTrue(titleField(app).waitForNonExistence(timeout: 5))

        app.typeKey("1", modifierFlags: .command)
        changeAccount(to: "another-person", in: app)
        app.typeKey("2", modifierFlags: [.command, .option])
        _ = expand("Tax return", in: app)
        checkLabelColor("#10b981", text: "#ffffff", for: "Money", in: app)
    }

    func testExpandedTaskSavesOnlyEditedFields() {
        let app = launchTasks()
        let description = expand("Tax return", in: app)
        XCTAssertEqual(description.value as? String, "The papers are in the blue folder.")
        let priority = app.buttons["task-priority"]
        XCTAssertEqual(priority.value as? String, "High")
        priority.click()
        app.buttons["Urgent"].click()
        type("Check receipts", into: description)
        app.buttons["Remove Money"].click()
        type("Receipts", into: app.textFields["task-label"])
        saveRow(in: app)
        let updated = expand("Tax return", in: app)
        XCTAssertEqual(updated.value as? String, "Check receipts")
        XCTAssertEqual(priority.value as? String, "Urgent")
        XCTAssertTrue(app.buttons["Remove Receipts"].exists)
        XCTAssertTrue(app.buttons["Remove Zuhause"].exists)
        XCTAssertFalse(app.buttons["Remove Money"].exists)

        // Return still opens the full editor and the untouched start and progress survive.
        app.typeKey(.return, modifierFlags: [])
        XCTAssertTrue(titleField(app).waitForExistence(timeout: 5))
        XCTAssertEqual(app.popUpButtons["status"].value as? String, "In Progress")
        XCTAssertEqual(app.datePickers.count, 2)
        app.typeKey(.escape, modifierFlags: [])
    }

    func testDraftBlocksNavigationAndQuitUntilDiscard() {
        let app = launchTasks()
        let description = expand("Tax return", in: app)
        type("Unsaved work", into: description)
        XCTAssertFalse(app.buttons["Calendar"].isEnabled)
        XCTAssertFalse(app.textFields["search"].isEnabled)
        XCTAssertFalse(app.checkBoxes["Tax return"].isEnabled)
        app.typeKey("n", modifierFlags: .command)
        app.typeKey("3", modifierFlags: [.command, .option])
        XCTAssertFalse(titleField(app).exists)
        app.typeKey("q", modifierFlags: .command)
        XCTAssertTrue(text("Quit and delete changes?", in: app).waitForExistence(timeout: 5))
        app.typeKey(.escape, modifierFlags: [])
        XCTAssertEqual(description.value as? String, "Unsaved work")
        app.buttons["discard-task-changes"].click()
        XCTAssertTrue(description.waitForNonExistence(timeout: 5))
        XCTAssertEqual(expand("Tax return", in: app).value as? String, "The papers are in the blue folder.")
    }

    func testDueTimeAndReminderSurviveInlineChanges() {
        let app = launchTasks()
        openTask("Tax return", in: app)
        let time = app.textFields["task-due-time"]
        let reminder = app.popUpButtons["task-reminder"]
        let saveButton = app.buttons["Save"]
        XCTAssertFalse(reminder.exists)
        type("18:7", into: time)
        XCTAssertFalse(saveButton.isEnabled)
        XCTAssertFalse(reminder.exists)
        type("18:45", into: time)
        XCTAssertTrue(reminder.waitForExistence(timeout: 5))
        XCTAssertEqual(reminder.value as? String, "At due time")
        pick("No reminder", from: "task-reminder", in: app)
        type("18:4", into: time)
        XCTAssertFalse(saveButton.isEnabled)
        XCTAssertEqual(reminder.value as? String, "No reminder")
        time.typeKey("a", modifierFlags: .command)
        time.typeKey(.delete, modifierFlags: [])
        XCTAssertTrue(reminder.waitForNonExistence(timeout: 5))
        type("6:45 PM", into: time)
        XCTAssertEqual(reminder.value as? String, "No reminder")
        pick("1 day before", from: "task-reminder", in: app)
        save(in: app)

        type("Check receipts", into: expand("Tax return", in: app))
        saveRow(in: app)
        openTask("Tax return", in: app)
        XCTAssertEqual(reminder.value as? String, "1 day before")
        XCTAssertTrue(["6:45 PM", "18:45"].contains(time.value as? String ?? ""))
        time.click()
        time.typeKey("a", modifierFlags: .command)
        time.typeKey(.delete, modifierFlags: [])
        XCTAssertTrue(reminder.waitForNonExistence(timeout: 5))
        save(in: app)
        openTask("Tax return", in: app)
        XCTAssertEqual(time.value as? String, "")
        XCTAssertFalse(reminder.exists)
        XCTAssertEqual(app.datePickers.count, 2)
    }

    func testDueTimeNeedsADateAndKeepsExistingOptOut() {
        let app = launchTasks()
        let time = app.textFields["task-due-time"]
        let reminder = app.popUpButtons["task-reminder"]
        create("Call back", in: app)
        XCTAssertFalse(time.exists)
        let due = app.descendants(matching: .any)["due"].firstMatch
        due.click()
        type("18:30", into: time)
        pick("No reminder", from: "task-reminder", in: app)
        save(in: app)
        XCTAssertTrue(text("Call back", in: app).waitForExistence(timeout: 5))
        // Keep the task in view when clearing the date moves it to the last group.
        type("Call back", into: app.textFields["search"])
        XCTAssertTrue(text("Tax return", in: app).waitForNonExistence(timeout: 5))
        openTask("Call back", in: app)
        type("17:30", into: time)
        XCTAssertEqual(reminder.value as? String, "No reminder")
        pick("1 hour before", from: "task-reminder", in: app)
        due.click()
        XCTAssertTrue(time.waitForNonExistence(timeout: 5))
        XCTAssertFalse(reminder.exists)
        save(in: app)
        openTask("Call back", in: app)
        XCTAssertFalse(time.exists)
        XCTAssertFalse(reminder.exists)
    }

    func testExpandedTimedAndRepeatingTasks() {
        let app = launchTasks()
        let search = app.textFields["search"]
        type("Send the offer", into: search)
        XCTAssertTrue(text("Tax return", in: app).waitForNonExistence(timeout: 5))
        _ = expand("Send the offer", in: app)
        let due = app.buttons["task-date"]
        let before = due.value as? String ?? ""
        XCTAssertTrue(before.contains("4:00 PM") || before.contains("16:00"), before)
        due.click()
        app.buttons["Tomorrow"].click()
        saveRow(in: app)
        _ = expand("Send the offer", in: app)
        let after = due.value as? String ?? ""
        XCTAssertNotEqual(before.prefix(10), after.prefix(10))
        XCTAssertEqual(before.dropFirst(10), after.dropFirst(10))
        type("Water the plants", into: search)
        XCTAssertTrue(app.textViews["task-description"].waitForNonExistence(timeout: 5))
        type("Every morning", into: expand("Water the plants", in: app))
        saveRow(in: app)
        openTask("Water the plants", in: app)
        XCTAssertFalse(app.textFields["task-due-time"].exists)
        XCTAssertTrue(app.sheets.firstMatch.descendants(matching: .any).matching(
            NSPredicate(format: "label == 'Repeats' OR value == 'Repeats'")).firstMatch.exists)
    }

    func testExpandedReadOnlyTaskCannotChange() {
        let app = launchTasks()
        XCTAssertFalse(expand("Order coffee", in: app).isEnabled)
        XCTAssertFalse(app.buttons["task-date"].isEnabled)
        XCTAssertFalse(app.buttons["task-priority"].isEnabled)
        XCTAssertFalse(app.textFields["task-label"].isEnabled)
        XCTAssertFalse(app.buttons["label-suggestion-Friends"].exists)
        XCTAssertFalse(app.buttons["save-task-changes"].exists)
    }

    func testFirstSyncKeepsQuickEntryDraft() {
        let app = launchTasks()
        let input = app.textFields["quick-task"]
        type("Unfinished task", into: input)
        let sync = app.buttons["Sync now"]
        sync.click()
        let finished = NSPredicate(format: "value BEGINSWITH %@", "Synced ")
        wait(for: [expectation(for: finished, evaluatedWith: sync)], timeout: 10)
        XCTAssertEqual(input.value as? String, "Unfinished task")
        XCTAssertTrue(app.buttons["Add"].isEnabled)
    }

    func testQuickAddAndRowActions() {
        let app = launchTasks()
        let input = app.textFields["quick-task"]
        let add = app.buttons["Add"]
        XCTAssertFalse(add.isEnabled)
        type(" Buy flowers ", into: input)
        app.buttons["quick-due"].click()
        app.buttons["Choose date…"].click()
        XCTAssertTrue(app.datePickers.firstMatch.waitForExistence(timeout: 5))
        app.buttons["Apply"].click()
        app.buttons["Clear due date"].click()
        app.buttons["quick-due"].click()
        app.buttons["Today"].click()
        add.click()
        let flowers = text("Buy flowers", in: app)
        XCTAssertTrue(flowers.waitForExistence(timeout: 5))
        XCTAssertFalse(add.isEnabled)
        flowers.hover()
        app.buttons["Edit task"].firstMatch.click()
        XCTAssertTrue(titleField(app).waitForExistence(timeout: 5))
        XCTAssertEqual(titleField(app).value as? String, "Buy flowers")
        XCTAssertTrue(app.datePickers.firstMatch.exists)
        app.typeKey(.escape, modifierFlags: [])
        XCTAssertTrue(titleField(app).waitForNonExistence(timeout: 5))
        flowers.hover()
        app.buttons["Delete task"].firstMatch.click()
        choose("Delete Task", in: app)
        XCTAssertTrue(flowers.waitForNonExistence(timeout: 5))
    }

    func testQuickAddKeepsUnconfirmedCreateInRecovery() {
        let app = launchTasks()
        let input = app.textFields["quick-task"]
        type("unconfirmed refused", into: input)
        input.typeKey(.return, modifierFlags: [])
        XCTAssertTrue(app.buttons["Check Again"].waitForExistence(timeout: 5))
        wait(for: [expectation(for: NSPredicate(format: "enabled == true"), evaluatedWith: input)], timeout: 5)
        XCTAssertFalse(app.buttons["Add"].isEnabled)
        XCTAssertNotEqual(input.value as? String, "unconfirmed refused")
        let waiting = app.checkBoxes["unconfirmed refused"]
        XCTAssertTrue(waiting.waitForExistence(timeout: 5))
        XCTAssertFalse(waiting.isEnabled)
        // The new task is below the fold on shorter screens.
        type("unconfirmed refused", into: app.textFields["search"])
        XCTAssertTrue(text("Tax return", in: app).waitForNonExistence(timeout: 5))
        let description = expand("unconfirmed refused", in: app)
        XCTAssertFalse(description.isEnabled)
        XCTAssertFalse(app.buttons["task-priority"].isEnabled)
        text("unconfirmed refused", in: app).click()
        XCTAssertTrue(description.waitForNonExistence(timeout: 5))
        openTask("unconfirmed refused", in: app)
        XCTAssertFalse(titleField(app).isEnabled)
        XCTAssertFalse(app.buttons["Save"].exists)
        XCTAssertFalse(app.buttons["Delete"].exists)
        app.buttons["Done"].click()
        XCTAssertTrue(app.buttons["Check Again"].waitForExistence(timeout: 5))
    }

    func testHostedDemoCanCompleteWritableTask() {
        let app = launchDemo()
        changeAccount(to: "hosted", in: app)
        app.typeKey("2", modifierFlags: [.command, .option])
        let plants = app.checkBoxes["Water the plants"]
        XCTAssertTrue(plants.waitForExistence(timeout: 5))
        plants.click()
        XCTAssertTrue(plants.waitForNonExistence(timeout: 5))
        XCTAssertFalse(app.checkBoxes["Order coffee"].isEnabled)
    }

    func testList() {
        let app = launchTasks()
        for heading in ["Overdue", "Today", "Next 7 days", "Later", "No date", "Completed", "Cancelled"] {
            XCTAssertTrue(app.staticTexts[heading].waitForExistence(timeout: 5), heading + app.debugDescription)
        }
        screenshot(app, "tasks-light")

        // It repeats, but marking it as done ends all of it.
        let plants = app.checkBoxes["Water the plants"]
        plants.click()
        XCTAssertTrue(plants.waitForNonExistence(timeout: 5), app.debugDescription)
        app.outlines["Tasks"].disclosureTriangles.firstMatch.click()
        XCTAssertTrue(plants.waitForExistence(timeout: 5), app.debugDescription)
        screenshot(app, "tasks-completed")
        plants.click()
        app.outlines["Tasks"].disclosureTriangles.firstMatch.click()
        XCTAssertTrue(plants.waitForExistence(timeout: 5), app.debugDescription)

        // The list may keep the selection when the task is out of sight. Space does not take it back.
        let tax = text("Tax return", in: app)
        // After reopening a task, its checkbox can be outside the visible outline.
        app.outlines["Tasks"].scroll(byDeltaX: 0, deltaY: 360)
        XCTAssertTrue(tax.wait(for: \.isHittable, toEqual: true, timeout: 5), app.debugDescription)
        // The row also handles double-clicks. Wait for the single click to select it.
        _ = expand("Tax return", in: app)
        app.typeKey(.space, modifierFlags: [])
        XCTAssertTrue(tax.waitForNonExistence(timeout: 5), app.debugDescription)
        app.typeKey(.space, modifierFlags: [])
        XCTAssertFalse(tax.waitForExistence(timeout: 2), app.debugDescription)
        app.outlines["Tasks"].disclosureTriangles.firstMatch.click()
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
        // The creation picker is never used for moves.
        XCTAssertTrue(app.buttons["task-list-tasks"].waitForExistence(timeout: 5))
        screenshot(app, "task-editor")
        let sheet = app.sheets.firstMatch
        XCTAssertEqual(sheet.frame.width, 512, accuracy: 3)
        let header = sheet.staticTexts["task-heading"]
        XCTAssertEqual(header.frame.midX, sheet.frame.midX, accuracy: 3)
        for action in ["Cancel", "Delete", "Save"] {
            let button = sheet.buttons[action]
            XCTAssertTrue(button.isHittable, action)
            XCTAssertEqual(button.frame.midY, header.frame.midY, accuracy: 3)
            XCTAssertLessThan(button.frame.maxY, titleField(app).frame.minY)
        }
        let start = sheet.descendants(matching: .any)["start"].firstMatch
        let due = sheet.descendants(matching: .any)["due"].firstMatch
        XCTAssertEqual(due.frame.midY - start.frame.midY, 46, accuracy: 3)
        XCTAssertEqual(due.frame.midX, start.frame.midX, accuracy: 2)
        XCTAssertEqual(sheet.textFields["Location"].frame.midY, sheet.textFields["URL"].frame.midY, accuracy: 2)
        XCTAssertTrue(sheet.buttons["task-list-work-tasks"].isHittable)
        XCTAssertTrue(sheet.textFields["label"].isHittable)
        XCTAssertTrue(sheet.descendants(matching: .any)["task-notes"].firstMatch.isHittable)
        XCTAssertTrue(app.buttons["task-list-tasks"].isSelected)
        XCTAssertFalse(app.buttons["task-list-shared-tasks"].exists)
        XCTAssertFalse(app.popUpButtons["list"].exists, app.debugDescription)
        app.typeKey(.escape, modifierFlags: [])
        XCTAssertTrue(titleField(app).waitForNonExistence(timeout: 5), app.debugDescription)

        for title in ["Order coffee", "From another app"] {
            openTask(title, in: app)
            XCTAssertFalse(titleField(app).isEnabled)
            XCTAssertFalse(app.buttons["task-list-work-tasks"].exists)
            XCTAssertFalse(app.buttons["Save"].exists)
            XCTAssertTrue(app.buttons["Done"].isHittable)
            app.buttons["Done"].click()
            XCTAssertTrue(titleField(app).waitForNonExistence(timeout: 5), app.debugDescription)
        }
    }

    func testDemoTitleOnlyAndMoveOnlyKeepTaskIdentity() {
        let app = launchTasks()
        let heading = app.staticTexts.matching(NSPredicate(format: "identifier BEGINSWITH 'task-destinations-'")).firstMatch
        openTask("Tax return", in: app)
        XCTAssertTrue(heading.waitForExistence(timeout: 5))
        let original = heading.identifier
        XCTAssertNotEqual(original, "task-destinations-")
        replaceTitle("Check receipts", in: app)
        save(in: app)
        XCTAssertTrue(text("Check receipts", in: app).waitForExistence(timeout: 5))
        openTask("Check receipts", in: app)
        XCTAssertTrue(heading.waitForExistence(timeout: 5))
        XCTAssertEqual(heading.identifier, original)
        XCTAssertTrue(app.buttons["task-list-tasks"].isSelected)
        app.buttons["task-list-work-tasks"].click()
        save(in: app)
        openTask("Check receipts", in: app)
        XCTAssertTrue(heading.waitForExistence(timeout: 5))
        XCTAssertEqual(heading.identifier, original)
        XCTAssertTrue(app.buttons["task-list-work-tasks"].isSelected)
        app.buttons["Cancel"].firstMatch.click()
        XCTAssertTrue(titleField(app).waitForNonExistence(timeout: 5))
        XCTAssertEqual(app.checkBoxes.matching(NSPredicate(format: "label == 'Check receipts'")).count, 1)
    }

    func testMoveWithEditsRevealsDestinationOnlyAfterSave() {
        let app = launchTasks()
        let work = app.checkBoxes["Work"]
        work.click()
        XCTAssertTrue(text("Send the offer", in: app).waitForNonExistence(timeout: 5))
        openTask("Tax return", in: app)
        let destination = app.buttons["task-list-work-tasks"]
        XCTAssertTrue(destination.waitForExistence(timeout: 5))
        destination.click()
        XCTAssertTrue(destination.isSelected)
        XCTAssertFalse(app.buttons["Delete"].firstMatch.isEnabled)
        app.typeKey(.escape, modifierFlags: [])
        XCTAssertTrue(titleField(app).waitForNonExistence(timeout: 5))
        XCTAssertFalse(text("Send the offer", in: app).exists)
        openTask("Tax return", in: app)
        replaceTitle("File taxes", in: app)
        XCTAssertTrue(destination.waitForExistence(timeout: 5))
        destination.click()
        save(in: app)
        XCTAssertTrue(text("File taxes", in: app).waitForExistence(timeout: 5))
        XCTAssertTrue(text("Send the offer", in: app).waitForExistence(timeout: 5))
        XCTAssertFalse(text("Tax return", in: app).exists)
        openTask("File taxes", in: app)
        XCTAssertTrue(destination.waitForExistence(timeout: 5))
        XCTAssertTrue(destination.isSelected)
        XCTAssertTrue(app.buttons["Remove Money"].exists)
        XCTAssertTrue(app.buttons["Remove Zuhause"].exists)
    }

    func testRefusedMoveKeepsEditsAndCanStayInOriginal() {
        let app = launchTasks()
        openTask("Tax return", in: app)
        replaceTitle("refused", in: app)
        let work = app.buttons["task-list-work-tasks"]
        XCTAssertTrue(work.waitForExistence(timeout: 5))
        work.click()
        app.buttons["Save"].click()
        waitForProblem(containing: "refused", in: app)
        XCTAssertEqual(titleField(app).value as? String, "refused")
        XCTAssertTrue(work.isSelected)
        app.buttons["task-list-tasks"].click()
        XCTAssertTrue(problem(app).waitForNonExistence(timeout: 5))
        XCTAssertEqual(titleField(app).value as? String, "refused")
        replaceTitle("Keep here", in: app)
        save(in: app)
        XCTAssertTrue(text("Keep here", in: app).waitForExistence(timeout: 5))
        openTask("Keep here", in: app)
        XCTAssertTrue(app.buttons["task-list-tasks"].waitForExistence(timeout: 5))
        XCTAssertTrue(app.buttons["task-list-tasks"].isSelected)
    }

    func testPendingMoveClosesWithWarningAndBlocksAnotherMove() {
        let app = launchTasks()
        openTask("Tax return", in: app)
        replaceTitle("unconfirmed refused", in: app)
        let work = app.buttons["task-list-work-tasks"]
        XCTAssertTrue(work.waitForExistence(timeout: 5))
        work.click()
        saveWithoutAnswer(in: app)
        let warning = app.staticTexts["task-move-notice"]
        XCTAssertTrue(warning.waitForExistence(timeout: 5))
        openTask("Water the plants", in: app)
        XCTAssertFalse(work.exists)
        XCTAssertTrue(titleField(app).isEnabled)
        app.buttons["Cancel"].firstMatch.click()
        XCTAssertTrue(titleField(app).waitForNonExistence(timeout: 5))
        XCTAssertTrue(warning.exists)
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

    func testKeptEditOfStoredTaskCannotMove() {
        let app = launchTasks()
        openTask("Tax return", in: app)
        let work = app.buttons["task-list-work-tasks"]
        XCTAssertTrue(work.waitForExistence(timeout: 5))
        replaceTitle("unconfirmed refused", in: app)
        saveWithoutAnswer(in: app)
        app.buttons["Check Again"].click()
        let edit = app.windows.buttons["Edit"].firstMatch
        XCTAssertTrue(edit.waitForExistence(timeout: 5))
        edit.click()
        waitForProblem(containing: "refused", in: app)
        XCTAssertEqual(titleField(app).value as? String, "unconfirmed refused")
        XCTAssertFalse(work.exists)
        XCTAssertFalse(app.popUpButtons["move-task-list"].exists)
        replaceTitle("Recovered", in: app)
        save(in: app)
        XCTAssertTrue(text("Recovered", in: app).waitForExistence(timeout: 5))
        openTask("Recovered", in: app)
        XCTAssertTrue(work.waitForExistence(timeout: 5))
        XCTAssertTrue(app.buttons["task-list-tasks"].isSelected)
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

// SPDX-License-Identifier: AGPL-3.0-only
import AppKit
import XCTest

/// Apple's own check for screen readers, and a walk with the Tab key, in every view and editor. The
/// walk needs "Keyboard navigation" of System Settings, which native-macos.yml turns on: without it
/// the Tab key only goes to text fields and lists.
final class KeyboardTests: AppTestCase {
    // The audit walks a filtered hierarchy. For a known target, read AppKit's
    // actual focused element even if a layout group wasn't parsed by the walk.
    private func responders() -> [String] {
        XCUIApplication().debugDescription.split(separator: "\n").compactMap { line in
            guard line.contains(", Keyboard Focused"), !line.contains(", Disabled"),
                  !line.contains("Window (Main)"), !line.contains("Application, ") else { return nil }
            return String(line)
        }
    }

    private func waitForFocus(_ id: String, path: [String] = [], file: StaticString = #filePath, line: UInt = #line) {
        let deadline = Date().addingTimeInterval(5)
        repeat {
            if responders().contains(where: { $0.contains(id) }) { return }
        } while Date() < deadline
        let actual = responders()
        let target = XCUIApplication().debugDescription.split(separator: "\n").filter { $0.contains(id) }
        XCTFail("Expected keyboard focus on \(id), found \(actual). Target \(target). Focus visited \(path)", file: file, line: line)
    }

    func testPlaceOnWeekByKeyboard() {
        let app = planningDemo()
        enablePlanning(app)
        showPlanning(app)
        func tabTo(_ id: String) {
            for _ in 0..<45 {
                if controls().contains(where: { $0.hasFocus && $0.text.contains(id) }) { return }
                app.typeKey(.tab, modifierFlags: [])
            }
            waitForFocus(id)
        }
        let place = placeButton("Tax return", app).identifier
        XCTAssertTrue(place.hasPrefix("planning-place-"))
        tabTo(place)
        app.typeKey(.space, modifierFlags: [])
        let add = app.buttons["planning-add"]
        XCTAssertTrue(add.waitForExistence(timeout: 5))
        app.typeKey(.escape, modifierFlags: [])
        XCTAssertTrue(add.waitForNonExistence(timeout: 5))
        XCTAssertFalse(event("Tax return", in: app).exists)
        waitForFocus(place)
        app.typeKey(.space, modifierFlags: [])
        XCTAssertTrue(add.waitForExistence(timeout: 5))
        tabTo("planning-add")
        app.typeKey(.space, modifierFlags: [])
        XCTAssertTrue(event("Tax return", in: app).waitForExistence(timeout: 5))
        waitForFocus("planning-scheduled")
    }

    func testEndedAccountLinksByKeyboard() {
        let app = launchDemo(arguments: ["--narrow-window"])
        changeAccount(to: "access-ended", in: app)
        for id in ["ended-subscription", "ended-export"] {
            XCTAssertTrue(app.buttons[id].waitForExistence(timeout: 5))
            for _ in 0..<45 {
                if controls().contains(where: { $0.hasFocus && $0.text.contains(id) }) { break }
                app.typeKey(.tab, modifierFlags: [])
            }
            waitForFocus(id)
            app.typeKey(.return, modifierFlags: [])
            if id == "ended-subscription" {
                XCTAssertTrue(text("Your access ended.", in: app).waitForExistence(timeout: 5))
                XCTAssertFalse(app.staticTexts["ended-banner"].exists)
            }
        }
        XCTAssertTrue(app.staticTexts["settings-heading-export"].waitForExistence(timeout: 5))
        XCTAssertTrue(app.staticTexts["ended-banner"].exists)
    }

    func testCompactTrialByKeyboard() {
        let app = launchDemo(arguments: ["--narrow-window"])
        changeAccount(to: "trial", in: app)
        if app.buttons["Collapse sidebar"].exists { app.buttons["Collapse sidebar"].click() }
        XCTAssertTrue(app.buttons["Expand sidebar"].waitForExistence(timeout: 5))
        let trial = app.buttons["trial-status"]
        XCTAssertTrue(trial.waitForExistence(timeout: 5))
        XCTAssertTrue(trial.wait(for: \.isEnabled, toEqual: true, timeout: 5))
        XCTAssertEqual(trial.label, "Free trial, 3 days left. Subscription details")
        // Walk forward through the sidebar in its normal Tab order.
        app.typeKey("f", modifierFlags: .command)
        waitForFocus("search")
        tabToControl("trial-status", in: app)
        app.typeKey(.return, modifierFlags: [])
        XCTAssertTrue(app.buttons["settings-back"].waitForExistence(timeout: 5))
        XCTAssertTrue(text("Account access", in: app).waitForExistence(timeout: 5))
        XCTAssertTrue(text("Free trial · 3 days left", in: app).waitForExistence(timeout: 5))
    }

    func testFreeChoicesByKeyboard() {
        // Keep the disabled interval visible before each focus restoration.
        let app = launchDemo(arguments: ["--narrow-window", "--slow-free-choice"])
        openDemoFreePlan(app)
        func tabTo(_ id: String) {
            for _ in 0..<45 {
                if controls().contains(where: { $0.hasFocus && $0.text.contains(id) }) { return }
                app.typeKey(.tab, modifierFlags: [])
            }
            waitForFocus(id)
        }
        tabTo("free-list-calendar")
        app.typeKey(.space, modifierFlags: [])
        let picker = app.popUpButtons["free-list-calendar"]
        XCTAssertTrue(picker.menuItems["Work"].waitForExistence(timeout: 5))
        app.typeKey("w", modifierFlags: [])
        app.typeKey(.return, modifierFlags: [])
        let work = NSPredicate(format: "enabled == true AND value == %@", "Work")
        wait(for: [expectation(for: work, evaluatedWith: picker)], timeout: 10)
        waitForFocus("free-list-calendar")
        tabTo("free-note-0")
        app.typeKey(.space, modifierFlags: [])
        let checked = NSPredicate(format: "enabled == true AND value == 1")
        wait(for: [expectation(for: checked, evaluatedWith: app.checkBoxes["free-note-0"])], timeout: 10)
        waitForFocus("free-note-0")
        app.typeKey(.tab, modifierFlags: [])
        waitForFocus("free-note-1")
        app.typeKey(.space, modifierFlags: [])
        wait(for: [expectation(for: checked, evaluatedWith: app.checkBoxes["free-note-1"])], timeout: 10)
        waitForFocus("free-note-1")
        XCTAssertEqual(app.checkBoxes["free-note-0"].value as? Int, 1)
    }

    func testManageNotebooksByKeyboard() {
        let app = launchDemo(arguments: ["--narrow-window"])
        app.buttons["Notes"].click()
        let folder = app.buttons["Manage notebooks"]
        XCTAssertTrue(folder.waitForExistence(timeout: 5))
        XCTAssertFalse(app.buttons["All notebooks"].exists)
        for _ in 0..<45 {
            if controls().contains(where: { $0.hasFocus && $0.text.contains("Manage notebooks") }) { break }
            app.typeKey(.tab, modifierFlags: [])
        }
        waitForFocus("Manage notebooks")
        app.typeKey(.return, modifierFlags: [])
        XCTAssertTrue(app.buttons["All notebooks"].waitForExistence(timeout: 5))
        XCTAssertTrue(folder.waitForNonExistence(timeout: 5))
        XCTAssertTrue(app.buttons["notebook-filter-work-notes"].wait(for: \.isHittable, toEqual: true, timeout: 5))
        app.buttons["Collapse sidebar"].click()
        XCTAssertTrue(folder.waitForExistence(timeout: 5))
    }

    func testNotebookFilterKeyboard() {
        let app = launchDemo()
        app.buttons["Notes"].click()
        let trip = noteRow("Lisbon in December", in: app)
        let plan = noteRow("Planning", in: app)
        XCTAssertTrue(trip.waitForExistence(timeout: 5))
        app.buttons["Personal Notes"].firstMatch.click()
        XCTAssertTrue(plan.waitForNonExistence(timeout: 5))
        let work = "notebook-filter-work-notes"
        for _ in 0..<90 {
            if controls().contains(where: { $0.hasFocus && $0.text.contains(work) }) { break }
            app.typeKey(.tab, modifierFlags: [])
        }
        waitForFocus(work)
        app.typeKey(.return, modifierFlags: .command)
        XCTAssertTrue(plan.waitForExistence(timeout: 5))
        XCTAssertTrue(trip.exists)
        XCTAssertTrue(app.buttons[work].isSelected)
        app.typeKey(.return, modifierFlags: .control)
        XCTAssertTrue(plan.waitForNonExistence(timeout: 5))
        XCTAssertTrue(trip.exists)
        app.typeKey(.return, modifierFlags: [])
        XCTAssertTrue(plan.waitForExistence(timeout: 5))
        XCTAssertFalse(trip.exists)
        app.typeKey(.space, modifierFlags: [])
        XCTAssertTrue(trip.waitForExistence(timeout: 5))
        XCTAssertTrue(app.buttons["All notebooks"].isSelected)
    }

    func testNoteActionsByKeyboard() {
        let app = launchDemo()
        app.buttons["Notes"].click()
        let row = noteRow("Planning", in: app)
        XCTAssertTrue(row.waitForExistence(timeout: 5))
        row.click()
        let edit = app.buttons["Edit"].firstMatch
        XCTAssertTrue(edit.waitForExistence(timeout: 5))
        edit.click()
        XCTAssertTrue(app.buttons["Note actions"].waitForExistence(timeout: 5))
        // Plain Tab in the body can insert a tab and autosave the edit.
        titleField(app).click()
        for _ in 0..<8 {
            app.typeKey(.tab, modifierFlags: .shift)
            if controls().contains(where: { $0.hasFocus && $0.text.contains("Note actions") }) {
                app.typeKey(.return, modifierFlags: [])
                XCTAssertTrue(app.buttons["Delete note…"].waitForExistence(timeout: 5))
                app.typeKey(.escape, modifierFlags: [])
                XCTAssertTrue(app.buttons["Delete note…"].waitForNonExistence(timeout: 5))
                XCTAssertTrue(titleField(app).exists)
                return
            }
        }
        XCTFail("Could not reach Note actions with Shift-Tab")
    }

    func testCalendarModes() {
        let app = launchDemo()
        XCTAssertFalse(app.buttons["Agenda"].exists)
        app.typeKey("2", modifierFlags: .command)
        XCTAssertTrue(app.staticTexts["week-number"].waitForExistence(timeout: 5))
        app.typeKey("3", modifierFlags: .command)
        XCTAssertTrue(app.buttons["Agenda"].waitForExistence(timeout: 5))
        app.typeKey("1", modifierFlags: .command)
        XCTAssertTrue(app.buttons["Agenda"].waitForNonExistence(timeout: 5))
        XCTAssertTrue(app.descendants(matching: .any)["month-today"].firstMatch.waitForExistence(timeout: 5))
    }

    func testMainWindow() throws {
        let app = launchDemo()
        var problems: [String] = []
        for (key, place) in [("1", "month"), ("2", "week"), ("3", "agenda")] {
            app.typeKey(key, modifierFlags: .command)
            XCTAssertTrue(event("Stand-up", in: app).waitForExistence(timeout: 5), app.debugDescription)
            problems += try look(through: place, of: app)
        }
        app.typeKey("2", modifierFlags: [.command, .option])
        XCTAssertTrue(text("Tax return", in: app).waitForExistence(timeout: 5), app.debugDescription)
        problems += try look(through: "tasks", of: app)
        app.typeKey("3", modifierFlags: [.command, .option])
        select("Ada Lovelace", in: app)
        problems += try look(through: "contacts", of: app)
        XCTAssertEqual(problems, [])
    }

    /// The green line left of the control, as on the screen. The accessibility tree only has the focus itself.
    private func checkMark(around control: XCUIElement, file: StaticString = #filePath, line: UInt = #line) {
        let deadline = Date().addingTimeInterval(5)
        repeat {
            let shot = XCUIScreen.main.screenshot()
            guard let pixels = NSBitmapImageRep(data: shot.pngRepresentation) else { break }
            let scale = CGFloat(pixels.pixelsWide) / shot.image.size.width
            let (edge, middle) = (control.frame.minX, control.frame.midY)
            // The line is 2 wide and 2 away.
            let colors = (Int((edge - 6) * scale)...Int(edge * scale)).compactMap {
                pixels.colorAt(x: $0, y: Int(middle * scale))
            }
            if colors.contains(where: { $0.greenComponent - $0.redComponent > 0.3 }) { return }
        } while Date() < deadline
        XCTFail("No mark around \(control)", file: file, line: line)
    }

    func testRecurringScopeKeyboardAndCancel() {
        let app = launchDemo()
        event("Stand-up", in: app).click()
        XCTAssertTrue(titleField(app).waitForExistence(timeout: 5))
        replaceTitle("Still editing", in: app)
        app.typeKey(.return, modifierFlags: [])
        let cancel = app.buttons["cancel-series"]
        XCTAssertTrue(cancel.waitForExistence(timeout: 5))
        XCTAssertFalse(app.buttons["This and all future events"].exists)
        waitForFocus("cancel-series")
        checkMark(around: cancel)
        screenshot(app, "series-question-keyboard")
        for id in ["Only This Event", "All Events", "cancel-series"] {
            app.typeKey(.tab, modifierFlags: [])
            XCTAssertTrue(controls().contains { $0.hasFocus && $0.text.contains(id) }, id)
        }
        checkMark(around: cancel)
        app.typeKey(.space, modifierFlags: [])
        XCTAssertTrue(cancel.waitForNonExistence(timeout: 5))
        XCTAssertEqual(titleField(app).value as? String, "Still editing")
        XCTAssertFalse(event("Still editing", in: app).exists)
    }

    /// From the list that has the focus. Each Tab has to lead to a control, and not to an empty place beside one.
    private func checkEveryTab(to last: String, in app: XCUIApplication, file: StaticString = #filePath, line: UInt = #line) {
        var way: [String] = []
        for _ in 0..<tabLimit(controls()) {
            app.typeKey(.tab, modifierFlags: [])
            let deadline = Date().addingTimeInterval(3)
            var focused: [String] = []
            repeat {
                // All rows of a list say that they have it, also when the focus is elsewhere. A text view
                // always counts as disabled.
                focused = app.debugDescription.split(separator: "\n").map { $0.trimmingCharacters(in: .whitespaces) }
                    .filter { $0.contains(", Keyboard Focused") }
                    .filter { $0.hasPrefix("TextView, ") || !$0.contains(", Disabled") }
                    .filter { line in !["Cell, ", "Outline, ", "Window ", "Application, "].contains { line.hasPrefix($0) } }
            } while focused.isEmpty && Date() < deadline
            guard !focused.isEmpty else {
                return XCTFail("A Tab led to no control. The way was \(way)", file: file, line: line)
            }
            if focused.contains(where: { $0.contains(last) }) { return }
            way += focused
        }
        XCTFail("\(last) was not reached. The way was \(way)", file: file, line: line)
    }

    func testEveryTabLeadsToAControl() {
        let app = launchDemo(readyFor: "Contacts")
        app.typeKey("3", modifierFlags: [.command, .option])
        let contact = text("Ada Lovelace", in: app)
        XCTAssertTrue(contact.waitForExistence(timeout: 5))
        contact.click()
        XCTAssertTrue(app.buttons["Edit"].waitForExistence(timeout: 5))
        checkEveryTab(to: "Previous month", in: app)

        app.typeKey("2", modifierFlags: [.command, .option])
        let task = text("Tax return", in: app)
        XCTAssertTrue(task.waitForExistence(timeout: 5))
        task.click()
        XCTAssertTrue(app.textViews["task-description"].waitForExistence(timeout: 5))
        checkEveryTab(to: "task-label", in: app)
    }

    func testSymbolButtonsSayWhatTheyDo() {
        let app = launchDemo()
        for name in ["New calendar", "Open Work actions", "Toggle theme", "User menu"] {
            app.buttons[name].hover()
            let hint = app.helpTags[name]
            XCTAssertTrue(hint.waitForExistence(timeout: 5), app.debugDescription)
            // It stands 6 points below, and has 16 around it for its shadow.
            XCTAssertEqual(hint.frame.minY, app.buttons[name].frame.maxY - 10, accuracy: 2)
        }
        app.buttons["Sync now"].hover()
        let sync = app.helpTags.matching(NSPredicate(format: "label BEGINSWITH %@", "Sync now\n")).firstMatch
        XCTAssertTrue(sync.waitForExistence(timeout: 5), app.debugDescription)
        app.typeKey(.escape, modifierFlags: [])
        XCTAssertTrue(sync.waitForNonExistence(timeout: 5), app.debugDescription)

        tabToControl("Previous month", in: app)
        XCTAssertTrue(app.helpTags["Previous month"].waitForExistence(timeout: 5), app.debugDescription)
        app.typeKey(.tab, modifierFlags: [])
        XCTAssertTrue(app.helpTags["Next month"].waitForExistence(timeout: 5), app.debugDescription)
        XCTAssertFalse(app.helpTags["Previous month"].exists)
    }

    func testTabLeavesTheTaskList() {
        let app = launchDemo()
        app.typeKey("2", modifierFlags: [.command, .option])
        XCTAssertTrue(text("Send the offer", in: app).waitForExistence(timeout: 5))
        tabToControl("Outline, ", in: app)
        for _ in 0..<3 { app.typeKey(.downArrow, modifierFlags: []) }
        app.typeKey(.tab, modifierFlags: [])
        tabToControl("Previous month", in: app)

        text("Tax return", in: app).click()
        let description = app.textViews["task-description"]
        XCTAssertTrue(description.waitForExistence(timeout: 5))
        let before = description.value as? String
        description.click()
        app.typeKey(.tab, modifierFlags: [])
        waitForFocus("task-label")
        XCTAssertEqual(description.value as? String, before)
    }

    func testCancelClearWithKeyboard() {
        let app = launchDemo(arguments: ["--narrow-window"])
        openImport(app)
        XCTAssertTrue(app.buttons["manage-clear-calendar"].firstMatch.waitForExistence(timeout: 10))
        for _ in 0..<45 {
            app.typeKey(.tab, modifierFlags: [])
            if controls().contains(where: { $0.hasFocus && $0.text.contains("manage-clear-calendar") }) {
                app.typeKey(.space, modifierFlags: [])
                XCTAssertTrue(app.buttons["manage-confirm"].waitForExistence(timeout: 5))
                app.typeKey(.escape, modifierFlags: [])
                XCTAssertTrue(app.sheets.firstMatch.waitForNonExistence(timeout: 5))
                XCTAssertTrue(text("3 events", in: app).waitForExistence(timeout: 10))
                return
            }
        }
        XCTFail("Could not reach Clear events with Tab")
    }

    func testFirstImportEntryUsesKeyboardAndStaysClosed() {
        let app = launchDemo(arguments: ["--narrow-window"])
        openEmptyCalendar(app)
        let entry = app.buttons["first-import-entry"]
        XCTAssertFalse(controls().contains { $0.hasFocus && $0.text.contains("first-import-") })
        for _ in 0..<90 {
            app.typeKey(.tab, modifierFlags: [])
            if controls().contains(where: { $0.hasFocus && $0.text.contains("first-import-entry") }) {
                app.typeKey(.space, modifierFlags: [])
                break
            }
        }
        let source = app.buttons["first-import-files"]
        XCTAssertTrue(source.wait(for: \.isEnabled, toEqual: true, timeout: 10))
        waitForFocus("first-import-files")
        app.typeKey(.space, modifierFlags: [])
        XCTAssertTrue(app.buttons["import-files-calendar"].waitForExistence(timeout: 10))
        XCTAssertFalse(app.buttons["manage-clear-calendar"].firstMatch.exists)
        XCTAssertFalse(app.buttons["import-files-notes"].exists)
        app.typeKey(.escape, modifierFlags: [])
        XCTAssertTrue(app.buttons["first-import-close"].waitForNonExistence(timeout: 5))
        XCTAssertFalse(entry.exists)
        XCTAssertTrue(app.buttons["Today"].isHittable)
    }

    func testImportGuideKeyboardFocus() {
        let app = launchDemo(arguments: ["--narrow-window"])
        openImport(app)
        func focused(_ id: String) -> Bool {
            controls().contains { $0.hasFocus && $0.text.contains(id) }
        }
        for _ in 0..<45 {
            app.typeKey(.tab, modifierFlags: [])
            if focused("import-guide") { break }
        }
        guard focused("import-guide") else { return XCTFail("Could not reach the import guide with Tab") }
        app.typeKey(.space, modifierFlags: [])
        XCTAssertTrue(app.buttons["guide-later"].waitForExistence(timeout: 5))
        waitForFocus("From a file")
        app.typeKey(.tab, modifierFlags: [])
        waitForFocus("On my Android phone")
        app.typeKey(.space, modifierFlags: [])
        XCTAssertTrue(app.buttons["guide-back"].waitForExistence(timeout: 5))
        waitForFocus("guide-install")
        app.typeKey(.tab, modifierFlags: [])
        waitForFocus("guide-back")
        app.typeKey(.space, modifierFlags: [])
        XCTAssertTrue(app.buttons["From a file"].waitForExistence(timeout: 5))
        waitForFocus("From a file")
        app.typeKey(.space, modifierFlags: [])
        let help = app.buttons["guide-export-help"]
        XCTAssertTrue(help.waitForExistence(timeout: 5))
        waitForFocus("guide-export-help")
        app.typeKey(.space, modifierFlags: [])
        let directions = app.staticTexts.matching(NSPredicate(
            format: "value CONTAINS %@ OR label CONTAINS %@", "In Google Calendar", "In Google Calendar")).firstMatch
        XCTAssertTrue(directions.waitForExistence(timeout: 5))
        app.typeKey(.space, modifierFlags: [])
        XCTAssertTrue(directions.waitForNonExistence(timeout: 5))
        app.typeKey(.escape, modifierFlags: [])
        assertImportHeading(app)
        waitForFocus("import-guide")
    }

    func testChooseImportFilesWithKeyboard() {
        let app = launchDemo(arguments: ["--narrow-window"])
        openImport(app)
        XCTAssertTrue(app.buttons["import-files-calendar"].waitForExistence(timeout: 10))
        for _ in 0..<45 {
            app.typeKey(.tab, modifierFlags: [])
            if controls().contains(where: { $0.hasFocus && $0.text.contains("import-files-calendar") }) {
                app.typeKey(.space, modifierFlags: [])
                XCTAssertTrue(app.sheets.firstMatch.waitForExistence(timeout: 10))
                app.typeKey(.escape, modifierFlags: [])
                XCTAssertTrue(app.sheets.firstMatch.waitForNonExistence(timeout: 10))
                XCTAssertTrue(app.buttons["settings-back"].isEnabled)
                return
            }
        }
        XCTFail("Could not reach the calendar file picker with Tab")
    }

    func testConnectedCalendarsKeyboardNavigation() {
        let app = launchDemo(arguments: ["--narrow-window"])
        changeAccount(to: "connected", in: app)
        let status = app.checkBoxes["provider-visibility"]
        XCTAssertTrue(status.waitForExistence(timeout: 5))
        app.typeKey("f", modifierFlags: .command)
        waitForFocus("search")
        app.typeKey(.escape, modifierFlags: [])
        waitForFocus("calendar-search-button")
        app.typeKey(.space, modifierFlags: [])
        waitForFocus("search")
        app.buttons["close-calendar-search"].click()
        waitForFocus("calendar-search-button")
        tabToControl("provider-visibility", in: app)
        waitForFocus("provider-visibility")
        app.typeKey(.space, modifierFlags: [])
        XCTAssertEqual(status.value as? Int, 0)
        app.typeKey(.space, modifierFlags: [])
        XCTAssertEqual(status.value as? Int, 1)
        openImport(app)
        XCTAssertTrue(text("Studio", in: app).waitForExistence(timeout: 5))
        var reachedManage = false
        for _ in 0..<45 {
            app.typeKey(.tab, modifierFlags: [])
            let focused = controls().filter(\.hasFocus)
            if focused.contains(where: { $0.text.contains("connections-manage") }) { reachedManage = true }
            if reachedManage && focused.contains(where: { $0.text.contains("connections-refresh") }) {
                app.typeKey(.space, modifierFlags: [])
                XCTAssertTrue(text("Refreshed", in: app).waitForExistence(timeout: 5))
                XCTAssertTrue(text("Studio", in: app).exists)
                XCTAssertEqual(app.state, .runningForeground)
                return
            }
        }
        XCTFail("Could not reach calendar management and refresh with Tab")
    }

    func testCalendarsInTheSidebar() {
        let app = launchDemo()
        let personal = app.checkBoxes["Personal"]
        XCTAssertTrue(personal.waitForExistence(timeout: 5), app.debugDescription)
        var tries = 0
        while !controls().contains(where: { $0.hasFocus && $0.text.contains("label: 'Personal'") }), tries < 60 {
            app.typeKey(.tab, modifierFlags: [])
            tries += 1
        }
        app.typeKey(.space, modifierFlags: [])
        wait(for: [expectation(for: NSPredicate(format: "value == 0"), evaluatedWith: personal)], timeout: 5)
    }

    /// The arrows go from day to day, and Return opens the calendar there.
    func testSmallCalendar() {
        let app = launchDemo()
        let title = pageTitle(app)
        // Reach the grid through its month controls, independent of the window's initial focus.
        for _ in 0..<60 {
            if controls().contains(where: { $0.hasFocus && $0.text.contains("label: 'Next month'") }) { break }
            app.typeKey(.tab, modifierFlags: [])
        }
        app.typeKey(.space, modifierFlags: [])
        XCTAssertNotEqual(pageTitle(app), title)
        let nextMonth = pageTitle(app)
        // From the first of that month to the last week of the one before.
        app.typeKey(.tab, modifierFlags: [])
        app.typeKey(.leftArrow, modifierFlags: [])
        XCTAssertEqual(pageTitle(app), nextMonth)
        app.typeKey(.return, modifierFlags: [])
        XCTAssertEqual(pageTitle(app), title)
    }

    func testZoneKeyboardNeverSavesOrClosesTheEvent() {
        let app = launchDemo(zone: "Europe/Helsinki", arguments: ["--narrow-window"])
        create("Travel meeting", in: app)
        let zone = app.buttons["event-zone"]
        XCTAssertEqual(zone.value as? String, "Europe/Helsinki")
        for _ in 0..<45 {
            app.typeKey(.tab, modifierFlags: [])
            if controls().contains(where: { $0.hasFocus && $0.text.contains("event-zone") }) { break }
        }
        waitForFocus("event-zone")
        XCTAssertTrue(app.sheets.firstMatch.scrollViews.firstMatch.frame.contains(zone.frame))
        app.typeKey(.space, modifierFlags: [])
        let search = app.textFields["event-zone-search"]
        XCTAssertTrue(search.waitForExistence(timeout: 5))
        search.typeText("Tokyo")
        app.typeKey(.escape, modifierFlags: [])
        XCTAssertTrue(search.waitForNonExistence(timeout: 5))
        XCTAssertEqual(zone.value as? String, "Europe/Helsinki")
        XCTAssertTrue(controls().contains { $0.hasFocus && $0.text.contains("event-zone") })
        app.typeKey(.space, modifierFlags: [])
        XCTAssertTrue(search.waitForExistence(timeout: 5))
        search.typeText("Berlin")
        XCTAssertTrue(app.buttons["Europe/Berlin"].waitForExistence(timeout: 5))
        app.typeKey(.return, modifierFlags: [])
        XCTAssertTrue(search.waitForNonExistence(timeout: 5))
        XCTAssertEqual(zone.value as? String, "Europe/Berlin")
        XCTAssertEqual(titleField(app).value as? String, "Travel meeting")
        app.typeKey(.escape, modifierFlags: [])
        XCTAssertTrue(titleField(app).waitForNonExistence(timeout: 5))
        XCTAssertFalse(event("Travel meeting", in: app).exists)
    }

    func testReminderKeyboard() {
        let app = launchDemo(arguments: ["--narrow-window"])
        create("Concert", in: app)
        func press(_ id: String) {
            for _ in 0..<45 {
                app.typeKey(.tab, modifierFlags: [])
                if controls().contains(where: { $0.hasFocus && $0.text.contains(id) }) {
                    app.typeKey(.space, modifierFlags: [])
                    return
                }
            }
            XCTFail("Could not reach " + id + " with Tab")
        }
        press("add-reminder")
        let second = app.popUpButtons["event-reminder-2"]
        XCTAssertTrue(second.waitForExistence(timeout: 5))
        press("remove-reminder-2")
        XCTAssertTrue(second.waitForNonExistence(timeout: 5))
        XCTAssertEqual(app.popUpButtons["event-reminder"].value as? String, "15 minutes before")
        app.typeKey(.escape, modifierFlags: [])
        XCTAssertTrue(titleField(app).waitForNonExistence(timeout: 5))
    }

    func testEventLabelSuggestionsUseArrowsWithoutSavingOrClosing() {
        let app = launchDemo(arguments: ["--narrow-window"])
        create("Label meeting", in: app)
        let field = app.textFields["label"]
        field.click()
        let friends = app.buttons["label-suggestion-Friends"]
        let money = app.buttons["label-suggestion-Money"]
        let home = app.buttons["label-suggestion-Zuhause"]
        XCTAssertTrue(friends.waitForExistence(timeout: 5))
        XCTAssertTrue(friends.isSelected)
        app.typeKey(.upArrow, modifierFlags: [])
        XCTAssertTrue(home.isSelected)
        app.typeKey(.downArrow, modifierFlags: [])
        XCTAssertTrue(friends.isSelected)
        app.typeKey(.downArrow, modifierFlags: [])
        XCTAssertTrue(money.isSelected)
        app.typeKey(.return, modifierFlags: [])
        XCTAssertTrue(app.buttons["Remove Money"].waitForExistence(timeout: 5))
        XCTAssertFalse(friends.exists)
        type("rie", into: field)
        XCTAssertTrue(friends.waitForExistence(timeout: 5))
        XCTAssertFalse(money.exists)
        app.typeKey(.escape, modifierFlags: [])
        XCTAssertTrue(friends.waitForNonExistence(timeout: 5))
        XCTAssertEqual(field.value as? String, "rie")
        app.typeKey(.return, modifierFlags: [])
        XCTAssertTrue(app.buttons["Remove rie"].waitForExistence(timeout: 5))
        XCTAssertEqual(titleField(app).value as? String, "Label meeting")
        app.typeKey(.escape, modifierFlags: [])
        XCTAssertTrue(titleField(app).waitForNonExistence(timeout: 5))
    }

    func testCompactTaskMoveByKeyboard() {
        let app = launchDemo(arguments: ["--narrow-window"])
        app.typeKey("2", modifierFlags: [.command, .option])
        XCTAssertTrue(text("Tax return", in: app).waitForExistence(timeout: 5))
        openTask("Tax return", in: app)
        let work = app.buttons["task-list-work-tasks"]
        XCTAssertTrue(work.waitForExistence(timeout: 5))
        replaceTitle("Keep this draft", in: app)
        for _ in 0..<40 {
            if controls().contains(where: { $0.hasFocus && $0.text.contains("task-list-work-tasks") }) { break }
            app.typeKey(.tab, modifierFlags: [])
        }
        waitForFocus("task-list-work-tasks")
        app.typeKey(.space, modifierFlags: [])
        XCTAssertTrue(app.staticTexts["task-move-summary"].waitForExistence(timeout: 5))
        XCTAssertTrue(work.isSelected)
        XCTAssertEqual(titleField(app).value as? String, "Keep this draft")
        XCTAssertFalse(app.sheets.buttons["Delete"].firstMatch.isEnabled)
        XCTAssertTrue(app.sheets.buttons["Save"].firstMatch.isHittable)
        XCTAssertTrue(app.sheets.buttons["Cancel"].firstMatch.isHittable)
        app.typeKey(.escape, modifierFlags: [])
        XCTAssertTrue(titleField(app).waitForNonExistence(timeout: 5))
        openTask("Tax return", in: app)
        let source = app.buttons["task-list-tasks"]
        XCTAssertTrue(source.waitForExistence(timeout: 5))
        XCTAssertTrue(source.isSelected)
    }

    func testLabelColorPickerKeyboard() {
        let app = launchDemo()
        app.typeKey("2", modifierFlags: [.command, .option])
        XCTAssertTrue(text("Tax return", in: app).waitForExistence(timeout: 5))
        openTask("Tax return", in: app)
        type("Unfinished edit", into: titleField(app))
        XCTAssertTrue(app.buttons["Save"].isEnabled)
        XCTAssertTrue(app.buttons["Change color for Money"].waitForExistence(timeout: 5))
        var path: [String] = []
        for _ in 0..<40 {
            app.typeKey(.tab, modifierFlags: [])
            // Use a fresh accessibility tree after each Tab, as in the other keyboard walks.
            let focused = controls().filter(\.hasFocus)
            path += focused.map(\.text)
            if focused.contains(where: { $0.text.contains("Change color for Money") }) {
                app.typeKey(.space, modifierFlags: [])
                let hex = app.textFields["label-color-hex"]
                XCTAssertTrue(hex.waitForExistence(timeout: 5))
                hex.typeKey("a", modifierFlags: .command)
                hex.typeText("#bad")
                XCTAssertFalse(app.buttons["label-color-apply"].isEnabled)
                app.typeKey(.return, modifierFlags: [])
                XCTAssertEqual(hex.value as? String, "#bad")
                XCTAssertFalse(app.buttons["label-color-apply"].isEnabled)
                app.typeKey(.escape, modifierFlags: [])
                XCTAssertTrue(hex.waitForNonExistence(timeout: 5))
                XCTAssertEqual(titleField(app).value as? String, "Unfinished edit")
                XCTAssertTrue(app.buttons["Save"].wait(for: \.isEnabled, toEqual: true, timeout: 5))
                checkLabelColor("#10b981", text: "#ffffff", for: "Money", in: app)
                return
            }
        }
        XCTFail("Could not reach the label color picker with Tab. Focus visited \(path)")
    }

    func testEditors() throws {
        let app = launchDemo()
        var problems: [String] = []
        for (key, place) in [("1", "event editor"), ("2", "task editor"), ("3", "contact editor")] {
            app.typeKey(key, modifierFlags: [.command, .option])
            app.typeKey("n", modifierFlags: .command)
            XCTAssertTrue(titleField(app).waitForExistence(timeout: 5), app.debugDescription)
            problems += try look(through: place, of: app)
            // The Tab walk can finish just as suggestions are disappearing on blur.
            // Exercise Escape with the label field focused in every editor.
            let label = "identifier: 'label'"
            revealEditorControl(app.textFields["label"], in: app)
            tabToControl(label, in: app)
            let suggestions = app.buttons.matching(NSPredicate(format: "identifier BEGINSWITH 'label-suggestion-'")).firstMatch
            XCTAssertTrue(suggestions.waitForExistence(timeout: 5), place)
            app.typeKey(.escape, modifierFlags: [])
            XCTAssertTrue(suggestions.waitForNonExistence(timeout: 5), place)
            XCTAssertTrue(titleField(app).exists, place)
            waitForFocus(label)
            app.typeKey(.escape, modifierFlags: [])
            XCTAssertTrue(titleField(app).waitForNonExistence(timeout: 5), app.debugDescription)
        }
        XCTAssertEqual(problems, [])
    }

    func testOwnServerSignupByKeyboard() {
        let app = launchDemo(arguments: ["--narrow-window"])
        signOut(app)
        let own = app.buttons["Own server"]
        XCTAssertTrue(own.waitForExistence(timeout: 5))
        own.click()
        waitForFocus("server")
        app.typeKey(.tab, modifierFlags: .shift)
        waitForFocus("signup-own")
        app.typeKey(.space, modifierFlags: [])
        waitForFocus("signup-server")
        for field in ["email", "confirmEmail", "password", "confirmPassword"] {
            app.typeKey(.tab, modifierFlags: [])
            waitForFocus("signup-" + field)
        }
        XCTAssertFalse(app.buttons["signup-create"].isEnabled)
        app.typeKey(.escape, modifierFlags: [])
        waitForFocus("signup-own")
        XCTAssertFalse(app.buttons["signup-create"].exists)
    }

    func testSignIn() throws {
        let app = launchDemo()
        signOut(app)
        XCTAssertTrue(app.textFields["username"].waitForExistence(timeout: 5), app.debugDescription)
        XCTAssertTrue(text("Test build. Use a test account.", in: app).exists, app.debugDescription)
        XCTAssertEqual(try look(through: "sign-in", of: app), [])
    }

    private func look(through place: String, of app: XCUIApplication) throws -> [String] {
        var problems: [String] = []
        // Not the contrast: it also reports the system's own text colors and what a sheet dims.
        try app.performAccessibilityAudit(for: .all.subtracting(.contrast)) { issue in
            let element = issue.element?.description ?? ""
            if !self.isOfTheSystem(issue.auditType, element) {
                problems.append("\(place): \(issue.detailedDescription) \(element)")
            }
            // All of them at once, not only the first.
            return true
        }
        return problems + missedByTab(in: place, of: app)
    }

    /// What AppKit and SwiftUI put around the app's own elements, and controls of theirs.
    private func isOfTheSystem(_ type: XCUIAccessibilityAuditType, _ element: String) -> Bool {
        if element == "TouchBar" || element.contains("emoji & symbols") { return true }
        if type == .action { return ["PopUpButton", "CheckBox"].contains { element.hasSuffix($0) } }
        return ["", "Group", "Other"].contains(element)
    }

    private struct Control {
        /// Where it is in the tree. The frame changes when the editor scrolls.
        let path: [Int]
        let kind: String
        let text: String
        let hasFocus: Bool

        var identity: String { text.replacingOccurrences(of: ", Keyboard Focused", with: "") }
    }

    // A date and time can take six Tabs while exposing one DatePicker in the tree.
    private func tabLimit(_ controls: [Control]) -> Int {
        controls.count + 5 * controls.filter { $0.kind == "DatePicker" }.count + 10
    }

    private func tabToControl(_ id: String, in app: XCUIApplication) {
        var path: [String] = []
        for _ in 0..<tabLimit(controls()) {
            var focused = responders()
            if focused.isEmpty { focused = responders() }
            if focused.contains(where: { $0.contains(id) }) { return }
            path += focused
            app.typeKey(.tab, modifierFlags: [])
        }
        waitForFocus(id, path: path)
    }

    private func missedByTab(in place: String, of app: XCUIApplication) -> [String] {
        let all = controls()
        XCTAssertFalse(all.isEmpty, app.debugDescription)
        var reached: Set<[Int]> = []
        var way: [String] = []
        var first: Set<[Int]>?
        for _ in 0..<tabLimit(all) {
            app.typeKey(.tab, modifierFlags: [])
            var snapshot = controls()
            // AppKit sometimes reports the transition between two responders.
            if !snapshot.contains(where: \.hasFocus) { snapshot = controls() }
            let focused = snapshot.filter(\.hasFocus)
            // Label suggestions can shift every following sibling. Match the same
            // control in the original sheet, keeping duplicate fields distinct.
            let here = Set(focused.compactMap { control -> [Int]? in
                guard place.hasSuffix(" editor") else { return control.path }
                let peers = snapshot.filter { $0.identity == control.identity }
                let original = all.filter { $0.identity == control.identity }
                guard peers.count == original.count,
                      let index = peers.firstIndex(where: { $0.path == control.path }) else { return nil }
                return original[index].path
            })
            if here.isEmpty { continue }
            if here == first && reached.count > here.count { break }
            first = first ?? here
            reached.formUnion(here)
            way += focused.map(\.text)
        }
        let missed = all.filter { !isReached($0, reached) }.map { "\(place): not reached: \($0.text)" }
        return missed.isEmpty ? [] : missed + ["\(place): the way was: " + way.joined(separator: " → ")]
    }

    private func isReached(_ control: Control, _ reached: Set<[Int]>) -> Bool {
        let path = control.path
        return reached.contains { other in
            // Itself, or a part of it, as the day in a date.
            other.starts(with: path)
                // The arrow keys go from one to the other.
                || control.kind == "RadioButton" && other.dropLast() == path.dropLast()
                // A date and its arrows are one control.
                || control.kind == "Stepper" && path.starts(with: other)
        }
    }

    /// What is on and should take the focus, in the sheet that is open or else in the window. Only
    /// the description of the whole tree says what has the focus.
    ///
    /// Without the toolbar, which macOS leaves out of the Tab key's way: the menus have all of it. In a
    /// list the arrow keys, Return and Space do what the controls in the rows do.
    private func controls() -> [Control] {
        let kinds: Set = ["Button", "CheckBox", "ComboBox", "DatePicker", "Link", "MenuButton", "Outline",
                          "PopUpButton", "RadioButton", "SearchField", "SecureTextField", "Stepper", "Switch",
                          "Table", "TextField", "TextView"]
        let line = /^( +)(\w+)(?: \(Main\))?, 0x[0-9a-f]+, \{\{.*?\}\}(.*)$/
        var path: [Int] = []
        var around: [String] = []
        var found: [Control] = []
        var isInSheet = false
        // Another object, because this one may answer with what it has seen before.
        for text in XCUIApplication().debugDescription.split(separator: "\n") {
            guard let match = text.wholeMatch(of: line) else { continue }
            let level = match.1.count / 2 - 2
            guard level >= 0, level <= path.count else { continue }
            let index = level < path.count ? path[level] + 1 : 0
            path = Array(path.prefix(level)) + [index]
            let kind = String(match.2)
            around = Array(around.prefix(level)) + [kind]
            if kind == "Sheet" && !isInSheet {
                isInSheet = true
                found = []
            }
            let outside = around.dropLast()
            // The days of the small calendar are one stop. testSmallCalendar goes through them.
            guard kinds.contains(kind), !match.3.contains("identifier: 'day'"), !match.3.hasSuffix(", Disabled"), !match.3.contains("'_XCUI:"),
                  around[0] == "Window", !isInSheet || outside.contains("Sheet"),
                  outside.allSatisfy({ !["Toolbar", "Outline", "Table"].contains($0) }) else { continue }
            found.append(Control(path: path, kind: kind, text: kind + match.3,
                                 hasFocus: match.3.contains("Keyboard Focused")))
        }
        return found
    }
}

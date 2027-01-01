// SPDX-License-Identifier: AGPL-3.0-only
import XCTest

/// Runs the app on the core's made-up account. The app reads again only when the core's listener
/// tells it to, so every check for a changed event, calendar or session also covers the listener.
final class CalendarTests: AppTestCase {
    func testEnglishNavigationKeepsBritishRegionWithGermanSystemLanguage() {
        continueAfterFailure = false
        let app = XCUIApplication()
        app.launchEnvironment["SILENTSUITE_DEMO_NOW"] = "2026-12-24T10:05"
        app.launchArguments = ["--demo", "-AppleLanguages", "(de)", "-AppleLocale", "de_GB"]
        app.launch()
        XCTAssertTrue(app.buttons["Month"].waitForExistence(timeout: 30))
        XCTAssertTrue(app.buttons["Today"].exists)
        XCTAssertTrue(app.menuBars.menuBarItems["Account"].exists)
        app.buttons["Month"].click()
        let today = app.descendants(matching: .any)["month-today"].firstMatch
        XCTAssertTrue(today.waitForExistence(timeout: 5))
        XCTAssertTrue(pageTitle(app).contains("December"), pageTitle(app))
        let spoken = today.label + " " + (today.value as? String ?? "")
        XCTAssertTrue(spoken.contains("Thursday"), spoken)
        XCTAssertTrue(spoken.contains("24 December"), spoken)
    }

    func testNarrowMonthToAgendaByKeyboard() {
        let app = launchDemo(arguments: ["--narrow-window"])
        XCTAssertLessThan(app.windows.firstMatch.frame.width, 900)
        assertFullMonthRow(app)
        screenshot(app, "month-narrow")
        app.typeKey("3", modifierFlags: .command)
        XCTAssertTrue(app.buttons["Agenda"].waitForExistence(timeout: 5))
        app.buttons["Month"].click()
        XCTAssertTrue(app.descendants(matching: .any)["month-today"].firstMatch.waitForExistence(timeout: 5))
        assertFullMonthRow(app)
    }

    func testSixWeekMonthFitsAndOverflowOpensTheWeek() {
        continueAfterFailure = false
        let app = XCUIApplication()
        // August begins on Saturday. Lisbon, Late train and Stand-up share Friday the 14th.
        app.launchEnvironment["SILENTSUITE_DEMO_NOW"] = "2026-08-14T10:05"
        app.launchEnvironment["SILENTSUITE_DEMO_ZONE"] = "Europe/Berlin"
        app.launchArguments = ["--demo", "--narrow-window"]
        app.launch()
        XCTAssertTrue(app.buttons["Month"].waitForExistence(timeout: 30))
        if app.buttons["Collapse sidebar"].exists { app.buttons["Collapse sidebar"].click() }
        app.buttons["Month"].click()
        // With search in the toolbar a full-height window fits all three events.
        let edge = app.windows.firstMatch.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 1))
        edge.click(forDuration: 0.2, thenDragTo: edge.withOffset(CGVector(dx: 0, dy: -75)))
        let more = app.buttons["month-more"].firstMatch
        XCTAssertTrue(more.waitForExistence(timeout: 5))
        XCTAssertEqual(more.label, "Show week, 1 more event")
        let today = app.descendants(matching: .any)["month-today"].firstMatch.frame
        XCTAssertLessThan(today.maxX, more.frame.minX, app.debugDescription.split(separator: "\n")
            .filter { $0.contains("month-today") || $0.contains("month-more") }
            .joined(separator: "\n"))
        let train = event("Late train", in: app).frame
        XCTAssertLessThan(more.frame.maxY, train.minY)
        XCTAssertLessThanOrEqual(train.minX, more.frame.midX)
        XCTAssertGreaterThanOrEqual(train.maxX, more.frame.midX)
        let dates = app.descendants(matching: .any).matching(NSPredicate(
            format: "identifier IN %@", ["month-day", "month-today"])).allElementsBoundByIndex
        XCTAssertEqual(dates.count, 42)
        let window = app.windows.firstMatch.frame
        XCTAssertTrue(dates.allSatisfy { !$0.frame.isEmpty && window.contains($0.frame) })
        screenshot(app, "month-six-weeks")
        more.click()
        XCTAssertTrue(app.descendants(matching: .any)["week-today"].firstMatch.waitForExistence(timeout: 5))
        for title in ["Lisbon", "Late train", "Stand-up"] {
            XCTAssertTrue(event(title, in: app).waitForExistence(timeout: 5), title)
        }
    }

    func testMonthYearPicker() {
        continueAfterFailure = false
        let app = XCUIApplication()
        app.launchEnvironment["SILENTSUITE_DEMO_NOW"] = "2026-12-24T10:05"
        app.launchArguments = ["--demo", "--narrow-window"]
        app.launch()
        let title = app.buttons["page-title"]
        XCTAssertTrue(title.waitForExistence(timeout: 30))
        func assertFirstDay(_ month: String) {
            let headings = app.descendants(matching: .any).matching(identifier: "week-day").allElementsBoundByIndex
            let dates = headings.map { $0.label + " " + ($0.value as? String ?? "") }
            XCTAssertTrue(dates.contains { $0.contains(month + " 1, 2027") || $0.contains(" 1 " + month + " 2027") },
                          dates.joined(separator: ", "))
        }
        let initial = pageTitle(app)
        let march = app.buttons["calendar-month-3"]
        title.click()
        XCTAssertTrue(march.waitForExistence(timeout: 5))
        app.typeKey(.escape, modifierFlags: [])
        XCTAssertTrue(march.waitForNonExistence(timeout: 5))
        XCTAssertEqual(pageTitle(app), initial)

        // Space reopens the picker only if Escape returned focus to the date title.
        app.typeKey(.space, modifierFlags: [])
        XCTAssertTrue(march.waitForExistence(timeout: 5))
        app.descendants(matching: .any)["calendar-year"].firstMatch.click()
        let year = app.menuItems["2027"].firstMatch
        XCTAssertTrue(year.waitForExistence(timeout: 5))
        year.click()
        XCTAssertTrue(pageTitle(app).contains("2027"), pageTitle(app))
        assertFirstDay("December")
        XCTAssertTrue(march.isHittable)
        march.click()
        XCTAssertTrue(march.waitForNonExistence(timeout: 5))
        XCTAssertTrue(pageTitle(app).contains("March"), pageTitle(app))
        XCTAssertTrue(pageTitle(app).contains("2027"), pageTitle(app))
        assertFirstDay("March")
        XCTAssertTrue(app.staticTexts["week-number"].exists)
        app.typeKey(.space, modifierFlags: [])
        XCTAssertTrue(march.waitForExistence(timeout: 5))
        app.typeKey(.escape, modifierFlags: [])
        app.buttons["Month"].click()
        XCTAssertEqual(pageTitle(app), "March 2027")
        app.buttons["Today"].click()
        XCTAssertEqual(pageTitle(app), "December 2026")
    }

    func testWeekNavigationAndSlot() {
        continueAfterFailure = false
        let app = XCUIApplication()
        app.launchEnvironment["SILENTSUITE_DEMO_NOW"] = "2026-12-24T10:05"
        app.launchEnvironment["SILENTSUITE_DEMO_ZONE"] = "Europe/Berlin"
        app.launchArguments = ["--demo"]
        app.launch()
        let badge = app.staticTexts["week-number"]
        XCTAssertTrue(badge.waitForExistence(timeout: 30), app.debugDescription)
        let title = pageTitle(app)
        app.buttons["Next"].click()
        XCTAssertNotEqual(pageTitle(app), title)
        app.buttons["Previous"].click()
        XCTAssertEqual(pageTitle(app), title)
        app.buttons["Month"].click()
        XCTAssertTrue(badge.waitForNonExistence(timeout: 5))
        let day = app.descendants(matching: .any)["month-today"].firstMatch
        XCTAssertTrue(day.waitForExistence(timeout: 5), app.debugDescription)
        day.click()
        XCTAssertTrue(badge.waitForExistence(timeout: 5))
        XCTAssertEqual(pageTitle(app), title)
        let heading = app.descendants(matching: .any)["week-today"].firstMatch
        XCTAssertTrue(heading.waitForExistence(timeout: 5), app.debugDescription)
        // Noon is two and a half hours below the 9:30 meeting at the default window height.
        let meeting = event("Stand-up", in: app)
        XCTAssertTrue(meeting.waitForExistence(timeout: 5))
        let slot = meeting.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0))
            .withOffset(CGVector(dx: heading.frame.midX - meeting.frame.midX, dy: 120))
        slot.click()
        XCTAssertTrue(titleField(app).waitForExistence(timeout: 5), app.debugDescription)
        replaceTitle("Grid appointment", in: app)
        save(in: app)
        let saved = event("Grid appointment", in: app)
        XCTAssertTrue(saved.waitForExistence(timeout: 5))
        XCTAssertTrue(saved.label.contains("12:00"), saved.label)
        XCTAssertEqual(saved.frame.height, 48, accuracy: 2)

        // Drag upward from 11:30 to 10:00. Releasing opens an unsaved draft.
        let bottom = slot.withOffset(CGVector(dx: 0, dy: -24))
        bottom.click(forDuration: 0.2, thenDragTo: slot.withOffset(CGVector(dx: 0, dy: -96)))
        XCTAssertTrue(titleField(app).waitForExistence(timeout: 5), app.debugDescription)
        replaceTitle("Drawn appointment", in: app)
        save(in: app)
        let drawn = event("Drawn appointment", in: app)
        XCTAssertTrue(drawn.waitForExistence(timeout: 5))
        XCTAssertTrue(drawn.label.contains("10:00"), drawn.label)
        XCTAssertEqual(drawn.frame.height, 72, accuracy: 2)
    }

    func testMoveWholeSeriesBetweenCalendars() {
        let app = launchDemo(arguments: ["--narrow-window"])
        let before = buttons("Stand-up", in: app).count
        XCTAssertGreaterThan(before, 1)
        event("Stand-up", in: app).click()
        let personal = app.buttons["event-calendar-personal"]
        XCTAssertTrue(personal.waitForExistence(timeout: 10))
        XCTAssertFalse(app.buttons["event-calendar-holidays"].exists)
        XCTAssertTrue(app.buttons["event-calendar-work"].isSelected)
        clickEditorControl(personal, in: app)
        XCTAssertFalse(app.buttons["Delete"].firstMatch.isEnabled)
        replaceTitle("Team check-in", in: app)
        app.typeKey(.return, modifierFlags: [])
        let move = app.windows.buttons["confirm-event-move"].firstMatch
        XCTAssertTrue(move.waitForExistence(timeout: 5), app.debugDescription)
        XCTAssertEqual(move.label, "Move all events")
        XCTAssertFalse(app.buttons["Only This Event"].exists)
        XCTAssertFalse(app.buttons["This and all future events"].exists)
        XCTAssertTrue(text("Events changed on their own stay as they are.", in: app).exists)
        screenshot(app, "move-series")
        app.typeKey(.escape, modifierFlags: [])
        XCTAssertTrue(move.waitForNonExistence(timeout: 5))
        XCTAssertEqual(titleField(app).value as? String, "Team check-in")
        XCTAssertTrue(personal.isSelected)
        app.buttons["Save"].click()
        choose("confirm-event-move", in: app)
        let saved = event("Team check-in", in: app)
        XCTAssertTrue(saved.waitForExistence(timeout: 10))
        XCTAssertFalse(event("Stand-up", in: app).exists)
        XCTAssertEqual(buttons("Team check-in", in: app).count, before)
        XCTAssertTrue(buttons("Team check-in", in: app).allElementsBoundByIndex.allSatisfy {
            $0.label.contains("Personal")
        })
        saved.click()
        XCTAssertTrue(personal.waitForExistence(timeout: 10))
        XCTAssertTrue(personal.isSelected)
    }

    func testRefusedMoveRetainsDraftAndCanKeepOriginalCalendar() {
        let app = launchDemo()
        event("Zahnarzt Müller", in: app).click()
        let work = app.buttons["event-calendar-work"]
        XCTAssertTrue(work.waitForExistence(timeout: 10))
        replaceTitle("refused", in: app)
        work.click()
        app.buttons["Save"].click()
        let move = app.windows.buttons["confirm-event-move"].firstMatch
        XCTAssertTrue(move.waitForExistence(timeout: 5))
        XCTAssertEqual(move.label, "Move event")
        move.click()
        waitForProblem(containing: "Sync and review both calendars", in: app)
        XCTAssertEqual(titleField(app).value as? String, "refused")
        XCTAssertEqual(app.textFields["location"].value as? String, "Hauptstraße 12")
        XCTAssertTrue(work.waitForExistence(timeout: 5))
        XCTAssertTrue(work.isSelected)
        app.buttons["event-calendar-personal"].click()
        replaceTitle("Still personal", in: app)
        save(in: app)
        let saved = event("Still personal", in: app)
        XCTAssertTrue(saved.waitForExistence(timeout: 5))
        XCTAssertTrue(saved.label.contains("Personal"), saved.label)
    }

    func testPendingMoveClosesWithAccountNotice() {
        let app = launchDemo()
        event("Zahnarzt Müller", in: app).click()
        let work = app.buttons["event-calendar-work"]
        XCTAssertTrue(work.waitForExistence(timeout: 10))
        work.click()
        replaceTitle("unconfirmed", in: app)
        app.buttons["Save"].click()
        choose("confirm-event-move", in: app)
        let notice = app.staticTexts["event-move-notice"]
        XCTAssertTrue(notice.waitForExistence(timeout: 5))
        XCTAssertTrue(text("The original stays. A copy may still arrive. Check both calendars after sync. Don’t repeat the move.", in: app).exists)
        XCTAssertTrue(app.buttons["Check Again"].waitForExistence(timeout: 5))
        app.buttons["Check Again"].click()
        XCTAssertTrue(app.buttons["Check Again"].waitForNonExistence(timeout: 10))
        XCTAssertTrue(notice.exists)
        changeAccount(to: "someone-else", in: app)
        XCTAssertFalse(notice.exists)
        event("Stand-up", in: app).click()
        XCTAssertTrue(titleField(app).waitForExistence(timeout: 5))
        XCTAssertFalse(app.buttons["event-calendar-personal"].exists)
        XCTAssertFalse(app.popUpButtons["calendar"].exists)
    }

    func testMoveOneWeeklyDayAndRetryCollisionAsSingleEvent() {
        continueAfterFailure = false
        let app = XCUIApplication()
        app.launchEnvironment["SILENTSUITE_DEMO_NOW"] = "2026-12-24T10:05"
        app.launchEnvironment["SILENTSUITE_DEMO_ZONE"] = "Europe/Berlin"
        app.launchArguments = ["--demo"]
        app.launch()

        let meetings = buttons("Stand-up", in: app)
        func meeting(_ day: String) -> XCUIElement {
            meetings.matching(NSPredicate(format: "label CONTAINS %@", day)).firstMatch
        }
        func drag(_ source: XCUIElement, to target: XCUIElement) {
            // The bottom six points of this 15-minute event resize it.
            let grip = source.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.2))
            let shift = CGVector(dx: target.frame.midX - source.frame.midX, dy: 0)
            grip.click(forDuration: 0.2, thenDragTo: grip.withOffset(shift))
            XCTAssertTrue(titleField(app).waitForExistence(timeout: 5), app.debugDescription)
        }

        let today = app.descendants(matching: .any)["week-today"].firstMatch
        XCTAssertTrue(meeting("Wednesday").waitForExistence(timeout: 30), app.debugDescription)
        XCTAssertTrue(today.exists)
        XCTAssertEqual(meetings.count, 3)
        drag(meeting("Wednesday"), to: today)
        app.buttons["Save"].click()
        choose("All Events", in: app)
        // Wait for the calendar listener, since the title is unchanged.
        XCTAssertTrue(meeting("Thursday").waitForExistence(timeout: 5), app.debugDescription)
        XCTAssertTrue(meeting("Thursday").label.contains("9:30"))
        XCTAssertFalse(meeting("Wednesday").exists)
        XCTAssertTrue(meeting("Monday").exists)
        XCTAssertTrue(meeting("Friday").exists)
        XCTAssertEqual(meetings.count, 3)

        drag(meeting("Thursday"), to: meeting("Friday"))
        replaceTitle("Extra meeting", in: app)
        app.buttons["Save"].click()
        let all = app.windows.buttons["All Events"].firstMatch
        XCTAssertTrue(all.waitForExistence(timeout: 5))
        all.click()
        waitForProblem(containing: "These events cannot all move to another day", in: app)
        XCTAssertEqual(titleField(app).value as? String, "Extra meeting")
        // Retry without editing the date. Both the draft and the original Friday must survive.
        app.buttons["Save"].click()
        choose("Only This Event", in: app)
        let extra = event("Extra meeting", in: app)
        XCTAssertTrue(extra.waitForExistence(timeout: 5), app.debugDescription)
        XCTAssertTrue(extra.label.contains("Friday"), extra.label)
        XCTAssertTrue(extra.label.contains("9:30"), extra.label)
        XCTAssertTrue(meeting("Friday").exists)
        XCTAssertFalse(meeting("Thursday").exists)
        XCTAssertEqual(meetings.count, 2)

        app.buttons["Next"].click()
        XCTAssertTrue(meeting("Thursday").waitForExistence(timeout: 5), app.debugDescription)
        XCTAssertTrue(meeting("Monday").exists)
        XCTAssertTrue(meeting("Friday").exists)
        XCTAssertFalse(meeting("Wednesday").exists)
        XCTAssertEqual(meetings.count, 3)
        XCTAssertFalse(extra.exists)
    }

    func testMoveAndResizeOneOccurrence() {
        continueAfterFailure = false
        let app = XCUIApplication()
        app.launchEnvironment["SILENTSUITE_DEMO_NOW"] = "2026-12-24T10:05"
        app.launchEnvironment["SILENTSUITE_DEMO_ZONE"] = "Europe/Helsinki"
        app.launchArguments = ["--demo"]
        app.launch()
        let meeting = event("Planning", in: app)
        XCTAssertTrue(meeting.waitForExistence(timeout: 30), app.debugDescription)
        XCTAssertTrue(meeting.label.contains("3:00"))
        let grip = meeting.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.2))
        grip.click(forDuration: 0.2, thenDragTo: grip.withOffset(CGVector(dx: 0, dy: -48)))
        XCTAssertTrue(titleField(app).waitForExistence(timeout: 5), app.debugDescription)
        XCTAssertEqual(app.buttons["event-zone"].value as? String, "Europe/Berlin")
        screenshot(app, "drag-in-event-zone")
        replaceTitle("Moved meeting", in: app)
        clickEditorControl(app.buttons["add-reminder"], in: app)
        pick("30 minutes before", from: "event-reminder", in: app)
        typeEditorLabel("Follow up", in: app)
        app.buttons["Save"].click()
        choose("Only This Event", in: app)
        let moved = event("Moved meeting", in: app)
        XCTAssertTrue(moved.waitForExistence(timeout: 5))
        XCTAssertTrue(moved.label.contains("2:00"), moved.label)
        XCTAssertEqual(moved.frame.height, 72, accuracy: 2)
        let edge = moved.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.96))
        edge.click(forDuration: 0.2, thenDragTo: edge.withOffset(CGVector(dx: 0, dy: -24)))
        XCTAssertTrue(titleField(app).waitForExistence(timeout: 5))
        XCTAssertTrue(app.buttons["Remove Follow up"].exists)
        XCTAssertEqual(app.popUpButtons["event-reminder"].value as? String, "30 minutes before")
        app.buttons["Save"].click()
        choose("Only This Event", in: app)
        XCTAssertEqual(moved.frame.height, 48, accuracy: 2)
        moved.click()
        XCTAssertTrue(app.buttons["Remove Follow up"].waitForExistence(timeout: 5))
        XCTAssertEqual(app.popUpButtons["event-reminder"].value as? String, "30 minutes before")
        app.typeKey(.escape, modifierFlags: [])
        XCTAssertTrue(titleField(app).waitForNonExistence(timeout: 5))
        app.typeKey(.rightArrow, modifierFlags: .command)
        app.typeKey(.rightArrow, modifierFlags: .command)
        XCTAssertTrue(meeting.waitForExistence(timeout: 5))
        XCTAssertTrue(meeting.label.contains("3:00"))
        app.menuBars.menuBarItems["View"].click()
        app.menuBars.menuItems["Agenda"].click()
        XCTAssertTrue(app.buttons["Agenda"].waitForExistence(timeout: 5))
        XCTAssertTrue(meeting.waitForExistence(timeout: 5))
        // macOS may expose the spoken description of a static row as its value.
        let description = [meeting.label, meeting.value as? String ?? ""].joined(separator: " ")
        XCTAssertTrue(description.contains("Room 2"), description)
        XCTAssertTrue(description.contains("Europe/Berlin"), description)
        XCTAssertTrue(description.contains("Repeats"), description)
        XCTAssertFalse(description.contains("Follow up"), description)
    }

    func testCalendarSearch() {
        let app = launchDemo()
        app.typeKey("2", modifierFlags: .command)
        app.typeKey(.rightArrow, modifierFlags: .command)
        app.typeKey(.rightArrow, modifierFlags: .command)
        let before = pageTitle(app)
        let search = app.textFields["search"]
        app.typeKey("f", modifierFlags: .command)
        XCTAssertTrue(search.waitForExistence(timeout: 5))
        app.typeText("muller")
        let results = app.buttons.matching(NSPredicate(format: "identifier == 'event-result'"))
        let match = results.firstMatch
        XCTAssertTrue(match.waitForExistence(timeout: 5), app.debugDescription)
        XCTAssertTrue(match.label.contains("Zahnarzt Müller"))
        app.checkBoxes["Personal"].click()
        XCTAssertTrue(text("No results", in: app).waitForExistence(timeout: 5))
        XCTAssertFalse(match.exists)
        app.checkBoxes["Personal"].click()
        XCTAssertTrue(match.waitForExistence(timeout: 5))
        match.click()
        XCTAssertTrue(titleField(app).waitForExistence(timeout: 5))
        XCTAssertEqual(titleField(app).value as? String, "Zahnarzt Müller")
        app.typeKey(.escape, modifierFlags: [])
        XCTAssertTrue(titleField(app).waitForNonExistence(timeout: 5))
        XCTAssertEqual(search.value as? String, "muller")
        type("Room 2", into: search)
        let planning = results.matching(NSPredicate(format: "label CONTAINS 'Planning'")).firstMatch
        XCTAssertTrue(planning.waitForExistence(timeout: 5), app.debugDescription)
        XCTAssertEqual(results.count, 1)
        app.typeKey(.escape, modifierFlags: [])
        XCTAssertTrue(match.waitForNonExistence(timeout: 5))
        XCTAssertTrue(search.waitForNonExistence(timeout: 5))
        XCTAssertNotEqual(pageTitle(app), before)
        app.buttons["calendar-search-button"].click()
        XCTAssertTrue(search.waitForExistence(timeout: 5))
        XCTAssertEqual(search.value as? String, "")
        type("Lisbon", into: search)
        XCTAssertTrue(match.waitForExistence(timeout: 5))
        app.buttons["close-calendar-search"].click()
        XCTAssertTrue(search.waitForNonExistence(timeout: 5))
        XCTAssertFalse(match.exists)
    }

    func testMonth() {
        let app = launchDemo()
        let title = pageTitle(app)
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
        XCTAssertNotEqual(pageTitle(app), title)
        app.typeKey("t", modifierFlags: .command)
        XCTAssertEqual(pageTitle(app), title)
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
        let zone = app.buttons["event-zone"]
        XCTAssertTrue(zone.waitForExistence(timeout: 5), app.debugDescription)
        XCTAssertEqual(zone.value as? String, "Europe/Berlin")
        XCTAssertTrue(text("Event time: Europe/Berlin. Calendar display: Europe/Helsinki.", in: app).exists)
        revealEditorControl(zone, in: app)
        // The fields show 2:00, the time in the event's own zone.
        screenshot(app, "editor-other-zone")
        // Saving another field must not move the event.
        replaceTitle("Workshop", in: app)
        app.buttons["Save"].click()
        choose("All Events", in: app)
        XCTAssertTrue(event("Workshop", in: app).waitForExistence(timeout: 5), app.debugDescription)
        XCTAssertTrue(event("Workshop", in: app).label.contains("3:00"), event("Workshop", in: app).label)
    }

    func testEventNeedsANonblankTitle() {
        let app = launchDemo()
        app.typeKey("n", modifierFlags: .command)
        XCTAssertTrue(titleField(app).waitForExistence(timeout: 5))
        let save = app.buttons["Save"]
        XCTAssertTrue(save.exists)
        XCTAssertFalse(save.isEnabled)
        replaceTitle("   ", in: app)
        XCTAssertFalse(save.isEnabled)
        replaceTitle("Picnic", in: app)
        XCTAssertTrue(save.isEnabled)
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

    func testReminderRowsSurviveSwitchingAndEditing() {
        let app = launchDemo()
        create("Concert", in: app)
        let first = app.popUpButtons["event-reminder"]
        let second = app.popUpButtons["event-reminder-2"]
        let allDay = app.descendants(matching: .any)["eventAllDay"].firstMatch
        XCTAssertEqual(first.value as? String, "15 minutes before")
        addCustomReminder(in: app)
        clickEditorControl(allDay, in: app)
        XCTAssertEqual(first.value as? String, "On the day")
        XCTAssertEqual(second.value as? String, "On the day")
        pick("1 day before", from: "event-reminder", in: app)
        clickEditorControl(allDay, in: app)
        XCTAssertEqual(first.value as? String, "1 day before")
        XCTAssertEqual(app.textFields["reminder-minutes-2"].value as? String, "45")
        save(in: app)

        let concert = event("Concert", in: app)
        XCTAssertTrue(concert.waitForExistence(timeout: 5))
        concert.click()
        XCTAssertTrue(titleField(app).waitForExistence(timeout: 5))
        XCTAssertEqual(first.value as? String, "1 day before")
        XCTAssertEqual(app.textFields["reminder-minutes-2"].value as? String, "45")
        clickEditorControl(app.buttons["remove-reminder-1"], in: app)
        XCTAssertEqual(app.textFields["reminder-minutes-1"].value as? String, "45")
        clickEditorControl(allDay, in: app)
        XCTAssertTrue(app.datePickers["reminder-time-1"].waitForExistence(timeout: 5))
        clickEditorControl(app.buttons["add-reminder"], in: app)
        XCTAssertEqual(second.value as? String, "On the day")
        pick("2 days before", from: "event-reminder-2", in: app)
        let clock = app.datePickers["reminder-time-2"]
        XCTAssertTrue(clock.waitForExistence(timeout: 5))
        let original = String(describing: clock.value)
        clickEditorControl(clock, in: app)
        app.typeKey(.upArrow, modifierFlags: [])
        clickEditorControl(titleField(app), in: app)
        let edited = String(describing: clock.value)
        XCTAssertNotEqual(edited, original)
        save(in: app)
        XCTAssertTrue(concert.waitForExistence(timeout: 5))
        concert.click()
        XCTAssertTrue(titleField(app).waitForExistence(timeout: 5))
        XCTAssertEqual(first.value as? String, "On the day")
        XCTAssertEqual(second.value as? String, "2 days before")
        XCTAssertEqual(String(describing: clock.value), edited)
        clickEditorControl(app.buttons["remove-reminder-2"], in: app)
        clickEditorControl(app.buttons["remove-reminder-1"], in: app)
        save(in: app)
        XCTAssertTrue(concert.waitForExistence(timeout: 5))
        concert.click()
        XCTAssertTrue(text("No reminders", in: app).waitForExistence(timeout: 5))
    }

    func testCustomReminderValidationAndLimit() {
        let app = launchDemo()
        create("Concert", in: app)
        pick("Custom…", from: "event-reminder", in: app)
        let minutes = app.textFields["reminder-minutes-1"]
        let save = app.buttons["Save"]
        for invalid in ["-1", "2.5", "525601"] {
            type(invalid, into: minutes)
            XCTAssertFalse(save.isEnabled)
            XCTAssertTrue(text("Enter whole minutes from 0 to 525600.", in: app).exists)
        }
        for valid in ["0", "525600"] {
            type(valid, into: minutes)
            XCTAssertTrue(save.isEnabled)
        }
        let allDay = app.descendants(matching: .any)["eventAllDay"].firstMatch
        clickEditorControl(allDay, in: app)
        XCTAssertEqual(app.popUpButtons["event-reminder"].value as? String, "365 days before")
        clickEditorControl(allDay, in: app)
        XCTAssertEqual(minutes.value as? String, "525600")
        let add = app.buttons["add-reminder"]
        revealEditorControl(add, in: app)
        for _ in 1..<16 { add.click() }
        XCTAssertFalse(add.isEnabled)
        clickEditorControl(app.buttons["remove-reminder-1"], in: app)
        XCTAssertTrue(add.isEnabled)
    }

    func testRepeatOptionsSurviveCollapseAndSave() {
        let app = launchDemo()
        let interval = app.textFields["repeat-interval"]
        let count = app.textFields["repeat-count"]
        let save = app.buttons["Save"]
        let planning = event("Planning", in: app)
        planning.click()
        expandRepeat(in: app)
        XCTAssertEqual(interval.value as? String, "2")
        XCTAssertFalse(count.isEnabled)
        XCTAssertFalse(app.datePickers["last-day"].isEnabled)
        type("1000", into: interval)
        XCTAssertFalse(save.isEnabled)
        type("3", into: interval)
        app.radioButtons["After"].click()
        type("0", into: count)
        XCTAssertFalse(save.isEnabled)
        app.typeKey(.return, modifierFlags: [])
        XCTAssertFalse(app.windows.buttons["All Events"].firstMatch.exists)
        XCTAssertEqual(count.value as? String, "0")
        type("7", into: count)
        app.buttons["repeat-custom"].click()
        XCTAssertTrue(count.waitForNonExistence(timeout: 5))
        expandRepeat(in: app)
        XCTAssertEqual(count.value as? String, "7")
        XCTAssertEqual(interval.value as? String, "3")
        XCTAssertTrue(count.isEnabled)
        save.click()
        XCTAssertTrue(app.windows.buttons["All Events"].firstMatch.waitForExistence(timeout: 5))
        XCTAssertFalse(app.buttons["Only This Event"].exists)
        choose("All Events", in: app)
        XCTAssertTrue(planning.waitForExistence(timeout: 5))
        planning.click()
        expandRepeat(in: app)
        XCTAssertTrue(count.isEnabled)
        XCTAssertEqual(count.value as? String, "7")
        XCTAssertEqual(interval.value as? String, "3")
    }

    func testSeriesWarningsBeforeSaving() {
        let app = launchDemo()
        event("Stand-up", in: app).click()
        XCTAssertTrue(titleField(app).waitForExistence(timeout: 5))
        app.descendants(matching: .any)["eventAllDay"].firstMatch.click()
        app.buttons["Save"].click()
        XCTAssertTrue(text("Choosing All Events removes changes you made to individual dates.", in: app)
            .waitForExistence(timeout: 5), app.debugDescription)
        screenshot(app, "series-all-day-warning")
        app.typeKey(.escape, modifierFlags: [])
        XCTAssertTrue(app.windows.buttons["All Events"].firstMatch.waitForNonExistence(timeout: 5))
        pick("Never", from: "repeat", in: app)
        app.buttons["Save"].click()
        XCTAssertTrue(text("Only the first event in the series remains. All later dates and all individual edits are deleted.", in: app)
            .waitForExistence(timeout: 5), app.debugDescription)
        screenshot(app, "series-stop-warning")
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
        addCustomReminder(in: app)
        app.buttons["Save"].click()
        XCTAssertTrue(problem(app).waitForExistence(timeout: 5), app.debugDescription)
        XCTAssertEqual(titleField(app).value as? String, "refused")
        XCTAssertEqual(app.textFields["reminder-minutes-2"].value as? String, "45")

        replaceTitle("conflict", in: app)
        app.buttons["Save"].click()
        waitForProblem(containing: "changed elsewhere", in: app)
        XCTAssertEqual(titleField(app).value as? String, "conflict")
        screenshot(app, "save-conflict")

        // The core has the change now, so the editor is not needed any more.
        replaceTitle("unconfirmed", in: app)
        saveWithoutAnswer(in: app)
        let shown = event("unconfirmed", in: app)
        XCTAssertTrue(shown.waitForExistence(timeout: 5), app.debugDescription)
        XCTAssertTrue(shown.label.contains("Not synced yet"), shown.label)
        XCTAssertFalse(app.staticTexts["pending-plan-limit"].exists)
        screenshot(app, "waiting")
        app.buttons["Check Again"].click()
        XCTAssertTrue(app.buttons["Check Again"].waitForNonExistence(timeout: 5))
        XCTAssertEqual(buttons("unconfirmed", in: app).count, 1)
        XCTAssertFalse(shown.label.contains("Not synced yet"), shown.label)
    }

    func testPlanLimitKeepsTheEventPendingAndExplainsFreeChoices() {
        let app = launchDemo()
        changeAccount(to: "free", in: app)
        create("waiting for plan", in: app)
        saveWithoutAnswer(in: app)
        let reason = "A plan limit is keeping a change on this Mac. Sync will try again."
        XCTAssertTrue(text(reason, in: app).waitForExistence(timeout: 5))
        XCTAssertTrue(text("Not confirmed by the server: waiting for plan", in: app).exists)
        let shown = event("waiting for plan", in: app)
        XCTAssertTrue(shown.waitForExistence(timeout: 5))
        XCTAssertTrue(shown.label.contains("Not synced yet"))
        screenshot(app, "waiting-plan-limit")

        let check = app.buttons["Check Again"]
        check.click()
        XCTAssertTrue(app.windows.buttons["OK"].firstMatch.waitForExistence(timeout: 5))
        XCTAssertFalse(text("The server did not answer.", in: app).exists)
        XCTAssertFalse(app.windows.buttons["Discard"].firstMatch.exists)
        choose("OK", in: app)
        XCTAssertTrue(check.wait(for: \.isHittable, toEqual: true, timeout: 5))
        XCTAssertTrue(text(reason, in: app).exists)
        XCTAssertEqual(buttons("waiting for plan", in: app).count, 1)

        app.buttons["Settings"].firstMatch.click()
        let subscription = app.buttons["settings-subscription"]
        XCTAssertTrue(subscription.waitForExistence(timeout: 5))
        subscription.click()
        let help = "Free choices are paused until pending changes sync. Manage your plan or make space in the web app, then sync again."
        XCTAssertTrue(text(help, in: app).waitForExistence(timeout: 5))
        XCTAssertFalse(app.staticTexts["free-error"].exists)
        let calendar = app.popUpButtons["free-list-calendar"]
        XCTAssertTrue(calendar.waitForExistence(timeout: 5))
        XCTAssertEqual(calendar.value as? String, "Personal")
        // The demo supplies the reason but no permission to switch collections.
        XCTAssertFalse(calendar.isEnabled)
        XCTAssertFalse(app.staticTexts["free-plan-limited"].exists)
        XCTAssertFalse(app.checkBoxes["free-note-0"].exists)
        XCTAssertTrue(check.isHittable)
        screenshot(app, "settings-free-waiting")
    }

    func testTemporaryPlanWaitStillWarnsBeforeQuit() {
        let app = launchDemo()
        changeAccount(to: "free", remember: false, in: app)
        create("waiting for plan", in: app)
        saveWithoutAnswer(in: app)
        let message = "A plan limit is delaying sync. Sync will try again, but quitting now will lose this change."
        XCTAssertTrue(text(message, in: app).waitForExistence(timeout: 5))
        app.typeKey("q", modifierFlags: .command)
        let question = text("Quit and delete changes?", in: app)
        XCTAssertTrue(question.waitForExistence(timeout: 5))
        app.typeKey(.escape, modifierFlags: [])
        XCTAssertTrue(question.waitForNonExistence(timeout: 5))
        XCTAssertTrue(text(message, in: app).exists)
    }

    /// The core keeps a change without an answer until the user says what to do with it.
    func testUnsavedChangeIsKept() {
        let app = launchDemo()
        let checkAgain = app.buttons["Check Again"]
        create("unconfirmed conflict", in: app)
        saveWithoutAnswer(in: app)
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
        XCTAssertEqual(app.popUpButtons["event-reminder"].value as? String, "30 minutes before")
        XCTAssertTrue(app.buttons["Remove Follow up"].exists)
        XCTAssertTrue(app.buttons["Discard and Reload"].exists, app.debugDescription)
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
        XCTAssertEqual(app.popUpButtons["event-reminder"].value as? String, "30 minutes before")
        XCTAssertFalse(app.buttons["Discard and Reload"].exists, app.debugDescription)
        replaceTitle("Rescued", in: app)
        app.buttons["Save"].click()
        XCTAssertTrue(event("Rescued", in: app).waitForExistence(timeout: 5), app.debugDescription)
        // One occurrence was changed, so it does not become a series.
        XCTAssertEqual(buttons("Rescued", in: app).count, 1)
        XCTAssertTrue(app.buttons["Check Again"].waitForNonExistence(timeout: 5), app.debugDescription)
    }

    /// Changes an event, which somebody else has changed meanwhile, and leaves it unsaved.
    private func failToSave(_ title: String, scope: String? = nil, in app: XCUIApplication) {
        event(title, in: app).click()
        XCTAssertTrue(titleField(app).waitForExistence(timeout: 5), app.debugDescription)
        replaceTitle("unconfirmed conflict", in: app)
        XCTAssertTrue(text("No reminders", in: app).exists)
        clickEditorControl(app.buttons["add-reminder"], in: app)
        pick("30 minutes before", from: "event-reminder", in: app)
        typeEditorLabel("Follow up", in: app)
        app.buttons["Save"].click()
        if let scope {
            let button = app.windows.buttons[scope].firstMatch
            XCTAssertTrue(button.waitForExistence(timeout: 5), app.debugDescription)
            button.click()
        }
        XCTAssertTrue(titleField(app).waitForNonExistence(timeout: 5), app.debugDescription)
        app.buttons["Check Again"].click()
        let discard = app.windows.buttons["Discard"].firstMatch
        XCTAssertTrue(discard.waitForExistence(timeout: 5), app.debugDescription)
        // The other version comes two seconds after the conflict, and changes nothing the month shows.
        Thread.sleep(forTimeInterval: 3)
        app.typeKey(.escape, modifierFlags: [])
        XCTAssertTrue(discard.waitForNonExistence(timeout: 5), app.debugDescription)
    }

    private func editAgain(_ app: XCUIApplication) {
        app.buttons["Check Again"].click()
        let edit = app.windows.buttons["Edit"].firstMatch
        XCTAssertTrue(edit.waitForExistence(timeout: 5), app.debugDescription)
        edit.click()
        waitForProblem(containing: "changed elsewhere", in: app)
        XCTAssertEqual(titleField(app).value as? String, "unconfirmed conflict")
    }

    /// Somebody else changes the event a moment after the conflict, as a sync brings it.
    func testConflictShowsCurrentEvent() {
        let app = launchDemo()
        event("Zahnarzt Müller", in: app).click()
        XCTAssertTrue(titleField(app).waitForExistence(timeout: 5))
        XCTAssertTrue(app.buttons["event-calendar-work"].waitForExistence(timeout: 5))
        XCTAssertFalse(app.popUpButtons["calendar"].exists, app.debugDescription)
        XCTAssertTrue(app.buttons["event-calendar-personal"].isSelected)
        XCTAssertFalse(app.buttons["event-calendar-work"].isSelected)
        replaceTitle("conflict", in: app)
        app.buttons["Save"].click()
        let reload = app.buttons["Discard and Reload"]
        XCTAssertTrue(reload.waitForExistence(timeout: 5), app.debugDescription)
        XCTAssertEqual(titleField(app).value as? String, "conflict")
        reload.click()
        XCTAssertTrue(problem(app).waitForNonExistence(timeout: 15), app.debugDescription)
        XCTAssertEqual(titleField(app).value as? String, "Zahnarzt Müller")
        XCTAssertEqual(app.textFields["location"].value as? String, "Changed elsewhere")

        // The next change is made to that version.
        replaceTitle("Rescued", in: app)
        app.buttons["Save"].click()
        XCTAssertTrue(titleField(app).waitForNonExistence(timeout: 5), app.debugDescription)
        XCTAssertTrue(event("Rescued", in: app).waitForExistence(timeout: 5), app.debugDescription)
    }

    /// A sync finds out that the change was saved after all.
    func testChangeFoundBySync() {
        let app = launchDemo()
        create("unconfirmed found", in: app)
        saveWithoutAnswer(in: app)
        XCTAssertTrue(app.buttons["Check Again"].waitForNonExistence(timeout: 15), app.debugDescription)
        XCTAssertEqual(buttons("unconfirmed found", in: app).count, 1)
    }

    /// The answer to Check Again comes while the user is in an editor.
    func testLateAnswerOpensNothingOverTheEditor() {
        let app = launchDemo()
        create("unconfirmed conflict late", in: app)
        saveWithoutAnswer(in: app)
        app.buttons["Check Again"].click()
        create("Picnic", in: app)
        // It takes four seconds.
        XCTAssertFalse(app.windows.buttons["Discard"].firstMatch.waitForExistence(timeout: 7), app.debugDescription)
        XCTAssertEqual(titleField(app).value as? String, "Picnic")
        app.buttons["Save"].click()
        XCTAssertTrue(event("Picnic", in: app).waitForExistence(timeout: 5), app.debugDescription)
        XCTAssertTrue(titleField(app).waitForNonExistence(timeout: 5), app.debugDescription)
        // The change is still there.
        app.buttons["Check Again"].click()
        XCTAssertTrue(app.windows.buttons["Discard"].firstMatch.waitForExistence(timeout: 10), app.debugDescription)
    }

    /// Nothing is lost while the changes are stored on this Mac.
    func testQuittingWithStoredChanges() {
        let app = launchDemo()
        create("unconfirmed", in: app)
        saveWithoutAnswer(in: app)
        app.typeKey("q", modifierFlags: .command)
        XCTAssertTrue(app.wait(for: .notRunning, timeout: 10))
    }

    func testOffline() {
        let app = launchDemo()
        changeAccount(to: "offline", in: app)
        create("Picnic", in: app)
        saveWithoutAnswer(in: app)
        XCTAssertTrue(event("Picnic", in: app).label.contains("Not synced yet"), app.debugDescription)
        screenshot(app, "offline")
        // This one brings the connection.
        create("online", in: app)
        app.buttons["Save"].click()
        XCTAssertTrue(app.buttons["Check Again"].waitForNonExistence(timeout: 10), app.debugDescription)
        XCTAssertFalse(event("Picnic", in: app).label.contains("Not synced yet"), app.debugDescription)
    }

    /// The account was not checked for a week.
    func testLocked() {
        let app = launchDemo()
        changeAccount(to: "locked", shows: nil, in: app)
        let tryAgain = app.buttons["Try Again"]
        XCTAssertTrue(tryAgain.waitForExistence(timeout: 5), app.debugDescription)
        screenshot(app, "locked")
        app.typeKey(",", modifierFlags: .command)
        XCTAssertFalse(app.buttons["settings-experimental"].exists)
        XCTAssertFalse(app.checkBoxes["offline-copy"].exists)
        app.typeKey("1", modifierFlags: [.command, .option])
        XCTAssertTrue(tryAgain.waitForExistence(timeout: 5))
        tryAgain.click()
        XCTAssertTrue(event("Stand-up", in: app).waitForExistence(timeout: 5), app.debugDescription)
        XCTAssertFalse(tryAgain.exists)
    }

    /// An account with a change of each kind that was not saved, and one that cannot be read.
    func testKeptChanges() {
        let app = launchDemo()
        changeAccount(to: "kept", in: app)
        app.buttons["Check Again"].click()
        let discard = app.windows.buttons["Discard"].firstMatch
        let unreadable = text("Changes on this Mac could not be read", in: app)
        // Cancel goes on to the next one, and this is the last.
        for _ in 0..<10 {
            if unreadable.exists { break }
            XCTAssertTrue(discard.waitForExistence(timeout: 5), app.debugDescription)
            if !unreadable.waitForExistence(timeout: 1) { app.typeKey(.escape, modifierFlags: []) }
        }
        XCTAssertTrue(unreadable.waitForExistence(timeout: 5), app.debugDescription)
        screenshot(app, "unreadable")
        discard.click()
        XCTAssertTrue(unreadable.waitForNonExistence(timeout: 5), app.debugDescription)
        XCTAssertTrue(app.buttons["Check Again"].exists, app.debugDescription)
    }

    /// The user and somebody else both moved the event. The editor has the other one's date.
    func testDateThatWasReset() {
        let app = launchDemo()
        changeAccount(to: "kept", in: app)
        app.buttons["Check Again"].click()
        let first = text("“Stand-up with Zoë” was not saved", in: app)
        XCTAssertTrue(first.waitForExistence(timeout: 5), app.debugDescription)
        app.typeKey(.escape, modifierFlags: [])
        XCTAssertTrue(text("“Planning and review” was not saved", in: app).waitForExistence(timeout: 5),
                      app.debugDescription)
        app.windows.buttons["Edit"].firstMatch.click()
        XCTAssertTrue(titleField(app).waitForExistence(timeout: 5), app.debugDescription)
        XCTAssertEqual(titleField(app).value as? String, "Planning and review")
        // A kept draft can be corrected but cannot start a cross-calendar move.
        XCTAssertFalse(app.popUpButtons["calendar"].exists, app.debugDescription)
        XCTAssertFalse(app.buttons["event-calendar-work"].exists)
        XCTAssertFalse(app.buttons["event-calendar-personal"].exists)
        XCTAssertTrue(text("The schedule changed. Review the date, repeat and reminders before saving.", in: app).exists,
                      app.debugDescription)
        screenshot(app, "date-reset")
        app.buttons["Save"].click()
        choose("All Events", in: app)
        XCTAssertTrue(event("Planning and review", in: app).waitForExistence(timeout: 5), app.debugDescription)
        XCTAssertFalse(event("Planning", in: app).exists, app.debugDescription)
    }

    func testQuittingAsksFirst() {
        let app = launchDemo()
        // Nothing is stored for this one.
        changeAccount(to: "somebody", remember: false, in: app)
        let question = text("Quit and delete changes?", in: app)
        create("Picnic", in: app)
        app.typeKey("q", modifierFlags: .command)
        XCTAssertTrue(question.waitForExistence(timeout: 5), app.debugDescription)
        XCTAssertTrue(titleField(app).exists, "the question closes the editor")
        app.typeKey(.escape, modifierFlags: [])
        XCTAssertTrue(question.waitForNonExistence(timeout: 5), app.debugDescription)
        XCTAssertTrue(titleField(app).exists, "the answer closes the editor")
        XCTAssertEqual(titleField(app).value as? String, "Picnic")

        replaceTitle("unconfirmed", in: app)
        saveWithoutAnswer(in: app)
        app.typeKey("w", modifierFlags: .command)
        XCTAssertTrue(question.waitForExistence(timeout: 5), app.debugDescription)
        app.typeKey(.escape, modifierFlags: [])
        XCTAssertTrue(question.waitForNonExistence(timeout: 5), app.debugDescription)
        XCTAssertTrue(app.buttons["Check Again"].exists, app.debugDescription)

        app.typeKey("q", modifierFlags: .command)
        XCTAssertTrue(question.waitForExistence(timeout: 5), app.debugDescription)
        screenshot(app, "quit-warning")
        app.windows.buttons["Quit"].firstMatch.click()
        XCTAssertTrue(app.wait(for: .notRunning, timeout: 10))
    }

    /// With nothing to lose there is no question.
    func testClosingTheWindowQuits() {
        let app = launchDemo()
        app.typeKey("w", modifierFlags: .command)
        XCTAssertTrue(app.wait(for: .notRunning, timeout: 10))
    }

    func testSignInFromTheEditorKeepsTheText() {
        let app = launchDemo()
        endSession(whileEditing: "Zahnarzt Müller", in: app)
        XCTAssertFalse(app.buttons["Save"].isEnabled)
        screenshot(app, "ended-in-editor")
        checkEditorRecovery(as: "someone else", in: app)
        replaceTitle("Rescued", in: app)
        app.buttons["Save"].click()
        XCTAssertTrue(titleField(app).waitForNonExistence(timeout: 5), app.debugDescription)
        XCTAssertTrue(event("Rescued", in: app).waitForExistence(timeout: 5), app.debugDescription)
    }

    func testEndedSessionReviewsOnlyThisAccountAndDefaultsToCancel() {
        let app = launchDemo()
        create("waiting for plan", in: app)
        saveWithoutAnswer(in: app)
        endSession(whileEditing: "Zahnarzt Müller", in: app)
        app.sheets.buttons["Sign In"].firstMatch.click()
        let count = text("Sign in to the same account to send 1 pending change.", in: app)
        XCTAssertTrue(count.waitForExistence(timeout: 5))
        let review = app.buttons["kept-delete-now"]
        XCTAssertFalse(review.exists)
        XCTAssertFalse(app.staticTexts["kept-temporary"].exists)
        app.buttons["cancel-sign-in"].click()
        XCTAssertTrue(app.buttons["submit"].waitForNonExistence(timeout: 5))
        XCTAssertEqual(titleField(app).value as? String, "ended")
        app.sheets.buttons["Cancel"].firstMatch.click()
        XCTAssertTrue(titleField(app).waitForNonExistence(timeout: 5))

        let signIn = app.buttons["Sign In"].firstMatch
        XCTAssertTrue(signIn.waitForExistence(timeout: 5))
        signIn.click()
        XCTAssertTrue(review.waitForExistence(timeout: 5))
        XCTAssertTrue(count.exists)
        XCTAssertTrue(app.staticTexts["kept-date"].exists)
        // Only the demo account is shown. No credentials have been entered.
        screenshot(app, "ended-kept-changes")
        let name = app.textFields["username"]
        type("another", into: name)
        XCTAssertTrue(count.waitForNonExistence(timeout: 5))
        XCTAssertFalse(review.exists)
        type("demo@example.com", into: name)
        XCTAssertTrue(review.waitForExistence(timeout: 5))

        let delete = app.buttons["kept-delete"]
        for key in [XCUIKeyboardKey.return, .escape] {
            review.click()
            XCTAssertTrue(delete.waitForExistence(timeout: 5))
            XCTAssertTrue(app.buttons["kept-cancel"].isEnabled)
            XCTAssertFalse(name.isEnabled)
            XCTAssertFalse(app.buttons["cancel-sign-in"].isEnabled)
            app.typeKey(key, modifierFlags: [])
            XCTAssertTrue(review.waitForExistence(timeout: 5), "Review stayed open after \(key)")
            XCTAssertTrue(count.exists)
        }
        review.click()
        XCTAssertTrue(delete.waitForExistence(timeout: 5))
        delete.click()
        XCTAssertTrue(text("The kept changes were deleted from this device.", in: app).waitForExistence(timeout: 5))
        XCTAssertFalse(count.exists)
        XCTAssertFalse(review.exists)
        XCTAssertTrue(app.secureTextFields["password"].isEnabled)
        app.buttons["cancel-sign-in"].click()
        XCTAssertTrue(app.buttons["submit"].waitForNonExistence(timeout: 5))
        XCTAssertTrue(app.buttons["Check Again"].waitForNonExistence(timeout: 5))
        signIn.click()
        XCTAssertTrue(app.buttons["submit"].waitForExistence(timeout: 5))
        XCTAssertFalse(app.staticTexts["kept-title"].exists)
        XCTAssertFalse(app.staticTexts["kept-result"].exists)
        screenshot(app, "ended-no-kept-changes")
    }

    func testEndedSessionWarnsAboutTemporaryChanges() {
        let app = launchDemo()
        changeAccount(to: "temporary", server: "https://sync.example.com", remember: false, in: app)
        create("waiting for plan", in: app)
        saveWithoutAnswer(in: app)
        endSession(whileEditing: "Zahnarzt Müller", in: app)
        app.sheets.buttons["Sign In"].firstMatch.click()
        XCTAssertTrue(text("1 change is temporary and will be lost if you quit now.", in: app)
            .waitForExistence(timeout: 5))
        XCTAssertFalse(app.buttons["kept-delete-now"].exists)
        XCTAssertTrue(app.secureTextFields["password"].isEnabled)
    }

    func testLockedEndedSessionStillOffersSignInWithoutKeptChanges() {
        let app = launchDemo()
        create("waiting for plan", in: app)
        saveWithoutAnswer(in: app)
        create("locked and ended later", in: app)
        save(in: app)
        let signIn = app.buttons["Sign In"].firstMatch
        XCTAssertTrue(signIn.waitForExistence(timeout: 20))
        XCTAssertTrue(app.buttons["Try Again"].exists)
        signIn.click()
        let password = app.secureTextFields["password"]
        XCTAssertTrue(password.waitForExistence(timeout: 5))
        XCTAssertTrue(password.isEnabled)
        XCTAssertFalse(app.staticTexts["kept-title"].exists)
        XCTAssertFalse(app.buttons["kept-delete-now"].exists)
    }

    func testOtherAccountWhileChangesWait() {
        let app = launchDemo()
        create("unconfirmed", in: app)
        saveWithoutAnswer(in: app)
        endSession(whileEditing: "Zahnarzt Müller", in: app)
        signInAgain(as: "somebody else", in: app)
        waitForProblem(containing: "Sign out first", in: app)
        XCTAssertFalse(app.buttons["signin-theme"].exists)
        XCTAssertFalse(app.descendants(matching: .any)["signup"].firstMatch.exists)
        XCTAssertFalse(app.buttons["signup-own"].exists)

        // Quitting asks over the editor too.
        app.buttons["cancel-sign-in"].click()
        XCTAssertTrue(app.buttons["submit"].waitForNonExistence(timeout: 5), app.debugDescription)
        app.typeKey("q", modifierFlags: .command)
        let quit = app.windows.buttons["Quit"].firstMatch
        XCTAssertTrue(quit.waitForExistence(timeout: 5), app.debugDescription)
        quit.click()
        XCTAssertTrue(app.wait(for: .notRunning, timeout: 10))
    }

    /// The save finds out that the session has ended.
    private func endSession(whileEditing title: String, in app: XCUIApplication) {
        event(title, in: app).click()
        XCTAssertTrue(titleField(app).waitForExistence(timeout: 5), app.debugDescription)
        replaceTitle("ended", in: app)
        app.buttons["Save"].click()
        XCTAssertTrue(app.sheets.buttons["Sign In"].firstMatch.waitForExistence(timeout: 5), app.debugDescription)
    }

    func testLastDayBeforeTheStart() {
        let app = launchDemo()
        create("Short", in: app)
        // This one a new event does have.
        XCTAssertTrue(app.buttons["event-calendar-personal"].isSelected, app.debugDescription)
        pick("Daily", from: "repeat", in: app)
        expandRepeat(in: app)
        app.radioButtons["On"].click()
        let lastDay = app.datePickers["last-day"]
        XCTAssertTrue(lastDay.waitForExistence(timeout: 5), app.debugDescription)
        lastDay.click()
        // Whichever part of the date was clicked, this gets to the year as well.
        for _ in 0..<3 {
            app.typeKey(.downArrow, modifierFlags: [])
            app.typeKey(.rightArrow, modifierFlags: [])
        }
        // Close the calendar without scrolling away from the end choices.
        app.textFields["repeat-interval"].click()
        app.buttons["Save"].click()
        waitForProblem(containing: "last day is before the start", in: app)
        XCTAssertEqual(titleField(app).value as? String, "Short")
        app.radioButtons["Never"].click()
        app.buttons["Save"].click()
        XCTAssertTrue(titleField(app).waitForNonExistence(timeout: 5), app.debugDescription)
        XCTAssertTrue(event("Short", in: app).waitForExistence(timeout: 5), app.debugDescription)
    }

    func testEventSheetKeepsActionsAboveTheFields() {
        let app = launchDemo()
        app.typeKey("n", modifierFlags: .command)
        let title = titleField(app)
        XCTAssertTrue(title.waitForExistence(timeout: 5))
        let sheet = app.sheets.firstMatch
        XCTAssertEqual(sheet.frame.width, 672, accuracy: 3)
        let save = sheet.buttons["Save"]
        XCTAssertEqual(save.label, "Done")
        XCTAssertLessThan(save.frame.maxY, title.frame.minY)
        XCTAssertLessThan(sheet.buttons["Cancel"].frame.maxY, title.frame.minY)
        XCTAssertTrue(app.textFields["label"].isHittable)
        XCTAssertTrue(app.textFields["location"].isHittable)
        scrollEditor(sheet, by: -1200)
        XCTAssertTrue(app.buttons["add-reminder"].wait(for: \.isHittable, toEqual: true, timeout: 5))
        XCTAssertTrue(save.isHittable)
        app.typeKey(.escape, modifierFlags: [])
        XCTAssertTrue(sheet.waitForNonExistence(timeout: 5))
    }

    func testReviewReplicaChange() {
        let app = launchDemo()
        changeAccount(to: "replica", server: "https://sync.example.com", in: app)
        let apply = app.buttons["replica-apply"]
        let keep = app.buttons["replica-keep"]
        let confirm = app.buttons["replica-confirm"]
        XCTAssertTrue(apply.waitForExistence(timeout: 5))
        XCTAssertEqual(app.buttons.matching(identifier: "replica-keep").count, 1)
        XCTAssertEqual(app.buttons.matching(identifier: "replica-apply").count, 1)
        keep.click()
        XCTAssertTrue(confirm.waitForExistence(timeout: 5))
        let source = app.staticTexts["replica-source"]
        XCTAssertTrue(source.value as? String == "Workshop" || source.label == "Workshop")
        app.typeKey(.return, modifierFlags: [])
        XCTAssertTrue(confirm.waitForNonExistence(timeout: 5))
        XCTAssertTrue(text("Design review · update · Conflict", in: app).exists)
        apply.click()
        XCTAssertTrue(confirm.waitForExistence(timeout: 5))
        confirm.click()
        XCTAssertTrue(text("Design review · update · Waiting for provider", in: app).waitForExistence(timeout: 5))
        XCTAssertFalse(keep.exists)
        XCTAssertFalse(apply.exists)
        XCTAssertTrue(text("Design review · update · Paused", in: app).exists)
    }

    func testKeepReplicaVersion() {
        let app = launchDemo()
        changeAccount(to: "replica", server: "https://sync.example.com", in: app)
        let keep = app.buttons["replica-keep"]
        XCTAssertTrue(keep.waitForExistence(timeout: 5))
        let conflict = text("Design review · update · Conflict", in: app)
        XCTAssertTrue(conflict.exists)
        keep.click()
        let confirm = app.buttons["replica-confirm"]
        XCTAssertTrue(confirm.waitForExistence(timeout: 5))
        confirm.click()
        XCTAssertTrue(conflict.waitForNonExistence(timeout: 5))
        XCTAssertTrue(text("Design review · update · Paused", in: app).exists)
        XCTAssertFalse(app.buttons["replica-apply"].exists)
    }

    func testReplicaFreshnessAndVisibility() {
        let app = launchDemo()
        changeAccount(to: "replica", server: "https://sync.example.com", in: app)
        let rows = app.checkBoxes.matching(identifier: "provider-visibility")
        let workshop = rows.matching(NSPredicate(
            format: "label BEGINSWITH 'Workshop · Last confirmed exchange '")).firstMatch
        let archive = rows.matching(NSPredicate(format: "label == 'Archive · paused'")).firstMatch
        XCTAssertTrue(workshop.waitForExistence(timeout: 5))
        XCTAssertTrue(archive.waitForExistence(timeout: 5))
        let conflict = text("Design review · update · Conflict", in: app)
        let paused = text("Design review · update · Paused", in: app)
        XCTAssertTrue(conflict.waitForExistence(timeout: 5))
        XCTAssertTrue(paused.waitForExistence(timeout: 5))
        let changes = app.staticTexts.matching(NSPredicate(
            format: "value BEGINSWITH %@ OR label BEGINSWITH %@", "Location · Proposed Room 2", "Location · Proposed Room 2"))
        XCTAssertEqual(changes.count, 2)
        let comparison = text("Location · Proposed Room 2 · Provider Room 1", in: app)
        XCTAssertTrue(comparison.exists)
        XCTAssertLessThan(comparison.frame.minY, archive.frame.minY)
        XCTAssertTrue(text("Location · Proposed Room 2", in: app).exists)
        XCTAssertLessThan(workshop.frame.maxY, conflict.frame.minY)
        XCTAssertLessThan(conflict.frame.maxY, archive.frame.minY)
        XCTAssertLessThan(archive.frame.maxY, paused.frame.minY)
        XCTAssertEqual(rows.count, 2)
        XCTAssertTrue(workshop.label.contains("2026"))
        XCTAssertTrue(workshop.label.contains("3:00:00"))
        XCTAssertGreaterThan(archive.frame.minY, app.buttons["calendar-search-button"].frame.maxY)
        let sidebar = app.checkBoxes["Workshop"]
        XCTAssertTrue(sidebar.waitForExistence(timeout: 5))
        XCTAssertFalse(app.buttons["Open Workshop actions"].exists)
        XCTAssertEqual(workshop.value as? Int, 1)
        workshop.click()
        XCTAssertEqual(sidebar.value as? Int, 0)
        sidebar.click()
        XCTAssertEqual(workshop.value as? Int, 1)
        signOut(app)
        XCTAssertTrue(app.textFields["username"].waitForExistence(timeout: 5))
        XCTAssertFalse(conflict.exists)
        XCTAssertFalse(paused.exists)
        XCTAssertEqual(changes.count, 0)
    }

    func testConnectedCalendarVisibilityAndLock() {
        let app = launchDemo()
        let status = app.checkBoxes["provider-visibility"]
        XCTAssertFalse(status.exists)
        changeAccount(to: "connected", in: app)
        XCTAssertTrue(status.waitForExistence(timeout: 5))
        XCTAssertEqual(status.label, "Studio · Out of date · View only · Pending changes (2)")
        XCTAssertGreaterThan(status.frame.minY, app.buttons["calendar-search-button"].frame.maxY)
        let sidebar = app.checkBoxes["Studio"]
        XCTAssertTrue(sidebar.waitForExistence(timeout: 5))
        XCTAssertFalse(app.buttons["Open Studio actions"].exists)
        let visit = event("Studio visit", in: app)
        XCTAssertTrue(visit.waitForExistence(timeout: 5))
        visit.click()
        XCTAssertTrue(connectedHeading(in: app).waitForExistence(timeout: 5), app.debugDescription)
        XCTAssertFalse(titleField(app).isEnabled)
        XCTAssertFalse(app.buttons["Save"].exists)
        XCTAssertFalse(app.buttons["Delete"].exists)
        app.buttons["Done"].click()
        XCTAssertTrue(titleField(app).waitForNonExistence(timeout: 5))
        XCTAssertEqual(status.value as? Int, 1)
        status.click()
        XCTAssertEqual(sidebar.value as? Int, 0)
        XCTAssertTrue(visit.waitForNonExistence(timeout: 5))
        sidebar.click()
        XCTAssertEqual(status.value as? Int, 1)

        create("locked later", in: app)
        save(in: app)
        let retry = app.buttons["Try Again"]
        XCTAssertTrue(retry.waitForExistence(timeout: 20))
        XCTAssertFalse(status.exists)
        XCTAssertFalse(sidebar.exists)
        XCTAssertFalse(text("Studio", in: app).exists)
        retry.click()
        XCTAssertTrue(status.waitForExistence(timeout: 10))
        changeAccount(to: "somebody", in: app)
        XCTAssertFalse(status.exists)
        XCTAssertFalse(sidebar.exists)
    }

    func testReadOnlyCalendar() {
        let app = launchDemo()
        event("Office closed", in: app).click()
        XCTAssertTrue(titleField(app).waitForExistence(timeout: 5))
        XCTAssertTrue(app.buttons["Done"].waitForExistence(timeout: 5), app.debugDescription)
        XCTAssertFalse(titleField(app).isEnabled)
        XCTAssertFalse(app.buttons["Save"].exists)
        XCTAssertFalse(app.buttons["Delete"].exists)
        XCTAssertFalse(text("Connected event · View only", in: app).exists)
        screenshot(app, "editor-read-only")
    }

    func testSignedOutPageAndServerChoice() {
        let app = launchDemo()
        signOut(app)
        let username = app.textFields["username"]
        let submit = app.buttons["submit"]
        let server = app.textFields["server"]
        XCTAssertTrue(username.waitForExistence(timeout: 5))
        XCTAssertTrue(text("Test build. Use a test account.", in: app).exists)
        XCTAssertFalse(submit.isEnabled)
        XCTAssertEqual(submit.frame.width, 448, accuracy: 2)
        XCTAssertTrue(app.windows.firstMatch.frame.contains(submit.frame))
        let theme = app.buttons["signin-theme"]
        let original = theme.label
        theme.click()
        XCTAssertNotEqual(theme.label, original)
        theme.click()
        XCTAssertEqual(theme.label, original)

        type("sample", into: username)
        type("made-up", into: app.secureTextFields["password"])
        XCTAssertTrue(submit.isEnabled)
        let controls = app.descendants(matching: .any)
        XCTAssertEqual(controls["password-help"].firstMatch.value as? String,
                       "https://docs.silentsuite.io/user-guide/faq#can-i-reset-my-password")
        XCTAssertEqual(controls["signup"].firstMatch.value as? String, "https://app.silentsuite.io/signup/")
        app.buttons["Own server"].click()
        XCTAssertTrue(server.waitForExistence(timeout: 5))
        XCTAssertFalse(submit.isEnabled)
        type("https://sync.example.com/Team/", into: server)
        XCTAssertTrue(submit.isEnabled)
        // Inspect the destinations without opening a browser or sending the test credentials.
        XCTAssertFalse(controls["signup"].firstMatch.exists)
        app.buttons["signup-own"].click()
        let signupServer = app.textFields["signup-server"]
        XCTAssertTrue(signupServer.waitForExistence(timeout: 5))
        XCTAssertEqual(signupServer.value as? String, "https://sync.example.com/Team/")
        XCTAssertFalse(app.buttons["submit"].exists)
        app.buttons["signup-cancel"].click()
        XCTAssertTrue(submit.waitForExistence(timeout: 5))
        XCTAssertFalse(submit.isEnabled, "Opening signup must clear the login password")
        app.buttons["use-hosted"].click()
        XCTAssertTrue(server.waitForNonExistence(timeout: 5))
        XCTAssertEqual(username.value as? String, "sample")
    }

    func testOwnServerSignupValidationWithoutSubmitting() {
        let app = launchDemo()
        signOut(app)
        XCTAssertTrue(app.buttons["Own server"].waitForExistence(timeout: 5))
        let open = app.buttons["signup-own"]
        XCTAssertFalse(open.exists)
        XCTAssertEqual(app.descendants(matching: .any)["signup"].firstMatch.value as? String,
                       "https://app.silentsuite.io/signup/")
        enterOwnServer("https://SERVER.SILENTSUITE.IO.:443/path", in: app)
        XCTAssertFalse(open.isEnabled)
        type("https://sync.example.com", into: app.textFields["server"])
        open.click()
        let server = app.textFields["signup-server"]
        XCTAssertTrue(server.waitForExistence(timeout: 5))
        let create = app.buttons["signup-create"]
        let error = app.staticTexts["signup-error"]
        let remember = app.checkBoxes["signup-remember"]
        XCTAssertEqual(remember.value as? Int, 1)
        remember.click()
        XCTAssertEqual(remember.value as? Int, 0)
        XCTAssertFalse(create.isEnabled)
        type("http://sync.example.com", into: server)
        XCTAssertTrue(error.waitForExistence(timeout: 5))
        type("https://silentsuite.io", into: server)
        XCTAssertTrue(text("Sign up with SilentSuite in your browser.", in: app).waitForExistence(timeout: 5))
        XCTAssertFalse(create.isEnabled)
        type("https://sync.example.com", into: server)
        XCTAssertTrue(error.waitForNonExistence(timeout: 5))
        let email = app.textFields["signup-email"]
        type("invalid", into: email)
        XCTAssertTrue(text("Enter a valid email address.", in: app).waitForExistence(timeout: 5))
        type("Example@EXAMPLE.com", into: email)
        let repeatEmail = app.textFields["signup-confirmEmail"]
        type("different@example.com", into: repeatEmail)
        XCTAssertTrue(text("Email addresses do not match.", in: app).waitForExistence(timeout: 5))
        type(" example@example.com ", into: repeatEmail)
        XCTAssertTrue(error.waitForNonExistence(timeout: 5))
        XCTAssertFalse(create.isEnabled)
        app.typeKey(.return, modifierFlags: [])
        XCTAssertTrue(create.exists)
        XCTAssertFalse(create.isEnabled)
        app.typeKey(.escape, modifierFlags: [])
        XCTAssertTrue(open.waitForExistence(timeout: 5))
        XCTAssertFalse(server.exists)
    }

    func testSignOutAndIn() {
        let app = launchDemo()
        create("unconfirmed", in: app)
        saveWithoutAnswer(in: app)

        signOut(app)
        let warning = app.windows.buttons["Sign Out"].firstMatch
        XCTAssertTrue(warning.waitForExistence(timeout: 5), app.debugDescription)
        screenshot(app, "sign-out-warning")
        warning.click()

        let username = app.textFields["username"]
        XCTAssertTrue(username.waitForExistence(timeout: 5), app.debugDescription)
        XCTAssertFalse(event("Stand-up", in: app).exists)
        screenshot(app, "sign-in")

        enterOwnServer("http://example.com", in: app)
        type("two-factor", into: username)
        type("wrong", into: app.secureTextFields["password"])
        app.buttons["Show password"].click()
        XCTAssertEqual(app.textFields["password"].value as? String, "wrong")
        app.buttons["Hide password"].click()
        XCTAssertTrue(app.secureTextFields["password"].waitForExistence(timeout: 5))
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
        XCTAssertTrue(code.wait(for: \.isHittable, toEqual: true, timeout: 5))
        XCTAssertEqual(code.value as? String, "")
        XCTAssertFalse(app.buttons["submit"].isEnabled)
        // The retry must accept typing without a click through the system's suggestions.
        app.typeText("123456")
        XCTAssertEqual(code.value as? String, "123456")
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
            XCTAssertFalse(app.windows.buttons["New Event"].firstMatch.exists, app.debugDescription)
            screenshot(app, "account-\(name)")
            signOut(app)
            XCTAssertTrue(username.waitForExistence(timeout: 5), app.debugDescription)
        }
    }
}

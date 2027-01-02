// SPDX-License-Identifier: AGPL-3.0-only
import XCTest

/// Takes the pictures that native/parity/compare.py lays beside those of the web app. Both show the made-up
/// account on Thursday, 24 December 2026, at 10:05 in Berlin. native-macos.yml has a job for them; the
/// week starts on Monday there, and the screen is large enough.
final class PictureTests: AppTestCase {
    func testPictures() {
        // In this order: GitHub's Mac does not come back from dark.
        XCUIDevice.shared.appearance = .light
        takeAll("light")
        XCUIDevice.shared.appearance = .dark
        takeAll("dark")
    }

    private func takeAll(_ theme: String) {
        continueAfterFailure = true
        let app = XCUIApplication()
        app.launchEnvironment["SILENTSUITE_DEMO_NOW"] = "2026-12-24T10:05"
        app.launchEnvironment["SILENTSUITE_DEMO_ZONE"] = "Europe/Berlin"
        app.launchArguments = ["--demo"]
        app.launch()
        XCTAssertTrue(event("Stand-up", in: app).waitForExistence(timeout: 30), app.debugDescription)
        let window = app.windows.firstMatch
        func take(_ name: String, width: Int = 1280, keepsPointer: Bool = false) {
            if !keepsPointer { window.coordinate(withNormalizedOffset: CGVector(dx: 0.999, dy: 0.02)).hover() }
            Thread.sleep(forTimeInterval: 0.6)
            screenshot(app, "\(name)-\(theme)-\(width)")
        }
        func takeHolidays(width: Int) {
            let country = app.popUpButtons["holiday-country"]
            XCTAssertTrue(country.wait(for: \.isEnabled, toEqual: true, timeout: 10))
            pick("Germany", from: "holiday-country", in: app)
            pick("Berlin", from: "holiday-region", in: app)
            let highlight = app.checkBoxes["holiday-highlight"]
            XCTAssertEqual(highlight.value as? Int, 0)
            XCTAssertTrue(window.frame.contains(highlight.frame))
            take("settings-holidays", width: width)
            pick("None", from: "holiday-country", in: app)
        }
        func takeBirthdays(width: Int) {
            let toggle = app.checkBoxes["birthdays-calendar"]
            XCTAssertTrue(app.staticTexts["birthdays-unknown"].waitForExistence(timeout: 5))
            XCTAssertTrue(window.frame.contains(toggle.frame))
            XCTAssertFalse(toggle.isEnabled)
            take("settings-birthdays", width: width)
        }
        func takePlanning() {
            enablePlanning(app)
            app.buttons["settings-extras"].click()
            XCTAssertTrue(app.radioButtons["Mark it completed"].waitForExistence(timeout: 5))
            take("experimental-planning-settings")
            app.typeKey("1", modifierFlags: [.command, .option])
            let open = app.buttons["planning-open"]
            XCTAssertTrue(open.waitForExistence(timeout: 5))
            XCTAssertEqual(window.frame.maxX - open.frame.midX, 28, accuracy: 3)
            take("experimental-planning-closed")
            open.click()
            let place = placeButton("Send the offer", app)
            XCTAssertTrue(place.wait(for: \.isEnabled, toEqual: true, timeout: 5))
            let calendar = app.popUpButtons["planning-calendar"]
            XCTAssertEqual(window.frame.maxX - calendar.frame.minX, 276, accuracy: 8)
            take("experimental-planning")
            place.click()
            XCTAssertTrue(app.buttons["planning-add"].waitForExistence(timeout: 5))
            XCTAssertTrue(window.frame.contains(app.buttons["planning-add"].frame))
            take("experimental-planning-place")
            app.typeKey(.escape, modifierFlags: [])
            XCTAssertTrue(app.buttons["planning-add"].waitForNonExistence(timeout: 5))
        }
        func takeFirstImport(width: Int) {
            openEmptyCalendar(app)
            let entry = app.buttons["first-import-entry"]
            XCTAssertTrue(window.frame.contains(entry.frame))
            take("first-import-entry", width: width)
            entry.click()
            let source = app.buttons["first-import-files"]
            XCTAssertTrue(source.wait(for: \.isEnabled, toEqual: true, timeout: 10))
            take("first-import", width: width)
            source.click()
            XCTAssertTrue(app.buttons["import-files-tasks"].waitForExistence(timeout: 10))
            XCTAssertTrue(window.frame.contains(app.buttons["first-import-close"].frame))
            take("first-import-files", width: width)
            app.buttons["first-import-close"].click()
            XCTAssertTrue(app.buttons["Today"].waitForExistence(timeout: 5))
            take("first-import-before", width: width)
        }

        // Capture the empty account separately so failures in a populated
        // editor cannot prevent us from checking both window sizes.
        XCTAssertEqual(window.frame.width, 1280, accuracy: 1)
        takePlanning()
        app.launch()
        XCTAssertTrue(event("Stand-up", in: app).waitForExistence(timeout: 30))
        takeFirstImport(width: 1280)
        app.launchArguments = ["--demo", "--narrow-window"]
        app.launch()
        XCTAssertTrue(event("Stand-up", in: app).waitForExistence(timeout: 30))
        XCTAssertEqual(window.frame.width, 768, accuracy: 1)
        if app.buttons["Collapse sidebar"].exists { app.buttons["Collapse sidebar"].click() }
        takeFirstImport(width: 768)
        app.launchArguments = ["--demo"]
        app.launch()
        XCTAssertTrue(event("Stand-up", in: app).waitForExistence(timeout: 30))
        XCTAssertEqual(window.frame.width, 1280, accuracy: 1)

        func takeContact(width: Int) {
            XCTAssertTrue(text("Ada Lovelace", in: app).waitForExistence(timeout: 5))
            XCTAssertTrue(text("Select a contact", in: app).waitForExistence(timeout: 5))
            if width == 768 { take("contacts-list", width: width) }
            app.buttons["Favorites"].click()
            XCTAssertTrue(text("Choir", in: app).waitForNonExistence(timeout: 5))
            XCTAssertTrue(text("Ada Lovelace", in: app).exists)
            take("contacts-favorites", width: width)
            app.buttons["All"].click()
            XCTAssertTrue(text("Choir", in: app).waitForExistence(timeout: 5))
            select("Ada Lovelace", in: app)
            let email = app.links["ada@example.org"]
            XCTAssertTrue(email.waitForExistence(timeout: 5))
            take("contacts-detail", width: width)
            let card = app.staticTexts["card"].frame
            let star = app.buttons["Remove Ada Lovelace from favorites"].frame
            let top = window.frame.maxY - 800
            XCTAssertEqual(app.textFields["search"].frame.midY - top, 83, accuracy: 3)
            XCTAssertEqual(app.buttons["New Contact"].frame.midY - top, 140, accuracy: 3)
            XCTAssertEqual(card.midX - window.frame.minX, width == 768 ? 579 : 927, accuracy: 6)
            XCTAssertEqual(card.midY - top, 320, accuracy: 6)
            XCTAssertEqual(star.midX - window.frame.minX, width == 768 ? 349 : 533, accuracy: 12)
            XCTAssertTrue(window.frame.contains(star))
            XCTAssertTrue(window.frame.contains(email.frame))
            XCTAssertTrue(app.buttons["Edit"].firstMatch.isHittable)
            XCTAssertLessThan(star.maxX, email.frame.minX)
            app.buttons["Edit"].firstMatch.click()
            let middle = app.textFields["middleName"]
            XCTAssertTrue(middle.waitForExistence(timeout: 5))
            XCTAssertTrue(window.frame.contains(middle.frame))
            take("contacts-edit", width: width)
            fillStructuredContact(app)
            take("contacts-edit-structured", width: width)
            save(in: app)
            select("Ada Lovelace", in: app)
            XCTAssertTrue(text("Engines, East", in: app).waitForExistence(timeout: 5))
            take("contacts-detail-structured", width: width)

            edit("Choir", in: app)
            addContactField("Group member", key: "member", value: "mailto:ada@example.org", in: app)
            addContactField("Website", key: "website", value: "https://example.org/choir", in: app)
            pick("Work", from: "contact-label-website", in: app)
            take("contacts-edit-more", width: width)
            save(in: app)
            select("Choir", in: app)
            XCTAssertTrue(app.links["https://example.org/choir"].waitForExistence(timeout: 5))
            take("contacts-detail-more", width: width)
        }
        func takeTaskMove(width: Int) {
            openTask("Tax return", in: app)
            let destination = app.buttons["task-list-work-tasks"]
            XCTAssertTrue(destination.waitForExistence(timeout: 5))
            let time = app.textFields["task-due-time"]
            XCTAssertTrue(time.isHittable)
            take("tasks-edit", width: width)
            type("18:30", into: time)
            let reminder = app.popUpButtons["task-reminder"]
            XCTAssertTrue(reminder.waitForExistence(timeout: 5))
            XCTAssertEqual(reminder.value as? String, "At due time")
            pick("15 minutes before", from: "task-reminder", in: app)
            XCTAssertTrue(window.frame.contains(reminder.frame))
            XCTAssertGreaterThan(reminder.frame.minY, time.frame.maxY)
            take("tasks-edit-time", width: width)
            app.buttons["Cancel"].firstMatch.click()
            XCTAssertTrue(titleField(app).waitForNonExistence(timeout: 5))
            openTask("Tax return", in: app)
            XCTAssertTrue(destination.waitForExistence(timeout: 5))
            XCTAssertFalse(reminder.exists)
            destination.click()
            XCTAssertTrue(destination.isSelected)
            let summary = app.staticTexts["task-move-summary"]
            XCTAssertTrue(summary.waitForExistence(timeout: 5))
            XCTAssertTrue(window.frame.contains(summary.frame))
            take("tasks-move", width: width)
            app.typeKey(.escape, modifierFlags: [])
            XCTAssertTrue(titleField(app).waitForNonExistence(timeout: 5))
        }
        func takeLabelColor(width: Int) {
            let sidebar: CGFloat = width == 768 ? 56 : 240
            XCTAssertEqual(text("Tax return", in: app).frame.minX - window.frame.minX, sidebar + 61, accuracy: 3)
            let money = app.buttons["Change color for Money"]
            checkLabelColor("#10b981", text: "#ffffff", for: "Money", in: app)
            XCTAssertTrue(window.frame.contains(money.frame))
            XCTAssertLessThan(money.frame.midX, app.buttons["Remove Money"].frame.midX)
            take("tasks-open", width: width)
            let input = app.textFields["task-label"]
            let friends = app.buttons["label-suggestion-Friends"]
            input.click()
            XCTAssertTrue(friends.waitForExistence(timeout: 5))
            XCTAssertTrue(friends.isSelected)
            XCTAssertTrue(window.frame.contains(friends.frame))
            XCTAssertGreaterThan(friends.frame.minY, input.frame.maxY)
            XCTAssertFalse(app.buttons["label-suggestion-Money"].exists)
            XCTAssertFalse(app.buttons["label-suggestion-Zuhause"].exists)
            take("tasks-label-suggestions", width: width)
            app.typeKey(.escape, modifierFlags: [])
            XCTAssertTrue(friends.waitForNonExistence(timeout: 5))
            setLabelColor("#fef08a", for: "Money", in: app)
            checkLabelColor("#fef08a", text: "#0f172a", for: "Money", in: app)
            input.click()
            XCTAssertTrue(friends.waitForExistence(timeout: 5))
            app.typeKey(.escape, modifierFlags: [])
            XCTAssertTrue(friends.waitForNonExistence(timeout: 5))
            take("tasks-label-color", width: width)
            setLabelColor("#10b981", for: "Money", in: app)
            checkLabelColor("#10b981", text: "#ffffff", for: "Money", in: app)
            XCTAssertFalse(app.buttons["save-task-changes"].exists)
        }
        func checkSecurity() {
            let off = app.staticTexts["two-factor-off"]
            XCTAssertTrue(off.waitForExistence(timeout: 5))
            XCTAssertTrue(window.frame.contains(off.frame))
            XCTAssertTrue(window.frame.contains(app.buttons["two-factor-refresh"].frame))
            XCTAssertFalse(app.staticTexts["two-factor-count"].exists)
        }
        func takeTwoFactor(width: Int) {
            signInToTwoFactorDemo(app)
            // Command-comma opens Account directly, hiding the topic list on narrow windows.
            app.buttons["Settings"].firstMatch.click()
            let security = app.buttons["settings-security"]
            XCTAssertTrue(security.waitForExistence(timeout: 5))
            XCTAssertTrue(security.isHittable)
            security.click()
            let count = app.staticTexts["two-factor-count"]
            XCTAssertTrue(count.waitForExistence(timeout: 5))
            XCTAssertTrue(text("Recovery codes left: 10", in: app).exists)
            XCTAssertTrue(window.frame.contains(count.frame))
            XCTAssertTrue(window.frame.contains(app.buttons["two-factor-refresh"].frame))
            XCTAssertEqual(window.frame.width, CGFloat(width), accuracy: 1)
            take("settings-security-two-factor", width: width)
        }
        func takeSharing(width: Int) {
            let all = app.buttons["sharing-all"]
            XCTAssertTrue(all.waitForExistence(timeout: 5))
            XCTAssertTrue(all.wait(for: \.label, toEqual: "Not shared (8)", timeout: 10))
            XCTAssertTrue(window.frame.contains(all.frame))
            let personal = app.buttons["sharing-row-personal"]
            XCTAssertFalse(personal.exists)
            for id in ["holidays", "team", "shared-tasks"] {
                let row = app.buttons["sharing-row-" + id]
                XCTAssertTrue(row.label.hasSuffix("Shared with you · Read-only"))
                XCTAssertTrue(window.frame.contains(row.frame))
            }
            let share = app.buttons["sharing-new"]
            XCTAssertTrue(share.waitForExistence(timeout: 5))
            take("settings-sharing", width: width)
            let holidays = app.buttons["sharing-row-holidays"]
            holidays.click()
            let leave = app.buttons["sharing-leave"]
            XCTAssertTrue(leave.waitForExistence(timeout: 5))
            XCTAssertTrue(window.frame.contains(leave.frame))
            take("settings-sharing-one", width: width)
            holidays.click()
            XCTAssertTrue(leave.waitForNonExistence(timeout: 5))
            share.click()
            let recipient = app.textFields["invite-recipient"]
            XCTAssertTrue(recipient.waitForExistence(timeout: 5))
            XCTAssertTrue(recipient.wait(for: \.isEnabled, toEqual: true, timeout: 5))
            let cancel = app.buttons["invite-cancel"]
            XCTAssertTrue(cancel.isEnabled)
            XCTAssertTrue(cancel.isHittable)
            XCTAssertEqual(app.popUpButtons["invite-role"].value as? String, "Read-only")
            XCTAssertFalse(app.buttons["invite-continue"].isEnabled)
            XCTAssertTrue(app.checkBoxes["invite-list-work-notes"].isHittable)
            take("settings-sharing-new", width: width)
            app.typeKey(.escape, modifierFlags: [])
            XCTAssertTrue(app.sheets.firstMatch.waitForNonExistence(timeout: 5))
            XCTAssertTrue(all.wait(for: \.isHittable, toEqual: true, timeout: 5))
            all.click()
            XCTAssertTrue(personal.waitForExistence(timeout: 5))
            XCTAssertTrue(personal.wait(for: \.label, toEqual: "Personal · Only you", timeout: 5))
            XCTAssertTrue(window.frame.contains(personal.frame))
            take("settings-sharing-all", width: width)
        }
        func takeManagement(width: Int) {
            let guide = app.buttons["import-guide"]
            let manual = app.buttons["import-manual"]
            XCTAssertTrue(manual.waitForExistence(timeout: 10))
            XCTAssertLessThan(guide.frame.maxX, manual.frame.minX)
            XCTAssertEqual(guide.frame.midY, manual.frame.midY, accuracy: 2)
            XCTAssertTrue(window.frame.contains(manual.frame))
            let clear = app.buttons["manage-clear-calendar"].firstMatch
            XCTAssertTrue(clear.waitForExistence(timeout: 10))
            let remove = app.buttons["manage-delete-calendar"].firstMatch
            XCTAssertTrue(window.frame.contains(remove.frame))
            XCTAssertLessThan(clear.frame.maxX, remove.frame.minX)
            clear.click()
            XCTAssertTrue(app.buttons["manage-confirm"].waitForExistence(timeout: 5))
            take("settings-import-clear", width: width)
            app.typeKey(.escape, modifierFlags: [])
            XCTAssertTrue(app.sheets.firstMatch.waitForNonExistence(timeout: 5))
            XCTAssertTrue(clear.waitForExistence(timeout: 10))
            showImportFiles(app)
            XCTAssertTrue(window.frame.contains(app.buttons["import-files-calendar"].frame))
            take("settings-import-files", width: width)
            showImportTop(app)
            app.buttons["import-guide"].click()
            XCTAssertTrue(app.buttons["From a file"].waitForExistence(timeout: 5))
            take("settings-import-guide", width: width)
            app.buttons["From a file"].click()
            XCTAssertTrue(app.buttons["import-files-calendar"].waitForExistence(timeout: 10))
            take("settings-import-guide-calendar", width: width)
            app.buttons["guide-later"].click()
            assertImportHeading(app)
            // The guide temporarily replaces both sections. Wait for their fresh reads.
            XCTAssertTrue(text("No connected calendars.", in: app).waitForExistence(timeout: 5))
            XCTAssertTrue(app.buttons["import-files-tasks"].waitForExistence(timeout: 10))
        }
        func takeEventEditor(width: Int) {
            let title = titleField(app)
            let first = app.popUpButtons["event-reminder"]
            let second = app.popUpButtons["event-reminder-2"]
            func centerReminders() {
                let sheet = app.sheets.firstMatch
                let delta = sheet.frame.midY - (first.frame.midY + second.frame.midY) / 2
                scrollEditor(sheet, by: delta)
                XCTAssertTrue(first.wait(for: \.isHittable, toEqual: true, timeout: 5))
                XCTAssertTrue(second.wait(for: \.isHittable, toEqual: true, timeout: 5))
            }
            app.typeKey("n", modifierFlags: .command)
            XCTAssertTrue(title.waitForExistence(timeout: 5))
            let pills = ["personal", "work", "family"].map { app.buttons["event-calendar-" + $0] }
            for pill in pills {
                XCTAssertTrue(pill.isHittable)
                XCTAssertTrue(window.frame.contains(pill.frame))
            }
            XCTAssertTrue(pills[0].isSelected)
            XCTAssertLessThan(pills[0].frame.maxX, pills[1].frame.minX)
            XCTAssertLessThan(pills[1].frame.maxX, pills[2].frame.minX)
            take("calendar-new", width: width)
            replaceTitle("Concert", in: app)
            let search = openEventZone(app)
            XCTAssertTrue(window.frame.contains(search.frame))
            take("calendar-zone", width: width)
            app.typeKey(.escape, modifierFlags: [])
            XCTAssertTrue(search.waitForNonExistence(timeout: 5))
            XCTAssertEqual(title.value as? String, "Concert")
            addCustomReminder(in: app)
            centerReminders()
            XCTAssertEqual(first.value as? String, "15 minutes before")
            XCTAssertEqual(app.textFields["reminder-minutes-2"].value as? String, "45")
            take("calendar-reminders", width: width)
            let allDay = app.descendants(matching: .any)["eventAllDay"].firstMatch
            clickEditorControl(allDay, in: app)
            // A timed reminder also offers "1 day before". Verify the switch before using it.
            let onDay = XCTNSPredicateExpectation(predicate: NSPredicate(format: "value == %@", "On the day"), object: first)
            let converted = XCTWaiter.wait(for: [onDay], timeout: 5) == .completed
            XCTAssertTrue(converted, "Switching to all day should convert the first reminder")
            if converted {
                pick("1 day before", from: "event-reminder-2", in: app)
                centerReminders()
                XCTAssertEqual(first.value as? String, "On the day")
                XCTAssertEqual(second.value as? String, "1 day before")
                take("calendar-reminders-all-day", width: width)
            }
            app.buttons["Cancel"].firstMatch.click()
            XCTAssertTrue(title.waitForNonExistence(timeout: 5))
            event("Zahnarzt Müller", in: app).click()
            XCTAssertTrue(title.waitForExistence(timeout: 5))
            XCTAssertEqual(title.value as? String, "Zahnarzt Müller")
            take("calendar-edit", width: width)
            app.buttons["Cancel"].firstMatch.click()
            XCTAssertTrue(title.waitForNonExistence(timeout: 5))

            // The later December occurrence is the one on the 22nd.
            let meetings = buttons("Planning", in: app).allElementsBoundByIndex
            guard let planning = meetings.max(by: { $0.frame.midY < $1.frame.midY }) else {
                return XCTFail("Missing Planning")
            }
            planning.click()
            XCTAssertTrue(title.waitForExistence(timeout: 5))
            expandRepeat(in: app)
            XCTAssertEqual(app.textFields["repeat-interval"].value as? String, "2")
            app.radioButtons["After"].click()
            let count = app.textFields["repeat-count"]
            XCTAssertTrue(count.isEnabled)
            XCTAssertEqual(count.value as? String, "10")
            XCTAssertTrue(count.isHittable)
            take("calendar-repeat", width: width)
            app.buttons["Cancel"].firstMatch.click()
            XCTAssertTrue(title.waitForNonExistence(timeout: 5))
        }
        func takePicker(width: Int) {
            app.buttons["page-title"].click()
            let december = app.buttons["calendar-month-12"]
            XCTAssertTrue(december.waitForExistence(timeout: 5))
            XCTAssertTrue(window.frame.contains(december.frame))
            let year = app.descendants(matching: .any)["calendar-year"].firstMatch.frame
            XCTAssertEqual(year.width, 230, accuracy: 3)
            XCTAssertEqual(year.height, 40, accuracy: 2)
            XCTAssertEqual(year.minY - (window.frame.maxY - 800), width == 768 ? 125 : 126, accuracy: 3)
            take("calendar-picker", width: width)
            app.typeKey(.escape, modifierFlags: [])
            XCTAssertTrue(december.waitForNonExistence(timeout: 5))
        }
        func takeSearch(width: Int) {
            let marker = event("Office closed", in: app)
            XCTAssertTrue(marker.waitForExistence(timeout: 5))
            let position = marker.frame
            app.buttons["calendar-search-button"].click()
            let search = app.textFields["search"]
            type("l", into: search)
            XCTAssertTrue(app.buttons.matching(NSPredicate(format: "identifier == 'event-result'")).firstMatch.waitForExistence(timeout: 5))
            XCTAssertEqual(marker.frame, position)
            take("calendar-search", width: width)
            type("xyz", into: search)
            XCTAssertTrue(text("No results", in: app).waitForExistence(timeout: 5))
            XCTAssertEqual(marker.frame, position)
            take("calendar-search-none", width: width)
            search.click()
            app.typeKey(.escape, modifierFlags: [])
            XCTAssertTrue(text("No results", in: app).waitForNonExistence(timeout: 5))
            XCTAssertTrue(search.waitForNonExistence(timeout: 5))
            XCTAssertEqual(marker.frame, position)
        }

        func checkCalendar(week: Bool) {
            // The picture job crops to the bottom 800 points. The segmented control has a 1pt border.
            let lens = app.buttons["calendar-search-button"].frame
            let switcher = app.buttons["Week"].frame
            let gridTop = switcher.maxY + 1 + 12 - (window.frame.maxY - 800)
            let title = app.buttons["page-title"].frame
            let today = app.buttons["Today"].frame
            XCTAssertEqual(title.midY, today.midY, accuracy: 3)
            XCTAssertEqual(today.height, 40, accuracy: 2)
            XCTAssertEqual(switcher.height, 40, accuracy: 2)
            XCTAssertEqual(lens.midY, switcher.midY, accuracy: 2)
            XCTAssertEqual(switcher.minX - lens.maxX, 9, accuracy: 2)
            if window.frame.width < 900 {
                XCTAssertEqual(gridTop, 166, accuracy: 3)
                XCTAssertGreaterThan(switcher.minY, today.maxY)
            } else {
                XCTAssertEqual(gridTop, 118, accuracy: 3)
            }
            if week {
                // Monday's 09:30 appointment starts just inside the first column after the hour labels.
                let meetings = buttons("Stand-up", in: app).allElementsBoundByIndex
                guard let first = meetings.min(by: { $0.frame.minX < $1.frame.minX }) else {
                    return XCTFail("Missing Stand-up in Week")
                }
                XCTAssertEqual(first.frame.minX - window.frame.minX, window.frame.width < 900 ? 151 : 335, accuracy: 3)
                XCTAssertTrue(first.label.contains("9:30"), first.label)
                let planning = event("Planning", in: app)
                XCTAssertTrue(planning.label.contains("2:00 PM"), planning.label)
                XCTAssertEqual(planning.frame.height, 72, accuracy: 2)
                XCTAssertEqual(planning.frame.width, window.frame.width < 900 ? 80 : 124, accuracy: 2)
                let holiday = event("Office closed", in: app).frame
                XCTAssertEqual(holiday.height, 20, accuracy: 1)
                XCTAssertEqual(holiday.minY - (window.frame.maxY - 800), gridTop + 57, accuracy: 2)
            } else {
                // In the December fixture, Lisbon spans Fri–Sun, then Mon–Tue.
                // Late train starts below it on Friday and spans two days.
                let trip = buttons("Lisbon", in: app).allElementsBoundByIndex.map { $0.frame }.sorted { $0.minY < $1.minY }
                guard trip.count == 2 else { return XCTFail("Expected both weeks of Lisbon") }
                let train = event("Late train", in: app).frame
                let appointment = event("Zahnarzt Müller", in: app).frame
                let column = (window.frame.width - (window.frame.width < 900 ? 56 : 240) - 34) / 7
                XCTAssertEqual(appointment.height, 18, accuracy: 1)
                XCTAssertEqual(appointment.width, column - 23, accuracy: 2)
                // Five equal rows between the grid border and the bottom content padding.
                let rowHeight = (800 - gridTop - 16 - 2) / 5
                let thirdWeek = gridTop + 1 + 2 * rowHeight
                XCTAssertEqual(trip[0].minY - (window.frame.maxY - 800), thirdWeek + 20, accuracy: 2)
                XCTAssertEqual(trip[1].minY - trip[0].minY, rowHeight, accuracy: 2)
                XCTAssertEqual(trip[0].width, 3 * column - 49, accuracy: 2)
                XCTAssertEqual(trip[1].width, 2 * column - 36, accuracy: 2)
                XCTAssertEqual(train.minX, trip[0].minX, accuracy: 1)
                XCTAssertEqual(train.minY - trip[0].minY, 20, accuracy: 1)
                let planning = buttons("Planning", in: app).allElementsBoundByIndex.map { $0.frame }
                guard let last = planning.max(by: { $0.minY < $1.minY }) else { return XCTFail("Missing Planning") }
                XCTAssertEqual(last.minY - trip[1].minY, 20, accuracy: 1)
            }
        }
        func menu(_ name: String, _ button: String, _ item: String) {
            app.buttons[button].click()
            XCTAssertTrue(app.buttons[item].waitForExistence(timeout: 5), app.debugDescription)
            if name == "calendar-menu-shared" {
                XCTAssertTrue(text("Only an admin of this shared calendar can delete it.", in: app).exists)
                XCTAssertFalse(app.buttons["Delete calendar"].isEnabled)
            }
            take(name)
            app.typeKey(.escape, modifierFlags: [])
            XCTAssertTrue(app.buttons[item].waitForNonExistence(timeout: 5), app.debugDescription)
        }

        XCTAssertTrue(app.staticTexts["week-number"].exists, app.debugDescription)
        take("calendar-week")
        checkCalendar(week: true)
        takePicker(width: 1280)
        event("Planning", in: app).hover()
        take("calendar-hover-event", keepsPointer: true)
        app.buttons["Today"].hover()
        take("calendar-hover-button", keepsPointer: true)
        app.buttons["Previous"].click()
        XCTAssertTrue(event("Late train", in: app).waitForExistence(timeout: 5), app.debugDescription)
        take("calendar-week-previous")
        app.buttons["Today"].click()
        app.buttons["Month"].click()
        XCTAssertTrue(app.descendants(matching: .any)["month-today"].firstMatch.waitForExistence(timeout: 5))
        assertFullMonthRow(app)
        take("calendar-month")
        checkCalendar(week: false)
        takeEventEditor(width: 1280)
        app.typeKey("3", modifierFlags: .command)
        take("experimental-agenda")
        app.buttons["Week"].click()
        takeSearch(width: 1280)
        menu("calendar-menu-default", "Open Personal actions", "Change color")
        menu("calendar-menu", "Open Work actions", "Change color")
        menu("calendar-menu-shared", "Open Team holidays actions", "Change color")
        app.checkBoxes["Work"].click()
        take("calendar-hidden")
        app.checkBoxes["Work"].click()
        menu("shell-theme-menu", "Toggle theme", "System")
        func focused(_ label: String) -> Bool {
            XCUIApplication().debugDescription.split(separator: "\n").contains {
                $0.contains("label: '\(label)'") && $0.contains("Keyboard Focused")
            }
        }
        // A button can receive keys even when XCTest omits the focus flag after a click.
        // Verify the actual destinations of Escape and Tab by opening each menu with the keyboard.
        app.typeKey(.return, modifierFlags: [])
        XCTAssertTrue(app.buttons["System"].waitForExistence(timeout: 5))
        app.typeKey(.escape, modifierFlags: [])
        XCTAssertTrue(app.buttons["System"].waitForNonExistence(timeout: 5))
        app.typeKey(.space, modifierFlags: [])
        XCTAssertTrue(app.buttons["System"].waitForExistence(timeout: 5))
        app.typeKey(.tab, modifierFlags: [])
        XCTAssertTrue(app.buttons["System"].waitForNonExistence(timeout: 5))
        app.typeKey(.space, modifierFlags: [])
        XCTAssertTrue(app.buttons["Log out"].waitForExistence(timeout: 5), app.debugDescription)
        app.typeKey(.escape, modifierFlags: [])
        XCTAssertTrue(app.buttons["Log out"].waitForNonExistence(timeout: 5))

        menu("shell-account-menu", "User menu", "Log out")
        app.buttons["Sync now"].hover()
        take("shell-sync", keepsPointer: true)
        for (name, button) in [("theme", "Toggle theme"), ("new-calendar", "New calendar"),
                               ("actions", "Open Personal actions"), ("month", "Previous month")] {
            app.buttons[button].hover()
            take("hint-\(name)", keepsPointer: true)
        }
        app.buttons["Contacts"].hover()
        take("shell-hover-navigation", keepsPointer: true)
        window.coordinate(withNormalizedOffset: CGVector(dx: 0.999, dy: 0.02)).hover()
        for _ in 0..<40 {
            if focused("Contacts") { break }
            app.typeKey(.tab, modifierFlags: [])
        }
        XCTAssertTrue(focused("Contacts"), app.debugDescription)
        take("shell-focus-navigation")

        func takeNotebookFilters(width: Int) {
            let narrow = width == 768
            let expand = app.buttons["Expand sidebar"]
            let collapse = app.buttons["Collapse sidebar"]
            let trip = noteRow("Lisbon in December", in: app)
            let plan = noteRow("Planning", in: app)
            let clear = app.buttons["Show all notebooks"]
            if narrow {
                app.buttons["Manage notebooks"].click()
                XCTAssertTrue(collapse.waitForExistence(timeout: 5))
            }
            let work = app.buttons["notebook-filter-work-notes"]
            XCTAssertTrue(work.waitForExistence(timeout: 5))
            work.click()
            XCTAssertTrue(trip.waitForNonExistence(timeout: 5))
            XCTAssertTrue(plan.waitForExistence(timeout: 5))
            XCTAssertTrue(work.isSelected)
            if narrow { collapse.click() }
            XCTAssertTrue(clear.waitForExistence(timeout: 5))
            take("notes-notebook", width: width)

            if narrow { expand.click() }
            app.buttons["Open Personal Notes actions"].click()
            app.buttons["Add to selection"].click()
            XCTAssertTrue(trip.waitForExistence(timeout: 5))
            XCTAssertTrue(plan.exists)
            XCTAssertTrue(work.isSelected)
            XCTAssertTrue(app.buttons["Personal Notes"].firstMatch.isSelected)
            if narrow { collapse.click() }
            XCTAssertTrue((narrow ? expand : collapse).waitForExistence(timeout: 5))
            XCTAssertTrue(window.frame.contains(clear.frame))
            XCTAssertEqual(window.frame.width, CGFloat(width), accuracy: 1)
            take("notes-filter", width: width)
            clear.click()
            XCTAssertTrue(clear.waitForNonExistence(timeout: 5))
        }

        func takeNotePreview(width: Int) {
            noteRow("Lisbon in December", in: app).click()
            XCTAssertTrue(app.staticTexts["note-text"].waitForExistence(timeout: 5))
            take("notes-reader", width: width)
            app.buttons["Edit"].firstMatch.click()
            XCTAssertTrue(titleField(app).waitForExistence(timeout: 5))
            let notebook = app.popUpButtons["move-notebook"]
            XCTAssertTrue(notebook.waitForExistence(timeout: 5))
            XCTAssertEqual(notebook.value as? String, "Personal Notes")
            XCTAssertTrue(window.frame.contains(notebook.frame))
            assertNoteSplit(app, width: width, preview: false)
            take("notes-editor", width: width)
            app.buttons["Preview"].click()
            XCTAssertTrue(app.staticTexts["note-text"].waitForExistence(timeout: 5))
            assertNoteSplit(app, width: width, preview: true)
            take("notes-preview", width: width)
            app.buttons["Show source"].click()
            XCTAssertTrue(app.textViews["note-body"].waitForExistence(timeout: 5))
            app.buttons["Done"].firstMatch.click()
            XCTAssertTrue(titleField(app).waitForNonExistence(timeout: 5))
        }

        let pages = [("tasks", "Tasks"), ("notes", "Notes"), ("contacts", "Contacts"), ("calendar", "Calendar")]
        for (name, page) in pages.dropLast() {
            app.buttons[page].click()
            if name == "notes" {
                XCTAssertTrue(noteRow("Lisbon in December", in: app).waitForExistence(timeout: 5))
            }
            if name == "tasks" {
                XCTAssertTrue(text("Tax return", in: app).waitForExistence(timeout: 5))
            }
            take("\(name)-list")
            if name == "contacts" { takeContact(width: 1280) }
            if name == "tasks" {
                text("Tax return", in: app).hover()
                XCTAssertTrue(app.buttons["Edit task"].firstMatch.waitForExistence(timeout: 5))
                take("tasks-hover", keepsPointer: true)
                takeTaskMove(width: 1280)
                let tax = text("Tax return", in: app)
                tax.click()
                let description = app.textViews["task-description"]
                XCTAssertTrue(description.waitForExistence(timeout: 5))
                takeLabelColor(width: 1280)
                menu("tasks-priority", "task-priority", "Urgent")
                tax.click()
                XCTAssertTrue(description.waitForNonExistence(timeout: 5))
                let search = app.textFields["search"]
                type("plan", into: search)
                XCTAssertTrue(text("Tax return", in: app).waitForNonExistence(timeout: 5))
                take("tasks-search")
                type("xyz", into: search)
                XCTAssertTrue(text("No tasks match your search", in: app).waitForExistence(timeout: 5))
                take("tasks-search-none")
                app.typeKey(.escape, modifierFlags: [])
                XCTAssertTrue(text("Tax return", in: app).waitForExistence(timeout: 5))
                type("Buy flowers", into: app.textFields["quick-task"])
                app.buttons["quick-due"].click()
                XCTAssertTrue(app.buttons["Tomorrow"].waitForExistence(timeout: 5))
                take("tasks-quick-add")
                app.buttons["Tomorrow"].click()
                take("tasks-quick-add-due")
            }
            if name == "notes" {
                XCTAssertFalse(app.buttons["Manage notebooks"].exists)
                takeNotePreview(width: 1280)
                noteRow("Planning", in: app).click()
                XCTAssertTrue(app.buttons["Edit"].firstMatch.waitForExistence(timeout: 5))
                app.buttons["Edit"].firstMatch.click()
                XCTAssertTrue(titleField(app).waitForExistence(timeout: 5))
                XCTAssertEqual(titleField(app).value as? String, "Planning")
                menu("notes-actions", "Note actions", "Delete note…")
                XCTAssertTrue(app.popUpButtons["move-notebook"].waitForExistence(timeout: 5))
                pick("Personal Notes", from: "move-notebook", in: app)
                XCTAssertTrue(app.buttons["move-note"].waitForExistence(timeout: 5))
                take("notes-move")
                app.buttons["Cancel move"].click()
                XCTAssertFalse(app.buttons["move-note"].exists)
                app.buttons["Done"].firstMatch.click()
                XCTAssertTrue(titleField(app).waitForNonExistence(timeout: 5))
                takeNotebookFilters(width: 1280)
                let field = app.textFields["search"]
                type("plan", into: field)
                XCTAssertTrue(noteRow("Empty page", in: app).waitForNonExistence(timeout: 5))
                take("notes-search")
                type("xyz", into: field)
                XCTAssertTrue(text("No matching notes", in: app).waitForExistence(timeout: 5))
                take("notes-search-none")
                app.typeKey(.escape, modifierFlags: [])
            }
        }
        app.buttons["Admin"].click()
        XCTAssertTrue(text("Server responded", in: app).waitForExistence(timeout: 5))
        take("admin-page")
        app.buttons["Settings"].firstMatch.click()
        XCTAssertTrue(app.staticTexts["Profile"].waitForExistence(timeout: 5))
        take("app-settings")
        take("settings-account")
        for name in ["security", "region", "calendar", "appearance", "extras", "sharing", "import",
                     "export", "mobile", "desktop", "experimental", "report"] {
            app.buttons["settings-" + name].click()
            if name == "security" { checkSecurity() }
            if name == "extras" { takeBirthdays(width: 1280) }
            if name == "import" {
                assertImportHeading(app)
                XCTAssertTrue(text("No connected calendars.", in: app).waitForExistence(timeout: 5))
                XCTAssertTrue(app.buttons["import-files-tasks"].waitForExistence(timeout: 10))
                takeManagement(width: 1280)
            }
            if name == "export" {
                XCTAssertTrue(app.buttons["export-notes"].waitForExistence(timeout: 10))
                let first = app.buttons["export-calendar"].frame
                let second = app.buttons["export-tasks"].frame
                XCTAssertEqual(second.minY - first.minY, 125, accuracy: 2)
            }
            if name == "sharing" { takeSharing(width: 1280) } else { take("settings-" + name) }
            if name == "experimental" { takeHolidays(width: 1280) }
            if name == "report" {
                let preview = app.buttons["report-preview"]
                let details = app.staticTexts["report-details"]
                XCTAssertFalse(details.exists)
                preview.click()
                XCTAssertTrue(details.waitForExistence(timeout: 5))
                let summary = details.label + (details.value as? String ?? "")
                XCTAssertTrue(summary.contains("Waiting changes:"))
                XCTAssertTrue(summary.contains("Queue errors:"))
                XCTAssertFalse(summary.contains("@"))
                take("settings-report-details")
                preview.click()
                XCTAssertFalse(details.exists)
            }
        }
        app.typeKey("1", modifierFlags: [.command, .option])
        func takeCalendarNames(width: Int) {
            let add = app.buttons["New calendar"]
            let actions = app.buttons["Open Work actions"]
            let listName = app.textFields["list-name"]
            let left = window.frame.minX
            XCTAssertTrue(add.waitForExistence(timeout: 5))
            add.click()
            XCTAssertTrue(listName.waitForExistence(timeout: 5), app.debugDescription)
            type("Sport", into: listName)
            app.buttons["Emerald"].click()
            XCTAssertTrue(app.buttons["create-list"].isHittable)
            XCTAssertTrue(app.buttons["cancel-list"].isHittable)
            listName.click()
            take("calendar-add", width: width)
            XCTAssertEqual(add.frame.midX - left, 208, accuracy: 1)
            XCTAssertEqual(actions.frame.midX - left, 201, accuracy: 1)
            // AppKit reports the editable area inside the horizontal padding.
            XCTAssertEqual(listName.frame.midX - left, 114.5, accuracy: 2)
            XCTAssertGreaterThanOrEqual(listName.frame.width, 180)
            app.typeKey(.escape, modifierFlags: [])
            XCTAssertTrue(listName.waitForNonExistence(timeout: 5))
            actions.click()
            app.buttons["Rename"].click()
            XCTAssertTrue(listName.waitForExistence(timeout: 5), app.debugDescription)
            take("calendar-rename", width: width)
            XCTAssertEqual(add.frame.midX - left, 218, accuracy: 1)
            XCTAssertEqual(actions.frame.midX - left, 211, accuracy: 1)
            XCTAssertEqual(listName.frame.midX - left, 109.5, accuracy: 2)
            XCTAssertGreaterThanOrEqual(listName.frame.width, 130)
            XCTAssertEqual(listName.value as? String, "Work")
            app.typeKey(.escape, modifierFlags: [])
            XCTAssertTrue(listName.waitForNonExistence(timeout: 5))
        }
        takeCalendarNames(width: 1280)

        app.buttons["Collapse sidebar"].click()
        // The first move after the sidebar has become narrow does not count as one.
        app.buttons["Notes"].hover()
        app.buttons["Contacts"].hover()
        take("shell-collapsed-hover", keepsPointer: true)
        for (name, page) in pages {
            app.buttons[page].click()
            take("shell-collapsed-\(name)")
        }
        app.buttons["Expand sidebar"].click()

        // These have no picture of the web app beside them. They are for looking at.
        create("refused", in: app)
        app.buttons["Save"].click()
        XCTAssertTrue(problem(app).waitForExistence(timeout: 5), app.debugDescription)
        take("app-editor")
        replaceTitle("unconfirmed conflict", in: app)
        saveWithoutAnswer(in: app)
        take("app-banner")
        app.buttons["Check Again"].click()
        XCTAssertTrue(app.windows.buttons["Discard"].firstMatch.waitForExistence(timeout: 5), app.debugDescription)
        take("app-question")
        choose("Discard", in: app)
        XCTAssertTrue(app.windows.buttons["Discard"].firstMatch.waitForNonExistence(timeout: 5))
        func takeReplica(width: Int) {
            app.typeKey("1", modifierFlags: [.command, .option])
            changeAccount(to: "replica", server: "https://sync.example.com", shows: nil, in: app)
            let paused = text("Design review · update · Paused", in: app)
            XCTAssertTrue(paused.waitForExistence(timeout: 5))
            let toggle = app.buttons[width == 768 ? "Collapse sidebar" : "Expand sidebar"]
            if toggle.exists { toggle.click() }
            XCTAssertEqual(window.frame.width, CGFloat(width), accuracy: 1)
            XCTAssertTrue(text("Location · Proposed Room 2", in: app).exists)
            XCTAssertTrue(window.frame.contains(paused.frame))
            for id in ["replica-keep", "replica-apply"] {
                let action = app.buttons[id]
                XCTAssertTrue(action.waitForExistence(timeout: 5), app.debugDescription)
                XCTAssertTrue(action.isEnabled && action.isHittable, id)
            }
            take("calendar-replica", width: width)
            app.buttons["replica-apply"].click()
            let confirm = app.buttons["replica-confirm"]
            XCTAssertTrue(confirm.waitForExistence(timeout: 5))
            XCTAssertTrue(confirm.isHittable)
            take("calendar-replica-confirm", width: width)
            app.typeKey(.escape, modifierFlags: [])
            XCTAssertTrue(confirm.waitForNonExistence(timeout: 5))
            XCTAssertTrue(app.buttons["replica-apply"].exists)
        }
        func takeConnections(width: Int) {
            app.typeKey("1", modifierFlags: [.command, .option])
            changeAccount(to: "connected", shows: nil, in: app)
            XCTAssertTrue(app.buttons["Settings"].firstMatch.waitForExistence(timeout: 5))
            let status = app.checkBoxes["provider-visibility"]
            XCTAssertTrue(status.waitForExistence(timeout: 5))
            let toggle = app.buttons[width == 768 ? "Collapse sidebar" : "Expand sidebar"]
            if toggle.exists { toggle.click() }
            XCTAssertTrue(window.frame.contains(status.frame))
            XCTAssertGreaterThan(status.frame.minY, app.buttons["calendar-search-button"].frame.maxY)
            app.buttons["Week"].click()
            app.buttons["Today"].click()
            let visit = event("Studio visit", in: app)
            XCTAssertTrue(visit.waitForExistence(timeout: 5))
            take("calendar-connected", width: width)
            visit.click()
            XCTAssertTrue(connectedHeading(in: app).waitForExistence(timeout: 5), app.debugDescription)
            take("calendar-connected-event", width: width)
            app.buttons["Done"].click()
            XCTAssertTrue(titleField(app).waitForNonExistence(timeout: 5))
            openImport(app)
            XCTAssertTrue(text("Studio", in: app).waitForExistence(timeout: 5))
            XCTAssertTrue(window.frame.contains(app.buttons["connections-manage"].frame))
            take("settings-import-connected", width: width)
        }
        func takeFreePlan(width: Int) {
            openDemoFreePlan(app)
            XCTAssertEqual(window.frame.width, CGFloat(width), accuracy: 1)
            let picker = app.popUpButtons["free-list-calendar"]
            let first = app.checkBoxes["free-note-0"]
            XCTAssertTrue(window.frame.contains(picker.frame))
            XCTAssertTrue(window.frame.contains(first.frame))
            XCTAssertLessThan(picker.frame.maxY, first.frame.minY)
            take("settings-free", width: width)
            if width == 768 { app.buttons["settings-back"].click() }
            app.buttons["settings-extras"].click()
            XCTAssertTrue(app.staticTexts["birthdays-premium"].waitForExistence(timeout: 5))
            XCTAssertFalse(app.checkBoxes["birthdays-calendar"].exists)
            take("settings-birthdays-free", width: width)
        }
        func takeTrial(width: Int) {
            app.typeKey("1", modifierFlags: [.command, .option])
            changeAccount(to: "trial", shows: nil, in: app)
            let trial = app.buttons["trial-status"]
            XCTAssertTrue(trial.waitForExistence(timeout: 5))
            let compact = width == 768
            let toggle = app.buttons[compact ? "Collapse sidebar" : "Expand sidebar"]
            if toggle.exists { toggle.click() }
            XCTAssertTrue(app.buttons[compact ? "Expand sidebar" : "Collapse sidebar"].waitForExistence(timeout: 5))
            XCTAssertEqual(window.frame.width, CGFloat(width), accuracy: 1)
            XCTAssertTrue(window.frame.contains(trial.frame))
            XCTAssertGreaterThanOrEqual(trial.frame.height, 44)
            XCTAssertLessThanOrEqual(trial.frame.maxY, app.buttons["Settings"].firstMatch.frame.minY)
            if compact { trial.hover() }
            take("trial-status", width: width, keepsPointer: compact)
            trial.click()
            XCTAssertTrue(text("Account access", in: app).waitForExistence(timeout: 5))
            take("settings-trial", width: width)
        }
        func takeEnded(width: Int) {
            for name in ["trial-ended", "access-ended"] {
                app.typeKey("1", modifierFlags: [.command, .option])
                changeAccount(to: name, shows: nil, in: app)
                let subscription = app.buttons["ended-subscription"]
                XCTAssertTrue(subscription.waitForExistence(timeout: 5))
                let compact = width == 768
                let toggle = app.buttons[compact ? "Collapse sidebar" : "Expand sidebar"]
                if toggle.exists { toggle.click() }
                XCTAssertTrue(app.buttons[compact ? "Expand sidebar" : "Collapse sidebar"].waitForExistence(timeout: 5))
                XCTAssertEqual(window.frame.width, CGFloat(width), accuracy: 1)
                let banner = app.staticTexts["ended-banner"]
                let export = app.buttons["ended-export"]
                XCTAssertTrue(window.frame.contains(banner.frame))
                XCTAssertLessThanOrEqual(banner.frame.maxX, subscription.frame.minX)
                XCTAssertLessThanOrEqual(subscription.frame.maxX, export.frame.minX)
                XCTAssertTrue(window.frame.contains(export.frame))
                take(name, width: width)
                subscription.click()
                XCTAssertTrue(app.staticTexts["ended-title"].waitForExistence(timeout: 5))
                XCTAssertFalse(banner.exists)
                XCTAssertTrue(export.isHittable)
                take("settings-" + name, width: width)
            }
        }
        func takeSignIn(width: Int) {
            signOut(app)
            let username = app.textFields["username"]
            XCTAssertTrue(username.waitForExistence(timeout: 5), app.debugDescription)
            XCTAssertEqual(window.frame.width, CGFloat(width), accuracy: 1)
            XCTAssertEqual(username.frame.midX, window.frame.midX, accuracy: 2)
            XCTAssertTrue(app.buttons["Show password"].isHittable)
            take("signin-form", width: width)
            app.buttons["Own server"].click()
            let server = app.textFields["server"]
            XCTAssertTrue(server.waitForExistence(timeout: 5))
            XCTAssertTrue(server.isHittable)
            take("signin-server", width: width)
            app.buttons["signup-own"].click()
            let create = app.buttons["signup-create"]
            XCTAssertTrue(create.waitForExistence(timeout: 5))
            XCTAssertTrue(window.frame.contains(create.frame))
            XCTAssertFalse(create.isEnabled)
            XCTAssertTrue(app.secureTextFields["signup-password"].exists)
            XCTAssertTrue(app.secureTextFields["signup-confirmPassword"].exists)
            take("signup-server", width: width)
            app.buttons["signup-cancel"].click()
            XCTAssertTrue(server.waitForExistence(timeout: 5))
            app.buttons["use-hosted"].click()
            XCTAssertTrue(server.waitForNonExistence(timeout: 5))
            type("Sample only", into: app.secureTextFields["password"])
            app.buttons["Show password"].click()
            XCTAssertTrue(app.buttons["Hide password"].waitForExistence(timeout: 5))
            XCTAssertEqual(app.textFields["password"].value as? String, "Sample only")
            take("signin-reveal", width: width)
            app.buttons["Hide password"].click()
        }
        takeTwoFactor(width: 1280)
        takeReplica(width: 1280)
        takeConnections(width: 1280)
        takeFreePlan(width: 1280)
        takeTrial(width: 1280)
        takeEnded(width: 1280)
        takeSignIn(width: 1280)

        app.launchArguments = ["--demo", "--narrow-window"]
        app.launch()
        XCTAssertTrue(event("Stand-up", in: app).waitForExistence(timeout: 30))
        XCTAssertEqual(window.frame.width, 768, accuracy: 1)
        if app.buttons["Collapse sidebar"].exists { app.buttons["Collapse sidebar"].click() }
        XCTAssertTrue(app.buttons["Expand sidebar"].waitForExistence(timeout: 5))
        Thread.sleep(forTimeInterval: 0.6)
        screenshot(app, "calendar-week-\(theme)-768")
        checkCalendar(week: true)
        takePicker(width: 768)
        takeSearch(width: 768)
        app.buttons["Expand sidebar"].click()
        takeCalendarNames(width: 768)
        app.buttons["Collapse sidebar"].click()
        XCTAssertTrue(app.buttons["Expand sidebar"].waitForExistence(timeout: 5))
        app.buttons["Month"].click()
        XCTAssertTrue(app.descendants(matching: .any)["month-today"].firstMatch.waitForExistence(timeout: 5))
        assertFullMonthRow(app)
        Thread.sleep(forTimeInterval: 0.6)
        screenshot(app, "calendar-month-\(theme)-768")
        checkCalendar(week: false)
        takeEventEditor(width: 768)
        app.typeKey("2", modifierFlags: [.command, .option])
        XCTAssertTrue(text("Tax return", in: app).waitForExistence(timeout: 5))
        XCTAssertTrue(app.textFields["quick-task"].isHittable)
        XCTAssertTrue(window.frame.contains(app.buttons["Add"].frame))
        Thread.sleep(forTimeInterval: 0.6)
        screenshot(app, "tasks-list-\(theme)-768")
        takeTaskMove(width: 768)
        text("Tax return", in: app).click()
        XCTAssertTrue(app.textViews["task-description"].waitForExistence(timeout: 5))
        takeLabelColor(width: 768)
        text("Tax return", in: app).click()
        XCTAssertTrue(app.textViews["task-description"].waitForNonExistence(timeout: 5))
        app.buttons["Notes"].click()
        XCTAssertTrue(noteRow("Lisbon in December", in: app).waitForExistence(timeout: 5))
        XCTAssertTrue(app.buttons["Manage notebooks"].isHittable)
        take("notes-list", width: 768)
        takeNotePreview(width: 768)
        takeNotebookFilters(width: 768)
        app.buttons["Contacts"].click()
        takeContact(width: 768)
        app.buttons["Settings"].firstMatch.click()
        let back = app.buttons["settings-back"]
        for name in ["account", "security", "calendar", "region", "appearance", "extras", "sharing", "import", "experimental"] {
            let topic = app.buttons["settings-" + name]
            XCTAssertTrue(topic.waitForExistence(timeout: 5))
            topic.click()
            XCTAssertTrue(back.waitForExistence(timeout: 5))
            switch name {
            case "account": XCTAssertTrue(app.staticTexts["Profile"].waitForExistence(timeout: 5))
            case "security": checkSecurity()
            case "calendar": XCTAssertTrue(app.popUpButtons["default-reminder"].waitForExistence(timeout: 5))
            case "region": XCTAssertTrue(app.buttons["default-zone"].waitForExistence(timeout: 5))
            case "import":
                assertImportHeading(app)
                XCTAssertTrue(text("No connected calendars.", in: app).waitForExistence(timeout: 5))
                XCTAssertTrue(app.buttons["import-files-tasks"].waitForExistence(timeout: 10))
                takeManagement(width: 768)
            case "extras": takeBirthdays(width: 768)
            case "sharing": takeSharing(width: 768)
            case "experimental": XCTAssertTrue(app.checkBoxes["offline-copy"].waitForExistence(timeout: 5))
            default: XCTAssertTrue(app.buttons["accent-emerald"].waitForExistence(timeout: 5))
            }
            if name != "sharing" { take("settings-" + name, width: 768) }
            if name == "experimental" { takeHolidays(width: 768) }
            XCTAssertEqual(back.frame.midY - (window.frame.maxY - 800), 86, accuracy: 3)
            back.click()
        }
        takeTwoFactor(width: 768)
        takeReplica(width: 768)
        takeConnections(width: 768)
        takeFreePlan(width: 768)
        takeTrial(width: 768)
        takeEnded(width: 768)
        takeSignIn(width: 768)
    }
}

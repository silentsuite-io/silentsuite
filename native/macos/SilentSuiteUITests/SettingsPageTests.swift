// SPDX-License-Identifier: AGPL-3.0-only
import XCTest

final class SettingsPageTests: AppTestCase {
    func testPublicHolidaysAreLocalAndReadOnly() {
        continueAfterFailure = false
        let app = XCUIApplication()
        app.launchEnvironment["SILENTSUITE_DEMO_NOW"] = "2026-12-24T10:05"
        app.launchArguments = ["--demo"]
        app.launch()
        XCTAssertTrue(event("Stand-up", in: app).waitForExistence(timeout: 30))
        XCTAssertFalse(event("Christmas Day", in: app).exists)
        openExperimental(app)
        let country = app.popUpButtons["holiday-country"]
        XCTAssertTrue(country.wait(for: \.isEnabled, toEqual: true, timeout: 10))
        let highlight = app.checkBoxes["holiday-highlight"]
        XCTAssertEqual(highlight.value as? Int, 0)
        pick("Germany", from: "holiday-country", in: app)
        XCTAssertTrue(text("Choose a state or region to show holidays.", in: app).waitForExistence(timeout: 5))
        pick("Berlin", from: "holiday-region", in: app)
        app.typeKey("1", modifierFlags: [.command, .option])
        let christmas = event("Christmas Day", in: app)
        XCTAssertTrue(christmas.waitForExistence(timeout: 5))
        XCTAssertFalse(christmas.isEnabled)
        screenshot(app, "calendar-holidays")
        app.buttons["Month"].click()
        XCTAssertTrue(app.descendants(matching: .any)["month-today"].firstMatch.waitForExistence(timeout: 5))
        XCTAssertTrue(christmas.exists)
        openExperimental(app)
        XCTAssertTrue(highlight.waitForExistence(timeout: 5))
        highlight.click()
        XCTAssertEqual(highlight.value as? Int, 1)
        pick("None", from: "holiday-country", in: app)
        XCTAssertFalse(app.popUpButtons["holiday-region"].exists)
        app.typeKey("1", modifierFlags: [.command, .option])
        XCTAssertTrue(event("Stand-up", in: app).waitForExistence(timeout: 5))
        XCTAssertFalse(christmas.exists)
    }

    func testAdminUsesOwnServerAndDoesNotOpenAutomatically() {
        let app = launchDemo()
        app.buttons["Admin"].click()
        XCTAssertTrue(text("Server responded", in: app).waitForExistence(timeout: 5))
        XCTAssertEqual(app.state, .runningForeground)
        app.buttons["Calendar"].click()
        changeAccount(to: "offline", server: "https://sync.example.com/Team/", in: app)
        app.buttons["Admin"].click()
        let panel = app.buttons["Open admin panel"]
        XCTAssertTrue(panel.waitForExistence(timeout: 5))
        XCTAssertEqual(panel.value as? String, "https://sync.example.com/Team/admin/")
        XCTAssertTrue(text("Server unreachable", in: app).waitForExistence(timeout: 5))
        app.buttons["Re-check"].click()
        XCTAssertTrue(text("Server unreachable", in: app).waitForExistence(timeout: 5))
        XCTAssertEqual(app.buttons["Open admin panel"].value as? String, "https://sync.example.com/Team/admin/")
        XCTAssertEqual(app.state, .runningForeground)
        app.buttons["Calendar"].click()
        changeAccount(to: "hosted", in: app)
        XCTAssertFalse(app.buttons["Admin"].exists)
    }

    private func activate(_ id: String, in app: XCUIApplication) {
        for _ in 0..<45 {
            if app.debugDescription.split(separator: "\n").contains(where: {
                $0.contains("Keyboard Focused") && $0.contains("identifier: '\(id)'")
            }) {
                app.typeKey(.space, modifierFlags: [])
                return
            }
            app.typeKey(.tab, modifierFlags: [])
        }
        XCTFail("Could not reach \(id) with Tab")
    }

    private func openNarrowSettingsIndex(_ app: XCUIApplication) {
        // Command-comma opens Profile, even when the section list is a separate page.
        app.typeKey(",", modifierFlags: .command)
        let back = app.buttons["settings-back"]
        XCTAssertTrue(back.waitForExistence(timeout: 5))
        back.click()
        XCTAssertTrue(app.buttons["settings-account"].waitForExistence(timeout: 5))
    }

    func testTwoFactorStatusFollowsTheLoginAndRefreshesByKeyboard() {
        let app = launchDemo(arguments: ["--narrow-window"])
        let count = app.staticTexts["two-factor-count"]
        let on = app.staticTexts["two-factor-on"]
        let off = app.staticTexts["two-factor-off"]
        let unavailable = app.staticTexts["two-factor-unavailable"]
        let refresh = app.buttons["two-factor-refresh"]

        func noManagement() {
            XCTAssertFalse(app.buttons["two-factor-enable"].exists)
            XCTAssertFalse(app.buttons["two-factor-replace"].exists)
            XCTAssertFalse(app.buttons["two-factor-disable"].exists)
        }

        openNarrowSettingsIndex(app)
        app.buttons["settings-security"].click()
        XCTAssertTrue(off.waitForExistence(timeout: 5))
        XCTAssertFalse(app.buttons["Turn on"].exists)
        noManagement()
        signInToTwoFactorDemo(app)
        openNarrowSettingsIndex(app)
        XCTAssertTrue(app.buttons["settings-security"].waitForExistence(timeout: 5))
        activate("settings-security", in: app)
        XCTAssertTrue(on.waitForExistence(timeout: 5))
        XCTAssertTrue(text("Recovery codes left: 10", in: app).exists)
        XCTAssertTrue(count.exists)
        XCTAssertFalse(off.exists)
        XCTAssertFalse(app.buttons["Turn off"].exists)
        XCTAssertFalse(app.buttons["New recovery codes"].exists)
        noManagement()
        activate("two-factor-refresh", in: app)
        XCTAssertTrue(count.waitForExistence(timeout: 5))
        XCTAssertTrue(text("Recovery codes left: 10", in: app).exists)
        app.buttons["settings-back"].click()
        XCTAssertTrue(count.waitForNonExistence(timeout: 5))
        XCTAssertFalse(refresh.exists)

        func open(_ name: String) {
            app.typeKey("1", modifierFlags: [.command, .option])
            changeAccount(to: name, in: app)
            openNarrowSettingsIndex(app)
            app.buttons["settings-security"].click()
        }
        open("offline")
        XCTAssertTrue(unavailable.waitForExistence(timeout: 5))
        XCTAssertFalse(app.staticTexts["two-factor-unsupported"].exists)
        noManagement()
        XCTAssertFalse(count.exists)
        XCTAssertFalse(on.exists)
        XCTAssertFalse(off.exists)
        refresh.click()
        XCTAssertTrue(unavailable.waitForExistence(timeout: 5))
        XCTAssertFalse(off.exists)
        open("read-only")
        XCTAssertTrue(off.waitForExistence(timeout: 5))
        XCTAssertFalse(unavailable.exists)
        XCTAssertFalse(count.exists)
        XCTAssertFalse(app.buttons["Turn on"].exists)
        noManagement()
        open("unconfirmed")
        XCTAssertTrue(unavailable.waitForExistence(timeout: 5))
        XCTAssertFalse(refresh.exists)
        noManagement()
        XCTAssertFalse(off.exists)
        app.typeKey("1", modifierFlags: [.command, .option])
        changeAccount(to: "locked", shows: nil, in: app)
        XCTAssertTrue(app.buttons["Try Again"].waitForExistence(timeout: 5))
        app.typeKey(",", modifierFlags: .command)
        XCTAssertFalse(app.buttons["settings-security"].exists)
        XCTAssertFalse(refresh.exists)
        noManagement()
        XCTAssertFalse(count.exists)
    }

    func testBirthdaysNeedsConfirmationAndFollowsTheLogin() {
        let app = launchDemo(arguments: ["--narrow-window"])
        openNarrowSettingsIndex(app)
        XCTAssertTrue(app.buttons["settings-extras"].waitForExistence(timeout: 5))
        activate("settings-extras", in: app)
        let toggle = app.checkBoxes["birthdays-calendar"]
        let unknown = app.staticTexts["birthdays-unknown"]
        let refresh = app.buttons["birthdays-refresh"]
        XCTAssertTrue(unknown.waitForExistence(timeout: 5))
        XCTAssertTrue(toggle.exists)
        XCTAssertFalse(toggle.isEnabled)
        XCTAssertTrue(refresh.wait(for: \.isEnabled, toEqual: true, timeout: 5))
        activate("birthdays-refresh", in: app)
        XCTAssertTrue(unknown.waitForExistence(timeout: 5))
        XCTAssertFalse(toggle.isEnabled)
        app.buttons["settings-back"].click()
        XCTAssertTrue(refresh.waitForNonExistence(timeout: 5))

        openDemoFreePlan(app)
        app.buttons["settings-back"].click()
        app.buttons["settings-extras"].click()
        XCTAssertTrue(app.staticTexts["birthdays-premium"].waitForExistence(timeout: 5))
        XCTAssertFalse(toggle.exists)
        XCTAssertFalse(refresh.exists)
        XCTAssertFalse(unknown.exists)
    }

    func testAccountNavigationAndShortcuts() {
        let app = launchDemo()
        app.typeKey(",", modifierFlags: .command)
        XCTAssertTrue(app.staticTexts["Profile"].waitForExistence(timeout: 5), app.debugDescription)
        XCTAssertTrue(text("Connected server", in: app).exists)
        XCTAssertFalse(app.buttons["Subscription"].exists)
        app.buttons["Security"].click()
        XCTAssertTrue(app.staticTexts["Account fingerprint"].waitForExistence(timeout: 5))
        XCTAssertFalse(app.staticTexts["Profile"].exists)
        XCTAssertTrue(text("Fingerprint unavailable", in: app).waitForExistence(timeout: 5))
        XCTAssertFalse(app.buttons["Copy fingerprint"].exists)
        app.buttons["Desktop bridge"].click()
        XCTAssertTrue(app.staticTexts["Download the bridge"].waitForExistence(timeout: 5))
        app.typeKey(",", modifierFlags: .command)
        XCTAssertTrue(app.staticTexts["Profile"].waitForExistence(timeout: 5))
        app.typeKey("1", modifierFlags: [.command, .option])
        XCTAssertTrue(app.buttons["Month"].waitForExistence(timeout: 5))
        app.buttons["Settings"].firstMatch.click()
        XCTAssertTrue(app.staticTexts["Profile"].waitForExistence(timeout: 5))
    }

    func testNarrowSettingsNavigationAndFullDay() {
        let app = launchDemo(arguments: ["--narrow-window"])
        let window = app.windows.firstMatch
        XCTAssertEqual(window.frame.width, 768, accuracy: 1)
        app.buttons["Settings"].firstMatch.click()
        let account = app.buttons["settings-account"]
        let calendar = app.buttons["settings-calendar"]
        let back = app.buttons["settings-back"]
        XCTAssertTrue(account.waitForExistence(timeout: 5))
        XCTAssertFalse(app.staticTexts["Profile"].exists)
        XCTAssertFalse(app.buttons["settings-subscription"].exists)
        account.click()
        XCTAssertTrue(app.staticTexts["Profile"].waitForExistence(timeout: 5))
        XCTAssertFalse(calendar.exists)
        XCTAssertTrue(back.isHittable)
        back.click()
        XCTAssertTrue(calendar.waitForExistence(timeout: 5))
        calendar.click()
        let start = app.popUpButtons["dayStartHour"]
        let end = app.popUpButtons["dayEndHour"]
        XCTAssertTrue(start.waitForExistence(timeout: 5))
        XCTAssertTrue(window.frame.contains(start.frame))
        XCTAssertTrue(window.frame.contains(end.frame))
        XCTAssertFalse(app.buttons["send-settings"].exists)
        pick("00:00", from: "dayStartHour", in: app)
        XCTAssertTrue(text("Saved on this Mac", in: app).waitForExistence(timeout: 5))
        pick("24:00", from: "dayEndHour", in: app)
        wait(for: [expectation(for: NSPredicate(format: "value == %@", "24:00"), evaluatedWith: end)], timeout: 5)
        back.click()
        app.buttons["settings-region"].click()
        XCTAssertTrue(app.buttons["send-settings"].waitForExistence(timeout: 5))
        XCTAssertTrue(app.buttons["send-settings"].isEnabled)
        let dateFormat = app.popUpButtons["date-format"]
        XCTAssertTrue(dateFormat.isHittable)
        pick("YYYY-MM-DD", from: "date-format", in: app)
        wait(for: [expectation(for: NSPredicate(format: "value == %@", "YYYY-MM-DD"), evaluatedWith: dateFormat)], timeout: 5)
        back.click()
        calendar.click()
        XCTAssertTrue(start.waitForExistence(timeout: 5))
        XCTAssertEqual(start.value as? String, "00:00")
        XCTAssertEqual(end.value as? String, "24:00")
        app.typeKey(",", modifierFlags: .command)
        XCTAssertTrue(app.staticTexts["Profile"].waitForExistence(timeout: 5))
    }

    func testPreferencesChangeTheWeekAndSendOnlyOnRequest() {
        let app = XCUIApplication()
        app.launchEnvironment["SILENTSUITE_DEMO_NOW"] = "2026-12-24T10:05"
        app.launchEnvironment["SILENTSUITE_DEMO_ZONE"] = "Europe/Berlin"
        app.launchArguments = ["--demo"]
        app.launch()
        XCTAssertTrue(event("Planning", in: app).waitForExistence(timeout: 30))
        app.typeKey(",", modifierFlags: .command)
        app.buttons["settings-calendar"].click()
        let sunday = app.buttons["Sunday"]
        XCTAssertTrue(sunday.waitForExistence(timeout: 10), app.debugDescription)
        sunday.click()
        XCTAssertTrue(text("Saved on this Mac", in: app).waitForExistence(timeout: 5))
        app.buttons["settings-region"].click()
        app.buttons["24-hour"].click()
        let send = app.buttons["send-settings"]
        XCTAssertTrue(send.waitForExistence(timeout: 5))
        send.click()
        XCTAssertTrue(text("Preferences sent", in: app).waitForExistence(timeout: 10))
        app.typeKey("1", modifierFlags: [.command, .option])
        let planning = event("Planning", in: app)
        XCTAssertTrue(planning.waitForExistence(timeout: 5))
        XCTAssertTrue(planning.label.contains("14:00"), planning.label)
        let first = app.descendants(matching: .any).matching(NSPredicate(format: "identifier IN {'week-day','week-today'}")).firstMatch
        XCTAssertTrue(first.waitForExistence(timeout: 5))
        XCTAssertTrue(first.label.contains("Sunday") || (first.value as? String ?? "").contains("Sunday"))
        screenshot(app, "settings-week-applied")
    }

    func testNewEventUsesDisplayZoneAndChosenCalendar() {
        let app = launchDemo(zone: "Europe/Berlin")
        app.typeKey(",", modifierFlags: .command)
        app.buttons["settings-region"].click()
        let field = app.buttons["default-zone"]
        XCTAssertTrue(field.waitForExistence(timeout: 10))
        field.click()
        let search = app.textFields["Search time zones"]
        XCTAssertTrue(search.waitForExistence(timeout: 5))
        type("Tokyo", into: search)
        let tokyo = app.buttons["Asia/Tokyo"]
        XCTAssertTrue(tokyo.waitForExistence(timeout: 10))
        tokyo.click()
        XCTAssertTrue(text("Saved on this Mac", in: app).waitForExistence(timeout: 5))
        app.typeKey("1", modifierFlags: [.command, .option])
        create("Tokyo visit", in: app)
        let zone = app.buttons["event-zone"]
        XCTAssertEqual(zone.value as? String, "Asia/Tokyo")
        XCTAssertFalse(app.staticTexts["event-zone-display"].exists)
        app.buttons["event-calendar-work"].click()
        XCTAssertTrue(app.buttons["event-calendar-work"].isSelected)
        save(in: app)
        let visit = event("Tokyo visit", in: app)
        XCTAssertTrue(visit.waitForExistence(timeout: 10))
        XCTAssertTrue(visit.label.contains("Work"))
        visit.click()
        XCTAssertTrue(zone.waitForExistence(timeout: 5))
        XCTAssertEqual(zone.value as? String, "Asia/Tokyo")
        XCTAssertTrue(app.buttons["event-calendar-personal"].waitForExistence(timeout: 5))
        XCTAssertFalse(app.buttons["event-calendar-personal"].isSelected)
        XCTAssertTrue(app.buttons["event-calendar-work"].isSelected)
        XCTAssertFalse(app.popUpButtons["calendar"].exists)
    }

    func testDefaultReminderCanBeRemovedAndUnsentChangesBlockSignOut() {
        let app = launchDemo()
        app.typeKey(",", modifierFlags: .command)
        app.buttons["settings-calendar"].click()
        XCTAssertTrue(app.popUpButtons["default-reminder"].waitForExistence(timeout: 5))
        pick("1 day before", from: "default-reminder", in: app)
        XCTAssertTrue(text("Saved on this Mac", in: app).waitForExistence(timeout: 5))
        signOut(app)
        let discard = app.windows.buttons["Discard and Sign Out"].firstMatch
        XCTAssertTrue(discard.waitForExistence(timeout: 5))
        app.typeKey(.escape, modifierFlags: [])
        XCTAssertTrue(discard.waitForNonExistence(timeout: 5))
        app.typeKey("1", modifierFlags: [.command, .option])
        create("No reminder", in: app)
        XCTAssertEqual(app.popUpButtons["event-reminder"].value as? String, "1 day before")
        clickEditorControl(app.buttons["remove-reminder-1"], in: app)
        XCTAssertTrue(text("No reminders", in: app).waitForExistence(timeout: 5))
        save(in: app)
        let stored = event("No reminder", in: app)
        XCTAssertTrue(stored.waitForExistence(timeout: 5))
        stored.click()
        XCTAssertTrue(titleField(app).waitForExistence(timeout: 5))
        XCTAssertTrue(text("No reminders", in: app).exists)
        XCTAssertFalse(app.popUpButtons["event-reminder"].exists)
        app.buttons["Cancel"].firstMatch.click()
        XCTAssertTrue(titleField(app).waitForNonExistence(timeout: 5))
        signOut(app)
        XCTAssertTrue(discard.waitForExistence(timeout: 5))
        discard.click()
        XCTAssertTrue(app.textFields["username"].waitForExistence(timeout: 5))
    }

    func testLanguageSwitchAndEnglishFallback() {
        let app = launchDemo()
        app.typeKey(",", modifierFlags: .command)
        app.buttons["settings-region"].click()
        XCTAssertTrue(app.buttons["Deutsch"].waitForExistence(timeout: 5))
        app.buttons["Deutsch"].click()
        XCTAssertTrue(app.buttons["Kalender"].firstMatch.waitForExistence(timeout: 5))
        XCTAssertTrue(app.buttons["Sicherheit"].exists)
        XCTAssertEqual(app.buttons["settings-region"].label, "Sprache und Zeit")
        XCTAssertTrue(app.menuBars.menuBarItems["Konto"].exists)
        app.buttons["settings-account"].click()
        XCTAssertTrue(app.staticTexts["Profile"].waitForExistence(timeout: 5))
        app.buttons["settings-region"].click()
        app.buttons["Italiano"].click()
        XCTAssertTrue(app.buttons["Calendario"].firstMatch.waitForExistence(timeout: 5))
        XCTAssertTrue(app.buttons["Sicurezza"].exists)
        app.buttons["English"].click()
        XCTAssertTrue(app.buttons["Calendar"].firstMatch.waitForExistence(timeout: 5))
        XCTAssertTrue(app.buttons["Security"].exists)
    }

    func testAppearanceChoicesStayLocal() {
        let app = launchDemo()
        app.typeKey(",", modifierFlags: .command)
        app.buttons["settings-appearance"].click()
        let blue = app.buttons["accent-blue"]
        let original = app.buttons["accent-emerald"]
        let contrast = app.checkBoxes["moreContrast"]
        let sound = app.checkBoxes["reminder-sound"]
        let snooze = app.popUpButtons["reminder-snooze"]
        XCTAssertTrue(blue.waitForExistence(timeout: 5))
        XCTAssertTrue(app.buttons["enable-notifications"].isHittable)
        XCTAssertTrue(app.buttons["Toggle theme"].exists)
        blue.click()
        XCTAssertTrue(blue.isSelected)
        contrast.click()
        XCTAssertEqual(contrast.value.map { "\($0)" }, "1")
        XCTAssertEqual(sound.value.map { "\($0)" }, "1")
        sound.click()
        XCTAssertEqual(sound.value.map { "\($0)" }, "0")
        XCTAssertEqual(snooze.value as? String, "5 minutes")
        pick("10 minutes", from: "reminder-snooze", in: app)
        XCTAssertEqual(snooze.value as? String, "10 minutes")
        pick("1 hour", from: "reminder-snooze", in: app)
        app.buttons["settings-region"].click()
        let send = app.buttons["send-settings"]
        XCTAssertTrue(send.waitForExistence(timeout: 5))
        XCTAssertFalse(send.isEnabled)
        app.buttons["settings-appearance"].click()
        XCTAssertTrue(original.waitForExistence(timeout: 5))
        XCTAssertTrue(blue.isSelected)
        XCTAssertEqual(contrast.value.map { "\($0)" }, "1")
        XCTAssertEqual(sound.value.map { "\($0)" }, "0")
        XCTAssertEqual(snooze.value as? String, "1 hour")
        original.click()
        XCTAssertTrue(original.isSelected)
        contrast.click()
        XCTAssertEqual(contrast.value.map { "\($0)" }, "0")
        sound.click()
        pick("5 minutes", from: "reminder-snooze", in: app)
        XCTAssertEqual(sound.value.map { "\($0)" }, "1")
        XCTAssertEqual(snooze.value as? String, "5 minutes")
    }

    func testOfflineCopyWaitsForSyncAndBelongsToOneAccount() {
        let app = launchDemo()
        openExperimental(app)
        let synced = app.staticTexts["offline-copy-synced"]
        let incomplete = app.staticTexts["offline-copy-incomplete"]
        XCTAssertFalse(synced.exists)
        // The demo starts with synced data. ServerTests covers enabling before the first sync.
        setOfflineCopy(true, in: app)
        XCTAssertTrue(synced.waitForExistence(timeout: 5), app.debugDescription)
        XCTAssertTrue((synced.value as? String ?? synced.label).hasPrefix("Last synced "))
        XCTAssertFalse(incomplete.exists)
        app.typeKey("r", modifierFlags: .command)
        XCTAssertTrue(synced.waitForExistence(timeout: 10))
        app.buttons["settings-account"].click()
        app.buttons["settings-experimental"].click()
        setOfflineCopy(false, in: app)
        XCTAssertFalse(synced.exists)
        setOfflineCopy(true, in: app)
        XCTAssertTrue(synced.waitForExistence(timeout: 5))
        app.typeKey("1", modifierFlags: [.command, .option])
        changeAccount(to: "temporary", remember: false, in: app)
        openExperimental(app)
        XCTAssertTrue(app.staticTexts["offline-copy-temporary"].waitForExistence(timeout: 5))
        XCTAssertFalse(synced.exists)
        XCTAssertFalse(incomplete.exists)
        let toggle = app.checkBoxes["offline-copy"]
        XCTAssertFalse(toggle.isEnabled)
        XCTAssertEqual(toggle.value.map { "\($0)" }, "0")
    }

    func testOfflineCopyUnavailableWithFailedStorage() {
        let app = launchDemo()
        changeAccount(to: "full-disk", in: app)
        openExperimental(app)
        XCTAssertTrue(app.staticTexts["offline-copy-unavailable"].waitForExistence(timeout: 5))
        XCTAssertFalse(app.checkBoxes["offline-copy"].exists)
        XCTAssertFalse(app.staticTexts["offline-copy-synced"].exists)
    }

    func testManageImportedDataReviewAndFailure() {
        let app = launchDemo()
        openImport(app)
        let clear = app.buttons["manage-clear-calendar"].firstMatch
        XCTAssertTrue(clear.waitForExistence(timeout: 10))
        XCTAssertEqual(app.buttons.matching(identifier: "manage-clear-calendar").count, 4)
        XCTAssertEqual(app.buttons.matching(identifier: "manage-delete-calendar").count, 3)
        XCTAssertFalse(app.buttons.matching(identifier: "manage-clear-calendar").element(boundBy: 3).isEnabled)
        XCTAssertFalse(app.buttons["manage-clear-notes"].exists)
        let confirm = app.buttons["manage-confirm"]
        clear.click()
        XCTAssertTrue(text("Delete all 3 events from “Personal”? The list will stay.", in: app).waitForExistence(timeout: 5))
        XCTAssertTrue(text("This syncs to all devices and cannot be undone.", in: app).exists)
        app.typeKey("1", modifierFlags: [.command, .option])
        XCTAssertTrue(confirm.exists)
        app.typeKey(.escape, modifierFlags: [])
        XCTAssertTrue(app.sheets.firstMatch.waitForNonExistence(timeout: 5))

        let remove = app.buttons["manage-delete-calendar"].firstMatch
        XCTAssertTrue(remove.waitForExistence(timeout: 10))
        remove.click()
        XCTAssertTrue(text("Delete “Personal” and all 3 events in it?", in: app).waitForExistence(timeout: 5))
        app.typeKey(.escape, modifierFlags: [])
        XCTAssertTrue(app.sheets.firstMatch.waitForNonExistence(timeout: 5))
        XCTAssertTrue(clear.waitForExistence(timeout: 10))
        clear.click()
        XCTAssertTrue(confirm.waitForExistence(timeout: 5))
        confirm.click()
        // Demo has no server to acknowledge a clear. No second submission is offered.
        XCTAssertTrue(text("Couldn’t confirm the change. Sync and check the list before trying again.", in: app)
            .waitForExistence(timeout: 10))
        XCTAssertTrue(text("Confirmed deleted: 0 events", in: app).exists)
        XCTAssertFalse(confirm.exists)
        app.buttons["manage-done"].click()
        XCTAssertTrue(app.sheets.firstMatch.waitForNonExistence(timeout: 5))
        XCTAssertTrue(text("3 events", in: app).waitForExistence(timeout: 10))
    }

    func testSkipFirstImportAndReopenFromSettings() {
        let app = launchDemo()
        openEmptyCalendar(app)
        app.buttons["first-import-dismiss"].click()
        let entry = app.buttons["first-import-entry"]
        XCTAssertTrue(entry.waitForNonExistence(timeout: 5))
        openImport(app)
        let manual = app.buttons["import-manual"]
        XCTAssertTrue(manual.waitForExistence(timeout: 10))
        manual.click()
        let files = app.buttons["first-import-files"]
        XCTAssertTrue(files.wait(for: \.isEnabled, toEqual: true, timeout: 10))
        files.click()
        let calendar = app.buttons["import-files-calendar"]
        XCTAssertTrue(calendar.waitForExistence(timeout: 10))
        XCTAssertTrue(app.buttons["import-files-contacts"].exists)
        XCTAssertTrue(app.buttons["import-files-tasks"].exists)
        calendar.click()
        XCTAssertTrue(app.sheets.firstMatch.waitForExistence(timeout: 10))
        app.typeKey(.escape, modifierFlags: [])
        XCTAssertTrue(app.sheets.firstMatch.waitForNonExistence(timeout: 10))
        app.buttons["first-import-back"].click()
        XCTAssertTrue(files.waitForExistence(timeout: 5))
        app.buttons["first-import-close"].click()
        XCTAssertTrue(manual.waitForExistence(timeout: 10))
        app.typeKey("1", modifierFlags: [.command, .option])
        XCTAssertTrue(app.buttons["Today"].waitForExistence(timeout: 5))
        XCTAssertFalse(entry.exists)
        changeAccount(to: "another-person", server: "https://sync.example.com", in: app)
        XCTAssertFalse(entry.exists)
        openImport(app)
        XCTAssertTrue(manual.waitForExistence(timeout: 10))
    }

    func testGuideUsesTheExistingPickerAndSkipsWithoutWriting() {
        let app = launchDemo(arguments: ["--narrow-window"])
        openImport(app)
        app.buttons["import-guide"].click()
        app.buttons["On my Android phone"].click()
        XCTAssertTrue(app.descendants(matching: .any)["guide-install"].waitForExistence(timeout: 5))
        app.buttons["guide-back"].click()
        app.buttons["From a file"].click()
        let help = app.buttons["guide-export-help"]
        XCTAssertTrue(help.waitForExistence(timeout: 5))
        help.click()
        let directions = app.staticTexts.matching(NSPredicate(
            format: "value CONTAINS %@ OR label CONTAINS %@", "In Google Calendar", "In Google Calendar")).firstMatch
        XCTAssertTrue(directions.waitForExistence(timeout: 5))
        help.click()
        XCTAssertTrue(directions.waitForNonExistence(timeout: 5))
        let files = app.buttons["import-files-calendar"]
        XCTAssertTrue(files.waitForExistence(timeout: 10))
        XCTAssertFalse(app.buttons["manage-clear-calendar"].firstMatch.exists)
        files.click()
        XCTAssertTrue(app.sheets.firstMatch.waitForExistence(timeout: 10))
        app.typeKey(.escape, modifierFlags: [])
        XCTAssertTrue(app.sheets.firstMatch.waitForNonExistence(timeout: 5))
        app.buttons["Skip to contacts"].click()
        XCTAssertTrue(app.buttons["import-files-contacts"].waitForExistence(timeout: 10))
        app.buttons["Skip to tasks"].click()
        XCTAssertTrue(app.buttons["import-files-tasks"].waitForExistence(timeout: 10))
        app.buttons["Skip to apps"].click()
        app.buttons["Finish"].click()
        assertImportHeading(app)
        app.buttons["import-guide"].click()
        app.buttons["guide-later"].click()
        assertImportHeading(app)
    }

    func testImportDestinationsAndMarkdownOptIn() {
        let app = launchDemo()
        openImport(app)
        for area in ["calendar", "tasks", "contacts"] {
            XCTAssertTrue(app.popUpButtons["import-list-" + area].waitForExistence(timeout: 10))
            XCTAssertTrue(app.buttons["import-files-" + area].isEnabled)
        }
        XCTAssertFalse(app.buttons["import-files-notes"].exists)
        showImportFiles(app)
        let calendar = app.popUpButtons["import-list-calendar"]
        calendar.click()
        XCTAssertTrue(calendar.menuItems["Work"].waitForExistence(timeout: 5))
        XCTAssertFalse(calendar.menuItems["Team holidays"].exists)
        calendar.menuItems["Work"].click()
        app.buttons["import-files-calendar"].click()
        XCTAssertTrue(app.sheets.firstMatch.waitForExistence(timeout: 10))
        app.typeKey(.escape, modifierFlags: [])
        XCTAssertTrue(app.sheets.firstMatch.waitForNonExistence(timeout: 10))
        XCTAssertEqual(app.popUpButtons["import-list-calendar"].value as? String, "Work")
        XCTAssertFalse(app.buttons["import-confirm"].exists)
        showImportTop(app)

        app.buttons["settings-experimental"].click()
        let toggle = app.checkBoxes["import-markdown"]
        XCTAssertTrue(toggle.waitForExistence(timeout: 10))
        XCTAssertEqual(toggle.value.map { "\($0)" }, "0")
        toggle.click()
        wait(for: [expectation(for: NSPredicate(format: "value == 1 AND enabled == true"), evaluatedWith: toggle)], timeout: 10)
        app.buttons["settings-import"].click()
        XCTAssertTrue(app.buttons["import-files-notes"].waitForExistence(timeout: 10))
        showImportFiles(app)
        let restore = app.checkBoxes["import-restore"]
        XCTAssertEqual(restore.value.map { "\($0)" }, "0")
        restore.click()
        showImportTop(app)
        app.buttons["settings-experimental"].click()
        app.buttons["settings-import"].click()
        XCTAssertTrue(restore.waitForExistence(timeout: 10))
        XCTAssertFalse(app.buttons["manage-clear-notes"].exists)
        XCTAssertEqual(restore.value.map { "\($0)" }, "0")
        app.typeKey("1", modifierFlags: [.command, .option])
        changeAccount(to: "own", server: "https://sync.example.com/Team/", in: app)
        openExperimental(app)
        XCTAssertTrue(toggle.waitForExistence(timeout: 10))
        XCTAssertEqual(toggle.value.map { "\($0)" }, "0")
    }

    func testConnectedCalendarsStayWithTheSignedInAccount() {
        let app = launchDemo()
        openImport(app)
        let manage = app.buttons["connections-manage"]
        let refresh = app.buttons["connections-refresh"]
        XCTAssertTrue(text("No connected calendars.", in: app).waitForExistence(timeout: 5))
        XCTAssertFalse(manage.exists)
        refresh.click()
        XCTAssertTrue(text("Refreshed", in: app).waitForExistence(timeout: 5))

        app.typeKey("1", modifierFlags: [.command, .option])
        changeAccount(to: "connected", in: app)
        openImport(app)
        let studio = text("Studio", in: app)
        XCTAssertTrue(studio.waitForExistence(timeout: 5))
        XCTAssertTrue(text("For more import options, open the web app.", in: app).exists)
        XCTAssertFalse(app.buttons["manage-clear-calendar"].exists)
        XCTAssertFalse(app.buttons["import-files-calendar"].exists)
        for part in ["Out of date", "Last synced", "2 pending"] {
            XCTAssertTrue(app.staticTexts.matching(NSPredicate(
                format: "value CONTAINS %@ OR label CONTAINS %@", part, part)).firstMatch.exists)
        }
        XCTAssertEqual(manage.value as? String, "https://app.silentsuite.io/settings/import#caldav-connections")
        XCTAssertEqual(app.state, .runningForeground)
        refresh.click()
        app.buttons["settings-account"].click()
        XCTAssertTrue(app.staticTexts["Profile"].waitForExistence(timeout: 5))
        XCTAssertFalse(studio.exists)

        app.typeKey("1", modifierFlags: [.command, .option])
        changeAccount(to: "offline", in: app)
        openImport(app)
        let error = app.staticTexts["connections-error"]
        XCTAssertTrue(error.waitForExistence(timeout: 5))
        XCTAssertTrue(text("Couldn’t load connected calendars. Check your connection and refresh.", in: app).exists)
        XCTAssertFalse(studio.exists)
        XCTAssertFalse(manage.exists)
        XCTAssertTrue(refresh.isEnabled)
    }

    func testConnectedCalendarsAccessAndOrigin() {
        let app = launchDemo()
        changeAccount(to: "read-only", in: app)
        openImport(app)
        XCTAssertTrue(text("No connected calendars.", in: app).waitForExistence(timeout: 5))
        XCTAssertTrue(app.staticTexts["connections-read-only"].exists)
        XCTAssertFalse(app.buttons["connections-manage"].exists)
        XCTAssertTrue(app.buttons["connections-refresh"].isEnabled)

        app.typeKey("1", modifierFlags: [.command, .option])
        changeAccount(to: "unconfirmed", in: app)
        openImport(app)
        XCTAssertFalse(app.buttons["connections-refresh"].exists)
        XCTAssertFalse(text("Connected calendars", in: app).exists)

        app.typeKey("1", modifierFlags: [.command, .option])
        changeAccount(to: "own", server: "https://sync.example.com/Team/", in: app)
        openImport(app)
        XCTAssertFalse(text("Connected calendars", in: app).exists)
        XCTAssertFalse(app.buttons["connections-manage"].exists)
    }

    func testExtrasOpensAgenda() {
        let app = launchDemo()
        app.typeKey(",", modifierFlags: .command)
        app.buttons["settings-extras"].click()
        app.buttons["Agenda"].click()
        XCTAssertTrue(app.buttons["Month"].waitForExistence(timeout: 5))
        XCTAssertTrue(app.buttons["Agenda"].isSelected)
    }

    func testFreeChoiceRequiresTheExactDestinationFromCore() {
        let access = FreeChoiceAccess(waitingCount: 2, planWaitIDs: ["one", "two"], limitedTo: "work")
        XCTAssertTrue(access.allowsList("work"))
        XCTAssertFalse(access.allowsList("Work"))
        XCTAssertFalse(access.allowsList("personal"))
        XCTAssertFalse(access.allowsList("one"))
        XCTAssertFalse(access.allowsNotes)
        let normal = FreeChoiceAccess(waitingCount: 0, planWaitIDs: [], limitedTo: nil)
        XCTAssertTrue(normal.allowsList("personal"))
        XCTAssertTrue(normal.allowsNotes)
    }

    func testFreeChoicesBlockMixedOrUnconfirmedQueues() {
        for access in [
            FreeChoiceAccess(waitingCount: 1, planWaitIDs: ["one"], limitedTo: nil),
            FreeChoiceAccess(waitingCount: 1, planWaitIDs: ["one"], limitedTo: ""),
            FreeChoiceAccess(waitingCount: 2, planWaitIDs: nil, limitedTo: "work"),
            FreeChoiceAccess(waitingCount: 2, planWaitIDs: ["one"], limitedTo: "work"),
            FreeChoiceAccess(waitingCount: 0, planWaitIDs: ["one"], limitedTo: nil),
            FreeChoiceAccess(waitingCount: 0, planWaitIDs: [], limitedTo: "work"),
            FreeChoiceAccess(waitingCount: nil, planWaitIDs: [], limitedTo: nil)
        ] {
            XCTAssertFalse(access.allowsList("work"))
            XCTAssertFalse(access.allowsNotes)
        }
    }

    func testFreeChoicesReturnAfterAnOrdinaryPendingEventSyncs() {
        let app = launchDemo()
        changeAccount(to: "free", in: app)
        create("unconfirmed", in: app)
        saveWithoutAnswer(in: app)
        app.buttons["Settings"].firstMatch.click()
        let topic = app.buttons["settings-subscription"]
        XCTAssertTrue(topic.waitForExistence(timeout: 5))
        topic.click()
        let calendar = app.popUpButtons["free-list-calendar"]
        XCTAssertTrue(calendar.waitForExistence(timeout: 5))
        XCTAssertFalse(calendar.isEnabled)
        XCTAssertTrue(app.staticTexts["free-waiting"].exists)
        XCTAssertFalse(app.checkBoxes["free-note-0"].exists)
        app.buttons["Check Again"].click()
        XCTAssertTrue(calendar.wait(for: \.isEnabled, toEqual: true, timeout: 5))
        XCTAssertEqual(calendar.value as? String, "Personal")
        XCTAssertTrue(app.checkBoxes["free-note-0"].waitForExistence(timeout: 5))
        XCTAssertFalse(app.staticTexts["free-waiting"].exists)
    }

    func testFreeChoicesStayWithTheHostedLogin() {
        let app = launchDemo()
        openDemoFreePlan(app)
        let picker = app.popUpButtons["free-list-calendar"]
        picker.click()
        XCTAssertTrue(picker.menuItems["Familie"].exists)
        app.typeKey(.escape, modifierFlags: [])
        XCTAssertTrue(picker.menuItems["Familie"].waitForNonExistence(timeout: 5))
        XCTAssertEqual(picker.value as? String, "Personal")
        XCTAssertTrue(picker.wait(for: \.isEnabled, toEqual: true, timeout: 5))
        picker.click()
        let choice = picker.menuItems["Work"]
        XCTAssertTrue(choice.waitForExistence(timeout: 5))
        choice.click()
        let work = NSPredicate(format: "enabled == true AND value == %@", "Work")
        wait(for: [expectation(for: work, evaluatedWith: picker)], timeout: 5)

        func note(_ index: Int) -> XCUIElement { app.checkBoxes["free-note-\(index)"] }
        XCTAssertEqual(app.checkBoxes.matching(NSPredicate(format: "identifier BEGINSWITH 'free-note-'")).count, 12)
        for index in 0..<10 {
            let item = note(index)
            if index == 5 || index == 9 { note(index - 1).scroll(byDeltaX: 0, deltaY: -180) }
            XCTAssertTrue(item.wait(for: \.isHittable, toEqual: true, timeout: 5))
            XCTAssertEqual(item.value as? Int, 0)
            item.click()
            let checked = NSPredicate(format: "enabled == true AND value == 1")
            wait(for: [expectation(for: checked, evaluatedWith: item)], timeout: 5)
        }
        XCTAssertFalse(note(10).isEnabled)
        XCTAssertFalse(note(11).isEnabled)
        note(9).click()
        XCTAssertTrue(note(10).wait(for: \.isEnabled, toEqual: true, timeout: 5))
        app.buttons["settings-security"].click()
        XCTAssertTrue(picker.waitForNonExistence(timeout: 5))
        app.buttons["settings-subscription"].click()
        wait(for: [expectation(for: work, evaluatedWith: picker)], timeout: 5)
        XCTAssertEqual(note(0).value as? Int, 1)
        XCTAssertEqual(note(9).value as? Int, 0)

        for username in ["hosted", "read-only", "unconfirmed"] {
            app.typeKey("1", modifierFlags: [.command, .option])
            changeAccount(to: username, shows: nil, in: app)
            XCTAssertTrue(app.buttons["Settings"].firstMatch.waitForExistence(timeout: 5))
            app.typeKey(",", modifierFlags: .command)
            let topic = app.buttons["settings-subscription"]
            XCTAssertTrue(topic.waitForExistence(timeout: 5))
            topic.click()
            XCTAssertTrue(text("Account access", in: app).waitForExistence(timeout: 5))
            XCTAssertFalse(picker.exists)
            XCTAssertFalse(note(0).exists)
            XCTAssertFalse(app.staticTexts["free-percent"].exists)
        }
        app.typeKey("1", modifierFlags: [.command, .option])
        changeAccount(to: "free", server: "https://sync.example.com", in: app)
        app.typeKey(",", modifierFlags: .command)
        XCTAssertTrue(app.buttons["settings-security"].waitForExistence(timeout: 5))
        XCTAssertFalse(app.buttons["settings-subscription"].exists)
        XCTAssertFalse(picker.exists)
        XCTAssertFalse(note(0).exists)
    }

    func testSyncBeforeFreeChoiceRefreshesWithoutSendingOrReportingFailure() {
        let app = launchDemo(arguments: ["--slow-free-choice", "--sync-before-free-choice"])
        openDemoFreePlan(app)
        let note = app.checkBoxes["free-note-0"]
        XCTAssertEqual(note.value as? Int, 0)
        note.click()
        XCTAssertTrue(note.wait(for: \.isEnabled, toEqual: false, timeout: 5))
        XCTAssertTrue(note.wait(for: \.isEnabled, toEqual: true, timeout: 10))
        XCTAssertEqual(note.value as? Int, 0)
        XCTAssertFalse(app.staticTexts["free-error"].exists)
        XCTAssertFalse(app.buttons["free-refresh"].exists)
    }

    func testLostFreeChoiceResponseReadsBackTheConfirmedValue() {
        let app = launchDemo(arguments: ["--lose-free-response"])
        openDemoFreePlan(app)
        let note = app.checkBoxes["free-note-0"]
        note.click()
        let failure = app.staticTexts["free-error"]
        XCTAssertTrue(failure.waitForExistence(timeout: 5))
        let checked = NSPredicate(format: "enabled == true AND value == 1")
        wait(for: [expectation(for: checked, evaluatedWith: note)], timeout: 5)
        let refresh = app.buttons["free-refresh"]
        XCTAssertTrue(refresh.waitForExistence(timeout: 5))
        refresh.click()
        XCTAssertTrue(failure.waitForNonExistence(timeout: 5))
        wait(for: [expectation(for: checked, evaluatedWith: note)], timeout: 5)
        XCTAssertEqual(app.checkBoxes["free-note-1"].value as? Int, 0)
    }

    func testFreeChoiceGuardsNavigationAndQuit() {
        let app = launchDemo(arguments: ["--slow-free-choice"])
        openDemoFreePlan(app)
        pick("Work", from: "free-list-calendar", in: app)
        XCTAssertFalse(app.buttons["settings-security"].isEnabled)
        app.typeKey("1", modifierFlags: [.command, .option])
        app.typeKey("q", modifierFlags: .command)
        let picker = app.popUpButtons["free-list-calendar"]
        let work = NSPredicate(format: "enabled == true AND value == %@", "Work")
        wait(for: [expectation(for: work, evaluatedWith: picker)], timeout: 10)
        XCTAssertTrue(app.buttons["settings-security"].isEnabled)
    }

    func testEndedNoticeFollowsHostedSessionAndProtectsCalendarDraft() {
        let app = launchDemo()
        let banner = app.staticTexts["ended-banner"]
        let subscription = app.buttons["ended-subscription"]
        let export = app.buttons["ended-export"]
        changeAccount(to: "trial-ended", in: app)
        XCTAssertTrue(text("Your free trial ended. Your data is safe and read-only.", in: app).waitForExistence(timeout: 5))
        XCTAssertEqual(subscription.label, "Subscribe")
        XCTAssertFalse(app.buttons["trial-status"].exists)
        app.buttons["Add calendar"].click()
        let field = app.textFields["list-name"]
        XCTAssertTrue(field.waitForExistence(timeout: 5))
        type("Draft", into: field)
        XCTAssertTrue(subscription.wait(for: \.isEnabled, toEqual: false, timeout: 5))
        XCTAssertFalse(export.isEnabled)
        XCTAssertEqual(field.value as? String, "Draft")
        app.buttons["cancel-list"].click()
        XCTAssertTrue(export.wait(for: \.isEnabled, toEqual: true, timeout: 5))
        export.click()
        XCTAssertTrue(app.staticTexts["settings-heading-export"].waitForExistence(timeout: 5))
        XCTAssertTrue(banner.exists)
        XCTAssertFalse(export.isEnabled)
        subscription.click()
        XCTAssertTrue(text("Your free trial ended.", in: app).waitForExistence(timeout: 5))
        XCTAssertTrue(text("Your data is safe and read-only.", in: app).exists)
        XCTAssertFalse(banner.exists)
        XCTAssertFalse(subscription.exists)
        XCTAssertEqual(export.label, "Export your data")
        app.buttons["settings-region"].click()
        app.buttons["Deutsch"].click()
        XCTAssertTrue(subscription.wait(for: \.label, toEqual: "Abonnieren", timeout: 5))
        XCTAssertEqual(export.label, "Daten exportieren")
        app.buttons["Italiano"].click()
        XCTAssertTrue(subscription.wait(for: \.label, toEqual: "Abbonati", timeout: 5))
        XCTAssertEqual(export.label, "Esporta dati")
        app.buttons["English"].click()
        app.typeKey("1", modifierFlags: [.command, .option])
        changeAccount(to: "access-ended", in: app)
        XCTAssertTrue(text("Your access ended. Your data is safe and read-only.", in: app).waitForExistence(timeout: 5))
        XCTAssertEqual(subscription.label, "Subscription")
        changeAccount(to: "read-only", in: app)
        XCTAssertTrue(text("This account is read-only.", in: app).waitForExistence(timeout: 5))
        XCTAssertFalse(banner.exists)
        XCTAssertFalse(subscription.exists)
        app.typeKey(",", modifierFlags: .command)
        let topic = app.buttons["settings-subscription"]
        XCTAssertTrue(topic.waitForExistence(timeout: 5))
        topic.click()
        XCTAssertTrue(text("Account access", in: app).waitForExistence(timeout: 5))
        XCTAssertTrue(text("This account is read-only.", in: app).exists)
        XCTAssertFalse(app.staticTexts["ended-title"].exists)
        XCTAssertFalse(export.exists)
        app.typeKey("1", modifierFlags: [.command, .option])
        changeAccount(to: "trial-ended", server: "https://sync.example.com", in: app)
        XCTAssertFalse(banner.exists)
        XCTAssertFalse(subscription.exists)
        XCTAssertFalse(export.exists)
    }

    func testTrialFollowsHostedLoginAndProtectsDraft() {
        let app = launchDemo()
        let trial = app.buttons["trial-status"]
        XCTAssertFalse(trial.exists)
        changeAccount(to: "trial", in: app)
        XCTAssertTrue(trial.waitForExistence(timeout: 5))
        app.typeKey("2", modifierFlags: [.command, .option])
        let field = app.textFields["quick-task"]
        XCTAssertTrue(field.wait(for: \.isEnabled, toEqual: true, timeout: 5))
        type("Draft", into: field)
        XCTAssertTrue(trial.wait(for: \.isEnabled, toEqual: false, timeout: 5))
        XCTAssertEqual(field.value as? String, "Draft")
        app.typeKey("a", modifierFlags: .command)
        app.typeKey(.delete, modifierFlags: [])
        XCTAssertTrue(trial.wait(for: \.isEnabled, toEqual: true, timeout: 5))
        trial.click()
        XCTAssertTrue(text("Account access", in: app).waitForExistence(timeout: 5))
        XCTAssertTrue(text("Free trial · 3 days left", in: app).waitForExistence(timeout: 5))
        app.buttons["settings-region"].click()
        app.buttons["Deutsch"].click()
        XCTAssertTrue(trial.wait(for: \.label, toEqual: "Testphase, noch 3 Tage. Abonnementdetails", timeout: 5))
        app.buttons["Italiano"].click()
        XCTAssertTrue(trial.wait(for: \.label, toEqual: "Prova gratuita, restano 3 giorni. Dettagli abbonamento", timeout: 5))
        app.buttons["English"].click()
        XCTAssertTrue(trial.wait(for: \.label, toEqual: "Free trial, 3 days left. Subscription details", timeout: 5))
        app.typeKey("1", modifierFlags: [.command, .option])
        changeAccount(to: "trial", server: "https://sync.example.com", in: app)
        XCTAssertFalse(trial.exists)
        changeAccount(to: "hosted", in: app)
        XCTAssertFalse(trial.exists)
    }

    func testSharingByKeyboard() {
        let app = launchDemo(arguments: ["--narrow-window"])
        app.buttons["Settings"].firstMatch.click()
        app.buttons["settings-sharing"].click()
        let all = app.buttons["sharing-all"]
        XCTAssertTrue(all.waitForExistence(timeout: 5))
        XCTAssertTrue(all.wait(for: \.label, toEqual: "Not shared (8)", timeout: 10))
        func activate(_ id: String) { self.activate(id, in: app) }
        let personal = app.buttons["sharing-row-personal"]
        XCTAssertFalse(personal.exists)
        activate("sharing-new")
        let field = app.textFields["invite-recipient"]
        XCTAssertTrue(field.waitForExistence(timeout: 5))
        let next = app.buttons["invite-continue"]
        XCTAssertFalse(next.isEnabled)
        XCTAssertEqual(app.popUpButtons["invite-role"].value as? String, "Read-only")
        for id in ["holidays", "team", "shared-tasks"] {
            XCTAssertFalse(app.checkBoxes["invite-list-" + id].exists)
        }
        XCTAssertTrue(field.wait(for: \.isEnabled, toEqual: true, timeout: 5))
        type("DEMO@example.com", into: field)
        activate("invite-list-personal")
        XCTAssertEqual(app.checkBoxes["invite-list-personal"].value as? Int, 1)
        XCTAssertFalse(next.isEnabled)
        type("reader@example.test", into: field)
        XCTAssertTrue(next.wait(for: \.isEnabled, toEqual: true, timeout: 5))
        activate("invite-continue")
        // The demo can never issue a confirmation or send an invitation.
        XCTAssertTrue(app.staticTexts["invite-error"].waitForExistence(timeout: 5))
        XCTAssertTrue(text("Invitations are unavailable in the demo. Nothing was sent.", in: app).exists)
        XCTAssertFalse(app.buttons["invite-send"].exists)
        app.typeKey(.escape, modifierFlags: [])
        XCTAssertTrue(field.waitForNonExistence(timeout: 5))
        activate("sharing-row-holidays")
        let detail = app.staticTexts["sharing-incoming"]
        XCTAssertTrue(detail.waitForExistence(timeout: 5))
        activate("sharing-leave")
        let confirm = app.buttons["sharing-confirm"]
        XCTAssertTrue(confirm.waitForExistence(timeout: 5))
        XCTAssertTrue(text("Leave shared Team holidays? This removes it from this account.", in: app).exists)
        app.typeKey(.escape, modifierFlags: [])
        XCTAssertTrue(confirm.waitForNonExistence(timeout: 5))
        XCTAssertTrue(detail.exists)
        XCTAssertFalse(app.staticTexts["sharing-result-0"].exists)
        XCTAssertFalse(app.buttons["sharing-add"].exists)
        activate("sharing-row-holidays")
        XCTAssertTrue(detail.waitForNonExistence(timeout: 5))
        activate("sharing-all")
        XCTAssertTrue(personal.waitForExistence(timeout: 5))
        XCTAssertEqual(personal.label, "Personal · Only you")
        activate("sharing-row-personal")
        XCTAssertTrue(text("You · Admin", in: app).waitForExistence(timeout: 5))
        XCTAssertFalse(app.buttons["Invite"].exists)
        XCTAssertTrue(app.buttons["sharing-add"].exists)
        XCTAssertFalse(app.buttons["Leave"].exists)
        XCTAssertFalse(app.buttons["sharing-leave"].exists)
        app.buttons["sharing-refresh"].click()
        XCTAssertTrue(personal.waitForNonExistence(timeout: 5))
        XCTAssertTrue(all.waitForExistence(timeout: 5))
        XCTAssertTrue(all.wait(for: \.label, toEqual: "Not shared (8)", timeout: 10))
        app.buttons["sharing-security"].click()
        XCTAssertTrue(app.staticTexts["Account fingerprint"].waitForExistence(timeout: 5))
        XCTAssertFalse(all.exists)
    }

    func testSharingDoesNotOfferLeaveWithPendingChanges() {
        let app = launchDemo()
        create("waiting for plan", in: app)
        saveWithoutAnswer(in: app)
        app.typeKey(",", modifierFlags: .command)
        app.buttons["settings-sharing"].click()
        let refresh = app.buttons["sharing-refresh"]
        XCTAssertTrue(refresh.waitForExistence(timeout: 5))
        XCTAssertTrue(refresh.wait(for: \.isEnabled, toEqual: true, timeout: 10))
        app.buttons["sharing-row-holidays"].click()
        XCTAssertTrue(app.staticTexts["sharing-incoming"].waitForExistence(timeout: 5))
        XCTAssertFalse(app.buttons["sharing-leave"].exists)
        XCTAssertFalse(app.buttons["sharing-confirm"].exists)
    }

    func testSharingReadsStayWithTheConfirmedLogin() {
        let app = launchDemo()
        let all = app.buttons["sharing-all"]
        let incoming = app.buttons["sharing-row-holidays"]
        let refresh = app.buttons["sharing-refresh"]
        func open(_ username: String) {
            app.typeKey("1", modifierFlags: [.command, .option])
            changeAccount(to: username, in: app)
            app.typeKey(",", modifierFlags: .command)
            app.buttons["settings-sharing"].click()
        }
        func cannotLeave() {
            incoming.click()
            XCTAssertTrue(app.staticTexts["sharing-incoming"].waitForExistence(timeout: 5))
            XCTAssertFalse(app.buttons["sharing-leave"].exists)
            XCTAssertFalse(app.buttons["Leave"].exists)
            incoming.click()
        }
        func noInbox() {
            XCTAssertFalse(app.buttons["inbox-review"].exists)
            XCTAssertFalse(app.buttons["inbox-decline"].exists)
            XCTAssertFalse(app.staticTexts["inbox-loading"].exists)
            XCTAssertFalse(app.staticTexts["inbox-error"].exists)
        }
        open("hosted")
        XCTAssertTrue(all.waitForExistence(timeout: 5))
        XCTAssertTrue(refresh.wait(for: \.isEnabled, toEqual: true, timeout: 10))
        XCTAssertFalse(app.buttons["sharing-new"].exists)
        noInbox()
        cannotLeave()
        open("read-only")
        XCTAssertTrue(all.waitForExistence(timeout: 5))
        cannotLeave()
        XCTAssertTrue(all.wait(for: \.label, toEqual: "Not shared (8)", timeout: 10))
        all.click()
        let personal = app.buttons["sharing-row-personal"]
        XCTAssertTrue(personal.waitForExistence(timeout: 5))
        XCTAssertTrue(personal.wait(for: \.label, toEqual: "Personal · Only you", timeout: 5))
        XCTAssertFalse(app.buttons["sharing-new"].exists)
        noInbox()
        personal.click()
        XCTAssertFalse(app.buttons["sharing-add"].exists)
        refresh.click()
        open("offline")
        XCTAssertTrue(refresh.waitForExistence(timeout: 5))
        XCTAssertTrue(refresh.wait(for: \.isEnabled, toEqual: true, timeout: 10))
        XCTAssertEqual(incoming.label, "Team holidays · Shared with you · Read-only")
        cannotLeave()
        XCTAssertFalse(all.exists)
        XCTAssertEqual(personal.label, "Personal · Couldn’t check who has access")
        personal.click()
        XCTAssertTrue(app.staticTexts["sharing-members-error"].waitForExistence(timeout: 5))
        XCTAssertTrue(app.staticTexts["sharing-invites-error"].exists)
        noInbox()
        XCTAssertFalse(app.buttons["sharing-new"].exists)
        XCTAssertFalse(app.buttons["sharing-add"].exists)
        refresh.click()
        XCTAssertTrue(app.staticTexts["sharing-members-error"].waitForNonExistence(timeout: 5))
        XCTAssertTrue(refresh.waitForExistence(timeout: 5))
        XCTAssertTrue(refresh.wait(for: \.isEnabled, toEqual: true, timeout: 10))
        XCTAssertFalse(all.exists)
        open("unconfirmed")
        XCTAssertTrue(app.descendants(matching: .any)["sharing-unavailable"].firstMatch.waitForExistence(timeout: 5))
        XCTAssertFalse(refresh.exists)
        noInbox()
        XCTAssertFalse(incoming.exists)
        XCTAssertFalse(personal.exists)
        app.typeKey("1", modifierFlags: [.command, .option])
        changeAccount(to: "locked", shows: nil, in: app)
        XCTAssertTrue(app.buttons["Try Again"].waitForExistence(timeout: 5))
        app.typeKey(",", modifierFlags: .command)
        XCTAssertFalse(app.buttons["settings-sharing"].exists)
        noInbox()
        XCTAssertFalse(incoming.exists)
    }

    func testSubscriptionOnlyForHostedAccount() {
        let app = launchDemo()
        changeAccount(to: "hosted", in: app)
        app.typeKey(",", modifierFlags: .command)
        let subscription = app.buttons["Subscription"]
        XCTAssertTrue(subscription.waitForExistence(timeout: 5))
        app.buttons["settings-region"].click()
        XCTAssertTrue(app.buttons["24-hour"].waitForExistence(timeout: 5))
        XCTAssertFalse(app.buttons["send-settings"].exists)
        app.buttons["settings-calendar"].click()
        XCTAssertTrue(app.buttons["Sunday"].waitForExistence(timeout: 5))
        XCTAssertFalse(app.buttons["send-settings"].exists)
        subscription.click()
        XCTAssertTrue(text("Account access", in: app).waitForExistence(timeout: 5))
    }
}

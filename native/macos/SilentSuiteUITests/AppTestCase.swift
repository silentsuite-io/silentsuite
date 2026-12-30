// SPDX-License-Identifier: AGPL-3.0-only
import XCTest

@MainActor
class AppTestCase: XCTestCase {
    override func tearDown() async throws {
        if let testRun, testRun.totalFailureCount > 0 {
            screenshot(XCUIApplication(), "failed-" + name.filter(\.isLetter))
        }
    }

    func launch(zone: String = "Etc/UTC", arguments: [String] = []) -> XCUIApplication {
        continueAfterFailure = false
        let app = XCUIApplication()
        app.launchEnvironment["TZ"] = zone
        app.launchArguments = arguments
        app.launch()
        return app
    }

    func launchDemo(zone: String = "Etc/UTC", arguments: [String] = [], readyFor page: String? = nil) -> XCUIApplication {
        let app = launch(zone: zone, arguments: ["--demo"] + arguments)
        // Tests navigating straight to another page only need its sidebar command.
        // Avoid opening Month and scanning its entire event grid on every launch.
        if let page {
            let button = app.buttons[page].firstMatch
            XCTAssertTrue(button.exists || button.waitForExistence(timeout: 30), app.debugDescription)
            return app
        }
        // These fixtures include dates outside the current week.
        XCTAssertTrue(app.buttons["Month"].exists || app.buttons["Month"].waitForExistence(timeout: 30), app.debugDescription)
        app.buttons["Month"].click()
        XCTAssertTrue(event("Stand-up", in: app).exists || event("Stand-up", in: app).waitForExistence(timeout: 30), app.debugDescription)
        return app
    }

    func assertFullMonthRow(_ app: XCUIApplication) {
        let dates = app.descendants(matching: .any).matching(NSPredicate(
            format: "identifier IN %@", ["month-day", "month-today"])).allElementsBoundByIndex
        let window = app.windows.firstMatch.frame
        let frames = dates.prefix(7).map { $0.frame }
        XCTAssertEqual(frames.count, 7)
        XCTAssertTrue(frames.allSatisfy { !$0.isEmpty && window.contains($0) }, "\(frames) in \(window)")
        XCTAssertEqual(Set(frames.map { $0.midX.rounded() }).count, 7)
    }

    /// A button, or a row of the agenda. A text has its name as the value.
    func event(_ title: String, in app: XCUIApplication) -> XCUIElement {
        let text = XCUIElement.ElementType.staticText.rawValue
        return app.descendants(matching: .any).matching(NSPredicate(
            format: "label BEGINSWITH %@ OR (elementType == %lu AND value BEGINSWITH %@)",
            title + ",", text, title + ",")).firstMatch
    }

    /// Every day of the month grid that shows the event.
    func buttons(_ title: String, in app: XCUIApplication) -> XCUIElementQuery {
        app.buttons.matching(NSPredicate(format: "label BEGINSWITH %@", title + ","))
    }

    /// The month, or the days of the week, that the page shows.
    func pageTitle(_ app: XCUIApplication) -> String {
        app.buttons["page-title"].label
    }

    func titleField(_ app: XCUIApplication) -> XCUIElement { app.textFields["title"] }

    func problem(_ app: XCUIApplication) -> XCUIElement { app.staticTexts["problem"] }

    func waitForProblem(containing text: String, in app: XCUIApplication) {
        let shown = app.staticTexts.matching(
            NSPredicate(format: "identifier == 'problem' AND (value CONTAINS %@ OR label CONTAINS %@)", text, text))
        XCTAssertTrue(shown.firstMatch.waitForExistence(timeout: 20), app.debugDescription)
    }

    func create(_ title: String, in app: XCUIApplication) {
        app.typeKey("n", modifierFlags: .command)
        XCTAssertTrue(titleField(app).exists || titleField(app).waitForExistence(timeout: 5), app.debugDescription)
        replaceTitle(title, in: app)
    }

    func replaceTitle(_ title: String, in app: XCUIApplication) {
        let field = titleField(app)
        if app.checkBoxes["eventAllDay"].exists {
            revealEditorControl(field, in: app)
        }
        type(title, into: field)
    }

    func type(_ text: String, into field: XCUIElement) {
        field.click()
        field.typeKey("a", modifierFlags: .command)
        field.typeText(text)
    }

    // A sheet may have no hit point of its own. Send the wheel event to a visible
    // field inside the scroll area so the fixed header cannot intercept it.
    func scrollEditor(_ sheet: XCUIElement, by delta: CGFloat) {
        let area = sheet.scrollViews.firstMatch
        let bounds = area.frame
        let fields = area.descendants(matching: .any).allElementsBoundByIndex
        let anchor = fields.first {
            [.textField, .staticText, .button].contains($0.elementType)
                && bounds.contains($0.frame) && $0.isHittable
        }
        (anchor ?? area).scroll(byDeltaX: 0, deltaY: delta)
    }

    // A zone, weekdays or reminders can put the label controls below the fixed sheet footer.
    func revealEditorControl(_ control: XCUIElement, in app: XCUIApplication) {
        let sheet = app.sheets.firstMatch
        let viewport = sheet.scrollViews.firstMatch.frame
        // AppKit can clamp one wheel gesture in a long editor. Re-read the frame after each move.
        for _ in 0..<3 {
            let frame = control.frame
            if viewport.contains(frame) && control.isHittable { break }
            scrollEditor(sheet, by: viewport.midY - frame.midY)
        }
        XCTAssertTrue(control.wait(for: \.isHittable, toEqual: true, timeout: 5))
        XCTAssertTrue(viewport.contains(control.frame), "\(control.frame) outside \(viewport)")
    }

    func clickEditorControl(_ control: XCUIElement, in app: XCUIApplication) {
        revealEditorControl(control, in: app)
        control.click()
    }

    @discardableResult
    func openEventZone(_ app: XCUIApplication) -> XCUIElement {
        let field = app.buttons["event-zone"]
        XCTAssertTrue(field.wait(for: \.isEnabled, toEqual: true, timeout: 10))
        clickEditorControl(field, in: app)
        let search = app.textFields["event-zone-search"]
        XCTAssertTrue(search.waitForExistence(timeout: 5))
        return search
    }

    func chooseEventZone(_ name: String, in app: XCUIApplication) {
        let search = openEventZone(app)
        type(name, into: search)
        let result = app.buttons[name].firstMatch
        XCTAssertTrue(result.wait(for: \.isHittable, toEqual: true, timeout: 5))
        result.click()
        XCTAssertTrue(search.waitForNonExistence(timeout: 5))
        XCTAssertEqual(app.buttons["event-zone"].value as? String, name)
    }

    func typeEditorLabel(_ label: String, in app: XCUIApplication) {
        let field = app.textFields["label"]
        XCTAssertTrue(field.exists || field.waitForExistence(timeout: 5))
        revealEditorControl(field, in: app)
        type(label, into: field)
        XCTAssertEqual(field.value as? String, label)
    }

    func setLabelColor(_ hex: String, for label: String, in app: XCUIApplication, cancel: Bool = false) {
        let button = app.buttons["Change color for " + label]
        XCTAssertTrue(button.waitForExistence(timeout: 10))
        if app.sheets.firstMatch.exists { revealEditorControl(button, in: app) }
        button.click()
        let field = app.textFields["label-color-hex"]
        XCTAssertTrue(field.exists || field.waitForExistence(timeout: 5))
        type(hex, into: field)
        let apply = app.buttons["label-color-apply"]
        XCTAssertTrue(apply.isEnabled)
        app.buttons[cancel ? "label-color-cancel" : "label-color-apply"].click()
        XCTAssertTrue(field.waitForNonExistence(timeout: 5))
    }

    func checkLabelColor(_ background: String, text: String, for label: String, in app: XCUIApplication) {
        let button = app.buttons["Change color for " + label]
        XCTAssertTrue(button.waitForExistence(timeout: 10))
        let matches = NSPredicate(format: "value == %@", background + ", text " + text)
        wait(for: [expectation(for: matches, evaluatedWith: button)], timeout: 10)
    }

    func openTask(_ title: String, in app: XCUIApplication) {
        text(title, in: app).doubleClick()
        XCTAssertTrue(titleField(app).exists || titleField(app).waitForExistence(timeout: 5), app.debugDescription)
        XCTAssertEqual(titleField(app).value as? String, title)
    }

    /// The card is there when its name is: the list does not have this identifier.
    func select(_ name: String, in app: XCUIApplication) {
        text(name, in: app).click()
        let card = app.staticTexts.matching(
            NSPredicate(format: "identifier == 'card' AND (value == %@ OR label == %@)", name, name))
        XCTAssertTrue(card.firstMatch.waitForExistence(timeout: 5), app.debugDescription)
    }

    func edit(_ name: String, in app: XCUIApplication) {
        select(name, in: app)
        app.buttons["Edit"].firstMatch.click()
        XCTAssertTrue(titleField(app).exists || titleField(app).waitForExistence(timeout: 5), app.debugDescription)
    }

    func save(in app: XCUIApplication) {
        app.buttons["Save"].click()
        XCTAssertTrue(titleField(app).waitForNonExistence(timeout: 5), app.debugDescription)
    }

    /// The editor closes, and the bar has the change.
    func saveWithoutAnswer(in app: XCUIApplication) {
        app.buttons["Save"].click()
        XCTAssertTrue(titleField(app).waitForNonExistence(timeout: 5), app.debugDescription)
        // Notification Center can cover the trailing action until the banners disappear.
        XCTAssertTrue(app.buttons["Check Again"].wait(for: \.isHittable, toEqual: true, timeout: 30), app.debugDescription)
    }

    func signInAgain(as username: String? = nil, server: String? = nil, in app: XCUIApplication) {
        app.sheets.buttons["Sign In"].firstMatch.click()
        let password = app.secureTextFields["password"]
        XCTAssertTrue(password.waitForExistence(timeout: 5), app.debugDescription)
        if let username { type(username, into: app.textFields["username"]) }
        if let server {
            if !app.textFields["server"].exists {
                app.descendants(matching: .any)["Own server"].firstMatch.click()
            }
            type(server, into: app.textFields["server"])
        }
        type("made-up", into: password)
        app.buttons["submit"].click()
    }

    func checkEditorRecovery(as username: String? = nil, server: String? = nil, in app: XCUIApplication) {
        XCTAssertTrue(app.sheets.buttons["Sign In"].firstMatch.waitForExistence(timeout: 5), app.debugDescription)
        signInAgain(as: username, server: server, in: app)
        waitForProblem(containing: "Use the same account and server", in: app)
        screenshot(app, username != nil ? "editor-sign-in" : "editor-" + name.filter(\.isLetter))
        app.buttons["cancel-sign-in"].click()
        XCTAssertTrue(app.buttons["submit"].waitForNonExistence(timeout: 5))
        XCTAssertFalse(app.buttons["Save"].isEnabled)
        signInAgain(in: app)
        XCTAssertTrue(app.buttons["submit"].waitForNonExistence(timeout: 10), app.debugDescription)
        XCTAssertEqual(titleField(app).value as? String, "ended")
    }

    /// The full sign-in page has a disclosure. Editor recovery uses a segmented control instead.
    func enterOwnServer(_ address: String, in app: XCUIApplication) {
        app.buttons["Own server"].click()
        let field = app.textFields["server"]
        XCTAssertTrue(field.exists || field.waitForExistence(timeout: 5))
        XCTAssertTrue(app.buttons["use-hosted"].exists)
        type(address, into: field)
        XCTAssertEqual(field.value as? String, address)
    }

    func signInToTwoFactorDemo(_ app: XCUIApplication) {
        guard app.launchArguments.contains("--demo") else { return XCTFail("Requires the demo") }
        app.typeKey("1", modifierFlags: [.command, .option])
        changeAccount(to: "two-factor", server: "https://sync.example.com", shows: nil, in: app)
        let challenge = app.textFields["code"]
        XCTAssertTrue(challenge.waitForExistence(timeout: 5))
        type("123456", into: challenge)
        app.buttons["Sign In"].click()
        XCTAssertTrue(app.buttons["Settings"].firstMatch.exists || app.buttons["Settings"].firstMatch.waitForExistence(timeout: 5))
    }

    func openEmptyCalendar(_ app: XCUIApplication) {
        app.typeKey("1", modifierFlags: [.command, .option])
        changeAccount(to: "welcome", server: "https://sync.example.com", shows: nil, in: app)
        XCTAssertTrue(app.buttons["first-import-entry"].waitForExistence(timeout: 10), app.debugDescription)
        XCTAssertTrue(app.buttons["Today"].isHittable)
        XCTAssertFalse(app.buttons["first-import-files"].exists)
    }

    func changeAccount(to username: String, server: String? = nil, remember: Bool = true, shows title: String? = "Stand-up",
                               in app: XCUIApplication) {
        signOut(app)
        let field = app.textFields["username"]
        XCTAssertTrue(field.exists || field.waitForExistence(timeout: 5), app.debugDescription)
        if let server { enterOwnServer(server, in: app) }
        type(username, into: field)
        type("made-up", into: app.secureTextFields["password"])
        if !remember { app.descendants(matching: .any)["Keep me signed in"].firstMatch.click() }
        app.buttons["Sign In"].click()
        XCTAssertTrue(field.waitForNonExistence(timeout: 5), app.debugDescription)
        if let title { XCTAssertTrue(event(title, in: app).exists || event(title, in: app).waitForExistence(timeout: 5), app.debugDescription) }
    }

    // Compare the content area with the desktop layout, excluding the native title bar.
    func assertNoteSplit(_ app: XCUIApplication, width: Int, preview: Bool) {
        let window = app.windows.firstMatch.frame
        let narrow = width == 768
        let row = noteRow("Lisbon in December", in: app)
        XCTAssertTrue(row.waitForExistence(timeout: 5))
        XCTAssertEqual(window.width, CGFloat(width), accuracy: 1)
        XCTAssertEqual(row.frame.minX - window.minX, narrow ? 72 : 256, accuracy: 2)
        let title = titleField(app).frame
        XCTAssertEqual(title.minX - row.frame.minX, 320 + 16, accuracy: 2)
        XCTAssertEqual(title.width, narrow ? 344 : 672, accuracy: 2)
        let actions = app.buttons["Note actions"].frame
        let picker = app.popUpButtons["move-notebook"].frame
        let toggle = app.buttons[preview ? "Show source" : "Preview"].frame
        XCTAssertEqual(actions.midY - picker.midY, narrow ? 44 : 0, accuracy: 3)
        XCTAssertEqual(actions.midY, toggle.midY, accuracy: 2)
        XCTAssertLessThanOrEqual(toggle.maxX, actions.minX)
        XCTAssertLessThanOrEqual(actions.maxY, title.minY)
        for frame in [picker, toggle, actions, title] {
            XCTAssertTrue(window.contains(frame))
            XCTAssertGreaterThan(frame.minX, row.frame.maxX)
        }
        let contentTop = app.buttons["New note"].frame.minY - 64
        let body = preview ? app.staticTexts["note-text"] : app.textViews["note-body"]
        XCTAssertTrue(body.waitForExistence(timeout: 5))
        // The text view and the first formatted heading both have a 13-point inset.
        XCTAssertEqual(body.frame.minY - contentTop - 13, narrow ? 261 : 217, accuracy: 3)
        XCTAssertGreaterThan(body.frame.minX, title.minX)
        XCTAssertLessThanOrEqual(body.frame.maxX, title.maxX + 1)
    }

    func noteRow(_ title: String, in app: XCUIApplication) -> XCUIElement {
        app.buttons.matching(NSPredicate(format: "identifier == 'note-row' AND label == %@", title)).firstMatch
    }

    func text(_ text: String, in app: XCUIApplication) -> XCUIElement {
        app.staticTexts.matching(NSPredicate(format: "value == %@ OR label == %@", text, text)).firstMatch
    }

    // macOS may report the heading as a group rather than a static text element.
    func connectedHeading(in app: XCUIApplication) -> XCUIElement {
        let title = "Connected event · View only"
        return app.descendants(matching: .any).matching(NSPredicate(
            format: "identifier == 'event-heading' AND (value == %@ OR label == %@)", title, title)).firstMatch
    }

    func pick(_ choice: String, from picker: String, in app: XCUIApplication) {
        if picker.hasPrefix("event-reminder") { revealEditorControl(app.popUpButtons[picker], in: app) }
        app.popUpButtons[picker].click()
        app.popUpButtons[picker].menuItems[choice].click()
    }

    func expandRepeat(in app: XCUIApplication) {
        let custom = app.buttons["repeat-custom"]
        XCTAssertTrue(custom.waitForExistence(timeout: 5))
        revealEditorControl(custom, in: app)
        custom.click()
        let count = app.textFields["repeat-count"]
        XCTAssertTrue(count.waitForExistence(timeout: 5))
        let sheet = app.sheets.firstMatch
        let viewport = sheet.scrollViews.firstMatch.frame
        scrollEditor(sheet, by: viewport.midY - count.frame.midY)
        let after = app.radioButtons["After"]
        XCTAssertTrue(after.wait(for: \.isHittable, toEqual: true, timeout: 5))
        let never = app.radioButtons["Never"]
        let onDate = app.radioButtons["On"]
        for control in [never, after, onDate, count, app.datePickers["last-day"]] {
            XCTAssertTrue(viewport.contains(control.frame), "\(control.frame) outside \(viewport)")
        }
        XCTAssertLessThan(never.frame.midY, after.frame.midY)
        XCTAssertLessThan(after.frame.midY, onDate.frame.midY)
    }

    func addCustomReminder(in app: XCUIApplication) {
        clickEditorControl(app.buttons["add-reminder"], in: app)
        let second = app.popUpButtons["event-reminder-2"]
        XCTAssertTrue(second.waitForExistence(timeout: 5))
        XCTAssertEqual(second.value as? String, "15 minutes before")
        pick("Custom…", from: "event-reminder-2", in: app)
        let minutes = app.textFields["reminder-minutes-2"]
        XCTAssertTrue(minutes.waitForExistence(timeout: 5))
        XCTAssertEqual(minutes.value as? String, "10")
        type("45", into: minutes)
        XCTAssertEqual(minutes.value as? String, "45")
    }

    func choose(_ button: String, in app: XCUIApplication) {
        // Dialog buttons are in the Touch Bar as well, so a click needs one of them.
        let shown = app.windows.buttons[button].firstMatch
        XCTAssertTrue(shown.waitForExistence(timeout: 5), app.debugDescription)
        shown.click()
        XCTAssertTrue(titleField(app).waitForNonExistence(timeout: 30), app.debugDescription)
    }

    func openImport(_ app: XCUIApplication) {
        app.buttons["Settings"].firstMatch.click()
        let topic = app.buttons["settings-import"]
        XCTAssertTrue(topic.waitForExistence(timeout: 5))
        topic.click()
        assertImportHeading(app)
    }

    func assertImportHeading(_ app: XCUIApplication) {
        // A SwiftUI heading can have a different accessibility role from static text.
        let heading = app.descendants(matching: .any).matching(identifier: "settings-heading-import")
            .matching(NSPredicate(format: "label == 'Import Data' OR value == 'Import Data' OR title == 'Import Data'"))
            .firstMatch
        XCTAssertTrue(heading.waitForExistence(timeout: 5))
    }

    func showImportFiles(_ app: XCUIApplication) {
        app.buttons["manage-clear-calendar"].firstMatch.scroll(byDeltaX: 0, deltaY: -1200)
        let files = app.buttons["import-files-calendar"]
        XCTAssertTrue(files.wait(for: \.isHittable, toEqual: true, timeout: 5))
    }

    func showImportTop(_ app: XCUIApplication) {
        // A refresh after the file panel closes may already have returned to the top.
        let files = app.buttons["import-files-calendar"]
        if files.isHittable { files.scroll(byDeltaX: 0, deltaY: 1200) }
        let clear = app.buttons["manage-clear-calendar"].firstMatch
        XCTAssertTrue(clear.wait(for: \.isHittable, toEqual: true, timeout: 5))
    }

    func openExperimental(_ app: XCUIApplication) {
        app.typeKey(",", modifierFlags: .command)
        let experimental = app.buttons["settings-experimental"]
        XCTAssertTrue(experimental.waitForExistence(timeout: 10), app.debugDescription)
        experimental.click()
    }

    func setOfflineCopy(_ keep: Bool, in app: XCUIApplication) {
        let toggle = app.checkBoxes["offline-copy"]
        XCTAssertTrue(toggle.waitForExistence(timeout: 10), app.debugDescription)
        XCTAssertTrue(toggle.isEnabled)
        XCTAssertEqual(toggle.value.map { "\($0)" }, keep ? "0" : "1")
        toggle.click()
        let changed = NSPredicate(format: "enabled == true AND value == %d", keep ? 1 : 0)
        wait(for: [expectation(for: changed, evaluatedWith: toggle)], timeout: 30)
    }

    func openDemoFreePlan(_ app: XCUIApplication) {
        app.typeKey("1", modifierFlags: [.command, .option])
        changeAccount(to: "free", shows: nil, in: app)
        XCTAssertTrue(app.buttons["Settings"].firstMatch.exists || app.buttons["Settings"].firstMatch.waitForExistence(timeout: 5))
        app.buttons["Settings"].firstMatch.click()
        let topic = app.buttons["settings-subscription"]
        XCTAssertTrue(topic.waitForExistence(timeout: 5))
        topic.click()
        let calendar = app.popUpButtons["free-list-calendar"]
        XCTAssertTrue(calendar.waitForExistence(timeout: 5), app.debugDescription)
        XCTAssertTrue(calendar.wait(for: \.isEnabled, toEqual: true, timeout: 5))
        XCTAssertEqual(calendar.value as? String, "Personal")
        XCTAssertTrue(text("82%", in: app).exists)
        XCTAssertTrue(app.checkBoxes["free-note-0"].isHittable)
        XCTAssertFalse(app.staticTexts["free-error"].exists)
    }

    func signOut(_ app: XCUIApplication) {
        app.menuBars.menuBarItems["Account"].click()
        app.menuBars.menuItems["Sign Out"].click()
    }

    func screenshot(_ app: XCUIApplication, _ name: String) {
        let attachment = XCTAttachment(screenshot: app.windows.firstMatch.screenshot())
        attachment.name = name
        attachment.lifetime = .keepAlways
        add(attachment)
    }
}

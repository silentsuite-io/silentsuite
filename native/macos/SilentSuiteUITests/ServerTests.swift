// SPDX-License-Identifier: AGPL-3.0-only
import XCTest

/// Signs in to the repo's own sync server, which test/run.mjs starts. Another client, with the web
/// app's library, made the account and the event "First". Once this app has read the calendar, it adds
/// "Second", two tasks and two contacts. At the end test/run.mjs looks for this app's changes with
/// that client, and whether something of its own was lost.
///
/// Xcode runs the tests in the order of their names, so each one finds what the one before it left.
final class ServerTests: AppTestCase {
    private func setting(_ name: String) throws -> String {
        guard let value = ProcessInfo.processInfo.environment["SS_FIXTURE_\(name)"] else {
            throw XCTSkip("Run test/run.mjs, which starts the server")
        }
        return value
    }

    /// Wait for the second client to finish before proceeding in the app.
    private func signal(_ action: String, expecting body: String = "") throws {
        let base = try setting("SIGNAL")
        let url = try XCTUnwrap(URL(string: base + action))
        var request = URLRequest(url: url, timeoutInterval: 30)
        request.httpMethod = "POST"
        let finished = expectation(description: action)
        URLSession.shared.dataTask(with: request) { data, response, error in
            defer { finished.fulfill() }
            XCTAssertNil(error)
            XCTAssertEqual((response as? HTTPURLResponse)?.statusCode, 200)
            XCTAssertEqual(data, Data(body.utf8))
        }.resume()
        wait(for: [finished], timeout: 35)
    }

    private func signIn(_ app: XCUIApplication, user: String = "USER") throws {
        let username = app.textFields["username"]
        XCTAssertTrue(username.waitForExistence(timeout: 30), app.debugDescription)
        enterOwnServer(try setting("SERVER"), in: app)
        type(try setting(user), into: username)
        type(try setting("PASSWORD"), into: app.secureTextFields["password"])
        app.buttons["Sign In"].click()
    }

    private func show(_ area: String, until title: String, in app: XCUIApplication) {
        app.typeKey(area, modifierFlags: [.command, .option])
        XCTAssertTrue(text(title, in: app).waitForExistence(timeout: 30), app.debugDescription)
    }

    private func delete(_ name: String, _ button: String, in app: XCUIApplication) {
        app.buttons["Delete"].firstMatch.click()
        choose(button, in: app)
        XCTAssertTrue(text(name, in: app).waitForNonExistence(timeout: 30), app.debugDescription)
    }

    private func enableOfflineCopy(_ app: XCUIApplication) {
        openExperimental(app)
        setOfflineCopy(true, in: app)
        XCTAssertTrue(app.staticTexts["offline-copy-synced"].waitForExistence(timeout: 60), app.debugDescription)
        app.typeKey("1", modifierFlags: [.command, .option])
        XCTAssertTrue(event("Changed", in: app).waitForExistence(timeout: 10))
    }

    private func chooseTaskFile(_ file: URL, in app: XCUIApplication) {
        let choose = app.buttons["import-files-tasks"]
        XCTAssertTrue(choose.waitForExistence(timeout: 60))
        wait(for: [expectation(for: NSPredicate(format: "enabled == true"), evaluatedWith: choose)], timeout: 10)
        if !choose.isHittable {
            if app.buttons["first-import-back"].exists {
                // The welcome screen has no Manage imported data section to scroll from.
                app.windows.firstMatch.scroll(byDeltaX: 0, deltaY: -1200)
                XCTAssertTrue(choose.wait(for: \.isHittable, toEqual: true, timeout: 5))
            } else {
                showImportFiles(app)
            }
        }
        // Checking the lists and scrolling after dismissal can move this
        // button between mouse down and mouse up. Wait for the same frame.
        var previous = CGRect.null
        let deadline = Date().addingTimeInterval(10)
        while Date() < deadline {
            if choose.exists && choose.isEnabled && choose.isHittable {
                let frame = choose.frame
                if frame == previous && !frame.isEmpty { break }
                previous = frame
            } else {
                previous = .null
            }
        }
        XCTAssertTrue(choose.isHittable)
        choose.click()
        let open = app.sheets.buttons["Open"].firstMatch
        XCTAssertTrue(open.waitForExistence(timeout: 10), "Expected Open after choosing \(file.pathExtension)")
        app.typeKey("g", modifierFlags: [.command, .shift])
        app.typeText(file.path)
        app.typeKey(.return, modifierFlags: [])
        wait(for: [expectation(for: NSPredicate(format: "enabled == true"), evaluatedWith: open)], timeout: 10)
        open.click()
    }

    func testVerifyBirthdaysCalendar() throws {
        let owner = try setting("BIRTHDAY_USER")
        guard owner == "macos-birthdays@example.test",
              try setting("SERVER") == "https://server.ss-fixture.test:8445" else {
            return XCTFail("Birthdays requires the disposable sync fixture")
        }
        let app = launch()
        try signIn(app, user: "BIRTHDAY_USER")
        XCTAssertTrue(app.buttons["Settings"].firstMatch.waitForExistence(timeout: 60))
        isolatedOwner = owner

        func calendar() {
            app.typeKey("1", modifierFlags: [.command, .option])
            app.typeKey("2", modifierFlags: .command)
            XCTAssertTrue(event("Birthday setup", in: app).waitForExistence(timeout: 60))
        }
        func extras() {
            app.typeKey(",", modifierFlags: .command)
            XCTAssertTrue(app.buttons["settings-extras"].waitForExistence(timeout: 10))
            app.buttons["settings-extras"].click()
        }
        let toggle = app.checkBoxes["birthdays-calendar"]
        func confirmed(_ value: Int) {
            let ready = NSPredicate(format: "value == %d AND enabled == true", value)
            wait(for: [expectation(for: ready, evaluatedWith: toggle)], timeout: 60)
            XCTAssertFalse(app.staticTexts["birthdays-outcome"].exists)
        }

        calendar()
        let birthday = event("🎂 Iris Stone", in: app)
        XCTAssertFalse(birthday.exists)
        event("Birthday setup", in: app).click()
        XCTAssertTrue(titleField(app).waitForExistence(timeout: 10))
        XCTAssertFalse(app.buttons["birthday-contact"].exists)
        app.buttons["Cancel"].firstMatch.click()
        XCTAssertTrue(titleField(app).waitForNonExistence(timeout: 5))
        extras()
        confirmed(0)
        toggle.click()
        confirmed(1)
        screenshot(app, "server-birthdays-on")
        calendar()
        XCTAssertTrue(birthday.waitForExistence(timeout: 60))
        birthday.click()
        let link = app.buttons["birthday-contact"]
        XCTAssertTrue(link.waitForExistence(timeout: 10))
        XCTAssertEqual(link.label, "Open contact")
        XCTAssertFalse(app.buttons["Save"].exists)
        screenshot(app, "server-birthday-event")
        link.click()
        let card = app.staticTexts["card"]
        XCTAssertTrue(card.waitForExistence(timeout: 10))
        XCTAssertTrue(card.label == "Iris Stone" || (card.value as? String) == "Iris Stone")
        XCTAssertTrue(app.links["+49 30 23125 102"].waitForExistence(timeout: 5))

        // Hidden books must not be made visible to follow a link.
        let book = app.checkBoxes["Fixture contacts"]
        book.click()
        XCTAssertTrue(card.waitForNonExistence(timeout: 5))
        calendar()
        XCTAssertTrue(birthday.waitForExistence(timeout: 10))
        birthday.click()
        XCTAssertTrue(link.waitForExistence(timeout: 10))
        XCTAssertEqual(link.label, "Open Contacts")
        link.click()
        XCTAssertTrue(book.waitForExistence(timeout: 10))
        XCTAssertEqual(book.value as? Int, 0)
        XCTAssertFalse(card.exists)
        XCTAssertFalse(text("Iris Stone", in: app).exists)

        extras()
        confirmed(1)
        toggle.click()
        confirmed(0)
        calendar()
        XCTAssertTrue(birthday.waitForNonExistence(timeout: 60))
        signOut(app)
        XCTAssertTrue(app.textFields["username"].waitForExistence(timeout: 10))
    }

    // The fixture client checks the original calendar independently after sign-out.
    func testVerifyCalendarMove() throws {
        _ = try setting("MOVE_USER")
        let app = launch()
        try signIn(app, user: "MOVE_USER")
        let original = event("Lunch", in: app)
        XCTAssertTrue(original.waitForExistence(timeout: 60), app.debugDescription)
        app.buttons["Add calendar"].click()
        let field = app.textFields["list-name"]
        XCTAssertTrue(field.waitForExistence(timeout: 10))
        field.typeText("Outings")
        app.typeKey(.return, modifierFlags: [])
        XCTAssertTrue(app.checkBoxes["Outings"].waitForExistence(timeout: 30))
        original.click()
        let destination = app.buttons.matching(NSPredicate(
            format: "identifier BEGINSWITH 'event-calendar-' AND label == 'Outings'")).firstMatch
        XCTAssertTrue(destination.waitForExistence(timeout: 30), app.debugDescription)
        clickEditorControl(destination, in: app)
        replaceTitle("Team lunch", in: app)
        app.buttons["Save"].click()
        choose("confirm-event-move", in: app)
        let moved = event("Team lunch", in: app)
        XCTAssertTrue(moved.waitForExistence(timeout: 30), app.debugDescription)
        XCTAssertTrue(moved.label.contains("Outings"), moved.label)
        XCTAssertTrue(original.waitForNonExistence(timeout: 10))
        XCTAssertFalse(app.staticTexts["event-move-notice"].exists)
        signOut(app)
        try signIn(app, user: "MOVE_USER")
        XCTAssertTrue(moved.waitForExistence(timeout: 60), app.debugDescription)
        XCTAssertTrue(moved.label.contains("Outings"), moved.label)
        XCTAssertFalse(original.exists)
        moved.click()
        XCTAssertTrue(destination.waitForExistence(timeout: 30))
        XCTAssertTrue(destination.isSelected)
        XCTAssertEqual(app.textFields["location"].value as? String, "Studio")
        app.buttons["Cancel"].firstMatch.click()
        XCTAssertTrue(titleField(app).waitForNonExistence(timeout: 5))
        signOut(app)
        XCTAssertTrue(app.textFields["username"].waitForExistence(timeout: 10))
    }

    // The second client checks both wall times, both TZIDs and the untouched floating format.
    func testVerifyEventTimeZones() throws {
        _ = try setting("ZONE_USER")
        let app = launch()
        try signIn(app, user: "ZONE_USER")
        XCTAssertTrue(app.buttons["Settings"].firstMatch.waitForExistence(timeout: 30))
        app.typeKey("1", modifierFlags: [.command, .option])
        app.typeKey("2", modifierFlags: .command)
        let zone = app.buttons["event-zone"]
        let title = titleField(app)
        func open(_ name: String, expected: String) {
            let item = event(name, in: app)
            XCTAssertTrue(item.waitForExistence(timeout: 30))
            item.click()
            XCTAssertTrue(zone.waitForExistence(timeout: 10))
            XCTAssertEqual(zone.value as? String, expected)
        }
        func close(_ button: String) {
            app.buttons[button].firstMatch.click()
            XCTAssertTrue(title.waitForNonExistence(timeout: 30))
        }

        open("Anchored", expected: "Europe/Berlin")
        chooseEventZone("Asia/Tokyo", in: app)
        close("Cancel")
        open("Anchored", expected: "Europe/Berlin")
        chooseEventZone("America/New_York", in: app)
        let allDay = app.descendants(matching: .any)["eventAllDay"].firstMatch
        clickEditorControl(allDay, in: app)
        XCTAssertTrue(zone.waitForNonExistence(timeout: 5))
        clickEditorControl(allDay, in: app)
        XCTAssertTrue(zone.waitForExistence(timeout: 5))
        XCTAssertEqual(zone.value as? String, "America/New_York")
        close("Save")
        open("Anchored", expected: "America/New_York")
        close("Cancel")

        open("Floating clock", expected: "Floating")
        chooseEventZone("Europe/Berlin", in: app)
        let restore = app.buttons["event-zone-restore"]
        revealEditorControl(restore, in: app)
        restore.click()
        XCTAssertEqual(zone.value as? String, "Floating")
        replaceTitle("Local clock", in: app)
        close("Save")
        open("Local clock", expected: "Floating")
        close("Cancel")

        open("Studio", expected: "Custom/Studio")
        chooseEventZone("Europe/Berlin", in: app)
        app.buttons["Save"].click()
        waitForProblem(containing: "Unknown time zone", in: app)
        XCTAssertEqual(title.value as? String, "Studio")
        close("Cancel")
        open("Studio", expected: "Custom/Studio")
        replaceTitle("Studio visit", in: app)
        close("Save")
        open("Studio visit", expected: "Custom/Studio")
        close("Cancel")

        app.typeKey("1", modifierFlags: .command)
        create("New zone", in: app)
        chooseEventZone("Africa/Abidjan", in: app)
        close("Save")
        open("New zone", expected: "Africa/Abidjan")
        close("Cancel")
        signOut(app)
        XCTAssertTrue(app.textFields["username"].waitForExistence(timeout: 10))
    }

    func testVerifyFirstNotebook() throws {
        _ = try setting("FIRST_NOTE_USER")
        let app = launch()
        try signIn(app, user: "FIRST_NOTE_USER")
        let notes = app.buttons["Notes"].firstMatch
        XCTAssertTrue(notes.waitForExistence(timeout: 30))
        notes.click()
        let personal = app.checkBoxes["Personal Notes"]
        XCTAssertTrue(personal.waitForExistence(timeout: 60), app.debugDescription)
        XCTAssertFalse(app.buttons["first-notebook-retry"].exists)
        app.buttons["New note"].click()
        XCTAssertTrue(titleField(app).waitForExistence(timeout: 10))
        replaceTitle("First itinerary", in: app)
        app.buttons["Done"].firstMatch.click()
        let row = noteRow("First itinerary", in: app)
        XCTAssertTrue(row.waitForExistence(timeout: 30))
        app.terminate()
        app.launch()
        XCTAssertTrue(notes.waitForExistence(timeout: 30))
        notes.click()
        XCTAssertTrue(row.waitForExistence(timeout: 60), app.debugDescription)
        XCTAssertEqual(app.checkBoxes.matching(NSPredicate(format: "label == 'Personal Notes'")).count, 1)
        XCTAssertTrue(personal.exists)
        app.typeKey("1", modifierFlags: [.command, .option])
        signOut(app)
        XCTAssertTrue(app.textFields["username"].waitForExistence(timeout: 10))
    }

    private var isolatedOwner: String?

    override func tearDown() async throws {
        try await super.tearDown() // Capture the original failure before leaving the fixture.
        guard let isolatedOwner, isolatedOwner.hasSuffix("@example.test"),
              let testRun, testRun.totalFailureCount > 0 else { return }
        // A failed test can leave a menu open and a remembered account for the next server test.
        let app = launch()
        guard app.menuBars.menuItems[isolatedOwner].firstMatch.waitForExistence(timeout: 10) else { return }
        signOut(app)
        XCTAssertTrue(app.textFields["username"].waitForExistence(timeout: 10))
    }

    func testVerifyIncomingInvitations() throws {
        let owner = try setting("INBOX_USER")
        let sender = try setting("INBOX_SENDER")
        let expected = try setting("INBOX_PRINT")
        XCTAssertFalse(expected.isEmpty)
        let app = launch()
        try signIn(app, user: "INBOX_USER")
        XCTAssertTrue(app.buttons["Tasks"].firstMatch.waitForExistence(timeout: 60))
        isolatedOwner = owner
        app.buttons["Tasks"].firstMatch.click()
        XCTAssertTrue(text("Inbox setup", in: app).waitForExistence(timeout: 60))
        app.typeKey(",", modifierFlags: .command)
        app.buttons["settings-sharing"].click()
        let review = app.buttons["inbox-review"]
        let decline = app.buttons["inbox-decline-unsupported"]
        let refresh = app.buttons["sharing-refresh"]
        let senderPrint = app.staticTexts["invite-fingerprint"]
        let compared = app.checkBoxes["invite-compared"]
        let accept = app.buttons["inbox-accept"]

        func compareSender() {
            XCTAssertTrue(review.waitForExistence(timeout: 30))
            XCTAssertTrue(review.wait(for: \.isEnabled, toEqual: true, timeout: 30))
            review.click()
            XCTAssertTrue(senderPrint.waitForExistence(timeout: 5))
            XCTAssertTrue(text("\(sender) · Calendar · Read-only", in: app).exists)
            XCTAssertEqual((senderPrint.value as? String ?? senderPrint.label).filter { !$0.isWhitespace }, expected)
            XCTAssertTrue(text("The sender name is supplied by the server and is not verified. Ask the sender to read you the account fingerprint from Settings → Security in person or on a call. Accept only if every character matches.", in: app).exists)
            XCTAssertEqual(compared.value as? Int, 0)
            XCTAssertFalse(accept.isEnabled)
            compared.click()
            XCTAssertTrue(accept.wait(for: \.isEnabled, toEqual: true, timeout: 5))
        }

        XCTAssertTrue(decline.waitForExistence(timeout: 60))
        XCTAssertTrue(app.staticTexts["inbox-unsupported"].exists)
        let unreadable = app.staticTexts["inbox-unreadable"]
        let problem = app.buttons["inbox-decline-problem"]
        XCTAssertTrue(unreadable.exists)
        XCTAssertTrue(text("This invitation cannot be opened.", in: app).exists)
        XCTAssertTrue(problem.exists)
        let kind = app.staticTexts["inbox-kind"]
        XCTAssertTrue(kind.exists)
        XCTAssertEqual(kind.value as? String ?? kind.label, "Calendar")
        XCTAssertEqual(app.buttons.matching(identifier: "inbox-decline-unsupported").count, 1)
        XCTAssertEqual(app.buttons.matching(identifier: "inbox-decline").count, 1)
        XCTAssertTrue(text("\(sender) · Read-only", in: app).exists)
        XCTAssertTrue(text("\(sender) · Read/write", in: app).exists)
        XCTAssertEqual(app.buttons.matching(identifier: "inbox-review").count, 1)
        XCTAssertTrue(app.buttons["inbox-decline"].exists)
        compareSender()
        app.typeKey(.escape, modifierFlags: [])
        XCTAssertTrue(senderPrint.waitForNonExistence(timeout: 5))
        try signal("inbox-cancelled", expecting: "0,0")
        decline.click()
        XCTAssertTrue(text("Declined the invitation from \(sender).", in: app).waitForExistence(timeout: 60))
        XCTAssertTrue(decline.waitForNonExistence(timeout: 10))
        XCTAssertTrue(review.waitForExistence(timeout: 30))
        XCTAssertFalse(app.staticTexts["inbox-unsupported"].exists)
        try signal("inbox-declined", expecting: "0,1")

        // The refreshed inbox has a different one-use check and must start unchecked.
        compareSender()
        accept.click()
        XCTAssertTrue(text("Invitation accepted. Shared collections are refreshing now.", in: app)
            .waitForExistence(timeout: 60))
        let shared = app.buttons.matching(NSPredicate(
            format: "identifier BEGINSWITH 'sharing-row-' AND label == 'Peer calendar · Shared with you · Read-only'"))
        XCTAssertTrue(shared.firstMatch.waitForExistence(timeout: 60))
        XCTAssertTrue(app.buttons["sharing-new"].waitForExistence(timeout: 30))
        XCTAssertFalse(review.exists)
        XCTAssertFalse(accept.exists)
        try signal("inbox-accepted", expecting: "1,1")
        refresh.click()
        XCTAssertTrue(shared.firstMatch.waitForExistence(timeout: 30))
        XCTAssertTrue(app.buttons["sharing-new"].waitForExistence(timeout: 30))
        XCTAssertTrue(app.staticTexts["inbox-loading"].waitForNonExistence(timeout: 10))
        XCTAssertFalse(app.staticTexts["inbox-error"].exists)
        XCTAssertFalse(review.exists)
        XCTAssertEqual(shared.count, 1)
        try signal("inbox-refreshed", expecting: "1,1")

        // Only the unreadable invitation remains. It cannot reach the fingerprint sheet.
        XCTAssertTrue(unreadable.exists)
        XCTAssertFalse(kind.exists)
        XCTAssertFalse(app.buttons["inbox-decline"].exists)
        XCTAssertTrue(problem.wait(for: \.isEnabled, toEqual: true, timeout: 10))
        problem.click()
        let confirm = app.buttons["sharing-confirm"]
        XCTAssertTrue(confirm.waitForExistence(timeout: 5))
        XCTAssertTrue(text("This invitation from \(sender) (Read-only) cannot be opened. Decline it?", in: app).exists)
        XCTAssertFalse(senderPrint.exists)
        XCTAssertFalse(accept.exists)
        app.typeKey(.escape, modifierFlags: [])
        XCTAssertTrue(confirm.waitForNonExistence(timeout: 5))
        XCTAssertTrue(unreadable.exists)
        try signal("inbox-kept", expecting: "1,1")
        problem.click()
        XCTAssertTrue(confirm.waitForExistence(timeout: 5))
        confirm.click()
        XCTAssertTrue(text("Invitation declined.", in: app).waitForExistence(timeout: 60))
        XCTAssertTrue(unreadable.waitForNonExistence(timeout: 10))
        XCTAssertTrue(app.buttons["sharing-new"].waitForExistence(timeout: 30))
        try signal("inbox-removed", expecting: "1,2")
        refresh.click()
        XCTAssertTrue(shared.firstMatch.waitForExistence(timeout: 30))
        XCTAssertTrue(app.buttons["sharing-new"].waitForExistence(timeout: 30))
        XCTAssertTrue(app.staticTexts["inbox-loading"].waitForNonExistence(timeout: 10))
        XCTAssertFalse(app.staticTexts["inbox-error"].exists)
        XCTAssertFalse(app.staticTexts["inbox-heading"].exists)
        XCTAssertFalse(problem.exists)
        try signal("inbox-checked", expecting: "1,2")

        shared.firstMatch.click()
        let leave = app.buttons["sharing-leave"]
        XCTAssertTrue(leave.waitForExistence(timeout: 10))
        XCTAssertFalse(app.buttons["sharing-add"].exists)
        leave.click()
        XCTAssertTrue(text("Leave shared Peer calendar? This removes it from this account.", in: app)
            .waitForExistence(timeout: 5))
        app.typeKey(.escape, modifierFlags: [])
        XCTAssertTrue(app.sheets.firstMatch.waitForNonExistence(timeout: 5))
        try signal("leave-back", expecting: "0")
        leave.click()
        app.buttons["sharing-confirm"].click()
        XCTAssertTrue(text("Left Peer calendar.", in: app).waitForExistence(timeout: 60))
        XCTAssertTrue(app.buttons["sharing-new"].waitForExistence(timeout: 30))
        XCTAssertEqual(shared.count, 0)
        try signal("leave-left", expecting: "1")
        refresh.click()
        XCTAssertTrue(app.buttons["sharing-new"].waitForExistence(timeout: 30))
        XCTAssertEqual(shared.count, 0)
        try signal("leave-refreshed", expecting: "1")
        signOut(app)
        XCTAssertTrue(app.textFields["username"].waitForExistence(timeout: 10))
    }

    func testVerifyNoteContactLinks() throws {
        let owner = try setting("NOTE_LINK_USER")
        guard owner == "macos-note-links@example.test",
              try setting("SERVER") == "https://server.ss-fixture.test:8445" else {
            return XCTFail("Note links require the disposable sync fixture")
        }
        let app = launch(arguments: ["--slow-link-refresh"])
        try signIn(app, user: "NOTE_LINK_USER")
        let notes = app.buttons["Notes"].firstMatch
        XCTAssertTrue(notes.waitForExistence(timeout: 60))
        isolatedOwner = owner
        notes.click()
        let row = noteRow("fixture", in: app)
        XCTAssertTrue(row.waitForExistence(timeout: 60))
        row.click()
        let picker = app.buttons["link-contacts"]
        let search = app.textFields["link-search"]
        let confirm = app.buttons["confirm-links"]
        let iris = app.checkBoxes["Iris Stone"]
        let nora = app.checkBoxes["Nora Lake"]
        let contact = app.buttons["linked-contact"].firstMatch
        let note = app.buttons["linked-note"]
        let remove = app.buttons["remove-note-link"].firstMatch

        func openPicker() {
            XCTAssertTrue(picker.waitForExistence(timeout: 30))
            XCTAssertTrue(picker.wait(for: \.isEnabled, toEqual: true, timeout: 30))
            picker.click()
            XCTAssertTrue(search.waitForExistence(timeout: 10))
            XCTAssertFalse(confirm.isEnabled)
        }

        openPicker()
        iris.click()
        app.typeKey(.escape, modifierFlags: [])
        XCTAssertTrue(search.waitForNonExistence(timeout: 5))
        XCTAssertFalse(contact.exists)
        openPicker()
        type("Lake", into: search)
        XCTAssertTrue(iris.waitForNonExistence(timeout: 5))
        nora.click()
        search.click()
        search.typeKey("a", modifierFlags: .command)
        search.typeKey(.delete, modifierFlags: [])
        XCTAssertTrue(iris.waitForExistence(timeout: 5))
        iris.click()
        XCTAssertEqual(confirm.label, "Link 2 contacts")
        screenshot(app, "server-note-link-picker")
        confirm.click()
        XCTAssertTrue(contact.waitForExistence(timeout: 60))
        XCTAssertEqual(app.buttons.matching(identifier: "linked-contact").count, 2)
        XCTAssertFalse(app.staticTexts["note-link-notice"].exists)
        try signal("links-linked", expecting: "unchanged")
        screenshot(app, "server-note-contacts")
        contact.click()
        XCTAssertTrue(note.waitForExistence(timeout: 60))
        XCTAssertEqual(note.label, "fixture")
        screenshot(app, "server-contact-notes")
        remove.click()
        XCTAssertTrue(note.waitForNonExistence(timeout: 30))
        XCTAssertTrue(notes.wait(for: \.isEnabled, toEqual: true, timeout: 30))
        notes.click()
        XCTAssertTrue(row.waitForExistence(timeout: 10))
        row.click()
        XCTAssertTrue(contact.waitForExistence(timeout: 30))
        XCTAssertEqual(app.buttons.matching(identifier: "linked-contact").count, 1)
        contact.click()
        XCTAssertTrue(note.waitForExistence(timeout: 30))
        let book = app.checkBoxes["Fixture contacts"]
        book.click()
        XCTAssertTrue(note.waitForNonExistence(timeout: 10))
        notes.click()
        XCTAssertTrue(row.waitForExistence(timeout: 10))
        row.click()
        openPicker()
        XCTAssertFalse(iris.exists || nora.exists || contact.exists)
        app.typeKey(.escape, modifierFlags: [])
        XCTAssertTrue(search.waitForNonExistence(timeout: 5))
        app.typeKey("3", modifierFlags: [.command, .option])
        XCTAssertTrue(book.waitForExistence(timeout: 10))
        XCTAssertEqual(book.value as? Int, 0)
        book.click()
        notes.click()
        XCTAssertTrue(row.waitForExistence(timeout: 10))
        row.click()
        XCTAssertTrue(contact.waitForExistence(timeout: 30))
        XCTAssertTrue(contact.wait(for: \.isEnabled, toEqual: true, timeout: 30))
        contact.click()
        XCTAssertTrue(note.waitForExistence(timeout: 30))
        XCTAssertTrue(note.wait(for: \.isEnabled, toEqual: true, timeout: 30))
        XCTAssertTrue(note.isHittable)
        note.click()
        XCTAssertTrue(contact.waitForExistence(timeout: 30))
        XCTAssertTrue(app.buttons["Edit"].firstMatch.waitForExistence(timeout: 10))
        app.buttons["Edit"].firstMatch.click()
        XCTAssertTrue(titleField(app).waitForExistence(timeout: 10))
        XCTAssertTrue(remove.waitForExistence(timeout: 30))
        XCTAssertTrue(remove.wait(for: \.isEnabled, toEqual: true, timeout: 30))
        remove.click()
        XCTAssertTrue(contact.waitForNonExistence(timeout: 30))
        let done = app.buttons["Done"].firstMatch
        XCTAssertTrue(done.wait(for: \.isEnabled, toEqual: true, timeout: 30))
        done.click()
        XCTAssertTrue(titleField(app).waitForNonExistence(timeout: 10))
        row.click()
        openPicker()
        XCTAssertTrue(iris.exists && nora.exists)
        app.typeKey(.escape, modifierFlags: [])
        XCTAssertTrue(search.waitForNonExistence(timeout: 5))
        XCTAssertFalse(app.staticTexts["note-link-notice"].exists)
        try signal("links-unlinked", expecting: "unchanged")

        // A move replaces the note ID. Follow the surviving private link both ways.
        openPicker()
        iris.click()
        confirm.click()
        XCTAssertTrue(contact.waitForExistence(timeout: 60))
        app.buttons["Add notebook"].click()
        let field = app.textFields["list-name"]
        XCTAssertTrue(field.waitForExistence(timeout: 10))
        field.typeText("Trips")
        app.typeKey(.return, modifierFlags: [])
        XCTAssertTrue(app.checkBoxes["Trips"].waitForExistence(timeout: 30))
        XCTAssertTrue(row.waitForExistence(timeout: 30))
        row.click()
        let edit = app.buttons["Edit"].firstMatch
        XCTAssertTrue(edit.waitForExistence(timeout: 10))
        edit.click()
        let notebook = app.popUpButtons["move-notebook"]
        XCTAssertTrue(notebook.waitForExistence(timeout: 30))
        XCTAssertTrue(contact.waitForExistence(timeout: 30))
        XCTAssertTrue(contact.wait(for: \.isEnabled, toEqual: true, timeout: 30))

        let title = titleField(app)
        let body = app.textViews["note-body"]
        let top = [title, body, contact].map { $0.frame.minY }
        func checkPositions() {
            for (control, y) in zip([title, body, contact], top) {
                XCTAssertTrue(control.exists)
                XCTAssertEqual(control.frame.minY, y, accuracy: 1)
            }
        }
        type("Updated packing notes", into: body)
        XCTAssertFalse(contact.isEnabled)
        checkPositions()
        XCTAssertTrue(text("Saved", in: app).waitForExistence(timeout: 30))
        // The text is saved, but the refreshed links are still pending.
        XCTAssertTrue(contact.exists && remove.exists)
        XCTAssertFalse(contact.isEnabled || remove.isEnabled)
        checkPositions()
        XCTAssertTrue(contact.wait(for: \.isEnabled, toEqual: true, timeout: 30))
        checkPositions()
        XCTAssertEqual(body.value as? String, "Updated packing notes")
        XCTAssertTrue(notebook.waitForExistence(timeout: 30))
        notebook.click()
        app.menuItems["Trips"].firstMatch.click()
        let move = app.buttons["move-note"]
        XCTAssertTrue(move.waitForExistence(timeout: 10))
        XCTAssertTrue(move.wait(for: \.isEnabled, toEqual: true, timeout: 30))
        move.click()
        XCTAssertTrue(move.waitForNonExistence(timeout: 10))
        XCTAssertTrue(done.wait(for: \.isEnabled, toEqual: true, timeout: 60))
        XCTAssertTrue(notebook.waitForExistence(timeout: 30))
        XCTAssertEqual(notebook.value as? String, "Trips")
        XCTAssertFalse(app.staticTexts["note-move-notice"].exists)
        XCTAssertTrue(contact.waitForExistence(timeout: 30))
        XCTAssertTrue(contact.wait(for: \.isEnabled, toEqual: true, timeout: 30))
        contact.click()
        XCTAssertTrue(note.waitForExistence(timeout: 30))
        XCTAssertEqual(note.value as? String, "Trips")
        note.click()
        XCTAssertTrue(contact.waitForExistence(timeout: 30))
        XCTAssertEqual(contact.label, "Iris Stone")
        signOut(app)
        XCTAssertTrue(app.textFields["username"].waitForExistence(timeout: 10))
    }

    func testVerifyNotebookMove() throws {
        let owner = try setting("NOTE_MOVE_USER")
        let app = launch()
        try signIn(app, user: "NOTE_MOVE_USER")
        let notes = app.buttons["Notes"].firstMatch
        XCTAssertTrue(notes.waitForExistence(timeout: 30))
        notes.click()
        let picker = app.popUpButtons["move-notebook"]
        let body = app.textViews["note-body"]
        let confirm = app.buttons["move-note"]
        let done = app.buttons["Done"].firstMatch
        func open(_ title: String, in notebook: String) {
            let row = noteRow(title, in: app)
            XCTAssertTrue(row.waitForExistence(timeout: 60), app.debugDescription)
            row.click()
            let edit = app.buttons["Edit"].firstMatch
            XCTAssertTrue(edit.waitForExistence(timeout: 10))
            edit.click()
            XCTAssertTrue(picker.waitForExistence(timeout: 30), app.debugDescription)
            XCTAssertEqual(picker.value as? String, notebook)
        }
        func chooseDestination(_ destination: String) {
            picker.click()
            // AppKit tracks the open menu while autosave refreshes the editor's accessibility tree.
            let choice = app.menuItems[destination].firstMatch
            XCTAssertTrue(choice.waitForExistence(timeout: 10), app.debugDescription)
            choice.click()
            XCTAssertTrue(confirm.waitForExistence(timeout: 10))
            XCTAssertTrue(confirm.wait(for: \.isEnabled, toEqual: true, timeout: 10))
            XCTAssertEqual(picker.value as? String, destination)
        }
        func move(to destination: String) {
            XCTAssertTrue(picker.waitForExistence(timeout: 30))
            chooseDestination(destination)
            confirm.click()
            XCTAssertTrue(confirm.waitForNonExistence(timeout: 10))
            XCTAssertTrue(done.wait(for: \.isEnabled, toEqual: true, timeout: 60))
            XCTAssertTrue(picker.waitForExistence(timeout: 30))
            XCTAssertEqual(picker.value as? String, destination)
            XCTAssertFalse(app.staticTexts["note-move-error"].exists)
            XCTAssertEqual(body.value as? String, "Keep this itinerary")
            done.click()
            XCTAssertTrue(titleField(app).waitForNonExistence(timeout: 10))
            XCTAssertFalse(app.staticTexts["note-move-notice"].exists)
        }

        XCTAssertTrue(noteRow("fixture", in: app).waitForExistence(timeout: 60))
        isolatedOwner = owner
        app.buttons["Add notebook"].click()
        let field = app.textFields["list-name"]
        XCTAssertTrue(field.waitForExistence(timeout: 10))
        field.typeText("Trips")
        app.typeKey(.return, modifierFlags: [])
        XCTAssertTrue(app.checkBoxes["Trips"].waitForExistence(timeout: 30))
        open("fixture", in: "Fixture notes")
        XCTAssertEqual(body.value as? String, "Before external edit")

        // Wait for the list to see the other client's edit. The open editor must
        // still hold its original text and revision, even if the title is unchanged.
        try signal("note-open")
        let updated = app.buttons.matching(NSPredicate(
            format: "identifier == 'note-row' AND value CONTAINS 'Changed by another client'")).firstMatch
        XCTAssertTrue(updated.waitForExistence(timeout: 90), app.debugDescription)
        XCTAssertTrue(picker.waitForExistence(timeout: 30))
        chooseDestination("Trips")
        confirm.click()
        XCTAssertTrue(app.staticTexts["note-move-error"].waitForExistence(timeout: 30))
        XCTAssertTrue(picker.waitForExistence(timeout: 30))
        XCTAssertEqual(picker.value as? String, "Fixture notes")
        XCTAssertEqual(body.value as? String, "Before external edit")
        done.click()
        XCTAssertTrue(titleField(app).waitForNonExistence(timeout: 10))
        open("fixture", in: "Fixture notes")
        XCTAssertEqual(body.value as? String, "Changed by another client")
        type("Keep this itinerary", into: body)
        move(to: "Trips")

        try signal("note-moved", expecting: "0")
        app.terminate()
        app.launch()
        XCTAssertTrue(notes.waitForExistence(timeout: 30))
        notes.click()
        open("fixture", in: "Trips")
        XCTAssertEqual(body.value as? String, "Keep this itinerary")
        replaceTitle("Packing list", in: app)
        move(to: "Fixture notes")
        signOut(app)
        XCTAssertTrue(app.textFields["username"].waitForExistence(timeout: 10))
    }

    func testVerifySeriesSplit() throws {
        _ = try setting("SPLIT_USER")
        let app = launch()
        try signIn(app, user: "SPLIT_USER")
        XCTAssertTrue(app.buttons["Settings"].firstMatch.waitForExistence(timeout: 30))
        app.typeKey("1", modifierFlags: [.command, .option])
        app.typeKey("2", modifierFlags: .command)
        XCTAssertTrue(app.staticTexts["week-number"].waitForExistence(timeout: 10))
        let title = titleField(app)
        let single = app.buttons["Only This Event"]
        let future = app.buttons["This and all future events"]
        let all = app.buttons["All Events"]
        func open(_ name: String, slot: Int) {
            let rows = buttons(name, in: app)
            XCTAssertTrue(rows.element(boundBy: slot).waitForExistence(timeout: 30))
            let ordered = rows.allElementsBoundByIndex.sorted { $0.frame.midX < $1.frame.midX }
            guard ordered.indices.contains(slot) else { return XCTFail("Missing occurrence") }
            ordered[slot].click()
            XCTAssertTrue(title.waitForExistence(timeout: 5))
            XCTAssertEqual(title.value as? String, name)
        }
        func cancelEditor() {
            app.buttons["Cancel"].firstMatch.click()
            XCTAssertTrue(title.waitForNonExistence(timeout: 5))
        }
        func checkChoices() {
            XCTAssertTrue(future.waitForExistence(timeout: 5))
            XCTAssertTrue(future.wait(for: \.isHittable, toEqual: true, timeout: 5))
            XCTAssertLessThan(single.frame.maxY, future.frame.minY)
            XCTAssertLessThan(future.frame.maxY, all.frame.minY)
        }

        open("Earlier", slot: 0)
        app.buttons["Delete"].firstMatch.click()
        XCTAssertTrue(all.waitForExistence(timeout: 5))
        XCTAssertTrue(single.exists)
        XCTAssertFalse(future.exists)
        app.typeKey(.escape, modifierFlags: [])
        XCTAssertTrue(all.waitForNonExistence(timeout: 5))
        cancelEditor()

        open("Earlier", slot: 1)
        replaceTitle("Later", in: app)
        app.buttons["Save"].click()
        checkChoices()
        screenshot(app, "calendar-series-question")
        app.buttons["cancel-series"].click()
        XCTAssertTrue(all.waitForNonExistence(timeout: 5))
        XCTAssertEqual(title.value as? String, "Later")
        XCTAssertFalse(event("Later", in: app).exists)
        app.buttons["Save"].click()
        checkChoices()
        // From Cancel, Tab past This event to the middle choice.
        app.typeKey(.tab, modifierFlags: [])
        app.typeKey(.tab, modifierFlags: [])
        app.typeKey(.space, modifierFlags: [])
        XCTAssertTrue(title.waitForNonExistence(timeout: 30))
        XCTAssertTrue(buttons("Later", in: app).element(boundBy: 3).waitForExistence(timeout: 30))
        XCTAssertEqual(buttons("Earlier", in: app).count, 1)
        XCTAssertEqual(buttons("Later", in: app).count, 4)

        // A schedule change must not hide Thursday's exception or fall back to All.
        open("Workshop", slot: 1)
        replaceTitle("Unsaved schedule", in: app)
        revealEditorControl(app.popUpButtons["repeat"], in: app)
        pick("Never", from: "repeat", in: app)
        app.buttons["Save"].click()
        XCTAssertTrue(future.waitForExistence(timeout: 5))
        XCTAssertFalse(single.exists)
        future.click()
        waitForProblem(containing: "can’t be split safely", in: app)
        XCTAssertEqual(title.value as? String, "Unsaved schedule")
        XCTAssertEqual(app.popUpButtons["repeat"].value as? String, "Never")
        cancelEditor()
        XCTAssertTrue(event("Rescheduled", in: app).exists)

        open("Workshop", slot: 1)
        app.buttons["Delete"].firstMatch.click()
        checkChoices()
        future.click()
        let warning = text("This also deletes 1 individually changed occurrence.", in: app)
        XCTAssertTrue(warning.waitForExistence(timeout: 5))
        screenshot(app, "calendar-series-delete-warning")
        app.typeKey(.escape, modifierFlags: [])
        XCTAssertTrue(warning.waitForNonExistence(timeout: 5))
        checkChoices()
        future.click()
        XCTAssertTrue(warning.waitForExistence(timeout: 5))
        choose("Delete future events", in: app)
        XCTAssertTrue(event("Rescheduled", in: app).waitForNonExistence(timeout: 30))
        XCTAssertEqual(buttons("Workshop", in: app).count, 1)
        XCTAssertEqual(buttons("Earlier", in: app).count, 1)
        signOut(app)
        XCTAssertTrue(app.textFields["username"].waitForExistence(timeout: 10))
    }

    func testVerifySharingInvitations() throws {
        let owner = try setting("SHARE_USER")
        let recipient = try setting("RECIPIENT")
        let expected = try setting("RECIPIENT_PRINT")
        XCTAssertFalse(expected.isEmpty)
        let app = launch()
        try signIn(app, user: "SHARE_USER")
        XCTAssertTrue(app.buttons["Tasks"].firstMatch.waitForExistence(timeout: 60))
        isolatedOwner = owner
        app.buttons["Tasks"].firstMatch.click()
        XCTAssertTrue(text("Share setup", in: app).waitForExistence(timeout: 60))
        app.typeKey(",", modifierFlags: .command)
        app.buttons["settings-sharing"].click()
        let share = app.buttons["sharing-new"]
        XCTAssertTrue(share.waitForExistence(timeout: 60))
        app.buttons["sharing-all"].click()
        let calendar = app.buttons.matching(NSPredicate(
            format: "identifier BEGINSWITH 'sharing-row-' AND label BEGINSWITH 'Fixture calendar · '")).firstMatch
        XCTAssertTrue(calendar.waitForExistence(timeout: 10))
        calendar.click()
        app.buttons["sharing-add"].click()
        let field = app.textFields["invite-recipient"]
        let role = app.popUpButtons["invite-role"]
        let fingerprint = app.staticTexts["invite-fingerprint"]
        let send = app.buttons["invite-send"]
        func verify(_ label: String) {
            XCTAssertFalse(send.exists)
            app.buttons["invite-continue"].click()
            XCTAssertTrue(fingerprint.waitForExistence(timeout: 30))
            let value = fingerprint.value as? String ?? fingerprint.label
            XCTAssertEqual(value.filter { !$0.isWhitespace }, expected)
            XCTAssertEqual(send.label, label)
            XCTAssertFalse(field.exists)
            XCTAssertFalse(send.isEnabled)
            let compared = app.checkBoxes["invite-compared"]
            XCTAssertTrue(compared.waitForExistence(timeout: 5))
            XCTAssertEqual(compared.value as? Int, 0)
            compared.click()
            XCTAssertTrue(send.wait(for: \.isEnabled, toEqual: true, timeout: 5))
        }

        XCTAssertTrue(field.waitForExistence(timeout: 5))
        XCTAssertEqual(role.value as? String, "Read-only")
        type(recipient, into: field)
        verify("Fingerprint matches, send invitation")
        app.typeKey(.escape, modifierFlags: [])
        XCTAssertTrue(field.waitForExistence(timeout: 5))
        XCTAssertFalse(fingerprint.exists)
        // No click on the field. Cancel must return keyboard focus to the retained recipient.
        XCTAssertEqual(field.value as? String, recipient)
        app.typeKey("a", modifierFlags: .command)
        app.typeKey("x", modifierFlags: [])
        XCTAssertEqual(field.value as? String, "x")
        app.typeKey("a", modifierFlags: .command)
        app.typeText(recipient)
        XCTAssertEqual(field.value as? String, recipient)
        try signal("sharing-cancelled", expecting: "0")
        pick("Read/write", from: "invite-role", in: app)
        verify("Fingerprint matches, send invitation")
        XCTAssertTrue(text("Sharing Fixture calendar · Calendar with \(recipient) as Read/write.", in: app).exists)
        try signal("sharing-verified", expecting: "0")
        send.click()
        let result = app.staticTexts["sharing-result-0"]
        XCTAssertTrue(result.waitForExistence(timeout: 60))
        XCTAssertTrue(text("Shared Fixture calendar · Calendar with \(recipient).", in: app).exists)
        XCTAssertTrue(share.waitForExistence(timeout: 30))
        XCTAssertTrue(calendar.label.contains(recipient))
        calendar.click()
        XCTAssertTrue(text("\(recipient) · Read/write", in: app).waitForExistence(timeout: 10))
        try signal("sharing-sent", expecting: "1")

        share.click()
        XCTAssertTrue(field.waitForExistence(timeout: 5))
        XCTAssertEqual(role.value as? String, "Read-only")
        type(recipient, into: field)
        let sheet = app.sheets.firstMatch
        XCTAssertTrue(sheet.checkBoxes["Fixture tasks"].waitForExistence(timeout: 10))
        XCTAssertFalse(sheet.checkBoxes["Birthdays"].exists)
        let existing = sheet.checkBoxes["Fixture calendar"]
        XCTAssertTrue(existing.waitForExistence(timeout: 5))
        XCTAssertTrue(existing.wait(for: \.isEnabled, toEqual: false, timeout: 5))
        XCTAssertEqual(existing.value as? Int, 1)
        XCTAssertFalse(app.buttons["invite-continue"].isEnabled)
        sheet.checkBoxes["Fixture tasks"].click()
        sheet.checkBoxes["Fixture notes"].click()
        verify("Fingerprint matches, send invitations")
        try signal("sharing-multiple", expecting: "1")
        send.click()
        XCTAssertTrue(app.staticTexts["sharing-result-1"].waitForExistence(timeout: 60))
        XCTAssertTrue(text("Shared Fixture tasks · Task list with \(recipient).", in: app).exists)
        XCTAssertTrue(text("Shared Fixture notes · Notebook with \(recipient).", in: app).exists)
        XCTAssertTrue(share.waitForExistence(timeout: 30))
        let pending = app.buttons.matching(NSPredicate(
            format: "identifier BEGINSWITH 'sharing-row-' AND label CONTAINS %@", recipient))
        XCTAssertEqual(pending.count, 3)
        app.buttons["sharing-refresh"].click()
        XCTAssertTrue(share.waitForExistence(timeout: 30))
        XCTAssertEqual(pending.count, 3)
        try signal("sharing-refreshed", expecting: "3")

        calendar.click()
        let cancel = app.buttons["sharing-cancel-invite"]
        XCTAssertTrue(cancel.waitForExistence(timeout: 10))
        XCTAssertEqual(cancel.label, "Cancel invite for \(recipient)")
        cancel.click()
        XCTAssertTrue(text("Cancelled the invite for \(recipient) to Fixture calendar.", in: app)
            .waitForExistence(timeout: 60))
        XCTAssertTrue(share.waitForExistence(timeout: 30))
        XCTAssertEqual(pending.count, 2)
        XCTAssertFalse(calendar.exists)
        try signal("outgoing-cancel", expecting: "1")
        app.buttons["sharing-refresh"].click()
        XCTAssertTrue(share.waitForExistence(timeout: 30))
        XCTAssertEqual(pending.count, 2)
        try signal("outgoing-refreshed", expecting: "1")
        app.buttons["sharing-all"].click()
        XCTAssertTrue(calendar.waitForExistence(timeout: 10))
        XCTAssertEqual(calendar.label, "Fixture calendar · Only you")
        let birthdays = app.buttons.matching(NSPredicate(
            format: "identifier BEGINSWITH 'sharing-row-' AND label BEGINSWITH 'Birthdays · '")).firstMatch
        XCTAssertTrue(birthdays.waitForExistence(timeout: 10))
        birthdays.click()
        XCTAssertFalse(app.buttons["sharing-leave"].exists)
        XCTAssertFalse(app.buttons["sharing-remove"].exists)
        XCTAssertFalse(app.buttons["sharing-add"].exists)
        XCTAssertFalse(cancel.exists)
        signOut(app)
        XCTAssertTrue(app.textFields["username"].waitForExistence(timeout: 10))
    }

    func testVerifySharingMembers() throws {
        let owner = try setting("MEMBER_OWNER")
        let member = try setting("MEMBER")
        let app = launch()
        try signIn(app, user: "MEMBER_OWNER")
        XCTAssertTrue(app.buttons["Settings"].firstMatch.waitForExistence(timeout: 60))
        isolatedOwner = owner
        app.typeKey("1", modifierFlags: [.command, .option])
        XCTAssertTrue(app.checkBoxes["Member calendar"].waitForExistence(timeout: 60))
        app.typeKey(",", modifierFlags: .command)
        app.buttons["settings-sharing"].click()
        let ready = app.buttons["sharing-new"]
        let row = app.buttons.matching(NSPredicate(
            format: "identifier BEGINSWITH 'sharing-row-' AND label == %@", "Member calendar · \(member)")).firstMatch
        let role = app.popUpButtons["sharing-role"]
        let confirm = app.buttons["sharing-confirm"]
        let remove = app.buttons["sharing-remove"]
        func open(_ access: String) {
            XCTAssertTrue(ready.waitForExistence(timeout: 60))
            XCTAssertTrue(row.waitForExistence(timeout: 10))
            row.click()
            XCTAssertTrue(role.waitForExistence(timeout: 10))
            XCTAssertEqual(role.value as? String, access)
            XCTAssertEqual(remove.label, "Remove \(member)")
            XCTAssertFalse(app.buttons["sharing-leave"].exists)
        }
        open("Read-only")
        pick("Read/write", from: "sharing-role", in: app)
        XCTAssertTrue(text("\(member) can now edit Member calendar.", in: app).waitForExistence(timeout: 60))
        try signal("members-editor", expecting: "1,0")
        open("Read/write")
        pick("Admin", from: "sharing-role", in: app)
        XCTAssertTrue(text("Make \(member) an admin of Member calendar? Admins can invite and remove people, including you.",
                           in: app).waitForExistence(timeout: 5))
        app.typeKey(.escape, modifierFlags: [])
        XCTAssertTrue(confirm.waitForNonExistence(timeout: 5))
        XCTAssertEqual(role.value as? String, "Read/write")
        try signal("members-back", expecting: "1,0")
        pick("Admin", from: "sharing-role", in: app)
        XCTAssertTrue(confirm.wait(for: \.isEnabled, toEqual: true, timeout: 30))
        confirm.click()
        XCTAssertTrue(text("\(member) is now an admin of Member calendar.", in: app).waitForExistence(timeout: 60))
        try signal("members-admin", expecting: "2,0")
        open("Admin")
        remove.click()
        XCTAssertTrue(text("Remove \(member) from Member calendar? Removing someone does not revoke a key they already received.",
                           in: app).waitForExistence(timeout: 5))
        app.buttons["sharing-back"].click()
        XCTAssertTrue(confirm.waitForNonExistence(timeout: 5))
        try signal("members-keep", expecting: "2,0")
        remove.click()
        XCTAssertTrue(confirm.wait(for: \.isEnabled, toEqual: true, timeout: 30))
        confirm.click()
        XCTAssertTrue(text("Removed \(member) from Member calendar.", in: app).waitForExistence(timeout: 60))
        XCTAssertTrue(ready.waitForExistence(timeout: 30))
        XCTAssertFalse(row.exists)
        try signal("members-removed", expecting: "2,1")
        app.buttons["sharing-refresh"].click()
        XCTAssertTrue(ready.waitForExistence(timeout: 30))
        XCTAssertFalse(row.exists)
        app.buttons["sharing-all"].click()
        let privateCalendar = app.buttons.matching(NSPredicate(
            format: "identifier BEGINSWITH 'sharing-row-' AND label == 'Member calendar · Only you'")).firstMatch
        XCTAssertTrue(privateCalendar.waitForExistence(timeout: 10))
        try signal("members-refreshed", expecting: "2,1")
        signOut(app)
        XCTAssertTrue(app.textFields["username"].waitForExistence(timeout: 10))
    }

    /// test/run.mjs checks the resulting calendar files, including the exact original UNTIL time.
    func testVerifyStoredPatterns() throws {
        let owner = try setting("PATTERN_USER")
        let app = launch()
        try signIn(app, user: "PATTERN_USER")
        XCTAssertTrue(app.buttons["Settings"].firstMatch.waitForExistence(timeout: 30))
        isolatedOwner = owner
        app.typeKey("1", modifierFlags: [.command, .option])
        XCTAssertTrue(app.buttons["Today"].waitForExistence(timeout: 10))
        app.buttons["Today"].click()
        let pattern = app.staticTexts["repeat-pattern"]
        let single = app.windows.buttons["Only This Event"].firstMatch
        let all = app.windows.buttons["All Events"].firstMatch
        let warning = "The original day pattern will be removed. "
        func open(_ name: String) {
            let item = event(name, in: app)
            XCTAssertTrue(item.waitForExistence(timeout: 30))
            item.click()
            XCTAssertTrue(pattern.waitForExistence(timeout: 5))
            XCTAssertEqual(titleField(app).value as? String, name)
        }
        func ask(singleAllowed: Bool) {
            app.buttons["Save"].click()
            XCTAssertTrue(all.waitForExistence(timeout: 5))
            XCTAssertEqual(single.exists, singleAllowed)
        }

        open("Rename")
        replaceTitle("Renamed series", in: app)
        ask(singleAllowed: true)
        choose("All Events", in: app)
        open("Instance")
        replaceTitle("One date", in: app)
        ask(singleAllowed: true)
        choose("Only This Event", in: app)

        open("Spacing")
        XCTAssertEqual(app.popUpButtons["repeat"].value as? String, "Monthly")
        expandRepeat(in: app)
        XCTAssertTrue(app.datePickers["last-day"].isEnabled)
        let interval = app.textFields["repeat-interval"]
        XCTAssertEqual(interval.value as? String, "2")
        type("3", into: interval)
        ask(singleAllowed: false)
        XCTAssertTrue(text("Events changed on their own stay as they are.", in: app).exists)
        choose("All Events", in: app)

        open("Ending")
        XCTAssertEqual(app.popUpButtons["repeat"].value as? String, "Weekly")
        XCTAssertFalse(app.descendants(matching: .any)["repeat-weekday-1"].firstMatch.exists)
        pick("Monthly", from: "repeat", in: app)
        ask(singleAllowed: false)
        XCTAssertTrue(text(warning + "Events changed on their own stay as they are.", in: app).exists)
        app.typeKey(.escape, modifierFlags: [])
        XCTAssertTrue(all.waitForNonExistence(timeout: 5))
        pick("Never", from: "repeat", in: app)
        ask(singleAllowed: false)
        XCTAssertTrue(text(warning + "Only the first event in the series remains. All later dates and all individual edits are deleted.", in: app).exists)
        app.typeKey(.escape, modifierFlags: [])
        XCTAssertTrue(all.waitForNonExistence(timeout: 5))
        pick("Weekly", from: "repeat", in: app)
        XCTAssertTrue(pattern.waitForExistence(timeout: 5))
        expandRepeat(in: app)
        let count = app.textFields["repeat-count"]
        XCTAssertEqual(count.value as? String, "1200")
        type("4", into: count)
        ask(singleAllowed: false)
        choose("All Events", in: app)
        signOut(app)
        XCTAssertTrue(app.textFields["username"].waitForExistence(timeout: 10))
    }

    func testVerifyWelcomeFileReviewAndWrite() throws {
        _ = try setting("WELCOME_USER")
        let app = launch(arguments: ["--slow-import-batches"])
        try signIn(app, user: "WELCOME_USER")
        XCTAssertTrue(app.buttons["Settings"].firstMatch.waitForExistence(timeout: 30))
        app.typeKey("1", modifierFlags: [.command, .option])
        let entry = app.buttons["first-import-entry"]
        XCTAssertTrue(entry.waitForExistence(timeout: 60), app.debugDescription)
        entry.click()
        let source = app.buttons["first-import-files"]
        XCTAssertTrue(source.wait(for: \.isEnabled, toEqual: true, timeout: 10))
        source.click()
        let file = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString + ".ics")
        defer { try? FileManager.default.removeItem(at: file) }
        // Three pauses between four batches span the routine 30-second sync interval.
        var lines = ["BEGIN:VCALENDAR", "VERSION:2.0", "BEGIN:VTODO", "UID:mac-welcome",
                     "DTSTAMP:20261201T080000Z", "SUMMARY:Family picnic", "END:VTODO"]
        for index in 1...60 {
            lines += ["BEGIN:VTODO", "UID:mac-welcome-\(index)", "DTSTAMP:20261201T080000Z",
                      "SUMMARY:Welcome task \(index)", "STATUS:COMPLETED", "END:VTODO"]
        }
        lines += ["END:VCALENDAR", ""]
        try Data(lines.joined(separator: "\r\n").utf8).write(to: file)
        chooseTaskFile(file, in: app)
        XCTAssertTrue(text("61 found · 0 matching · 0 skipped", in: app).waitForExistence(timeout: 60))
        XCTAssertTrue(text("Family picnic", in: app).exists)
        XCTAssertTrue(text("Destination: Fixture tasks", in: app).exists)
        app.buttons["import-confirm"].click()
        XCTAssertTrue(text("Saved 20 · Skipped 0 · Pending 0 · Refused 0", in: app).waitForExistence(timeout: 60))
        XCTAssertTrue(app.buttons["import-stop"].exists)
        XCTAssertTrue(text("Import complete.", in: app).waitForExistence(timeout: 120))
        XCTAssertTrue(text("Saved 61 · Skipped 0 · Pending 0 · Refused 0", in: app).exists)
        app.buttons["import-done"].click()
        XCTAssertTrue(app.sheets.firstMatch.waitForNonExistence(timeout: 10))
        app.buttons["first-import-close"].click()
        XCTAssertTrue(app.buttons["Today"].waitForExistence(timeout: 10))
        XCTAssertFalse(entry.exists)
        show("2", until: "Family picnic", in: app)
        signOut(app)
        XCTAssertTrue(app.textFields["username"].waitForExistence(timeout: 10))
    }

    func testVerifyTaskFileImport() throws {
        _ = try setting("SERVER")
        let app = launch()
        try signIn(app)
        XCTAssertTrue(event("Changed", in: app).waitForExistence(timeout: 30))
        openImport(app)
        let csv = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString + ".csv")
        defer { try? FileManager.default.removeItem(at: csv) }
        let rows = """
        TYPE,CONTENT,DATE,DURATION,DEADLINE
        task,Water plants,every monday,45,2026-12-24
        task,Read,,None,
        """
        try Data(rows.utf8).write(to: csv, options: .atomic)
        chooseTaskFile(csv, in: app)
        XCTAssertTrue(text("2 found · 0 matching · 0 skipped", in: app).waitForExistence(timeout: 60))
        XCTAssertTrue(text("1 task will lose a repeat, date, duration or deadline during import.", in: app).exists)
        screenshot(app, "server-import-schedule")
        app.typeKey(.escape, modifierFlags: [])
        XCTAssertTrue(app.sheets.firstMatch.waitForNonExistence(timeout: 10))

        let file = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString + ".ics")
        defer { try? FileManager.default.removeItem(at: file) }

        func review(_ title: String, matching: Int, extra: Int = 0) throws {
            var lines = [
                "BEGIN:VCALENDAR", "VERSION:2.0", "BEGIN:VTODO", "UID:mac-file-test",
                "DTSTAMP:20261201T080000Z", "SUMMARY:" + title, "X-PRESERVED:yes",
                "END:VTODO"
            ]
            for index in 0..<extra {
                lines += ["BEGIN:VTODO", "UID:mac-batch-\(index)", "DTSTAMP:20261201T080000Z",
                          "SUMMARY:Zz batch \(index)", "STATUS:COMPLETED", "END:VTODO"]
            }
            lines += ["END:VCALENDAR", ""]
            try Data(lines.joined(separator: "\r\n").utf8).write(to: file, options: .atomic)
            chooseTaskFile(file, in: app)
            XCTAssertTrue(text("\(extra + 1) found · \(matching) matching · 0 skipped", in: app).waitForExistence(timeout: 60))
            XCTAssertTrue(text(title, in: app).exists)
            XCTAssertTrue(text("Destination: Fixture tasks", in: app).exists)
            XCTAssertFalse(app.staticTexts["import-incomplete"].exists)
            if matching > 0 {
                XCTAssertEqual(app.radioButtons["Skip"].value.map { "\($0)" }, "1")
            }
        }

        func confirm(saved: Int, skipped: Int) {
            app.buttons["import-confirm"].click()
            let counts = "Saved \(saved) · Skipped \(skipped) · Pending 0 · Refused 0"
            XCTAssertTrue(text(counts, in: app).waitForExistence(timeout: 60))
            XCTAssertTrue(text("Import complete.", in: app).waitForExistence(timeout: 10))
            app.buttons["import-done"].click()
            XCTAssertTrue(app.sheets.firstMatch.waitForNonExistence(timeout: 10))
        }

        try review("Zinnia", matching: 0)
        app.typeKey(.escape, modifierFlags: [])
        XCTAssertTrue(app.sheets.firstMatch.waitForNonExistence(timeout: 10))
        try review("Zinnia", matching: 0)
        confirm(saved: 1, skipped: 0)
        XCTAssertTrue(text("4 tasks", in: app).waitForExistence(timeout: 60))

        try review("Zinnia care", matching: 1)
        app.radioButtons["Update"].click()
        XCTAssertTrue(text("Replace matching items. Changes you made in SilentSuite will be lost.", in: app).exists)
        app.typeKey("1", modifierFlags: [.command, .option])
        XCTAssertTrue(app.buttons["import-confirm"].exists)
        screenshot(app, "server-import-update")
        app.buttons["import-cancel"].click()
        XCTAssertTrue(app.sheets.firstMatch.waitForNonExistence(timeout: 10))
        // The second batch must continue without submitting the choice again.
        try review("Zinnia care", matching: 1, extra: 20)
        confirm(saved: 20, skipped: 1)
        XCTAssertTrue(text("24 tasks", in: app).waitForExistence(timeout: 60))
        try review("Zinnia care", matching: 1)
        app.radioButtons["Update"].click()
        confirm(saved: 1, skipped: 0)
        try review("Zinnia copy", matching: 1)
        app.radioButtons["Add copies"].click()
        confirm(saved: 1, skipped: 0)
        show("2", until: "Zinnia copy", in: app)
        XCTAssertTrue(text("Zinnia care", in: app).exists)
        app.typeKey("1", modifierFlags: [.command, .option])
        signOut(app)
        XCTAssertTrue(app.textFields["username"].waitForExistence(timeout: 10))
    }

    func testVerifyTaskListManagement() throws {
        let app = launch()
        try signIn(app, user: "MANAGE_USER")
        XCTAssertTrue(event("Keep", in: app).waitForExistence(timeout: 60))
        openImport(app)
        let clear = app.buttons["manage-clear-tasks"].firstMatch
        let confirm = app.buttons["manage-confirm"]
        func review(_ count: Int) {
            XCTAssertTrue(text("\(count) tasks", in: app).waitForExistence(timeout: 60))
            XCTAssertTrue(clear.isEnabled)
            XCTAssertFalse(app.buttons["manage-delete-tasks"].exists)
            clear.click()
            XCTAssertTrue(text("Delete all \(count) tasks from “Fixture tasks”? The list will stay.", in: app)
                .waitForExistence(timeout: 10))
        }
        func finish(_ message: String, _ count: Int) {
            XCTAssertTrue(text(message, in: app).waitForExistence(timeout: 60))
            XCTAssertTrue(text("Confirmed deleted: \(count) tasks", in: app).exists)
            XCTAssertFalse(confirm.exists)
            app.buttons["manage-done"].click()
            XCTAssertTrue(app.sheets.firstMatch.waitForNonExistence(timeout: 10))
        }

        review(20)
        XCTAssertFalse(text("Birthdays", in: app).exists)
        app.typeKey(.escape, modifierFlags: [])
        XCTAssertTrue(app.sheets.firstMatch.waitForNonExistence(timeout: 10))
        review(20)
        // The second client changes the reviewed list before the user approves.
        try signal("review-open")
        XCTAssertTrue(confirm.wait(for: \.isEnabled, toEqual: true, timeout: 30))
        confirm.click()
        finish("The list changed. Sync and review it again.", 0)

        // A new decision covers both batches, including the newly arrived task.
        review(21)
        screenshot(app, "server-manage-clear")
        confirm.click()
        finish("List cleared.", 21)
        XCTAssertTrue(text("0 tasks", in: app).waitForExistence(timeout: 60))
        XCTAssertFalse(clear.isEnabled)
        XCTAssertFalse(app.buttons["manage-delete-calendar"].exists)
        app.typeKey("1", modifierFlags: [.command, .option])
        XCTAssertTrue(event("Keep", in: app).waitForExistence(timeout: 10))
        app.buttons["Add calendar"].click()
        let field = app.textFields["list-name"]
        XCTAssertTrue(field.waitForExistence(timeout: 10))
        field.typeText("Discard")
        app.typeKey(.return, modifierFlags: [])
        XCTAssertTrue(app.checkBoxes["Discard"].waitForExistence(timeout: 30))
        openImport(app)
        let remove = app.buttons["manage-delete-calendar"].firstMatch
        XCTAssertTrue(remove.waitForExistence(timeout: 60))
        remove.click()
        XCTAssertTrue(text("Delete “Discard” and all 0 events in it?", in: app).waitForExistence(timeout: 10))
        confirm.click()
        XCTAssertTrue(text("List deleted.", in: app).waitForExistence(timeout: 30))
        app.buttons["manage-done"].click()
        XCTAssertTrue(app.sheets.firstMatch.waitForNonExistence(timeout: 10))
        XCTAssertTrue(text("1 event", in: app).waitForExistence(timeout: 60))
        XCTAssertFalse(remove.exists)
        app.typeKey("1", modifierFlags: [.command, .option])
        XCTAssertTrue(event("Keep", in: app).waitForExistence(timeout: 10))
        XCTAssertFalse(app.checkBoxes["Discard"].exists)
        signOut(app)
        XCTAssertTrue(app.textFields["username"].waitForExistence(timeout: 10))
    }

    func testVerifyTaskMove() throws {
        _ = try setting("TASK_MOVE_USER")
        let app = launch()
        func enter() throws {
            try signIn(app, user: "TASK_MOVE_USER")
            XCTAssertTrue(app.buttons["Tasks"].firstMatch.waitForExistence(timeout: 60))
            app.buttons["Tasks"].firstMatch.click()
            XCTAssertTrue(text("Parent", in: app).waitForExistence(timeout: 60))
        }
        func list(_ name: String) -> XCUIElement {
            app.buttons.matching(NSPredicate(format: "identifier BEGINSWITH 'task-list-' AND label == %@", name)).firstMatch
        }
        func move(_ title: String, from source: String, to destination: String) {
            XCTAssertTrue(list(source).waitForExistence(timeout: 30), app.debugDescription)
            XCTAssertTrue(list(source).isSelected)
            list(destination).click()
            XCTAssertTrue(app.staticTexts["task-move-summary"].waitForExistence(timeout: 5))
            XCTAssertTrue(list(destination).isSelected)
            app.buttons["Save"].click()
            XCTAssertTrue(titleField(app).waitForNonExistence(timeout: 60), app.debugDescription)
            XCTAssertTrue(text(title, in: app).waitForExistence(timeout: 30))
            XCTAssertFalse(app.staticTexts["task-move-notice"].exists)
        }

        try enter()
        app.buttons["Add task list"].click()
        let field = app.textFields["list-name"]
        XCTAssertTrue(field.waitForExistence(timeout: 10))
        field.typeText("Trips")
        app.typeKey(.return, modifierFlags: [])
        XCTAssertTrue(app.checkBoxes["Trips"].waitForExistence(timeout: 30))
        for title in ["Parent", "Child"] {
            openTask(title, in: app)
            XCTAssertTrue(app.staticTexts["task-linked"].waitForExistence(timeout: 10))
            XCTAssertFalse(list("Trips").exists)
            XCTAssertTrue(titleField(app).isEnabled)
            app.buttons["Cancel"].firstMatch.click()
            XCTAssertTrue(titleField(app).waitForNonExistence(timeout: 5))
        }
        // A real start clock requires a timed due in the same zone.
        openTask("Child", in: app)
        app.descendants(matching: .any)["due"].firstMatch.click()
        XCTAssertFalse(app.buttons["Save"].isEnabled)
        type("17:30", into: app.textFields["task-due-time"])
        pick("No reminder", from: "task-reminder", in: app)
        save(in: app)

        openTask("Errand", in: app)
        XCTAssertEqual(app.popUpButtons["task-reminder"].value as? String, "37 minutes before")
        replaceTitle("Post office", in: app)
        app.buttons["Save"].click()
        XCTAssertTrue(titleField(app).waitForNonExistence(timeout: 60))
        XCTAssertTrue(text("Post office", in: app).waitForExistence(timeout: 30))
        XCTAssertFalse(text("Errand", in: app).exists)
        try signal("task-renamed", expecting: "true")
        openTask("Post office", in: app)
        replaceTitle("Buy stamps", in: app)
        move("Buy stamps", from: "Fixture tasks", to: "Trips")
        XCTAssertFalse(text("Post office", in: app).exists)
        openTask("Untouched", in: app)
        move("Untouched", from: "Fixture tasks", to: "Trips")
        try signal("task-moved", expecting: "2")
        signOut(app)
        try enter()
        for title in ["Buy stamps", "Untouched"] {
            XCTAssertTrue(text(title, in: app).waitForExistence(timeout: 30))
            openTask(title, in: app)
            move(title, from: "Trips", to: "Fixture tasks")
        }

        // Another client adds a child without touching the parent revision.
        openTask("Buy stamps", in: app)
        replaceTitle("Draft errand", in: app)
        XCTAssertTrue(list("Trips").waitForExistence(timeout: 30))
        list("Trips").click()
        XCTAssertTrue(list("Trips").isSelected)
        try signal("link-task")
        XCTAssertTrue(text("Follow up", in: app).waitForExistence(timeout: 90), app.debugDescription)
        XCTAssertTrue(list("Trips").waitForExistence(timeout: 30))
        XCTAssertTrue(app.buttons["Save"].wait(for: \.isEnabled, toEqual: true, timeout: 10))
        app.buttons["Save"].click()
        waitForProblem(containing: "now has a related task", in: app)
        XCTAssertEqual(titleField(app).value as? String, "Draft errand")
        XCTAssertFalse(list("Trips").exists)
        app.buttons["Cancel"].firstMatch.click()
        XCTAssertTrue(titleField(app).waitForNonExistence(timeout: 10))
        app.typeKey("1", modifierFlags: [.command, .option])
        XCTAssertTrue(app.buttons["Today"].waitForExistence(timeout: 10))
        signOut(app)
        XCTAssertTrue(app.textFields["username"].waitForExistence(timeout: 10))
    }

    func testVerifyTaskSessionLoss() throws {
        let app = launch(arguments: ["--slow-import-batches"])
        let file = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString + ".ics")
        defer { try? FileManager.default.removeItem(at: file) }

        func startImport(_ count: Int) throws {
            var lines = ["BEGIN:VCALENDAR", "VERSION:2.0"]
            for i in 0..<count {
                lines += ["BEGIN:VTODO", "UID:review-\(i)", "DTSTAMP:20261201T080000Z",
                          "SUMMARY:Private task \(i)", "END:VTODO"]
            }
            lines += ["END:VCALENDAR", ""]
            try Data(lines.joined(separator: "\r\n").utf8).write(to: file, options: .atomic)
            openImport(app)
            chooseTaskFile(file, in: app)
            XCTAssertTrue(text("\(count) found · 0 matching · 0 skipped", in: app).waitForExistence(timeout: 60))
            XCTAssertTrue(text("Destination: Fixture tasks", in: app).exists)
            app.buttons["import-confirm"].click()
        }

        func startClear(_ count: Int) {
            XCTAssertTrue(text("\(count) tasks", in: app).waitForExistence(timeout: 60))
            let clear = app.buttons["manage-clear-tasks"].firstMatch
            if !clear.isHittable { showImportTop(app) }
            clear.click()
            XCTAssertTrue(app.buttons["manage-confirm"].waitForExistence(timeout: 10))
            app.buttons["manage-confirm"].click()
            XCTAssertTrue(text("Confirmed deleted: 20 tasks", in: app).waitForExistence(timeout: 60))
            XCTAssertTrue(app.buttons["manage-stop"].exists)
        }

        func endSession(_ action: String, destination: String) throws {
            try signal("end-" + action)
            let notice = "Sign in again, sync and check the \(destination). The last change may not have been confirmed."
            XCTAssertTrue(text(notice, in: app).waitForExistence(timeout: 60))
            XCTAssertTrue(app.sheets.firstMatch.exists)
            for name in ["Fixture tasks", "Private task"] {
                let names = NSPredicate(format: "value CONTAINS %@ OR label CONTAINS %@", name, name)
                XCTAssertFalse(app.sheets.staticTexts.matching(names).firstMatch.exists)
            }
        }

        try signIn(app, user: "CLEAR_USER")
        XCTAssertTrue(event("Review", in: app).waitForExistence(timeout: 60))
        try startImport(41)
        XCTAssertTrue(text("Import complete.", in: app).waitForExistence(timeout: 120))
        app.buttons["import-done"].click()
        XCTAssertTrue(app.sheets.firstMatch.waitForNonExistence(timeout: 10))
        startClear(41)
        app.typeKey(.escape, modifierFlags: [])
        XCTAssertTrue(text("Stopped. The list and remaining items were kept.", in: app).waitForExistence(timeout: 30))
        app.buttons["manage-done"].click()
        XCTAssertTrue(app.sheets.firstMatch.waitForNonExistence(timeout: 10))
        startClear(21)
        try endSession("clear", destination: "list")
        XCTAssertTrue(app.buttons["manage-done"].waitForExistence(timeout: 30))
        XCTAssertTrue(text("Confirmed deleted: 20 tasks", in: app).exists)
        app.buttons["manage-done"].click()
        XCTAssertTrue(app.sheets.firstMatch.waitForNonExistence(timeout: 10))
        XCTAssertTrue(text("Your session has ended.", in: app).waitForExistence(timeout: 10))
        app.typeKey("1", modifierFlags: [.command, .option])
        signOut(app)

        try signIn(app, user: "IMPORT_USER")
        XCTAssertTrue(event("Review", in: app).waitForExistence(timeout: 60))
        XCTAssertFalse(app.staticTexts["manage-count"].exists)
        XCTAssertFalse(app.staticTexts["manage-result"].exists)
        try startImport(21)
        let saved = app.staticTexts.matching(NSPredicate(
            format: "value BEGINSWITH 'Saved 20 ·' OR label BEGINSWITH 'Saved 20 ·'")).firstMatch
        XCTAssertTrue(saved.waitForExistence(timeout: 60))
        XCTAssertTrue(app.buttons["import-stop"].exists)
        try endSession("import", destination: "destination")
        XCTAssertTrue(app.buttons["import-done"].waitForExistence(timeout: 30))
        XCTAssertTrue(saved.exists)
        XCTAssertFalse(app.buttons["import-again"].exists)
        app.buttons["import-done"].click()
        XCTAssertTrue(app.sheets.firstMatch.waitForNonExistence(timeout: 10))
        XCTAssertTrue(text("Your session has ended.", in: app).waitForExistence(timeout: 10))
        app.typeKey("1", modifierFlags: [.command, .option])
        signOut(app)
        XCTAssertTrue(app.textFields["username"].waitForExistence(timeout: 10))
        XCTAssertFalse(app.staticTexts["import-counts"].exists)
    }

    func testTasksAndContacts() throws {
        _ = try setting("SERVER")
        let app = launch()
        try signIn(app)
        XCTAssertTrue(event("Changed", in: app).waitForExistence(timeout: 30), app.debugDescription)
        enableOfflineCopy(app)

        show("2", until: "Water the plants", in: app)
        XCTAssertTrue(app.checkBoxes["Fixture tasks"].exists, app.debugDescription)
        openTask("Water the plants", in: app)
        let time = app.textFields["task-due-time"]
        let reminder = app.popUpButtons["task-reminder"]
        XCTAssertTrue(app.staticTexts["task-reminder-imported"].exists)
        XCTAssertFalse(reminder.exists)
        let original = time.value as? String
        XCTAssertTrue(["4:05 PM", "16:05"].contains(original ?? ""))
        time.click()
        time.typeKey("a", modifierFlags: .command)
        time.typeKey(.delete, modifierFlags: [])
        titleField(app).click()
        XCTAssertEqual(time.value as? String, original)
        replaceTitle("Water the garden", in: app)
        save(in: app)
        XCTAssertTrue(text("Water the garden", in: app).waitForExistence(timeout: 30), app.debugDescription)
        create("Buy soil", in: app)
        app.descendants(matching: .any)["due"].firstMatch.click()
        type("18:45", into: time)
        XCTAssertTrue(reminder.waitForExistence(timeout: 5))
        XCTAssertEqual(reminder.value as? String, "At due time")
        pick("15 minutes before", from: "task-reminder", in: app)
        save(in: app)
        XCTAssertTrue(text("Buy soil", in: app).waitForExistence(timeout: 30), app.debugDescription)
        openTask("Pay the rent", in: app)
        let start = app.descendants(matching: .any)["start"].firstMatch
        start.click()
        XCTAssertFalse(app.buttons["Save"].isEnabled)
        start.click()
        XCTAssertTrue(app.buttons["Save"].isEnabled)
        delete("Pay the rent", "Delete Task", in: app)
        // The notes are not in the list, but the search finds them.
        app.typeKey("f", modifierFlags: .command)
        app.typeText("can is in the shed")
        XCTAssertTrue(text("Buy soil", in: app).waitForNonExistence(timeout: 5), app.debugDescription)
        XCTAssertTrue(text("Water the garden", in: app).exists, app.debugDescription)
        screenshot(app, "server-tasks")

        show("3", until: "Ada Lovelace", in: app)
        XCTAssertTrue(app.checkBoxes["Fixture contacts"].exists, app.debugDescription)
        edit("Ada Lovelace", in: app)
        replaceTitle("Augusta", in: app)
        save(in: app)
        create("Emmy", in: app)
        type("Noether", into: app.textFields["familyName"])
        save(in: app)
        XCTAssertTrue(text("Emmy Noether", in: app).waitForExistence(timeout: 30), app.debugDescription)
        edit("Mary Somerville", in: app)
        delete("Mary Somerville", "Delete Contact", in: app)
        select("Augusta Lovelace", in: app)
        XCTAssertTrue(app.links["+49 30 23125 102"].waitForExistence(timeout: 5), app.debugDescription)
        screenshot(app, "server-contacts")

        // Nothing listens there, so no request gets through.
        app.terminate()
        app.launchEnvironment["HTTPS_PROXY"] = "http://127.0.0.1:9"
        app.launch()
        // Relaunch restores Contacts. Verify it before checking the calendar's stored event.
        XCTAssertTrue(text("Augusta Lovelace", in: app).waitForExistence(timeout: 30), app.debugDescription)
        app.typeKey("1", modifierFlags: [.command, .option])
        XCTAssertTrue(event("Changed", in: app).waitForExistence(timeout: 30), app.debugDescription)
        show("2", until: "Buy soil", in: app)
        openTask("Buy soil", in: app)
        XCTAssertEqual(reminder.value as? String, "15 minutes before")
        app.buttons["Cancel"].firstMatch.click()
        XCTAssertTrue(titleField(app).waitForNonExistence(timeout: 5))
        app.checkBoxes["Buy soil"].click()
        XCTAssertTrue(text("Buy soil", in: app).waitForNonExistence(timeout: 5), app.debugDescription)
        create("Mow the lawn", in: app)
        saveWithoutAnswer(in: app)
        openTask("Water the garden", in: app)
        replaceTitle("Water the trees", in: app)
        saveWithoutAnswer(in: app)
        show("3", until: "Emmy Noether", in: app)
        edit("Emmy Noether", in: app)
        delete("Emmy Noether", "Delete Contact", in: app)
        app.terminate()
        app.launch()
        XCTAssertTrue(app.buttons["Check Again"].waitForExistence(timeout: 30), app.debugDescription)
        show("2", until: "Mow the lawn", in: app)
        XCTAssertTrue(text("Water the trees", in: app).exists, app.debugDescription)
        screenshot(app, "server-tasks-offline")
        show("3", until: "Augusta Lovelace", in: app)
        XCTAssertFalse(text("Emmy Noether", in: app).exists, app.debugDescription)

        // All of it is sent without being asked for. At the end test/run.mjs looks whether it is there once.
        app.terminate()
        app.launchEnvironment["HTTPS_PROXY"] = nil
        app.launch()
        // Relaunch restores Contacts. Verify it before checking the calendar's stored event.
        XCTAssertTrue(text("Augusta Lovelace", in: app).waitForExistence(timeout: 30), app.debugDescription)
        app.typeKey("1", modifierFlags: [.command, .option])
        XCTAssertTrue(event("Changed", in: app).waitForExistence(timeout: 30), app.debugDescription)
        XCTAssertTrue(app.buttons["Check Again"].waitForNonExistence(timeout: 60), app.debugDescription)
        signOut(app)
        XCTAssertTrue(app.textFields["username"].waitForExistence(timeout: 10), app.debugDescription)
    }

    func testStartWithoutConnection() throws {
        _ = try setting("SERVER")
        let app = launch()
        try signIn(app)
        XCTAssertTrue(event("Changed", in: app).waitForExistence(timeout: 30), app.debugDescription)
        enableOfflineCopy(app)

        // Nothing listens there, so no request gets through.
        app.terminate()
        app.launchEnvironment["HTTPS_PROXY"] = "http://127.0.0.1:9"
        app.launch()
        XCTAssertTrue(event("Changed", in: app).waitForExistence(timeout: 30), app.debugDescription)
        openExperimental(app)
        XCTAssertTrue(app.staticTexts["offline-copy-offline"].waitForExistence(timeout: 30))
        XCTAssertEqual(app.checkBoxes["offline-copy"].value.map { "\($0)" }, "1")
        XCTAssertFalse(app.staticTexts["offline-copy-synced"].exists)
        app.typeKey("1", modifierFlags: [.command, .option])
        XCTAssertTrue(event("Changed", in: app).waitForExistence(timeout: 10))
        create("Picnic", in: app)
        // The accepted calendar labels remain available without remote history.
        app.textFields["label"].click()
        let quarterly = app.buttons["label-suggestion-Quarterly"]
        XCTAssertTrue(quarterly.waitForExistence(timeout: 10))
        app.typeKey(.escape, modifierFlags: [])
        XCTAssertTrue(quarterly.waitForNonExistence(timeout: 5))
        XCTAssertEqual(titleField(app).value as? String, "Picnic")
        app.descendants(matching: .any)["eventAllDay"].firstMatch.click()
        XCTAssertEqual(app.popUpButtons["event-reminder"].value as? String, "On the day")
        XCTAssertTrue(app.datePickers["reminder-time-1"].exists)
        saveWithoutAnswer(in: app)
        // A storage switch must preserve the queued event, including its reminder.
        openExperimental(app)
        setOfflineCopy(false, in: app)
        setOfflineCopy(true, in: app)
        XCTAssertTrue(app.staticTexts["offline-copy-offline"].waitForExistence(timeout: 10))
        app.typeKey("1", modifierFlags: [.command, .option])
        XCTAssertTrue(event("Picnic", in: app).waitForExistence(timeout: 10))
        app.terminate()
        app.launch()
        XCTAssertTrue(event("Picnic", in: app).waitForExistence(timeout: 30), app.debugDescription)
        XCTAssertTrue(app.buttons["Check Again"].waitForExistence(timeout: 5), app.debugDescription)
        screenshot(app, "server-offline")

        // Turning the copy off keeps this session readable. On the next offline
        // launch only the queue survives, so an empty list would be misleading.
        openExperimental(app)
        setOfflineCopy(false, in: app)
        app.typeKey("1", modifierFlags: [.command, .option])
        XCTAssertTrue(event("Picnic", in: app).waitForExistence(timeout: 10))
        app.terminate()
        app.launch()
        let reconnect = text("Reconnect to load your data.", in: app)
        XCTAssertTrue(reconnect.waitForExistence(timeout: 30), app.debugDescription)
        XCTAssertTrue(app.buttons["Try Again"].isHittable)
        XCTAssertTrue(text("1 pending", in: app).waitForExistence(timeout: 10))
        XCTAssertTrue(app.buttons["Check Again"].isHittable)
        screenshot(app, "server-offline-copy-off")
        for (area, empty) in [("Tasks", "No Tasks"), ("Contacts", "No Contacts"), ("Notes", "No notes yet")] {
            app.buttons[area].click()
            XCTAssertTrue(app.buttons[area].isSelected)
            XCTAssertTrue(reconnect.waitForExistence(timeout: 5))
            XCTAssertFalse(text(empty, in: app).exists)
        }
        openExperimental(app)
        let toggle = app.checkBoxes["offline-copy"]
        XCTAssertTrue(toggle.waitForExistence(timeout: 10))
        XCTAssertTrue(toggle.isEnabled)
        XCTAssertEqual(toggle.value.map { "\($0)" }, "0")
        XCTAssertFalse(reconnect.exists)

        // This restart has the queue but no synced data. Opting in cannot make a copy ready.
        setOfflineCopy(true, in: app)
        let incomplete = app.staticTexts["offline-copy-incomplete"]
        XCTAssertTrue(incomplete.waitForExistence(timeout: 10), app.debugDescription)
        XCTAssertEqual(incomplete.value as? String ?? incomplete.label,
                       "You’re offline. Reconnect to finish syncing the offline copy.")
        XCTAssertFalse(app.staticTexts["offline-copy-synced"].exists)
        XCTAssertFalse(app.staticTexts["offline-copy-offline"].exists)
        setOfflineCopy(false, in: app)
        XCTAssertFalse(incomplete.exists)
        app.typeKey("1", modifierFlags: [.command, .option])
        XCTAssertTrue(reconnect.waitForExistence(timeout: 5))
        openImport(app)
        XCTAssertTrue(app.staticTexts["import-unavailable"].waitForExistence(timeout: 5))
        XCTAssertFalse(app.buttons["import-files-tasks"].exists)
        XCTAssertFalse(app.buttons["manage-clear-calendar"].exists)
        app.typeKey("1", modifierFlags: [.command, .option])
        XCTAssertTrue(reconnect.waitForExistence(timeout: 5))

        // It is sent without being asked for. At the end test/run.mjs looks whether it is there once.
        app.terminate()
        app.launchEnvironment["HTTPS_PROXY"] = nil
        app.launch()
        XCTAssertTrue(event("Picnic", in: app).waitForExistence(timeout: 30), app.debugDescription)
        XCTAssertTrue(app.buttons["Check Again"].waitForNonExistence(timeout: 60), app.debugDescription)
        XCTAssertFalse(reconnect.exists)
        enableOfflineCopy(app)
        signOut(app)
        XCTAssertTrue(app.textFields["username"].waitForExistence(timeout: 10), app.debugDescription)
    }

    /// The keychain cannot be read, written or cleared.
    func testStoreThatFails() throws {
        _ = try setting("SERVER")
        var app = launch()
        try signIn(app)
        XCTAssertTrue(event("Changed", in: app).waitForExistence(timeout: 30), app.debugDescription)

        app.terminate()
        app = launch(arguments: ["--failing-key-store"])
        try signIn(app)
        closeAlert("Your session could not be stored", screenshot: "session-not-stored", in: app)
        XCTAssertTrue(event("Changed", in: app).waitForExistence(timeout: 30), app.debugDescription)
        // What was stored before cannot be deleted, and the server cannot end a session it is not told of.
        signOut(app)
        closeAlert("You are still signed in", screenshot: "still-signed-in", in: app)
        XCTAssertTrue(event("Changed", in: app).exists, app.debugDescription)

        // It is still there.
        app.terminate()
        app = launch()
        XCTAssertTrue(event("Changed", in: app).waitForExistence(timeout: 30), app.debugDescription)
        XCTAssertFalse(app.textFields["username"].exists)
        signOut(app)
        XCTAssertTrue(app.textFields["username"].waitForExistence(timeout: 10), app.debugDescription)

        // Without any keychain nothing is stored, so signing out works.
        app.terminate()
        app = launch(arguments: ["--no-key-store"])
        try signIn(app)
        closeAlert("Your session could not be stored", in: app)
        XCTAssertTrue(event("Changed", in: app).waitForExistence(timeout: 30), app.debugDescription)
        openExperimental(app)
        XCTAssertTrue(app.staticTexts["offline-copy-temporary"].waitForExistence(timeout: 10))
        XCTAssertFalse(app.checkBoxes["offline-copy"].isEnabled)
        XCTAssertFalse(app.checkBoxes["import-markdown"].isEnabled)
        app.typeKey("1", modifierFlags: [.command, .option])
        openImport(app)
        XCTAssertTrue(app.staticTexts["import-unavailable"].waitForExistence(timeout: 5))
        XCTAssertFalse(app.buttons["import-files-tasks"].exists)
        XCTAssertFalse(app.buttons["manage-clear-calendar"].exists)
        app.typeKey("1", modifierFlags: [.command, .option])
        signOut(app)
        XCTAssertTrue(app.textFields["username"].waitForExistence(timeout: 10), app.debugDescription)
    }

    private func closeAlert(_ text: String, screenshot name: String? = nil, in app: XCUIApplication) {
        let alert = app.staticTexts.matching(NSPredicate(format: "value == %@ OR label == %@", text, text)).firstMatch
        XCTAssertTrue(alert.waitForExistence(timeout: 30), app.debugDescription)
        if let name { screenshot(app, name) }
        app.windows.buttons["OK"].firstMatch.click()
        XCTAssertTrue(alert.waitForNonExistence(timeout: 5), app.debugDescription)
    }

    func testSignInAndSync() throws {
        let (server, user) = (try setting("SERVER"), try setting("USER"))
        let password = try setting("PASSWORD")

        let app = launch()
        let username = app.textFields["username"]
        XCTAssertTrue(username.waitForExistence(timeout: 30), app.debugDescription)
        enterOwnServer(server, in: app)
        type(user, into: username)
        type("not-the-password", into: app.secureTextFields["password"])
        app.buttons["Sign In"].click()
        waitForProblem(containing: "Wrong email", in: app)
        try signal("connections-start")

        type(password, into: app.secureTextFields["password"])
        app.buttons["Sign In"].click()
        XCTAssertTrue(event("First", in: app).waitForExistence(timeout: 30), app.debugDescription)
        XCTAssertTrue(app.checkBoxes["Fixture calendar"].exists, app.debugDescription)

        // Nobody asks for this sync. The core looks for changes every 30 seconds.
        XCTAssertTrue(event("Second", in: app).waitForExistence(timeout: 90), app.debugDescription)
        isolatedOwner = user
        try signal("connections-read", expecting: "1")

        create("Third", in: app)
        pick("30 minutes before", from: "event-reminder", in: app)
        addCustomReminder(in: app)
        typeEditorLabel("money", in: app)
        app.buttons["Save"].click()
        XCTAssertTrue(titleField(app).waitForNonExistence(timeout: 30), app.debugDescription)
        XCTAssertTrue(event("Third", in: app).waitForExistence(timeout: 30), app.debugDescription)

        event("First", in: app).click()
        XCTAssertTrue(titleField(app).waitForExistence(timeout: 5), app.debugDescription)
        XCTAssertEqual(titleField(app).value as? String, "First")
        XCTAssertTrue(text("This imported reminder will be kept. Edit it in the original app.", in: app).exists)
        XCTAssertFalse(app.buttons["remove-reminder-1"].exists)
        XCTAssertFalse(app.popUpButtons["event-reminder"].exists)
        replaceTitle("Changed", in: app)
        setLabelColor("#fef08a", for: "Money", in: app)
        checkLabelColor("#fef08a", text: "#0f172a", for: "Money", in: app)
        XCTAssertEqual(titleField(app).value as? String, "Changed")
        app.buttons["Save"].click()
        XCTAssertTrue(titleField(app).waitForNonExistence(timeout: 30), app.debugDescription)
        XCTAssertTrue(event("Changed", in: app).waitForExistence(timeout: 30), app.debugDescription)

        event("Second", in: app).click()
        XCTAssertTrue(titleField(app).waitForExistence(timeout: 5), app.debugDescription)
        XCTAssertTrue(text("No reminders", in: app).exists)
        app.buttons["Delete"].firstMatch.click()
        choose("Delete Event", in: app)
        XCTAssertTrue(event("Second", in: app).waitForNonExistence(timeout: 30), app.debugDescription)
        screenshot(app, "server-month")

        // Sign-out clears local preferences. A second login has to read the server's value.
        app.typeKey(",", modifierFlags: .command)
        app.buttons["settings-region"].click()
        XCTAssertTrue(app.buttons["24-hour"].waitForExistence(timeout: 30))
        app.buttons["24-hour"].click()
        XCTAssertTrue(text("Saved on this Mac", in: app).waitForExistence(timeout: 10))
        app.buttons["send-settings"].click()
        XCTAssertTrue(text("Preferences sent", in: app).waitForExistence(timeout: 30))
        try signal("security-start")
        app.buttons["Security"].click()
        let reveal = app.buttons["Reveal fingerprint"]
        let copy = app.buttons["Copy fingerprint"]
        XCTAssertTrue(reveal.waitForExistence(timeout: 30))
        XCTAssertFalse(copy.isEnabled)
        reveal.click()
        XCTAssertTrue(copy.isEnabled)
        copy.click()
        let copied = text("Copied", in: app).waitForExistence(timeout: 5)
        app.buttons["Hide fingerprint"].click()
        XCTAssertTrue(copied)
        XCTAssertFalse(copy.isEnabled)
        XCTAssertFalse(app.staticTexts["account-fingerprint"].exists)
        let off = app.staticTexts["two-factor-off"]
        XCTAssertTrue(off.waitForExistence(timeout: 30))
        XCTAssertTrue(text("An authenticator code protects sign-in, and your password still unlocks your encrypted data.",
                           in: app).exists)
        XCTAssertFalse(app.staticTexts["two-factor-count"].exists)
        let turnOn = app.buttons["two-factor-enable"]
        XCTAssertTrue(turnOn.waitForExistence(timeout: 30))
        XCTAssertEqual(turnOn.label, "Turn on")
        XCTAssertFalse(app.buttons["two-factor-replace"].exists)
        XCTAssertFalse(app.buttons["two-factor-disable"].exists)
        try signal("security-loaded", expecting: "1,0")

        // Stop at the explanation. Never initiate enrollment in a UI test or its attachments.
        let cancelSetup = app.buttons["two-factor-cancel"]
        for keyboard in [true, false] {
            XCTAssertTrue(turnOn.wait(for: \.isHittable, toEqual: true, timeout: 10))
            XCTAssertTrue(turnOn.isEnabled)
            if keyboard {
                // Hiding the fingerprint above changes the position of this button.
                // Exercise keyboard activation as well as keyboard cancellation.
                func onSetup() -> Bool {
                    app.debugDescription.split(separator: "\n").contains {
                        $0.contains("identifier: 'two-factor-enable'") && $0.contains("Keyboard Focused")
                    }
                }
                for _ in 0..<45 {
                    if onSetup() { break }
                    app.typeKey(.tab, modifierFlags: [])
                }
                guard onSetup() else { return XCTFail("Could not focus Turn on") }
                app.typeKey(.space, modifierFlags: [])
            } else {
                turnOn.click()
            }
            XCTAssertTrue(app.sheets.firstMatch.waitForExistence(timeout: 5), "Setup explanation did not open, keyboard cancel = \(keyboard)")
            XCTAssertTrue(cancelSetup.waitForExistence(timeout: 5))
            XCTAssertTrue(app.staticTexts["two-factor-sessions"].exists)
            XCTAssertTrue(text("This change signs you out of all other sessions. You’ll also need to sign in again on this Mac when the current session expires.",
                               in: app).exists)
            XCTAssertEqual(app.checkBoxes["two-factor-understand"].value as? Int, 0)
            XCTAssertTrue(app.buttons["two-factor-submit"].exists)
            XCTAssertFalse(app.buttons["two-factor-submit"].isEnabled)
            XCTAssertFalse(app.sheets.secureTextFields.firstMatch.exists)
            if keyboard { app.typeKey(.escape, modifierFlags: []) } else { cancelSetup.click() }
            XCTAssertTrue(cancelSetup.waitForNonExistence(timeout: 5))
            XCTAssertTrue(app.sheets.firstMatch.waitForNonExistence(timeout: 5))
            XCTAssertTrue(off.exists)
            XCTAssertFalse(app.staticTexts["two-factor-notice"].exists)
        }
        try signal("security-cancelled", expecting: "1,0")
        let refreshStatus = app.buttons["two-factor-refresh"]
        refreshStatus.click()
        XCTAssertTrue(refreshStatus.wait(for: \.isEnabled, toEqual: true, timeout: 30))
        XCTAssertTrue(off.waitForExistence(timeout: 30))
        try signal("security-refreshed", expecting: "2,0")
        app.typeKey("1", modifierFlags: [.command, .option])
        XCTAssertTrue(event("Changed", in: app).waitForExistence(timeout: 10))

        // The keychain has the session.
        app.terminate()
        app.launch()
        XCTAssertTrue(event("Changed", in: app).waitForExistence(timeout: 30), app.debugDescription)
        event("Third", in: app).click()
        checkLabelColor("#fef08a", text: "#0f172a", for: "money", in: app)
        XCTAssertEqual(app.popUpButtons["event-reminder"].value as? String, "30 minutes before")
        XCTAssertEqual(app.textFields["reminder-minutes-2"].value as? String, "45")
        // The surviving row still points to the second stored alarm.
        clickEditorControl(app.buttons["remove-reminder-1"], in: app)
        XCTAssertEqual(app.textFields["reminder-minutes-1"].value as? String, "45")
        clickEditorControl(app.buttons["add-reminder"], in: app)
        pick("30 minutes before", from: "event-reminder-2", in: app)
        app.buttons["Save"].click()
        XCTAssertTrue(titleField(app).waitForNonExistence(timeout: 30))
        signOut(app)
        XCTAssertTrue(username.waitForExistence(timeout: 10), app.debugDescription)
        XCTAssertFalse(event("Changed", in: app).exists)

        app.terminate()
        app.launch()
        XCTAssertTrue(username.waitForExistence(timeout: 30), app.debugDescription)
        enterOwnServer(server, in: app)
        type(user, into: username)
        type(password, into: app.secureTextFields["password"])
        app.descendants(matching: .any)["Keep me signed in"].firstMatch.click()
        app.typeKey(.return, modifierFlags: [])
        XCTAssertTrue(event("Changed", in: app).waitForExistence(timeout: 30), app.debugDescription)
        event("Changed", in: app).click()
        checkLabelColor("#10b981", text: "#ffffff", for: "Money", in: app)
        setLabelColor("#fef08a", for: "Money", in: app)
        checkLabelColor("#fef08a", text: "#0f172a", for: "Money", in: app)
        app.buttons["Cancel"].firstMatch.click()
        XCTAssertTrue(titleField(app).waitForNonExistence(timeout: 5))

        app.typeKey(",", modifierFlags: .command)
        app.buttons["settings-region"].click()
        let selected = app.buttons["24-hour"]
        XCTAssertTrue(selected.waitForExistence(timeout: 30))
        let restored = XCTNSPredicateExpectation(predicate: NSPredicate(format: "selected == true"), object: selected)
        XCTAssertEqual(XCTWaiter.wait(for: [restored], timeout: 30), .completed, app.debugDescription)
        app.typeKey("1", modifierFlags: [.command, .option])
        XCTAssertTrue(event("Changed", in: app).waitForExistence(timeout: 10))

        app.terminate()
        app.launch()
        XCTAssertTrue(username.waitForExistence(timeout: 30), app.debugDescription)
    }
}

// SPDX-License-Identifier: AGPL-3.0-only
import XCTest

extension AppTestCase {
    func addContactField(_ title: String, key: String, value: String, index: Int = 0, in app: XCUIApplication) {
        revealEditorControl(app.popUpButtons["contact-add-field"], in: app)
        pick(title, from: "contact-add-field", in: app)
        fillContactField(key, value: value, index: index, in: app)
    }

    fileprivate func fillContactField(_ key: String, value: String, index: Int = 0, in app: XCUIApplication) {
        let input = app.textFields.matching(identifier: "contact-value-" + key).element(boundBy: index)
        XCTAssertTrue(input.waitForExistence(timeout: 5))
        revealEditorControl(input, in: app)
        type(value, into: input)
        XCTAssertEqual(input.value as? String, value)
    }

    func fillStructuredContact(_ app: XCUIApplication) {
        let viewport = app.sheets.firstMatch.scrollViews.firstMatch.frame
        let middle = app.textFields["middleName"]
        let family = app.textFields["familyName"]
        let phone = app.textFields.matching(identifier: "phone").element(boundBy: 0)
        for field in [titleField(app), middle, family, phone] {
            XCTAssertTrue(viewport.contains(field.frame), "\(field.frame) outside \(viewport)")
            XCTAssertTrue(field.isHittable)
        }
        XCTAssertLessThan(titleField(app).frame.maxY, middle.frame.minY)
        XCTAssertLessThan(middle.frame.maxX, family.frame.minX)
        XCTAssertEqual(middle.frame.midY, family.frame.midY, accuracy: 1)
        type("Augusta", into: middle)
        revealEditorControl(app.textFields["poBox"], in: app)
        type("412", into: app.textFields["poBox"])
        revealEditorControl(app.textFields["secondLine"], in: app)
        type("Building B", into: app.textFields["secondLine"])
        for (index, value) in ["Design; Research", "Engines, East"].enumerated() {
            clickEditorControl(app.buttons["Add department"], in: app)
            let field = app.textFields.matching(identifier: "department").element(boundBy: index)
            XCTAssertTrue(field.waitForExistence(timeout: 5))
            revealEditorControl(field, in: app)
            type(value, into: field)
        }
    }
}

/// The contacts of the core's made-up account.
final class ContactTests: AppTestCase {
    private func launchContacts() -> XCUIApplication {
        let app = launchDemo(readyFor: "Contacts")
        app.typeKey("3", modifierFlags: [.command, .option])
        XCTAssertTrue(text("Ada Lovelace", in: app).waitForExistence(timeout: 5), app.debugDescription)
        return app
    }

    func testFavoritesAndSearchKeepTheTotal() {
        let app = launchContacts()
        let total = text("8 contacts", in: app)
        XCTAssertTrue(total.waitForExistence(timeout: 5))
        XCTAssertTrue(text("Select a contact", in: app).exists)
        XCTAssertFalse(app.buttons["Add Front Desk to favorites"].isEnabled)
        app.buttons["Add Zoë Müller to favorites"].click()
        XCTAssertTrue(app.buttons["Remove Zoë Müller from favorites"].waitForExistence(timeout: 5))
        app.buttons["Favorites"].click()
        XCTAssertTrue(text("Choir", in: app).waitForNonExistence(timeout: 5))
        XCTAssertTrue(app.buttons["Favorites"].isSelected)
        XCTAssertTrue(text("Zoë Müller", in: app).exists)
        app.typeKey("f", modifierFlags: .command)
        app.typeText("hopper")
        XCTAssertTrue(text("No Results", in: app).waitForExistence(timeout: 5))
        XCTAssertTrue(total.exists)
        app.typeKey(.escape, modifierFlags: [])
        XCTAssertTrue(text("Ada Lovelace", in: app).waitForExistence(timeout: 5))
        select("Zoë Müller", in: app)
        app.buttons["Remove from Favorites"].click()
        XCTAssertTrue(app.buttons["Add to Favorites"].waitForExistence(timeout: 5))
        XCTAssertTrue(app.staticTexts["card"].exists)
        XCTAssertFalse(app.buttons["Add Zoë Müller to favorites"].exists)
        app.buttons["All"].click()
        XCTAssertTrue(app.buttons["Add Zoë Müller to favorites"].waitForExistence(timeout: 5))
    }

    func testContactSelectionAndFilterStayWithAccount() {
        let app = launchContacts()
        app.buttons["Favorites"].click()
        XCTAssertTrue(text("Choir", in: app).waitForNonExistence(timeout: 5))
        select("Ada Lovelace", in: app)
        XCTAssertTrue(app.links["ada@example.org"].waitForExistence(timeout: 5))
        changeAccount(to: "another-person", shows: nil, in: app)
        app.typeKey("3", modifierFlags: [.command, .option])
        XCTAssertTrue(text("Choir", in: app).waitForExistence(timeout: 5))
        XCTAssertTrue(text("Select a contact", in: app).waitForExistence(timeout: 5))
        XCTAssertTrue(app.buttons["All"].isSelected)
        XCTAssertFalse(app.links["ada@example.org"].exists)
    }

    func testSearchKeepsCardAndCountsChangesOutsideResults() {
        let app = launchContacts()
        select("Ada Lovelace", in: app)
        let mail = app.links["ada@example.org"]
        XCTAssertTrue(mail.waitForExistence(timeout: 5))
        let search = app.textFields["search"]
        type("hopper", into: search)
        XCTAssertTrue(app.buttons["Remove Ada Lovelace from favorites"].waitForNonExistence(timeout: 5))
        XCTAssertTrue(text("Dr. Grace Hopper", in: app).waitForExistence(timeout: 5))
        XCTAssertTrue(mail.isHittable)

        create("Emmy", in: app)
        save(in: app)
        XCTAssertTrue(text("9 contacts", in: app).waitForExistence(timeout: 5))
        XCTAssertEqual(search.value as? String, "hopper")
        XCTAssertFalse(text("Emmy", in: app).exists)
        XCTAssertTrue(mail.isHittable)

        // The filtered-out card is still editable. A real deletion must close it.
        app.buttons["Edit"].firstMatch.click()
        XCTAssertTrue(titleField(app).waitForExistence(timeout: 5))
        XCTAssertEqual(titleField(app).value as? String, "Ada")
        app.buttons["Delete"].firstMatch.click()
        choose("Delete Contact", in: app)
        XCTAssertTrue(text("8 contacts", in: app).waitForExistence(timeout: 5))
        XCTAssertTrue(text("Select a contact", in: app).waitForExistence(timeout: 5))
        XCTAssertFalse(mail.exists)
        XCTAssertEqual(search.value as? String, "hopper")
    }

    func testLockDuringSaveProtectsDraftAndHidesSearchAndCard() {
        let app = launchContacts()
        select("Ada Lovelace", in: app)
        let mail = app.links["ada@example.org"]
        XCTAssertTrue(mail.waitForExistence(timeout: 5))
        type("hopper", into: app.textFields["search"])
        XCTAssertTrue(text("Choir", in: app).waitForNonExistence(timeout: 5))
        XCTAssertTrue(text("Dr. Grace Hopper", in: app).waitForExistence(timeout: 5))
        XCTAssertTrue(mail.exists)

        // The demo locks this same account when it tries to save this name.
        create("locked", in: app)
        let middle = app.textFields["middleName"]
        type("Draft", into: middle)
        app.buttons["Save"].click()
        waitForProblem(containing: "not confirmed yet", in: app)
        XCTAssertEqual(titleField(app).value as? String, "locked")
        XCTAssertEqual(middle.value as? String, "Draft")
        app.typeKey("q", modifierFlags: .command)
        let question = text("Quit and delete changes?", in: app)
        XCTAssertTrue(question.waitForExistence(timeout: 5))
        app.typeKey(.escape, modifierFlags: [])
        XCTAssertTrue(question.waitForNonExistence(timeout: 5))
        XCTAssertEqual(middle.value as? String, "Draft")
        app.buttons["Cancel"].firstMatch.click()
        XCTAssertTrue(titleField(app).waitForNonExistence(timeout: 5))
        let retry = app.buttons["Try Again"].firstMatch
        XCTAssertTrue(retry.waitForExistence(timeout: 5))
        XCTAssertFalse(app.textFields["search"].exists)
        XCTAssertFalse(text("8 contacts", in: app).exists)
        XCTAssertFalse(text("Dr. Grace Hopper", in: app).exists)
        XCTAssertFalse(app.staticTexts["card"].exists)
        XCTAssertFalse(mail.exists)
        retry.click()
        XCTAssertTrue(text("Dr. Grace Hopper", in: app).waitForExistence(timeout: 5))
        XCTAssertTrue(text("Select a contact", in: app).waitForExistence(timeout: 5))
        XCTAssertFalse(mail.exists)
    }

    func testLockedContactsHideListAndPreview() {
        let app = launchContacts()
        select("Ada Lovelace", in: app)
        XCTAssertTrue(app.links["ada@example.org"].waitForExistence(timeout: 5))
        changeAccount(to: "locked", shows: nil, in: app)
        app.typeKey("3", modifierFlags: [.command, .option])
        let retry = app.buttons["Try Again"].firstMatch
        XCTAssertTrue(retry.waitForExistence(timeout: 5))
        XCTAssertFalse(text("Ada Lovelace", in: app).exists)
        XCTAssertFalse(app.staticTexts["card"].exists)
        XCTAssertFalse(app.links["ada@example.org"].exists)
        XCTAssertFalse(app.buttons["Favorites"].exists)
        retry.click()
        app.typeKey("3", modifierFlags: [.command, .option])
        XCTAssertTrue(text("Select a contact", in: app).waitForExistence(timeout: 5))
        XCTAssertTrue(text("Ada Lovelace", in: app).exists)
    }

    func testNarrowContactSurvivesSidebarChanges() {
        let app = launchDemo(arguments: ["--narrow-window"])
        if app.buttons["Collapse sidebar"].exists { app.buttons["Collapse sidebar"].click() }
        app.typeKey("3", modifierFlags: [.command, .option])
        XCTAssertTrue(text("Select a contact", in: app).waitForExistence(timeout: 5))
        select("Ada Lovelace", in: app)
        let mail = app.links["ada@example.org"]
        let back = app.buttons["contacts-back"]
        XCTAssertTrue(mail.waitForExistence(timeout: 5))
        XCTAssertFalse(back.exists)
        app.buttons["Expand sidebar"].click()
        XCTAssertTrue(back.waitForExistence(timeout: 5))
        XCTAssertFalse(text("Choir", in: app).exists)
        XCTAssertTrue(mail.isHittable)
        let search = app.textFields["search"]
        type("hopper", into: search)
        app.buttons["Collapse sidebar"].click()
        XCTAssertTrue(text("Dr. Grace Hopper", in: app).waitForExistence(timeout: 5))
        XCTAssertTrue(app.buttons["Remove Ada Lovelace from favorites"].waitForNonExistence(timeout: 5))
        XCTAssertTrue(mail.isHittable)
        app.buttons["Expand sidebar"].click()
        XCTAssertTrue(back.waitForExistence(timeout: 5))
        search.click()
        search.typeKey("a", modifierFlags: .command)
        search.typeKey(.delete, modifierFlags: [])
        XCTAssertEqual(search.value as? String, "")
        XCTAssertTrue(mail.isHittable)
        app.buttons["Collapse sidebar"].click()
        XCTAssertTrue(text("Choir", in: app).waitForExistence(timeout: 5))
        XCTAssertTrue(mail.isHittable)
        app.buttons["Expand sidebar"].click()
        XCTAssertTrue(back.waitForExistence(timeout: 5))
        // Search handles Escape itself while it has keyboard focus.
        app.typeKey(.tab, modifierFlags: [])
        app.typeKey(.escape, modifierFlags: [])
        XCTAssertTrue(text("Choir", in: app).waitForExistence(timeout: 5))
        XCTAssertFalse(mail.exists)
        select("Choir", in: app)
        XCTAssertTrue(back.waitForExistence(timeout: 5))
        back.click()
        XCTAssertTrue(text("Ada Lovelace", in: app).waitForExistence(timeout: 5))
    }

    func testListAndCard() {
        let app = launchContacts()
        select("Ada Lovelace", in: app)
        XCTAssertTrue(app.links["ada@example.org"].waitForExistence(timeout: 5), app.debugDescription)
        screenshot(app, "contacts-light")

        // A label the user wrote in another app, and a birthday without a year.
        select("Zoë Müller", in: app)
        XCTAssertTrue(text("Boat", in: app).waitForExistence(timeout: 5), app.debugDescription)
        screenshot(app, "contact-no-year")

        // An older card and a card in a read-only address book stay protected.
        for name in ["Old Card", "Front Desk"] {
            select(name, in: app)
            XCTAssertFalse(app.buttons["Edit"].exists, name + app.debugDescription)
        }

        app.checkBoxes["Team"].click()
        XCTAssertTrue(text("Front Desk", in: app).waitForNonExistence(timeout: 5), app.debugDescription)

        app.typeKey("f", modifierFlags: .command)
        app.typeText("hopper")
        XCTAssertTrue(text("Ada Lovelace", in: app).waitForNonExistence(timeout: 5), app.debugDescription)
        XCTAssertTrue(text("Dr. Grace Hopper", in: app).waitForExistence(timeout: 5), app.debugDescription)
    }

    func testEditorRecoveryHostedAccountRejectsOwnServer() {
        let app = launchDemo()
        changeAccount(to: "editor", in: app)
        app.typeKey("3", modifierFlags: [.command, .option])
        XCTAssertTrue(text("Ada Lovelace", in: app).waitForExistence(timeout: 5), app.debugDescription)
        create("ended", in: app)
        app.buttons["Save"].click()
        checkEditorRecovery(server: "https://sync.example.com", in: app)
        replaceTitle("Rescued", in: app)
        save(in: app)
    }

    func testDark() {
        XCUIDevice.shared.appearance = .dark
        defer { XCUIDevice.shared.appearance = .light }
        let app = launchContacts()
        select("Ada Lovelace", in: app)
        XCTAssertTrue(app.links["ada@example.org"].waitForExistence(timeout: 5), app.debugDescription)
        screenshot(app, "contacts-dark")
    }

    func testFavorite() {
        let app = launchContacts()
        select("Zoë Müller", in: app)
        app.buttons["Add to Favorites"].firstMatch.click()
        XCTAssertTrue(app.buttons["Remove from Favorites"].firstMatch.waitForExistence(timeout: 5),
                      app.debugDescription)
    }

    func testCreateChangeAndDelete() {
        let app = launchContacts()
        app.typeKey("n", modifierFlags: .command)
        XCTAssertTrue(titleField(app).waitForExistence(timeout: 5), app.debugDescription)
        // It needs a name.
        XCTAssertFalse(app.buttons["Save"].isEnabled)
        type("Emmy", into: titleField(app))
        type("Noether", into: app.textFields["familyName"])
        type("+49 30 23125 106", into: app.textFields["phone"])
        screenshot(app, "contact-new")
        save(in: app)
        select("Emmy Noether", in: app)
        XCTAssertTrue(app.links["+49 30 23125 106"].waitForExistence(timeout: 5), app.debugDescription)

        edit("Emmy Noether", in: app)
        replaceTitle("Amalie", in: app)
        clickEditorControl(app.buttons["Add Address"], in: app)
        revealEditorControl(app.textFields["city"], in: app)
        type("Erlangen", into: app.textFields["city"])
        clickEditorControl(app.descendants(matching: .any)["birthday"].firstMatch, in: app)
        clickEditorControl(app.descendants(matching: .any)["no-year"].firstMatch, in: app)
        screenshot(app, "contact-address-and-birthday")
        save(in: app)
        select("Amalie Noether", in: app)
        XCTAssertTrue(text("Erlangen", in: app).waitForExistence(timeout: 5), app.debugDescription)
        XCTAssertTrue(text("Birthday", in: app).exists, app.debugDescription)

        edit("Amalie Noether", in: app)
        app.buttons["Delete"].firstMatch.click()
        choose("Delete Contact", in: app)
        XCTAssertTrue(text("Amalie Noether", in: app).waitForNonExistence(timeout: 5), app.debugDescription)
    }

    /// What the card says and the editor does not show stays as it is.
    func testContactOffersAcceptedEventLabelsOnlyForTheirAccount() {
        let app = launchDemo()
        create("Team dinner", in: app)
        let field = app.textFields["label"]
        type("Supper club", into: field)
        save(in: app)
        XCTAssertTrue(event("Team dinner", in: app).waitForExistence(timeout: 5))
        app.typeKey("3", modifierFlags: [.command, .option])
        XCTAssertTrue(text("Ada Lovelace", in: app).waitForExistence(timeout: 5))
        edit("Ada Lovelace", in: app)
        clickEditorControl(field, in: app)
        let supper = app.buttons["label-suggestion-Supper club"]
        XCTAssertTrue(supper.waitForExistence(timeout: 5))
        XCTAssertFalse(app.buttons["label-suggestion-Friends"].exists)
        type("PER c", into: field)
        XCTAssertTrue(supper.waitForExistence(timeout: 5))
        supper.click()
        XCTAssertTrue(app.buttons["Remove Supper club"].waitForExistence(timeout: 5))
        XCTAssertFalse(app.buttons["Remove PER c"].exists)
        app.buttons["Cancel"].firstMatch.click()
        XCTAssertTrue(titleField(app).waitForNonExistence(timeout: 5))
        app.typeKey("1", modifierFlags: [.command, .option])
        changeAccount(to: "another-person", in: app)
        create("Another meeting", in: app)
        field.click()
        XCTAssertTrue(app.buttons["label-suggestion-Friends"].waitForExistence(timeout: 5))
        XCTAssertFalse(supper.exists)
    }

    func testEditorKeepsTheRest() {
        let app = launchContacts()
        edit("Dr. Grace Hopper", in: app)
        XCTAssertTrue(text("in winter", in: app).exists, app.debugDescription)
        clickEditorControl(app.buttons["Add Email"], in: app)
        revealEditorControl(app.textFields["email"], in: app)
        type("grace@example.org", into: app.textFields["email"])
        save(in: app)
        // Also its name, which has a title in front.
        select("Dr. Grace Hopper", in: app)
        XCTAssertTrue(app.links["grace@example.org"].waitForExistence(timeout: 5), app.debugDescription)
        XCTAssertTrue(text("in winter", in: app).exists, app.debugDescription)

        edit("Ada Lovelace", in: app)
        screenshot(app, "contact-editor")
    }

    func testStructuredContactSurvivesEdits() {
        let app = launchContacts()
        edit("Ada Lovelace", in: app)
        fillStructuredContact(app)
        // Duplicate values are distinct components. Adding an unused field must not add another.
        let departments = app.textFields.matching(identifier: "department")
        clickEditorControl(app.buttons["Add department"], in: app)
        revealEditorControl(departments.element(boundBy: 2), in: app)
        type("Engines, East", into: departments.element(boundBy: 2))
        clickEditorControl(app.buttons["Add department"], in: app)
        save(in: app)
        select("Ada Lovelace", in: app)
        for value in ["Augusta", "412", "Building B", "Design; Research", "Engines, East"] {
            XCTAssertTrue(text(value, in: app).waitForExistence(timeout: 5), value)
        }
        XCTAssertTrue(app.links["ada@example.org"].exists)

        edit("Ada Lovelace", in: app)
        XCTAssertEqual(app.textFields["middleName"].value as? String, "Augusta")
        XCTAssertEqual(app.textFields["city"].value as? String, "Berlin")
        XCTAssertEqual(app.textFields["poBox"].value as? String, "412")
        XCTAssertEqual(app.textFields["secondLine"].value as? String, "Building B")
        XCTAssertEqual(departments.count, 3)
        XCTAssertEqual(departments.element(boundBy: 0).value as? String, "Design; Research")
        XCTAssertEqual(departments.element(boundBy: 1).value as? String, "Engines, East")
        clickEditorControl(app.buttons.matching(identifier: "removeDepartment").element(boundBy: 0), in: app)
        XCTAssertEqual(departments.count, 2)
        XCTAssertEqual(departments.element(boundBy: 0).value as? String, "Engines, East")
        XCTAssertEqual(departments.element(boundBy: 1).value as? String, "Engines, East")
        save(in: app)
        select("Ada Lovelace", in: app)
        XCTAssertTrue(text("Design; Research", in: app).waitForNonExistence(timeout: 5))
        XCTAssertTrue(text("Engines, East", in: app).waitForExistence(timeout: 5))
        XCTAssertTrue(text("Building B", in: app).exists)
    }

    func testStandaloneAddressPartsAndMiddleNameDraft() {
        let app = launchContacts()
        create("Alex", in: app)
        let boxes = app.textFields.matching(identifier: "poBox")
        let lines = app.textFields.matching(identifier: "secondLine")
        let addAddress = app.buttons["Add Address"]
        clickEditorControl(addAddress, in: app)
        XCTAssertTrue(boxes.firstMatch.waitForExistence(timeout: 5))
        revealEditorControl(boxes.firstMatch, in: app)
        type("314", into: boxes.firstMatch)
        clickEditorControl(addAddress, in: app)
        let secondLine = lines.element(boundBy: 1)
        XCTAssertTrue(secondLine.waitForExistence(timeout: 5))
        revealEditorControl(secondLine, in: app)
        type("West wing", into: secondLine)
        save(in: app)
        // A newly inserted first row can be clipped above the preserved list position.
        type("Alex", into: app.textFields["search"])
        XCTAssertTrue(text("Ada Lovelace", in: app).waitForNonExistence(timeout: 5))
        edit("Alex", in: app)
        XCTAssertEqual(boxes.count, 2)
        XCTAssertEqual(boxes.element(boundBy: 0).value as? String, "314")
        XCTAssertEqual(lines.element(boundBy: 1).value as? String, "West wing")
        titleField(app).click()
        app.typeKey(.tab, modifierFlags: [])
        app.typeText("Sam")
        let middle = app.textFields["middleName"]
        XCTAssertEqual(middle.value as? String, "Sam")
        app.typeKey("q", modifierFlags: .command)
        let question = text("Quit and delete changes?", in: app)
        XCTAssertTrue(question.waitForExistence(timeout: 5))
        app.typeKey(.escape, modifierFlags: [])
        XCTAssertTrue(question.waitForNonExistence(timeout: 5))
        XCTAssertEqual(middle.value as? String, "Sam")
        save(in: app)
        select("Alex", in: app)
        for value in ["Sam", "314", "West wing"] {
            XCTAssertTrue(text(value, in: app).waitForExistence(timeout: 5), value)
        }
    }

    func testChoirOpensByKeyboardAndKeepsItsKind() {
        let app = launchContacts()
        select("Choir", in: app)
        XCTAssertTrue(text("group", in: app).waitForExistence(timeout: 5))
        app.typeKey(.return, modifierFlags: [])
        let kind = app.textFields["contact-value-kind"]
        XCTAssertTrue(kind.waitForExistence(timeout: 5))
        XCTAssertEqual(kind.value as? String, "group")
        let picker = app.popUpButtons["contact-add-field"]
        clickEditorControl(picker, in: app)
        let member = picker.menuItems["Group member"]
        XCTAssertTrue(member.waitForExistence(timeout: 5))
        XCTAssertFalse(picker.menuItems["Contact kind"].exists)
        member.click()
        fillContactField("member", value: "mailto:ada@example.org", in: app)
        addContactField("Group member", key: "member", value: "mailto:zoe@example.org", index: 1, in: app)
        save(in: app)
        select("Choir", in: app)
        XCTAssertTrue(text("mailto:zoe@example.org", in: app).waitForExistence(timeout: 5))
        XCTAssertFalse(app.links["mailto:zoe@example.org"].exists)
        edit("Choir", in: app)
        let members = app.textFields.matching(identifier: "contact-value-member")
        XCTAssertEqual(members.count, 2)
        clickEditorControl(app.buttons.matching(identifier: "contact-remove-member").element(boundBy: 0), in: app)
        XCTAssertEqual(members.count, 1)
        XCTAssertEqual(members.firstMatch.value as? String, "mailto:zoe@example.org")
        revealEditorControl(members.firstMatch, in: app)
        type("mailto:grace@example.org", into: members.firstMatch)
        save(in: app)
        select("Choir", in: app)
        XCTAssertTrue(text("mailto:grace@example.org", in: app).waitForExistence(timeout: 5))
        XCTAssertFalse(text("mailto:ada@example.org", in: app).exists)
        XCTAssertFalse(text("mailto:zoe@example.org", in: app).exists)
        XCTAssertTrue(text("group", in: app).exists)
    }

    func testNewGroupAndLabeledFields() {
        let app = launchContacts()
        create("Orchestra", in: app)
        addContactField("Contact kind", key: "kind", value: "group", in: app)
        addContactField("Website", key: "website", value: "https://example.org/music", in: app)
        pick("Work", from: "contact-label-website", in: app)
        addContactField("Custom date", key: "date", value: "2026-10-12", in: app)
        revealEditorControl(app.textFields["contact-label-date"], in: app)
        type("Founded", into: app.textFields["contact-label-date"])
        addContactField("Social profile", key: "social", value: "orchestra", in: app)
        let saveButton = app.buttons["Save"]
        XCTAssertFalse(saveButton.isEnabled)
        let network = app.textFields["contact-label-social"]
        revealEditorControl(network, in: app)
        type("Mastodon", into: network)
        XCTAssertTrue(saveButton.wait(for: \.isEnabled, toEqual: true, timeout: 5))
        save(in: app)
        select("Orchestra", in: app)
        XCTAssertTrue(app.links["https://example.org/music"].waitForExistence(timeout: 5))
        for value in ["group", "Website (Work)", "Custom date (Founded)", "Social profile (Mastodon)"] {
            XCTAssertTrue(text(value, in: app).exists, value)
        }
        edit("Orchestra", in: app)
        XCTAssertEqual(app.textFields["contact-value-kind"].value as? String, "group")
        XCTAssertEqual(app.textFields["contact-label-date"].value as? String, "Founded")
        XCTAssertEqual(app.textFields["contact-label-social"].value as? String, "Mastodon")
        let website = app.textFields["contact-value-website"]
        clickEditorControl(website, in: app)
        website.typeKey("a", modifierFlags: .command)
        website.typeKey(.delete, modifierFlags: [])
        XCTAssertFalse(saveButton.isEnabled)
        clickEditorControl(app.buttons["contact-remove-website"], in: app)
        XCTAssertTrue(saveButton.wait(for: \.isEnabled, toEqual: true, timeout: 5))
        save(in: app)
        select("Orchestra", in: app)
        XCTAssertTrue(app.links["https://example.org/music"].waitForNonExistence(timeout: 5))
        XCTAssertTrue(text("2026-10-12", in: app).waitForExistence(timeout: 5))
    }

    func testRowsAreRemoved() {
        let app = launchContacts()
        edit("Ada Lovelace", in: app)
        clickEditorControl(app.buttons["Add Phone"], in: app)
        let third = app.textFields.matching(identifier: "phone").element(boundBy: 2)
        revealEditorControl(third, in: app)
        type("+49 30 23125 103", into: third)
        // The last one while the cursor is in it, and then the first one.
        clickEditorControl(app.buttons.matching(identifier: "removePhone").element(boundBy: 2), in: app)
        clickEditorControl(app.buttons.matching(identifier: "removePhone").element(boundBy: 0), in: app)
        XCTAssertEqual(app.textFields.matching(identifier: "phone").count, 1)
        save(in: app)
        select("Ada Lovelace", in: app)
        XCTAssertTrue(app.links["+49 30 23125 102"].waitForExistence(timeout: 5), app.debugDescription)
        XCTAssertTrue(app.links["+49 30 23125 101"].waitForNonExistence(timeout: 5), app.debugDescription)
        XCTAssertFalse(app.links["+49 30 23125 103"].exists)
    }

    /// Somebody else has put the phones of the contact in another order, and added one.
    func testKeptContact() {
        let app = launchDemo()
        changeAccount(to: "kept", in: app)
        app.buttons["Check Again"].click()
        let ada = text("“Ada Lovelace” was not saved", in: app)
        for _ in 0..<10 {
            if ada.waitForExistence(timeout: 2) { break }
            app.typeKey(.escape, modifierFlags: [])
        }
        app.windows.sheets.buttons["Edit"].firstMatch.click()
        XCTAssertTrue(titleField(app).waitForExistence(timeout: 5), app.debugDescription)
        XCTAssertEqual(titleField(app).value as? String, "Ada")
        save(in: app)
        app.typeKey("3", modifierFlags: [.command, .option])
        select("Ada Lovelace", in: app)
        for number in [199, 102, 107] {
            XCTAssertTrue(app.links["+49 30 23125 \(number)"].waitForExistence(timeout: 5), app.debugDescription)
        }
    }

    func testConflict() {
        let app = launchContacts()
        edit("Ada Lovelace", in: app)
        replaceTitle("conflict", in: app)
        type("", into: app.textFields["familyName"])
        app.textFields["familyName"].typeKey(.delete, modifierFlags: [])
        app.buttons["Save"].click()
        waitForProblem(containing: "changed elsewhere", in: app)
        XCTAssertEqual(titleField(app).value as? String, "conflict")
        app.buttons["Discard and Reload"].click()
        XCTAssertTrue(problem(app).waitForNonExistence(timeout: 15), app.debugDescription)
        XCTAssertEqual(titleField(app).value as? String, "Ada")
    }

    func testUnsavedChangeIsEditedAgain() {
        let app = launchContacts()
        create("unconfirmed refused", in: app)
        addContactField("Nickname", key: "nickname", value: "Robin", in: app)
        saveWithoutAnswer(in: app)
        app.buttons["Check Again"].click()
        let edit = app.windows.sheets.buttons["Edit"].firstMatch
        XCTAssertTrue(edit.waitForExistence(timeout: 5), app.debugDescription)
        edit.click()
        waitForProblem(containing: "refused", in: app)
        XCTAssertEqual(titleField(app).value as? String, "unconfirmed refused")
        XCTAssertEqual(app.textFields["contact-value-nickname"].value as? String, "Robin")
        replaceTitle("Rescued", in: app)
        save(in: app)
        XCTAssertTrue(text("Rescued", in: app).waitForExistence(timeout: 5), app.debugDescription)
        select("Rescued", in: app)
        XCTAssertTrue(text("Robin", in: app).waitForExistence(timeout: 5))
        XCTAssertTrue(app.buttons["Check Again"].waitForNonExistence(timeout: 5), app.debugDescription)
    }
}

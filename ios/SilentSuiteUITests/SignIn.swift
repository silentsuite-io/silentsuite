// SPDX-License-Identifier: AGPL-3.0-only
import XCTest

@MainActor
final class SignIn: XCTestCase {
    let app = XCUIApplication()
    var web: XCUIElement { app.webViews.firstMatch }

    override func setUp() {
        super.setUp()
        continueAfterFailure = false
    }

    private func shot(_ name: String) {
        let image = XCTAttachment(screenshot: app.screenshot())
        image.name = name
        image.lifetime = .keepAlways
        add(image)
    }

    private func ready(_ element: XCUIElement, file: StaticString = #filePath, line: UInt = #line) {
        XCTAssertTrue(element.waitForExistence(timeout: 45), file: file, line: line)
    }

    private func login(_ name: String, server: String? = nil, remember: Bool = true) throws {
        app.launch()
        let email = web.textFields.firstMatch
        ready(email)
        // WebKit exposes form controls to accessibility before the loading view has gone.
        XCTAssertTrue(web.staticTexts["Decrypting your workspace..."].waitForNonExistence(timeout: 30))
        XCTAssertTrue(email.wait(for: \.isHittable, toEqual: true, timeout: 30))
        XCTAssertFalse(web.links["Sign up"].exists)
        email.tap()
        email.typeText("internal-qa-ios-\(name)@example.test")
        web.staticTexts["Welcome back"].tap()
        if let server {
            web.descendants(matching: .any).matching(identifier: "Advanced Settings").firstMatch.tap()
            let url = web.textFields.element(boundBy: 1)
            ready(url)
            url.tap()
            url.typeText(server)
            web.staticTexts["Welcome back"].tap()
        } else if remember {
            let keep = web.switches.matching(identifier: "Keep me signed in on this device").firstMatch
            ready(keep)
            if keep.value as? String != "1" {
                keep.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.5)).tap()
            }
            let checked = XCTNSPredicateExpectation(predicate: NSPredicate(format: "value == '1'"), object: keep)
            XCTAssertEqual(XCTWaiter.wait(for: [checked], timeout: 10), .completed)
        }
        let password = web.secureTextFields.firstMatch
        password.tap()
        let fixture = try XCTUnwrap(Bundle(for: SignIn.self).url(forResource: "Fixture", withExtension: "txt"))
        password.typeText(try String(contentsOf: fixture, encoding: .utf8) + "\n")
    }

    private func calendar() {
        ready(web.buttons.matching(identifier: "New event").firstMatch)
    }

    private func verifyStorage() {
        let marker = web.staticTexts.matching(NSPredicate(format: "label BEGINSWITH 'Storage '")).firstMatch
        ready(marker)
        XCTAssertEqual(marker.label, "Storage verified")
    }

    // WebKit can expose aria-haspopup as a pop-up control instead of a button.
    private var userMenu: XCUIElement {
        web.descendants(matching: .any).matching(identifier: "User menu").firstMatch
    }

    private var closeMenu: XCUIElement { web.buttons["Close menu"] }

    private func openMenu() {
        let menu = userMenu
        ready(menu)
        menu.tap()
        ready(closeMenu)
    }

    private func navigate(_ name: String) {
        openMenu()
        follow(name)
        XCTAssertTrue(closeMenu.waitForNonExistence(timeout: 10))
    }

    private func checkMenuLink(_ name: String) {
        openMenu()
        ready(web.links.matching(NSPredicate(format: "label BEGINSWITH %@", name)).firstMatch)
        // The modal hides the workspace from accessibility. Close it before checking disabled controls.
        closeMenu.tap()
        XCTAssertTrue(closeMenu.waitForNonExistence(timeout: 10))
        ready(userMenu)
    }

    private func follow(_ name: String) {
        let link = web.links.matching(NSPredicate(format: "label BEGINSWITH %@", name)).firstMatch
        XCTAssertTrue(link.waitForExistence(timeout: 45), "Expected link " + name)
        link.tap()
    }

    func testHosted() throws {
        hostedStage = "login"
        try login("hosted")
        hostedStage = "calendar"
        calendar()
        shot("Calendar")
        hostedStage = "editor"
        web.buttons.matching(identifier: "New event").firstMatch.tap()
        let title = web.textFields.matching(identifier: "Event title").firstMatch
        ready(title)
        // The editor can open before the first sync has populated its writable calendars.
        hostedStage = "writableCalendar"
        ready(web.buttons["Fixture calendar"])
        hostedStage = "eventEntry"
        title.tap()
        title.typeText("Lunch")
        let done = web.buttons.matching(identifier: "Done").firstMatch
        XCTAssertTrue(done.wait(for: \.isEnabled, toEqual: true, timeout: 15))
        XCTAssertEqual(title.value as? String, "Lunch")
        hostedStage = "saveEvent"
        title.typeText("\n")
        XCTAssertTrue(title.waitForNonExistence(timeout: 15))
        hostedStage = "relaunch"
        app.terminate()
        app.launchArguments = ["-checkStorage"]
        app.launch()
        hostedStage = "storage"
        verifyStorage()
        hostedStage = "restoredCalendar"
        calendar()
    }

    // Run immediately after Hosted with the fixture returning a different principal.
    func testMismatch() {
        app.launch()
        ready(web.staticTexts.matching(NSPredicate(format: "label CONTAINS 'signed in to a different account'")).firstMatch)
        XCTAssertFalse(web.buttons["New event"].exists)
    }

    private func enableSwitch(_ name: String) {
        let toggle = web.switches.matching(identifier: name).firstMatch
        ready(toggle)
        XCTAssertTrue(toggle.wait(for: \.isEnabled, toEqual: true, timeout: 30))
        // WebKit can combine the label and checkbox into one accessibility frame.
        // Tap the label on the left of the row instead of the gap between them.
        let row = (toggle.frame.midY - web.frame.minY) / web.frame.height
        web.coordinate(withNormalizedOffset: CGVector(dx: 0.25, dy: row)).tap()
        let checked = XCTNSPredicateExpectation(predicate: NSPredicate(format: "value == '1'"), object: toggle)
        XCTAssertEqual(XCTWaiter.wait(for: [checked], timeout: 45), .completed)
    }

    private var hostedStage: String?
    private var recoveryStage: String?

    override func record(_ issue: XCTIssue) {
        // The whole screen: taking it from an app that is not running would fail again.
        let screen = XCTAttachment(screenshot: XCUIScreen.main.screenshot())
        screen.name = "Failure"
        screen.lifetime = .keepAlways
        add(screen)
        if let stage = hostedStage ?? recoveryStage {
            let marker = XCTAttachment(string: "")
            marker.name = (hostedStage == nil ? "RecoveryStage-" : "HostedStage-") + stage
            marker.lifetime = .keepAlways
            add(marker)
        }
        super.record(issue)
    }

    func testRecovery() throws {
        recoveryStage = "login"
        try login("hosted")
        recoveryStage = "calendar"
        calendar()
        recoveryStage = "settings"
        navigate("Settings")
        recoveryStage = "experimental"
        follow("Experimental")
        recoveryStage = "offlineSwitch"
        enableSwitch("Keep an offline copy on this device")
        recoveryStage = "offlineReady"
        ready(web.staticTexts.matching(NSPredicate(format: "label BEGINSWITH 'Offline copy ready.'")).firstMatch)
        app.terminate()
        app.launchArguments = ["-offline"]
        app.launch()
        recoveryStage = "offlineLaunch"
        checkMenuLink("Settings")
        let create = web.buttons.matching(identifier: "New event").firstMatch
        recoveryStage = "offlineReadOnly"
        XCTAssertFalse(create.exists && create.isEnabled)
        app.terminate()
        app.launchArguments = ["-simulateTermination"]
        app.launch()
        recoveryStage = "onlineLaunch"
        calendar()
        recoveryStage = "contactsNavigation"
        navigate("Contacts")
        ready(web.staticTexts.matching(identifier: "Contacts").firstMatch)
        recoveryStage = "resume"
        XCUIDevice.shared.press(.home)
        app.activate()
        recoveryStage = "recoveryMarker"
        ready(web.staticTexts["Recovered page"])
        ready(web.staticTexts.matching(identifier: "Contacts").firstMatch)
    }

    func testViews() throws {
        try login("hosted")
        calendar()
        for name in ["Contacts", "Tasks", "Settings"] {
            navigate(name)
            ready(web.staticTexts.matching(identifier: name).firstMatch)
            shot(name)
        }
        XCTAssertFalse(web.links.matching(NSPredicate(format: "label BEGINSWITH 'Subscription'")).firstMatch.exists)
        // Notes is in the navigation for every signed-in account, with no switch to turn on first.
        checkMenuLink("Notes")
        follow("Experimental")
        follow("App lock")
        ready(app.buttons["Turn on app lock"])
        shot("AppLock")
        app.buttons["Done"].tap()
        web.swipeDown()
        XCTAssertFalse(web.switches.matching(identifier: "Enable Notes").firstMatch.exists)
        shot("Experimental")
        navigate("Notes")
        ready(web.staticTexts.matching(identifier: "Notes").firstMatch)
        shot("Notes")
        navigate("Settings")
        follow("Security")
        follow("Delete my account")
        ready(web.staticTexts["Security handoff verified"])
        app.terminate()
        app.launchArguments = ["-appLockEnabled", "YES"]
        app.launch()
        ready(app.buttons["Unlock"])
        XCTAssertFalse(web.exists)
    }

    private func expectLogin() {
        ready(web.textFields.firstMatch)
        XCTAssertTrue(web.staticTexts["Decrypting your workspace..."].waitForNonExistence(timeout: 30))
        XCTAssertTrue(web.textFields.firstMatch.wait(for: \.isHittable, toEqual: true, timeout: 30))
        XCTAssertFalse(web.links["Sign up"].exists)
    }

    func testProduction() {
        app.launch()
        expectLogin()
        shot("Login")
        let email = web.textFields.firstMatch
        email.tap()
        let keyboard = app.keyboards.firstMatch
        XCTAssertTrue(keyboard.waitForExistence(timeout: 10))
        XCTAssertTrue(email.isHittable)
        XCTAssertLessThanOrEqual(email.frame.maxY, keyboard.frame.minY)
        shot("Keyboard")
    }

    func testTemporary() throws {
        try login("hosted", remember: false)
        calendar()
        app.terminate()
        app.launch()
        expectLogin()
    }

    func testUnavailable() throws {
        try denied("Can't check your subscription right now")
    }

    func testIncomplete() throws {
        try denied("Your account isn't finished")
    }

    private func denied(_ message: String) throws {
        try login("hosted")
        ready(web.staticTexts[message])
        ready(web.buttons["Check again"])
        XCTAssertFalse(web.links["Finish in browser"].exists)
        XCTAssertFalse(web.buttons["New event"].exists)
    }

    func testReadOnly() throws {
        try login("hosted")
        ready(web.staticTexts.matching(NSPredicate(format: "label CONTAINS 'Your data is safe and read-only.'")).firstMatch)
        checkMenuLink("Settings")
        let create = web.buttons.matching(identifier: "New event").firstMatch
        XCTAssertFalse(create.exists && create.isEnabled)
        XCTAssertFalse(web.links["Reactivate"].exists)
        XCTAssertFalse(web.links["Subscribe"].exists)
        navigate("Settings")
        follow("Security")
        ready(web.links["Delete my account"])
    }

    func testCustom() throws {
        try login("custom", server: "https://server.ss-fixture.test:8445")
        calendar()
        app.terminate()
        app.launch()
        calendar()
        navigate("Settings")
        follow("Security")
        ready(web.descendants(matching: .any).matching(identifier: "Sign out of this device").firstMatch)
        XCTAssertFalse(web.links["Delete my account"].exists)
        openMenu()
        let logout = web.descendants(matching: .any).matching(identifier: "Sign out").firstMatch
        ready(logout)
        logout.tap()
        expectLogin()
        app.terminate()
        app.launch()
        expectLogin()
    }

    func testOrigin() {
        app.launchArguments = ["-checkOrigin"]
        app.launch()
        XCTAssertTrue(web.staticTexts["Origin verified"].waitForExistence(timeout: 90))
    }
}

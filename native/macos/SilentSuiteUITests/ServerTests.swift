// SPDX-License-Identifier: AGPL-3.0-only
import XCTest

/// Signs in to the repo's own sync server, which test/run.mjs starts. Another client, with the web
/// app's library, made the account and the event "First". It adds "Second" once this app has read
/// the calendar. At the end test/run.mjs looks for this app's changes with that client.
///
/// Xcode runs the tests in the order of their names, so each one finds what the one before it left.
final class ServerTests: AppTestCase {
    private func setting(_ name: String) throws -> String {
        guard let value = ProcessInfo.processInfo.environment["SS_FIXTURE_\(name)"] else {
            throw XCTSkip("Run test/run.mjs, which starts the server")
        }
        return value
    }

    private func signIn(_ app: XCUIApplication) throws {
        let username = app.textFields["username"]
        XCTAssertTrue(username.waitForExistence(timeout: 30), app.debugDescription)
        app.descendants(matching: .any)["Own server"].firstMatch.click()
        type(try setting("SERVER"), into: app.textFields["server"])
        type(try setting("USER"), into: username)
        type(try setting("PASSWORD"), into: app.secureTextFields["password"])
        app.buttons["Sign In"].click()
    }

    func testStartWithoutConnection() throws {
        _ = try setting("SERVER")
        let app = launch()
        try signIn(app)
        XCTAssertTrue(event("Changed", in: app).waitForExistence(timeout: 30), app.debugDescription)

        // Nothing listens there, so no request gets through.
        app.terminate()
        app.launchEnvironment["HTTPS_PROXY"] = "http://127.0.0.1:9"
        app.launch()
        XCTAssertTrue(event("Changed", in: app).waitForExistence(timeout: 30), app.debugDescription)
        create("Picnic", in: app)
        saveWithoutAnswer(in: app)
        app.terminate()
        app.launch()
        XCTAssertTrue(event("Picnic", in: app).waitForExistence(timeout: 30), app.debugDescription)
        XCTAssertTrue(app.buttons["Check Again"].waitForExistence(timeout: 5), app.debugDescription)
        screenshot(app, "server-offline")

        // It is sent without being asked for. At the end test/run.mjs looks whether it is there once.
        app.terminate()
        app.launchEnvironment["HTTPS_PROXY"] = nil
        app.launch()
        XCTAssertTrue(event("Picnic", in: app).waitForExistence(timeout: 30), app.debugDescription)
        XCTAssertTrue(app.buttons["Check Again"].waitForNonExistence(timeout: 60), app.debugDescription)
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
        app.descendants(matching: .any)["Own server"].firstMatch.click()
        type(server, into: app.textFields["server"])
        type(user, into: username)
        type("not-the-password", into: app.secureTextFields["password"])
        app.buttons["Sign In"].click()
        waitForProblem(containing: "Wrong email", in: app)

        type(password, into: app.secureTextFields["password"])
        app.buttons["Sign In"].click()
        XCTAssertTrue(event("First", in: app).waitForExistence(timeout: 30), app.debugDescription)
        XCTAssertTrue(app.checkBoxes["Fixture calendar"].exists, app.debugDescription)

        // Nobody asks for this sync. The core looks for changes every 30 seconds.
        XCTAssertTrue(event("Second", in: app).waitForExistence(timeout: 90), app.debugDescription)

        create("Third", in: app)
        app.buttons["Save"].click()
        XCTAssertTrue(titleField(app).waitForNonExistence(timeout: 30), app.debugDescription)
        XCTAssertTrue(event("Third", in: app).waitForExistence(timeout: 30), app.debugDescription)

        event("First", in: app).click()
        XCTAssertTrue(titleField(app).waitForExistence(timeout: 5), app.debugDescription)
        XCTAssertEqual(titleField(app).value as? String, "First")
        replaceTitle("Changed", in: app)
        app.buttons["Save"].click()
        XCTAssertTrue(titleField(app).waitForNonExistence(timeout: 30), app.debugDescription)
        XCTAssertTrue(event("Changed", in: app).waitForExistence(timeout: 30), app.debugDescription)

        event("Second", in: app).click()
        XCTAssertTrue(titleField(app).waitForExistence(timeout: 5), app.debugDescription)
        app.buttons["Delete"].firstMatch.click()
        choose("Delete Event", in: app)
        XCTAssertTrue(event("Second", in: app).waitForNonExistence(timeout: 30), app.debugDescription)
        screenshot(app, "server-month")

        // The keychain has the session.
        app.terminate()
        app.launch()
        XCTAssertTrue(event("Changed", in: app).waitForExistence(timeout: 30), app.debugDescription)
        signOut(app)
        XCTAssertTrue(username.waitForExistence(timeout: 10), app.debugDescription)
        XCTAssertFalse(event("Changed", in: app).exists)

        app.terminate()
        app.launch()
        XCTAssertTrue(username.waitForExistence(timeout: 30), app.debugDescription)
        app.descendants(matching: .any)["Own server"].firstMatch.click()
        type(server, into: app.textFields["server"])
        type(user, into: username)
        type(password, into: app.secureTextFields["password"])
        app.descendants(matching: .any)["Keep me signed in"].firstMatch.click()
        app.typeKey(.return, modifierFlags: [])
        XCTAssertTrue(event("Changed", in: app).waitForExistence(timeout: 30), app.debugDescription)

        app.terminate()
        app.launch()
        XCTAssertTrue(username.waitForExistence(timeout: 30), app.debugDescription)
    }
}

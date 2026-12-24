// SPDX-License-Identifier: AGPL-3.0-only
import XCTest

/// Signs in to the repo's own sync server, which test/run.mjs starts. Another client, with the web
/// app's library, made the account and the event "First". It adds "Second" once this app has read
/// the calendar. At the end test/run.mjs looks for this app's changes with that client.
final class ServerTests: AppTestCase {
    func testSignInAndSync() throws {
        let settings = ProcessInfo.processInfo.environment
        guard let server = settings["SS_FIXTURE_SERVER"], let user = settings["SS_FIXTURE_USER"],
              let password = settings["SS_FIXTURE_PASSWORD"] else {
            throw XCTSkip("Run test/run.mjs, which starts the server")
        }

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

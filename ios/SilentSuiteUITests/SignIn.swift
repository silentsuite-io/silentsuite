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
        if name == "hosted" { shot("Login") }
        if let server {
            web.descendants(matching: .any).matching(identifier: "Advanced Settings").firstMatch.tap()
            let url = web.textFields.element(boundBy: 1)
            ready(url)
            url.tap()
            url.typeText(server)
        } else if remember {
            web.descendants(matching: .any).matching(identifier: "Keep me signed in on this device").firstMatch.tap()
        }
        email.tap()
        email.typeText("internal-qa-ios-\(name)@example.test")
        let password = web.secureTextFields.firstMatch
        password.tap()
        let fixture = try XCTUnwrap(Bundle(for: SignIn.self).url(forResource: "Fixture", withExtension: "txt"))
        password.typeText(try String(contentsOf: fixture, encoding: .utf8) + "\n")
    }

    private func calendar() {
        ready(web.buttons.matching(identifier: "New event").firstMatch)
    }

    func testHosted() throws {
        try login("hosted")
        calendar()
        shot("Calendar")
        web.buttons.matching(identifier: "New event").firstMatch.tap()
        let title = web.textFields.matching(identifier: "Event title").firstMatch
        ready(title)
        title.tap()
        title.typeText("Lunch")
        web.buttons.matching(identifier: "Done").firstMatch.tap()
        XCTAssertTrue(title.waitForNonExistence(timeout: 15))
        ready(web.links.matching(identifier: "Contacts").firstMatch)
        web.links.matching(identifier: "Contacts").firstMatch.tap()
        ready(web.staticTexts.matching(identifier: "Contacts").firstMatch)
        app.terminate()
        app.launchArguments = ["-checkStorage"]
        app.launch()
        calendar()
        ready(web.staticTexts.matching(identifier: "Storage verified").firstMatch)
    }

    func testCustom() throws {
        try login("custom", server: "https://server.ss-fixture.test:8445")
        calendar()
        app.terminate()
        app.launch()
        calendar()
    }

    func testOrigin() {
        app.launchArguments = ["-checkOrigin"]
        app.launch()
        ready(web.staticTexts.matching(identifier: "Origin verified").firstMatch)
    }
}

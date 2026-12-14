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
        if name == "hosted" { shot("Login") }
        email.tap()
        email.typeText("internal-qa-ios-\(name)@example.test")
        web.staticTexts["Welcome back"].tap()
        if let server {
            web.descendants(matching: .any).matching(identifier: "Advanced Settings").firstMatch.tap()
            let url = web.textFields.element(boundBy: 1)
            ready(url)
            url.tap()
            url.typeText(server)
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

    func testHosted() throws {
        app.launchArguments = ["-checkSave"]
        try login("hosted")
        calendar()
        verifyStorage()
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
        verifyStorage()
        calendar()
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

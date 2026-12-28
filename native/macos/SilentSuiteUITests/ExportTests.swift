// SPDX-License-Identifier: AGPL-3.0-only
import XCTest

final class ExportTests: AppTestCase {
    private func openExport(in app: XCUIApplication) {
        app.typeKey(",", modifierFlags: .command)
        XCTAssertTrue(app.buttons["Export"].waitForExistence(timeout: 5))
        app.buttons["Export"].click()
        XCTAssertTrue(app.buttons["export-notes"].waitForExistence(timeout: 10))
        // Keep the archive button fully in view, including on the shorter test display.
        app.buttons["export-calendar"].scroll(byDeltaX: 0, deltaY: -120)
    }

    func testListAndArchiveSavePanelsCanBeCancelled() {
        let app = launchDemo()
        openExport(in: app)
        pick("Work", from: "export-list-calendar", in: app)
        let sheet = app.sheets.firstMatch
        for button in ["export-calendar", "export-notes", "Export All Data (.zip)"] {
            app.buttons[button].click()
            XCTAssertTrue(sheet.waitForExistence(timeout: 15), app.debugDescription)
            app.typeKey(.escape, modifierFlags: [])
            XCTAssertTrue(sheet.waitForNonExistence(timeout: 5))
            XCTAssertFalse(app.staticTexts["export-result"].exists)
        }
    }

    func testArchiveSaveSurvivesSwitchingApps() {
        let app = launchDemo()
        openExport(in: app)
        app.buttons["Export All Data (.zip)"].click()
        XCUIApplication(bundleIdentifier: "com.apple.finder").activate()
        let sheet = app.windows["main"].sheets.firstMatch
        XCTAssertTrue(sheet.waitForExistence(timeout: 15), app.debugDescription)
        app.activate()
        app.typeKey(.escape, modifierFlags: [])
        XCTAssertTrue(sheet.waitForNonExistence(timeout: 5))
    }

    func testSaveAllDataWithNativePanel() throws {
        let app = launchDemo()
        openExport(in: app)
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: false)
        defer { try? FileManager.default.removeItem(at: directory) }
        app.buttons["Export All Data (.zip)"].click()
        let sheet = app.sheets.firstMatch
        XCTAssertTrue(sheet.waitForExistence(timeout: 15))
        app.typeKey("g", modifierFlags: [.command, .shift])
        app.typeText(directory.path + "/")
        app.typeKey(.return, modifierFlags: [])
        // Only save into the fresh directory. Never accept a replace prompt.
        let location = sheet.descendants(matching: .any).matching(NSPredicate(
            format: "value == %@ OR title == %@", directory.lastPathComponent, directory.lastPathComponent)).firstMatch
        XCTAssertTrue(location.waitForExistence(timeout: 5))
        sheet.buttons["Save"].firstMatch.click()
        XCTAssertTrue(sheet.waitForNonExistence(timeout: 5))
        XCTAssertTrue(app.staticTexts["export-result"].waitForExistence(timeout: 5))
        let data = try Data(contentsOf: directory.appendingPathComponent("silentsuite-export.zip"))
        XCTAssertTrue(data.starts(with: [0x50, 0x4b, 3, 4]))
        for suffix in ["calendar.ics", "tasks.ics", "contacts.vcf", ".md"] {
            XCTAssertNotNil(data.range(of: Data(suffix.utf8)), suffix)
        }
    }

    func testOfflineNotesDoNotProduceAPartialArchive() {
        let app = launchDemo()
        changeAccount(to: "offline", in: app)
        openExport(in: app)
        app.buttons["Export All Data (.zip)"].click()
        XCTAssertTrue(app.staticTexts["export-result"].waitForExistence(timeout: 10))
        XCTAssertTrue(text("Export failed. Check the connection and save location, sync, then try again.", in: app).exists)
        XCTAssertFalse(app.sheets.firstMatch.exists)
    }
}

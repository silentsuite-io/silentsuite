// SPDX-License-Identifier: AGPL-3.0-only
import XCTest

final class ExportTests: AppTestCase {
    func testExportNamePreservesArabicVerseMarks() throws {
        for name in ["آية \u{06DD} ١.md", "\u{0600}٢"] {
            XCTAssertEqual(try ExportName.checkedName(name), name)
        }
        for name in ["a\u{0007}b", "a\u{0080}b", "../file", "a／b", "a\\b", "a:b", "."] {
            XCTAssertThrowsError(try ExportName.checkedName(name))
        }
    }

    private func openExport(in app: XCUIApplication) {
        app.typeKey(",", modifierFlags: .command)
        XCTAssertTrue(app.buttons["Export"].waitForExistence(timeout: 5))
        app.buttons["Export"].click()
        XCTAssertTrue(app.buttons["export-notes"].waitForExistence(timeout: 10))
        // Keep the archive button fully in view, including on the shorter test display.
        app.buttons["export-calendar"].scroll(byDeltaX: 0, deltaY: -120)
    }

    func testConnectedCalendarDoesNotBlockExport() {
        let app = launchDemo()
        changeAccount(to: "connected", in: app)
        XCTAssertTrue(app.checkBoxes["provider-visibility"].waitForExistence(timeout: 5))
        openExport(in: app)
        XCTAssertTrue(app.buttons["Export All Data (.zip)"].isEnabled)
        pick("Work", from: "export-list-calendar", in: app)
        XCTAssertTrue(app.buttons["export-calendar"].isEnabled)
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

    private func saveArchive(_ button: String, named name: String, in app: XCUIApplication) throws -> (Data, [String]) {
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: false,
                                                attributes: [.posixPermissions: 0o700])
        defer { try? FileManager.default.removeItem(at: directory) }
        XCTAssertTrue(app.buttons[button].wait(for: \.isEnabled, toEqual: true, timeout: 5))
        app.buttons[button].click()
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
        let archive = directory.appendingPathComponent(name)
        let data = try Data(contentsOf: archive)
        XCTAssertTrue(data.starts(with: [0x50, 0x4b, 3, 4]))

        // Read actual entry names, without extracting anything from the archive.
        let listing = Process()
        let pipe = Pipe()
        listing.executableURL = URL(fileURLWithPath: "/usr/bin/unzip")
        listing.arguments = ["-Z1", archive.path]
        listing.standardOutput = pipe
        try listing.run()
        let output = pipe.fileHandleForReading.readDataToEndOfFile()
        listing.waitUntilExit()
        XCTAssertEqual(listing.terminationStatus, 0)
        let entries = String(decoding: output, as: UTF8.self).split(separator: "\n").map(String.init)
        XCTAssertEqual(entries.count, Set(entries).count)
        return (data, entries)
    }

    private func addEmptyNotebook(_ name: String = "Scratch", in app: XCUIApplication) {
        app.buttons["Notes"].click()
        XCTAssertTrue(noteRow("Planning", in: app).waitForExistence(timeout: 5))
        app.buttons["Add notebook"].click()
        let field = app.textFields["list-name"]
        XCTAssertTrue(field.waitForExistence(timeout: 5))
        field.typeText(name)
        app.typeKey(.return, modifierFlags: [])
        XCTAssertTrue(app.buttons[name].firstMatch.waitForExistence(timeout: 5))
    }

    func testSaveAllDataWithNativePanel() throws {
        let app = launchDemo()
        addEmptyNotebook(in: app)
        openExport(in: app)
        // The area selection must not restrict Export All.
        pick("Work", from: "export-list-notes", in: app)
        let (data, entries) = try saveArchive("Export All Data (.zip)", named: "silentsuite-export.zip", in: app)
        XCTAssertEqual(entries.filter { !$0.contains("/") }.sorted(),
                       ["silentsuite-calendar.ics", "silentsuite-contacts.vcf", "silentsuite-tasks.ics"])
        XCTAssertTrue(entries.contains("silentsuite-notes/Scratch/"))
        XCTAssertTrue(entries.contains("silentsuite-notes/Work/Planning.md"))
        XCTAssertTrue(entries.contains("silentsuite-notes/Personal Notes/Lisbon in December.md"))
        let notes = entries.filter { $0.hasSuffix(".md") }
        XCTAssertEqual(notes.count, 6)
        XCTAssertTrue(notes.allSatisfy {
            $0.hasPrefix("silentsuite-notes/") && $0.split(separator: "/").count == 3
        })
        for suffix in ["calendar.ics", "tasks.ics", "contacts.vcf", ".md"] {
            XCTAssertNotNil(data.range(of: Data(suffix.utf8)), suffix)
        }
    }

    func testAllNotebooksAtArchiveRoot() throws {
        let app = launchDemo()
        openExport(in: app)
        let (_, entries) = try saveArchive("export-notes", named: "silentsuite-notes.zip", in: app)
        XCTAssertTrue(entries.contains("Work/Planning.md"))
        XCTAssertTrue(entries.contains("Personal Notes/Empty page.md"))
        XCTAssertEqual(entries.filter { $0.hasSuffix(".md") }.count, 6)
        XCTAssertTrue(entries.allSatisfy { $0.hasPrefix("Work/") || $0.hasPrefix("Personal Notes/") })
    }

    func testSingleNotebookUsesItsSuggestedName() throws {
        let app = launchDemo()
        openExport(in: app)
        pick("Work", from: "export-list-notes", in: app)
        let (_, entries) = try saveArchive("export-notes", named: "silentsuite-notes-work.zip", in: app)
        XCTAssertTrue(entries.contains("Work/Planning.md"))
        XCTAssertEqual(entries.filter { $0.hasSuffix(".md") }.count, 2)
        XCTAssertTrue(entries.allSatisfy { $0.hasPrefix("Work/") })
    }

    func testEmptyNotebookIsOnlyExportedAlongsideOtherNotebooks() throws {
        let app = launchDemo()
        // The user-facing slash must not create another level inside the ZIP.
        addEmptyNotebook("Scratch/Books", in: app)
        openExport(in: app)
        pick("Scratch/Books", from: "export-list-notes", in: app)
        XCTAssertFalse(app.buttons["export-notes"].isEnabled)
        pick("All notebooks", from: "export-list-notes", in: app)
        let (_, entries) = try saveArchive("export-notes", named: "silentsuite-notes.zip", in: app)
        XCTAssertTrue(entries.contains("Scratch_Books/"))
        XCTAssertFalse(entries.contains { $0.hasPrefix("Scratch/") })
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

// SPDX-License-Identifier: AGPL-3.0-only
import Foundation

enum ExportArchive {
    // Even the suggested panel name must be one component, never a path.
    static func checkedName(_ name: String) throws -> String {
        let normalized = name.precomposedStringWithCompatibilityMapping
        let forbidden = CharacterSet.controlCharacters.union(CharacterSet(charactersIn: "/\\:"))
        guard !normalized.isEmpty, normalized == normalized.trimmingCharacters(in: .whitespacesAndNewlines),
              !normalized.hasPrefix("."), !normalized.hasSuffix("."),
              normalized.rangeOfCharacter(from: forbidden) == nil else {
            throw CocoaError(.fileWriteInvalidFileName)
        }
        return name
    }

    static func make(_ notes: ExportData, alongside rootFiles: [ExportFile]) async throws -> Data {
        let manager = FileManager.default
        func directory(_ url: URL) throws {
            try manager.createDirectory(at: url, withIntermediateDirectories: false, attributes: [.posixPermissions: 0o700])
        }
        func write(_ file: ExportFile, in folder: URL) throws {
            try Task.checkCancellation()
            let url = folder.appendingPathComponent(try checkedName(file.name))
            // Fail on collisions even on case-insensitive filesystems.
            try Data(file.bytes).write(to: url, options: .withoutOverwriting)
        }

        try Task.checkCancellation()
        let staging = manager.temporaryDirectory.appendingPathComponent(UUID().uuidString, isDirectory: true)
        try directory(staging)
        defer { try? manager.removeItem(at: staging) }
        let root = staging.appendingPathComponent("contents", isDirectory: true)
        try directory(root)
        for file in rootFiles {
            guard file.folder == nil else { throw CocoaError(.fileWriteInvalidFileName) }
            try write(file, in: root)
        }
        var parent = root
        if !rootFiles.isEmpty && !notes.folders.isEmpty {
            parent = root.appendingPathComponent("silentsuite-notes", isDirectory: true)
            try directory(parent)
        }
        var notebooks: [String: URL] = [:]
        for name in notes.folders {
            try Task.checkCancellation()
            guard notebooks[name] == nil else { throw CocoaError(.fileWriteFileExists) }
            let folder = parent.appendingPathComponent(try checkedName(name), isDirectory: true)
            try directory(folder)
            notebooks[name] = folder
        }
        for file in notes.files {
            guard let name = file.folder, let folder = notebooks[name] else {
                throw CocoaError(.fileWriteInvalidFileName)
            }
            try write(file, in: folder)
        }

        // Archive the contents, including empty directories, without a staging directory prefix.
        // No notebook name or note title is passed as a command argument.
        try Task.checkCancellation()
        let output = staging.appendingPathComponent("export.zip")
        let zip = Process()
        zip.executableURL = URL(fileURLWithPath: "/usr/bin/zip")
        zip.currentDirectoryURL = root
        zip.environment = ["LANG": "en_US.UTF-8", "COPYFILE_DISABLE": "1"]
        // -MM makes an unreadable input fail the export instead of silently omitting it.
        zip.arguments = ["-q", "-X", "-MM", "-r", output.path, "."]
        zip.standardError = FileHandle.nullDevice
        zip.standardOutput = FileHandle.nullDevice
        try zip.run()
        defer {
            if zip.isRunning {
                zip.terminate()
                zip.waitUntilExit()
            }
        }
        while zip.isRunning { try await Task.sleep(for: .milliseconds(50)) }
        try Task.checkCancellation()
        guard zip.terminationStatus == 0 else { throw CocoaError(.fileWriteUnknown) }
        let archive = try Data(contentsOf: output)
        guard archive.starts(with: [0x50, 0x4b, 3, 4]) else { throw CocoaError(.fileReadCorruptFile) }
        return archive
    }
}

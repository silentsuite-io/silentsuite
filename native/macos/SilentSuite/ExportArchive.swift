// SPDX-License-Identifier: AGPL-3.0-only
import Foundation

enum ExportArchive {
    // Foundation makes a temporary ZIP when coordinating a directory for upload.
    // Nothing is sent. The coordinated file is valid only inside the accessor.
    static func make(_ files: [ExportFile]) async throws -> Data {
        let manager = FileManager.default
        let folder = manager.temporaryDirectory.appendingPathComponent(UUID().uuidString, isDirectory: true)
        try manager.createDirectory(at: folder, withIntermediateDirectories: false, attributes: [.posixPermissions: 0o700])
        defer { try? manager.removeItem(at: folder) }
        for file in files {
            try Task.checkCancellation()
            guard !file.name.isEmpty, file.name != ".", file.name != "..",
                  !file.name.contains("/"), !file.name.contains("\\"), !file.name.contains("\0") else {
                throw CocoaError(.fileWriteInvalidFileName)
            }
            // Fail on collisions even on case-insensitive filesystems.
            try Data(file.bytes).write(to: folder.appendingPathComponent(file.name), options: .withoutOverwriting)
        }
        try Task.checkCancellation()
        var error: NSError?
        var archive: Data?
        NSFileCoordinator().coordinate(readingItemAt: folder, options: .forUploading, error: &error) { url in
            archive = try? Data(contentsOf: url)
        }
        if let error { throw error }
        guard let archive, archive.starts(with: [0x50, 0x4b, 3, 4]) else { throw CocoaError(.fileReadCorruptFile) }
        return archive
    }
}

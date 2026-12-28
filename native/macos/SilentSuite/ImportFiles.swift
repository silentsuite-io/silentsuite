// SPDX-License-Identifier: AGPL-3.0-only
import Foundation
import Darwin

/// Only these values cross from the file reader to the account. Never store a path.
struct PickedFile: Sendable {
    let name: String
    let bytes: Data
    let modified: Int64?

    enum Problem: Error { case size, unreadable }

    static func read(_ urls: [URL], extensions: [String]) async throws -> [PickedFile] {
        guard !urls.isEmpty, urls.count <= 10_000 else { throw Problem.size }
        var remaining = 64 * 1024 * 1024
        var files: [PickedFile] = []
        for url in urls {
            try Task.checkCancellation()
            let ext = url.pathExtension.lowercased()
            guard url.isFileURL, extensions.contains(ext) else { throw Problem.unreadable }
            let limit = ext == "md" ? 512 * 1024 : (ext == "vcf" ? 50 : 10) * 1024 * 1024
            let file = try readOne(url, limit: min(limit, remaining))
            remaining -= file.bytes.count
            files.append(file)
        }
        return files
    }

    private static func readOne(_ url: URL, limit: Int) throws -> PickedFile {
        let scoped = url.startAccessingSecurityScopedResource()
        defer { if scoped { url.stopAccessingSecurityScopedResource() } }
        // Check the open descriptor, including for a file replaced after the panel closed.
        let fd = url.withUnsafeFileSystemRepresentation { path in
            guard let path else { return Int32(-1) }
            return Darwin.open(path, O_RDONLY | O_CLOEXEC | O_NOFOLLOW | O_NONBLOCK)
        }
        guard fd >= 0 else { throw Problem.unreadable }
        let handle = FileHandle(fileDescriptor: fd, closeOnDealloc: true)
        defer { try? handle.close() }
        var info = stat()
        var volume = statfs()
        guard fstat(fd, &info) == 0, (info.st_mode & mode_t(S_IFMT)) == mode_t(S_IFREG),
              fstatfs(fd, &volume) == 0, volume.f_flags & UInt32(MNT_LOCAL) != 0 else {
            throw Problem.unreadable
        }
        guard info.st_size >= 0, info.st_size <= limit else { throw Problem.size }
        var bytes = Data()
        while let chunk = try handle.read(upToCount: min(256 * 1024, limit - bytes.count + 1)), !chunk.isEmpty {
            try Task.checkCancellation()
            bytes.append(chunk)
            guard bytes.count <= limit else { throw Problem.size }
        }
        let time = info.st_mtimespec
        guard bytes.count == info.st_size, fstat(fd, &info) == 0, bytes.count == info.st_size,
              time.tv_sec == info.st_mtimespec.tv_sec, time.tv_nsec == info.st_mtimespec.tv_nsec else {
            throw Problem.unreadable
        }
        let (seconds, overflow) = Int64(time.tv_sec).multipliedReportingOverflow(by: 1000)
        let (millis, tooLarge) = seconds.addingReportingOverflow(Int64(time.tv_nsec / 1_000_000))
        return PickedFile(name: url.lastPathComponent, bytes: bytes, modified: overflow || tooLarge ? nil : millis)
    }
}

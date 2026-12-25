// SPDX-License-Identifier: AGPL-3.0-only
import AppKit

enum DataFolder {
    /// This user's folder for the core. Two cores in one folder could spend the same session, so a
    /// second copy of the app has the first one show its window, and ends.
    ///
    /// The folder and the item in the keychain are named after the bundle identifier. Until the first
    /// release that ends in ".test", so that a release never opens the data of a test build.
    static func claim() throws -> URL {
        let folder = URL.applicationSupportDirectory.appending(path: Bundle.main.bundleIdentifier!)
        try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
        // Never closed: the lock lasts until the app ends, also after a crash.
        let lock = open(folder.appending(path: "lock").path(percentEncoded: false),
                        O_CREAT | O_RDWR | O_EXLOCK | O_NONBLOCK | O_CLOEXEC, 0o600)
        if lock < 0 && errno == EWOULDBLOCK {
            DistributedNotificationCenter.default().postNotificationName(
                .secondCopy, object: nil, userInfo: nil, deliverImmediately: true)
            NSRunningApplication.runningApplications(withBundleIdentifier: Bundle.main.bundleIdentifier!)
                .first { $0 != .current }?.activate()
            exit(0)
        }
        guard lock >= 0 else { throw CocoaError(.fileWriteUnknown) }
        return folder
    }
}

extension Notification.Name {
    /// From a second copy to the first one, whose window may be hidden.
    static let secondCopy = Self(Bundle.main.bundleIdentifier! + ".second-copy")
}

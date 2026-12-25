// SPDX-License-Identifier: AGPL-3.0-only
import AppKit

/// What this build is. The project file says it, and packing adds the commit and its day.
enum AppInfo {
    static let name = text("CFBundleName")
    /// Under the logo where the user signs in. Empty in a release.
    static let hint = text("SilentSuiteHint")

    @MainActor static func showAbout() {
        let build = [text("SilentSuiteCommit"), text("SilentSuiteDate")].filter { !$0.isEmpty }
        // macOS puts it in brackets behind the version, and leaves the brackets out if it is empty.
        NSApp.orderFrontStandardAboutPanel(options: [.version: build.joined(separator: ", ")])
    }

    private static func text(_ key: String) -> String {
        Bundle.main.object(forInfoDictionaryKey: key) as? String ?? ""
    }
}

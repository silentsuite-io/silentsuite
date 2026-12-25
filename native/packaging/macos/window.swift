// SPDX-License-Identifier: AGPL-3.0-only
// Waits until the program with this path shows a window, and ends the program.
import AppKit

let path = URL(filePath: CommandLine.arguments[1]).resolvingSymlinksInPath()
for _ in 0..<60 {
    let app = NSWorkspace.shared.runningApplications.first {
        $0.executableURL?.resolvingSymlinksInPath() == path
    }
    let windows = CGWindowListCopyWindowInfo(.optionOnScreenOnly, kCGNullWindowID) as? [[CFString: Any]] ?? []
    // Layer 0 has the ordinary windows.
    let isShown = windows.contains {
        $0[kCGWindowOwnerPID] as? pid_t == app?.processIdentifier && $0[kCGWindowLayer] as? Int == 0
    }
    if let app, isShown {
        app.forceTerminate()
        exit(0)
    }
    RunLoop.main.run(until: .now + 1)
}
print("No window")
exit(1)

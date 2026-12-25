// SPDX-License-Identifier: AGPL-3.0-only
import AppKit

extension NSAlert {
    /// For questions in the middle of a task, which SwiftUI's alerts cannot ask. Gives the button.
    func ask(over window: NSWindow? = nil) async -> NSButton? {
        // Nobody would know what the question is about without the window.
        AppDelegate.current?.showWindow()
        let window = window ?? NSApp.mainWindow
        let answer: NSApplication.ModalResponse
        if let window {
            answer = await beginSheetModal(for: window)
            // Makes room for what comes next.
            self.window.orderOut(nil)
        } else {
            answer = runModal()
        }
        let index = answer.rawValue - NSApplication.ModalResponse.alertFirstButtonReturn.rawValue
        return buttons.indices.contains(index) ? buttons[index] : nil
    }

    static func say(_ what: String, _ text: String = "", over window: NSWindow? = nil) async {
        let alert = NSAlert()
        alert.messageText = what
        alert.informativeText = text
        _ = await alert.ask(over: window)
    }
}

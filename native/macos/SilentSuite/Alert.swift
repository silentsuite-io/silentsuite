// SPDX-License-Identifier: AGPL-3.0-only
import AppKit

extension NSAlert {
    /// For questions in the middle of a task, which SwiftUI's alerts cannot ask. Gives the button.
    func ask() async -> NSButton? {
        let answer: NSApplication.ModalResponse
        if let window = NSApp.mainWindow {
            answer = await beginSheetModal(for: window)
            // Makes room for what comes next.
            self.window.orderOut(nil)
        } else {
            answer = runModal()
        }
        let index = answer.rawValue - NSApplication.ModalResponse.alertFirstButtonReturn.rawValue
        return buttons.indices.contains(index) ? buttons[index] : nil
    }

    static func say(_ what: String, _ text: String) async {
        let alert = NSAlert()
        alert.messageText = what
        alert.informativeText = text
        _ = await alert.ask()
    }
}

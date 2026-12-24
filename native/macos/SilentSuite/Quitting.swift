// SPDX-License-Identifier: AGPL-3.0-only
import AppKit
import SwiftUI

/// Asks before quitting loses changes: the core keeps those without an answer only until the app
/// ends. Closing the only window quits as well.
@MainActor
final class AppDelegate: NSObject, NSApplicationDelegate {
    var model: AppModel?
    var state: WindowState?
    private var guardian: CloseGuard?
    private weak var window: NSWindow?
    private var mayQuit = false

    func applicationShouldTerminate(_ sender: NSApplication) -> NSApplication.TerminateReply {
        guard !mayQuit, let model, let state, state.editorHasChanges || !model.unconfirmed.isEmpty else {
            return .terminateNow
        }
        if !state.isAskingToQuit {
            Task { await askToQuit(waiting: model.unconfirmed.count, state) }
        }
        return .terminateCancel
    }

    private func askToQuit(waiting: Int, _ state: WindowState) async {
        state.isAskingToQuit = true
        let alert = NSAlert()
        alert.messageText = String(localized: "Quit and delete changes?")
        if waiting > 0 {
            alert.informativeText = String(localized: "Changes the server has not confirmed: \(waiting)")
        }
        let quit = alert.addButton(withTitle: String(localized: "Quit"))
        quit.hasDestructiveAction = true
        quit.keyEquivalent = ""
        alert.addButton(withTitle: String(localized: "Cancel")).keyEquivalent = "\u{1b}"
        // On top of the editor if that is open.
        var top = window
        while let sheet = top?.attachedSheet { top = sheet }
        let chosen = await alert.ask(over: top)
        state.isAskingToQuit = false
        if chosen == quit {
            mayQuit = true
            NSApp.terminate(nil)
            mayQuit = false
        }
    }

    /// Has the window ask as well, while it is still there.
    func watch(_ window: NSWindow) {
        self.window = window
        // SwiftUI sets its own delegate when it has put the window together.
        DispatchQueue.main.async {
            guard !(window.delegate is CloseGuard) else { return }
            let guardian = CloseGuard(instead: window.delegate)
            self.guardian = guardian
            window.delegate = guardian
        }
    }
}

/// Stands before SwiftUI's delegate of the window, which gets everything else.
private final class CloseGuard: NSObject, NSWindowDelegate {
    private nonisolated(unsafe) weak var original: (any NSWindowDelegate)?

    init(instead original: (any NSWindowDelegate)?) {
        self.original = original
    }

    func windowShouldClose(_ sender: NSWindow) -> Bool {
        NSApp.terminate(nil)
        return false
    }

    override func responds(to selector: Selector!) -> Bool {
        super.responds(to: selector) || original?.responds(to: selector) == true
    }

    override func forwardingTarget(for selector: Selector!) -> Any? { original }
}

/// Finds the window a view is in.
struct WindowReader: NSViewRepresentable {
    let found: @MainActor (NSWindow) -> Void

    func makeNSView(context: Context) -> NSView {
        let view = Reader()
        view.found = found
        return view
    }

    func updateNSView(_ view: NSView, context: Context) {}

    private final class Reader: NSView {
        var found: (@MainActor (NSWindow) -> Void)?

        override func viewDidMoveToWindow() {
            super.viewDidMoveToWindow()
            if let window { found?(window) }
        }
    }
}

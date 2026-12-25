// SPDX-License-Identifier: AGPL-3.0-only
import AppKit
import SwiftUI

/// Asks before quitting loses changes: text in the editor, and changes that wait for the server but
/// could not be stored on this Mac. Closing the only window quits as well.
///
/// The Quit command comes to `quit()`. While a sheet such as the editor is open, macOS itself refuses
/// to quit when the Dock or a logout asks for it, so nothing is lost then either. The editor must not
/// allow that before the user has answered: it was closed even if the user chose Cancel.
@MainActor
final class AppDelegate: NSObject, NSApplicationDelegate {
    var model: AppModel?
    var state: WindowState?
    private var guardian: CloseGuard?
    private weak var window: NSWindow?
    private var mayQuit = false

    func quit() {
        guard let model, let state, hasChanges else { return quitNow() }
        if !state.isAskingToQuit {
            Task { await askToQuit(waiting: model.lostByQuitting, state) }
        }
    }

    func applicationShouldTerminate(_ sender: NSApplication) -> NSApplication.TerminateReply {
        if mayQuit || !hasChanges { return .terminateNow }
        quit()
        return .terminateCancel
    }

    private var hasChanges: Bool {
        state?.editorHasChanges == true || state?.changing.isEmpty == false || (model?.lostByQuitting ?? 0) > 0
    }

    /// The window and what is open over it, from the bottom to the top.
    private var windows: [NSWindow] {
        guard let window else { return [] }
        return Array(sequence(first: window) { $0.attachedSheet })
    }

    private func quitNow() {
        for sheet in windows { sheet.preventsApplicationTerminationWhenModal = false }
        mayQuit = true
        NSApp.terminate(nil)
        mayQuit = false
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
        let chosen = await alert.ask(over: windows.last)
        state.isAskingToQuit = false
        if chosen == quit { quitNow() }
    }

    /// Has the window ask as well, while it is still there.
    func watch(_ window: NSWindow) {
        self.window = window
        // SwiftUI sets its own delegate when it has put the window together.
        DispatchQueue.main.async {
            guard !(window.delegate is CloseGuard) else { return }
            let guardian = CloseGuard(instead: window.delegate) { [weak self] in self?.quit() }
            self.guardian = guardian
            window.delegate = guardian
        }
    }
}

/// Stands before SwiftUI's delegate of the window, which gets everything else.
private final class CloseGuard: NSObject, NSWindowDelegate {
    private nonisolated(unsafe) weak var original: (any NSWindowDelegate)?
    private let close: @MainActor () -> Void

    init(instead original: (any NSWindowDelegate)?, close: @escaping @MainActor () -> Void) {
        self.original = original
        self.close = close
    }

    func windowShouldClose(_ sender: NSWindow) -> Bool {
        close()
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

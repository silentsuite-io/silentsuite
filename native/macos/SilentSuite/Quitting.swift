// SPDX-License-Identifier: AGPL-3.0-only
import AppKit
import SwiftUI
import UserNotifications

/// Asks before quitting loses changes: text in the editor, and changes that wait for the server but
/// could not be stored on this Mac. Closing the only window quits as well, but while reminders are on
/// it only hides the window. An inline note stays alive in that hidden window, unlike a sheet
/// which prevents the window from closing.
///
/// The Quit command comes to `quit()`. While a sheet such as the editor is open, macOS itself refuses
/// to quit when the Dock or a logout asks for it, so nothing is lost then either. The editor must not
/// allow that before the user has answered: it was closed even if the user chose Cancel.
@MainActor
final class AppDelegate: NSObject, NSApplicationDelegate {
    private(set) static weak var current: AppDelegate?
    var model: AppModel?
    var state: WindowState?
    private var guardian: CloseGuard?
    private weak var window: NSWindow?
    private var mayQuit = false
    var openWindow: () -> Void = {}

    func applicationWillFinishLaunching(_ notification: Notification) {
        Self.current = self
        // Later, the click on a notification that started the app would be lost.
        let center = UNUserNotificationCenter.current()
        center.delegate = self
        let snooze = UNNotificationAction(identifier: "snooze", title: String(localized: "Snooze"), options: [])
        center.setNotificationCategories([
            UNNotificationCategory(identifier: "reminder", actions: [snooze], intentIdentifiers: [], options: [])
        ])
    }

    /// If the window was hidden at the end, macOS starts the app without one.
    func applicationDidFinishLaunching(_ notification: Notification) {
        if NSApp.windows.isEmpty { openWindow() }
        DistributedNotificationCenter.default().addObserver(
            self, selector: #selector(secondCopyStarted), name: .secondCopy, object: nil,
            suspensionBehavior: .deliverImmediately)
    }

    @objc private func secondCopyStarted() {
        showWindow()
        NSApp.activate()
    }

    func applicationDidBecomeActive(_ notification: Notification) {
        model?.refreshAccessNotices()
        // The user may come back from System Settings.
        guard let reminders = model?.reminders else { return }
        reminders.readLoginItem()
        Task { await reminders.showDue() }
    }

    /// A click in the Dock, or opening the app again.
    func applicationShouldHandleReopen(_ sender: NSApplication, hasVisibleWindows: Bool) -> Bool {
        guard let window, !window.isVisible, !window.isMiniaturized else { return true }
        showWindow()
        return false
    }

    /// The settings are a window as well. They may be the last one while the main one is hidden.
    func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool { model == nil }

    func showWindow() {
        guard let window, !window.isVisible else { return }
        // Command-H, or the yellow button.
        NSApp.unhideWithoutActivation()
        if window.isMiniaturized { window.deminiaturize(nil) }
        if let state { state.today = state.display.today }
        // The settings stay in front, with the keys.
        if let settings = NSApp.windows.first(where: { $0 != window && $0.isVisible && $0.canBecomeMain }) {
            return window.order(.below, relativeTo: settings.windowNumber)
        }
        window.makeKeyAndOrderFront(nil)
        // Also if another app is in front.
        window.orderFrontRegardless()
    }

    private func close() {
        guard state?.navigationBlocked != true, model?.importID == nil, state?.activeNote?.moving != true else { return }
        guard model?.reminders.areShown == true else { return quit() }
        if windows.count == 1 { window?.orderOut(nil) }
    }

    fileprivate func open(_ target: EditorTarget, in area: WindowArea) {
        showWindow()
        NSApp.activate()
        // Nothing comes over what is open. If the click started the app, nobody is signed in yet.
        guard let model, let state, model.username != nil, !model.isLocked, windows.count == 1,
              !state.navigationBlocked, state.editor == nil, state.firstImport == nil, !state.isSigningInAgain,
              model.offlineCopyTarget == nil, model.importID == nil else { return }
        state.area = area
        state.editor = target
    }

    func quit() {
        guard state?.navigationBlocked != true, model?.offlineCopyTarget == nil, model?.importID == nil, state?.activeNote?.moving != true else { return }
        guard let model, let state, hasChanges else { return quitNow() }
        if let note = state.activeNote, note.changed || note.busy {
            guard !state.isAskingToQuit else { return }
            state.isAskingToQuit = true
            Task {
                await note.flush()
                state.isAskingToQuit = false
                // Leave the editor open for recovery on failure or further typing.
                guard state.activeNote === note else { return }
                if note.busy || note.changed {
                    showWindow()
                    return
                }
                quit()
            }
        } else if !state.isAskingToQuit {
            Task { await askToQuit(waiting: model.lostByQuitting, state) }
        }
    }

    func applicationShouldTerminate(_ sender: NSApplication) -> NSApplication.TerminateReply {
        if state?.navigationBlocked == true || model?.offlineCopyTarget != nil || model?.importID != nil { return .terminateCancel }
        if mayQuit || !hasChanges { return .terminateNow }
        quit()
        return .terminateCancel
    }

    private var hasChanges: Bool {
        state?.listEditing.busy == true || state?.listEditing.field != nil ||
        state?.activeNote?.changed == true || state?.activeNote?.busy == true ||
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
        window.titlebarSeparatorStyle = .none
        window.backgroundColor = NSColor(Look.background)
        // SwiftUI sets its own delegate when it has put the window together.
        DispatchQueue.main.async {
            guard !(window.delegate is CloseGuard) else { return }
            // Window restoration takes precedence over defaultSize between UI tests.
            if CommandLine.arguments.contains("--demo") {
                let width: CGFloat = CommandLine.arguments.contains("--narrow-window") ? 768 : 1280
                window.setContentSize(NSSize(width: width, height: 828))
                // A restored origin can leave the enlarged demo window partly off screen.
                window.center()
            }
            let guardian = CloseGuard(instead: window.delegate) { [weak self] in self?.close() }
            self.guardian = guardian
            window.delegate = guardian
        }
    }
}

extension AppDelegate: UNUserNotificationCenterDelegate {
    /// Without this macOS shows nothing while the app is in front.
    nonisolated func userNotificationCenter(
        _ center: UNUserNotificationCenter, willPresent notification: UNNotification,
        withCompletionHandler show: @escaping (UNNotificationPresentationOptions) -> Void
    ) {
        show([.banner, .list, .sound])
    }

    nonisolated func userNotificationCenter(
        _ center: UNUserNotificationCenter, didReceive response: UNNotificationResponse,
        withCompletionHandler done: @escaping () -> Void
    ) {
        let request = response.notification.request
        if response.actionIdentifier == "snooze" {
            let (id, title, body) = (request.identifier, request.content.title, request.content.body)
            let info = request.content.userInfo as? [String: String] ?? [:]
            Task { @MainActor in model?.reminders.snooze(id: id, title: title, body: body, info: info) }
            done()
            return
        }
        guard response.actionIdentifier == UNNotificationDefaultActionIdentifier else { done(); return }
        let clicked = request.content.userInfo
        let (event, task) = (clicked["event"] as? String, clicked["task"] as? String)
        Task { @MainActor in
            if let event { open(.existing(occurrenceID: event), in: .calendar) }
            if let task { open(.task(id: task), in: .tasks) }
        }
        done()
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

// SPDX-License-Identifier: AGPL-3.0-only
import SwiftUI

@main
struct SilentSuiteApp: App {
    @NSApplicationDelegateAdaptor private var delegate: AppDelegate
    @State private var model = try? AppModel()
    @State private var state = WindowState()

    init() {
        // What macOS draws itself in the app has the accent of the asset catalogue, and not the colour
        // that the user chose for the system.
        UserDefaults.standard.set(-2, forKey: "AppleAccentColor")
    }

    var body: some Scene {
        Window(AppInfo.name, id: "main") {
            Group {
                if let model {
                    RootView(model: model, state: state)
                        .background(WindowReader { window in
                            delegate.model = model
                            delegate.state = state
                            model.showWindow = { [weak delegate] in delegate?.showWindow() }
                            delegate.watch(window)
                        })
                } else {
                    EmptyPage(.triangleAlert, "\(AppInfo.name) Could Not Start")
                }
            }
            .environment(\.locale, state.language.locale)
            .looksLikeTheWeb()
            .frame(minWidth: 768, minHeight: 480)
        }
        // The buttons of the window have a strip of 28 points in the colour of the page to themselves.
        .windowStyle(.hiddenTitleBar)
        .defaultSize(width: 1280, height: 828)
        .commands {
            if let model {
                MenuCommands(model: model, state: state, delegate: delegate)
            }
        }
        Settings {
            if let model { SettingsView(reminders: model.reminders).environment(\.locale, state.language.locale).looksLikeTheWeb() }
        }
    }
}

private struct RootView: View {
    let model: AppModel
    @Bindable var state: WindowState

    var body: some View {
        Group {
            switch model.session {
            case nil:
                if model.failed {
                    EmptyPage(.triangleAlert, "\(AppInfo.name) Could Not Start")
                } else {
                    StartView()
                }
            case .opening:
                StartView()
            case .signedOut:
                SignInView(model: model, state: state, selectTheme: { state.choose($0, model.settings) })
            case .signedIn, .ended:
                // A list-preference retry must not unmount an editor or an unacknowledged receipt.
                if model.listChoices.ready || model.listChoices.failed || model.hasEnded || model.isLocked ||
                    state.editor != nil || state.securitySheet != nil || state.changingBirthdays || state.changingNoteLinks {
                    CalendarWindow(model: model, state: state)
                        .disabled(model.offlineCopyTarget != nil || state.contentBlocked)
                        .allowsHitTesting(model.offlineCopyTarget == nil && !state.contentBlocked)
                } else {
                    StartView()
                }
            }
        }
        .onChange(of: model.display, initial: true) { _, display in
            let followingToday = state.isToday(state.date)
            state.display = display
            model.reminders.display = display
            state.today = display.today
            if followingToday { state.date = state.today }
        }
        .onChange(of: model.isLocked) { _, locked in
            if locked {
                state.linkedContact = nil
                state.linkedNote = nil
            }
        }
        .onChange(of: model.account) { previous, _ in
            guard previous != nil else { return }
            state.firstImport = nil
            state.importSelection = nil
            state.listConfirmation = nil
            state.settingsTopic = nil
            state.listEditing = ListEditing()
            state.activeNote?.invalidate()
            state.activeNote = nil
            state.editor = nil
            state.editorHasChanges = false
            state.linkedContact = nil
            state.linkedNote = nil
            state.search = ""
            state.resetNotebookFilter()
        }
        .onAppear {
            // Install the monitor before the first Tab, even when no button has focus yet.
            _ = KeyUse.shared
            model.start()
        }
        .background {
            // It is as wide as the window when it appears.
            GeometryReader { window in
                Color.clear.onAppear { state.readChoices(model.settings, width: window.size.width) }
            }
        }
    }
}

/// Until the stored session is read.
private struct StartView: View {
    @State private var isPale = false

    var body: some View {
        VStack(spacing: 0) {
            Logo(size: 44).frame(width: 48, height: 48).padding(.bottom, 16)
            BrandName(isHosted: false).padding(.bottom, 8)
            HStack(spacing: 8) {
                Circle().fill(Look.primary).frame(width: 6, height: 6).opacity(isPale ? 0.5 : 1)
                    .animation(.easeInOut(duration: 1).repeatForever(), value: isPale)
                Text("Decrypting your workspace...").line(.xs).foregroundStyle(Look.muted)
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .onAppear { isPale = true }
    }
}

private extension View {
    /// The font, the colours and the buttons for whatever does not choose its own.
    func looksLikeTheWeb() -> some View {
        inter(.sm)
            .foregroundStyle(Look.foreground, Look.muted, Look.muted)
            .tint(Look.primaryStrong)
            .buttonStyle(WebButton())
            .focusEffectDisabled()
            .background(Look.background)
    }
}

private struct MenuCommands: Commands {
    let model: AppModel
    @Bindable var state: WindowState
    let delegate: AppDelegate
    @Environment(\.openWindow) private var openWindow

    var body: some Commands {
        let _ = delegate.openWindow = { openWindow(id: "main") }
        // While the editor is open these stay off: Command-Left moves the cursor in its fields.
        let isOff = state.navigationBlocked || model.username == nil || state.firstImport != nil || state.editor != nil || state.isSigningInAgain ||
            model.offlineCopyTarget != nil || model.importID != nil

        CommandGroup(replacing: .appInfo) {
            Button("About \(AppInfo.name)") { AppInfo.showAbout() }
        }
        CommandGroup(replacing: .appSettings) {
            Button(state.language.string("Settings") + "…") {
                delegate.showWindow()
                state.area = .settings
                state.settingsTopic = .account
            }
            .keyboardShortcut(",")
            .disabled(isOff)
            SettingsLink { Text(state.language.string("Reminders") + "…") }
                .keyboardShortcut(",", modifiers: [.command, .option])
                .disabled(state.registering || state.planningBusy || state.sendingInvitation || state.changingBirthdays ||
                          state.changingNoteLinks || state.securitySheet != nil || state.deletingKeptChanges ||
                          model.importID != nil || state.firstImport != nil)
        }
        CommandGroup(replacing: .appTermination) {
            Button("Quit \(AppInfo.name)") { delegate.quit() }
                .keyboardShortcut("q")
                .disabled(state.navigationBlocked || model.importID != nil || model.offlineCopyTarget != nil)
        }
        CommandGroup(replacing: .newItem) {
            Button { state.createNew(model) } label: { Text(state.area.newTitle ?? (state.area == .notes ? "New Note" : "New Event")) }
                .keyboardShortcut("n")
                .disabled(isOff || !state.canCreateNew(model))
        }
        CommandGroup(after: .textEditing) {
            Button("Find") { state.searchRequests += 1 }
                .keyboardShortcut("f")
                .disabled(isOff || (state.area == .admin || state.area == .settings))
        }
        CommandGroup(after: .toolbar) {
            Button(state.isCollapsed ? "Show Sidebar" : "Hide Sidebar") { state.toggleSidebar(model.settings) }
                .keyboardShortcut("s", modifiers: [.command, .control])
                .disabled(isOff)
            Group {
                areaItem(.calendar, "1")
                areaItem(.tasks, "2")
                areaItem(.contacts, "3")
                Divider()
            }
            .disabled(isOff)
            Group {
                modeItem(.month, "1")
                modeItem(.week, "2")
                modeItem(.agenda, "3")
                Divider()
                Button(state.language.string("Today")) { state.date = state.display.today }
                    .keyboardShortcut("t")
                Button("Previous") { state.move(by: -1) }
                    .keyboardShortcut(.leftArrow)
                Button("Next") { state.move(by: 1) }
                    .keyboardShortcut(.rightArrow)
                Divider()
            }
            .disabled(isOff || state.area != .calendar)
        }
        CommandMenu(state.language.string("Account")) {
            if let username = model.username {
                Text(username)
            }
            Button("Sync Now") { Task { try? await model.client.syncNow() } }
                .keyboardShortcut("r")
                .disabled(isOff)
            Divider()
            Button("Sign Out") { Task { await state.signOut(model) } }
                .disabled(isOff)
        }
    }

    private func areaItem(_ area: WindowArea, _ key: KeyEquivalent) -> some View {
        Toggle(isOn: Binding(get: { state.area == area }, set: { _ in state.area = area })) {
            Text(verbatim: state.language.string(area.title))
        }
        .keyboardShortcut(key, modifiers: [.command, .option])
    }

    private func modeItem(_ mode: CalendarMode, _ key: KeyEquivalent) -> some View {
        Toggle(isOn: Binding(get: { state.mode == mode }, set: { _ in state.mode = mode })) {
            Text(verbatim: state.language.string(mode.title))
        }
        .keyboardShortcut(key)
    }
}

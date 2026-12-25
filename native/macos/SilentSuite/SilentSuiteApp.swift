// SPDX-License-Identifier: AGPL-3.0-only
import SwiftUI

@main
struct SilentSuiteApp: App {
    @NSApplicationDelegateAdaptor private var delegate: AppDelegate
    @State private var model = try? AppModel()
    @State private var state = WindowState()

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
                    ContentUnavailableView("\(AppInfo.name) Could Not Start", systemImage: "exclamationmark.triangle")
                }
            }
            .frame(minWidth: 720, minHeight: 480)
        }
        .defaultSize(width: 1100, height: 720)
        // Otherwise macOS starts the app without its window if that was hidden at the end.
        .defaultLaunchBehavior(.presented)
        .restorationBehavior(.disabled)
        .commands {
            if let model {
                MenuCommands(model: model, state: state, delegate: delegate)
            }
        }
        Settings {
            if let model { SettingsView(reminders: model.reminders) }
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
                    ContentUnavailableView("\(AppInfo.name) Could Not Start", systemImage: "exclamationmark.triangle")
                } else {
                    ProgressView()
                }
            case .opening:
                ProgressView()
            case .signedOut:
                SignInView(client: model.client)
            case .signedIn, .ended:
                CalendarWindow(model: model, state: state)
            }
        }
        .onAppear { model.start() }
    }
}

private struct MenuCommands: Commands {
    let model: AppModel
    @Bindable var state: WindowState
    let delegate: AppDelegate

    var body: some Commands {
        // While the editor is open these stay off: Command-Left moves the cursor in its fields.
        let isOff = model.username == nil || state.editor != nil || state.isSigningInAgain

        CommandGroup(replacing: .appInfo) {
            Button("About \(AppInfo.name)") { AppInfo.showAbout() }
        }
        CommandGroup(replacing: .appTermination) {
            Button("Quit \(AppInfo.name)") { delegate.quit() }
                .keyboardShortcut("q")
        }
        CommandGroup(replacing: .newItem) {
            Button { state.createNew() } label: { Text(state.area.newTitle) }
                .keyboardShortcut("n")
                .disabled(isOff || !state.canCreateNew(model))
        }
        CommandGroup(after: .textEditing) {
            Button("Find") { state.searchRequests += 1 }
                .keyboardShortcut("f")
                .disabled(isOff || state.area == .calendar)
        }
        CommandGroup(after: .toolbar) {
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
                Button("Today") { state.date = .now }
                    .keyboardShortcut("t")
                Button("Previous") { state.move(by: -1) }
                    .keyboardShortcut(.leftArrow)
                Button("Next") { state.move(by: 1) }
                    .keyboardShortcut(.rightArrow)
                Divider()
            }
            .disabled(isOff || state.area != .calendar)
        }
        CommandMenu("Account") {
            if let username = model.username {
                Text(username)
            }
            Button("Sync Now") { Task { try? await model.client.syncNow() } }
                .keyboardShortcut("r")
                .disabled(isOff)
            Divider()
            Button("Sign Out") { Task { await state.signOut(model.client) } }
                .disabled(isOff)
        }
    }

    private func areaItem(_ area: WindowArea, _ key: KeyEquivalent) -> some View {
        Toggle(isOn: Binding(get: { state.area == area }, set: { _ in state.area = area })) {
            Text(area.title)
        }
        .keyboardShortcut(key, modifiers: [.command, .option])
    }

    private func modeItem(_ mode: CalendarMode, _ key: KeyEquivalent) -> some View {
        Toggle(isOn: Binding(get: { state.mode == mode }, set: { _ in state.mode = mode })) {
            Text(mode.title)
        }
        .keyboardShortcut(key)
    }
}

// SPDX-License-Identifier: AGPL-3.0-only
import SwiftUI

/// What the user can choose. All of it is about reminders.
struct SettingsView: View {
    @Bindable var reminders: Reminders
    @Environment(\.openURL) private var openURL

    private static let notifications = URL(
        string: "x-apple.systempreferences:com.apple.Notifications-Settings.extension")!

    var body: some View {
        Form {
            Section {
                Toggle(isOn: Binding(get: { reminders.isOn }, set: { turn(on: $0) })) {
                    Text("Reminders")
                    Text("Keeps running when the window is closed.")
                }
                .accessibilityIdentifier("reminders")
                .disabled(!reminders.canBeOn)
                if reminders.isOn && reminders.isBlocked {
                    LabeledContent("Notifications are off for this app.") {
                        Button("Open System Settings") { openURL(Self.notifications) }
                    }
                }
            }
            Section {
                Toggle("Show titles", isOn: $reminders.showsTitles)
                    .accessibilityIdentifier("showTitles")
                Toggle("Start at login", isOn: Binding(get: { reminders.startsAtLogin },
                                                       set: { reminders.setStartsAtLogin($0) }))
                    .accessibilityIdentifier("startAtLogin")
            }
            .disabled(!reminders.isOn)
        }
        .formStyle(.grouped)
        .frame(width: 420)
        .fixedSize()
        .onAppear { reminders.readLoginItem() }
    }

    private func turn(on: Bool) {
        if on { return reminders.turnOn() }
        let settings = NSApp.keyWindow
        reminders.turnOff()
        // A hidden main window has come back, over this one.
        settings?.makeKeyAndOrderFront(nil)
    }
}

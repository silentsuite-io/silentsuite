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
                Toggle(isOn: Binding(get: { reminders.isOn },
                                     set: { if $0 { reminders.turnOn() } else { reminders.turnOff() } })) {
                    VStack(alignment: .leading) {
                        Text("Reminders")
                        Text("Keeps running when the window is closed.").foregroundStyle(Look.muted)
                    }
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
        .toggleStyle(WebCheckbox(box: 20))
        .formStyle(.grouped)
        .scrollContentBackground(.hidden)
        .frame(width: 420)
        .fixedSize()
        .onAppear { reminders.readLoginItem() }
    }
}

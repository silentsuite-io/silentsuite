// SPDX-License-Identifier: AGPL-3.0-only
import SwiftUI

struct PreferencesForm: View {
    let model: AppModel
    let topic: SettingsTopic
    @State private var zones: [String] = []
    @State private var showZones = false
    @State private var search = ""
    private var preferences: AccountPreferences { model.preferences }

    private var needsRecovery: Bool {
        preferences.problem != nil || !preferences.reachedServer || preferences.needsRefresh
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 16) {
            if let value = preferences.value {
                Group {
                    if topic == .region {
                        choice("Time format", "timeFormat", value.timeFormat,
                               ("12h", "12-hour", "7:00 PM"), ("24h", "24-hour", "19:00"))
                        field("Date format") {
                            Picker("Date format", selection: setting("dateFormat", value.dateFormat)) {
                                Text("System locale").tag("system")
                                ForEach(["DD/MM/YYYY", "MM/DD/YYYY", "DD.MM.YYYY", "YYYY/MM/DD", "YYYY-MM-DD"],
                                        id: \.self) { Text($0).tag($0) }
                            }
                            .modifier(PreferenceMenu(identifier: "date-format", title:
                                value.dateFormat == "system" ? Text("System locale") : Text(verbatim: value.dateFormat)))
                        }
                        field("Default timezone") {
                            Button {
                                search = ""
                                showZones = true
                            } label: {
                                PreferenceLabel(title: Text(zoneName(value.defaultTimezone)))
                                    .contentShape(.rect)
                                    .focusMark()
                            }
                            .buttonStyle(Bare())
                            .accessibilityLabel("Default timezone")
                            .accessibilityValue(Text(zoneName(value.defaultTimezone)))
                            .accessibilityIdentifier("default-zone")
                            .popover(isPresented: $showZones) { zonePicker }
                        }
                    } else {
                        choice("First day of week", "firstDayOfWeek", value.firstDayOfWeek,
                               ("monday", "Monday", ""), ("sunday", "Sunday", ""))
                        field("Visible calendar day") {
                            HStack(spacing: 8) {
                                hours("Start", key: "dayStartHour", value: value.dayStartHour, range: 0..<value.dayEndHour)
                                hours("End", key: "dayEndHour", value: value.dayEndHour, range: (value.dayStartHour + 1)..<25)
                            }
                            .disabled(!preferences.reachedServer)
                            Text("Choose 00:00–24:00 to show the full day.").paragraph(.xs).foregroundStyle(Look.muted)
                        }
                        field("Default reminder for new events") {
                            Picker("Default reminder for new events", selection: setting("defaultReminder", value.defaultReminder)) {
                                ReminderOptions.timed
                            }
                            .modifier(PreferenceMenu(identifier: "default-reminder",
                                                     title: ReminderOptions.title(value.defaultReminder)))
                        }
                    }
                }
                .disabled(preferences.busy || model.hasEnded || model.isLocked)
            } else if preferences.busy {
                ProgressView().controlSize(.small).accessibilityLabel("Loading preferences")
            }
            if let problem = preferences.problem {
                Text(problem).paragraph(.xs).foregroundStyle(Look.dangerText)
            }
            if let status = preferences.status {
                Text(status).line(.xs, .medium).foregroundStyle(Look.primaryText)
            }
            if topic == .region || needsRecovery {
                syncPanel
            }
        }
        .task {
            guard topic == .region else { return }
            do { zones = try await model.client.timeZones() } catch { zones = [] }
        }
    }

    private var syncPanel: some View {
        VStack(alignment: .leading, spacing: 12) {
            VStack(alignment: .leading, spacing: 4) {
                Text("Account preference sync").line(.xs, .medium)
                if preferences.canSend(model) {
                    Text("Save your account preferences to your encrypted vault so your other SilentSuite sessions can use them. Notification sound stays local to this device.")
                        .paragraph(.xs).foregroundStyle(Look.muted)
                } else {
                    Text("Changes stay on this Mac.").paragraph(.xs).foregroundStyle(Look.muted)
                }
                if !preferences.reachedServer && !preferences.busy {
                    Text("Couldn’t load the latest preferences from the server.").paragraph(.xs).foregroundStyle(Look.muted)
                }
            }
            HStack {
                if preferences.canSend(model) {
                    Button("Sync account preferences") { preferences.send(model) }
                        .buttonStyle(WebButton())
                        .accessibilityIdentifier("send-settings")
                        .disabled(preferences.value?.unsent != true || preferences.needsRefresh)
                }
                if needsRecovery {
                    Button("Refresh") { preferences.read(model) }
                        .buttonStyle(WebButton(kind: .quiet))
                }
                if preferences.busy && preferences.value != nil { ProgressView().controlSize(.small) }
            }
            .disabled(preferences.busy || model.hasEnded || model.isLocked)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(13)
        .panel(Look.surface, radius: 6)
    }

    private func setting(_ key: String, _ value: String) -> Binding<String> {
        Binding(get: { value }, set: { preferences.change(key, $0, model: model) })
    }

    private func field(_ label: LocalizedStringResource, spacing: CGFloat = 8, @ViewBuilder _ content: () -> some View) -> some View {
        VStack(alignment: .leading, spacing: spacing) {
            Text(label).line(.xs).foregroundStyle(Look.muted)
            content()
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    private func hours(_ title: LocalizedStringResource, key: String, value: UInt32, range: Range<UInt32>) -> some View {
        field(title, spacing: 4) {
            Picker(String(localized: title), selection: setting(key, String(value))) {
                ForEach(range, id: \.self) { hour in Text(String(format: "%02d:00", hour)).tag(String(hour)) }
            }
            .modifier(PreferenceMenu(identifier: key, title: Text(String(format: "%02d:00", value))))
        }
    }

    private typealias Option = (key: String, name: LocalizedStringResource, example: String)

    private func choice(_ label: LocalizedStringResource, _ key: String, _ selected: String,
                        _ first: Option, _ second: Option) -> some View {
        field(label) {
            HStack(spacing: 8) {
                option(first, selected == first.key, key)
                option(second, selected == second.key, key)
            }
        }
    }

    private func option(_ option: Option, _ chosen: Bool, _ key: String) -> some View {
        Button {
            if !chosen { preferences.change(key, option.key, model: model) }
        } label: {
            HStack(spacing: 8) {
                Text(option.name).line(.sm, .medium)
                if !option.example.isEmpty { Text(option.example).line(.xs).opacity(0.9) }
            }
            .frame(maxWidth: .infinity, minHeight: 38)
            .foregroundStyle(chosen ? Color.white : Look.foreground)
            .panel(chosen ? Look.primaryStrong : Look.surface, line: chosen ? Look.primaryStrong : Look.border, radius: 6)
            .contentShape(.rect)
            .focusMark()
        }
        .buttonStyle(Bare())
        .accessibilityLabel(Text(option.name))
        .accessibilityAddTraits(chosen ? .isSelected : [])
    }

    private func zoneName(_ zone: String) -> String {
        let name = (zone == "system" ? deviceZone() : zone).replacingOccurrences(of: "_", with: " ")
        return zone == "system" ? String(localized: "System default (\(name))") : name
    }

    private var zonePicker: some View {
        VStack {
            TextField("Search time zones", text: $search)
            if zones.isEmpty { Text("Time zones unavailable.").foregroundStyle(Look.muted) }
            List((["system"] + zones).filter { search.isEmpty || zoneName($0).localizedCaseInsensitiveContains(search) },
                 id: \.self) { zone in
                Button(zoneName(zone)) {
                    showZones = false
                    preferences.change("defaultTimezone", zone, model: model)
                }
                .buttonStyle(.plain)
            }
        }
        .padding(12)
        .frame(width: 320, height: 360)
    }
}

private struct PreferenceLabel: View {
    let title: Text

    var body: some View {
        HStack {
            title.line(.sm)
            Spacer()
            Icon(.chevronDown, 14)
        }
        .foregroundStyle(Look.foreground)
        .padding(.leading, 17)
        .padding(.trailing, 6)
        .frame(height: 37)
        .panel(Look.surface, radius: 6)
    }
}

private struct PreferenceMenu: ViewModifier {
    let identifier: String
    let title: Text
    @FocusState private var focused: Bool
    @Environment(\.isEnabled) private var enabled

    func body(content: Content) -> some View {
        // Keep the full-width native popup for clicks, keyboard navigation and VoiceOver.
        // Only its closed appearance is shared with the timezone button.
        content
            .labelsHidden()
            .pickerStyle(.menu)
            .controlSize(.large)
            .focused($focused)
            .frame(maxWidth: .infinity, minHeight: 37)
            .clipShape(.rect(cornerRadius: 6))
            .overlay {
                PreferenceLabel(title: title)
                    .allowsHitTesting(false)
                    .accessibilityHidden(true)
            }
            .focusMark(focused: focused)
            .compositingGroup()
            .opacity(enabled ? 1 : 0.5)
            .accessibilityIdentifier(identifier)
    }
}

@MainActor
enum ReminderOptions {
    private static let options: [Choice<String>] = [
        Choice(value: "none", title: "None"),
        Choice(value: "5", title: "5 minutes before"),
        Choice(value: "15", title: "15 minutes before"),
        Choice(value: "30", title: "30 minutes before"),
        Choice(value: "60", title: "1 hour before"),
        Choice(value: "1440", title: "1 day before"),
    ]

    static func title(_ value: String) -> Text {
        guard let option = options.first(where: { $0.value == value }) else { return Text(verbatim: value) }
        return Text(option.title)
    }

    static var timed: some View {
        ForEach(options) { option in Text(option.title).tag(option.value) }
    }
}

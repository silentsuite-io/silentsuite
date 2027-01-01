// SPDX-License-Identifier: AGPL-3.0-only
import SwiftUI

struct SettingsDetail: View {
    let model: AppModel
    let state: WindowState
    let topic: SettingsTopic
    let account: SettingsAccount
    private var details: DesktopAccount? { account.details }
    @State private var guiding = false
    @State private var stackImportActions = false
    @FocusState private var guideFocused: Bool

    var body: some View {
        VStack(alignment: .leading, spacing: topic == .appearance || topic == .experimental ? 16 : 24) {
            switch topic {
            case .account:
                card("Profile") {
                    VStack(alignment: .leading, spacing: 12) {
                        // Self-hosted logins may be usernames rather than email addresses.
                        value("Email address", model.username.flatMap { $0.contains("@") ? $0 : nil })
                        value("Member since", nil)
                        value("Status", status)
                        value("Connected server", model.isHosted ? "silentsuite.io" : model.account?.server)
                    }
                }
            case .region, .calendar:
                card(topic.title, size: .base) {
                    if topic == .region { LanguagePicker(state: state) }
                    PreferencesForm(model: model, topic: topic)
                }
            case .appearance:
                appearance
            case .extras:
                Text(state.language.text(topic.title)).line(.lg, .semibold).accessibilityAddTraits(.isHeader)
                card("Calendar views", surface: true) {
                    HStack(spacing: 8) {
                        ForEach(CalendarMode.allCases, id: \.self) { mode in
                            Button {
                                state.mode = mode
                                state.area = .calendar
                            } label: {
                                Text(state.language.text(mode.title))
                            }
                            .buttonStyle(WebButton())
                        }
                    }
                }
                if model.planningSession != nil {
                    PlanningSettings(model: model, state: state, plan: model.listChoices.planning, experimental: false)
                }
                BirthdaySettings(model: model, state: state, account: account, owner: model.preferences)
                    .id(ObjectIdentifier(model.preferences))
                webLink()
            case .security:
                card("Account fingerprint") {
                    detailText("Compare the fingerprint with another device to verify that both use the same encrypted account. Share it only over a separate, trusted channel.")
                    if let fingerprint = details?.fingerprint, !fingerprint.isEmpty {
                        Fingerprint(fingerprint: fingerprint)
                    } else if account.loading {
                        ProgressView().controlSize(.small)
                    } else {
                        detailText("Fingerprint unavailable")
                    }
                }
                card("Two-factor authentication") {
                    TwoFactorSettings(model: model, state: state)
                }
                card("Change Password") {
                    detailText("Use the web app to change your password.")
                    webLink()
                }
                card("This Mac") {
                    value("Connected server", model.account?.server)
                    if case .signedIn(_, _, _, _, let remembered) = model.session {
                        value("Keep me signed in", remembered ? String(localized: "On") : String(localized: "Off"))
                    }
                }
            case .subscription:
                card("Subscription") {
                    if let notice = model.endedNotice {
                        EndedMessage(model: model, state: state, notice: notice, inCard: true)
                    }
                    value("Account access", access)
                    value("Your plan", status)
                    if account.showsFreePlan(model, state) {
                        FreePlanChoices(model: model, state: state, account: account)
                    } else if account.readFailed && !account.loading && !model.hasEnded {
                        Button("Try Again", action: account.reload)
                    } else if let percent = details?.storagePercent {
                        value("Storage used", "\(percent)%")
                        ProgressView(value: Double(percent), total: 100).accessibilityLabel("Storage used")
                    }
                    detailText("Check your current plan and manage billing in the web app.")
                    webLink()
                }
            case .sharing:
                SharingSettings(model: model, state: state)
                webLink()
            case .import:
                if guiding, let account = model.account, canGuide {
                    ImportGuide(model: model, state: state, account: account, showing: $guiding)
                        .id(ObjectIdentifier(model.preferences))
                } else {
                    let actions = stackImportActions
                        ? AnyLayout(VStackLayout(alignment: .leading, spacing: 12))
                        : AnyLayout(HStackLayout(spacing: 12))
                    actions {
                        if canGuide {
                            Button { guiding = true } label: {
                                Text("Guide me through importing my data")
                                    .foregroundStyle(Look.primaryText)
                            }
                            .buttonStyle(WebButton(large: true))
                            .accessibilityIdentifier("import-guide")
                            .focused($guideFocused)
                            .disabled(model.importID != nil)
                        }
                        FirstImportEntry(model: model, state: state, manual: true)
                    }
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .onGeometryChange(for: Bool.self, of: { $0.size.width < 540 }) { stackImportActions = $0 }
                    importContent
                }
            case .export:
                heading("Export Data", "Download your data in standard formats (ICS, VCF, Markdown). Your data is always yours.")
                if let account = model.account, !model.hasEnded {
                    ExportForm(model: model, account: account)
                }
            case .mobile:
                mobile
            case .desktop:
                desktop
            case .experimental:
                heading("Experimental", "Try optional features that are still being developed.")
                if let account = model.account {
                    OfflineCopySetting(model: model, account: account)
                    if !account.hosted {
                        Toggle(isOn: Binding(
                            get: { model.listChoices.markdownImport },
                            set: { model.listChoices.setMarkdownImport($0, model: model) }
                        )) {
                            Text("Import Markdown notes").line(.base, .medium)
                        }
                        .toggleStyle(WebCheckbox(box: 20, trailing: true))
                        .disabled(!model.canImportFiles || model.listChoices.savingMarkdown)
                        .accessibilityIdentifier("import-markdown")
                        .accessibilityHint("Show Markdown files in Settings, Import for this account on this Mac.")
                        .padding(17)
                        .panel(Look.surface, radius: 8)
                    }
                }
                HolidaySettings(model: model, language: state.language)
                if model.planningSession != nil {
                    PlanningSettings(model: model, state: state, plan: model.listChoices.planning, experimental: true)
                }
                Button { state.settingsTopic = .extras } label: {
                    Text(state.language.text("Calendar views"))
                }
                .buttonStyle(WebButton())
                webLink()
            case .report:
                card("Report a problem") {
                    detailText("Use the web app to report a problem or request a feature. Include the steps to reproduce it. Keep passwords, recovery codes and private entries out of the report.")
                    if !model.isLocked { ReportPreview(model: model, state: state).id(model.session) }
                    value("App version", Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String)
                    value("Operating system", ProcessInfo.processInfo.operatingSystemVersionString)
                    webLink()
                }
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .onChange(of: guiding) {
            if !guiding && KeyUse.shared.isOn { guideFocused = true }
        }
    }

    private var canGuide: Bool {
        guard case .signedIn(_, _, false, .readWrite, _) = model.session else { return false }
        return !model.isLocked
    }

    @ViewBuilder private var importContent: some View {
        VStack(alignment: .leading, spacing: 0) {
            if let account = model.account, case .signedIn(_, _, _, let access, _) = model.session,
               access != .unconfirmed, !model.isLocked, ConnectedCalendars.supportsOrigin(account.server) {
                ConnectedCalendars(model: model, state: state, account: account, access: access)
                    .id(ObjectIdentifier(model.preferences))
            }
            if model.isHosted {
                heading("Import Data", state.language.text("For more import options, open the web app."))
            } else {
                heading("Import Data", "Choose files on this Mac to review before importing into one list.")
            }
        }
        if let account = model.account, !account.hosted {
            ImportForm(model: model, state: state, account: account)
                .id(ObjectIdentifier(model.preferences))
        } else {
            importFormats()
            webLink()
        }
    }

    @ViewBuilder private var appearance: some View {
        @Bindable var reminders = model.reminders
        card("Appearance", surface: true, size: .base, spacing: 12) {
            Text("Changes how the app looks on this Mac only. Your choices are not synced to your account or other devices, and they work with Light, Dark and System. Event and calendar colours and status colours such as synced, warning and error keep their meaning.")
                .paragraph(.sm).foregroundStyle(Look.muted)
            Look.border.frame(height: 1)
            LocalColours()
        }
        card("Notification sound", size: .xs, spacing: 8) {
            Toggle("Play sound when reminders fire", isOn: $reminders.playSound)
                .toggleStyle(WebCheckbox(trailing: true))
                .frame(minHeight: 20)
                .accessibilityIdentifier("reminder-sound")
            HStack(spacing: 16) {
                Text("Reminder snooze").line(.sm)
                Spacer()
                Picker("Reminder snooze", selection: $reminders.snoozeMinutes) {
                    Text("5 minutes").tag(5)
                    Text("10 minutes").tag(10)
                    Text("1 hour").tag(60)
                }
                .labelsHidden()
                .pickerStyle(.menu)
                .buttonStyle(.borderless)
                .inter(.sm)
                .fixedSize()
                .padding(.horizontal, 9)
                .frame(minWidth: 109, minHeight: 48)
                .panel(.clear, radius: 8)
                .accessibilityIdentifier("reminder-snooze")
            }
            if !reminders.isOn {
                HStack(spacing: 16) {
                    detailText("Turn on reminder notifications so reminders can reach you. The app will keep running when the window is closed.")
                    Spacer(minLength: 0)
                    Button("Enable notifications") { reminders.turnOn() }
                        .buttonStyle(WebButton())
                        .fixedSize()
                        .disabled(!reminders.canBeOn || model.hasEnded || model.isLocked)
                        .accessibilityIdentifier("enable-notifications")
                }
            } else {
                HStack {
                    if reminders.isBlocked { detailText("Notifications are off for this app.") }
                    Spacer()
                    SettingsLink { Text("Reminders") }.buttonStyle(WebButton())
                }
            }
        }
    }

    private var status: String? {
        if !model.isHosted { return String(localized: "Self-Hosted") }
        if let trial = model.activeTrial { return state.language.string(trial.label) }
        if details?.trialDaysLeft != nil { return nil }
        switch details?.plan {
        case "free": return String(localized: "Free")
        case "premium": return String(localized: "Premium")
        default: return nil
        }
    }

    private var access: String? {
        guard case .signedIn(_, _, _, let access, _) = model.session else { return nil }
        switch access {
        case .readWrite: return String(localized: "Read and write")
        case .readOnly: return String(localized: "Read-only")
        case .unconfirmed: return String(localized: "Unconfirmed")
        }
    }

    private func heading(_ title: LocalizedStringResource, _ description: LocalizedStringResource) -> some View {
        VStack(alignment: .leading, spacing: topic == .export ? 24 : topic == .experimental ? 4 : 8) {
            Text(state.language.text(title)).line(topic == .experimental ? .base : .lg, .semibold)
                .accessibilityAddTraits(.isHeader)
                .accessibilityLabel(Text(state.language.text(title)))
                .accessibilityIdentifier("settings-heading-" + topic.rawValue)
            Text(description).paragraph(.sm).foregroundStyle(Look.muted)
        }
    }

    private func card(_ title: LocalizedStringResource, surface: Bool = false,
                      size: TextSize = .sm, spacing: CGFloat = 16,
                      @ViewBuilder content: () -> some View) -> some View {
        VStack(alignment: .leading, spacing: spacing) {
            Text(state.language.text(title)).line(size, size == .xs ? .normal : .semibold)
                .foregroundStyle(size == .xs ? Look.muted : Look.foreground)
                .accessibilityAddTraits(.isHeader)
                .accessibilityIdentifier(String(localized: state.language.text(title)))
            content()
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(17)
        .panel(surface ? Look.surface : .clear, radius: 8)
    }

    private func value(_ label: LocalizedStringResource, _ text: String?) -> some View {
        VStack(alignment: .leading, spacing: 0) {
            Text(state.language.text(label)).line(.xs).foregroundStyle(Look.muted)
            Text(verbatim: text ?? "—").paragraph(.sm).textSelection(.enabled)
        }
    }

    private func detailText(_ text: LocalizedStringResource) -> some View {
        Text(text).paragraph(.xs).foregroundStyle(Look.muted)
    }

    private func importFormats() -> some View {
        VStack(alignment: .leading, spacing: 20) {
            format(.calendar, "Calendar Events", "ICS")
            format(.squareCheckBig, "Tasks", "ICS")
            format(.users, "Contacts", "VCF")
        }
    }

    private func format(_ icon: Lucide, _ title: LocalizedStringResource, _ type: String) -> some View {
        HStack(spacing: 8) {
            Icon(icon, 20).foregroundStyle(Look.primaryText)
            Text(title).line(.sm, .semibold)
            Spacer()
            Text(type).line(.xs).foregroundStyle(Look.muted)
        }
    }

    @ViewBuilder private func webLink() -> some View {
        // The sync endpoint for a self-hosted account need not serve a web app.
        if model.isHosted, let url = URL(string: "https://app.silentsuite.io/settings/\(topic.rawValue)/") {
            Link(destination: url) {
                HStack { Text("Open in the web app"); Icon(.externalLink, 16) }
            }
            .buttonStyle(WebButton())
        }
    }

    private static let releases = URL(string: "https://github.com/silentsuite-io/silentsuite/releases/latest")!
    private static let install = URL(string: "https://docs.silentsuite.io/user-guide/apps/android")!

    private var desktop: some View {
        Group {
            heading("Desktop bridge", "Install the SilentSuite bridge to use SilentSuite from supported desktop clients such as Thunderbird, Calendar on macOS, GNOME Calendar, Evolution, KDE Kontact, or Outlook on Windows.")
            card("Download the bridge", surface: true) {
                VStack(spacing: 8) {
                    Link(destination: Self.releases) {
                        HStack(spacing: 8) {
                            Icon(.externalLink, 16)
                            Text("View latest release on GitHub")
                        }
                        .frame(maxWidth: .infinity)
                    }
                    .buttonStyle(WebButton(kind: .main))
                    Link(destination: URL(string: "https://docs.silentsuite.io/user-guide/apps/dav-bridge")!) {
                        Text("Read the bridge documentation").frame(maxWidth: .infinity)
                    }
                    .buttonStyle(WebButton())
                }
            }
            HStack(alignment: .top, spacing: 12) {
                Icon(.shieldCheck, 20).foregroundStyle(Look.primaryText)
                VStack(alignment: .leading, spacing: 4) {
                    Text("Stays end-to-end encrypted").line(.sm, .medium)
                    detailText("The bridge runs locally on localhost:37358. Plain DAV stays on this device. The bridge encrypts data before sending it to the server.")
                }
            }
            .padding(17)
            .panel(Look.surface, radius: 8)
        }
    }

    private var mobile: some View {
        Group {
            heading("Get SilentSuite for Android", "Choose how to install and update the app.")
            LazyVGrid(columns: [GridItem(.adaptive(minimum: 220), spacing: 12)], spacing: 12) {
                channel("Google Play", "Install and update through Google Play",
                        URL(string: "https://play.google.com/store/apps/details?id=io.silentsuite.android")!)
                channel("Zapstore", "Open app store. Releases may arrive later.",
                        URL(string: "https://zapstore.dev/apps/io.silentsuite.android")!)
                channel("Obtainium", "Receive updates from GitHub Releases", Self.install)
                channel("F-Droid", "Official F-Droid repository",
                        URL(string: "https://f-droid.org/packages/io.silentsuite.android")!)
            }
            card("Prefer a signed APK?", surface: true) {
                HStack {
                    Link("Direct APK", destination: Self.releases)
                    Link("Installation help", destination: Self.install)
                }
                .buttonStyle(WebButton())
            }
            Button("Desktop bridge") { state.settingsTopic = .desktop }
                .buttonStyle(WebButton(kind: .quiet))
        }
    }

    private func channel(_ title: String, _ detail: LocalizedStringResource, _ url: URL) -> some View {
        Link(destination: url) {
            HStack(spacing: 12) {
                VStack(alignment: .leading, spacing: 4) {
                    Text(title).line(.sm, .semibold)
                    detailText(detail)
                }
                Spacer(minLength: 0)
                Icon(.externalLink, 16).foregroundStyle(Look.muted)
            }
            .padding(16)
            .frame(minHeight: 112)
            .panel(Look.surface, radius: 8)
            .focusMark()
        }
        .buttonStyle(Bare())
    }
}

private struct Fingerprint: View {
    let fingerprint: String
    @State private var revealed = false
    @State private var copied = false

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            if revealed {
                Text(verbatim: fingerprint)
                    .font(.system(size: 12, design: .monospaced))
                    .textSelection(.enabled)
                    .privacySensitive()
                    .accessibilityIdentifier("account-fingerprint")
            } else {
                Text("Hidden until revealed").font(.system(size: 12, design: .monospaced))
            }
            HStack {
                Button(revealed ? "Hide fingerprint" : "Reveal fingerprint") {
                    revealed.toggle()
                    copied = false
                }
                Button("Copy fingerprint") {
                    guard revealed else { return }
                    NSPasteboard.general.clearContents()
                    copied = NSPasteboard.general.setString(fingerprint, forType: .string)
                }
                .disabled(!revealed)
                if copied { Text("Copied").line(.xs).foregroundStyle(Look.primaryText) }
            }
            .buttonStyle(WebButton(isSmall: true))
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(12)
        .panel(Look.surface, radius: 6)
        .onReceive(NotificationCenter.default.publisher(for: NSApplication.didResignActiveNotification)) { _ in
            revealed = false
            copied = false
        }
    }
}

private struct ReportPreview: View {
    let model: AppModel
    let state: WindowState
    @State private var requested = false
    @State private var summary: String?
    @State private var failed = false

    var body: some View {
        if let owner = model.session, case .signedIn = owner, !model.isLocked {
            VStack(alignment: .leading, spacing: 10) {
                Text(state.language.text("You can copy these details into a report. Nothing is sent automatically."))
                    .paragraph(.xs).foregroundStyle(Look.muted)
                Button {
                    requested.toggle()
                    summary = nil
                    failed = false
                } label: {
                    if requested {
                        Text(state.language.text("Hide sync details"))
                    } else {
                        Text(state.language.text("Show sync details"))
                    }
                }
                .buttonStyle(WebButton())
                .accessibilityIdentifier("report-preview")
                if requested {
                    if let summary {
                        Text(verbatim: summary).textSelection(.enabled)
                            .accessibilityIdentifier("report-details")
                    } else if failed {
                        Text(state.language.text("Sync details are unavailable."))
                    } else {
                        ProgressView().controlSize(.small)
                    }
                }
            }
            .task(id: requested) {
                guard requested else { return }
                let details = try? await model.client.reportDetails(session: owner)
                guard !Task.isCancelled, model.session == owner, !model.isLocked else { return }
                if let details {
                    let version = Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String
                    summary = "SilentSuite macOS " + (version ?? "—") + "\n" + details
                } else {
                    failed = true
                }
            }
        }
    }
}

private struct HolidaySettings: View {
    let model: AppModel
    let language: AppLanguage

    private var selection: Binding<HolidayOptions> {
        Binding(get: { model.listChoices.holidays }, set: { value in
            var next = value
            if next.country != model.listChoices.holidays.country { next.region = "" }
            model.listChoices.chooseHolidays(next, model: model, language: language)
        })
    }

    var body: some View {
        let options = model.listChoices.holidays
        let countries = holidayPlaces(language: language.rawValue, country: nil)
        let regions = holidayPlaces(language: language.rawValue, country: options.country)
        let years = model.listChoices.holidayRows.keys.map(\.year)
        VStack(alignment: .leading, spacing: 12) {
            Picker(selection: selection.country) {
                Text(language.text("None")).tag("")
                ForEach(countries.sorted { $0.name.localizedStandardCompare($1.name) == .orderedAscending }, id: \.code) {
                    Text(verbatim: $0.name).tag($0.code)
                }
            } label: { Text(language.text("Public holidays")) }
            .accessibilityIdentifier("holiday-country")
            if !regions.isEmpty {
                Picker(selection: selection.region) {
                    Text(language.text("Choose a region")).tag("")
                    ForEach(regions, id: \.code) { Text(verbatim: $0.name).tag($0.code) }
                } label: { Text(language.text("State or region")) }
                .accessibilityIdentifier("holiday-region")
            }
            if !regions.isEmpty && years.isEmpty {
                Text(language.text("Choose a state or region to show holidays.")).line(.sm)
            } else {
                let range = years.min().map { String($0) + "–" + String(years.max() ?? $0) + " · " } ?? ""
                Text(verbatim: range + String(localized: language.text("Full days · No local holidays · This device only")))
                    .line(.sm).foregroundStyle(Look.muted)
            }
            Toggle(isOn: selection.highlight) {
                Text(language.text("Highlight public holidays")).line(.base, .medium)
            }
            .toggleStyle(WebCheckbox(box: 20, trailing: true))
            .accessibilityIdentifier("holiday-highlight")
        }
        .disabled(!model.listChoices.holidaysReady || model.isLocked || model.hasEnded)
        .padding(17)
        .panel(Look.surface, radius: 8)
    }
}

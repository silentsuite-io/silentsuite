// SPDX-License-Identifier: AGPL-3.0-only
import SwiftUI

/// The manual guide shares the file picker, review and write path with Settings.
struct ImportGuide: View {
    let model: AppModel
    let state: WindowState
    let account: AppModel.Account
    @Binding var showing: Bool
    @State private var step = Step.source
    @State private var showingHelp = false
    @State private var saved = false
    @AccessibilityFocusState private var heading: Step?
    @FocusState private var atStart: Step?

    private enum Source: String, CaseIterable {
        case google = "Google", apple = "Apple", outlook = "Outlook"

        var events: String {
            switch self {
            case .google: "In Google Calendar, open Settings → Import & export → Export. Unzip the download and select the .ics files below."
            case .apple: "On your Mac, select a calendar in Calendar, choose File → Export → Export and select the .ics file below."
            case .outlook: "Save your Outlook calendar as an .ics file and choose it below."
            }
        }

        var contacts: String {
            switch self {
            case .google: "In Google Contacts, export as vCard and choose the .vcf file below."
            case .apple: "In Contacts on your Mac, select contacts and choose File → Export → Export vCard. Choose the .vcf file below."
            case .outlook: "Choose a vCard (.vcf). Outlook CSV files won’t work here."
            }
        }
    }

    private enum Step: String {
        case source = "Bring your data", android = "Continue on Android"
        case calendar = "Import your calendar", contacts = "Import your contacts"
        case tasks = "Import your tasks", apps = "Your apps"
    }

    private func show(_ next: Step) {
        saved = false
        showingHelp = false
        step = next
    }

    private func focusStep() {
        // The previous button has gone. Start at the first choice on the new step.
        if KeyUse.shared.isOn { atStart = step }
        heading = step
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 16) {
            Text(verbatim: step.rawValue).line(.xl, .semibold)
                .accessibilityAddTraits(.isHeader).accessibilityFocused($heading, equals: step)
            switch step {
            case .source:
                Text("This is a one-time copy. Your originals stay where they are.").paragraph(.sm)
                VStack(spacing: 8) {
                    choice("From a file") { show(.calendar) }.focused($atStart, equals: .source)
                    choice("On my Android phone") { show(.android) }
                }
            case .android:
                Text("Install SilentSuite and sign in with the same account. Open Settings → Import and export. Tap Import beside your calendar or address book, then From an account on this phone.")
                    .paragraph(.sm)
                appLink("Android installation options", "android").accessibilityIdentifier("guide-install").focused($atStart, equals: .android)
                Button("Back") { show(.source) }.accessibilityIdentifier("guide-back")
            case .calendar:
                files(.calendar, "Select the .ics files from your old calendar app.", "Events imported. Open your calendar and check the original dates.",
                      .contacts, saved ? "Continue to contacts" : "Skip to contacts")
            case .contacts:
                files(.contacts, "Choose a vCard (.vcf) from your contacts app.", "Contacts imported.",
                      .tasks, saved ? "Continue to tasks" : "Skip to tasks")
            case .tasks:
                files(.tasks, "Choose an .ics file containing tasks (VTODO) or a Todoist CSV export. Google Tasks JSON files aren’t supported.",
                      "Tasks imported.", .apps, saved ? "Set up your apps" : "Skip to apps")
            case .apps:
                Text("Use the same account on each device. Save new entries in SilentSuite to sync them.").paragraph(.sm)
                appLink("Android · Use your calendar and contacts apps", "android").focused($atStart, equals: .apps)
                appLink("Tasks on Android · Set up Tasks.org", "tasks-org")
                appLink("On your computer · Connect Thunderbird or Apple Calendar with SilentSuite Bridge", "dav-bridge")
                Button("Finish") { showing = false }.buttonStyle(WebButton(kind: .main))
            }
            Button { showing = false } label: { Text("Not now").underline() }
                .accessibilityIdentifier("guide-later")
        }
        .buttonStyle(WebButton(kind: .quiet))
        .disabled(model.importID != nil)
        .padding(24)
        .frame(maxWidth: 576, alignment: .leading)
        .panel(Look.surface, radius: 12)
        .frame(maxWidth: .infinity)
        .task(id: step) {
            // Let the old button leave the key loop before focusing its replacement.
            await Task.yield()
            guard !Task.isCancelled, model.importID == nil else { return }
            focusStep()
        }
        .onChange(of: model.importID) {
            if model.importID == nil { focusStep() }
        }
        .onExitCommand {
            if model.importID == nil && !state.isAskingToQuit { showing = false }
        }
    }

    private func choice(_ label: String, perform: @escaping () -> Void) -> some View {
        Button(action: perform) {
            Text(verbatim: label).frame(maxWidth: .infinity, minHeight: 26, alignment: .leading)
        }
        .buttonStyle(WebButton())
    }

    private func appLink(_ title: String, _ path: String) -> some View {
        Link(destination: URL(string: "https://docs.silentsuite.io/user-guide/apps/" + path)!) {
            Text(verbatim: title).frame(maxWidth: .infinity, alignment: .leading)
        }
        .buttonStyle(WebButton())
    }

    @ViewBuilder private func files(_ area: WindowArea, _ help: String, _ message: String,
                                    _ next: Step, _ action: String) -> some View {
        if saved {
            Text(verbatim: message).paragraph(.sm)
            if area == .calendar {
                Button("Open calendar") { showing = false; state.area = .calendar }
            }
        } else {
            Text(verbatim: help).paragraph(.sm)
            if area == .calendar || area == .contacts {
                Button { showingHelp.toggle() } label: {
                    HStack(spacing: 6) {
                        Icon(showingHelp ? .chevronDown : .chevronRight, 14)
                        Text("How do I export a file?").line(.sm, .medium)
                    }
                    .frame(maxWidth: .infinity, minHeight: 28, alignment: .leading)
                    .contentShape(.rect)
                }
                .buttonStyle(Bare())
                .focusMark()
                .accessibilityValue(showingHelp ? Text("Expanded") : Text("Collapsed"))
                .accessibilityIdentifier("guide-export-help")
                .focused($atStart, equals: step)
                if showingHelp {
                    VStack(alignment: .leading, spacing: 8) {
                        ForEach(Source.allCases, id: \.self) { source in
                            Text(verbatim: source.rawValue + " · " + (area == .calendar ? source.events : source.contacts))
                                .paragraph(.sm)
                        }
                    }
                }
            }
            Text("This is a one-time copy. Your originals stay where they are.").paragraph(.sm).foregroundStyle(Look.muted)
            ImportForm(model: model, state: state, account: account, guided: area, completed: { saved = true })
                .id(area)
        }
        HStack {
            if !saved {
                Button("Back") { show(.source) }
                    .focused($atStart, equals: .tasks)
            }
            Spacer()
            Button(action: { show(next) }) { Text(verbatim: action) }
                .buttonStyle(WebButton(kind: saved ? .main : .quiet))
        }
    }
}

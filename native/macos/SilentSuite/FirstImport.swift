// SPDX-License-Identifier: AGPL-3.0-only
import SwiftUI

/// The same account can sign in again. Its previous file picker must not follow it.
@MainActor @Observable
final class FirstImport {
    let account: AppModel.Account
    let scope: AccountPreferences
    let session: SessionState
    var saved = false

    init?(_ model: AppModel) {
        guard let account = model.account, let session = model.session else { return nil }
        self.account = account
        self.session = session
        scope = model.preferences
    }

    func owns(_ model: AppModel) -> Bool {
        model.preferences === scope && model.account == account && model.session == session && !model.isLocked
    }
}

struct FirstImportEntry: View {
    let model: AppModel
    let state: WindowState
    let manual: Bool
    @State private var offer: FirstImport?

    private var available: Bool {
        guard model.canContinueFileImport, model.sync?.phase == .idle, model.sync?.lastSynced != nil,
              model.importID == nil, state.firstImport == nil, state.importSelection == nil,
              state.listConfirmation == nil, state.editor == nil, !state.isSigningInAgain,
              !state.isAskingToQuit, !state.isChecking, state.changing.isEmpty,
              !state.listEditing.busy, state.listEditing.field == nil, !model.listChoices.savingMarkdown
        else { return false }
        if manual { return state.area == .settings && state.settingsTopic == .import }
        return state.area == .calendar && model.pendingFirstImport && model.waiting.isEmpty &&
            model.sync?.waitingChanges == 0 && !model.preferences.busy && state.search.isEmpty
    }

    var body: some View {
        VStack(spacing: 0) {
            if available, let offer, offer.owns(model) {
                HStack(spacing: 12) {
                    Button {
                        decide(offer, open: true)
                    } label: {
                        HStack(spacing: 8) {
                            Icon(.upload, 16)
                            Text("Bring your data")
                        }
                    }
                    .buttonStyle(WebButton(isSmall: !manual, large: manual))
                    .accessibilityIdentifier(manual ? "import-manual" : "first-import-entry")
                    if !manual {
                        Button("Not now") { decide(offer, open: false) }
                            .buttonStyle(WebButton(kind: .quiet, isSmall: true))
                            .accessibilityIdentifier("first-import-dismiss")
                    }
                }
                .frame(maxWidth: manual ? nil : .infinity, alignment: .leading)
                .padding(.horizontal, manual ? 0 : Look.Layout.contentPadding)
                .padding(.top, manual ? 0 : 10)
            }
        }
        .task(id: available ? model.listGeneration : nil) {
            offer = nil
            guard available, let flow = FirstImport(model) else { return }
            do {
                let eligible: Bool
                if manual {
                    eligible = !(try await model.client.importDestinations()).isEmpty
                } else {
                    eligible = try await model.client.firstImport()
                }
                guard eligible, !Task.isCancelled, available, flow.owns(model),
                      try await model.client.sessionState() == flow.session,
                      !Task.isCancelled, available, flow.owns(model) else { return }
                offer = flow
            } catch { /* An unconfirmed destination cannot be offered. */ }
        }
    }

    private func decide(_ flow: FirstImport, open: Bool) {
        guard available, offer === flow, flow.owns(model) else { return }
        // Empty data does not prove a new signup. Only a deliberate action consumes the offer.
        Task {
            guard (try? await model.client.sessionState()) == flow.session,
                  available, offer === flow, flow.owns(model) else { return }
            model.pendingFirstImport = false
            if open { state.firstImport = flow }
            let id = UUID()
            model.importID = id
            defer { if model.importID == id { model.importID = nil } }
            do {
                if try await model.client.deviceValue(name: "import.welcome") == nil, flow.owns(model) {
                    try await model.client.setDeviceValue(name: "import.welcome", value: "seen")
                }
            } catch { /* Dismissal still holds for this login. */ }
        }
    }
}

struct FirstImportView: View {
    let model: AppModel
    let state: WindowState
    let flow: FirstImport
    @State private var files = false
    @FocusState private var sourceFocused: Bool

    var body: some View {
        GeometryReader { bounds in
            ScrollView {
                VStack(alignment: .leading, spacing: 20) {
                    HStack(spacing: 14) {
                        Logo(size: 42)
                        Text("Bring your data").line(.xxl, .semibold).accessibilityAddTraits(.isHeader)
                        Spacer()
                    }
                    Text("This is a one-time copy. Your originals stay where they are.")
                        .paragraph(.sm).foregroundStyle(Look.muted)
                    if files {
                        ImportForm(model: model, state: state, account: flow.account, first: flow)
                    } else {
                        Button { files = true } label: {
                            HStack(spacing: 10) {
                                Icon(.file, 20)
                                Text("From a file")
                                Spacer()
                                Icon(.chevronRight, 16)
                            }.frame(minHeight: 32)
                        }
                        .buttonStyle(WebButton(kind: .main))
                        .accessibilityIdentifier("first-import-files")
                        .focused($sourceFocused)
                    }
                    HStack {
                        if files {
                            Button("Back") { files = false }
                                .accessibilityIdentifier("first-import-back")
                        }
                        Spacer()
                        Button(action: {
                            if model.importID == nil && state.firstImport === flow { state.firstImport = nil }
                        }) { Text(state.language.text(flow.saved ? "Done" : "Not now")) }
                        .keyboardShortcut(.cancelAction)
                        .accessibilityIdentifier("first-import-close")
                    }
                    .buttonStyle(WebButton(kind: .quiet))
                }
                .padding(28)
                .frame(maxWidth: 552, alignment: .leading)
                .panel(Look.surface, radius: 16, shadows: Look.Shadows.lg)
                .padding(24)
                .frame(maxWidth: .infinity, minHeight: bounds.size.height)
            }
        }
        .background(Look.background)
        .disabled(model.importID != nil)
        .defaultFocus($sourceFocused, true, priority: .userInitiated)
        .task(id: files || model.importID != nil) {
            await KeyUse.afterViewUpdate()
            guard !Task.isCancelled, !files, model.importID == nil else { return }
            sourceFocused = true
        }
    }
}

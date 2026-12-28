// SPDX-License-Identifier: AGPL-3.0-only
import SwiftUI

/// Owned by this login's ListChoices, so a sync or a new visit cannot retry a write.
@MainActor @Observable
final class FirstNotebook {
    private static let key = "notes.firstPending"
    private(set) var busy = false
    private(set) var problem: LocalizedStringResource?
    private(set) var confirmed = false
    var settingUp: Bool { busy || confirmed }
    private var uncertain = false
    private let notConfirmed: LocalizedStringResource = "The server did not confirm your first notebook. Notes checks the server for it before it creates another one."
    private let setupFailed: LocalizedStringResource = "Couldn’t set up your first notebook. Try again."
    private let listFailed: LocalizedStringResource = "Your first notebook was not created: Notes could not load your notebook list from the server, and it creates one only after checking that you have none."

    func restore(_ model: AppModel) async {
        do {
            // Exercise recovery from a previous unanswered request in the in-memory demo.
            if CommandLine.arguments.contains("--demo") && CommandLine.arguments.contains("--pending-first-notebook") {
                try await model.client.setDeviceValue(name: Self.key, value: "pending")
            }
            guard let marker = try await model.client.deviceValue(name: Self.key) else { return }
            if marker == "retry" {
                problem = setupFailed
                return
            }
        } catch { /* An unreadable marker cannot authorize an automatic write. */ }
        uncertain = true
        problem = notConfirmed
    }

    private func owns(_ model: AppModel, _ session: SessionState) -> Bool {
        model.listChoices.firstNotebook === self && model.session == session &&
            !model.preferences.signingOut && !model.isLocked && !model.hasEnded
    }

    func observedBook(_ model: AppModel) async {
        guard !model.notebooks.isEmpty, let session = model.session,
              owns(model, session), !model.isHosted, !busy else { return }
        guard confirmed || uncertain || problem != nil else { return }
        // Keep the marker until the notebook really appears in the synced list.
        do {
            try await model.client.setDeviceValue(name: Self.key, value: nil)
            confirmed = false
            uncertain = false
            problem = nil
        } catch { /* Leave the retry guard in place if storage failed. */ }
    }

    private func synced(_ status: SyncStatus?) -> Bool {
        guard let status else { return false }
        return status.phase == .idle && status.lastSynced != nil && status.waitingChanges == 0 &&
            (status.copyState == .kept || status.copyState == .notKept)
    }

    func eligible(_ model: AppModel, _ state: WindowState) -> Bool {
        guard let session = model.session, case .signedIn(_, _, false, .readWrite, _) = session,
              owns(model, session), state.area == .notes, state.editor == nil, !state.isAskingToQuit,
              !state.isSigningInAgain, !state.listEditing.busy, state.listEditing.field == nil,
              state.firstImport == nil, model.importID == nil, model.offlineCopyTarget == nil,
              model.listChoices.ready, !model.failed, model.notebooks.isEmpty, model.waiting.isEmpty
        else { return false }
        return synced(model.sync)
    }

    func start(_ model: AppModel, _ state: WindowState, retry: Bool) {
        guard !busy, !confirmed, retry == (problem != nil), eligible(model, state),
              let session = model.session else { return }
        busy = true
        let name = state.language.string("Personal Notes")
        let generation = model.notesGeneration
        // A refresh may unmount the page while the core is answering. Finish
        // recording the outcome on this login, even if the user navigates away.
        Task {
            defer { busy = false }
            @MainActor func current() -> Bool {
                owns(model, session) && generation == model.notesGeneration && eligible(model, state)
            }
            // Definite failures still require an explicit Retry, but they must
            // not look like a possibly successful create after a restart.
            @MainActor func failed(_ message: LocalizedStringResource) async {
                problem = uncertain ? notConfirmed : message
                if !uncertain && owns(model, session) {
                    try? await model.client.setDeviceValue(name: Self.key, value: "retry")
                }
            }
            var checkingServer = false
            do {
                guard current(), try await model.client.sessionState() == session, current() else { return }
                guard try await model.client.notebooks().isEmpty,
                      synced(try await model.client.syncStatus()),
                      try await model.client.sessionState() == session, current() else {
                    await failed(setupFailed)
                    return
                }
                // Mark only the interval when quitting could hide a server response.
                try await model.client.setDeviceValue(name: Self.key, value: "pending")
                guard current(), synced(try await model.client.syncStatus()),
                      try await model.client.sessionState() == session, current() else {
                    await failed(setupFailed)
                    return
                }
                checkingServer = true
                // The core checks every server page before creating, on Retry too.
                let outcome = try await model.client.ensureFirstNotebook(session: session, name: name)
                guard owns(model, session) else {
                    // This login might be reauthenticated without replacing its list choices.
                    uncertain = true
                    problem = notConfirmed
                    return
                }
                switch outcome.status {
                case .done:
                    confirmed = true
                    problem = nil
                case .unconfirmed:
                    uncertain = true
                    problem = notConfirmed
                case .refused, .conflict:
                    await failed(setupFailed)
                }
                if owns(model, session) { try? await model.client.syncNow() }
            } catch {
                await failed(checkingServer ? listFailed : setupFailed)
            }
        }
    }
}

struct FirstNotebookView: View {
    let model: AppModel
    let state: WindowState
    let setup: FirstNotebook

    private var writable: Bool {
        if case .signedIn(_, _, false, .readWrite, _) = model.session { return true }
        return false
    }

    @State private var refreshing = false
    private var needsRefresh: Bool {
        model.sync?.phase == .failed || model.listChoices.failed || model.failed
    }

    private func refresh() {
        guard !refreshing, let session = model.session else { return }
        refreshing = true
        Task {
            defer { refreshing = false }
            @MainActor func current() -> Bool {
                setup === model.listChoices.firstNotebook && model.session == session &&
                    !model.isLocked && !model.preferences.signingOut && state.area == .notes
            }
            guard current() else { return }
            if model.listChoices.failed { await model.listChoices.load(model) }
            if current() && model.failed { await model.show(state.sixWeeks) }
            if current() && model.sync?.phase == .failed { try? await model.client.syncNow() }
        }
    }

    private var message: LocalizedStringResource? {
        if !writable {
            return "Your account is currently read-only, so your first notebook can’t be created yet. Notes creates it once write access is restored."
        }
        if model.sync?.phase == .offline { return "Connect to create your first notebook." }
        if let problem = setup.problem { return problem }
        if needsRefresh { return "Couldn’t load your notes" }
        return nil
    }

    var body: some View {
        let eligible = setup.eligible(model, state)
        VStack(spacing: 12) {
            if let message {
                Text(state.language.text(message))
                    .paragraph(.sm).multilineTextAlignment(.center)
                    .accessibilityIdentifier("first-notebook-status")
                if writable && (setup.problem != nil || needsRefresh) {
                    Button {
                        if needsRefresh { refresh() }
                        else { setup.start(model, state, retry: true) }
                    } label: { Text(state.language.text("Retry")) }
                        .buttonStyle(WebButton())
                        .accessibilityIdentifier("first-notebook-retry")
                        .disabled(refreshing || setup.busy || (!needsRefresh && !eligible))
                }
            } else if setup.settingUp || model.sync?.phase == .syncing || eligible {
                ProgressView()
            } else {
                EmptyPage(.stickyNote, "No notes yet")
            }
        }
        .frame(maxWidth: 480)
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .task(id: eligible) {
            if eligible && !Task.isCancelled { setup.start(model, state, retry: false) }
        }
    }
}

// SPDX-License-Identifier: AGPL-3.0-only
import SwiftUI

/// SettingsPage owns this for one login. Only Subscription fetches the choice inventories.
@MainActor @Observable
final class SettingsAccount {
    struct Request: Equatable {
        let session: SessionState?
        let owner: ObjectIdentifier
        let signingOut: Bool
        let subscription: Bool
        let sync: SyncStatus?
        // Track the entries as well as the count so a replaced queue invalidates the picker.
        let planWaitIDs: [String]?
        let generation: Int
        let refresh: Int
    }

    struct Choices {
        let id = UUID()
        let request: Request
        let lists: FreeLists
        let notes: FreeNotes?
        let access: FreeChoiceAccess

        func allows(_ change: Change) -> Bool {
            switch change {
            case .list(let id):
                access.allowsList(id) && lists.lists.contains { $0.id == id && !$0.selected }
            case .notes:
                access.allowsNotes && notes != nil
            }
        }
    }

    private(set) var details: DesktopAccount?
    private(set) var loading = true
    private(set) var choices: Choices?
    private(set) var readFailed = false
    private(set) var writeFailed = false
    private var refresh = 0
    private var confirmed = false

    func request(_ model: AppModel, _ state: WindowState) -> Request {
        let subscription = state.area == .settings && state.settingsTopic == .subscription
        let waiting = subscription ? model.waiting : []
        let planOnly = waiting.allSatisfy { $0.state == .waiting && $0.waitingReason == .planLimit }
        return Request(session: model.session, owner: ObjectIdentifier(model.preferences),
                       signingOut: model.preferences.signingOut, subscription: subscription,
                       sync: subscription ? model.sync : nil, planWaitIDs: planOnly ? waiting.map(\.changeId) : nil,
                       generation: subscription ? model.listGeneration : 0, refresh: refresh)
    }

    private func current(_ key: Request, _ model: AppModel, _ state: WindowState) -> Bool {
        !Task.isCancelled && state.area == .settings && key == request(model, state) &&
            model.account != nil && !model.isLocked && !model.hasEnded && !model.preferences.signingOut
    }

    func showsFreePlan(_ model: AppModel, _ state: WindowState) -> Bool {
        guard case .signedIn(_, _, true, .readWrite, _) = model.session else { return false }
        return !model.isLocked && state.area == .settings && state.settingsTopic == .subscription &&
            details?.plan == "free" && details?.trialDaysLeft == nil && model.activeTrial == nil
    }

    private func readyForLists(_ sync: SyncStatus?) -> Bool {
        guard let sync else { return false }
        return sync.phase == .idle && sync.lastSynced != nil &&
            (sync.copyState == .kept || sync.copyState == .notKept)
    }

    func reload() {
        writeFailed = false
        refresh += 1
    }

    func load(_ model: AppModel, _ state: WindowState) async {
        guard !Task.isCancelled else { return }
        let key = request(model, state)
        confirmed = false
        guard current(key, model, state), let session = key.session else { loading = false; return }
        guard !state.choosingFreePlan else { return }
        if !key.subscription {
            choices = nil
            writeFailed = false
            if details != nil { loading = false; return }
        }
        loading = true
        defer { if !Task.isCancelled && !state.choosingFreePlan { loading = false } }
        if key.sync?.phase == .syncing { return }
        let info = try? await model.client.accountDetails()
        guard current(key, model, state) else { return }
        // accountDetails has no session argument. Check the login again before publishing it.
        guard (try? await model.client.sessionState()) == session, current(key, model, state) else {
            if current(key, model, state) { readFailed = true }
            return
        }
        readFailed = info == nil
        guard let info else { return }
        details = info
        guard showsFreePlan(model, state) else { choices = nil; return }
        guard readyForLists(key.sync) else { readFailed = true; return }
        // Keep confirmed values on screen during refresh. A failed read cannot authorize a write.
        let lists = try? await model.client.freeLists(session: session)
        guard current(key, model, state) else { return }
        guard let lists else { readFailed = true; return }
        let access = FreeChoiceAccess(waitingCount: key.sync?.waitingChanges, planWaitIDs: key.planWaitIDs,
                                      limitedTo: lists.limitedTo)
        guard access.allowsNotes else {
            // Keep the confirmed list selections visible, without reading or offering note choices.
            choices = Choices(request: key, lists: lists, notes: nil, access: access)
            confirmed = true
            return
        }
        let notes = try? await model.client.freeNotes(session: session)
        guard current(key, model, state) else { return }
        guard notes == nil || notes?.revision == lists.revision else { readFailed = true; return }
        let previous = choices?.lists.revision == lists.revision ? choices?.notes : nil
        choices = Choices(request: key, lists: lists, notes: notes ?? previous, access: access)
        confirmed = true
        readFailed = notes == nil
    }

    func canChoose(_ snapshot: Choices, _ model: AppModel, _ state: WindowState) -> Bool {
        confirmed && choices?.id == snapshot.id && current(snapshot.request, model, state) &&
            showsFreePlan(model, state) && readyForLists(model.sync) && snapshot.access != .blocked &&
            !loading && !state.choosingFreePlan && !state.isChecking && !state.isAskingToQuit && !state.isSigningInAgain &&
            state.editor == nil && state.firstImport == nil && model.importID == nil && model.offlineCopyTarget == nil &&
            !model.failed && !state.listEditing.busy && state.listEditing.field == nil
    }

    enum Change {
        case list(String)
        case notes([String])
    }

    func choose(_ change: Change, from snapshot: Choices, model: AppModel, state: WindowState) -> Bool {
        guard canChoose(snapshot, model, state), snapshot.allows(change),
              let session = snapshot.request.session else { return false }
        confirmed = false
        state.choosingFreePlan = true
        loading = true
        writeFailed = false
        Task {
            // A response can be lost after the server commits. Re-read once idle, never replay.
            defer {
                state.choosingFreePlan = false
                refresh += 1
            }
            let outcome: ListStatus?
            do {
                if CommandLine.arguments.contains("--demo") {
                    if CommandLine.arguments.contains("--slow-free-choice") {
                        try await Task.sleep(for: .seconds(3))
                    }
                    if CommandLine.arguments.contains("--sync-before-free-choice") {
                        try await model.client.syncNow()
                    }
                }
                // A sync can invalidate the reviewed snapshot before dispatch. Nothing
                // was sent in that case, so refresh without reporting a lost response.
                guard try await model.client.sessionState() == session,
                      current(snapshot.request, model, state),
                      try await model.client.syncStatus() == snapshot.request.sync,
                      current(snapshot.request, model, state), showsFreePlan(model, state),
                      snapshot.allows(change), !model.failed, !state.isChecking,
                      !state.isAskingToQuit, !state.isSigningInAgain else { return }
                switch change {
                case .list(let id):
                    outcome = try await model.client.chooseFreeList(session: session, revision: snapshot.lists.revision, id: id)
                case .notes(let ids):
                    guard !readFailed, let notes = snapshot.notes, notes.notes.count > 10, ids.count <= 10,
                          Set(ids).count == ids.count, Set(ids).isSubset(of: notes.notes.map(\.id)) else { return }
                    outcome = try await model.client.chooseFreeNotes(session: session, revision: notes.revision,
                                                                    previous: notes.noteRevision, ids: ids)
                }
            } catch {
                outcome = nil
            }
            guard snapshot.request.owner == ObjectIdentifier(model.preferences),
                  session == model.session, showsFreePlan(model, state) else { return }
            // The demo can drop the acknowledgement after the in-memory change succeeds.
            let lost = CommandLine.arguments.contains("--demo") && CommandLine.arguments.contains("--lose-free-response")
            writeFailed = outcome != .done || lost
        }
        return true
    }
}

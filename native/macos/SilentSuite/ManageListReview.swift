// SPDX-License-Identifier: AGPL-3.0-only
import SwiftUI

struct ListConfirmation: Identifiable {
    let id = UUID()
    let row: ManagedList
    let deleting: Bool
    let account: AppModel.Account
    let scope: AccountPreferences
}

struct ManageListReview: View {
    let model: AppModel
    let state: WindowState
    let confirmation: ListConfirmation
    @Environment(\.dismiss) private var dismiss
    @State private var writing = false
    @State private var stopping = false
    @State private var left = false
    @State private var deleted: UInt32 = 0
    @State private var outcome: String?

    private var row: ManagedList { confirmation.row }
    private var deleting: Bool { confirmation.deleting }
    private var title: String { deleting ? row.deleteTitle : row.clearTitle }

    private var sameOwner: Bool {
        !left && model.importID == confirmation.id && model.preferences === confirmation.scope &&
            model.account == confirmation.account
    }

    private var current: Bool {
        guard case .signedIn(_, _, false, .readWrite, true) = model.session else { return false }
        return sameOwner && !model.isLocked && state.area == .settings && state.settingsTopic == .import
    }

    private var allowed: Bool {
        current && model.sync?.waitingChanges == 0 &&
            (deleting ? row.canDelete : row.canClear) &&
            (writing && !deleting ? model.canContinueImport : model.canImportFiles)
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 14) {
            Text(verbatim: sameOwner ? title : "Manage imported data").line(.lg, .semibold).accessibilityAddTraits(.isHeader)
            if !sameOwner {
                Text("This review is no longer available.").paragraph(.sm)
            } else if !current {
                Text("Sign in again, sync and check the list. The last change may not have been confirmed.")
                    .paragraph(.sm).accessibilityIdentifier("manage-result")
            } else if let outcome {
                Text(verbatim: outcome).paragraph(.sm).accessibilityIdentifier("manage-result")
            } else if writing {
                ProgressView(deleting ? "Deleting…" : model.sync?.phase == .syncing ? "Syncing…" : "Clearing…")
                if !deleting {
                    Text("Stop finishes the current batch. Items already deleted cannot be restored.").paragraph(.sm)
                }
            } else {
                let items = row.items(row.controls.count)
                if deleting {
                    Text("Delete “\(row.list.name)” and all \(items) in it?").paragraph(.sm)
                } else {
                    Text("Delete all \(items) from “\(row.list.name)”? The list will stay.").paragraph(.sm)
                }
                Text("This syncs to all devices and cannot be undone.").paragraph(.sm)
                    .foregroundStyle(Look.dangerText)
                if !allowed {
                    Text("Wait for sync to finish or cancel and check your access.").paragraph(.sm)
                }
            }
            if sameOwner && (writing || outcome != nil) {
                Text(verbatim: "Confirmed deleted: " + row.items(deleted)).paragraph(.sm)
                    .accessibilityIdentifier("manage-count")
            }
            HStack {
                Spacer()
                if outcome != nil {
                    Button("Done") { dismiss() }
                        .keyboardShortcut(.cancelAction).accessibilityIdentifier("manage-done")
                } else if writing {
                    if !deleting {
                        Button(stopping ? "Stopping…" : "Stop") { stopping = true }
                            .keyboardShortcut(.cancelAction)
                            .disabled(stopping).accessibilityIdentifier("manage-stop")
                    }
                } else {
                    Button("Cancel") { dismiss() }.keyboardShortcut(.cancelAction)
                    Button(sameOwner ? title : "Confirm", role: .destructive) {
                        guard !writing, outcome == nil, allowed else { return }
                        writing = true
                        Task { await apply() }
                    }
                    .buttonStyle(WebButton(kind: .danger))
                    .disabled(!allowed).accessibilityIdentifier("manage-confirm")
                }
            }
        }
        .padding(24)
        .frame(width: 520, alignment: .leading)
        .background(Look.background)
        .foregroundStyle(Look.foreground)
        .onDisappear {
            left = true
            stopping = true
            if !writing { release() }
        }
    }

    private func release() {
        if model.importID == confirmation.id { model.importID = nil }
    }

    private enum ReviewError: Error { case changed, unavailable }

    private func check(_ status: ListStatus) throws {
        switch status {
        case .done: return
        case .conflict: throw ReviewError.changed
        case .refused, .unconfirmed: throw ReviewError.unavailable
        }
    }

    private func apply() async {
        defer {
            writing = false
            if left { release() }
        }
        var revision = row.controls.revision
        do {
            // Names and controls come from separate reads. A rename between them
            // must not pair an old name with a newer revision in the confirmation.
            guard allowed else { throw ReviewError.unavailable }
            let lists = try await row.area.importLists(model.client)
            guard lists.contains(where: { $0.id == row.id && $0.name == row.list.name && $0.canWrite })
            else { throw ReviewError.changed }
            while !stopping {
                guard allowed, let session = model.session,
                      try await model.client.sessionState() == session else { throw ReviewError.unavailable }
                let sync = try await model.client.syncStatus()
                guard model.session == session, allowed, sync.waitingChanges == 0,
                      sync.copyState == .kept || sync.copyState == .notKept,
                      sync.phase == .idle || (!deleting && sync.phase == .syncing) else { throw ReviewError.unavailable }
                if stopping { break }

                // Keep the reviewed revision even if the list changed while the sheet was open.
                if deleting {
                    let result = try await model.client.deleteList(id: row.id, revision: revision)
                    try check(result.status)
                    deleted = row.controls.count
                    outcome = "List deleted."
                    return
                }
                let batch = try await model.client.clearList(id: row.id, revision: revision)
                try check(batch.status)
                deleted += batch.deleted
                guard let next = batch.nextRevision else {
                    outcome = "List cleared."
                    return
                }
                // A sync step can return the same revision and zero deletions.
                revision = next
                await yieldImportBatch(changed: batch.deleted > 0)
            }
            outcome = "Stopped. The list and remaining items were kept."
        } catch {
            if (error as? ReviewError) == .changed {
                outcome = "The list changed. Sync and review it again."
            } else {
                outcome = "Couldn’t confirm the change. Sync and check the list before trying again."
            }
            if current { try? await model.client.syncNow() }
        }
    }
}

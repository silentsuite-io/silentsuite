// SPDX-License-Identifier: AGPL-3.0-only
import SwiftUI

struct ImportReview: View {
    let model: AppModel
    let state: WindowState
    let selection: ImportSelection
    @Environment(\.dismiss) private var dismiss
    @State private var preview: ImportPreview?
    @State private var choice = DuplicateChoice.skip
    @State private var progress: ImportProgress?
    @State private var outcome: String?
    @State private var writing = false
    @State private var stopping = false
    @State private var left = false
    @State private var retry = false
    @State private var attempt = 0

    private var sameOwner: Bool {
        !left && model.importID == selection.id && model.preferences === selection.scope &&
            model.account == selection.account
    }

    private var current: Bool {
        if let first = selection.first {
            return sameOwner && state.firstImport === first && first.owns(model) && selection.kind != .note
        }
        guard case .signedIn(_, _, false, .readWrite, true) = model.session else { return false }
        return sameOwner && !model.isLocked && state.area == .settings && state.settingsTopic == .import
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 14) {
            Text("Import Data").line(.lg, .semibold).accessibilityAddTraits(.isHeader)
            if current {
                Text("Destination: \(selection.destination.name)").line(.sm, .medium).lineLimit(2)
                if let outcome {
                    Text(verbatim: outcome).paragraph(.sm).accessibilityIdentifier("import-result")
                    if progress != nil { counts }
                } else if writing {
                    if stopping {
                        ProgressView("Stopping after this batch…")
                    } else if model.sync?.phase == .syncing {
                        ProgressView("Syncing before the next batch…")
                    } else {
                        ProgressView("Importing…")
                    }
                    counts
                    Text("Stop finishes the current batch. Items already saved will stay in this list.")
                        .paragraph(.sm).foregroundStyle(Look.muted)
                } else if let preview {
                    review(preview)
                } else {
                    ProgressView("Checking files and comparing items…")
                }
            } else if sameOwner {
                Text("Sign in again, sync and check the destination. The last change may not have been confirmed.")
                    .paragraph(.sm).accessibilityIdentifier("import-result")
                if progress != nil { counts }
            }
            HStack {
                Spacer()
                if writing {
                    Button("Stop") { stopping = true }
                        .keyboardShortcut(.cancelAction)
                        .disabled(stopping)
                        .accessibilityIdentifier("import-stop")
                } else if outcome != nil {
                    if retry && current {
                        Button("Review again") {
                            outcome = nil
                            retry = false
                            attempt += 1
                        }
                        .disabled(!canStart)
                        .accessibilityIdentifier("import-again")
                    }
                    Button(state.language.string(selection.first != nil && progress == nil ? "Not now" : "Done")) {
                        close()
                    }
                        .keyboardShortcut(.cancelAction)
                        .accessibilityIdentifier("import-done")
                } else {
                    Button(state.language.string(selection.first == nil ? "Cancel" : "Not now")) { close() }
                        .keyboardShortcut(.cancelAction)
                        .accessibilityIdentifier("import-cancel")
                    if current, let preview, !preview.titles.isEmpty {
                        Button(state.language.string(choice == .update ? "Update and import" : "Import")) {
                            guard !writing, outcome == nil, self.preview?.id == preview.id,
                                  current, canStart else { return }
                            let decision = choice
                            progress = ImportProgress(saved: 0, skipped: preview.skipped, pending: 0, refused: 0, done: false)
                            writing = true
                            Task { await save(preview.id, decision: decision) }
                        }
                        .buttonStyle(WebButton(kind: choice == .update ? .danger : .main))
                        .disabled(!canStart || !current)
                        .accessibilityIdentifier("import-confirm")
                    }
                }
            }
        }
        .padding(24)
        .frame(width: 520, alignment: .leading)
        .background(Look.background)
        .foregroundStyle(Look.foreground)
        .task(id: attempt) { await prepare() }
        .onDisappear {
            left = true
            stopping = true
            if !writing {
                if let id = preview?.id { Task { try? await model.client.cancelImport(id: id) } }
                release()
            }
        }
    }

    @ViewBuilder private func review(_ plan: ImportPreview) -> some View {
        Text("\(plan.titles.count) found · \(Int(plan.matches)) matching · \(Int(plan.skipped)) skipped")
            .line(.sm, .medium).accessibilityIdentifier("import-matches")
        if plan.incomplete > 0 {
            Group {
                if plan.incomplete == 1 {
                    Text("1 task will lose a repeat, date, duration or deadline during import.")
                } else {
                    Text("\(Int(plan.incomplete)) tasks will lose a repeat, date, duration or deadline during import.")
                }
            }
            .paragraph(.sm).accessibilityIdentifier("import-incomplete")
        }
        if !plan.titles.isEmpty {
            ScrollView {
                LazyVStack(alignment: .leading, spacing: 5) {
                    ForEach(plan.titles.indices, id: \.self) { i in
                        Text(verbatim: plan.titles[i]).line(.sm).lineLimit(2)
                    }
                }.frame(maxWidth: .infinity, alignment: .leading)
            }
            .frame(height: 76)
            .padding(10)
            .panel(Look.surface, radius: 8)
            if plan.matches > 0 {
                Picker("For matching items", selection: $choice) {
                    Text("Skip").tag(DuplicateChoice.skip)
                    Text("Add copies").tag(DuplicateChoice.addCopies)
                    Text("Update").tag(DuplicateChoice.update)
                }
                .pickerStyle(.radioGroup)
                .accessibilityIdentifier("import-choice")
                switch choice {
                case .skip:
                    Text("Keep existing items and import only new ones.").paragraph(.sm)
                case .addCopies:
                    Text("Keep both versions of each match and import new items.").paragraph(.sm)
                case .update:
                    Text("Replace matching items. Changes you made in SilentSuite will be lost.")
                        .paragraph(.sm).foregroundStyle(Look.dangerText)
                }
                if plan.ambiguous > 0 {
                    Text("\(Int(plan.ambiguous)) matches are ambiguous. Update skips those items.").paragraph(.sm)
                }
            }
            if !canStart {
                Text("Wait for sync to finish or cancel and reconnect.").paragraph(.sm)
            }
        } else {
            Text("No items could be imported from these files.").paragraph(.sm)
        }
    }

    private var counts: some View {
        let saved = progress?.saved ?? 0
        let skipped = progress?.skipped ?? preview?.skipped ?? 0
        let pending = progress?.pending ?? 0
        let refused = progress?.refused ?? 0
        return Text("Saved \(Int(saved)) · Skipped \(Int(skipped)) · Pending \(Int(pending)) · Refused \(Int(refused))")
            .paragraph(.sm).accessibilityIdentifier("import-counts")
    }

    private func close() {
        dismiss()
        if progress == nil, let first = selection.first, state.firstImport === first {
            state.firstImport = nil
        }
    }

    private func release() {
        if model.importID == selection.id { model.importID = nil }
    }

    private var canContinue: Bool {
        selection.first == nil ? model.canContinueImport : model.canContinueFileImport
    }

    private var canStart: Bool { canContinue && model.sync?.phase == .idle }

    private var allowed: Bool {
        current && (writing ? canContinue : canStart)
    }

    private func verify() async throws {
        guard allowed, let session = model.session, try await model.client.sessionState() == session,
              model.session == session, allowed else { throw CoreError.NotFound }
        // A live sync can make importDestinations return [] before our status updates.
        // After approval, importStep advances sync and rechecks access before each batch.
        if selection.first != nil && !writing {
            let ids = try await model.client.importDestinations()
            guard allowed, model.session == session, ids.contains(selection.destination.id)
            else { throw CoreError.NotFound }
        }
    }

    private func prepare() async {
        choice = .skip
        stopping = false
        progress = nil
        // Access can return after an interrupted comparison. Never leave a spinner
        // with no comparison running or reuse a preview that was cancelled.
        defer {
            if !Task.isCancelled, preview == nil, outcome == nil {
                retry = true
                outcome = state.language.string("Couldn’t compare the files. Check the files and destination, then sync and review again.")
            }
        }
        do {
            guard current, canStart else { throw CoreError.NotFound }
            let picked = try await PickedFile.read(selection.urls, extensions: selection.extensions)
            try Task.checkCancellation()
            try await verify()
            try Task.checkCancellation()
            let files = picked.map { ImportFile(name: $0.name, bytes: .init($0.bytes), modifiedMs: $0.modified) }
            let plan = try await model.client.previewImport(kind: selection.kind, listId: selection.destination.id,
                                                            files: files, restore: selection.restore)
            guard !Task.isCancelled, current else {
                try? await model.client.cancelImport(id: plan.id)
                return
            }
            preview = plan
        } catch PickedFile.Problem.size {
            outcome = state.language.string("The files exceed the import limits. Choose fewer or smaller files.")
        } catch CoreError.Unsupported {
            outcome = state.language.string("File import is unavailable in this session.")
        } catch CoreError.WaitingChanges {
            outcome = state.language.string("Sync the waiting changes in this list before importing.")
        } catch is CoreError {
            guard current, !Task.isCancelled else { return }
            // The sync can start while reading files, or before the UI receives its status.
            let wasSyncing = model.sync?.phase == .syncing
            let status = try? await model.client.syncStatus()
            guard current, !Task.isCancelled else { return }
            retry = true
            if wasSyncing || status?.phase == .syncing || model.sync?.phase == .syncing {
                outcome = state.language.string("Sync in progress. Review again when it finishes.")
            } else {
                outcome = state.language.string("Couldn’t compare the files. Check the files and destination, then sync and review again.")
                try? await model.client.syncNow()
            }
        } catch {
            outcome = state.language.string("Couldn’t read these files. Choose local files of the indicated type and try again.")
        }
    }

    private func save(_ id: String, decision: DuplicateChoice) async {
        defer {
            writing = false
            if left { release() }
        }
        var first: DuplicateChoice? = decision
        do {
            while !stopping && current {
                try await verify()
                guard !stopping, current else { break }
                let step = try await model.client.importStep(id: id, choice: first)
                // A step can advance sync without changing counts. Approval
                // still belongs to this plan and must never be resubmitted.
                first = nil
                let changed = step.saved != progress?.saved
                progress = step
                if current && step.saved > 0 { selection.first?.saved = true }
                if step.done {
                    preview = nil
                    if step.pending > 0 {
                        outcome = state.language.string("Import stopped. Sync to check pending items before importing again.")
                    } else if step.refused > 0 {
                        outcome = state.language.string("Import stopped. Sync and check the destination before importing again.")
                    } else {
                        outcome = state.language.string("Import complete.")
                        if current && step.saved > 0 { selection.completed?() }
                    }
                    return
                }
                await yieldImportBatch(changed: changed)
            }
            outcome = state.language.string("Import stopped. Items already saved are still in the list.")
        } catch {
            outcome = state.language.string("Import stopped. Check the latest changes and review the files again.")
            retry = true
        }
        try? await model.client.cancelImport(id: id)
        if current && retry { try? await model.client.syncNow() }
        preview = nil
    }
}

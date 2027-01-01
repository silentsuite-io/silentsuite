// SPDX-License-Identifier: AGPL-3.0-only
import SwiftUI

/// The sign-in sheet needs counts only. Never fetch the contents of pending edits here.
struct KeptChangesNotice: View {
    let model: AppModel
    let state: WindowState
    let session: SessionState
    let editing: Bool
    @Binding var confirming: Bool
    let current: () -> Bool

    @Environment(\.colorScheme) private var scheme
    @State private var review: KeptChanges?
    @State private var result: LocalizedStringResource?
    @FocusState private var focus: Action?
    private enum Action { case review, cancel }

    private var language: AppLanguage { state.language }

    private var canDelete: Bool { !state.deletingKeptChanges && ready }

    private var ready: Bool {
        current() && !editing && !model.preferences.busy && model.preferences.value?.unsent != true &&
            !state.contentBlocked && state.securitySheet == nil && state.activeNote == nil && !state.editingInPlace &&
            state.canLeavePage(model, closing: nil, reauthenticating: true) &&
            review != nil && review?.count == model.sync?.waitingChanges
    }

    var body: some View {
        // Keep the loader mounted without reserving space for an empty notice.
        VStack(spacing: 0) {
            if current(), review != nil || result != nil {
                panel.padding(.bottom, 12)
            }
        }
        .task(id: model.sync?.waitingChanges) {
            guard !state.deletingKeptChanges else { return }
            confirming = false
            review = nil
            await load()
        }
        .onChange(of: canDelete) { _, allowed in
            if !allowed && !state.deletingKeptChanges { confirming = false }
        }
        .onDisappear { confirming = false }
    }

    private var panel: some View {
        VStack(alignment: .leading, spacing: 6) {
            if let result {
                Text(language.text(result)).paragraph(.sm)
                    .accessibilityIdentifier("kept-result")
                    .onAppear { AccessibilityNotification.Announcement(language.string(result)).post() }
            }
            if let review {
                Text(language.text("kept.title")).line(.sm, .medium)
                    .accessibilityAddTraits(.isHeader)
                    .accessibilityIdentifier("kept-title")
                summary(review)
                if confirming {
                    confirmation
                } else if canDelete {
                    Button {
                        guard canDelete else { return }
                        result = nil
                        confirming = true
                    } label: { Text(language.text("kept.deleteNow")) }
                    .buttonStyle(WebButton(isSmall: true))
                    .focused($focus, equals: .review)
                    .accessibilityIdentifier("kept-delete-now")
                }
            }
        }
        .foregroundStyle(scheme == .dark ? Look.Shade.amber200 : Look.Shade.amber800)
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(.horizontal, 16)
        .padding(.vertical, 12)
        .panel(Look.Shade.amber500.opacity(0.1), line: Look.Shade.amber500.opacity(0.3), radius: 6)
        .fixedSize(horizontal: false, vertical: true)
    }

    @ViewBuilder private func summary(_ changes: KeptChanges) -> some View {
        let date = Date(timeIntervalSince1970: Double(changes.endedAtMs) / 1000)
            .formatted(.dateTime.year().month(.wide).day().locale(language.locale))
        let count = Int(changes.count)
        let temporary = count - Int(changes.storedCount)
        Text(language.text("kept.observed \(date)")).paragraph(.sm)
            .accessibilityIdentifier("kept-date")
        Text(language.text(count == 1 ? "kept.single" : "kept.multiple \(count)")).paragraph(.sm)
            .accessibilityIdentifier("kept-count")
        if temporary > 0 {
            Text(language.text(temporary == 1 ? "kept.loss" : "kept.losses \(temporary)")).paragraph(.sm, .medium)
                .accessibilityIdentifier("kept-temporary")
        }
    }

    private var confirmation: some View {
        VStack(alignment: .leading, spacing: 8) {
            Text(language.text("kept.confirm")).paragraph(.sm, .medium)
            HStack {
                Button { cancel() } label: { Text(language.text("Cancel")) }
                    .buttonStyle(WebButton(isSmall: true))
                    .keyboardShortcut(.defaultAction)
                    .focused($focus, equals: .cancel)
                    .accessibilityIdentifier("kept-cancel")
                Button { delete() } label: { Text(language.text("kept.delete")) }
                    .buttonStyle(WebButton(kind: .danger, isSmall: true))
                    .accessibilityIdentifier("kept-delete")
                if state.deletingKeptChanges { ProgressView().controlSize(.small) }
            }
            .disabled(!canDelete)
        }
        .task {
            // The review button leaves the focus chain when these buttons appear.
            await KeyUse.afterViewUpdate()
            guard !Task.isCancelled, confirming, canDelete else { return }
            focus = .cancel
        }
        .onKeyPress(keys: [.return, .escape], phases: .down) { _ in cancel(); return .handled }
        .onExitCommand { cancel() }
    }

    private func cancel() {
        guard !state.deletingKeptChanges else { return }
        confirming = false
        focus = .review
    }

    private func load() async {
        guard current() else { return }
        let summary = try? await model.client.keptChanges(session: session)
        guard !Task.isCancelled, current() else { return }
        review = summary
    }

    private func delete() {
        guard confirming, canDelete, let review else { return }
        state.deletingKeptChanges = true
        // The core compares this exact ended session and reviewed batch again at deletion.
        Task {
            defer {
                confirming = false
                state.deletingKeptChanges = false
            }
            guard confirming, ready, self.review == review else { return }
            do {
                try await model.client.deleteKeptChanges(session: session, review: review)
                guard current() else { return }
                self.review = nil
                result = "kept.deleted"
            } catch {
                guard current() else { return }
                self.review = nil
                result = "kept.failed"
                await load()
            }
        }
    }
}

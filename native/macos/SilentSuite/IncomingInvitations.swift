// SPDX-License-Identifier: AGPL-3.0-only
import SwiftUI

private extension ReceivedInvitation {
    var issue: InvitationProblem? {
        if let problem { return problem }
        return sender.isEmpty || fingerprint.isEmpty ? .missingIdentity : nil
    }

    var canAccept: Bool { issue == nil && kind != nil }
}

struct IncomingInvitations: View {
    let model: AppModel
    let state: WindowState
    let session: SessionState
    let items: [ReceivedInvitation]
    let role: (SharingRole) -> String
    let kindName: (ListKind) -> String
    let current: () -> Bool
    let reload: () -> Void

    fileprivate struct Review: Identifiable {
        let id = UUID()
        let invitation: ReceivedInvitation
    }

    // The sheet may open before the parent redraws. Its actions need the live review ID.
    @MainActor @Observable
    fileprivate final class Presentation {
        var review: Review?
    }
    @State private var sheets = Presentation()
    @State private var consumed = false

    private var language: AppLanguage { state.language }
    private var active: Bool {
        current() && !consumed && !state.navigationBlocked && model.session == session &&
            (model.sync?.phase == .idle || model.sync?.phase == .syncing)
    }

    private var ready: Bool { active && model.sync?.phase == .idle }

    private func sender(_ item: ReceivedInvitation) -> String {
        item.sender.isEmpty ? language.string("sharing.unknownSender") : item.sender
    }

    var body: some View {
        @Bindable var presentation = sheets
        VStack(alignment: .leading, spacing: 12) {
            Text(language.text(items.count == 1 ? "sharing.incoming" : "Invitations for you (\(items.count))"))
                .line(.sm, .semibold).accessibilityAddTraits(.isHeader)
                .accessibilityIdentifier("inbox-heading")
            VStack(spacing: 0) {
                ForEach(items, id: \.checkId) { item in
                    if item.checkId != items.first?.checkId { Look.border.frame(height: 1) }
                    row(item)
                }
            }
            .panel(Look.background, radius: 8)
        }
        // A routine sync does not replace the reviewed snapshot. Keep the comparison
        // visible, but require idle sync again both at confirmation and at dispatch.
        .onChange(of: active) { if !active { sheets.review = nil } }
        .sheet(item: $presentation.review) { entry in
            let item = entry.invitation
            if active, sheets.review?.id == entry.id {
                if item.canAccept, let kind = item.kind {
                    SenderReview(invitation: item, language: language,
                                 access: kindName(kind) + " · " + role(item.role), ready: ready,
                                 close: { sheets.review = nil }, accept: {
                                     guard sheets.review?.id == entry.id else { return }
                                     answer(item, accept: true)
                                 })
                } else if let warning = declineWarning(item) {
                    SharingWarning(language: language, warning: warning, cancel: { sheets.review = nil }, confirm: {
                        guard sheets.review?.id == entry.id else { return }
                        answer(item, accept: false)
                    }, canConfirm: ready)
                }
            }
        }
    }

    private func declineWarning(_ item: ReceivedInvitation) -> SharingChange.Warning? {
        let prompt: LocalizedStringResource
        switch item.issue {
        case .missingIdentity:
            prompt = "The sender’s identity couldn’t be verified. Decline this invitation listed under \(sender(item)) (\(role(item.role)))?"
        case .unreadable:
            prompt = "This invitation from \(sender(item)) (\(role(item.role))) cannot be opened. Decline it?"
        case .ambiguous, nil: return nil
        }
        return SharingChange.Warning(prompt: prompt, button: "sharing.decline")
    }

    private func row(_ item: ReceivedInvitation) -> some View {
        HStack(spacing: 8) {
            VStack(alignment: .leading, spacing: 4) {
                Text(verbatim: sender(item) + " · " + role(item.role)).paragraph(.sm)
                if let kind = item.kind {
                    Text(verbatim: kindName(kind)).paragraph(.xs).foregroundStyle(Look.muted)
                        .accessibilityIdentifier("inbox-kind")
                }
                switch item.issue {
                case .ambiguous:
                    Text(language.text("sharing.ambiguous")).paragraph(.xs).foregroundStyle(Look.dangerText)
                        .accessibilityIdentifier("inbox-ambiguous")
                case .missingIdentity:
                    Text(language.text("sharing.missingIdentity")).paragraph(.xs).foregroundStyle(Look.dangerText)
                        .accessibilityIdentifier("inbox-missing-identity")
                case .unreadable:
                    Text(language.text("sharing.cannotOpen")).paragraph(.xs).foregroundStyle(Look.dangerText)
                        .accessibilityIdentifier("inbox-unreadable")
                case nil:
                    if item.kind == nil {
                        Text(language.text("sharing.unsupportedType")).paragraph(.xs).foregroundStyle(Look.muted)
                            .accessibilityIdentifier("inbox-unsupported")
                    }
                }
            }
            Spacer(minLength: 4)
            if item.issue != .ambiguous {
                Button {
                    guard ready, sheets.review == nil else { return }
                    if item.issue != nil {
                        sheets.review = Review(invitation: item)
                    } else {
                        answer(item, accept: false)
                    }
                } label: {
                    Text(language.text("sharing.decline"))
                }
                .buttonStyle(WebButton(isSmall: true))
                .accessibilityIdentifier(item.issue != nil ? "inbox-decline-problem" :
                    (item.kind == nil ? "inbox-decline-unsupported" : "inbox-decline"))
            }
            if item.canAccept {
                Button {
                    guard ready, sheets.review == nil else { return }
                    sheets.review = Review(invitation: item)
                } label: {
                    Text(language.text("sharing.review"))
                }
                .buttonStyle(WebButton(kind: .main, isSmall: true))
                .accessibilityIdentifier("inbox-review")
            }
        }
        .padding(.horizontal, 12).padding(.vertical, 10)
        .disabled(!ready)
    }

    private func answer(_ item: ReceivedInvitation, accept: Bool) {
        guard ready, items.contains(item), item.issue != .ambiguous else { return }
        if accept {
            guard item.canAccept, sheets.review?.invitation == item else { return }
        } else if item.issue != nil {
            guard declineWarning(item) != nil, sheets.review?.invitation == item else { return }
        } else if sheets.review != nil { return }
        // Each read replaces the core checks. Retire this snapshot before yielding, even on failure.
        consumed = true
        sheets.review = nil
        let owner = model.preferences
        state.sendingInvitation = true
        Task {
            defer { state.sendingInvitation = false }
            let status: ListStatus
            if current(), model.sync?.phase == .idle, model.preferences === owner, model.session == session {
                do {
                    status = try await model.client.answerInvitation(session: session, checkId: item.checkId, accept: accept)
                } catch let error as CoreError {
                    if case .Internal = error { status = .unconfirmed } else { status = .refused }
                } catch {
                    status = .unconfirmed
                }
            } else {
                status = .refused
            }
            guard model.preferences === owner else { return }
            owner.invitationResults = [message(status, item, accept: accept)]
            reload()
        }
    }

    private func message(_ status: ListStatus, _ item: ReceivedInvitation, accept: Bool) -> LocalizedStringResource {
        switch status {
        case .done:
            if item.issue != nil { return "sharing.declinedProblem" }
            return accept ? "sharing.accepted" : "Declined the invitation from \(item.sender)."
        case .conflict:
            return "sharing.invitationChanged"
        case .refused:
            return accept ? "sharing.failed" : "sharing.declineFailed"
        case .unconfirmed:
            if item.issue != nil { return "sharing.problemUnconfirmed" }
            return accept
                ? "Acceptance of the invitation from \(item.sender) is unconfirmed. Check your shared collections before trying again."
                : "Declining the invitation from \(item.sender) is unconfirmed. Refresh and check your invitations before trying again."
        }
    }
}

private struct SenderReview: View {
    let invitation: ReceivedInvitation
    let language: AppLanguage
    let access: String
    let ready: Bool
    let close: () -> Void
    let accept: () -> Void
    @State private var compared = false
    @FocusState private var cancelFocused: Bool

    var body: some View {
        VStack(alignment: .leading, spacing: 16) {
            HStack {
                Text(language.text("sharing.verify")).line(.sm, .semibold).accessibilityAddTraits(.isHeader)
                Spacer()
                if !ready { Text(language.text("sharing.syncing")).line(.xs).foregroundStyle(Look.muted) }
            }
            ScrollView {
                VStack(alignment: .leading, spacing: 8) {
                    Text(verbatim: invitation.sender + " · " + access).paragraph(.sm, .medium)
                    Text(language.text("sharing.verifyHint")).paragraph(.xs).foregroundStyle(Look.muted)
                }
                .frame(maxWidth: .infinity, alignment: .leading)
            }
            .frame(height: 148)
            .scrollBounceBehavior(.basedOnSize)
            InvitationFingerprint(fingerprint: invitation.fingerprint, language: language, compared: $compared)
            HStack(spacing: 8) {
                Spacer()
                Button { close() } label: { Text(language.text("sharing.cancel")) }
                    .buttonStyle(WebButton(isSmall: true))
                    .keyboardShortcut(.cancelAction)
                    .focused($cancelFocused)
                    .accessibilityIdentifier("inbox-cancel")
                Button {
                    guard ready, compared else { return }
                    compared = false
                    accept()
                } label: { Text(language.text("sharing.confirm")) }
                .buttonStyle(WebButton(kind: .main, isSmall: true))
                .disabled(!ready || !compared)
                .accessibilityIdentifier("inbox-accept")
            }
        }
        .padding(24)
        .frame(width: 448)
        .background(Look.background)
        .foregroundStyle(Look.foreground)
        .task {
            await Task.yield()
            if !Task.isCancelled { cancelFocused = true }
        }
    }
}

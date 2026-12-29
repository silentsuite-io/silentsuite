// SPDX-License-Identifier: AGPL-3.0-only
import SwiftUI

struct IncomingInvitations: View {
    let model: AppModel
    let state: WindowState
    let session: SessionState
    let items: [ReceivedInvitation]
    let role: (SharingRole) -> String
    let current: () -> Bool
    let reload: () -> Void

    private struct Review: Identifiable {
        let id = UUID()
        let invitation: ReceivedInvitation
    }

    @State private var review: Review?
    @State private var consumed = false

    private var language: AppLanguage { state.language }
    private var ready: Bool { current() && !consumed && !state.navigationBlocked }

    var body: some View {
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
        .onChange(of: ready) { if !ready { review = nil } }
        .sheet(item: $review) { entry in
            SenderReview(invitation: entry.invitation, language: language, access: role(entry.invitation.role),
                         close: { review = nil }, accept: {
                             guard review?.id == entry.id else { return }
                             answer(entry.invitation, accept: true)
                         })
                .disabled(!ready || review?.id != entry.id)
        }
    }

    private func row(_ item: ReceivedInvitation) -> some View {
        HStack(spacing: 8) {
            VStack(alignment: .leading, spacing: 4) {
                Text(verbatim: item.sender + " · " + role(item.role)).paragraph(.sm)
                if item.kind == nil {
                    Text(language.text("sharing.unsupportedType")).paragraph(.xs).foregroundStyle(Look.muted)
                        .accessibilityIdentifier("inbox-unsupported")
                } else if item.fingerprint.isEmpty {
                    Text(language.text("sharing.missingKey")).paragraph(.xs).foregroundStyle(Look.dangerText)
                }
            }
            Spacer(minLength: 4)
            Button { answer(item, accept: false) } label: {
                Text(language.text("sharing.decline"))
            }
            .buttonStyle(WebButton(isSmall: true))
            .accessibilityIdentifier(item.kind == nil ? "inbox-decline-unsupported" : "inbox-decline")
            if item.kind != nil {
                Button {
                    guard ready, review == nil else { return }
                    review = Review(invitation: item)
                } label: {
                    Text(language.text("sharing.review"))
                }
                .buttonStyle(WebButton(kind: .main, isSmall: true))
                .disabled(item.fingerprint.isEmpty)
                .accessibilityIdentifier("inbox-review")
            }
        }
        .padding(.horizontal, 12).padding(.vertical, 10)
        .disabled(!ready)
    }

    private func answer(_ item: ReceivedInvitation, accept: Bool) {
        guard ready, items.contains(item), model.session == session else { return }
        if accept {
            guard item.kind != nil, !item.fingerprint.isEmpty, review?.invitation == item else { return }
        } else if review != nil { return }
        // Each read replaces the core checks. Retire this snapshot before yielding, even on failure.
        consumed = true
        review = nil
        let owner = model.preferences
        state.sendingInvitation = true
        Task {
            defer { state.sendingInvitation = false }
            let status: ListStatus
            if current(), model.preferences === owner, model.session == session {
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
            return accept ? "sharing.accepted" : "Declined the invitation from \(item.sender)."
        case .conflict:
            return "sharing.invitationChanged"
        case .refused:
            return accept ? "sharing.failed" : "sharing.declineFailed"
        case .unconfirmed:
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
    let close: () -> Void
    let accept: () -> Void
    @State private var compared = false
    @FocusState private var cancelFocused: Bool

    var body: some View {
        VStack(alignment: .leading, spacing: 16) {
            Text(language.text("sharing.verify")).line(.sm, .semibold).accessibilityAddTraits(.isHeader)
            ScrollView {
                VStack(alignment: .leading, spacing: 8) {
                    Text(verbatim: invitation.sender + " · " + access).paragraph(.sm, .medium)
                    Text(language.text("sharing.verifyHint")).paragraph(.xs).foregroundStyle(Look.muted)
                }
                .frame(maxWidth: .infinity, alignment: .leading)
            }
            .frame(height: 130)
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
                    guard compared else { return }
                    compared = false
                    accept()
                } label: { Text(language.text("sharing.confirm")) }
                .buttonStyle(WebButton(kind: .main, isSmall: true))
                .disabled(!compared)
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

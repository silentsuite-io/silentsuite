// SPDX-License-Identifier: AGPL-3.0-only
import SwiftUI

enum SharingChange {
    case cancel(SentInvitation)
    case member(SharingMember, SharingRole?)
    case leave

    struct Warning {
        let prompt: LocalizedStringResource
        let button: LocalizedStringResource
    }

    func warning(_ name: String) -> Warning? {
        switch self {
        case .member(let member, .admin):
            Warning(prompt: "Make \(member.username) an admin of \(name)? Admins can invite and remove people, including you.",
                    button: "sharing.makeAdmin")
        case .member(let member, nil):
            Warning(prompt: "Remove \(member.username) from \(name)? Removing someone does not revoke a key they already received.",
                    button: "sharing.remove")
        case .leave:
            Warning(prompt: "Leave shared \(name)? This removes it from this account.", button: "sharing.leave")
        default: nil
        }
    }

    func result(_ status: ListStatus, for name: String) -> LocalizedStringResource {
        switch status {
        case .conflict: return "Sharing changed for \(name). Review the refreshed list."
        case .refused: return "Couldn’t change sharing for \(name). Check your access and connection."
        case .unconfirmed: return "Sharing change for \(name) unconfirmed. Check who has access before trying again."
        case .done:
            switch self {
            case .cancel(let sent): return "Cancelled the invite for \(sent.username) to \(name)."
            case .leave: return "Left \(name)."
            case .member(let member, let role):
                switch role {
                case .admin: return "\(member.username) is now an admin of \(name)."
                case .editor: return "\(member.username) can now edit \(name)."
                case .reader: return "\(member.username) can now only view \(name)."
                case nil: return "Removed \(member.username) from \(name)."
                }
            }
        }
    }
}

struct SharingWarning: View {
    let language: AppLanguage
    let warning: SharingChange.Warning
    let cancel: () -> Void
    let confirm: () -> Void
    var canConfirm = true
    @FocusState private var cancelFocused: Bool

    var body: some View {
        VStack(alignment: .leading, spacing: 20) {
            ScrollView {
                Text(language.text(warning.prompt)).paragraph(.sm)
                    .frame(maxWidth: .infinity, alignment: .leading)
            }
            .frame(height: 110)
            .scrollBounceBehavior(.basedOnSize)
            HStack(spacing: 8) {
                if !canConfirm { Text(language.text("sharing.syncing")).line(.xs).foregroundStyle(Look.muted) }
                Spacer()
                Button { cancel() } label: { Text(language.text("sharing.cancel")) }
                    .buttonStyle(WebButton(isSmall: true))
                    .keyboardShortcut(.cancelAction)
                    .focused($cancelFocused)
                    .accessibilityIdentifier("sharing-back")
                Button { confirm() } label: { Text(language.text(warning.button)) }
                    .buttonStyle(WebButton(kind: .main, isSmall: true))
                    .disabled(!canConfirm)
                    .accessibilityIdentifier("sharing-confirm")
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

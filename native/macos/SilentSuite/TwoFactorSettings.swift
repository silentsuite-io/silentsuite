// SPDX-License-Identifier: AGPL-3.0-only
import SwiftUI

struct TwoFactorSettings: View {
    let model: AppModel
    let state: WindowState

    private struct Request: Equatable {
        let session: SessionState
        let owner: ObjectIdentifier
        let refresh: Int
    }

    private enum Check {
        case checking, unavailable, unsupported
        case confirmed(TwoFactorStatus)
    }

    @State private var refresh = 0
    @State private var response: (key: Request, check: Check)?

    private var language: AppLanguage { state.language }
    private var request: Request? {
        guard state.area == .settings, state.settingsTopic == .security, !state.isSigningInAgain,
              !model.preferences.signingOut, !model.isLocked, let session = model.session,
              case .signedIn(_, _, _, let access, _) = session, access != .unconfirmed else { return nil }
        return Request(session: session, owner: ObjectIdentifier(model.preferences), refresh: refresh)
    }

    private func load(_ key: Request?) async {
        guard !Task.isCancelled, key == request else { return }
        response = nil
        guard let key else { return }
        let check: Check
        do {
            // Only a successful read can say protection is off. A missing endpoint is distinct
            // from an unanswered request and from a server that has disabled new enrollment.
            if let status = try await model.client.twoFactorStatus(session: key.session) {
                check = .confirmed(status)
            } else {
                check = .unsupported
            }
        } catch {
            check = .unavailable
        }
        guard !Task.isCancelled, request == key else { return }
        response = (key, check)
    }

    private func check(for key: Request?) -> Check {
        guard let key else { return .unavailable }
        guard let response, response.key == key else { return .checking }
        return response.check
    }

    var body: some View {
        let key = request
        HStack(spacing: 16) {
            VStack(alignment: .leading, spacing: 6) {
                switch check(for: key) {
                case .checking:
                    Text(language.text("twoFactor.checking")).paragraph(.xs).foregroundStyle(Look.muted)
                        .accessibilityIdentifier("two-factor-checking")
                case .unavailable:
                    Text(language.text("twoFactor.failed")).paragraph(.xs).foregroundStyle(Look.dangerText)
                        .accessibilityIdentifier("two-factor-unavailable")
                case .unsupported:
                    Text(language.text("twoFactor.unsupported")).paragraph(.xs)
                        .accessibilityIdentifier("two-factor-unsupported")
                case .confirmed(let status):
                    confirmed(status)
                }
                Text(language.text("Manage authenticator codes and recovery codes in the web app."))
                    .paragraph(.xs).foregroundStyle(Look.muted)
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            if let key {
                Button {
                    guard key == request, response?.key == key else { return }
                    refresh += 1
                } label: {
                    HStack(spacing: 6) {
                        Icon(.refreshCw, 14)
                        Text(language.text("twoFactor.refresh"))
                    }
                }
                .buttonStyle(WebButton(isSmall: true))
                .disabled(response?.key != key)
                .accessibilityIdentifier("two-factor-refresh")
            }
        }
        .task(id: key) { await load(key) }
    }

    @ViewBuilder private func confirmed(_ status: TwoFactorStatus) -> some View {
        if status.enabled {
            Text(language.text("twoFactor.on")).line(.xs, .medium).foregroundStyle(Look.primaryText)
                .accessibilityIdentifier("two-factor-on")
            let count = String(status.recoveryCodesRemaining)
            Text(language.text("Recovery codes left: \(count)")).paragraph(.xs)
                .accessibilityIdentifier("two-factor-count")
            if status.recoveryCodesRemaining <= 2 {
                Text(language.text("twoFactor.low")).paragraph(.xs)
            }
        } else {
            Text(language.text("twoFactor.off")).line(.xs, .medium)
                .accessibilityIdentifier("two-factor-off")
            Text(language.text(status.enrollmentAvailable ? "twoFactor.hint" : "twoFactor.noEnrollment"))
                .paragraph(.xs).foregroundStyle(Look.muted)
        }
    }
}

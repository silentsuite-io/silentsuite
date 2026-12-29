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

    @State private var flow: TwoFactorFlow?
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
        VStack(alignment: .leading, spacing: 12) {
            // Do not show the old status behind a successful setup. Wait until the user
            // has saved the codes before a new read could end the session.
            if let flow, flow.current, !flow.codes.isEmpty {
                Text(language.text("twoFactor.on")).line(.xs, .medium).foregroundStyle(Look.primaryText)
            } else {
                statusRow(key)
                if let key, case .confirmed(let status) = check(for: key),
                   TwoFactorFlow.selfHosted(key.session), status.enabled || status.enrollmentAvailable {
                    if TwoFactorFlow.available(model, state, session: key.session) {
                        HStack(spacing: 8) {
                            if status.enabled {
                                action(.replace, status, key)
                                action(.disable, status, key)
                            } else {
                                action(.enable, status, key)
                            }
                        }
                    } else {
                        Text(language.text(TwoFactorFlow.waitReason(model))).paragraph(.xs).foregroundStyle(Look.muted)
                    }
                }
            }
            if flow == nil, let key, let notice = model.preferences.twoFactorNotice {
                VStack(alignment: .leading, spacing: 6) {
                    Text(language.text(notice)).paragraph(.sm)
                        .accessibilityIdentifier("two-factor-notice")
                    Button {
                        if request == key { model.preferences.twoFactorNotice = nil }
                    } label: {
                        Text(language.text("twoFactor.close"))
                    }.buttonStyle(WebButton(isSmall: true))
                }
            }
        }
        .task(id: key) { if flow == nil { await load(key) } }
        .sheet(item: $flow) { item in
            TwoFactorSheet(flow: item)
        }
        .onChange(of: flow?.closed) {
            guard let flow, flow.closed else { return }
            if flow.needsReload { refresh += 1 }
            self.flow = nil
        }
        .onDisappear {
            flow?.close()
            flow = nil
        }
    }

    private func action(_ action: TwoFactorFlow.Action, _ status: TwoFactorStatus, _ key: Request) -> some View {
        Button {
            guard flow == nil, !state.navigationBlocked, request == key,
                  case .confirmed(let current) = check(for: key), current == status,
                  TwoFactorFlow.available(model, state, session: key.session) else { return }
            let item = TwoFactorFlow(model: model, state: state, session: key.session, status: current, action: action)
            state.securitySheet = (item.id, key.session)
            flow = item
        } label: {
            Text(language.text(action.title))
        }
        .buttonStyle(WebButton(kind: action == .enable ? .main : .quiet, isSmall: true))
        .accessibilityIdentifier("two-factor-" + action.rawValue)
    }

    private func statusRow(_ key: Request?) -> some View {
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
                if !TwoFactorFlow.selfHosted(model.session) {
                    Text(language.text("Manage authenticator codes and recovery codes in the web app."))
                        .paragraph(.xs).foregroundStyle(Look.muted)
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            if let key {
                Button {
                    guard flow == nil, key == request, response?.key == key else { return }
                    refresh += 1
                } label: {
                    HStack(spacing: 6) {
                        Icon(.refreshCw, 14)
                        Text(language.text("twoFactor.refresh"))
                    }
                }
                .buttonStyle(WebButton(isSmall: true))
                .disabled(flow != nil || response?.key != key)
                .accessibilityIdentifier("two-factor-refresh")
            }
        }
    }

    @ViewBuilder private func confirmed(_ status: TwoFactorStatus) -> some View {
        if status.enabled {
            Text(language.text("twoFactor.on")).line(.xs, .medium).foregroundStyle(Look.primaryText)
                .accessibilityIdentifier("two-factor-on")
            let count = String(status.recoveryCodesRemaining)
            Text(language.text("Recovery codes left: \(count)")).paragraph(.xs)
                .accessibilityIdentifier("two-factor-count")
            if status.recoveryCodesRemaining <= 2 {
                Text(language.text(TwoFactorFlow.selfHosted(model.session) ? "twoFactor.lowHere" : "twoFactor.low")).paragraph(.xs)
            }
        } else {
            Text(language.text("twoFactor.off")).line(.xs, .medium)
                .accessibilityIdentifier("two-factor-off")
            Text(language.text(status.enrollmentAvailable ? "twoFactor.hint" : "twoFactor.noEnrollment"))
                .paragraph(.xs).foregroundStyle(Look.muted)
        }
    }
}

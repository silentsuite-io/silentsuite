// SPDX-License-Identifier: AGPL-3.0-only
import SwiftUI

/// Only this presentation owns the setup key, entered factor and one-time recovery list.
/// The account retains just a localized outcome, even if the session ends during a request.
@MainActor @Observable
final class TwoFactorFlow: Identifiable {
    enum Action: String {
        case enable, replace, disable

        var title: LocalizedStringResource {
            switch self {
            case .enable: "twoFactor.turnOn"
            case .replace: "twoFactor.newCodes"
            case .disable: "twoFactor.turnOff"
            }
        }

        var warning: LocalizedStringResource {
            switch self {
            case .enable: "twoFactor.setupHint"
            case .replace: "twoFactor.replaceHint"
            case .disable: "twoFactor.disableHint"
            }
        }
    }

    let id = UUID()
    let action: Action
    private let model: AppModel
    private let state: WindowState
    private let session: SessionState
    private let status: TwoFactorStatus
    private let owner: AccountPreferences
    private(set) var closed = false
    private(set) var busy = false
    private(set) var needsReload = false
    private(set) var setup: TwoFactorSetup?
    private(set) var codes: [String] = []
    private(set) var problem: LocalizedStringResource?
    var acknowledged = false
    var saved = false
    var code = ""
    var method = TwoFactorMethod.authenticatorCode {
        didSet {
            code = ""
            problem = nil
        }
    }

    init(model: AppModel, state: WindowState, session: SessionState, status: TwoFactorStatus, action: Action) {
        self.model = model
        self.state = state
        self.session = session
        self.status = status
        self.action = action
        owner = model.preferences
    }

    static func selfHosted(_ session: SessionState?) -> Bool {
        guard case .signedIn(_, _, false, .readWrite, _) = session else { return false }
        return !CommandLine.arguments.contains("--demo")
    }

    static func available(_ model: AppModel, _ state: WindowState, session: SessionState) -> Bool {
        guard selfHosted(session), model.session == session, !model.isLocked, !model.failed,
              !model.preferences.signingOut, !model.preferences.busy, state.canOpenAccountSettings(model),
              state.area == .settings, state.settingsTopic == .security, !state.contentBlocked,
              let sync = model.sync, sync.phase == .idle, sync.lastSynced != nil,
              sync.copyState == .kept || sync.copyState == .notKept else { return false }
        return sync.waitingChanges == 0 && model.waiting.isEmpty
    }

    static func waitReason(_ model: AppModel) -> LocalizedStringResource {
        if model.sync?.phase == .offline { return "twoFactor.offline" }
        if model.failed || model.sync == nil || model.sync?.phase == .failed { return "twoFactor.syncFailed" }
        return "twoFactor.wait"
    }

    var language: AppLanguage { state.language }
    var waitReason: LocalizedStringResource { Self.waitReason(model) }

    private var canKeepForm: Bool { model.session == session && !model.failed }

    var current: Bool {
        guard !closed, state.securitySheet?.id == id, state.area == .settings, state.settingsTopic == .security,
              !state.isSigningInAgain, model.preferences === owner, !owner.signingOut, !model.isLocked,
              state.settingsIdentity(model.session) == session else { return false }
        // A local calendar error must not discard the only copy of a successful reply.
        // This exception is for receipt delivery only. Every write still needs available().
        if !codes.isEmpty || (busy && needsReload) { return true }
        return canKeepForm
    }

    var ready: Bool {
        current && Self.available(model, state, session: session) &&
            (action == .enable ? !status.enabled && status.enrollmentAvailable : status.enabled)
    }

    var starting: Bool { action == .enable && setup == nil }
    var allowsRecovery: Bool { action != .enable && status.recoveryCodesRemaining > 0 }

    private var factor: String? {
        switch method {
        case .authenticatorCode:
            return code.utf8.count == 6 && code.utf8.allSatisfy { (48...57).contains($0) } ? code : nil
        case .recoveryCode:
            let value = code.trimmingCharacters(in: .whitespacesAndNewlines)
            return allowsRecovery && !value.isEmpty ? value : nil
        }
    }

    var canSubmit: Bool {
        ready && !busy && acknowledged && codes.isEmpty && (starting || factor != nil)
    }

    private func discard(_ setupID: String) {
        let client = model.client
        Task { try? await client.cancelTwoFactorSetup(setupId: setupID) }
    }

    func close() {
        closed = true
        code = ""
        codes = []
        if let setup {
            self.setup = nil
            discard(setup.setupId)
        }
        if !busy && state.securitySheet?.id == id { state.securitySheet = nil }
    }

    func finish() {
        guard current, !busy, !codes.isEmpty, saved else { return }
        owner.twoFactorNotice = action == .enable ? "twoFactor.enabled" : "twoFactor.replaced"
        close()
    }

    func submit() {
        guard canSubmit else { return }
        let proof = factor
        let selected = method
        code = ""
        problem = nil
        busy = true
        Task {
            defer {
                busy = false
                if closed { close() }
            }
            guard ready else {
                if current { problem = waitReason } else { close() }
                return
            }
            if starting {
                do {
                    let result = try await model.client.startTwoFactor(session: session)
                    guard current else { discard(result.setupId); close(); return }
                    setup = result
                } catch CoreError.InvalidInput("two-factor status changed") {
                    statusChanged()
                } catch {
                    guard current else { close(); return }
                    acknowledged = false
                    problem = "twoFactor.startFailed"
                }
                return
            }
            guard let proof else { return }
            needsReload = true
            do {
                let result: TwoFactorChange
                switch action {
                case .enable:
                    guard let setupID = setup?.setupId, selected == .authenticatorCode else { return }
                    result = try await model.client.confirmTwoFactorSetup(session: session, setupId: setupID, code: proof)
                case .replace:
                    result = try await model.client.renewRecoveryCodes(session: session, method: selected, code: proof)
                case .disable:
                    result = try await model.client.turnOffTwoFactor(session: session, method: selected, code: proof)
                }
                receive(result)
            } catch let error as CoreError {
                guard model.preferences === owner else { close(); return }
                switch error {
                case .WrongTwoFactorCode where current: rejected("twoFactor.errInvalid")
                case .TooManyAttempts where current: rejected("twoFactor.errRateLimited")
                case .Internal: receive(.unconfirmed)
                case .InvalidInput("two-factor status changed"):
                    statusChanged()
                case .InvalidInput("two-factor setup expired") where action == .enable:
                    owner.twoFactorNotice = "twoFactor.errEnrollExpired"
                    close()
                default:
                    owner.twoFactorNotice = "twoFactor.failedChange"
                    close()
                }
            } catch {
                receive(.unconfirmed)
            }
        }
    }

    private func rejected(_ reason: LocalizedStringResource) {
        // The temporary receipt guard ends with busy. Keep the outcome if the form must close.
        if canKeepForm {
            problem = reason
        } else {
            owner.twoFactorNotice = reason
            close()
        }
    }

    private func statusChanged() {
        if model.preferences === owner { owner.twoFactorNotice = "twoFactor.statusChanged" }
        needsReload = true
        close()
    }

    private func receive(_ result: TwoFactorChange) {
        guard model.preferences === owner else { close(); return }
        switch result {
        case .enabled(let values) where action != .disable && !values.isEmpty:
            // If interrupted before acknowledgement, never imply the user retained a copy.
            owner.twoFactorNotice = "twoFactor.codesInterrupted"
            guard current else { close(); return }
            setup = nil
            codes = values
        case .disabled where action == .disable:
            owner.twoFactorNotice = "twoFactor.disabled"
            close()
        default:
            switch action {
            case .enable: owner.twoFactorNotice = "twoFactor.enableUnknown"
            case .replace: owner.twoFactorNotice = "twoFactor.replaceUnknown"
            case .disable: owner.twoFactorNotice = "twoFactor.disableUnknown"
            }
            close()
        }
    }
}

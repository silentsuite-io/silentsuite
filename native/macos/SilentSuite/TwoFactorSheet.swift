// SPDX-License-Identifier: AGPL-3.0-only
import SwiftUI

struct TwoFactorSheet: View {
    @Bindable var flow: TwoFactorFlow
    @FocusState private var cancelFocused: Bool
    private var language: AppLanguage { flow.language }

    var body: some View {
        VStack(alignment: .leading, spacing: 16) {
            if flow.current {
                if flow.codes.isEmpty {
                    change
                } else {
                    recovery
                }
            }
        }
        .padding(24)
        .frame(width: 472)
        .background(Look.background)
        .foregroundStyle(Look.foreground)
        .interactiveDismissDisabled()
        .background(WindowReader { window in
            window.isRestorable = false
            if window.sheetParent != nil {
                window.standardWindowButton(.closeButton)?.isEnabled = false
            }
        })
        .onChange(of: flow.current, initial: true) {
            if !flow.current { flow.close() }
        }
        .onDisappear { flow.close() }
        .task {
            await Task.yield()
            if !Task.isCancelled { cancelFocused = true }
        }
    }

    @ViewBuilder private var change: some View {
        Text(language.text(flow.action.title)).line(.base, .semibold).accessibilityAddTraits(.isHeader)
        if flow.busy {
            ProgressView().controlSize(.small)
        } else {
            Text(language.text(flow.action.warning)).paragraph(.sm)
            Text(language.text("twoFactor.sessions")).paragraph(.sm)
                .accessibilityIdentifier("two-factor-sessions")
            if let setup = flow.setup {
                Text(language.text("twoFactor.manual")).paragraph(.sm)
                secret(grouped(setup.secret))
            }
            if !flow.starting { factor }
            if flow.setup == nil {
                Toggle(isOn: $flow.acknowledged) {
                    Text(language.text("twoFactor.understand")).paragraph(.sm)
                }
                .toggleStyle(WebCheckbox())
                .accessibilityIdentifier("two-factor-understand")
            }
            if !flow.ready {
                Text(language.text(flow.waitReason)).paragraph(.xs).foregroundStyle(Look.muted)
            } else if let problem = flow.problem {
                Text(language.text(problem)).paragraph(.sm).foregroundStyle(Look.dangerText)
            }
        }
        HStack(spacing: 8) {
            Spacer()
            Button {
                guard !flow.busy, flow.codes.isEmpty else { return }
                flow.close()
            } label: { Text(language.text("twoFactor.cancel")) }
                .buttonStyle(WebButton(isSmall: true))
                .keyboardShortcut(.cancelAction)
                .focused($cancelFocused)
                .disabled(flow.busy)
                .accessibilityIdentifier("two-factor-cancel")
            Button { flow.submit() } label: {
                Text(language.text(flow.starting ? "twoFactor.start" : "twoFactor.confirm"))
            }
            .buttonStyle(WebButton(kind: .main, isSmall: true))
            .disabled(!flow.canSubmit)
            .accessibilityIdentifier("two-factor-submit")
        }
    }

    @ViewBuilder private var factor: some View {
        if flow.allowsRecovery {
            Picker(selection: $flow.method) {
                Text(language.text("twoFactor.authenticator")).tag(TwoFactorMethod.authenticatorCode)
                Text(language.text("twoFactor.recovery")).tag(TwoFactorMethod.recoveryCode)
            } label: { Text(language.text("twoFactor.method")) }
            .pickerStyle(.segmented)
            .labelsHidden()
        }
        let hint: LocalizedStringResource = flow.method == .authenticatorCode ? "twoFactor.enterTotp" : "twoFactor.enterRecovery"
        Text(language.text(hint)).paragraph(.sm)
        SecureField("", text: $flow.code)
            .accessibilityLabel(Text(language.text(hint)))
            .textContentType(.oneTimeCode)
            .autocorrectionDisabled()
            .privacySensitive()
            .controlSize(.large)
            .id(flow.method)
    }

    private func grouped(_ key: String) -> String {
        var result = ""
        for (index, letter) in key.enumerated() {
            if index > 0 && index.isMultiple(of: 4) { result.append(" ") }
            result.append(letter)
        }
        return result
    }

    // Keep setup and recovery material out of clipboard history, Universal Clipboard
    // and exported files. The user transcribes it before acknowledging the receipt.
    private func secret(_ value: String) -> some View {
        Text(verbatim: value)
            .font(.system(size: 15, weight: .medium, design: .monospaced))
            .fixedSize(horizontal: false, vertical: true)
            .textSelection(.disabled)
            .privacySensitive()
            .padding(12)
            .frame(maxWidth: .infinity, alignment: .leading)
            .panel(Look.surface, radius: 8)
    }

    @ViewBuilder private var recovery: some View {
        Text(language.text("twoFactor.codesTitle")).line(.base, .semibold).accessibilityAddTraits(.isHeader)
        Text(language.text("twoFactor.codesHint")).paragraph(.sm)
        Text(language.text("twoFactor.changedSessions")).paragraph(.xs)
        ScrollView {
            secret(flow.codes.joined(separator: "\n"))
        }
        .frame(height: 228)
        .scrollBounceBehavior(.basedOnSize)
        Toggle(isOn: $flow.saved) {
            Text(language.text("twoFactor.saved")).paragraph(.sm)
        }
        .toggleStyle(WebCheckbox())
        HStack {
            Spacer()
            Button { flow.finish() } label: { Text(language.text("twoFactor.done")) }
                .buttonStyle(WebButton(kind: .main, isSmall: true))
                .disabled(!flow.saved)
        }
    }
}

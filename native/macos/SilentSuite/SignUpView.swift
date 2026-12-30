// SPDX-License-Identifier: AGPL-3.0-only
import SwiftUI

/// A separate form for open registration. Login credentials never seed these fields.
struct SignUpView: View {
    let model: AppModel
    let state: WindowState
    let cancel: () -> Void
    let signIn: (String, String, Bool, LocalizedStringResource) -> Void

    @State private var server: String
    @State private var remember: Bool
    @State private var email = ""
    @State private var confirmEmail = ""
    @State private var password = ""
    @State private var confirmPassword = ""
    @State private var problem: LocalizedStringResource?
    @FocusState private var focus: Field?

    private enum Field: String { case server, email, confirmEmail, password, confirmPassword }
    private var language: AppLanguage { state.language }

    init(model: AppModel, state: WindowState, server: String, remember: Bool,
         cancel: @escaping () -> Void,
         signIn: @escaping (String, String, Bool, LocalizedStringResource) -> Void) {
        self.model = model
        self.state = state
        self.cancel = cancel
        self.signIn = signIn
        _server = State(initialValue: Self.validServer(server) ? server : "")
        _remember = State(initialValue: remember)
    }

    private var address: String { server.trimmingCharacters(in: .whitespacesAndNewlines) }
    private var identifier: String { email.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() }
    private var repeated: String { confirmEmail.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() }

    static func isHosted(_ input: String) -> Bool {
        guard let host = URLComponents(string: input.trimmingCharacters(in: .whitespacesAndNewlines))?.host else {
            return false
        }
        let name = host.lowercased().trimmingCharacters(in: CharacterSet(charactersIn: "."))
        return name == "silentsuite.io" || name.hasSuffix(".silentsuite.io")
    }

    private static func validServer(_ input: String) -> Bool {
        let url = input.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !url.contains("\\"), !url.contains(where: { $0.isWhitespace }),
              let parts = URLComponents(string: url), parts.scheme?.lowercased() == "https",
              let host = parts.host, !host.isEmpty, parts.user == nil, parts.password == nil,
              parts.query == nil, parts.fragment == nil, !isHosted(url) else { return false }
        return true
    }

    private func validEmail(_ value: String) -> Bool {
        value.range(of: #"^(?!\.)(?!.*\.\.)[a-z0-9_'+.\-]*[a-z0-9_+\-]@([a-z0-9][a-z0-9\-]*\.)+[a-z]{2,}$"#,
                    options: .regularExpression) != nil
    }

    private var checks: [(label: LocalizedStringResource, met: Bool)] {
        [
            ("signup.length", password.utf16.count >= 8),
            ("signup.upper", password.utf8.contains { (65...90).contains($0) }),
            ("signup.lower", password.utf8.contains { (97...122).contains($0) }),
            ("signup.number", password.utf8.contains { (48...57).contains($0) }),
        ]
    }

    private var invalid: LocalizedStringResource? {
        if Self.isHosted(address) { return "signup.browser" }
        if !server.isEmpty && !Self.validServer(address) { return "signup.badServer" }
        if (!email.isEmpty && !validEmail(identifier)) || (!confirmEmail.isEmpty && !validEmail(repeated)) {
            return "signup.badEmail"
        }
        if !repeated.isEmpty && identifier != repeated { return "signup.emailsDiffer" }
        // Swift String equality would also accept canonically equivalent but different passwords.
        if !confirmPassword.isEmpty && !password.utf8.elementsEqual(confirmPassword.utf8) { return "signup.passwordsDiffer" }
        return nil
    }

    private var complete: Bool {
        !address.isEmpty && !identifier.isEmpty && !repeated.isEmpty && !confirmPassword.isEmpty &&
            invalid == nil && checks.allSatisfy { $0.met }
    }

    var body: some View {
        VStack(spacing: 12) {
            VStack(spacing: 6) {
                Text(language.text("signup.title")).line(.xl, .semibold).accessibilityAddTraits(.isHeader)
                Text(language.text("signup.subtitle")).paragraph(.sm).foregroundStyle(Look.muted)
            }
            input(.server, "signup.server", $server)
            Text(language.text("signup.open")).paragraph(.xs).foregroundStyle(Look.muted)
                .frame(maxWidth: .infinity, alignment: .leading)
            input(.email, "Email", $email)
            input(.confirmEmail, "signup.confirmEmail", $confirmEmail)
            input(.password, "signup.password", $password)
            if !password.isEmpty { strength }
            input(.confirmPassword, "signup.confirmPassword", $confirmPassword)
            Toggle(isOn: $remember) { Text(language.text("signup.remember")).line(.sm) }
                .toggleStyle(WebCheckbox())
                .frame(maxWidth: .infinity, alignment: .leading)
                .accessibilityIdentifier("signup-remember")
            if let message = problem ?? invalid {
                Text(language.text(message)).paragraph(.sm).foregroundStyle(Look.dangerText)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .accessibilityIdentifier("signup-error")
            }
            HStack(spacing: 12) {
                Button {
                    guard !state.registering else { return }
                    clearPasswords()
                    cancel()
                } label: { Text(language.text("Cancel")) }
                .keyboardShortcut(.cancelAction)
                .accessibilityIdentifier("signup-cancel")
                Button {
                    register()
                } label: {
                    HStack {
                        if state.registering { ProgressView().controlSize(.small) }
                        Text(language.text(state.registering ? "signup.creating" : "signup.create"))
                    }
                    .frame(maxWidth: .infinity)
                }
                .keyboardShortcut(.defaultAction)
                .buttonStyle(WebButton(kind: .main))
                .disabled(!complete)
                .accessibilityIdentifier("signup-create")
            }
        }
        .disabled(state.navigationBlocked || state.isAskingToQuit || model.session != .signedOut || model.isLocked)
        .task {
            // The outgoing login form still owns the responder during the page swap.
            await KeyUse.afterViewUpdate()
            guard !Task.isCancelled, focus == nil else { return }
            focus = server.isEmpty ? .server : .email
        }
        .onDisappear { clearPasswords() }
    }

    private func input(_ field: Field, _ label: LocalizedStringResource, _ value: Binding<String>) -> some View {
        let text = Binding(get: { value.wrappedValue }, set: { updated in
            guard !state.registering else { return }
            // A password entered for one server must never be sent to a different one.
            if field == .server && server != updated { clearPasswords() }
            value.wrappedValue = updated
            problem = nil
        })
        return VStack(alignment: .leading, spacing: 4) {
            Text(language.text(label)).line(.sm, .medium).accessibilityHidden(true)
            Group {
                if field == .password || field == .confirmPassword {
                    SecureField("", text: text)
                } else {
                    TextField("", text: text, prompt: field == .server ? Text(verbatim: "https://") : nil)
                }
            }
            .autocorrectionDisabled()
            .focused($focus, equals: field)
            .field(isFocused: focus == field)
            .accessibilityLabel(Text(language.text(label)))
            .accessibilityIdentifier("signup-" + field.rawValue)
        }
    }

    private var strength: some View {
        let requirements = checks
        let met = requirements.count(where: { $0.met })
        let color = met <= 2 ? Look.Shade.red500 : met == 3 ? Color(0xeab308) : Look.success
        return VStack(alignment: .leading, spacing: 6) {
            HStack(spacing: 4) {
                ForEach(0..<4) { index in
                    Capsule().fill(index < met ? color : Look.border).frame(height: 4)
                }
            }
            .accessibilityHidden(true)
            ForEach(requirements.indices, id: \.self) { index in
                let check = requirements[index]
                HStack(spacing: 6) {
                    if check.met { Icon(.check, 12) }
                    else { Circle().strokeBorder(Look.border).frame(width: 12, height: 12) }
                    Text(language.text(check.label)).line(.xs)
                }
                .foregroundStyle(check.met ? Look.successText : Look.muted)
                .accessibilityElement(children: .ignore)
                .accessibilityLabel(Text(language.text(check.label)))
                .accessibilityValue(Text(language.text(check.met ? "signup.met" : "signup.missing")))
            }
        }
    }

    private func clearPasswords() {
        password = ""
        confirmPassword = ""
    }

    private func register() {
        guard model.session == .signedOut, !model.isLocked, !state.navigationBlocked,
              !state.isAskingToQuit, complete else { return }
        let owner = model.preferences
        let url = address
        let email = identifier
        let keep = remember
        state.registering = true
        focus = nil
        problem = nil
        Task {
            defer { state.registering = false }
            guard model.session == .signedOut, model.preferences === owner, !model.isLocked,
                  complete, address == url, identifier == email else { return }
            let outcome: Registration
            do {
                outcome = try await send(url: url, email: email, keep: keep)
            } catch CoreError.InvalidServer {
                problem = "signup.badServer"
                return
            } catch CoreError.InvalidInput {
                problem = "signup.check"
                return
            } catch CoreError.WaitingChanges {
                problem = "signup.waiting"
                return
            } catch CoreError.AccessUnconfirmed {
                problem = "signup.blocked"
                return
            } catch CoreError.Unsupported {
                problem = "signup.unsupported"
                return
            } catch {
                // A missing acknowledgement must never turn into a second registration.
                outcome = .unconfirmed
            }
            // The account listener can already have replaced this form on success.
            guard outcome == .signedIn || (model.session == .signedOut && model.preferences === owner) else { return }
            switch outcome {
            case .signedIn: await welcome(email: email, keep: keep)
            case .signInRequired: signIn(url, email, keep, "signup.signIn")
            case .unconfirmed: signIn(url, email, keep, "signup.uncertain")
            case .restricted: problem = "signup.restricted"
            case .refused: problem = "signup.refused"
            case .notSent: problem = "signup.notSent"
            }
        }
    }

    private func send(url: String, email: String, keep: Bool) async throws -> Registration {
        let secret = password
        clearPasswords()
        return try await model.client.createAccount(url: url, email: email, password: secret, remember: keep)
    }

    private func welcome(email: String, keep: Bool) async {
        guard case .signedIn(let name, _, false, _, let stored) = try? await model.client.sessionState(),
              name == email else { return }
        let alert = NSAlert()
        alert.messageText = language.string("signup.success")
        alert.informativeText = language.string("signup.created")
        if keep && !stored { alert.informativeText += "\n\n" + language.string("signup.notStored") }
        alert.addButton(withTitle: language.string("signup.continue"))
        _ = await alert.ask()
    }
}

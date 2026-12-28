// SPDX-License-Identifier: AGPL-3.0-only
import SwiftUI

struct SignInView: View {
    let client: CoreClient
    private let editorSession: SessionState?
    /// Set when it is shown over the calendar, to sign in again after a session ended.
    var close: (() -> Void)?
    /// While something is on top of it, Escape and Return must not reach its buttons.
    var isCovered = false

    @State private var isOwnServer = false
    @State private var server = ""
    @State private var username = ""
    @State private var password = ""
    @State private var showsPassword = false
    @State private var keepsSession = true
    @State private var needsCode = false
    @State private var method = TwoFactorMethod.authenticatorCode
    @State private var code = ""
    @State private var isBusy = false
    @State private var problem: String?
    @FocusState private var focus: Field?
    @State private var layers = Layers()

    private enum Field { case username, password, code }

    init(client: CoreClient, session: SessionState? = nil, editing: Bool = false,
         isCovered: Bool = false, close: (() -> Void)? = nil) {
        self.client = client
        editorSession = editing ? session : nil
        self.isCovered = isCovered
        self.close = close
        if case .ended(let username, let server, let hosted) = session {
            _isOwnServer = State(initialValue: !hosted)
            _username = State(initialValue: username)
            _server = State(initialValue: hosted ? "" : server)
        }
    }

    var body: some View {
        VStack(spacing: 16) {
            Logo(size: 72)
            if !AppInfo.hint.isEmpty { Text(AppInfo.hint) }

            Form {
                if needsCode { codeFields } else { accountFields }
            }
            .disabled(isBusy)

            if let problem {
                Text(problem)
                    .foregroundStyle(Look.dangerText)
                    .fixedSize(horizontal: false, vertical: true)
                    .accessibilityIdentifier("problem")
            }

            HStack {
                if isBusy { ProgressView().controlSize(.small) }
                if needsCode {
                    Button("Back") { startOver() }
                        .keyboardShortcut(.cancelAction)
                } else if let close {
                    Button("Cancel", action: close)
                        .keyboardShortcut(.cancelAction)
                        .accessibilityIdentifier("cancel-sign-in")
                }
                Button("Sign In") { Task { await submit() } }
                    .buttonStyle(WebButton(kind: .main))
                    .keyboardShortcut(.defaultAction)
                    .disabled(!isComplete)
                    .accessibilityIdentifier("submit")
            }
            .disabled(isBusy || isCovered)
        }
        .frame(width: 340)
        .padding(24)
        .frame(maxWidth: close == nil ? .infinity : nil, maxHeight: close == nil ? .infinity : nil)
        .background(Look.background)
        .layered(layers)
        .navigationTitle(AppInfo.name)
        .onAppear { focus = username.isEmpty ? .username : .password }
    }

    @ViewBuilder private var accountFields: some View {
        Picker("Server", selection: $isOwnServer) {
            Text(verbatim: "SilentSuite").tag(false)
            Text("Own server").tag(true)
        }
        .pickerStyle(.segmented)
        if isOwnServer {
            TextField("Address", text: $server, prompt: Text(verbatim: "https://"))
                .accessibilityIdentifier("server")
        }
        TextField("Email or username", text: $username)
            .focused($focus, equals: .username)
            .accessibilityIdentifier("username")
        LabeledContent("Password") {
            HStack(spacing: 4) {
                Group {
                    if showsPassword {
                        TextField("Password", text: $password).autocorrectionDisabled()
                    } else {
                        SecureField("Password", text: $password)
                    }
                }
                .labelsHidden()
                .focused($focus, equals: .password)
                .accessibilityIdentifier("password")
                IconButton(icon: showsPassword ? .eyeOff : .eye,
                           name: showsPassword ? "Hide password" : "Show password", box: 24) {
                    showsPassword.toggle()
                    focus = .password
                }
            }
        }
        Toggle("Keep me signed in", isOn: $keepsSession)
            .toggleStyle(WebCheckbox())
    }

    @ViewBuilder private var codeFields: some View {
        LabeledContent("Code from") {
            Select(name: "Code from", choices: [
                Choice(value: TwoFactorMethod.authenticatorCode, title: "Authenticator"),
                Choice(value: .recoveryCode, title: "Recovery codes"),
            ], selection: $method)
        }
        TextField("Code", text: $code)
            // Otherwise macOS offers saved passwords here, and Return opens them.
            .textContentType(.oneTimeCode)
            .focused($focus, equals: .code)
            .accessibilityIdentifier("code")
    }

    private var isComplete: Bool {
        needsCode ? !code.isEmpty : !username.isEmpty && !password.isEmpty && (!isOwnServer || !server.isEmpty)
    }

    private func submit() async {
        // The open editor keeps its draft and destination from the previous session.
        if case .ended(let owner, let address, let hosted) = editorSession,
           username != owner || isOwnServer == hosted || (isOwnServer && server != address) {
            problem = String(localized: "Use the same account and server to continue editing. Sign out first to switch accounts.")
            return
        }
        showsPassword = false
        isBusy = true
        problem = nil
        defer { isBusy = false }
        do {
            if needsCode {
                try await client.confirmTwoFactor(method: method, code: code)
                await finish()
            } else {
                let step = try await client.signIn(
                    server: isOwnServer ? .selfHosted(url: server) : .hosted,
                    username: username, password: password, remember: keepsSession)
                password = ""
                switch step {
                case .done: await finish()
                case .twoFactorNeeded:
                    needsCode = true
                    focus = .code
                }
            }
        } catch CoreError.NoSignInWaiting {
            startOver()
            problem = message(for: CoreError.NoSignInWaiting)
        } catch {
            problem = message(for: error)
        }
    }

    private func finish() async {
        code = ""
        if keepsSession, case .signedIn(_, _, _, _, false) = try? await client.sessionState() {
            // The key window, because this view can be a sheet over the editor.
            await NSAlert.say(String(localized: "Your session could not be stored"),
                              String(localized: "Sign in again the next time you open the app."),
                              over: NSApp.keyWindow)
        }
        close?()
    }

    private func startOver() {
        needsCode = false
        code = ""
        password = ""
        problem = nil
        focus = .password
    }
}

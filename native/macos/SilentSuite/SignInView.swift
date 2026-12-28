// SPDX-License-Identifier: AGPL-3.0-only
import SwiftUI

struct SignInView: View {
    let client: CoreClient
    private let editorSession: SessionState?
    private let selectTheme: ((Theme) -> Void)?
    @Environment(\.colorScheme) private var scheme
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

    private enum Field { case server, username, password, code }

    init(client: CoreClient, selectTheme: ((Theme) -> Void)? = nil, session: SessionState? = nil, editing: Bool = false,
         isCovered: Bool = false, close: (() -> Void)? = nil) {
        self.client = client
        self.selectTheme = selectTheme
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
        Group {
            if let selectTheme {
                page(selectTheme)
            } else {
                // A session that ended can also be reopened in a small sheet above an editor.
                VStack(spacing: 16) {
                    Logo(size: 72)
                    if !AppInfo.hint.isEmpty { Text(AppInfo.hint) }
                    Form {
                        if needsCode { codeFields } else { accountFields }
                    }
                    .disabled(isBusy)
                    errorMessage
                    actions
                }
                .frame(width: 340)
                .padding(24)
                .background(Look.background)
            }
        }
        .layered(layers)
        .navigationTitle(AppInfo.name)
        .onAppear { focus = username.isEmpty ? .username : .password }
    }

    private func page(_ selectTheme: @escaping (Theme) -> Void) -> some View {
        GeometryReader { window in
            ScrollView {
                VStack(spacing: 24) {
                    header(selectTheme)
                    VStack(spacing: 24) {
                        VStack(spacing: 8) {
                            Text(needsCode ? "Two-factor authentication" : "Welcome back")
                                .line(.xl, .semibold).accessibilityAddTraits(.isHeader)
                            Text("Log in to your encrypted workspace").line(.sm).foregroundStyle(Look.muted)
                        }
                        VStack(spacing: 16) {
                            if needsCode {
                                // Keep the field above the error, clear of the system's code suggestions.
                                Form { codeFields }.disabled(isBusy)
                                errorMessage
                            } else {
                                errorMessage
                                credentials.disabled(isBusy)
                            }
                            actions
                            if !needsCode { serverChoice.disabled(isBusy) }
                        }
                        if !needsCode {
                            HStack(spacing: 4) {
                                Text("Don't have an account?").line(.sm).foregroundStyle(Look.muted)
                                Link(destination: Self.signup) { Text("Sign up").line(.sm).focusMark() }
                                    .buttonStyle(Bare())
                                    .foregroundStyle(Look.primaryText)
                                    .accessibilityIdentifier("signup")
                                    .accessibilityValue(Text(verbatim: Self.signup.absoluteString))
                            }
                        }
                    }
                    .frame(width: 448)
                    .padding(.vertical, 33)
                    .frame(width: 640)
                    .panel(Color(light: 0xffffff, dark: 0x111b27), line: Look.border,
                           radius: 12, shadows: Look.Shadows.xxl)
                }
                .padding(.vertical, 40)
                .frame(maxWidth: .infinity, minHeight: window.size.height)
            }
            .scrollBounceBehavior(.basedOnSize)
            .background(SignInBackdrop())
        }
    }

    private func header(_ selectTheme: @escaping (Theme) -> Void) -> some View {
        VStack(spacing: 32) {
            VStack(spacing: 12) {
                HStack(spacing: 10) {
                    Logo(size: 32)
                    Text(verbatim: "SilentSuite").tracking(-0.72).line(.lg, .semibold)
                }
                HStack(spacing: 6) {
                    Icon(.shieldCheck, 16)
                    Text("End-to-End Encrypted Productivity").line(.sm, .medium)
                }
                .foregroundStyle(Look.successText)
            }
            HStack(spacing: 24) {
                signal(.lock, "End-to-end encrypted")
                signal(.eyeOff, "Zero-knowledge")
                signal(.globe, "Your Data, Your Control")
            }
        }
        .frame(width: 640)
        .overlay(alignment: .topTrailing) {
            IconButton(icon: scheme == .dark ? .sun : .moon,
                       name: scheme == .dark ? "Switch to light mode" : "Switch to dark mode", kind: .quiet) {
                selectTheme(scheme == .dark ? .light : .dark)
            }
            .accessibilityIdentifier("signin-theme")
            .offset(x: 16, y: 8)
        }
        .overlay(alignment: .top) {
            if !AppInfo.hint.isEmpty {
                Text(AppInfo.hint).line(.sm, .semibold).foregroundStyle(Look.dangerText).offset(y: -30)
            }
        }
    }

    private func signal(_ icon: Lucide, _ text: LocalizedStringResource) -> some View {
        HStack(spacing: 6) {
            Icon(icon, 14).foregroundStyle(Look.successText)
            Text(text).line(.xs).foregroundStyle(Look.muted)
        }
    }

    // Only public destinations. Account and server fields never leave the form through a link.
    private static let recovery = URL(string: "https://docs.silentsuite.io/user-guide/faq#can-i-reset-my-password")!
    private static let signup = URL(string: "https://app.silentsuite.io/signup/")!

    private var credentials: some View {
        VStack(alignment: .leading, spacing: 40) {
            VStack(alignment: .leading, spacing: 8) {
                usernameLabel.line(.sm, .medium)
                usernameInput.field(isFocused: focus == .username)
            }
            VStack(alignment: .leading, spacing: 8) {
                HStack {
                    Text("Password").line(.sm, .medium)
                    Spacer()
                    Link(destination: Self.recovery) {
                        Text("Forgot password?").underline().line(.xs).foregroundStyle(Look.primaryText).focusMark()
                    }
                    .buttonStyle(Bare())
                    .accessibilityIdentifier("password-help")
                    .accessibilityValue(Text(verbatim: Self.recovery.absoluteString))
                }
                HStack(spacing: 4) {
                    passwordInput
                    reveal
                }
                .field(isFocused: focus == .password)
            }
            Toggle("Keep me signed in on this device", isOn: $keepsSession)
                .toggleStyle(WebCheckbox())
                .accessibilityIdentifier("Keep me signed in")
                .frame(maxWidth: .infinity, minHeight: 20, alignment: .leading)
                .padding(13)
                .panel(Look.surface.opacity(0.4), radius: 6)
        }
    }

    @ViewBuilder private var serverChoice: some View {
        Button {
            isOwnServer.toggle()
            focus = isOwnServer ? .server : .username
        } label: {
            HStack(spacing: 8) {
                Icon(isOwnServer ? .chevronDown : .chevronRight, 12)
                Text(isOwnServer ? "Use SilentSuite instead" : "Advanced Settings").line(.xs)
            }
            .foregroundStyle(Look.muted)
            .contentShape(.rect)
            .focusMark()
        }
        .buttonStyle(Bare())
        .accessibilityIdentifier(isOwnServer ? "use-hosted" : "Own server")
        .help(isOwnServer ? "Use SilentSuite" : "Sign in to your own server")
        .frame(maxWidth: .infinity, alignment: .leading)
        if isOwnServer {
            VStack(alignment: .leading, spacing: 8) {
                Text("Own server URL").line(.xs, .medium).foregroundStyle(Look.muted)
                serverInput.field(isFocused: focus == .server)
            }
        }
    }

    @ViewBuilder private var errorMessage: some View {
        if let problem {
            Text(problem)
                .foregroundStyle(Look.dangerText)
                .fixedSize(horizontal: false, vertical: true)
                .accessibilityIdentifier("problem")
                .frame(maxWidth: close == nil ? .infinity : nil, alignment: .leading)
                .padding(close == nil ? 12 : 0)
                .background(close == nil ? Look.dangerText.opacity(0.08) : .clear, in: .rect(cornerRadius: 6))
        }
    }

    private var actions: some View {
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
            Button { Task { await submit() } } label: {
                Text(close != nil ? "Sign In" : isOwnServer ? "Log in to own server" : "Log in")
                    .frame(maxWidth: close == nil ? .infinity : nil)
            }
            .buttonStyle(WebButton(kind: .main))
            .keyboardShortcut(.defaultAction)
            .disabled(!isComplete)
            .accessibilityLabel("Sign In")
            .accessibilityInputLabels([Text(isOwnServer ? "Log in to own server" : "Log in"), Text("Sign In")])
            .accessibilityIdentifier("submit")
        }
        .disabled(isBusy || isCovered)
    }

    @ViewBuilder private var accountFields: some View {
        Picker("Server", selection: $isOwnServer) {
            Text(verbatim: "SilentSuite").tag(false)
            Text("Own server").tag(true)
        }
        .pickerStyle(.segmented)
        if isOwnServer { serverInput }
        usernameInput
        LabeledContent("Password") {
            HStack(spacing: 4) {
                passwordInput
                reveal
            }
        }
        Toggle("Keep me signed in", isOn: $keepsSession)
            .toggleStyle(WebCheckbox())
    }

    private var serverInput: some View {
        TextField("Address", text: $server, prompt: Text(verbatim: "https://"))
            .focused($focus, equals: .server)
            .accessibilityLabel("Own server URL")
            .accessibilityIdentifier("server")
    }

    private var usernameLabel: Text {
        isOwnServer || close != nil ? Text("Email or username") : Text("Email address")
    }

    private var usernameInput: some View {
        TextField(text: $username, prompt: close == nil ? Text(verbatim: "") : nil) { usernameLabel }
            .focused($focus, equals: .username)
            .accessibilityLabel(usernameLabel)
            .accessibilityHint("Enter the account you want to sign in to.")
            .accessibilityIdentifier("username")
    }

    private var passwordInput: some View {
        Group {
            if showsPassword {
                TextField("Password", text: $password, prompt: Text(verbatim: "")).autocorrectionDisabled()
            } else {
                SecureField("Password", text: $password, prompt: close == nil ? Text(verbatim: "") : nil)
            }
        }
        .labelsHidden()
        .focused($focus, equals: .password)
        .accessibilityLabel("Password")
        .accessibilityHint("Enter the password for your account.")
        .accessibilityIdentifier("password")
    }

    private var reveal: some View {
        IconButton(icon: showsPassword ? .eye : .eyeOff,
                   name: showsPassword ? "Hide password" : "Show password", box: 24) {
            showsPassword.toggle()
            focus = .password
        }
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
            .autocorrectionDisabled()
            .focused($focus, equals: .code)
            .accessibilityIdentifier("code")
    }

    private var isComplete: Bool {
        needsCode ? !code.isEmpty : !username.isEmpty && !password.isEmpty && (!isOwnServer || !server.isEmpty)
    }

    private func submit() async {
        showsPassword = false
        // The open editor keeps its draft and destination from the previous session.
        if case .ended(let owner, let address, let hosted) = editorSession,
           username != owner || isOwnServer == hosted || (isOwnServer && server != address) {
            problem = String(localized: "Use the same account and server to continue editing. Sign out first to switch accounts.")
            return
        }
        isBusy = true
        problem = nil
        defer { isBusy = false }
        do {
            if needsCode {
                focus = nil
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
        } catch CoreError.WrongTwoFactorCode {
            code = ""
            problem = message(for: CoreError.WrongTwoFactorCode)
            focus = .code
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

private struct SignInBackdrop: View {
    @Environment(\.colorScheme) private var scheme

    var body: some View {
        GeometryReader { bounds in
            let w = bounds.size.width
            let h = bounds.size.height
            LinearGradient(colors: [Color(light: 0xf9fafb, dark: 0x0a1018),
                                    Color(light: 0xffffff, dark: 0x111b27),
                                    Color(light: 0xfafffd, dark: 0x0b191b)],
                           startPoint: .topLeading, endPoint: .bottomTrailing)
            RadialGradient(colors: [Look.Shade.violet500.opacity(0.055), .clear],
                           center: UnitPoint(x: 0.94, y: 0.09), startRadius: 0, endRadius: 200)
            RadialGradient(colors: [Look.Shade.blue500.opacity(0.045), .clear],
                           center: UnitPoint(x: 0.06, y: 0.91), startRadius: 0, endRadius: 200)
            Group {
                Icon(.calendar, 32).foregroundStyle(Look.Shade.success500)
                    .rotationEffect(.degrees(-15)).position(x: w * 0.08 + 16, y: h * 0.12 + 16)
                Icon(.squareCheckBig, 28).foregroundStyle(Look.Shade.blue500)
                    .rotationEffect(.degrees(10)).position(x: w * 0.88 - 14, y: h * 0.18 + 14)
                Icon(.users, 28).foregroundStyle(Look.Shade.purple500)
                    .rotationEffect(.degrees(8)).position(x: w * 0.10 + 14, y: h * 0.80 - 14)
                Icon(.calendar, 24).foregroundStyle(Look.Shade.success500)
                    .rotationEffect(.degrees(-8)).position(x: w * 0.92 - 12, y: h * 0.85 - 12)
                Icon(.shieldCheck, 24).foregroundStyle(Look.Shade.success500)
                    .rotationEffect(.degrees(12)).position(x: w * 0.05 + 12, y: h * 0.40 + 12)
                Icon(.squareCheckBig, 20).foregroundStyle(Look.Shade.violet500)
                    .rotationEffect(.degrees(-12)).position(x: w * 0.94 - 10, y: h * 0.55 + 10)
            }
            .opacity(scheme == .dark ? 0.08 : 0.12)
        }
        .allowsHitTesting(false)
        .accessibilityHidden(true)
    }
}

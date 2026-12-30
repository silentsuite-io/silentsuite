// SPDX-License-Identifier: AGPL-3.0-only
import SwiftUI

struct SignInView: View {
    let model: AppModel
    let state: WindowState
    private var client: CoreClient { model.client }
    @State private var owner: AccountPreferences
    @State private var initialSession: SessionState?
    @State private var confirmingDelete = false
    private var reviewing: Bool { confirmingDelete || state.deletingKeptChanges }
    private let editorSession: SessionState?
    private let selectTheme: ((Theme) -> Void)?
    @Environment(\.colorScheme) private var scheme
    /// Set when it is shown over the calendar, to sign in again after a session ended.
    var close: (() -> Void)?
    /// While something is on top of it, Escape and Return must not reach its buttons.
    var isCovered = false

    @State private var showsSignup = false
    @State private var signupNotice: LocalizedStringResource?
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

    private enum Field { case server, username, password, code, signup }

    init(model: AppModel, state: WindowState, selectTheme: ((Theme) -> Void)? = nil, editing: Bool = false,
         isCovered: Bool = false, close: (() -> Void)? = nil) {
        self.model = model
        self.state = state
        let session = model.session
        _owner = State(initialValue: model.preferences)
        _initialSession = State(initialValue: session)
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

    private var reviewSession: SessionState? {
        guard case .ended(let name, let address, let hosted) = initialSession,
              initialSession == model.session, owner === model.preferences, !owner.signingOut,
              !model.isLocked, model.sync != nil, !isBusy, !needsCode,
              username == name, isOwnServer != hosted, hosted || server == address else { return nil }
        return initialSession
    }

    var body: some View {
        Group {
            if let selectTheme {
                page(selectTheme)
            } else {
                // A session that ended can also be reopened in a small sheet above an editor.
                VStack(spacing: 12) {
                    Logo(size: 40)
                    if !AppInfo.hint.isEmpty { Text(AppInfo.hint) }
                    VStack(spacing: 0) {
                        if let session = reviewSession {
                            KeptChangesNotice(model: model, state: state, session: session,
                                              editing: editorSession != nil, confirming: $confirmingDelete) {
                                reviewSession == session
                            }
                        }
                        Form {
                            if needsCode { codeFields } else { accountFields }
                        }
                        .disabled(isBusy || reviewing)
                    }
                    errorMessage
                    actions
                }
                .interactiveDismissDisabled(isBusy || reviewing)
                .frame(width: 400)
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
            let narrow = window.size.width <= 768
            ScrollView {
                VStack(spacing: 24) {
                    header(selectTheme).disabled(state.registering)
                    Group {
                        if showsSignup && isOwnServer && model.session == .signedOut {
                            SignUpView(model: model, state: state, server: server, remember: keepsSession,
                                       cancel: { showsSignup = false }) { url, email, remember, notice in
                                server = url
                                username = email
                                keepsSession = remember
                                signupNotice = notice
                                showsSignup = false
                            }
                        } else {
                            login(narrow: narrow)
                        }
                    }
                    .frame(width: 448)
                    .padding(.vertical, showsSignup ? 24 : 33)
                    .frame(width: 640)
                    .background(card)
                }
                .padding(.vertical, 40)
                .frame(maxWidth: .infinity, minHeight: window.size.height)
            }
            .id(showsSignup)
            .scrollBounceBehavior(.basedOnSize)
            .background(SignInBackdrop())
        }
    }

    private func login(narrow: Bool) -> some View {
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
                    if let signupNotice, problem == nil {
                        Text(state.language.text(signupNotice)).paragraph(.sm, .medium)
                            .accessibilityIdentifier("signup-notice")
                    }
                    errorMessage
                    credentials(size: narrow ? .base : .sm).disabled(isBusy)
                }
                actions
                if !needsCode { serverChoice(size: narrow ? .base : .xs).disabled(isBusy) }
            }
            if !needsCode && !isOwnServer {
                HStack(spacing: 4) {
                    Text("Don't have an account?").line(.sm).foregroundStyle(Look.muted)
                    Link(destination: Self.signup) {
                        Text(state.language.text("signup.link"))
                            .line(.sm).focusMark()
                    }
                    .buttonStyle(Bare())
                    .foregroundStyle(Look.primaryText)
                    .accessibilityIdentifier("signup")
                    .accessibilityValue(Text(verbatim: Self.signup.absoluteString))
                }
            }
        }
        .disabled(state.registering)
        .onChange(of: server) { _, _ in signupNotice = nil }
        .onChange(of: username) { _, _ in signupNotice = nil }
        .task {
            guard isOwnServer, model.session == .signedOut else { return }
            await KeyUse.afterViewUpdate()
            guard !Task.isCancelled else { return }
            if signupNotice != nil { focus = .password }
            else { focus = .signup }
        }
    }

    private var card: some View {
        let shape = RoundedRectangle(cornerRadius: 12, style: .circular)
        let border = scheme == .dark ? Look.Shade.navy800 : Look.Shade.gray200
        return ZStack {
            // Keep the drop shadow outside the translucent panel.
            Color.clear.panel(.clear, line: .clear, radius: 12, shadows: Look.Shadows.xxl)
                .overlay { shape.fill(.black).blendMode(.destinationOut) }
                .compositingGroup()
            shape.fill((scheme == .dark ? Look.Shade.navy900 : Color.white).opacity(0.8))
            shape.strokeBorder(LocalPalette.shared.contrast ? Look.border : border, lineWidth: 1)
        }
    }

    private func header(_ selectTheme: @escaping (Theme) -> Void) -> some View {
        VStack(spacing: 32) {
            VStack(spacing: 12) {
                HStack(spacing: 10) {
                    Logo(size: 32)
                    Text(verbatim: "SilentSuite").tracking(-0.72).line(.lg, .semibold)
                        .foregroundStyle(scheme == .dark ? Color.white : Look.Shade.gray900)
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
            Text(text).line(.xs)
                .foregroundStyle(LocalPalette.shared.contrast ? Look.muted :
                                 (scheme == .dark ? Look.Shade.navy300 : Look.Shade.gray500))
        }
    }

    // Only public destinations. Account and server fields never leave the form through a link.
    private static let recovery = URL(string: "https://docs.silentsuite.io/user-guide/faq#can-i-reset-my-password")!
    private static let signup = URL(string: "https://app.silentsuite.io/signup/")!

    private var credentialLabel: Color {
        Look.foreground.opacity(LocalPalette.shared.contrast ? 1 : 0.8)
    }

    private func credential<Content: View>(_ field: Field, size: TextSize, @ViewBuilder content: () -> Content) -> some View {
        let focused = focus == field
        return content()
            .textFieldStyle(.plain)
            .inter(size)
            .foregroundStyle(Look.foreground)
            .padding(.horizontal, 12)
            .frame(height: 36)
            .panel(Look.surface, line: Look.border, radius: focused ? Look.Radius.base : Look.Radius.md,
                   shadows: Look.Shadows.sm)
            .overlay {
                if focused {
                    RoundedRectangle(cornerRadius: Look.Radius.base, style: .circular)
                        .stroke(Look.focusRing, lineWidth: 2)
                        .allowsHitTesting(false)
                }
            }
            .opacity(isBusy ? 0.5 : 1)
    }

    private func credentials(size: TextSize) -> some View {
        VStack(alignment: .leading, spacing: 40) {
            VStack(alignment: .leading, spacing: 8) {
                usernameLabel.line(.sm, .medium).foregroundStyle(credentialLabel)
                credential(.username, size: size) { usernameInput }
            }
            VStack(alignment: .leading, spacing: 8) {
                HStack {
                    Text("Password").line(.sm, .medium).foregroundStyle(credentialLabel)
                    Spacer()
                    Link(destination: Self.recovery) {
                        Text("Forgot password?").underline().line(.xs).foregroundStyle(Look.primaryText).focusMark()
                    }
                    .buttonStyle(Bare())
                    .accessibilityIdentifier("password-help")
                    .accessibilityValue(Text(verbatim: Self.recovery.absoluteString))
                }
                credential(.password, size: size) {
                    HStack(spacing: 4) {
                        passwordInput
                        reveal
                    }
                }
            }
            Toggle("Keep me signed in on this device", isOn: $keepsSession)
                .toggleStyle(WebCheckbox())
                .foregroundStyle(credentialLabel)
                .accessibilityIdentifier("Keep me signed in")
                .frame(maxWidth: .infinity, minHeight: 20, alignment: .leading)
                .padding(13)
                .panel(Look.surface.opacity(0.4), radius: 6)
        }
    }

    @ViewBuilder private func serverChoice(size: TextSize) -> some View {
        HStack {
            serverDisclosure
            Spacer()
            if isOwnServer, model.session == .signedOut, signupNotice == nil {
                Button {
                    guard !isBusy, !needsCode, !state.navigationBlocked, !state.isAskingToQuit,
                          model.session == .signedOut, isOwnServer, !SignUpView.isHosted(server) else { return }
                    password = ""
                    code = ""
                    showsPassword = false
                    problem = nil
                    focus = nil
                    showsSignup = true
                } label: {
                    Text(state.language.text("signup.own")).line(.sm, .medium).focusMark()
                }
                .buttonStyle(Bare())
                .foregroundStyle(Look.primaryText)
                .accessibilityIdentifier("signup-own")
                .focused($focus, equals: .signup)
                .disabled(SignUpView.isHosted(server))
            }
        }
        if isOwnServer {
            VStack(alignment: .leading, spacing: 8) {
                Text("Own server URL").line(.xs, .medium).foregroundStyle(Look.muted)
                credential(.server, size: size) { serverInput }
            }
        }
    }

    private var serverDisclosure: some View {
        Button {
            signupNotice = nil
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
                    .keyboardShortcut(reviewing ? nil : .cancelAction)
                    .accessibilityIdentifier("cancel-sign-in")
            }
            Button {
                guard !isBusy, !reviewing, !showsSignup, !state.registering, !state.isAskingToQuit else { return }
                // SwiftUI can remove the code field before AppKit dismisses its
                // suggestion panel. Resign the field editor while it is still mounted.
                if needsCode, focus == .code, let window = NSApp.keyWindow,
                   let field = window.firstResponder as? NSTextView, field.isFieldEditor {
                    window.makeFirstResponder(nil)
                }
                focus = nil
                isBusy = true
                Task { await submit() }
            } label: {
                Text(close != nil ? "Sign In" : isOwnServer ? "Log in to own server" : "Log in")
                    .frame(maxWidth: close == nil ? .infinity : nil)
            }
            .buttonStyle(WebButton(kind: .main))
            .keyboardShortcut(reviewing ? nil : .defaultAction)
            .disabled(!isComplete)
            .accessibilityLabel("Sign In")
            .accessibilityInputLabels([Text(isOwnServer ? "Log in to own server" : "Log in"), Text("Sign In")])
            .accessibilityIdentifier("submit")
        }
        .disabled(isBusy || isCovered || reviewing)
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
        defer { isBusy = false }
        guard !reviewing else { return }
        showsPassword = false
        // The open editor keeps its draft and destination from the previous session.
        if case .ended(let owner, let address, let hosted) = editorSession,
           username != owner || isOwnServer == hosted || (isOwnServer && server != address) {
            problem = String(localized: "Use the same account and server to continue editing. Sign out first to switch accounts.")
            return
        }
        problem = nil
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
            let dark = scheme == .dark
            // The CSS diagonal crosses the other two corners at the same colour, even on a wide window.
            let x = h * h / max(1, w * w + h * h)
            LinearGradient(colors: [dark ? Look.Shade.navy950 : Color(0xf9fafb),
                                    dark ? Look.Shade.navy900 : Color.white,
                                    (dark ? Look.Shade.success950 : Look.Shade.success50).opacity(dark ? 0.2 : 0.3)],
                           startPoint: UnitPoint(x: 0.5 - x, y: x - 0.5),
                           endPoint: UnitPoint(x: 0.5 + x, y: 1.5 - x))
                .background(dark ? Color(0x121212) : Color.white)
            grid
            glow(Look.success.opacity(dark ? 0.06 : 0.08), radius: 300,
                 blue: Look.Shade.blue500.opacity(dark ? 0.03 : 0.04))
                .position(x: w / 2, y: h / 2)
            glow(Look.Shade.violet500.opacity(dark ? 0.05 : 0.06), radius: 200)
                .position(x: w - 72, y: 72)
            glow(Look.Shade.blue500.opacity(dark ? 0.04 : 0.05), radius: 200)
                .position(x: 72, y: h - 72)
            Group {
                Icon(.calendar, 32).foregroundStyle(dark ? Look.Shade.success500 : Look.Shade.success600)
                    .rotationEffect(.degrees(-15)).position(x: w * 0.08 + 16, y: h * 0.12 + 16)
                Icon(.squareCheckBig, 28).foregroundStyle(dark ? Look.Shade.blue400 : Look.Shade.blue500)
                    .rotationEffect(.degrees(10)).position(x: w * 0.88 - 14, y: h * 0.18 + 14)
                Icon(.users, 28).foregroundStyle(dark ? Look.Shade.purple400 : Look.Shade.purple500)
                    .rotationEffect(.degrees(8)).position(x: w * 0.10 + 14, y: h * 0.80 - 14)
                Icon(.calendar, 24).foregroundStyle(Look.success)
                    .rotationEffect(.degrees(-8)).position(x: w * 0.92 - 12, y: h * 0.85 - 12)
                Icon(.shieldCheck, 24).foregroundStyle(Look.success)
                    .rotationEffect(.degrees(12)).position(x: w * 0.05 + 12, y: h * 0.40 + 12)
                Icon(.squareCheckBig, 20).foregroundStyle(dark ? Look.Shade.violet400 : Look.Shade.violet500)
                    .rotationEffect(.degrees(-12)).position(x: w * 0.94 - 10, y: h * 0.55 + 10)
                Icon(.users, 20).foregroundStyle(dark ? Look.Shade.blue400 : Look.Shade.blue500)
                    .rotationEffect(.degrees(20)).position(x: w * 0.45 + 10, y: h * 0.08 + 10)
                Icon(.shield, 24).foregroundStyle(Look.success)
                    .rotationEffect(.degrees(-5)).position(x: w * 0.60 - 12, y: h * 0.92 - 12)
            }
            .opacity(dark ? 0.08 : 0.12)
        }
        .clipped()
        .allowsHitTesting(false)
        .accessibilityHidden(true)
    }

    private var grid: some View {
        Canvas { context, size in
            var lines = Path()
            for x in stride(from: CGFloat.zero, to: size.width, by: 40) {
                lines.move(to: CGPoint(x: x + 0.5, y: 0))
                lines.addLine(to: CGPoint(x: x + 0.5, y: size.height))
            }
            for y in stride(from: CGFloat.zero, to: size.height, by: 40) {
                lines.move(to: CGPoint(x: 0, y: y + 0.5))
                lines.addLine(to: CGPoint(x: size.width, y: y + 0.5))
            }
            context.stroke(lines, with: .color(Look.success), lineWidth: 1)
        }
        .opacity(scheme == .dark ? 0.009 : 0.0045)
    }

    private func glow(_ color: Color, radius: CGFloat, blue: Color? = nil) -> some View {
        // CSS measures the 50% blue and 70% transparent stops out to the square's corner.
        var stops = [Gradient.Stop(color: color, location: 0)]
        if let blue { stops.append(.init(color: blue, location: 0.5)) }
        stops.append(.init(color: .clear, location: 0.7))
        return RadialGradient(stops: stops, center: .center, startRadius: 0, endRadius: radius * CGFloat(2).squareRoot())
            .frame(width: radius * 2, height: radius * 2)
            .blur(radius: 64)
    }
}

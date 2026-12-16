// SPDX-License-Identifier: AGPL-3.0-only
import LocalAuthentication
import SwiftUI

@MainActor
@Observable
final class AppLock {
    static let shared = AppLock()
    private static let key = "appLockEnabled"

    private(set) var enabled: Bool
    private(set) var locked: Bool
    private(set) var settings = false
    private(set) var error: String?
    private var prompt: LAContext?
    var busy: Bool { prompt != nil }
    var settingsAction: String { enabled ? "Turn off app lock" : "Turn on app lock" }

    private init() {
        let saved = UserDefaults.standard.bool(forKey: Self.key)
        enabled = saved
        locked = saved
    }

    func showSettings() {
        guard !locked, !busy else { return }
        settings = true
    }

    func closeSettings() {
        settings = false
        error = nil
    }

    func background() {
        // A prompt can finish after the app has left the foreground.
        prompt?.invalidate()
        prompt = nil
        locked = enabled
        closeSettings()
    }

    func authenticate() async {
        guard !busy, locked || settings, UIApplication.shared.applicationState == .active else { return }
        let context = LAContext()
        error = nil
        guard context.canEvaluatePolicy(.deviceOwnerAuthentication, error: nil) else {
            error = "Set a passcode in iPhone Settings, then try again."
            return
        }
        prompt = context
        let reason = locked ? "Unlock SilentSuite" : settingsAction
        let success = try? await context.evaluatePolicy(.deviceOwnerAuthentication, localizedReason: reason)
        guard prompt === context else { return }
        prompt = nil
        guard success == true else {
            error = "Authentication didn’t finish. Try again."
            return
        }
        if locked {
            locked = false
        } else {
            enabled.toggle()
            UserDefaults.standard.set(enabled, forKey: Self.key)
        }
    }
}

@MainActor
struct AppLockContainer<Content: View>: View {
    @Environment(\.scenePhase) private var phase
    private let lock = AppLock.shared
    @State private var opened = false
    @ViewBuilder let content: () -> Content

    var body: some View {
        let covered = phase != .active || lock.locked || lock.settings
        ZStack {
            // Defer WebKit on locked launches, then preserve unsaved edits across switches.
            if opened || !covered {
                content()
                    .onAppear { opened = true }
                    .opacity(covered ? 0 : 1)
                    .disabled(covered)
                    .allowsHitTesting(!covered)
                    .accessibilityHidden(covered)
            }
            if covered {
                Color(uiColor: .systemBackground).ignoresSafeArea()
                if phase == .active {
                    ViewThatFits(in: .vertical) {
                        controls
                        ScrollView { controls }
                    }
                }
            }
        }
        .onChange(of: phase) { _, next in
            // The system authentication prompt itself can make the scene inactive.
            if next == .background { lock.background() }
        }
        .onChange(of: covered) { _, hidden in
            if hidden {
                UIApplication.shared.sendAction(#selector(UIResponder.resignFirstResponder),
                                                to: nil, from: nil, for: nil)
            }
        }
    }

    private var controls: some View {
        VStack(spacing: 20) {
            Image(systemName: "lock.fill").font(.largeTitle).accessibilityHidden(true)
            Text(lock.locked ? "SilentSuite is locked" : "App lock").font(.title2.bold())
            if lock.settings {
                Text(lock.enabled ? "App lock is on." : "App lock is off.")
                Text("Use Face ID, Touch ID or your passcode each time you return to SilentSuite on this iPhone.")
                    .foregroundStyle(.secondary)
            }
            Button(lock.locked ? "Unlock" : lock.settingsAction) {
                Task { await lock.authenticate() }
            }
            .buttonStyle(.borderedProminent)
            .disabled(lock.busy)
            if let error = lock.error { Text(error) }
            if lock.settings {
                Button("Done") { lock.closeSettings() }.disabled(lock.busy)
            }
        }
        .multilineTextAlignment(.center)
        .padding()
    }
}

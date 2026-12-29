// SPDX-License-Identifier: AGPL-3.0-only
import SwiftUI

struct BirthdaySettings: View {
    let model: AppModel
    let state: WindowState
    let account: SettingsAccount
    let owner: AccountPreferences

    private struct Request: Equatable {
        let session: SessionState
        let generation: Int
        let refresh: Int
    }

    @State private var refresh = 0
    @State private var rechecking = false
    @State private var checked: Request?
    @State private var checking = false
    @State private var expected: Bool?

    private var language: AppLanguage { state.language }
    private var free: Bool {
        model.isHosted && account.details?.plan == "free" && account.details?.trialDaysLeft == nil &&
            model.activeTrial == nil
    }

    private func current(_ session: SessionState) -> Bool {
        state.area == .settings && state.settingsTopic == .extras && !state.isSigningInAgain &&
            owner === model.preferences && !owner.signingOut && model.session == session && !model.isLocked
    }

    private var request: Request? {
        guard !state.changingBirthdays, !free, !model.failed, !model.isHosted || !account.loading,
              let session = model.session,
              case .signedIn(_, _, _, let access, _) = session, access != .unconfirmed, current(session),
              let sync = model.sync, sync.phase == .idle,
              sync.lastSynced != nil || CommandLine.arguments.contains("--demo") else { return nil }
        return Request(session: session, generation: model.listGeneration, refresh: refresh)
    }

    private func load(_ key: Request?) async {
        guard !Task.isCancelled, request == key else { return }
        checked = nil
        checking = key != nil
        guard let key else { return }
        let value = try? await model.client.birthdays(session: key.session)
        guard !Task.isCancelled, request == key else { return }
        checking = false
        if let value {
            if rechecking { owner.birthdayNotice = nil }
            rechecking = false
            // Refresh deliberately does nothing if the calendar was disabled on another device.
            if let expected, expected != value { owner.birthdayNotice = "birthdays.changed" }
            expected = nil
            owner.lastBirthdays = value
            checked = key
        }
    }

    private func eligible(_ session: SessionState) -> Bool {
        guard case .signedIn(_, _, false, .readWrite, true) = session,
              !CommandLine.arguments.contains("--demo"), current(session), !model.failed,
              state.canOpenAccountSettings(model), state.securitySheet == nil,
              !state.planningBusy, !state.sendingInvitation, model.waiting.isEmpty,
              let sync = model.sync else { return false }
        return readyCopy(sync)
    }

    private func readyCopy(_ sync: SyncStatus) -> Bool {
        sync.lastSynced != nil && sync.waitingChanges == 0 &&
            (sync.copyState == .kept || sync.copyState == .notKept)
    }

    private var canChange: Bool {
        guard let key = request, key == checked, !checking, !owner.busy, !state.navigationBlocked,
              owner.lastBirthdays != nil else { return false }
        return eligible(key.session)
    }

    private func change(_ enabled: Bool) {
        guard canChange, let key = checked, let snapshot = model.sync, owner.lastBirthdays == !enabled else { return }
        state.changingBirthdays = true
        checked = nil
        owner.birthdayNotice = nil
        Task {
            defer {
                // Invalidate even if a fast reply arrived before SwiftUI observed the busy state.
                refresh += 1
                state.changingBirthdays = false
            }
            let notice = await apply(enabled, key, snapshot)
            guard owner === model.preferences else { return }
            owner.birthdayNotice = notice
            expected = notice == nil ? enabled : nil
        }
    }

    private func apply(_ enabled: Bool, _ key: Request, _ snapshot: SyncStatus) async -> LocalizedStringResource? {
        let session = key.session
        var action: BirthdayAction = enabled ? .enable : .disable
        var sent = false
        do {
            // Bound both the number of batches and each wait for sync between batches.
            for step in 0..<100 {
                let deadline = ContinuousClock().now.advanced(by: .seconds(30))
                let stopped: LocalizedStringResource = sent ? "birthdays.stopped" : "birthdays.notStarted"
                // The worker can already be syncing before the observer delivers its change.
                while true {
                    guard !Task.isCancelled, eligible(session), state.changingBirthdays,
                          ContinuousClock().now < deadline,
                          try await model.client.sessionState() == session else { return stopped }
                    let sync = try await model.client.syncStatus()
                    guard !Task.isCancelled, state.changingBirthdays, eligible(session), readyCopy(sync),
                          ContinuousClock().now < deadline, let phase = model.sync?.phase,
                          phase == .idle || phase == .syncing,
                          sync.phase == .idle || sync.phase == .syncing else { return stopped }
                    // The initial click needs the same idle snapshot that authorized the control.
                    // Only confirmed progress permits a wait for the next batch.
                    if step == 0 {
                        guard key.generation == model.listGeneration, snapshot == sync, model.sync == sync,
                              !owner.busy else { return stopped }
                        break
                    }
                    if phase == .idle && sync.phase == .idle && !owner.busy { break }
                    try await Task.sleep(for: .milliseconds(150))
                }
                sent = true
                switch try await model.client.setBirthdays(session: session, action: action) {
                case .more:
                    // Only the original click may create a calendar. Never recreate one removed elsewhere.
                    action = enabled ? .refresh : .disable
                    await Task.yield()
                case .done: return nil
                case .changed: return "birthdays.changed"
                case .refused: return "birthdays.refused"
                case .unconfirmed: return "birthdays.uncertain"
                }
            }
            return "birthdays.stopped"
        } catch {
            return sent ? "birthdays.uncertain" : "birthdays.notStarted"
        }
    }

    var body: some View {
        let key = request
        let fresh = key != nil && checked == key
        VStack(alignment: .leading, spacing: 8) {
            if free {
                Text(language.text("birthdays.premium")).paragraph(.sm)
                    .accessibilityIdentifier("birthdays-premium")
            } else {
                Toggle(isOn: Binding(get: { owner.lastBirthdays == true }, set: { change($0) })) {
                    Text(language.text("birthdays.title")).line(.sm, .medium)
                }
                .toggleStyle(WebCheckbox(box: 20, trailing: true))
                .accessibilityIdentifier("birthdays-calendar")
                .disabled(!canChange)
                if state.changingBirthdays || checking {
                    Text(language.text(state.changingBirthdays ? "birthdays.changing" : "birthdays.checking"))
                        .paragraph(.xs).foregroundStyle(Look.muted)
                } else if !fresh {
                    Text(language.text("birthdays.unknown")).paragraph(.xs).foregroundStyle(Look.muted)
                        .accessibilityIdentifier("birthdays-unknown")
                } else if !canChange {
                    Text(language.text(model.isHosted ? "birthdays.web" : "birthdays.readOnly"))
                        .paragraph(.xs).foregroundStyle(Look.muted)
                }
                if let notice = owner.birthdayNotice {
                    Text(language.text(notice)).paragraph(.sm).foregroundStyle(Look.dangerText)
                        .accessibilityIdentifier("birthdays-outcome")
                }
                if !state.changingBirthdays {
                    Button { rechecking = true; refresh += 1 } label: { Text(language.text("birthdays.check")) }
                        .buttonStyle(WebButton(isSmall: true))
                        .accessibilityIdentifier("birthdays-refresh")
                        .disabled(key == nil || checking)
                }
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(17)
        .panel(.clear, radius: 8)
        .task(id: key) { await load(key) }
    }
}

// SPDX-License-Identifier: AGPL-3.0-only
import SwiftUI

struct OfflineCopySetting: View {
    let model: AppModel
    let account: AppModel.Account

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            if let copy = model.sync?.copyState, copy == .kept || copy == .notKept {
                Toggle(isOn: Binding(
                    get: { copy == .kept },
                    set: { model.setOfflineCopy(keep: $0, for: account) }
                )) {
                    Text("Keep an offline copy on this device").line(.base, .medium)
                }
                .toggleStyle(WebCheckbox(box: 20, trailing: true))
                .disabled(!model.canChangeOfflineCopy || model.offlineCopyTarget != nil)
                .accessibilityIdentifier("offline-copy")
                .accessibilityHint("Anyone who can open the app can read the saved data.")
            } else {
                Text("Keep an offline copy on this device").line(.base, .medium)
                    .accessibilityAddTraits(.isHeader)
            }
            Text("Save an encrypted copy on this Mac. Anyone who can open the app can read your data. Offline data may be out of date. Signing out removes the copy.")
                .paragraph(.sm).foregroundStyle(Look.muted)
            Text("Turning this off removes the saved copy. You’ll need to reconnect to load your data after restarting the app. For remembered accounts, this Mac keeps unsent changes and tracks which reminders it has already checked.")
                .paragraph(.sm).foregroundStyle(Look.muted)
            if account.hosted {
                Text("Connect at least once every seven days to verify your account and keep access to offline data.")
                    .paragraph(.sm).foregroundStyle(Look.muted)
            }
            if let target = model.offlineCopyTarget {
                Text(target ? "Saving your offline copy…" : "Removing offline copy…").paragraph(.sm)
            } else if let problem = model.offlineCopyProblem {
                Text(problem).paragraph(.sm).foregroundStyle(Look.dangerText)
            } else {
                status
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(17)
        .panel(Look.surface, radius: 8)
    }

    @ViewBuilder private var status: some View {
        if model.hasEnded || model.isLocked {
            Text("Sign in again to manage the offline copy.").paragraph(.sm)
        } else if model.sync?.copyState == .failed || model.sync == nil {
            Text("Could not check the offline copy. Check storage on this Mac and reopen SilentSuite.")
                .paragraph(.sm).foregroundStyle(Look.dangerText)
                .accessibilityIdentifier("offline-copy-unavailable")
        } else if case .signedIn(_, _, _, _, false) = model.session {
            Text("Choose Keep me signed in when signing in to use an offline copy.")
                .paragraph(.sm).accessibilityIdentifier("offline-copy-temporary")
        } else if let sync = model.sync, sync.copyState == .kept {
            switch sync.phase {
            case .failed:
                Text("Sync failed. The offline copy may be incomplete.").paragraph(.sm)
            case .syncing:
                Text("Syncing your offline copy…").paragraph(.sm)
            case .idle, .offline:
                if sync.lastSynced == nil {
                    Text(sync.phase == .offline
                         ? "You’re offline. Reconnect to finish syncing the offline copy."
                         : "Sync to finish saving your offline copy.")
                        .paragraph(.sm).accessibilityIdentifier("offline-copy-incomplete")
                } else if sync.phase == .offline {
                    Text("Offline. Showing the last saved data.")
                        .paragraph(.sm).accessibilityIdentifier("offline-copy-offline")
                } else if let time = sync.lastSynced {
                    Text("Last synced \(time.formatted(date: .abbreviated, time: .shortened)).")
                        .paragraph(.sm).accessibilityIdentifier("offline-copy-synced")
                }
            }
        }
    }
}

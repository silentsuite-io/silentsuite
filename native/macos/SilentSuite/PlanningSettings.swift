// SPDX-License-Identifier: AGPL-3.0-only
import SwiftUI

struct PlanningSettings: View {
    let model: AppModel
    let state: WindowState
    let plan: TaskPlanning
    let experimental: Bool
    @State private var custom: String?

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            if experimental || plan.enabled {
                Toggle(isOn: Binding(get: { plan.enabled }, set: { update(.enabled($0)) })) {
                    Text("Planning view").line(.base, .medium)
                }
                .toggleStyle(WebCheckbox(box: 20, trailing: true))
                .accessibilityIdentifier("planning-enabled")
                .disabled(!plan.canConfigure(model, state))
            } else {
                Text("Planning view").line(.base, .medium)
                Button("Enable in Experimental…") { state.settingsTopic = .experimental }
                    .buttonStyle(WebButton(isSmall: true))
                    .accessibilityIdentifier("planning-experimental")
            }
            Text("On larger screens, drag a task into the week view to create an event. These choices stay on this Mac for this account.")
                .paragraph(.sm).foregroundStyle(Look.muted)
            if let error = plan.settingsError {
                Text(verbatim: error).paragraph(.sm).foregroundStyle(Look.dangerText)
                if plan.needsSettingsRead {
                    Button("Try Again") { Task { await plan.load(model) } }
                }
            } else if !plan.canConfigure(model, state) && !state.planningBusy {
                Text("Finish editing and sync all changes before changing planning settings.").paragraph(.sm)
            }
            if plan.enabled {
                options.disabled(!plan.canConfigure(model, state))
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(17)
        .panel(Look.surface, radius: 8)
    }

    private func update(_ change: TaskPlanning.Change) {
        plan.change(change, model, state)
    }

    @ViewBuilder private var options: some View {
        let preset = [10, 30, 60].contains(plan.minutes) && custom == nil
        Text("Event length").line(.sm, .medium)
        Picker("Event length", selection: Binding(get: { preset ? plan.minutes : 0 }, set: { value in
            if value == 0 {
                custom = String(plan.minutes)
            } else {
                custom = nil
                update(.minutes(value))
            }
        })) {
            ForEach([10, 30, 60], id: \.self) { minutes in
                Text("\(minutes) minutes").tag(minutes)
            }
            Text("Custom").tag(0)
        }
        .labelsHidden().pickerStyle(.radioGroup)
        if !preset {
            HStack {
                TextField("Minutes", text: Binding(get: { custom ?? String(plan.minutes) }, set: { custom = $0 }))
                    .frame(width: 76)
                    .accessibilityIdentifier("planning-custom")
                Text("5–1440 minutes").line(.xs).foregroundStyle(Look.muted)
                Button("Apply") {
                    if let custom, let n = Int(custom) {
                        update(.minutes(n))
                        self.custom = nil
                    }
                }
                .disabled(!(5...1440).contains(Int(custom ?? "") ?? 0))
            }
        }
        Text("When a task is added to the calendar").line(.sm, .medium)
        Picker("When a task is added to the calendar", selection: Binding(
            get: { plan.action }, set: { update(.action($0)) }
        )) {
            Text("Keep it open and add the label “Scheduled”").tag(PlannedTaskAction.label)
            Text("Mark it completed").tag(PlannedTaskAction.complete)
            Text("Delete the task").tag(PlannedTaskAction.delete)
        }
        .labelsHidden().pickerStyle(.radioGroup)
        if plan.action == .delete {
            Text(verbatim: TaskPlanning.deleteWarning).paragraph(.sm).foregroundStyle(Look.dangerText)
                .accessibilityIdentifier("planning-delete-warning")
        }
        Text("The task is only changed after the event is saved to the server. If the event is queued for sync, the task is left as it is. Changes to the task sync to all your devices.")
            .paragraph(.sm).foregroundStyle(Look.muted)
    }
}

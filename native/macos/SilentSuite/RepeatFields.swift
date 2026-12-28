// SPDX-License-Identifier: AGPL-3.0-only
import SwiftUI

struct RepeatFields: View {
    @Environment(EditorState.self) private var editor
    @Binding var form: EventForm
    @State private var expanded = false

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack {
                Picker("Repeat", selection: $form.repeats) {
                    Text("Never").tag(EventForm.Repeat.never)
                    Text("Daily").tag(EventForm.Repeat.every(.daily))
                    Text("Weekly").tag(EventForm.Repeat.every(.weekly))
                    Text("Monthly").tag(EventForm.Repeat.every(.monthly))
                    Text("Yearly").tag(EventForm.Repeat.every(.yearly))
                    if form.repeats == .custom {
                        Text("Custom").tag(EventForm.Repeat.custom)
                    }
                }
                .accessibilityIdentifier("repeat")
                if case .every = form.repeats, editor.canWrite {
                    Button {
                        expanded.toggle()
                    } label: {
                        Text(expanded ? "Simple" : "Custom")
                            .line(.xs)
                            .foregroundStyle(Look.primaryText)
                            .padding(4)
                            .contentShape(.rect)
                            .focusMark()
                    }
                    .buttonStyle(Bare())
                    .accessibilityIdentifier("repeat-custom")
                }
            }
            if case .every(let frequency) = form.repeats {
                if form.keepsPattern {
                    Text("The original days of this series are kept.")
                        .foregroundStyle(Look.muted)
                        .accessibilityIdentifier("repeat-pattern")
                } else if frequency == .weekly {
                    weekdays
                }
                if expanded || !editor.canWrite {
                    options(frequency)
                }
                if !form.validRepeat {
                    Text("Enter an interval from 1 to 999 and a positive whole number of occurrences.")
                        .foregroundStyle(Look.dangerText)
                        .fixedSize(horizontal: false, vertical: true)
                }
            }
        }
        .onChange(of: form.repeats) {
            if form.repeats == .never { expanded = false }
        }
    }

    private var weekdays: some View {
        HStack {
            ForEach(Weekday.inRegionOrder, id: \.self) { weekday in
                Toggle(SystemCalendar.current.shortStandaloneWeekdaySymbols[weekday.number - 1],
                       isOn: Binding(get: { form.isOn(weekday) }, set: { form.set(weekday, on: $0) }))
                    .toggleStyle(.button)
                    .frame(maxWidth: .infinity)
                    .accessibilityIdentifier("repeat-weekday-\(weekday.number)")
            }
        }
    }

    private func options(_ frequency: RepeatFrequency) -> some View {
        VStack(alignment: .leading, spacing: 6) {
            HStack(spacing: 8) {
                Text("Every")
                TextField("Repeat interval", text: $form.interval)
                    .labelsHidden()
                    .textFieldStyle(.roundedBorder)
                    .frame(width: 56)
                    .accessibilityLabel("Repeat interval")
                    .accessibilityIdentifier("repeat-interval")
                let one = Int32(form.interval) == 1
                switch frequency {
                case .daily: Text(one ? "day" : "days")
                case .weekly: Text(one ? "week" : "weeks")
                case .monthly: Text(one ? "month" : "months")
                case .yearly: Text(one ? "year" : "years")
                }
            }
            Text("Ends").foregroundStyle(Look.muted)
            HStack(spacing: 8) {
                // A radio group lays out its options in the enclosing stack.
                // Keep them in a column beside their corresponding fields.
                VStack(alignment: .leading, spacing: 4) {
                    Picker("Ends", selection: $form.ending) {
                        Text("Never").tag(EventForm.Ending.never)
                        Text("After").tag(EventForm.Ending.afterCount)
                        Text("On").tag(EventForm.Ending.onDate)
                    }
                    .pickerStyle(.radioGroup)
                    .labelsHidden()
                    .accessibilityIdentifier("ending")
                }
                .frame(width: 92, alignment: .leading)
                VStack(alignment: .leading, spacing: 4) {
                    Color.clear.frame(width: 1, height: 22)
                    HStack(spacing: 8) {
                        TextField("Number of occurrences", text: $form.count)
                            .labelsHidden()
                            .textFieldStyle(.roundedBorder)
                            .frame(width: form.count.count > 6 ? 92 : 56)
                            .accessibilityLabel("Number of occurrences")
                            .accessibilityIdentifier("repeat-count")
                        Text(Int32(form.count) == 1 ? "occurrence" : "occurrences")
                    }
                    .frame(height: 22)
                    .disabled(form.ending != .afterCount)
                    DatePicker("Last day", selection: $form.lastDay, displayedComponents: .date)
                        .labelsHidden()
                        .frame(height: 22)
                        .accessibilityLabel("Last day")
                        .accessibilityIdentifier("last-day")
                        .disabled(form.ending != .onDate)
                }
            }
        }
        .controlSize(.small)
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(9)
        .panel(Look.surface, radius: 6)
        .padding(.leading, 24)
    }
}

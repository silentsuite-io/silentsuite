// SPDX-License-Identifier: AGPL-3.0-only
import SwiftUI

/// The row's position in the original calendar must survive removal of earlier rows.
/// New rows also need a stable identity while a custom number is being typed.
struct EventReminder: Identifiable {
    let id = UUID()
    private let storedRow: Int32?
    static let presets: [Int32] = [0, 5, 15, 30, 60, 1440]

    private enum Value {
        case imported
        case offset(Int32)
        case custom(String)

        var minutes: Int32? {
            switch self {
            case .imported: return nil
            case .offset(let value): return value
            case .custom(let text):
                guard text.allSatisfy({ $0.isASCII && $0.isNumber }),
                      let value = Int32(text), value <= 525_600 else { return nil }
                return value
            }
        }

        static func editable(_ minutes: Int32, allDay: Bool) -> Self {
            allDay || EventReminder.presets.contains(minutes) ? .offset(minutes) : .custom(String(minutes))
        }
    }

    private var value: Value
    private var switched: Value?

    init(_ row: ReminderRow, allDay: Bool) {
        storedRow = row.storedRow
        value = row.minutes.map { .editable($0, allDay: allDay) } ?? .imported
    }

    var row: ReminderRow { ReminderRow(storedRow: storedRow, minutes: value.minutes) }

    var imported: Bool {
        if case .imported = value { return true }
        return false
    }

    var valid: Bool { imported || value.minutes != nil }

    mutating func switchType(toAllDay: Bool) throws {
        guard let minutes = value.minutes else { return }
        let previous = value
        if let switched {
            value = switched
        } else {
            let converted = try switchReminder(minutes: minutes, toAllDay: toAllDay)
            value = .editable(converted, allDay: toAllDay)
        }
        switched = previous
    }

    var preset: String {
        get {
            if case .offset(let minutes) = value { return String(minutes) }
            return "custom"
        }
        set {
            value = Int32(newValue).map(Value.offset) ?? .custom("10")
            switched = nil
        }
    }

    var custom: String {
        get {
            if case .custom(let text) = value { return text }
            return ""
        }
        set {
            value = .custom(newValue)
            switched = nil
        }
    }

    // All-day reminders are relative to midnight. The editor uses GMT dates as wall clocks.
    var days: Int32 {
        get { ((value.minutes ?? 0) + 1439) / 1440 }
        set {
            guard newValue != self.days else { return }
            value = .offset(newValue * 1440 - clockMinutes)
            switched = nil
        }
    }

    private var clockMinutes: Int32 { days * 1440 - (value.minutes ?? 0) }

    var clock: Date {
        get { Date(timeIntervalSinceReferenceDate: Double(clockMinutes) * 60) }
        set {
            let time = CivilDateTime(gmt: newValue)
            let minutes = time.hour * 60 + time.minute
            guard minutes != clockMinutes else { return }
            value = .offset(days * 1440 - minutes)
            switched = nil
        }
    }
}

struct EventReminders: View {
    @Binding var rows: [EventReminder]
    let allDay: Bool
    let display: CalendarDisplay
    @Environment(\.isEnabled) private var enabled

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            HStack {
                Icon(.bell, 16).foregroundStyle(Look.primaryText)
                Text("Reminders").line(.sm, .semibold).accessibilityAddTraits(.isHeader)
                Spacer()
                if enabled {
                    Button("+ Add") {
                        guard rows.count < 16 else { return }
                        let row = ReminderRow(storedRow: nil, minutes: allDay ? -540 : 15)
                        rows.append(EventReminder(row, allDay: allDay))
                    }
                    .buttonStyle(WebButton(isSmall: true, radius: 16))
                    .accessibilityLabel("Add reminder")
                    .accessibilityIdentifier("add-reminder")
                    .disabled(rows.count >= 16)
                }
            }
            if rows.isEmpty {
                Text("No reminders").foregroundStyle(Look.muted)
            }
            ForEach($rows) { $row in
                if row.imported {
                    Text("This imported reminder will be kept. Edit it in the original app.")
                        .fixedSize(horizontal: false, vertical: true)
                        .foregroundStyle(Look.muted)
                } else if let index = rows.firstIndex(where: { $0.id == row.id }) {
                    reminder($row, number: index + 1)
                }
            }
            if enabled && rows.count >= 16 {
                Text("The limit is 16 reminders, including imported ones.").foregroundStyle(Look.muted)
            }
        }
        .eventCard()
    }

    private func reminder(_ row: Binding<EventReminder>, number: Int) -> some View {
        let id = row.wrappedValue.id
        let identifier = number == 1 ? "event-reminder" : "event-reminder-\(number)"
        return VStack(alignment: .leading, spacing: 6) {
            HStack(spacing: 8) {
                if allDay {
                    Picker("Reminder \(number)", selection: row.days) {
                        Text("On the day").tag(Int32(0))
                        Text("1 day before").tag(Int32(1))
                        Text("2 days before").tag(Int32(2))
                        Text("1 week before").tag(Int32(7))
                        let days = row.wrappedValue.days
                        if ![0, 1, 2, 7].contains(days) {
                            Text("\(Int(days)) days before").tag(days)
                        }
                    }
                    .labelsHidden()
                    .frame(maxWidth: .infinity)
                    .accessibilityIdentifier(identifier)
                    DatePicker("Time for reminder \(number)", selection: row.clock, displayedComponents: .hourAndMinute)
                        .labelsHidden()
                        .environment(\.locale, Locale(identifier: display.uses24Hours ? "en_GB" : "en_US"))
                        .accessibilityValue(Text(verbatim: display.time(CivilDateTime(gmt: row.wrappedValue.clock))))
                        .accessibilityIdentifier("reminder-time-\(number)")
                } else {
                    Picker("Reminder \(number)", selection: row.preset) {
                        ForEach(EventReminder.presets, id: \.self) { minutes in
                            if minutes == 0 { Text("At start").tag("0") }
                            else { ReminderOptions.title(String(minutes)).tag(String(minutes)) }
                        }
                        Text("Custom…").tag("custom")
                    }
                    .labelsHidden()
                    .frame(maxWidth: .infinity)
                    .accessibilityIdentifier(identifier)
                    if row.wrappedValue.preset == "custom" {
                        TextField("Minutes", text: row.custom)
                            .labelsHidden()
                            .textFieldStyle(.roundedBorder)
                            .frame(width: 74)
                            .accessibilityLabel("Minutes before for reminder \(number)")
                            .accessibilityIdentifier("reminder-minutes-\(number)")
                        Text("minutes before").foregroundStyle(Look.muted)
                    }
                }
                if enabled {
                    Button { rows.removeAll { $0.id == id } } label: {
                        Icon(.x, 16, label: "Remove reminder \(number)").frame(width: 24, height: 24).contentShape(.rect).focusMark()
                    }
                    .buttonStyle(Bare())
                    .accessibilityLabel("Remove reminder \(number)")
                    .hint("Remove reminder \(number)")
                    .accessibilityIdentifier("remove-reminder-\(number)")
                }
            }
            if !row.wrappedValue.valid {
                Text("Enter whole minutes from 0 to 525600.").foregroundStyle(Look.dangerText)
            }
        }
    }
}

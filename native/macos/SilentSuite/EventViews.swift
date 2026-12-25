// SPDX-License-Identifier: AGPL-3.0-only
import SwiftUI

extension Color {
    static let today = Color(hex: "#047857")

    /// `hex` is `#RRGGBB`, as the core writes every colour.
    init(hex: String) {
        let rgb = UInt32(hex.dropFirst(), radix: 16) ?? 0x808080
        self.init(.sRGB, red: Double(rgb >> 16 & 0xFF) / 255, green: Double(rgb >> 8 & 0xFF) / 255,
                  blue: Double(rgb & 0xFF) / 255)
    }
}

/// An occurrence as one day shows it.
struct DayEvent: Identifiable {
    let occurrence: Occurrence
    let calendar: Calendar?
    let day: CivilDate

    var id: String { occurrence.id }
    var title: String { occurrence.title.isEmpty ? String(localized: "Untitled") : occurrence.title }
    var color: Color { calendar.map { Color(hex: $0.color) } ?? .secondary }

    var isAllDay: Bool {
        if case .allDay = occurrence.span { true } else { false }
    }

    /// Nothing for an all-day event, and nothing on the later days of one that runs past midnight.
    var startText: String? {
        guard case .timed(let start, _, _) = occurrence.span, start.date == day else { return nil }
        return start.timeText
    }

    var spokenText: String {
        let waiting = occurrence.waiting ? String(localized: "Not synced yet") : nil
        return [title, startText, calendar?.name, waiting].compactMap(\.self).joined(separator: ", ")
    }
}

/// The colour of the calendar or list. A ring if the server has not confirmed the change yet.
struct ColorDot: View {
    let color: Color
    let isWaiting: Bool
    let size: CGFloat

    var body: some View {
        Circle()
            .strokeBorder(color, lineWidth: isWaiting ? 1.5 : size / 2)
            .frame(width: size, height: size)
            .accessibilityLabel("Not synced yet")
            .accessibilityHidden(!isWaiting)
    }
}

extension AppModel {
    func events(on day: Date, hiding hidden: Set<String>) -> [DayEvent] {
        let day = CivilDate(day)
        return (occurrences[day] ?? []).filter { !hidden.contains($0.calendarId) }.map { occurrence in
            DayEvent(occurrence: occurrence, calendar: calendars.first { $0.id == occurrence.calendarId }, day: day)
        }
    }
}

/// The number of a day, with the marker for today.
struct DayNumber: View {
    let day: Date
    let isToday: Bool
    var isDimmed = false

    var body: some View {
        Text(day, format: .dateTime.day())
            .fontWeight(isToday ? .semibold : .regular)
            .foregroundStyle(isToday ? AnyShapeStyle(.white) : AnyShapeStyle(isDimmed ? .tertiary : .primary))
            .frame(minWidth: 24, minHeight: 24)
            .background(isToday ? Color.today : .clear, in: .circle)
    }
}

/// One line for an event, in the month grid and in the all-day row of the week.
struct EventLine: View {
    static let height: CGFloat = 18

    let event: DayEvent
    let open: () -> Void

    var body: some View {
        Button(action: open) {
            HStack(spacing: 4) {
                ColorDot(color: event.color, isWaiting: event.occurrence.waiting, size: 7)
                // The time shows only where the whole title fits beside it.
                ViewThatFits(in: .horizontal) {
                    if let time = event.startText {
                        HStack(spacing: 4) {
                            Text(event.title)
                            Spacer(minLength: 0)
                            Text(time).foregroundStyle(.secondary)
                        }
                    }
                    Text(event.title).frame(maxWidth: .infinity, alignment: .leading)
                }
                .lineLimit(1)
            }
            .font(.caption)
            .padding(.horizontal, 4)
            .frame(height: Self.height - 2)
            .background(event.isAllDay ? event.color.opacity(0.2) : .clear, in: .rect(cornerRadius: 4))
            .contentShape(.rect)
        }
        .buttonStyle(.plain)
        .padding(.horizontal, 4)
        .padding(.bottom, 2)
        .accessibilityLabel(event.spokenText)
    }
}

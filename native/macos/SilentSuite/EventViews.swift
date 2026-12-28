// SPDX-License-Identifier: AGPL-3.0-only
import SwiftUI

/// An occurrence as one day shows it.
struct DayEvent: Identifiable {
    let occurrence: Occurrence
    let calendar: Calendar?
    let day: CivilDate
    let display: CalendarDisplay

    var id: String { occurrence.id }
    var title: String { occurrence.title.isEmpty ? String(localized: "Untitled") : occurrence.title }
    var color: Color { calendar.map { Color(hex: $0.color) } ?? .secondary }

    var isAllDay: Bool {
        if case .allDay = occurrence.span { true } else { false }
    }

    /// Nothing for an all-day event, and nothing on the later days of one that runs past midnight.
    var startText: String? {
        guard case .timed(let start, _, _) = occurrence.span, start.date == day else { return nil }
        return display.time(start)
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
            DayEvent(occurrence: occurrence, calendar: calendars.first { $0.id == occurrence.calendarId }, day: day, display: display)
        }
    }
}

enum GridLook {
    @MainActor static var outline: Color { Look.border.opacity(LocalPalette.shared.contrast ? 1 : 0.4) }
    @MainActor static func frame(_ scheme: ColorScheme) -> Color {
        Look.border.opacity(LocalPalette.shared.contrast ? 1 : (scheme == .dark ? 0.25 : 0.4))
    }
    static let day = Color(0x79747e)
    @MainActor static var today: Color { Look.primaryStrong }
}

extension DayEvent {
    var gridTitle: String { (occurrence.repeats ? "↻ " : "") + title }

    var ink: Color {
        let rgb = UInt32((calendar?.color ?? "#808080").dropFirst(), radix: 16) ?? 0x808080
        func linear(_ channel: UInt32) -> Double {
            let value = Double(channel & 255) / 255
            return value <= 0.04045 ? value / 12.92 : pow((value + 0.055) / 1.055, 2.4)
        }
        let luminance = 0.2126 * linear(rgb >> 16) + 0.7152 * linear(rgb >> 8) + 0.0722 * linear(rgb)
        // Compare contrast with white and the web app's near-black (#0a1018).
        return (luminance + 0.05) / 0.055 >= 1.05 / (luminance + 0.05) ? Look.Shade.navy950 : .white
    }
}

struct GridEventStyle: ButtonStyle {
    let event: DayEvent
    var radius: CGFloat = 6
    var isBar = false
    @Environment(\.colorScheme) private var scheme
    @State private var hovered = false

    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .foregroundStyle(event.ink)
            .lineLimit(1)
            .clipped()
            .background(event.color.opacity(isBar || hovered ? 1 : 0.92))
            .clipShape(.rect(cornerRadius: radius))
            .contentShape(.rect)
            .shadow(color: .black.opacity(scheme == .dark ? (hovered ? 0.35 : 0.25) : (hovered ? 0.12 : 0.06)),
                    radius: hovered ? 4 : 1, y: hovered ? 2 : 1)
            .offset(y: hovered ? -0.5 : 0)
            .onHover { hovered = $0 }
            .focusMark(gap: 1, color: Look.focusRing)
    }
}

/// One bar per occurrence per week, even when the core returns it in several days.
struct EventBar: Identifiable {
    let event: DayEvent
    let first: Int
    var last: Int
    var row = 0
    var id: String { event.id }

    var continuesLeft: Bool {
        guard case .allDay(let start, _) = event.occurrence.span else { return false }
        return start != event.day
    }

    func continuesRight(in days: [Date]) -> Bool {
        guard case .allDay(_, let end) = event.occurrence.span else { return false }
        return end != CivilDate(days[last])
    }

    static func arrange(_ days: [[DayEvent]]) -> [EventBar] {
        var indices: [String: Int] = [:]
        var bars: [EventBar] = []
        for (index, events) in days.enumerated() {
            for event in events {
                if let existing = indices[event.id] {
                    bars[existing].last = index
                } else {
                    indices[event.id] = bars.count
                    bars.append(EventBar(event: event, first: index, last: index))
                }
            }
        }
        // Reserve continuous space for long events before filling gaps with single-day events.
        bars.sort { ($0.first == $0.last ? 1 : 0) < ($1.first == $1.last ? 1 : 0) }
        var rows: [Set<Int>] = []
        for index in bars.indices {
            let span = bars[index].first...bars[index].last
            let row = rows.firstIndex { $0.isDisjoint(with: span) } ?? rows.count
            if row == rows.count { rows.append([]) }
            rows[row].formUnion(span)
            bars[index].row = row
        }
        return bars
    }
}

struct EventBars: View {
    let bars: [EventBar]
    let state: WindowState
    let days: [Date]
    let month: Bool

    var body: some View {
        GeometryReader { proxy in
            let width = proxy.size.width / 7
            ForEach(bars) { bar in
                let event = bar.event
                let long = bar.first != bar.last
                let left = !month && bar.continuesLeft
                let right = !month && bar.continuesRight(in: days)
                let inset: CGFloat = month ? 10 + 9 * CGFloat(bar.last - bar.first + 1) : 2
                let tips: CGFloat = (left ? 10 : 0) + (right ? 10 : 0)
                let length = width * CGFloat(bar.last - bar.first + 1) - inset - tips
                Button { state.editor = .existing(occurrenceID: event.id) } label: {
                    let prefix = month && !long ? event.startText.map { $0 + " " } ?? "" : ""
                    Text(verbatim: prefix + event.gridTitle)
                        .font(Inter.font(month ? 10.88 : 12, month ? .medium : .semibold))
                        .padding(.leading, 6)
                        .padding(.trailing, month && !long && length < 90 ? 1 : 6)
                        .frame(width: max(1, length), height: long && month ? 21 : 20,
                               alignment: .leading)
                        .overlay(alignment: .leading) {
                            if !month && !left { GridLook.today.frame(width: 4) }
                        }
                }
                .buttonStyle(GridEventStyle(event: event, radius: long && month ? 6 : 4, isBar: !month))
                .overlay(alignment: .leading) {
                    if left { tip.rotationEffect(.degrees(180)).offset(x: -10) }
                }
                .overlay(alignment: .trailing) {
                    if right { tip.offset(x: 10) }
                }
                .accessibilityLabel(event.spokenText + ", " + days[bar.first].formatted(Date.FormatStyle(date: .complete, locale: state.language.locale)))
                .help(event.spokenText)
                .offset(x: CGFloat(bar.first) * width + (month ? 5 : left ? 10 : 0),
                        y: top(of: bar))
            }
        }
    }

    private func top(of bar: EventBar) -> CGFloat {
        guard month else { return CGFloat(bar.row * 22) }
        var top: CGFloat = 0
        for row in 0..<bar.row {
            if let above = bars.first(where: { $0.first == bar.first && $0.row == row }) {
                top += above.first == above.last ? 28 : 29
            } else {
                top += 24
            }
        }
        return top
    }

    private var tip: some View {
        Path { path in
            path.move(to: .zero)
            path.addLine(to: CGPoint(x: 10, y: 10))
            path.addLine(to: CGPoint(x: 0, y: 20))
        }
        .fill(Look.primary.opacity(0.15))
        .frame(width: 10, height: 20)
        .allowsHitTesting(false)
    }
}

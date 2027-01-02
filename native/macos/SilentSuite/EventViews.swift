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
    var holidayColor: Color? = nil
    var color: Color { holidayColor ?? calendar.map { Color(hex: $0.color) } ?? .secondary }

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
        // View-only dates never enter the event editor, search index or export.
        let holidays = (listChoices.holidayRows[day] ?? []).map {
            DayEvent(occurrence: $0, calendar: nil, day: day, display: display,
                     holidayColor: listChoices.holidays.highlight ? Color(0x0d9488) : Color(0x64748b))
        }
        return holidays + (occurrences[day] ?? []).filter { !hidden.contains($0.calendarId) }.map { occurrence in
            DayEvent(occurrence: occurrence, calendar: calendars.first { $0.id == occurrence.calendarId }, day: day, display: display)
        }
    }
}

enum GridLook {
    @MainActor static var outline: Color { Look.border.opacity(LocalPalette.shared.contrast ? 1 : 0.4) }
    @MainActor static func frame(_ scheme: ColorScheme) -> Color {
        Look.border.opacity(LocalPalette.shared.contrast ? 1 : (scheme == .dark ? 0.32 : 0.4))
    }
    static let day = Color(0x79747e)
    @MainActor static var today: Color { Look.primaryStrong }
}

extension DayEvent {
    var gridTitle: String { (occurrence.repeats ? "↻ " : "") + title }
}

struct GridEventStyle: FocusButtonStyle {
    let event: DayEvent
    // Schedule-X renders Week's all-day bars as date-grid-event, separate from timed and Month chips.
    enum Kind { case timed, month, allDay, continuation }
    var kind = Kind.timed

    func face(_ configuration: ButtonStyleConfiguration, isEnabled: Bool) -> some View {
        GridEventFace(label: configuration.label, event: event, kind: kind)
    }
}

private struct GridEventFace: View {
    let label: ButtonStyleConfiguration.Label
    let event: DayEvent
    let kind: GridEventStyle.Kind
    private var weekBar: Bool { kind == .allDay || kind == .continuation }
    @Environment(\.colorScheme) private var scheme
    @State private var hovered = false

    var body: some View {
        label
            .foregroundStyle(Look.foreground)
            .lineLimit(1)
            .clipped()
            .background(event.color.opacity(scheme == .dark ? 0.20 : 0.14))
            .background(Look.surface)
            .overlay(alignment: .leading) {
                HStack(spacing: 0) {
                    if kind == .allDay { GridLook.today.frame(width: 4) }
                    event.color.frame(width: 3)
                }
            }
            .clipShape(.rect(cornerRadius: weekBar ? 4 : 6))
            .contentShape(.rect)
            .opacity(weekBar || hovered ? 1 : 0.92)
            .brightness(hovered && kind == .timed ? (scheme == .dark ? 0.08 : -0.03) : 0)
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
    var density: MonthDensity = .regular

    private var compact: Bool { month && density == .compact }
    private var chipHeight: CGFloat { compact ? 18 : 22 }

    var body: some View {
        GeometryReader { proxy in
            let width = proxy.size.width / 7
            ForEach(bars) { bar in
                let event = bar.event
                let long = bar.first != bar.last
                let left = !month && bar.continuesLeft
                let right = !month && bar.continuesRight(in: days)
                // Schedule-X sizes the bar from each spanned cell's content box.
                let span = CGFloat(bar.last - bar.first + 1)
                let inset: CGFloat = month ? 10 + 13 * span : 2
                let tips: CGFloat = (left ? 10 : 0) + (right ? 10 : 0)
                let length = width * span - inset - tips
                Button { state.editor = .existing(occurrenceID: event.id) } label: {
                    HStack(spacing: 4) {
                        if month && !long, let start = event.startText {
                            Text(start).monospacedDigit().layoutPriority(1)
                        }
                        Text(verbatim: event.gridTitle)
                    }
                    .font(Inter.font(month ? (compact ? 10.88 : 11.68) : 12, month ? .medium : .semibold))
                    .padding(.leading, month ? (compact ? 7 : 9) : left ? 4 : 8)
                    .padding(.trailing, month ? (compact ? 6 : 8) : 4)
                    .frame(width: max(1, length), height: month ? chipHeight : 20, alignment: .leading)
                }
                .disabled(event.holidayColor != nil)
                .buttonStyle(GridEventStyle(event: event, kind: month ? .month : left ? .continuation : .allDay))
                .overlay(alignment: .leading) {
                    if left { tip.rotationEffect(.degrees(180)).offset(x: -10) }
                }
                .overlay(alignment: .trailing) {
                    if right { tip.offset(x: 10) }
                }
                .accessibilityLabel(event.spokenText + ", " + days[bar.first].formatted(Date.FormatStyle(date: .complete, locale: state.language.locale)))
                .help(event.spokenText)
                .offset(x: CGFloat(bar.first) * width + (month ? 7 : left ? 10 : 0),
                        y: top(of: bar))
            }
        }
    }

    private func top(of bar: EventBar) -> CGFloat {
        guard month else { return CGFloat(bar.row * 22) }
        return CGFloat(bar.row) * density.pitch + (compact ? 0 : 2)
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

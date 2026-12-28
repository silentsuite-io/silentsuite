// SPDX-License-Identifier: AGPL-3.0-only
import SwiftUI

struct MonthView: View {
    let model: AppModel
    let state: WindowState

    var body: some View {
        let days = state.days(for: .month)
        let weeks = stride(from: 0, to: days.count, by: 7).map { offset in
            let dates = Array(days[offset..<(offset + 7)])
            let events = dates.map { model.events(on: $0, hiding: model.listChoices.hidden[.calendar] ?? []) }
            return MonthWeek(days: dates, events: events, first: offset == 0)
        }
        GeometryReader { proxy in
            let share = MonthWeek.share(weeks, height: proxy.size.height - 2)
            ScrollView {
                VStack(spacing: 0) {
                    ForEach(weeks) { week in
                        HStack(spacing: 0) {
                            ForEach(week.days.indices, id: \.self) { index in
                                MonthCell(state: state, day: week.days[index], first: week.first,
                                          hidden: week.hidden[index])
                                    .frame(width: max(0, (proxy.size.width - 2) / 7))
                            }
                        }
                        .frame(height: max(week.height, share))
                        .overlay(alignment: .top) { GridLook.outline.frame(height: 1).allowsHitTesting(false) }
                        .overlay {
                            EventBars(bars: week.bars, state: state, days: week.days, month: true)
                                .padding(.top, week.header)
                        }
                    }
                }
            }
            .padding(1)
            .id(days.first)
        }
    }
}

private struct MonthWeek: Identifiable {
    let days: [Date]
    let first: Bool
    let bars: [EventBar]
    let hidden: [Int]
    static let maxRows = 4
    let header: CGFloat
    let height: CGFloat
    var id: Date { days[0] }

    /// Only a week that needs more than an equal share gets extra space.
    static func share(_ weeks: [MonthWeek], height: CGFloat) -> CGFloat {
        var remaining = height
        for (index, minimum) in weeks.map(\.height).sorted(by: >).enumerated() {
            let share = remaining / CGFloat(weeks.count - index)
            if minimum <= share { return share }
            remaining -= minimum
        }
        return 0
    }

    init(days: [Date], events: [[DayEvent]], first: Bool) {
        self.days = days
        self.first = first
        let shown = EventBar.arrange(events).filter { $0.row < Self.maxRows }
        bars = shown
        hidden = events.indices.map { index in
            events[index].count - shown.filter { ($0.first...$0.last).contains(index) }.count
        }
        let rows = (shown.map(\.row).max() ?? -1) + 1
        header = first ? 59 : 42
        let footer: CGFloat = hidden.contains(where: { $0 > 0 }) ? 31 : 3
        height = max(104, header + CGFloat(rows) * EventBar.monthPitch + footer)
    }
}

private struct MonthCell: View {
    let state: WindowState
    let day: Date
    let first: Bool
    let hidden: Int
    @Environment(\.colorScheme) private var scheme
    @State private var hovered = false
    @State private var hoveringMore = false

    var body: some View {
        let today = state.isToday(day)
        VStack(spacing: 0) {
            if first {
                Text(day.formatted(.dateTime.weekday(.abbreviated).locale(state.language.locale)).uppercased())
                    .line(.px11)
                    .foregroundStyle(GridLook.day)
                    .accessibilityHidden(true)
            }
            Text(day, format: .dateTime.day())
                .inter(.xs)
                .foregroundStyle(today ? Color.white : Look.muted)
                .frame(width: 24, height: 24)
                .background(today ? GridLook.today : .clear, in: .circle)
                .accessibilityIdentifier(today ? "month-today" : "month-day")
                .accessibilityLabel(day.formatted(Date.FormatStyle(date: .complete, locale: state.language.locale)))
                .accessibilityAddTraits(.isHeader)
                .accessibilityAction(named: Text("Show week")) { open() }
            if hidden > 0 {
                Button(action: open) {
                    Text(hidden == 1 ? "+ 1 event" : "+ \(hidden) events")
                        .line(.px11, .semibold)
                        .foregroundStyle(Look.primaryText)
                        .padding(.horizontal, 6)
                        .frame(height: 26)
                        .background(hoveringMore ? Look.surface : .clear, in: .rect(cornerRadius: 6))
                        .focusMark(gap: 1, color: Look.focusRing)
                }
                .buttonStyle(Bare())
                .onHover { hoveringMore = $0 }
                .accessibilityLabel("Show week, \(hidden) more events")
                .padding(.top, 8 + CGFloat(MonthWeek.maxRows) * EventBar.monthPitch)
            }
        }
        .padding(.top, 10)
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .top)
        .background(hovered ? Look.surface.opacity(scheme == .dark ? 1 : 0.5) : .clear)
        .overlay { Rectangle().strokeBorder(GridLook.frame(scheme)).padding(.top, 1) }
        .contentShape(.rect)
        .onHover { hovered = $0 }
        .onTapGesture(perform: open)
        .accessibilityElement(children: .contain)
    }

    private func open() {
        state.date = day
        state.mode = .week
    }
}

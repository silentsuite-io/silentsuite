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
            let height = max(58, (proxy.size.height - 2) / CGFloat(weeks.count))
            let density = MonthDensity(rowHeight: height)
            let limit = density.capacity(rowHeight: height)
            ScrollView {
                VStack(spacing: 0) {
                    ForEach(weeks) { week in
                        let shown = week.bars.filter { $0.row < limit }
                        HStack(spacing: 0) {
                            ForEach(week.days.indices, id: \.self) { index in
                                MonthCell(state: state, day: week.days[index], first: week.first,
                                          hidden: week.hidden(on: index, limit: limit), density: density)
                            }
                        }
                        .frame(height: height)
                        .overlay(alignment: .top) { GridLook.outline.frame(height: 1).allowsHitTesting(false) }
                        .overlay {
                            EventBars(bars: shown, state: state, days: week.days, month: true, density: density)
                                .padding(.top, density.header(first: week.first))
                        }
                    }
                }
            }
            .scrollBounceBehavior(.basedOnSize)
            .padding(1)
            .id(days.first)
        }
    }
}

// Match the web grid's first-week budget, including weekday names and an 8-point safety margin.
// Below 58 points per week the grid scrolls so even the last week can show a readable chip.
enum MonthDensity {
    case compact, regular

    init(rowHeight: CGFloat) {
        self = rowHeight < 61 + 4 * Self.regular.pitch + 8 ? .compact : .regular
    }

    var pitch: CGFloat { self == .compact ? 20 : 26 }

    func capacity(rowHeight: CGFloat) -> Int {
        let base: CGFloat = self == .compact ? 31 : 61
        // The web capacity formula budgets 19, but the rendered chip plus gap uses 20.
        let budget: CGFloat = self == .compact ? 19 : pitch
        return min(4, max(1, Int((rowHeight - base - 8) / budget)))
    }

    func header(first: Bool) -> CGFloat {
        self == .compact ? (first ? 30 : 20) : (first ? 55 : 38)
    }
}

private struct MonthWeek: Identifiable {
    let days: [Date]
    let first: Bool
    let bars: [EventBar]
    var id: Date { days[0] }

    init(days: [Date], events: [[DayEvent]], first: Bool) {
        self.days = days
        self.first = first
        bars = EventBar.arrange(events)
    }

    func hidden(on day: Int, limit: Int) -> Int {
        // A spanning bar can leave a gap above it. Count actual overflow, not total minus limit.
        bars.filter { $0.row >= limit && ($0.first...$0.last).contains(day) }.count
    }
}

private struct MonthCell: View {
    let state: WindowState
    let day: Date
    let first: Bool
    let hidden: Int
    let density: MonthDensity
    @Environment(\.colorScheme) private var scheme
    @State private var hovered = false
    @State private var hoveringMore = false

    var body: some View {
        let today = state.isToday(day)
        let compact = density == .compact
        let size: CGFloat = compact ? 16 : 28
        // Keep the date's accessibility frame separate from the full-cell tap target.
        ZStack(alignment: hidden > 0 ? .topLeading : .top) {
            Color.clear
                .contentShape(.rect)
                .onTapGesture(perform: open)
                .accessibilityHidden(true)
            VStack(spacing: 0) {
                if first {
                    Text(day.formatted(.dateTime.weekday(.abbreviated).locale(state.language.locale)).uppercased())
                        .font(Inter.font(compact ? 9.6 : 11, .medium))
                        .frame(height: compact ? 10 : 17)
                        .foregroundStyle(GridLook.day)
                        .accessibilityHidden(true)
                }
                Text(day, format: .dateTime.day())
                    .font(Inter.font(compact ? 11.2 : 12, today ? .bold : .normal))
                    .foregroundStyle(today ? Color.white : Look.muted)
                    .frame(width: size, height: size)
                    .background(today ? GridLook.today : .clear, in: .circle)
                    .accessibilityElement(children: .ignore)
                    .accessibilityIdentifier(today ? "month-today" : "month-day")
                    .accessibilityLabel(day.formatted(Date.FormatStyle(date: .complete, locale: state.language.locale)))
                    .accessibilityAddTraits(.isHeader)
                    .accessibilityAction(named: Text("Show week")) { open() }
            }
            .padding(.top, compact ? 3 : 7)
            .padding(.leading, hidden > 0 ? 6 : 0)
            .onTapGesture(perform: open)
        }
        .overlay(alignment: .topTrailing) {
            if hidden > 0 {
                Button(action: open) {
                    Text(verbatim: "+\(hidden)")
                        .font(Inter.font(10.88, .semibold))
                        .lineLimit(1)
                        .minimumScaleFactor(0.75)
                        .foregroundStyle(Look.primaryText)
                        .padding(.horizontal, 7)
                        .frame(height: 17)
                        .background(hoveringMore ? Look.background : Look.surface.opacity(0.94), in: Capsule())
                        .overlay { Capsule().strokeBorder(GridLook.outline) }
                        .focusMark(gap: 1, color: Look.focusRing)
                }
                .buttonStyle(Bare())
                .onHover { hoveringMore = $0 }
                .accessibilityIdentifier("month-more")
                .accessibilityLabel(hidden == 1 ? Text("Show week, 1 more event") : Text("Show week, \(hidden) more events"))
                .padding(.leading, size + 8)
                .padding(.trailing, 4)
                .padding(.top, compact ? 2 : 3)
            }
        }
        .background(hovered ? Look.surface.opacity(scheme == .dark ? 1 : 0.5) : .clear)
        .overlay { Rectangle().strokeBorder(GridLook.frame(scheme)).padding(.top, 1) }
        .contentShape(.rect)
        .onHover { hovered = $0 }
        .accessibilityElement(children: .contain)
    }

    private func open() {
        state.date = day
        state.mode = .week
    }
}

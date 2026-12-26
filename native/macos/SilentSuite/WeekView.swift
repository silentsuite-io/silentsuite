// SPDX-License-Identifier: AGPL-3.0-only
import SwiftUI

struct WeekView: View {
    let model: AppModel
    let state: WindowState
    @Environment(\.colorScheme) private var scheme

    var body: some View {
        let days = state.days
        let events = days.map { model.events(on: $0, hiding: state.hidden) }
        let bars = EventBar.arrange(events.map { $0.filter(\.isAllDay) })
        let columns = events.map(WeekBlock.arrange)
        GeometryReader { proxy in
            let hours = Hours(columns: columns, space: proxy.size.height)
            let gutter: CGFloat = proxy.size.width < 700 ? 52 : 75
            ScrollView {
                VStack(spacing: 0) {
                    headings(days)
                        .padding(.leading, gutter)
                    EventBars(bars: bars, state: state, days: days, month: false)
                        .frame(height: CGFloat((bars.map(\.row).max() ?? -1) + 1) * 22)
                        .padding(.leading, gutter)
                    GridLook.frame.frame(height: 1)
                    ZStack(alignment: .topLeading) {
                        hourLabels(hours, gutter: gutter)
                        HStack(spacing: 0) {
                            ForEach(days.indices, id: \.self) { index in
                                WeekColumn(day: days[index], blocks: columns[index], hours: hours,
                                           state: state, canCreate: model.canCreate)
                            }
                        }
                        .padding(.leading, gutter)
                    }
                    .frame(height: hours.height * CGFloat(hours.count))
                    .padding(.top, 6)
                }
                .padding(.horizontal, 1)
            }
            .id(days.first)
        }
    }

    private func headings(_ days: [Date]) -> some View {
        HStack(spacing: 0) {
            ForEach(days, id: \.self) { day in
                let today = state.isToday(day)
                VStack(spacing: 4) {
                    Text(day.formatted(.dateTime.weekday(.abbreviated)).uppercased())
                        .font(Inter.font(12, today ? .bold : .medium))
                        .frame(height: 18)
                        .foregroundStyle(today ? GridLook.today : GridLook.day)
                    Text(day, format: .dateTime.day())
                        .font(Inter.font(20, .medium))
                        .foregroundStyle(today ? Color.white : GridLook.day)
                        .frame(width: 40, height: 40)
                        .background(today ? GridLook.today : .clear, in: .circle)
                }
                .frame(maxWidth: .infinity)
                .padding(.top, 20)
                .padding(.bottom, 12)
                .accessibilityElement(children: .ignore)
                .accessibilityLabel(day.formatted(date: .complete, time: .omitted))
                .accessibilityAddTraits([.isHeader, .isStaticText])
                .accessibilityIdentifier(today ? "week-today" : "week-day")
            }
        }
    }

    private func hourLabels(_ hours: Hours, gutter: CGFloat) -> some View {
        VStack(spacing: 0) {
            ForEach(hours.first..<(hours.first + hours.count), id: \.self) { hour in
                Look.border.opacity(scheme == .dark ? 0.25 : 0.4)
                    .frame(height: 1)
                    .padding(.leading, gutter - 15)
                    .frame(height: hours.height, alignment: .top)
                    .overlay(alignment: .topLeading) {
                        if hour != hours.first {
                            Text(hours.label(hour))
                                .inter(.xs)
                                .foregroundStyle(GridLook.day)
                                .offset(x: gutter > 60 ? 17 : 3, y: -8)
                        }
                    }
            }
        }
        .accessibilityHidden(true)
    }
}

/// Expand the usual day for early and late events, and tall windows.
private struct Hours {
    let first: Int
    let count: Int
    let height: CGFloat

    init(columns: [[WeekBlock]], space: CGFloat) {
        let blocks = columns.flatMap { $0 }
        let start = min(7, (blocks.map(\.start).min() ?? 420) / 60)
        let end = max(23, ((blocks.map(\.end).max() ?? 1380) + 59) / 60)
        count = min(24, max(end - start, Int(ceil(space / 72))))
        first = max(0, min(24 - count, start - (count - (end - start)) / 2))
        height = min(72, max(48, space / CGFloat(count)))
    }

    func label(_ hour: Int) -> String {
        let style = Date.FormatStyle(timeZone: .gmt).hour()
        let date = Date(timeIntervalSinceReferenceDate: Double(hour) * 3600)
        return date.formatted(style)
    }

    func y(_ minute: Int) -> CGFloat { CGFloat(minute - first * 60) * height / 60 }

    func slot(from start: CGFloat, to end: CGFloat? = nil) -> Range<Int> {
        func snap(_ y: CGFloat) -> Int {
            first * 60 + min(count * 2, max(0, Int((y * 2 / height).rounded()))) * 30
        }
        let a = snap(start)
        let b = end.map(snap) ?? a
        let lower = min((first + count) * 60 - 30, min(a, b))
        return lower..<max(lower + (end == nil ? 60 : 30), max(a, b))
    }
}

private struct WeekColumn: View {
    let day: Date
    let blocks: [WeekBlock]
    let hours: Hours
    let state: WindowState
    let canCreate: Bool
    @GestureState private var selection: Range<Int>? = nil
    @Environment(\.colorScheme) private var scheme

    var body: some View {
        GeometryReader { proxy in
            ZStack(alignment: .topLeading) {
                Color.clear
                    .contentShape(.rect)
                    .onTapGesture { point in create(hours.slot(from: point.y)) }
                    .gesture(DragGesture(minimumDistance: 10)
                        .updating($selection) { drag, value, _ in
                            if canCreate { value = hours.slot(from: drag.startLocation.y, to: drag.location.y) }
                        }
                        .onEnded { drag in create(hours.slot(from: drag.startLocation.y, to: drag.location.y)) })
                ForEach(blocks) { block in
                    let width = proxy.size.width * 0.95 / CGFloat(block.laneCount)
                    let height = block.height(perHour: hours.height)
                    Button { state.editor = .existing(occurrenceID: block.id) } label: {
                        BlockLabel(block: block, width: width, height: height)
                    }
                    .buttonStyle(GridEventStyle(event: block.event))
                    .help(block.event.spokenText + " " + block.event.occurrence.location)
                    .accessibilityLabel(block.event.spokenText + ", " + day.formatted(date: .complete, time: .omitted))
                    .offset(x: width * CGFloat(block.lane) + 3, y: hours.y(block.start) + 1)
                }
                if state.isToday(day) { nowLine.allowsHitTesting(false) }
                if let selection {
                    selectionBox(selection).allowsHitTesting(false)
                }
            }
        }
        .overlay(alignment: .leading) {
            Look.border.opacity(scheme == .dark ? 0.25 : 0.4).frame(width: 1).allowsHitTesting(false)
        }
    }

    private func create(_ slot: Range<Int>) {
        guard canCreate, state.editor == nil else { return }
        state.editor = .new(day, minutes: slot)
    }

    private var nowLine: some View {
        TimelineView(.everyMinute) { _ in
            let time = SystemCalendar.current.dateComponents([.hour, .minute], from: Clock.now)
            let minute = (time.hour ?? 0) * 60 + (time.minute ?? 0)
            if minute >= hours.first * 60 && minute < (hours.first + hours.count) * 60 {
                Look.primaryText.frame(height: 2)
                    .overlay(alignment: .leading) { Circle().fill(Look.primaryText).frame(width: 8).offset(x: -4) }
                    .offset(y: hours.y(minute))
            }
        }
    }

    private func selectionBox(_ slot: Range<Int>) -> some View {
        let start = CivilDate(day).gmtDate().addingTimeInterval(Double(slot.lowerBound) * 60)
        let end = start.addingTimeInterval(Double(slot.count) * 60)
        return VStack(spacing: 0) {
            Text(CivilDateTime(gmt: start).timeText).frame(maxWidth: .infinity, alignment: .leading)
            Text(CivilDateTime(gmt: end).timeText).frame(maxWidth: .infinity, alignment: .trailing)
        }
        .inter(.px11, .medium)
        .foregroundStyle(Look.primaryText)
        .padding(.horizontal, 6)
        .frame(height: CGFloat(slot.count) * hours.height / 60)
        .background(Look.primary.opacity(0.15), in: .rect(cornerRadius: 8))
        .overlay { RoundedRectangle(cornerRadius: 8).strokeBorder(Look.primary.opacity(0.5), lineWidth: 2) }
        .offset(y: hours.y(slot.lowerBound))
    }
}

private struct BlockLabel: View {
    let block: WeekBlock
    let width: CGFloat
    let height: CGFloat

    var body: some View {
        let event = block.event
        let start = CivilDateTime(gmt: event.day.gmtDate().addingTimeInterval(Double(block.start) * 60)).timeText
        let end = CivilDateTime(gmt: event.day.gmtDate().addingTimeInterval(Double(block.end) * 60)).timeText
        Group {
            if height < 36 {
                HStack(spacing: 6) {
                    Text(event.gridTitle).font(Inter.font(10.88, .semibold))
                    if width > 90 {
                        Spacer(minLength: 0)
                        Text(start).font(Inter.font(10.88, .medium)).fixedSize()
                    }
                }
            } else {
                VStack(alignment: .leading, spacing: 1) {
                    Text(event.gridTitle).font(Inter.font(11.52, .semibold))
                    detail(.clock, start + " – " + end)
                    if height >= 92 && !event.occurrence.location.isEmpty {
                        detail(.mapPin, event.occurrence.location)
                    }
                }
            }
        }
        .padding(.horizontal, min(8, width / 8))
        .padding(.vertical, height >= 58 ? 3 : 0)
        .frame(width: width, height: height, alignment: height >= 58 ? .topLeading : .leading)
    }

    private func detail(_ icon: Lucide, _ text: String) -> some View {
        HStack(spacing: 4) {
            Icon(icon, 15).foregroundStyle(Look.primaryText)
            Text(text).font(Inter.font(11.52, .medium))
        }
    }
}

/// Where an event sits in a day column: minutes from midnight, and a lane beside the events it
/// overlaps.
private struct WeekBlock: Identifiable {
    let event: DayEvent
    let start: Int
    let end: Int
    var lane = 0
    var laneCount = 1

    var id: String { event.id }

    init?(_ event: DayEvent) {
        guard case .timed(let start, let end, _) = event.occurrence.span else { return nil }
        self.event = event
        // Times are already in the display zone. Split at midnight before assigning lanes.
        let first = start.date == event.day ? Int(start.hour * 60 + start.minute) : 0
        let last = end.date == event.day ? Int(end.hour * 60 + end.minute) : 24 * 60
        // The fall clock change can put the displayed end before the start.
        self.start = min(first, last > first ? 1439 : 1410)
        self.end = min(1440, last > first ? last : self.start + 30)
    }

    func height(perHour hourHeight: CGFloat) -> CGFloat {
        max(12, CGFloat(end - start) / 60 * hourHeight)
    }

    static func arrange(_ events: [DayEvent]) -> [WeekBlock] {
        var arranged: [WeekBlock] = []
        var group: [WeekBlock] = []
        var laneEnds: [Int] = []

        func finishGroup() {
            arranged += group.map { block in
                var block = block
                block.laneCount = laneEnds.count
                return block
            }
            group = []
            laneEnds = []
        }

        for var block in events.compactMap(WeekBlock.init).sorted(by: { ($0.start, $1.end) < ($1.start, $0.end) }) {
            if let groupEnd = laneEnds.max(), block.start >= groupEnd { finishGroup() }
            if let free = laneEnds.firstIndex(where: { $0 <= block.start }) {
                block.lane = free
                laneEnds[free] = block.end
            } else {
                block.lane = laneEnds.count
                laneEnds.append(block.end)
            }
            group.append(block)
        }
        finishGroup()
        return arranged
    }
}

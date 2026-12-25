// SPDX-License-Identifier: AGPL-3.0-only
import SwiftUI

struct WeekView: View {
    let model: AppModel
    let state: WindowState

    private static let hourHeight: CGFloat = 44
    private static let gutter: CGFloat = 56

    var body: some View {
        let days = state.days
        let events = days.map { model.events(on: $0, hiding: state.hidden) }

        VStack(spacing: 0) {
            HStack(spacing: 0) {
                Color.clear.frame(width: Self.gutter, height: 1)
                ForEach(days, id: \.self) { day in
                    HStack(spacing: 4) {
                        Text(day, format: .dateTime.weekday(.abbreviated)).foregroundStyle(.secondary)
                        DayNumber(day: day, isToday: state.isToday(day))
                    }
                    .frame(maxWidth: .infinity)
                    .accessibilityElement(children: .ignore)
                    .accessibilityLabel(day.formatted(date: .complete, time: .omitted))
                    .accessibilityAddTraits(.isHeader)
                }
            }
            .padding(.vertical, 4)

            HStack(alignment: .top, spacing: 0) {
                Color.clear.frame(width: Self.gutter, height: 1)
                ForEach(days.indices, id: \.self) { index in
                    VStack(spacing: 0) {
                        ForEach(events[index].filter(\.isAllDay)) { event in
                            EventLine(event: event) { state.editor = .existing(occurrenceID: event.id) }
                        }
                    }
                    .frame(maxWidth: .infinity, alignment: .top)
                }
            }
            .padding(.bottom, 4)
            Divider()

            ScrollViewReader { proxy in
                ScrollView {
                    HStack(alignment: .top, spacing: 0) {
                        hours
                        ForEach(days.indices, id: \.self) { index in
                            column(events[index].filter { !$0.isAllDay }, day: days[index])
                        }
                    }
                }
                // A scroll bar that is always visible would push the columns out of line with the days.
                .scrollIndicators(.never)
                .onAppear { proxy.scrollTo(8, anchor: .top) }
            }
        }
    }

    private var hours: some View {
        VStack(spacing: 0) {
            ForEach(0..<24) { hour in
                Text(CivilDateTime(gmt: Date(timeIntervalSinceReferenceDate: Double(hour) * 3600)).timeText)
                    .inter(.xs)
                    .fixedSize()
                    .foregroundStyle(.secondary)
                    .frame(width: Self.gutter - 6, height: Self.hourHeight, alignment: .topTrailing)
                    .padding(.trailing, 6)
                    .id(hour)
            }
        }
        .accessibilityHidden(true)
    }

    private func column(_ events: [DayEvent], day: Date) -> some View {
        ZStack(alignment: .topLeading) {
            VStack(spacing: 0) {
                ForEach(0..<24) { _ in
                    Color.clear
                        .frame(height: Self.hourHeight)
                        .overlay(alignment: .top) { Rectangle().fill(Look.border).frame(height: 1) }
                }
            }
            GeometryReader { proxy in
                ForEach(WeekBlock.arrange(events)) { block in
                    let width = proxy.size.width / CGFloat(block.laneCount)
                    button(block, day: day)
                        .frame(width: max(0, width - 2), height: block.height(perHour: Self.hourHeight))
                        .offset(x: width * CGFloat(block.lane) + 1,
                                y: CGFloat(block.start) / 60 * Self.hourHeight)
                }
            }
        }
        .frame(maxWidth: .infinity)
        .frame(height: 24 * Self.hourHeight)
        .overlay(alignment: .leading) { Rectangle().fill(Look.border).frame(width: 1) }
        .contentShape(.rect)
        .onTapGesture(count: 2) {
            if model.canCreate { state.editor = .new(day) }
        }
    }

    private func button(_ block: WeekBlock, day: Date) -> some View {
        Button { state.editor = .existing(occurrenceID: block.id) } label: {
            VStack(alignment: .leading, spacing: 0) {
                HStack(spacing: 4) {
                    if block.event.occurrence.waiting {
                        ColorDot(color: block.event.color, isWaiting: true, size: 7)
                    }
                    Text(block.event.title).fontWeight(.medium)
                }
                if let time = block.event.startText, block.end - block.start >= 45 {
                    Text(time).foregroundStyle(.secondary)
                }
            }
            .inter(.xs)
            .lineLimit(1)
            .padding(.leading, 7)
            .padding(.vertical, 1)
            .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
            .background(block.event.color.opacity(0.2))
            .overlay(alignment: .leading) { Rectangle().fill(block.event.color).frame(width: 3) }
            .clipShape(.rect(cornerRadius: 4))
            .contentShape(.rect)
        }
        .buttonStyle(.plain)
        .accessibilityLabel(block.event.spokenText + ", " + day.formatted(.dateTime.weekday(.wide).day().month(.wide)))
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
        // Tall enough for one line of text, also just before midnight and in the hour a clock
        // change repeats.
        let lowest = 24
        let first = start.date == event.day ? Int(start.hour * 60 + start.minute) : 0
        let last = end.date == event.day ? Int(end.hour * 60 + end.minute) : 24 * 60
        self.start = min(first, 24 * 60 - lowest)
        self.end = max(last, self.start + lowest)
    }

    func height(perHour hourHeight: CGFloat) -> CGFloat {
        CGFloat(min(end, 24 * 60) - start) / 60 * hourHeight - 1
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

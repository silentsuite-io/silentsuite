// SPDX-License-Identifier: AGPL-3.0-only
import SwiftUI

struct WeekView: View {
    let model: AppModel
    let state: WindowState
    @Environment(\.colorScheme) private var scheme

    var body: some View {
        let days = state.days(for: .week)
        let zone = state.display.zone
        let plan = model.listChoices.planning
        let events = days.map { model.events(on: $0, hiding: model.listChoices.hidden[.calendar] ?? []) }
        let bars = EventBar.arrange(events.map { $0.filter(\.isAllDay) })
        let columns = events.map(WeekBlock.arrange)
        GeometryReader { proxy in
            let hours = Hours(columns: columns, space: proxy.size.height, display: state.display)
            let gutter: CGFloat = proxy.size.width < 620 ? 52 : 75
            ScrollView {
                VStack(spacing: 0) {
                    headings(days)
                        .padding(.leading, gutter)
                    EventBars(bars: bars, state: state, days: days, month: false)
                        .frame(height: max(0, CGFloat((bars.map(\.row).max() ?? -1) + 1) * 22 - 2))
                        .padding(.leading, gutter)
                    GridLook.outline.frame(height: 1)
                    ZStack(alignment: .topLeading) {
                        hourLabels(hours, gutter: gutter)
                        HStack(spacing: 0) {
                            ForEach(days.indices, id: \.self) { index in
                                WeekColumn(day: days[index], index: index, blocks: columns[index], hours: hours,
                                           model: model, state: state, canCreate: model.canCreate)
                            }
                        }
                        .onGeometryChange(for: TaskPlanning.Grid.self, of: {
                            TaskPlanning.Grid(frame: $0.frame(in: .global), days: days, first: hours.first,
                                              count: hours.count, zone: zone)
                        }) { plan.grid = $0 }
                        .padding(.leading, gutter)
                    }
                    .frame(height: hours.height * CGFloat(hours.count))
                    .padding(.top, 6)
                }
                .padding(.horizontal, 1)
            }
            .onGeometryChange(for: CGRect.self, of: { $0.frame(in: .global) }) {
                plan.viewport = $0
            }
            .id(ObjectIdentifier(model.listChoices))
            .id(days.first)
            .id(state.display.zone)
        }
    }

    private func headings(_ days: [Date]) -> some View {
        HStack(spacing: 0) {
            ForEach(days, id: \.self) { day in
                let today = state.isToday(day)
                VStack(spacing: 2) {
                    Text(day.formatted(.dateTime.weekday(.abbreviated).locale(state.language.locale)))
                        .font(Inter.font(12, today ? .bold : .medium))
                        .frame(height: 15)
                        .foregroundStyle(today ? GridLook.today : GridLook.day)
                    Text(day, format: .dateTime.day())
                        .font(Inter.font(14, .semibold))
                        .monospacedDigit()
                        .foregroundStyle(today ? Color.white : GridLook.day)
                        .frame(width: 28, height: 28)
                        .background(today ? GridLook.today : .clear, in: .circle)
                }
                .frame(maxWidth: .infinity)
                .padding(.top, 10)
                .padding(.bottom, 2)
                .accessibilityElement(children: .ignore)
                .accessibilityLabel(day.formatted(Date.FormatStyle(date: .complete, locale: state.language.locale)))
                .accessibilityAddTraits([.isHeader, .isStaticText])
                .accessibilityIdentifier(today ? "week-today" : "week-day")
            }
        }
    }

    private func hourLabels(_ hours: Hours, gutter: CGFloat) -> some View {
        VStack(spacing: 0) {
            ForEach(hours.first..<(hours.first + hours.count), id: \.self) { hour in
                GridLook.frame(scheme)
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

    let display: CalendarDisplay

    init(columns: [[WeekBlock]], space: CGFloat, display: CalendarDisplay) {
        self.display = display
        let blocks = columns.flatMap { $0 }
        let start = min(display.startHour, (blocks.map(\.start).min() ?? 1440) / 60)
        let end = max(display.endHour, ((blocks.map(\.end).max() ?? 0) + 59) / 60)
        count = min(24, max(end - start, Int(ceil(space / 72))))
        first = max(0, min(24 - count, start - (count - (end - start)) / 2))
        height = min(72, max(48, space / CGFloat(count)))
    }

    func label(_ hour: Int) -> String {
        let date = Date(timeIntervalSinceReferenceDate: Double(hour) * 3600)
        return display.time(CivilDateTime(gmt: date), hourOnly: true)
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
    let index: Int
    let blocks: [WeekBlock]
    let hours: Hours
    let model: AppModel
    let state: WindowState
    let canCreate: Bool
    @GestureState private var dragging = false
    @State private var proposal: Proposal?
    @State private var cancelled = false
    @State private var keys: Any?
    @GestureState private var selection: Range<Int>? = nil
    @Environment(\.colorScheme) private var scheme

    var body: some View {
        GeometryReader { proxy in
            ZStack(alignment: .topLeading) {
                Color.clear
                    .contentShape(.rect)
                    .onTapGesture { point in
                        let slot = hours.slot(from: point.y)
                        let plan = model.listChoices.planning
                        if var armed = plan.armed {
                            armed.start = CivilDate(day).gmtDate().addingTimeInterval(Double(slot.lowerBound * 60))
                            plan.place(armed, model, state)
                        } else {
                            create(slot)
                        }
                    }
                    .gesture(DragGesture(minimumDistance: 10)
                        .updating($selection) { drag, value, _ in
                            if canCreate && model.listChoices.planning.armed == nil {
                                value = hours.slot(from: drag.startLocation.y, to: drag.location.y)
                            }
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
                    .accessibilityLabel(block.event.spokenText + ", " + day.formatted(Date.FormatStyle(date: .complete, locale: state.language.locale)))
                    .highPriorityGesture(move(block, width: proxy.size.width, height: height),
                                         including: block.event.occurrence.canMove ? .all : .subviews)
                    .offset(x: width * CGFloat(block.lane) + 3, y: hours.y(block.start) + 1)
                }
                if state.isToday(day) { nowLine.allowsHitTesting(false) }
                if let selection {
                    selectionBox(selection).allowsHitTesting(false)
                }
                if let proposal, !cancelled {
                    preview(proposal, width: proxy.size.width).allowsHitTesting(false)
                }
            }
        }
        .zIndex(proposal == nil ? 0 : 1)
        .onChange(of: dragging) { _, moving in
            if moving {
                cancelled = false
                keys = NSEvent.addLocalMonitorForEvents(matching: .keyDown) { event in
                    guard event.keyCode == 53 else { return event }
                    cancelled = true
                    return nil
                }
            } else {
                proposal = nil
                removeKeys()
            }
        }
        .onDisappear { removeKeys() }
        .overlay(alignment: .leading) {
            GridLook.frame(scheme).frame(width: 1).allowsHitTesting(false)
        }
    }

    private func removeKeys() {
        keys.map(NSEvent.removeMonitor)
        keys = nil
    }

    private struct Proposal {
        let id: String
        let revision: String
        let title: String
        let resizing: Bool
        let shift: Int
        let minutes: Range<Int>
    }

    private func move(_ block: WeekBlock, width: CGFloat, height: CGFloat) -> some Gesture {
        DragGesture(minimumDistance: 5)
            .updating($dragging) { _, value, _ in value = true }
            .onChanged { drag in
                let event = block.event.occurrence
                guard event.canMove, width > 0 else { return }
                let resizing = drag.startLocation.y >= height - 6
                let delta = drag.translation.height * 60 / hours.height
                let bottom = (hours.first + hours.count) * 60
                let shift = Int((drag.translation.width / width).rounded())
                let start: Int
                let end: Int
                if resizing {
                    start = block.start
                    let snapped = Int(((CGFloat(block.end) + delta) / 30).rounded()) * 30
                    end = min(bottom, max(start + 30, snapped))
                } else {
                    let length = block.end - block.start
                    let snapped = Int(((CGFloat(block.start) + delta) / 30).rounded()) * 30
                    start = min(bottom - length, max(hours.first * 60, snapped))
                    end = start + length
                }
                proposal = Proposal(id: block.id, revision: proposal?.revision ?? event.revision, title: block.event.title,
                                    resizing: resizing, shift: resizing ? 0 : min(6 - index, max(-index, shift)),
                                    minutes: start..<end)
            }
            .onEnded { _ in
                guard let proposal, !cancelled, state.editor == nil, block.event.occurrence.canMove,
                      proposal.shift != 0 || proposal.minutes != (block.start..<block.end) else { return }
                let midnight = CivilDate(day).gmtDate().addingTimeInterval(Double(proposal.shift) * 86400)
                guard case .timed(let oldStart, let oldEnd, _) = block.event.occurrence.span else { return }
                // A resize must not round the original start, nor a move the duration.
                let start = proposal.resizing ? oldStart.gmtDate
                    : midnight.addingTimeInterval(Double(proposal.minutes.lowerBound) * 60)
                let end = proposal.resizing ? midnight.addingTimeInterval(Double(proposal.minutes.upperBound) * 60)
                    : start.addingTimeInterval(oldEnd.gmtDate.timeIntervalSince(oldStart.gmtDate))
                state.editor = .reschedule(id: proposal.id, revision: proposal.revision, start: start, end: end,
                                           display: block.event.display)
            }
    }

    private func preview(_ proposal: Proposal, width: CGFloat) -> some View {
        let color = proposal.resizing ? Look.Shade.blue500 : Look.accentSolid
        let start = CivilDate(day).gmtDate().addingTimeInterval(Double(proposal.minutes.lowerBound) * 60)
        let end = start.addingTimeInterval(Double(proposal.minutes.count) * 60)
        return VStack(alignment: .leading, spacing: 0) {
            if !proposal.resizing && proposal.minutes.count >= 45 {
                Text(proposal.title).line(.px11, .semibold)
            }
            Text(state.display.time(CivilDateTime(gmt: start)) + " – " + state.display.time(CivilDateTime(gmt: end)))
                .line(.px10, .medium)
        }
        .foregroundStyle(proposal.resizing ? Color(light: 0x2563eb, dark: 0x60a5fa) : Look.primaryText)
        .padding(.horizontal, 6)
        .frame(width: width, height: hours.height * CGFloat(proposal.minutes.count) / 60,
               alignment: proposal.resizing ? .bottomLeading : .topLeading)
        .background(color.opacity(0.2), in: .rect(cornerRadius: 8))
        .overlay { RoundedRectangle(cornerRadius: 8).strokeBorder(color.opacity(0.6), lineWidth: 2) }
        .offset(x: width * CGFloat(proposal.shift), y: hours.y(proposal.minutes.lowerBound))
    }

    private func create(_ slot: Range<Int>) {
        guard canCreate, state.editor == nil, model.listChoices.planning.armed == nil else { return }
        state.editor = .new(day, minutes: slot)
    }

    private var nowLine: some View {
        TimelineView(.everyMinute) { _ in
            let time = state.display.clock.dateComponents([.hour, .minute], from: Clock.now)
            let minute = (time.hour ?? 0) * 60 + (time.minute ?? 0)
            if minute >= hours.first * 60 && minute < (hours.first + hours.count) * 60 {
                Look.primaryText.frame(height: 2)
                    .overlay(alignment: .leading) { Circle().fill(Look.primaryText).frame(width: 8, height: 8).offset(x: -4) }
                    .offset(y: hours.y(minute))
            }
        }
    }

    private func selectionBox(_ slot: Range<Int>) -> some View {
        let start = CivilDate(day).gmtDate().addingTimeInterval(Double(slot.lowerBound) * 60)
        let end = start.addingTimeInterval(Double(slot.count) * 60)
        return VStack(spacing: 0) {
            Text(state.display.time(CivilDateTime(gmt: start))).frame(maxWidth: .infinity, alignment: .leading)
            Text(state.display.time(CivilDateTime(gmt: end))).frame(maxWidth: .infinity, alignment: .trailing)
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
        let start = event.display.time(CivilDateTime(gmt: event.day.gmtDate().addingTimeInterval(Double(block.start) * 60)))
        let end = event.display.time(CivilDateTime(gmt: event.day.gmtDate().addingTimeInterval(Double(block.end) * 60)))
        Group {
            if height < 36 {
                HStack(spacing: width < 100 ? 2 : 6) {
                    // A truncated title must not hide the repeat marker beside the time.
                    if event.occurrence.repeats && width >= 76 {
                        HStack(spacing: 2) {
                            Text("↻").fixedSize()
                            Text(event.title).lineLimit(1)
                        }
                        .font(Inter.font(10.88, .semibold))
                    } else {
                        Text(event.gridTitle).font(Inter.font(10.88, .semibold))
                    }
                    // Keep the start readable in a narrow day, but leave overlapping lanes a title.
                    if width >= 76 {
                        Spacer(minLength: 0)
                        Text(start).font(Inter.font(10.88, .medium)).fixedSize()
                    }
                }
            } else {
                VStack(alignment: .leading, spacing: 1) {
                    Text(event.gridTitle).font(Inter.font(11.68, .semibold))
                        .minimumScaleFactor(0.9)
                    time(start, end)
                    if height >= 92 && !event.occurrence.location.isEmpty {
                        detail(.mapPin, event.occurrence.location)
                    }
                }
            }
        }
        .padding(.leading, min(9, width / 8))
        .padding(.trailing, min(8, width / 8))
        .padding(.vertical, height >= 58 ? 4 : 0)
        .frame(width: width, height: height, alignment: height >= 58 ? .topLeading : .leading)
    }

    private func time(_ start: String, _ end: String) -> some View {
        HStack(spacing: 4) {
            Icon(.clock, 15).foregroundStyle(Look.primaryText)
            ViewThatFits(in: .horizontal) {
                Text(verbatim: start + " – " + end).fixedSize()
                // In a normal week column the repeated AM or PM may be all that overflows.
                if !block.event.display.uses24Hours && start.suffix(3) == end.suffix(3) {
                    Text(verbatim: start + " – " + String(end.dropLast(3))).fixedSize()
                }
                Text(verbatim: start).minimumScaleFactor(0.85)
            }
            .font(Inter.font(11.68, .medium))
        }
    }

    private func detail(_ icon: Lucide, _ text: String) -> some View {
        HStack(spacing: 4) {
            Icon(icon, 15).foregroundStyle(Look.primaryText)
            Text(text).font(Inter.font(11.68, .medium)).minimumScaleFactor(0.85)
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

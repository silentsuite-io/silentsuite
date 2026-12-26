// SPDX-License-Identifier: AGPL-3.0-only
import SwiftUI

struct MonthView: View {
    let model: AppModel
    let state: WindowState

    var body: some View {
        let days = state.days

        VStack(spacing: 0) {
            HStack(spacing: 0) {
                ForEach(days.prefix(7), id: \.self) { day in
                    Text(day, format: .dateTime.weekday(.abbreviated))
                        .font(.callout)
                        .foregroundStyle(.secondary)
                        .frame(maxWidth: .infinity, alignment: .trailing)
                        .padding(.trailing, 8)
                }
            }
            .padding(.vertical, 6)
            .accessibilityHidden(true)

            GeometryReader { proxy in
                let height = proxy.size.height / CGFloat(days.count / 7)
                LazyVGrid(columns: Array(repeating: GridItem(.flexible(), spacing: 0), count: 7), spacing: 0) {
                    ForEach(days, id: \.self) { day in
                        MonthCell(model: model, state: state, day: day, height: height)
                    }
                }
            }
        }
    }
}

private struct MonthCell: View {
    let model: AppModel
    let state: WindowState
    let day: Date
    let height: CGFloat

    var body: some View {
        let events = model.events(on: day, hiding: state.hidden)
        let lines = max(1, Int((height - 34) / EventLine.height))
        let shown = events.count > lines ? lines - 1 : events.count
        let isInMonth = SystemCalendar.current.isDate(day, equalTo: state.date, toGranularity: .month)
        let isToday = state.isToday(day)

        VStack(alignment: .leading, spacing: 0) {
            DayNumber(day: day, isToday: isToday, isDimmed: !isInMonth)
                .frame(maxWidth: .infinity, alignment: .trailing)
                .padding(4)
                // A heading of its own. SwiftUI stretches the only element in a container over all
                // of it, so without this VoiceOver would outline the whole day for a single event.
                .accessibilityLabel(day.formatted(date: .complete, time: .omitted))
                .accessibilityAddTraits(.isHeader)
            ForEach(events.prefix(shown)) { event in
                EventLine(event: event) { state.editor = .existing(occurrenceID: event.id) }
                    .opacity(isInMonth ? 1 : 0.5)
            }
            if shown < events.count {
                Button("\(events.count - shown) more") {
                    state.date = day
                    state.mode = .week
                }
                .buttonStyle(.plain)
                .font(.caption)
                .foregroundStyle(.secondary)
                .padding(.horizontal, 8)
                .frame(height: EventLine.height)
            }
        }
        .frame(maxWidth: .infinity, alignment: .top)
        .frame(height: height, alignment: .top)
        .overlay(alignment: .top) { Rectangle().fill(.separator).frame(height: 1) }
        .overlay(alignment: .leading) { Rectangle().fill(.separator).frame(width: 1) }
        .contentShape(.rect)
        .onTapGesture(count: 2) {
            if model.canCreate { state.editor = .new(day) }
        }
        .accessibilityElement(children: .contain)
    }
}

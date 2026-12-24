// SPDX-License-Identifier: AGPL-3.0-only
import SwiftUI

struct MonthView: View {
    let month: Date
    let today: Date
    let model: CalendarModel
    let hidden: Set<String>

    private let calendar = SystemCalendar.current

    var body: some View {
        let days = visibleDays
        let calendars = Dictionary(uniqueKeysWithValues: model.calendars.map { ($0.id, $0) })

        VStack(spacing: 0) {
            HStack(spacing: 0) {
                ForEach(weekdays, id: \.self) { name in
                    Text(name)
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
                        DayCell(
                            day: day,
                            isInMonth: calendar.isDate(day, equalTo: month, toGranularity: .month),
                            isToday: calendar.isDate(day, inSameDayAs: today),
                            occurrences: (model.occurrences[CivilDate(day)] ?? []).filter { !hidden.contains($0.calendarId) },
                            calendars: calendars,
                            height: height
                        )
                    }
                }
            }
        }
        .overlay {
            if model.failed {
                ContentUnavailableView("Could Not Load the Calendar", systemImage: "exclamationmark.triangle")
                    .background()
            }
        }
        .task(id: days) {
            await model.load(firstDay: CivilDate(days[0]), dayCount: days.count)
        }
    }

    /// Whole weeks covering the month, starting on the first weekday of the user's region.
    private var visibleDays: [Date] {
        let interval = calendar.dateInterval(of: .month, for: month)!
        var day = calendar.dateInterval(of: .weekOfYear, for: interval.start)!.start
        var days: [Date] = []
        while day < interval.end || days.count % 7 != 0 {
            days.append(day)
            day = calendar.date(byAdding: .day, value: 1, to: day)!
        }
        return days
    }

    private var weekdays: [String] {
        let names = calendar.shortStandaloneWeekdaySymbols
        let first = calendar.firstWeekday - 1
        return Array(names[first...] + names[..<first])
    }
}

private struct DayCell: View {
    let day: Date
    let isInMonth: Bool
    let isToday: Bool
    let occurrences: [Occurrence]
    let calendars: [String: Calendar]
    let height: CGFloat

    private static let rowHeight: CGFloat = 18

    var body: some View {
        let rows = max(1, Int((height - 34) / Self.rowHeight))
        let shown = occurrences.count > rows ? rows - 1 : occurrences.count

        VStack(alignment: .leading, spacing: 0) {
            Text(day, format: .dateTime.day())
                .fontWeight(isToday ? .semibold : .regular)
                .foregroundStyle(isToday ? AnyShapeStyle(.white) : AnyShapeStyle(isInMonth ? .primary : .tertiary))
                .frame(minWidth: 24, minHeight: 24)
                .background(isToday ? Color(hex: "#047857") : .clear, in: .circle)
                .frame(maxWidth: .infinity, alignment: .trailing)
                .padding(4)
                .accessibilityHidden(true)
            ForEach(occurrences.prefix(shown), id: \.id) { occurrence in
                row(occurrence)
            }
            if shown < occurrences.count {
                Text("\(occurrences.count - shown) more")
                    .font(.caption)
                    .foregroundStyle(.secondary)
                    .padding(.horizontal, 8)
                    .frame(height: Self.rowHeight)
            }
        }
        .frame(maxWidth: .infinity, alignment: .top)
        .frame(height: height, alignment: .top)
        .overlay(alignment: .top) { Rectangle().fill(.separator).frame(height: 1) }
        .overlay(alignment: .leading) { Rectangle().fill(.separator).frame(width: 1) }
        .accessibilityElement(children: .contain)
        .accessibilityLabel(day.formatted(date: .complete, time: .omitted) + (isToday ? ", Today" : ""))
    }

    private func row(_ occurrence: Occurrence) -> some View {
        let info = calendars[occurrence.calendarId]
        let color = info.map { Color(hex: $0.color) } ?? .secondary
        let isAllDay = if case .allDay = occurrence.span { true } else { false }
        let time = startTime(of: occurrence)
        return HStack(spacing: 4) {
            Circle().fill(color).frame(width: 7, height: 7)
            // The time shows only where the whole title fits beside it.
            ViewThatFits(in: .horizontal) {
                if let time {
                    HStack(spacing: 4) {
                        Text(occurrence.title)
                        Spacer(minLength: 0)
                        Text(time).foregroundStyle(.secondary)
                    }
                }
                Text(occurrence.title).frame(maxWidth: .infinity, alignment: .leading)
            }
            .lineLimit(1)
        }
        .font(.caption)
        .padding(.horizontal, 4)
        .frame(height: Self.rowHeight - 2)
        .background(isAllDay ? color.opacity(0.2) : .clear, in: .rect(cornerRadius: 4))
        .padding(.horizontal, 4)
        .padding(.bottom, 2)
        .opacity(isInMonth ? 1 : 0.5)
        .accessibilityElement(children: .ignore)
        .accessibilityLabel([occurrence.title, time, info?.name].compactMap(\.self).joined(separator: ", "))
    }

    /// Nothing for an all-day event, and nothing on the later days of one that runs past midnight.
    private func startTime(of occurrence: Occurrence) -> String? {
        guard case .timed(let start, _, _) = occurrence.span, start.date == CivilDate(day) else { return nil }
        return start.timeText
    }
}

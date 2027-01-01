// SPDX-License-Identifier: AGPL-3.0-only
import SwiftUI

/// The month in the sidebar. A day in it opens the calendar there. It is one stop for the Tab key, and
/// the arrows go from day to day.
struct SmallCalendar: View {
    let model: AppModel
    let state: WindowState
    /// Where the keys are, until one of them opens the day.
    @State private var cursor: Date?
    @FocusState private var hasFocus: Bool

    private var calendar: SystemCalendar { .current }

    var body: some View {
        let days = state.sixWeeks(containing: cursor ?? state.date)
        VStack(spacing: 0) {
            head.padding(.bottom, 8)
            HStack(spacing: 0) {
                ForEach(days.prefix(7), id: \.self) { day in
                    // The web app has its own short names, of two letters.
                    Text(day.formatted(.dateTime.weekday(.abbreviated).locale(state.language.locale)).prefix(2))
                        .line(.px10, .medium)
                        .foregroundStyle(Look.muted)
                        .frame(maxWidth: .infinity)
                }
            }
            .padding(.bottom, 4)
            .accessibilityHidden(true)
            grid(days)
        }
        .padding(.horizontal, 8)
        .padding(.vertical, 12)
    }

    private var head: some View {
        HStack(spacing: 2) {
            Text(cursor ?? state.date, format: .dateTime.month(.wide).year())
                .line(.xs, .medium)
                .foregroundStyle(Look.foreground)
                .accessibilityAddTraits(.isHeader)
            Spacer()
            IconButton(icon: .chevronLeft, name: "Previous month", kind: .tiny, size: 14, box: 24) {
                state.moveMonth(by: -1)
            }
            IconButton(icon: .chevronRight, name: "Next month", kind: .tiny, size: 14, box: 24) {
                state.moveMonth(by: 1)
            }
        }
        .padding(.horizontal, 4)
    }

    private func grid(_ days: [Date]) -> some View {
        let current = cursor ?? state.date
        let marked = days.firstIndex { calendar.isDate($0, inSameDayAs: current) }
        return VStack(spacing: 0) {
            ForEach(0..<6, id: \.self) { week in
                HStack(spacing: 0) {
                    ForEach(week * 7..<week * 7 + 7, id: \.self) { index in
                        DayCell(day: days[index], date: state.date, month: current, today: state.today,
                                isMarked: hasFocus && KeyUse.shared.isOn && index == marked,
                                colors: model.colors(on: days[index], hiding: model.listChoices.hidden[.calendar] ?? [])) { open(days[index]) }
                    }
                }
            }
        }
        .accessibilityElement(children: .contain)
        .accessibilityLabel("Small calendar")
        .accessibilityValue(marked.map { days[$0].formatted(Date.FormatStyle(date: .complete, locale: state.language.locale)) } ?? "")
        .focusable(interactions: .activate)
        .focused($hasFocus)
        .onKeyPress(keys: [.leftArrow, .rightArrow, .upArrow, .downArrow, .return, .space], phases: [.down, .repeat]) { key in
            // With Command they are the keys of the calendar itself.
            guard key.modifiers.isDisjoint(with: [.command, .option, .control]) else { return .ignored }
            // A month can start in cell zero. Browse across either edge
            // without moving the main calendar until Return or Space.
            let step = switch key.key {
            case .leftArrow: -1
            case .rightArrow: 1
            case .upArrow: -7
            case .downArrow: 7
            default: 0
            }
            if step == 0 {
                open(current)
            } else {
                cursor = calendar.date(byAdding: .day, value: step, to: current)
            }
            return .handled
        }
        .onChange(of: hasFocus) { if !hasFocus { cursor = nil } }
        .onChange(of: state.date) { cursor = nil }
    }

    private func open(_ day: Date) {
        state.date = day
        state.area = .calendar
    }
}

private struct DayCell: View {
    @Environment(\.locale) private var locale
    let day: Date
    let date: Date
    let month: Date
    let today: Date
    let isMarked: Bool
    let colors: [String]
    let open: () -> Void
    @State private var isHovered = false

    var body: some View {
        let calendar = SystemCalendar.current
        let isToday = calendar.isDate(day, inSameDayAs: today)
        let isSelected = calendar.isDate(day, inSameDayAs: date)
        let isInMonth = calendar.isDate(day, equalTo: month, toGranularity: .month)
        let radius = Look.Radius.base
        Text(day, format: .dateTime.day())
            .inter(.px11, isToday ? .bold : isSelected ? .medium : .normal)
            .foregroundStyle(isToday ? .white : isSelected ? Color(light: 0x065F46, dark: 0x34D399)
                : isInMonth ? Look.foreground : Look.muted)
            .frame(maxWidth: .infinity)
            .frame(height: 28)
            .background(isToday ? Look.primaryStrong : isSelected ? Look.primary.opacity(0.2)
                : isHovered ? Look.background : .clear, in: .rect(cornerRadius: radius, style: .circular))
            .overlay(alignment: .bottom) {
                HStack(spacing: 2) {
                    ForEach(colors.prefix(4), id: \.self) { color in
                        Circle().fill(Color(hex: color)).frame(width: 4, height: 4)
                            .background(Circle().fill(Look.background).padding(-0.5))
                    }
                }
                .padding(.bottom, 2)
            }
            .overlay {
                if isMarked {
                    RoundedRectangle(cornerRadius: radius + 2, style: .circular)
                        .strokeBorder(Look.accentLine500, lineWidth: 2)
                        .padding(-2)
                }
            }
            .zIndex(isMarked ? 1 : 0)
            .contentShape(.rect)
            .onHover { isHovered = $0 }
            .animation(.easeInOut(duration: 0.1), value: isHovered)
            .onTapGesture(perform: open)
            .accessibilityElement(children: .ignore)
            .accessibilityLabel(day.formatted(Date.FormatStyle(date: .complete, locale: locale)))
            .accessibilityAddTraits(isSelected ? [.isButton, .isSelected] : .isButton)
            .accessibilityIdentifier("day")
            .accessibilityAction(.default, open)
    }
}

private extension AppModel {
    /// Of the calendars with something on that day, each once.
    func colors(on day: Date, hiding hidden: Set<String>) -> [String] {
        let ids = Set((occurrences[CivilDate(day)] ?? []).map(\.calendarId)).subtracting(hidden)
        var colors: [String] = []
        for calendar in calendars where ids.contains(calendar.id) && !colors.contains(calendar.color) {
            colors.append(calendar.color)
        }
        return colors
    }
}

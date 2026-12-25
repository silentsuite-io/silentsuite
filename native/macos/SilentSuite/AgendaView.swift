// SPDX-License-Identifier: AGPL-3.0-only
import SwiftUI

/// The month as a list. Arrow keys and Return reach every event here.
struct AgendaView: View {
    let model: AppModel
    let state: WindowState
    @State private var selection: Row?

    /// An event over several days has a row in each.
    private struct Row: Hashable {
        let day: Date
        let occurrenceID: String
    }

    private struct Day: Identifiable {
        let id: Date
        let events: [DayEvent]
    }

    var body: some View {
        let days = state.days
            .map { Day(id: $0, events: model.events(on: $0, hiding: state.hidden)) }
            .filter { !$0.events.isEmpty }

        ScrollViewReader { proxy in
            List(selection: $selection) {
                ForEach(days) { day in
                    Section {
                        ForEach(day.events) { event in
                            row(event).tag(Row(day: day.id, occurrenceID: event.id))
                        }
                    } header: {
                        Text(day.id, format: .dateTime.weekday(.wide).day().month(.wide))
                            .foregroundStyle(state.isToday(day.id) ? AnyShapeStyle(Look.primaryText) : AnyShapeStyle(.secondary))
                    }
                    .id(day.id)
                }
            }
            .scrollContentBackground(.hidden)
            .accessibilityLabel("Agenda")
            .contextMenu(forSelectionType: Row.self) { rows in
                Button("Open") { open(rows.first) }
            } primaryAction: { rows in
                open(rows.first)
            }
            .onKeyPress(.return) {
                guard selection != nil else { return .ignored }
                open(selection)
                return .handled
            }
            .onChange(of: days.map(\.id), initial: true) {
                if let next = days.first(where: { $0.id >= SystemCalendar.current.startOfDay(for: state.today) }) {
                    proxy.scrollTo(next.id, anchor: .top)
                }
            }
        }
        .overlay {
            if days.isEmpty && !model.failed {
                EmptyPage(.calendarDays, "No Events")
            }
        }
    }

    private func open(_ row: Row?) {
        if let row { state.editor = .existing(occurrenceID: row.occurrenceID) }
    }

    private func row(_ event: DayEvent) -> some View {
        HStack(spacing: 8) {
            Text(event.startText ?? (event.isAllDay ? String(localized: "All day") : ""))
                .foregroundStyle(.secondary)
                .monospacedDigit()
                .frame(width: 72, alignment: .trailing)
            ColorDot(color: event.color, isWaiting: event.occurrence.waiting, size: 8)
            Text(event.title)
            Text(event.occurrence.location).foregroundStyle(.secondary)
            Spacer()
            if event.occurrence.repeats {
                Image(systemName: "repeat").foregroundStyle(.secondary)
            }
        }
        .lineLimit(1)
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(event.spokenText)
        .accessibilityAddTraits(.isStaticText)
    }
}

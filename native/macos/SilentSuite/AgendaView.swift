// SPDX-License-Identifier: AGPL-3.0-only
import SwiftUI

/// A month of cards. Keep the list's arrow keys and Return, with one stop per occurrence.
struct AgendaView: View {
    let model: AppModel
    let state: WindowState
    @State private var selection: String?

    private var events: [DayEvent] {
        var seen = Set<String>()
        return state.days(for: .agenda).flatMap { model.events(on: $0, hiding: model.listChoices.hidden[.calendar] ?? []) }
            .filter { seen.insert($0.id).inserted }
    }

    var body: some View {
        let cards = events
        ScrollViewReader { proxy in
            List(selection: $selection) {
                ForEach(cards) { event in
                    AgendaCard(model: model, event: event)
                        .disabled(event.holidayColor != nil)
                        .tag(event.id)
                        .listRowSeparator(.hidden)
                        .listRowBackground(Color.clear)
                        .listRowInsets(EdgeInsets(top: 4, leading: 16, bottom: 4, trailing: 16))
                        .contentShape(.rect)
                        .onTapGesture { open(event.id) }
                }
            }
            .listStyle(.plain)
            .scrollContentBackground(.hidden)
            .accessibilityLabel("Agenda")
            .contextMenu(forSelectionType: String.self) { rows in
                if let id = rows.first, !id.hasPrefix("holiday:") {
                    Button("Open") { open(id) }
                }
            } primaryAction: { rows in
                open(rows.first)
            }
            .onKeyPress(.return) {
                guard selection != nil else { return .ignored }
                open(selection)
                return .handled
            }
            .onChange(of: cards.first?.id, initial: true) {
                let today = CivilDate(state.today).gmtDate()
                if let next = cards.first(where: { $0.day.gmtDate() >= today }) {
                    proxy.scrollTo(next.id, anchor: .top)
                }
            }
        }
        .overlay {
            if cards.isEmpty && !model.failed {
                Text("No events in this view").line(.sm).foregroundStyle(Look.muted).padding(16)
            }
        }
    }

    private func open(_ id: String?) {
        if let id, !id.hasPrefix("holiday:") { state.editor = .existing(occurrenceID: id) }
    }
}

private struct AgendaCard: View {
    @Environment(\.locale) private var locale
    let model: AppModel
    let event: DayEvent
    @State private var hovered = false

    private var date: String {
        let first = switch event.occurrence.span {
        case .allDay(let day, _): day
        case .timed(let start, _, _): start.date
        }
        return event.display.date(first, fallback: first.gmtDate().formatted(Date.FormatStyle(locale: locale, timeZone: .gmt).weekday(.abbreviated).month().day()))
    }

    private var time: String {
        guard case .timed(let start, let end, _) = event.occurrence.span else { return String(localized: "All day") }
        return event.display.time(start) + " – " + event.display.time(end)
    }

    private var ownTime: String? {
        guard let zone = event.occurrence.ownZone, zone != event.display.zone,
              case .timed(let start, let end, _) = event.occurrence.span else { return nil }
        guard let from = eventClock(start.gmtDate, from: event.display, zone: zone), let to = eventClock(end.gmtDate, from: event.display, zone: zone)
        else { return zone }
        return event.display.time(CivilDateTime(gmt: from)) + " – " + event.display.time(CivilDateTime(gmt: to)) + " " + zone
    }

    var body: some View {
        let item = event.occurrence
        HStack(alignment: .top, spacing: 12) {
            ColorDot(color: event.color, isWaiting: item.waiting, size: 10).padding(.top, 2)
            VStack(alignment: .leading, spacing: 4) {
                HStack(alignment: .top, spacing: 8) {
                    Text(event.title).paragraph(.sm, .medium).foregroundStyle(Look.foreground)
                    Spacer(minLength: 0)
                    Text(date).line(.xs, .medium).monospacedDigit().fixedSize()
                }
                HStack(spacing: 8) {
                    if let calendar = event.calendar {
                        HStack(spacing: 4) {
                            Circle().fill(event.color).frame(width: 6, height: 6)
                            Text(calendar.name).line(.xs, .medium)
                        }
                        .padding(.horizontal, 8)
                        .padding(.vertical, 2)
                        .background(Look.background, in: .capsule)
                    }
                    if item.repeats {
                        Icon(.repeat2, 12)
                        Text("Repeats").line(.xs)
                    }
                }
                HStack(spacing: 4) {
                    if !event.isAllDay { Icon(.clock, 12) }
                    Text(time).line(.xs, .medium).monospacedDigit()
                    if let ownTime { Text(ownTime).line(.px10, .medium).padding(.horizontal, 4) }
                }
                if !item.location.isEmpty {
                    HStack(spacing: 4) {
                        Icon(.mapPin, 12)
                        Text(item.location).line(.xs)
                    }
                }
                if !item.notesStart.isEmpty {
                    Text(item.notesStart).paragraph(.xs).lineLimit(2)
                }
                if !item.labels.isEmpty {
                    HStack(spacing: 6) {
                        ForEach(item.labels.indices, id: \.self) { index in
                            LabelChip(model: model, label: item.labels[index])
                        }
                    }
                }
            }
        }
        .foregroundStyle(Look.muted)
        .padding(14)
        .frame(minHeight: 48)
        .panel(Look.surface, line: hovered ? Look.primary : Look.border, radius: 12)
        .onHover { hovered = $0 }
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(spoken)
        .accessibilityAddTraits(.isStaticText)
    }

    private var spoken: String {
        let item = event.occurrence
        let repeats = item.repeats ? String(localized: "Repeats") : ""
        let parts = [event.title, date, time, ownTime ?? "", event.calendar?.name ?? "", repeats,
                     item.location, item.notesStart, item.waiting ? String(localized: "Not synced yet") : ""]
        return (parts + item.labels).filter { !$0.isEmpty }.joined(separator: ", ")
    }
}

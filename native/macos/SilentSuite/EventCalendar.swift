// SPDX-License-Identifier: AGPL-3.0-only
import SwiftUI

struct EventCalendar: View {
    let calendars: [Calendar]
    @Binding var selected: String
    let storedID: String?
    let canMove: Bool

    private var original: Calendar? { calendars.first { $0.id == storedID } }
    private var choosing: Bool { storedID == nil || canMove }

    var body: some View {
        HStack(alignment: .top, spacing: 8) {
            Icon(.calendar, 16).foregroundStyle(Look.primaryText).padding(.top, 2)
            VStack(alignment: .leading, spacing: 8) {
                Text("Calendar").line(.sm, .medium)
                if !choosing {
                    if let original { pill(original, chosen: true) }
                    Text("To move an event, use two calendars you own on your own server. Stay signed in and sync all pending changes first.")
                        .paragraph(.xs).foregroundStyle(Look.muted)
                } else if calendars.count > 4 {
                    picker
                } else {
                    ViewThatFits(in: .horizontal) {
                        pills
                        picker
                    }
                }
                if let storedID, selected != storedID {
                    if canMove, let original {
                        Text("Moving from “\(original.name)”. Choose the original calendar to keep it there.")
                            .paragraph(.xs).foregroundStyle(Look.muted)
                    } else {
                        Button("Cancel move and keep edits") { selected = storedID }
                            .accessibilityIdentifier("cancel-event-move")
                    }
                }
            }
        }
        .padding(12)
        .frame(maxWidth: .infinity, minHeight: 90, alignment: .leading)
        .panel(Look.background, radius: 12)
    }

    private var picker: some View {
        Picker("Calendar", selection: $selected) {
            ForEach(calendars, id: \.id) { Text(verbatim: $0.name).tag($0.id) }
        }
        .labelsHidden()
        .accessibilityLabel("Calendar")
        .accessibilityIdentifier("calendar")
        .help(calendars.first(where: { $0.id == selected })?.name ?? "")
    }

    private var pills: some View {
        HStack(spacing: 8) {
            ForEach(calendars, id: \.id) { calendar in
                let chosen = calendar.id == selected
                Button { selected = calendar.id } label: {
                    pill(calendar, chosen: chosen).contentShape(.capsule).focusMark()
                }
                .buttonStyle(Bare())
                .accessibilityLabel(Text(verbatim: calendar.name))
                .accessibilityIdentifier("event-calendar-" + calendar.id)
                .accessibilityAddTraits(chosen ? .isSelected : [])
            }
        }
        // Measure the full names before choosing between pills and the menu.
        .fixedSize(horizontal: true, vertical: false)
    }

    private func pill(_ calendar: Calendar, chosen: Bool) -> some View {
        let color = Color(hex: calendar.color)
        let ink = calendarInk(calendar)
        return HStack(spacing: 8) {
            Circle().fill(color).frame(width: 10, height: 10)
                .overlay(Circle().stroke(Color.white.opacity(0.4), lineWidth: 1))
            Text(verbatim: calendar.name).line(.xs, chosen ? .semibold : .medium)
        }
        .foregroundStyle(chosen ? ink : Look.muted)
        .padding(.horizontal, 13)
        .frame(height: 36)
        .panel(chosen ? color : Look.surface, line: chosen ? .clear : Look.border,
               radius: 18, shadows: chosen ? Look.Shadows.sm : [])
        .help(calendar.name)
    }
}

// Use the same light or dark text as a label with this background.
private func calendarInk(_ calendar: Calendar) -> Color {
    Color(hex: labelStyle(label: calendar.name, custom: calendar.color).foreground)
}

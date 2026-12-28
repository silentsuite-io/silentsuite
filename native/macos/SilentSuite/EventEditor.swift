// SPDX-License-Identifier: AGPL-3.0-only
import SwiftUI

/// Creates, changes or deletes an event.
struct EventEditor: View {
    let target: EditorTarget

    @State private var editor: EditorState
    /// Nothing for a new event.
    @State private var details: EventDetails?
    @State private var form: EventForm?
    /// What the fields were filled with.
    @State private var filled: EventDraft?
    /// The core fitted a kept change to a different schedule or conflicting reminders.
    @State private var isScheduleReset = false
    /// Those a new event can be in. Taken once: when the session ends, none can be changed.
    @State private var calendars: [Calendar] = []
    @State private var isAskingToSave = false
    @State private var isAskingToDelete = false
    @FocusState private var isTitleFocused: Bool

    init(model: AppModel, state: WindowState, target: EditorTarget) {
        self.target = target
        _editor = State(initialValue: EditorState(model, state))
    }

    private var client: CoreClient { editor.model.client }

    var body: some View {
        EditorFrame(editor: editor, isFilled: form != nil, canSave: form?.validReminders == true,
                    hasTyped: form.map { !$0.validReminders || $0.draft != filled } ?? false,
                    isStored: details != nil, save: askOrSave, delete: { isAskingToDelete = true }, reload: reload,
                    adopt: findSaved) {
            if let form = Binding($form) {
                EventFields(model: editor.model, form: form, calendars: calendars, fixedCalendar: fixedCalendar,
                            isScheduleReset: isScheduleReset, isTitleFocused: $isTitleFocused)
            }
        }
        .confirmationDialog("Delete this event?", isPresented: $isAskingToDelete) {
            if details?.repeats == true {
                Button("Only This Event", role: .destructive) { delete(.thisOccurrence) }
                Button("All Events", role: .destructive) { delete(.allOccurrences) }
            } else {
                Button("Delete Event", role: .destructive) { delete(.allOccurrences) }
            }
        }
        .confirmationDialog("Change this event?", isPresented: $isAskingToSave) {
            if canChangeOnlyThis {
                Button("Only This Event") { save(.thisOccurrence) }
            }
            Button("All Events") { save(.allOccurrences) }
        } message: {
            // Removing the rule or changing between timed and all-day events drops overrides.
            if let form, form.repeats == .never {
                Text("Only the first event in the series remains. All later dates and all individual edits are deleted.")
            } else if let form, let details, form.isAllDay != EventForm(details.draft).isAllDay {
                Text("Choosing All Events removes changes you made to individual dates.")
            } else {
                Text("Events changed on their own stay as they are.")
            }
        }
        .task {
            calendars = editor.model.calendars.filter(\.canWrite)
            switch target {
            case .new(let day, let minutes):
                await editor.model.preferences.pending?.value
                guard !Task.isCancelled else { return }
                let preferred = editor.model.listChoices.defaults[.calendar]
                guard let calendar = calendars.first(where: { $0.id == preferred }) ?? calendars.first else { return editor.close() }
                fill(EventForm(newOn: day, minutes: minutes, calendarID: calendar.id, display: editor.model.display,
                               defaultReminder: editor.model.preferences.value?.defaultReminder ?? "15"))
                isTitleFocused = true
            case .existing(let id):
                await editor.load { show(try await client.eventDetails(occurrenceId: id)) }
            case .reschedule(let id, let revision, let start, let end, let display):
                await editor.load {
                    let current = try await client.eventDetails(occurrenceId: id)
                    show(current)
                    // Keep the original draft for Cancel, quit protection and the series scope prompt.
                    guard current.canWrite, current.revision == revision,
                          case .timed(_, _, let zone) = current.draft.span else {
                        editor.problem = .other(String(localized: "The event changed. Check its times before moving it."))
                        return
                    }
                    guard let from = eventClock(start, from: display, zone: zone),
                          let to = eventClock(end, from: display, zone: zone), to > from else {
                        editor.problem = .other(String(localized: "Check the times in the event’s time zone."))
                        return
                    }
                    form?.start = from
                    form?.end = to
                }
            case .kept(let change, let problem):
                await editor.load { try await reopen(change, problem) }
            default:
                break
            }
        }
    }

    /// The core cannot move an event to another calendar yet.
    private var fixedCalendar: String? {
        guard let details else { return nil }
        return editor.model.calendars.first { $0.id == details.draft.calendarId }?.name ?? ""
    }

    private func show(_ details: EventDetails) {
        use(details)
        fill(EventForm(details.draft))
        isScheduleReset = false
    }

    private func use(_ details: EventDetails) {
        self.details = details
        editor.canWrite = details.canWrite
        editor.revision = details.revision
    }

    private func fill(_ form: EventForm) {
        self.form = form
        filled = form.draft
    }

    private func reload() {
        guard let id = details?.occurrenceId else { return }
        editor.reload { outdated in
            let now = try await client.eventDetails(occurrenceId: id)
            guard now.revision != outdated else { return false }
            show(now)
            return true
        }
    }

    /// Shows what the user typed over the event as it is now.
    private func reopen(_ change: WaitingChange, _ problem: SaveProblem) async throws {
        guard case .forEvent(let occurrenceID, let revision, let scope, var draft?, let isReset) = change.content
        else { return editor.close() }
        editor.keptID = change.changeId
        do {
            guard let occurrenceID else { throw CoreError.NotFound }
            let now = try await client.eventDetails(occurrenceId: occurrenceID)
            // In a calendar that became read-only it is as good as gone.
            guard now.canWrite || calendars.isEmpty else { throw CoreError.NotFound }
            use(now)
            // Older kept drafts omit these fields. Show current values without claiming an edit.
            if draft.labels == nil { draft.labels = now.draft.labels }
            if draft.reminders == nil { draft.reminders = now.draft.reminders }
            // The date and the rule of the draft belong to this version, which can be older.
            if let revision { editor.revision = revision }
        } catch CoreError.NotFound {
            // It becomes a new event. The draft of one occurrence has the rule of its series.
            if scope == .thisOccurrence { draft.repeat = .never }
            if !calendars.contains(where: { $0.id == draft.calendarId }), let calendar = calendars.first {
                draft.calendarId = calendar.id
            }
        }
        fill(EventForm(draft))
        isScheduleReset = isReset
        editor.problem = problem
        isTitleFocused = true
    }

    /// See `EditorFrame.adopt`. It is the event that says what the kept change said.
    private func findSaved() async {
        guard let saved = filled else { return }
        let first = switch saved.span {
        case .allDay(let firstDay, _): firstDay
        case .timed(let start, _, _): start.date
        }
        // In the displayed time zone it can be on the day before or after.
        let before = CivilDate(gmt: first.gmtDate().addingTimeInterval(-24 * 3600))
        let days = try? await client.days(firstDay: before, dayCount: 3, displayZone: editor.window.display.zone)
        for event in (days ?? []).flatMap(\.occurrences)
        where event.calendarId == saved.calendarId && event.title == saved.title {
            guard let now = try? await client.eventDetails(occurrenceId: event.id), now.canWrite,
                  EventForm(now.draft).draft == saved else { continue }
            use(now)
            // The core cannot move it to the one the user may have chosen.
            form?.calendarID = saved.calendarId
            editor.keptID = nil
            return
        }
    }

    /// The core changes the repeat rule only for the whole series.
    private var canChangeOnlyThis: Bool { details?.draft.repeat == form?.draft.repeat }

    private func askOrSave() {
        if let details, details.draft == form?.draft {
            editor.closeUnchanged()
        } else if form?.endsTooEarly(old: details?.draft.repeat) == true {
            editor.problem = .other(String(localized: "The last day is before the start."))
        } else if details?.repeats == true {
            isAskingToSave = true
        } else {
            save(.allOccurrences)
        }
    }

    private func save(_ scope: EditScope) {
        guard let form, form.validReminders else { return }
        var draft = form.draft
        // nil preserves the stored categories, including occurrence overrides.
        // An explicit empty array removes the last label.
        if let details, details.draft.labels == draft.labels { draft.labels = nil }
        // Compare with the server because the initial form can contain a kept edit.
        if let details, details.draft.reminders == draft.reminders { draft.reminders = nil }
        editor.run { [draft] in
            if let details {
                return try await client.updateEvent(
                    occurrenceId: details.occurrenceId, revision: editor.revision ?? details.revision, draft: draft,
                    scope: scope, replaces: editor.keptID)
            }
            return try await client.createEvent(draft: draft, replaces: editor.keptID)
        }
    }

    private func delete(_ scope: EditScope) {
        guard let details else { return }
        editor.run {
            try await client.deleteEvent(
                occurrenceId: details.occurrenceId, revision: editor.revision ?? details.revision, scope: scope,
                replaces: editor.keptID)
        }
    }
}

private struct EventFields: View {
    let model: AppModel
    @Binding var form: EventForm
    let calendars: [Calendar]
    /// Set if the event stays in the calendar it is in.
    let fixedCalendar: String?
    let isScheduleReset: Bool
    @FocusState.Binding var isTitleFocused: Bool
    @State private var conversionFailed = false

    var body: some View {
        VStack(spacing: 0) {
            if isScheduleReset {
                Text("The schedule changed. Review the date, repeat and reminders before saving.")
                    .fixedSize(horizontal: false, vertical: true)
                    .padding(12)
            }
            fields
        }
    }

    private var fields: some View {
        Form {
            Section {
                TextField("Title", text: $form.title)
                    .focused($isTitleFocused)
                    .accessibilityIdentifier("title")
                TextField("Location", text: $form.location)
                    .accessibilityIdentifier("location")
                if let fixedCalendar {
                    LabeledContent("Calendar", value: fixedCalendar)
                } else {
                    Picker("Calendar", selection: $form.calendarID) {
                        ForEach(calendars, id: \.id) { Text($0.name).tag($0.id) }
                    }
                    .accessibilityIdentifier("calendar")
                }
            }
            Section {
                Toggle("All day", isOn: Binding(get: { form.isAllDay }, set: { next in
                    do {
                        try form.setAllDay(next)
                        conversionFailed = false
                    } catch { conversionFailed = true }
                }))
                .disabled(!form.validReminders)
                .accessibilityIdentifier("eventAllDay")
                if conversionFailed {
                    Text("Check your reminders before switching event types.").foregroundStyle(Look.dangerText)
                }
                DatePicker("Starts", selection: Binding(get: { form.start }, set: { form.moveStart(to: $0) }),
                           displayedComponents: components)
                DatePicker("Ends", selection: $form.end, in: form.start..., displayedComponents: components)
                if !form.isAllDay && form.zone != deviceZone() {
                    LabeledContent("Time zone", value: form.zone ?? String(localized: "Floating"))
                }
            }
            Section { repeatFields }
            EventReminders(rows: $form.reminders, allDay: form.isAllDay, display: model.display)
            Section { LabelsFields(model: model, form: $form.labels) }
            Section {
                TextField("Notes", text: $form.notes, axis: .vertical)
                    .lineLimit(3...8)
            }
        }
        .formStyle(.grouped)
        // The fields hold clock times as dates in GMT.
        .environment(\.timeZone, .gmt)
        .environment(\.calendar, .pickerInGMT)
    }

    private var components: DatePickerComponents {
        form.isAllDay ? .date : [.date, .hourAndMinute]
    }

    @ViewBuilder private var repeatFields: some View {
        Picker("Repeat", selection: $form.repeats) {
            Text("Never").tag(EventForm.Repeat.never)
            Text("Daily").tag(EventForm.Repeat.every(.daily))
            Text("Weekly").tag(EventForm.Repeat.every(.weekly))
            Text("Monthly").tag(EventForm.Repeat.every(.monthly))
            Text("Yearly").tag(EventForm.Repeat.every(.yearly))
            if form.repeats == .custom {
                Text("Custom").tag(EventForm.Repeat.custom)
            }
        }
        .accessibilityIdentifier("repeat")
        if case .every(let frequency) = form.repeats {
            Stepper(value: $form.interval, in: 1...999) {
                switch frequency {
                case .daily: Text("Every ^[\(Int(form.interval)) day](inflect: true)")
                case .weekly: Text("Every ^[\(Int(form.interval)) week](inflect: true)")
                case .monthly: Text("Every ^[\(Int(form.interval)) month](inflect: true)")
                case .yearly: Text("Every ^[\(Int(form.interval)) year](inflect: true)")
                }
            }
            if frequency == .weekly {
                HStack {
                    ForEach(Weekday.inRegionOrder, id: \.self) { weekday in
                        Toggle(SystemCalendar.current.shortStandaloneWeekdaySymbols[weekday.number - 1],
                               isOn: Binding(get: { form.isOn(weekday) }, set: { form.set(weekday, on: $0) }))
                            .toggleStyle(.button)
                            .frame(maxWidth: .infinity)
                    }
                }
            }
            Picker("Ends", selection: $form.ending) {
                Text("Never").tag(EventForm.Ending.never)
                Text("After").tag(EventForm.Ending.afterCount)
                Text("On date").tag(EventForm.Ending.onDate)
            }
            .accessibilityIdentifier("ending")
            switch form.ending {
            case .never: EmptyView()
            case .afterCount:
                Stepper("^[\(Int(form.count)) time](inflect: true)", value: $form.count, in: 1...999)
            case .onDate:
                DatePicker("Last day", selection: $form.lastDay, displayedComponents: .date)
                    .accessibilityIdentifier("last-day")
            }
        }
    }
}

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
    @State private var question: SeriesAction?
    @State private var owner: AccountPreferences?
    @State private var outsideGridRevision: String?
    @State private var isAskingToDelete = false
    @FocusState private var isTitleFocused: Bool

    init(model: AppModel, state: WindowState, target: EditorTarget) {
        self.target = target
        _editor = State(initialValue: EditorState(model, state))
    }

    private var client: CoreClient { editor.model.client }

    private var summary: String {
        guard let form else { return "" }
        let display = editor.model.display
        let format = Date.FormatStyle(locale: editor.window.language.locale, timeZone: .gmt)
            .weekday(.abbreviated).month(.abbreviated).day().year()
        let start = CivilDateTime(gmt: form.start)
        let end = CivilDateTime(gmt: form.end)
        let first = display.date(start.date, fallback: form.start.formatted(format))
        let last = display.date(end.date, fallback: form.end.formatted(format))
        let sameDay = start.date == end.date
        if form.isAllDay { return sameDay ? first : first + " – " + last }
        return first + ", " + display.time(start) + " – " + (sameDay ? "" : last + ", ") + display.time(end)
    }

    var body: some View {
        EditorFrame(editor: editor, isFilled: form != nil, canSave: form?.canSave == true,
                    hasTyped: form.map { !$0.canSave || $0.draft != filled } ?? false,
                    isStored: details != nil, save: askOrSave, delete: askToDelete, reload: reload,
                    adopt: findSaved, eventSummary: summary) {
            if let form = Binding($form) {
                EventFields(model: editor.model, form: form, calendars: calendars, fixedCalendar: fixedCalendar,
                            isScheduleReset: isScheduleReset, isTitleFocused: $isTitleFocused)
            }
        }
        .disabled(question != nil)
        .confirmationDialog("Delete this event?", isPresented: $isAskingToDelete) {
            Button("Delete Event", role: .destructive) { delete(.allOccurrences) }
        }
        .sheet(item: $question) { action in
            SeriesScope(action: action, allowSingle: action == .delete || canChangeOnlyThis,
                        futureChanges: futureChanges, warning: action == .edit ? seriesWarning : nil) { scope in
                guard question == action else { return }
                question = nil
                guard editor.canEdit, !editor.isClosed, editor.window.editor == target,
                      !editor.window.isAskingToQuit, !editor.model.hasEnded, !editor.model.isLocked,
                      owner === editor.model.preferences, !editor.model.preferences.signingOut else { return }
                if scope == .thisAndFuture && futureChanges == nil {
                    editor.problem = .other(String(localized: "The event changed. Check the series before trying again."))
                    return
                }
                if action == .delete { delete(scope) } else { save(scope) }
            }
            .disabled(editor.window.isAskingToQuit)
        }
        .task {
            owner = editor.model.preferences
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
                await editor.load { await show(try await client.eventDetails(occurrenceId: id)) }
            case .reschedule(let id, let revision, let start, let end, let display):
                await editor.load {
                    let current = try await client.eventDetails(occurrenceId: id)
                    await show(current)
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

    private var seriesWarning: String {
        var warnings: [String] = []
        if case .pattern = details?.draft.repeat, let form, !form.keepsPattern, form.repeats != .custom {
            warnings.append(String(localized: "The original day pattern will be removed."))
        }
        // Removing the rule or changing between timed and all-day events drops overrides.
        if let form, form.repeats == .never {
            if futureChanges != nil {
                warnings.append(String(localized: "Choose “This and all future events” to end the series here. “All events” keeps only the first date and removes all individual edits."))
            } else {
                warnings.append(String(localized: "Only the first event in the series remains. All later dates and all individual edits are deleted."))
            }
        } else if let form, let details, form.isAllDay != EventForm(details.draft).isAllDay {
            warnings.append(String(localized: "Choosing All Events removes changes you made to individual dates."))
        } else {
            warnings.append(String(localized: "Events changed on their own stay as they are."))
        }
        return warnings.joined(separator: " ")
    }

    /// The core cannot move an event to another calendar yet.
    private var fixedCalendar: String? {
        guard let details else { return nil }
        return editor.model.calendars.first { $0.id == details.draft.calendarId }?.name ?? ""
    }

    private func visibleOccurrence(_ details: EventDetails) -> Occurrence? {
        editor.model.occurrences.values.joined().first { $0.id == details.occurrenceId }
    }

    private var futureChanges: UInt32? {
        let model = editor.model
        guard let details, let count = details.futureChanges, details.repeats, details.canWrite,
              editor.keptID == nil, editor.revision == details.revision, owner === model.preferences,
              case .signedIn(_, _, _, .readWrite, _) = model.session, !model.isLocked,
              !model.preferences.signingOut, model.calendars.contains(where: {
                  $0.id == details.draft.calendarId && $0.canWrite
              }) else { return nil }
        switch target {
        case .existing, .reschedule: break
        default: return nil
        }
        if let occurrence = visibleOccurrence(details) {
            return !occurrence.waiting && occurrence.revision == details.revision ? count : nil
        }
        return outsideGridRevision == details.revision ? count : nil
    }

    private func show(_ details: EventDetails) async {
        // Only Occurrence carries the pending flag. A reminder can open a date outside the grid.
        outsideGridRevision = nil
        if details.futureChanges != nil, visibleOccurrence(details) == nil {
            let start = EventForm(details.draft).start
            let before = CivilDate(gmt: start.addingTimeInterval(-86400))
            let days = try? await client.days(firstDay: before, dayCount: 3, displayZone: editor.window.display.zone)
            if let item = days?.flatMap(\.occurrences).first(where: { $0.id == details.occurrenceId }), !item.waiting {
                outsideGridRevision = item.revision
            }
        }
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
            await show(now)
            return true
        }
    }

    /// Shows what the user typed over the event as it is now.
    private func reopen(_ change: WaitingChange, _ problem: SaveProblem) async throws {
        guard case .forEvent(let occurrenceID, let revision, let scope, var draft?, let isReset) = change.content
        else { return editor.close() }
        // Only the detached copy supplied by the core may be recovered after a failed cut.
        if scope == .thisAndFuture && (occurrenceID != nil || revision != nil || change.state == .waiting) {
            return editor.close()
        }
        editor.keptID = change.changeId
        isScheduleReset = isReset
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
            if scope == .thisOccurrence {
                draft.repeat = .never
            } else if case .pattern = draft.repeat {
                // A new event has no underlying rule from which to recover the original days.
                draft.repeat = .never
                isScheduleReset = true
            }
            if !calendars.contains(where: { $0.id == draft.calendarId }), let calendar = calendars.first {
                draft.calendarId = calendar.id
            }
        }
        fill(EventForm(draft))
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

    /// A single occurrence cannot change the repeat rule.
    private var canChangeOnlyThis: Bool { details?.draft.repeat == form?.draft.repeat }

    private func askToDelete() {
        if details?.repeats == true { question = .delete }
        else { isAskingToDelete = true }
    }

    private func askOrSave() {
        if let details, details.draft == form?.draft {
            editor.closeUnchanged()
        } else if form?.endsTooEarly(old: details?.draft.repeat) == true {
            editor.problem = .other(String(localized: "The last day is before the start."))
        } else if details?.repeats == true {
            question = .edit
        } else {
            save(.allOccurrences)
        }
    }

    private func save(_ scope: EditScope) {
        guard let form, form.canSave else { return }
        var draft = form.draft
        // nil preserves the stored categories, including occurrence overrides.
        // An explicit empty array removes the last label.
        if let details, details.draft.labels == draft.labels { draft.labels = nil }
        // Compare with the server because the initial form can contain a kept edit.
        if let details, details.draft.reminders == draft.reminders { draft.reminders = nil }
        let revision = editor.revision
        editor.run(splitting: scope == .thisAndFuture) { [details, draft] in
            if let details {
                return try await client.updateEvent(
                    occurrenceId: details.occurrenceId, revision: revision ?? details.revision, draft: draft,
                    scope: scope, replaces: editor.keptID)
            }
            guard scope == .allOccurrences else { throw CoreError.NotFound }
            return try await client.createEvent(draft: draft, replaces: editor.keptID)
        }
    }

    private func delete(_ scope: EditScope) {
        guard let details else { return }
        let revision = editor.revision ?? details.revision
        editor.run(splitting: scope == .thisAndFuture) {
            try await client.deleteEvent(
                occurrenceId: details.occurrenceId, revision: revision, scope: scope,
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
        ScrollView {
            VStack(alignment: .leading, spacing: 16) {
                details
                schedule
                EventReminders(rows: $form.reminders, allDay: form.isAllDay, display: model.display)
                VStack(alignment: .leading, spacing: 12) {
                    heading(.alignLeft, "Notes")
                    TextField("Notes", text: $form.notes, axis: .vertical)
                        .lineLimit(3...8)
                        .textFieldStyle(.plain)
                        .padding(12)
                        .panel(Look.background, radius: 12)
                }
                .eventCard()
            }
            .padding(24)
        }
        // The fields hold clock times as dates in GMT.
        .environment(\.timeZone, .gmt)
        .environment(\.calendar, .pickerInGMT)
    }

    private func heading(_ icon: Lucide, _ text: LocalizedStringKey) -> some View {
        HStack(spacing: 8) {
            Icon(icon, 16).foregroundStyle(Look.primaryText)
            Text(text).textCase(.uppercase).tracking(1.4).line(.px11, .semibold)
                .foregroundStyle(Look.muted).accessibilityAddTraits(.isHeader)
        }
    }

    private var details: some View {
        VStack(alignment: .leading, spacing: 14) {
            heading(.pencil, "Details")
            TextField("Event title", text: $form.title)
                .accessibilityLabel("Title")
                .textFieldStyle(.plain)
                .inter(.base, .medium)
                .focused($isTitleFocused)
                .accessibilityIdentifier("title")
                .padding(.horizontal, 12)
                .frame(height: 42)
                .panel(Look.background, radius: 4)
                .focusMark(focused: isTitleFocused)
            HStack(alignment: .top, spacing: 12) {
                HStack {
                    Icon(.mapPin, 16).foregroundStyle(Look.primaryText)
                    TextField("Add location", text: $form.location)
                        .textFieldStyle(.plain)
                        .accessibilityLabel("Location")
                        .accessibilityIdentifier("location")
                }
                .padding(.horizontal, 12)
                .frame(width: 264, height: 42)
                .panel(Look.background, radius: 12)
                HStack(alignment: .top) {
                    Icon(.tag, 16).foregroundStyle(Look.primaryText).padding(.top, 4)
                    VStack(alignment: .leading) { LabelsFields(model: model, form: $form.labels) }
                }
                .padding(12)
                .frame(maxWidth: .infinity, minHeight: 56, alignment: .leading)
                .panel(Look.background, radius: 12)
            }
            HStack {
                Icon(.calendar, 16).foregroundStyle(Look.primaryText)
                if let fixedCalendar {
                    LabeledContent("Calendar", value: fixedCalendar)
                } else {
                    Picker("Calendar", selection: $form.calendarID) {
                        ForEach(calendars, id: \.id) { Text($0.name).tag($0.id) }
                    }
                    .accessibilityIdentifier("calendar")
                }
            }
            .padding(12)
            .frame(maxWidth: .infinity, minHeight: 90, alignment: .leading)
            .panel(Look.background, radius: 12)
        }
        .eventCard()
    }

    private var schedule: some View {
        VStack(alignment: .leading, spacing: 12) {
            HStack {
                heading(.clock, "Schedule")
                Spacer()
                Toggle("All day", isOn: Binding(get: { form.isAllDay }, set: { next in
                    do {
                        try form.setAllDay(next)
                        conversionFailed = false
                    } catch { conversionFailed = true }
                }))
                .disabled(!form.validReminders)
                .accessibilityIdentifier("eventAllDay")
            }
            .frame(height: 42)
            if conversionFailed {
                Text("Check your reminders before switching event types.").foregroundStyle(Look.dangerText)
            }
            DatePicker("Starts", selection: Binding(get: { form.start }, set: { form.moveStart(to: $0) }),
                       displayedComponents: components)
                .eventRow()
            DatePicker("Ends", selection: $form.end, in: form.start..., displayedComponents: components)
                .eventRow()
            if !form.isAllDay && form.zone != deviceZone() {
                LabeledContent("Time zone", value: form.zone ?? String(localized: "Floating"))
            }
            RepeatFields(form: $form).eventRow()
        }
        .eventCard()
    }

    private var components: DatePickerComponents {
        form.isAllDay ? .date : [.date, .hourAndMinute]
    }
}

extension View {
    func eventCard() -> some View {
        padding(17).frame(maxWidth: .infinity, alignment: .leading)
            .panel(Look.surface.opacity(0.55), radius: 16)
    }

    fileprivate func eventRow() -> some View {
        padding(12).frame(maxWidth: .infinity, minHeight: 66, alignment: .leading)
            .panel(Look.background, radius: 12)
    }
}

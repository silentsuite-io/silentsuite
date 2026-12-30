// SPDX-License-Identifier: AGPL-3.0-only
import SwiftUI

/// Creates, changes or deletes an event.
struct EventEditor: View {
    let target: EditorTarget

    @State private var editor: EditorState
    /// Nothing for a new event.
    @State private var details: EventDetails?
    @State private var connected = false
    @State private var form: EventForm?
    /// What the fields were filled with.
    @State private var filled: EventDraft?
    /// The core fitted a kept change to a different schedule or conflicting reminders.
    @State private var isScheduleReset = false
    @State private var session: SessionState?
    @State private var checked: MoveRequest?
    @State private var destinations: [Calendar] = []
    /// Keep a snapshot for new events and for the original name if access changes.
    @State private var calendars: [Calendar] = []
    @State private var question: SeriesAction?
    @State private var owner: AccountPreferences?
    @State private var outsideGridRevision: String?
    @State private var isAskingToDelete = false
    @FocusState private var isTitleFocused: Bool
    @FocusState private var isCancelFocused: Bool

    init(model: AppModel, state: WindowState, target: EditorTarget) {
        self.target = target
        _editor = State(initialValue: EditorState(model, state))
    }

    private var client: CoreClient { editor.model.client }

    private var lostConnection: Bool {
        guard connected, let details else { return false }
        let model = editor.model
        return model.failed || model.isLocked || model.hasEnded || owner !== model.preferences ||
            !model.isProvider(details.draft.calendarId)
    }

    private var summary: String {
        guard !lostConnection, let form else { return "" }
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
        EditorFrame(editor: editor, isFilled: form != nil, canSave: form?.canSave == true && (!moving || moveAction != nil),
                    hasTyped: form.map { !$0.validSchedule || $0.draft != filled } ?? false,
                    isStored: details != nil, save: askOrSave, delete: askToDelete, reload: reload,
                    adopt: findSaved, eventHeader: (summary, $isCancelFocused),
                    movingEvent: moving, connectedEvent: connected,
                    birthdayEvent: birthdayEvent) {
            if !lostConnection, let form = Binding($form) {
                EventFields(model: editor.model, form: form, original: filled?.span, calendars: shownCalendars,
                            storedID: details?.draft.calendarId, canMove: canMove, connected: connected,
                            isScheduleReset: isScheduleReset, isTitleFocused: $isTitleFocused,
                            isCancelFocused: $isCancelFocused)
            }
        }
        .disabled(question != nil)
        .onKeyPress(keys: [.tab], phases: .down) { key in
            // The scroll view can skip the text fields above the visible schedule.
            guard key.modifiers.isEmpty, isCancelFocused, details == nil,
                  let form, !form.canSave, editor.canEdit, question == nil else { return .ignored }
            isTitleFocused = true
            return .handled
        }
        .onChange(of: lostConnection) { _, lost in if lost { editor.close() } }
        .confirmationDialog("Delete this event?", isPresented: $isAskingToDelete) {
            Button("Delete Event", role: .destructive) { delete(.allOccurrences) }
        }
        .sheet(item: $question) { action in
            SeriesScope(action: action, allowSingle: !moving && (action == .delete || canChangeOnlyThis),
                        futureChanges: moving ? nil : futureChanges,
                        warning: action != .delete && details?.repeats == true ? seriesWarning : nil) { scope in
                guard question == action else { return }
                question = nil
                guard editor.canEdit, !editor.isClosed, editor.window.editor == target,
                      !editor.window.isAskingToQuit, !editor.model.hasEnded, !editor.model.isLocked,
                      owner === editor.model.preferences, !editor.model.preferences.signingOut else { return }
                if case .move = action {
                    guard scope == .allOccurrences, moving, action == moveAction else {
                        editor.problem = .other(moveUnavailable)
                        return
                    }
                    save(scope, confirmedMove: true)
                    return
                }
                guard !moving else { return }
                if scope == .thisAndFuture && futureChanges == nil {
                    editor.problem = .other(String(localized: "The event changed. Check the series before trying again."))
                    return
                }
                if action == .delete { delete(scope) } else { save(scope) }
            }
            .disabled(editor.window.isAskingToQuit)
        }
        .task(id: moveRequest) {
            checked = nil
            guard let request = moveRequest else { return }
            var allowed: [Calendar] = []
            for calendar in request.calendars {
                guard !Task.isCancelled, request == moveRequest else { return }
                if let controls = try? await client.listControls(id: calendar.id),
                   controls.canEdit, controls.deleteBlock == nil {
                    allowed.append(calendar)
                }
            }
            guard !Task.isCancelled, request == moveRequest else { return }
            destinations = allowed
            checked = request
        }
        .task {
            owner = editor.model.preferences
            session = editor.model.session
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
                // A provider can disappear while its preview loads. A reminder for an
                // ordinary calendar can also arrive before the first calendar snapshot.
                let snapshot = editor.model.calendars
                await editor.load {
                    let event = try await client.eventDetails(occurrenceId: id)
                    if snapshot.contains(where: { $0.id == event.draft.calendarId && $0.provider != nil }),
                       editor.model.failed || !editor.model.isProvider(event.draft.calendarId) {
                        return editor.close()
                    }
                    await show(event)
                }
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
            if !moving && futureChanges != nil {
                warnings.append(String(localized: "Choose “This and all future events” to end the series here. “All events” keeps only the first date and removes all individual edits."))
            } else {
                warnings.append(String(localized: "Only the first event in the series remains. All later dates and all individual edits are deleted."))
            }
        } else if let form, let details, form.isAllDay != EventForm(details.draft, displayZone: editor.model.display.zone).isAllDay {
            warnings.append(String(localized: "Choosing All Events removes changes you made to individual dates."))
        } else {
            warnings.append(String(localized: "Events changed on their own stay as they are."))
        }
        return warnings.joined(separator: " ")
    }

    private struct MoveUnavailable: Error {}

    private struct MoveRequest: Equatable {
        let revision: String
        let generation: Int
        let calendars: [Calendar]
    }

    private var moving: Bool {
        guard let details, let form else { return false }
        return form.calendarID != details.draft.calendarId
    }

    private var moveUnavailable: String {
        String(localized: "Cannot move this event. Sync and review both calendars, or keep your edits in the original calendar.")
    }

    private var moveRequest: MoveRequest? {
        let model = editor.model
        // File imports use the same remembered, unlocked, idle own-server gate.
        guard !connected, let details, details.canWrite, editor.keptID == nil, editor.revision == details.revision,
              owner === model.preferences, session == model.session, model.canImportFiles,
              model.importID == nil, !model.failed, model.sync?.waitingChanges == 0, model.waiting.isEmpty
        else { return nil }
        switch target {
        case .existing, .reschedule: break
        default: return nil
        }
        guard hasCurrentRevision(details) else { return nil }
        let lists = model.calendars.filter(\.canWrite)
        guard lists.count > 1, lists.contains(where: { $0.id == details.draft.calendarId }) else { return nil }
        return MoveRequest(revision: details.revision, generation: model.listGeneration, calendars: lists)
    }

    private var canMove: Bool {
        guard let details, let request = moveRequest, checked == request, destinations.count > 1,
              destinations.contains(where: { $0.id == details.draft.calendarId }) else { return false }
        return destinations.contains { $0.id == form?.calendarID }
    }

    private var shownCalendars: [Calendar] {
        guard let details else { return calendars }
        if canMove { return destinations }
        let source = details.draft.calendarId
        return editor.model.calendars.contains { $0.id == source } ? editor.model.calendars : calendars
    }

    private var moveAction: SeriesAction? {
        guard moving, canMove, let details,
              let source = destinations.first(where: { $0.id == details.draft.calendarId }),
              let destination = destinations.first(where: { $0.id == form?.calendarID }) else { return nil }
        return .move(from: source.name, to: destination.name, series: details.repeats)
    }

    private var birthdayEvent: EventDetails? {
        guard !connected, case .existing(let id) = target, let details, details.occurrenceId == id,
              !details.canWrite, case .allDay = details.draft.span, owner === editor.model.preferences,
              editor.model.session == session, !editor.model.isLocked, !editor.model.hasEnded else { return nil }
        return details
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
        return hasCurrentRevision(details) ? count : nil
    }

    private func hasCurrentRevision(_ details: EventDetails) -> Bool {
        if let occurrence = visibleOccurrence(details) {
            return !occurrence.waiting && occurrence.revision == details.revision
        }
        return outsideGridRevision == details.revision
    }

    private func show(_ details: EventDetails) async {
        // Only Occurrence carries the pending flag. A reminder can open a date outside the grid.
        outsideGridRevision = nil
        if details.canWrite, visibleOccurrence(details) == nil {
            let start = EventForm(details.draft, displayZone: editor.model.display.zone).start
            let before = CivilDate(gmt: start.addingTimeInterval(-86400))
            let days = try? await client.days(firstDay: before, dayCount: 3, displayZone: editor.window.display.zone)
            if let item = days?.flatMap(\.occurrences).first(where: { $0.id == details.occurrenceId }), !item.waiting {
                outsideGridRevision = item.revision
            }
        }
        use(details)
        fill(EventForm(details.draft, displayZone: editor.model.display.zone))
        isScheduleReset = false
    }

    private func use(_ details: EventDetails) {
        self.details = details
        connected = editor.model.isProvider(details.draft.calendarId)
        editor.canWrite = details.canWrite && !connected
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
            // A recovered edit never authorizes a calendar move.
            draft.calendarId = now.draft.calendarId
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
        fill(EventForm(draft, displayZone: editor.model.display.zone))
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
                  EventForm(now.draft, displayZone: editor.model.display.zone).draft == saved else { continue }
            use(now)
            // Adopt the stored calendar without authorizing a move.
            form?.calendarID = saved.calendarId
            editor.keptID = nil
            return
        }
    }

    /// A single occurrence cannot change the repeat rule.
    private var canChangeOnlyThis: Bool { details?.draft.repeat == form?.draft.repeat }

    private func askToDelete() {
        guard !moving else { return }
        if details?.repeats == true { question = .delete }
        else { isAskingToDelete = true }
    }

    private func askOrSave() {
        if let details, details.draft == form?.draft {
            editor.closeUnchanged()
        } else if form?.endsTooEarly(old: details?.draft.repeat) == true {
            editor.problem = .other(String(localized: "The last day is before the start."))
        } else if moving {
            guard let moveAction else { return }
            question = moveAction
        } else if details?.repeats == true {
            question = .edit
        } else {
            save(.allOccurrences)
        }
    }

    private func save(_ scope: EditScope, confirmedMove: Bool = false) {
        guard let form, form.canSave, confirmedMove == moving else { return }
        var draft = form.draft
        // nil preserves the stored categories, including occurrence overrides.
        // An explicit empty array removes the last label.
        if let details, details.draft.labels == draft.labels { draft.labels = nil }
        // Compare with the server because the initial form can contain a kept edit.
        if let details, details.draft.reminders == draft.reminders { draft.reminders = nil }
        if confirmedMove {
            guard scope == .allOccurrences, let details, let session, let owner,
                  let request = moveRequest, canMove else { return }
            editor.run(moving: true) { [draft] in
                try await move(details, draft, request, session, owner)
            }
            return
        }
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

    // Recheck the named calendars and session after consent. Never fall back to updateEvent.
    private func move(_ details: EventDetails, _ draft: EventDraft, _ request: MoveRequest,
                      _ session: SessionState, _ owner: AccountPreferences) async throws -> SaveResult {
        let model = editor.model
        let lists = try await client.calendars()
        for id in [details.draft.calendarId, draft.calendarId] {
            guard let named = request.calendars.first(where: { $0.id == id }), lists.contains(named) else {
                throw MoveUnavailable()
            }
            let controls = try await client.listControls(id: id)
            guard controls.canEdit, controls.deleteBlock == nil else { throw MoveUnavailable() }
        }
        let sync = try await client.syncStatus()
        guard sync.phase == .idle, sync.waitingChanges == 0,
              sync.copyState == .kept || sync.copyState == .notKept,
              try await client.sessionState() == session, owner === model.preferences,
              request == moveRequest, canMove, editor.window.editor == target,
              !editor.window.isAskingToQuit, !editor.isClosed else { throw MoveUnavailable() }

        let result = try await client.moveEvent(occurrenceId: details.occurrenceId,
                                                revision: details.revision, draft: draft)
        // The account-scoped notice survives dismissal. Never resubmit a partial move.
        switch result {
        case .saved: break
        case .copyPending:
            owner.moveNotice = String(localized: "The original stays. A copy may still arrive. Check both calendars after sync. Don’t repeat the move.")
        case .removalPending:
            owner.moveNotice = String(localized: "The copy is confirmed. Removing the original is pending. Check both calendars after sync. Don’t repeat the move.")
        case .checkBoth:
            owner.moveNotice = String(localized: "The copy is confirmed. Removal of the original is uncertain. Check both calendars after sync. Don’t repeat the move.")
        case .conflict: return .conflict
        case .refused(let reason): return .refused(reason: reason, detail: "")
        }
        return .saved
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
    let original: EventSpan?
    let calendars: [Calendar]
    let storedID: String?
    let canMove: Bool
    let connected: Bool
    let isScheduleReset: Bool
    @FocusState.Binding var isTitleFocused: Bool
    @FocusState.Binding var isCancelFocused: Bool
    @State private var conversionFailed = false
    @FocusState private var zoneFocused: Bool

    var body: some View {
        VStack(spacing: 0) {
            if isScheduleReset {
                Text("The schedule changed. Review the date, repeat and reminders before saving.")
                    .fixedSize(horizontal: false, vertical: true)
                    .padding(12)
            }
            ScrollViewReader { reader in
                fields.onChange(of: isTitleFocused) {
                    if isTitleFocused { reader.scrollTo("event-details", anchor: .top) }
                }
                .onChange(of: zoneFocused) {
                    // A keyboard-activated popover needs its anchor inside the visible sheet.
                    if zoneFocused && KeyUse.shared.isOn { reader.scrollTo("event-zone", anchor: .center) }
                }
            }
        }
    }

    private var fields: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 16) {
                details.id("event-details")
                schedule
                if !connected {
                    EventReminders(rows: $form.reminders, allDay: form.isAllDay, display: model.display)
                }
                VStack(alignment: .leading, spacing: 12) {
                    heading(.alignLeft, "Notes")
                    TextField("Notes", text: $form.notes, axis: .vertical)
                        // With Done disabled on a new event, Tab otherwise wraps
                        // inside the scroll view and skips the only header action.
                        .onKeyPress(keys: [.tab], phases: .down) { key in
                            guard key.modifiers.isEmpty, storedID == nil, !form.canSave else { return .ignored }
                            isCancelFocused = true
                            return .handled
                        }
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
        VStack(alignment: .leading, spacing: 16) {
            heading(.pencil, "Details")
            TextField("Event title", text: $form.title)
                .accessibilityLabel("Title")
                .textFieldStyle(.plain)
                .inter(.base, .medium)
                .focused($isTitleFocused)
                .accessibilityIdentifier("title")
                .padding(.horizontal, 12)
                .frame(height: 44)
                .panel(Look.surface, line: isTitleFocused ? Look.focusRing : Look.border, radius: 4)
                .overlay {
                    if isTitleFocused {
                        RoundedRectangle(cornerRadius: 7, style: .circular)
                            .stroke(Look.focusRing, lineWidth: 2)
                            .padding(-3)
                            .allowsHitTesting(false)
                    }
                }
            HStack(alignment: .top, spacing: 12) {
                HStack {
                    Icon(.mapPin, 16).foregroundStyle(Look.primaryText)
                    TextField("Add location", text: $form.location)
                        .textFieldStyle(.plain)
                        .accessibilityLabel("Location")
                        .accessibilityIdentifier("location")
                }
                .padding(.horizontal, 12)
                .frame(maxWidth: .infinity, minHeight: 42)
                .panel(Look.background, radius: 12)
                if !connected {
                    HStack(alignment: .top) {
                        Icon(.tag, 16).foregroundStyle(Look.primaryText).padding(.top, 4)
                        VStack(alignment: .leading) { LabelsFields(model: model, form: $form.labels) }
                    }
                    .padding(12)
                    .frame(maxWidth: .infinity, minHeight: 56, alignment: .leading)
                    .panel(Look.background, radius: 12)
                }
            }
            EventCalendar(calendars: calendars, selected: $form.calendarID, storedID: storedID, canMove: canMove)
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
                .padding(.horizontal, 12)
                .frame(height: 38)
                .panel(Look.background, radius: 19)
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
            RepeatFields(form: $form).eventRow()
            if !form.isAllDay {
                EventTimeZone(zone: $form.zone, original: original, focused: $zoneFocused)
                    .eventRow()
                    .id("event-zone")
            }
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

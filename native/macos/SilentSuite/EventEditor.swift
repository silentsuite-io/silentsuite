// SPDX-License-Identifier: AGPL-3.0-only
import SwiftUI

/// Creates, changes or deletes an event. It closes only when the change is saved or the user
/// closes it; until then the fields keep what was typed.
struct EventEditor: View {
    let model: AppModel
    let state: WindowState
    let target: EditorTarget

    @Environment(\.dismiss) private var dismiss
    /// Nothing for a new event.
    @State private var details: EventDetails?
    @State private var form: EventForm?
    /// What the fields were filled with.
    @State private var filled: EventDraft?
    /// Those a new event can be in. Taken once: when the session ends, none can be changed.
    @State private var calendars: [Calendar] = []
    /// The revision the server no longer takes changes to.
    @State private var outdated: String?
    @State private var isBusy = false
    @State private var problem: SaveProblem?
    /// The change the core keeps for this editor. It is kept until the user has saved something
    /// else instead, so closing the editor loses nothing.
    @State private var keptSaveID: String?
    @State private var isAskingToSave = false
    @State private var isAskingToDelete = false
    @State private var isSigningIn = false
    @FocusState private var isTitleFocused: Bool

    var body: some View {
        VStack(spacing: 0) {
            if let form = Binding($form) {
                EventFields(form: form, calendars: calendars, fixedCalendar: fixedCalendar,
                            isTitleFocused: $isTitleFocused)
                    .disabled(!canEdit)
            } else {
                ProgressView().frame(maxWidth: .infinity, maxHeight: .infinity)
            }
            if model.hasEnded && canWrite {
                HStack {
                    Text("Your session has ended.")
                    Spacer()
                    Button("Sign In") { isSigningIn = true }
                }
                .padding(12)
            }
            if let problem {
                problemBar(problem)
            }
            Divider()
            buttons
        }
        .frame(width: 460, height: 540)
        .sheet(isPresented: $isSigningIn) {
            SignInView(client: model.client, session: model.session, editing: true) { isSigningIn = false }
        }
        .onChange(of: hasChanges, initial: true) { _, hasChanges in state.editorHasChanges = hasChanges }
        .onDisappear { state.editorHasChanges = false }
        .task(id: SettledCheck(saveID: unconfirmedID, syncReads: model.syncReads, isBusy: isBusy)) {
            await closeIfSettled()
        }
        .task {
            calendars = model.calendars.filter(\.canWrite)
            switch target {
            case .new(let day):
                guard let calendar = calendars.first else { return dismiss() }
                fill(EventForm(newOn: day, calendarID: calendar.id))
                isTitleFocused = true
            case .existing(let id):
                await load(id)
            case .unsaved(let change, let problem):
                await reopen(change, problem)
            }
        }
    }

    /// The core cannot move an event to another calendar yet.
    private var fixedCalendar: String? {
        guard let details else { return nil }
        return model.calendars.first { $0.id == details.draft.calendarId }?.name ?? ""
    }

    private var canWrite: Bool { details?.canWrite ?? true }

    private var unconfirmedID: String? {
        if case .unconfirmed(let saveID) = problem { saveID } else { nil }
    }

    private var isUnconfirmed: Bool { unconfirmedID != nil }

    private var canEdit: Bool { canWrite && !isBusy && !isUnconfirmed }

    private var canSend: Bool { canEdit && !model.hasEnded && !isCovered }

    /// While something is on top of the editor, Escape and Return must not reach its buttons.
    private var isCovered: Bool { isSigningIn || state.isAskingToQuit }

    private var hasChanges: Bool {
        guard let form else { return false }
        return isBusy || form.draft != filled
    }

    @ViewBuilder private var buttons: some View {
        HStack {
            if details != nil && canWrite {
                Button("Delete", role: .destructive) { isAskingToDelete = true }
                    .disabled(!canSend)
                    .confirmationDialog("Delete this event?", isPresented: $isAskingToDelete) {
                        if details?.repeats == true {
                            Button("Only This Event", role: .destructive) { delete(.thisOccurrence) }
                            Button("All Events", role: .destructive) { delete(.allOccurrences) }
                        } else {
                            Button("Delete Event", role: .destructive) { delete(.allOccurrences) }
                        }
                    }
            }
            Spacer()
            if isBusy { ProgressView().controlSize(.small) }
            if canWrite {
                Button(isUnconfirmed ? "Close" : "Cancel") { dismiss() }
                    .keyboardShortcut(.cancelAction)
                    .disabled(isBusy || isCovered)
                Button("Save") { askOrSave() }
                    .keyboardShortcut(.defaultAction)
                    .disabled(form == nil || !canSend)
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
            } else {
                Button("Done") { dismiss() }
                    .keyboardShortcut(.defaultAction)
            }
        }
        .padding(12)
    }

    private func problemBar(_ problem: SaveProblem) -> some View {
        HStack {
            Image(systemName: "exclamationmark.triangle").foregroundStyle(.orange)
            Group {
                switch problem {
                case .conflict: Text("This event was changed elsewhere. Your change is not saved.")
                case .refused(.server): Text("The server refused this change. It is not saved.")
                case .refused(.repeatDaysFixed):
                    Text("These events cannot all move to another day. Move only this one, or change the days.")
                case .unconfirmed: Text("The server did not answer. This change may be saved.")
                case .other(let text): Text(text)
                }
            }
            .fixedSize(horizontal: false, vertical: true)
            .accessibilityIdentifier("problem")
            Spacer()
            switch problem {
            case .conflict:
                if let details {
                    Button("Discard and Reload") { Task { await reload(details.occurrenceId) } }
                        // The event could not be changed then.
                        .disabled(model.hasEnded)
                }
            case .unconfirmed(let saveID):
                Button("Check Again") { checkAgain(saveID) }
            case .refused, .other:
                EmptyView()
            }
        }
        .disabled(isBusy)
        .padding(12)
    }

    private func load(_ occurrenceID: String) async {
        isBusy = true
        defer { isBusy = false }
        do {
            show(try await model.client.eventDetails(occurrenceId: occurrenceID))
        } catch {
            problem = .other(message(for: error))
        }
    }

    private func show(_ details: EventDetails) {
        self.details = details
        fill(EventForm(details.draft))
        problem = nil
    }

    private func fill(_ form: EventForm) {
        self.form = form
        filled = form.draft
    }

    /// Shows the event as it is on the server instead of what the user typed. After a conflict the
    /// core still has to fetch that; if it does not come, everything stays as it is.
    private func reload(_ occurrenceID: String) async {
        isBusy = true
        defer { isBusy = false }
        for _ in 0..<40 {
            do {
                let details = try await model.client.eventDetails(occurrenceId: occurrenceID)
                if details.revision != outdated {
                    await keep(nil)
                    return show(details)
                }
            } catch CoreError.NotFound {
                problem = .other(message(for: CoreError.NotFound))
                return
            } catch {}
            try? await Task.sleep(for: .milliseconds(250))
        }
    }

    /// A sync can find the change on the server. Then the core no longer keeps it, and it is saved.
    private func closeIfSettled() async {
        guard !isBusy, let saveID = unconfirmedID,
              let waiting = try? await model.client.unconfirmedSaves(),
              !waiting.contains(where: { $0.saveId == saveID }), !isBusy, unconfirmedID == saveID
        else { return }
        await keep(nil)
        dismiss()
    }

    /// Shows what the user typed over the event as it is now.
    private func reopen(_ change: UnconfirmedSave, _ problem: SaveProblem) async {
        guard var draft = change.draft else { return dismiss() }
        keptSaveID = change.saveId
        isBusy = true
        defer { isBusy = false }
        do {
            guard let id = change.occurrenceId else { throw CoreError.NotFound }
            details = try await model.client.eventDetails(occurrenceId: id)
        } catch CoreError.NotFound {
            // It becomes a new event. The draft of one occurrence has the rule of its series.
            if change.scope == .thisOccurrence { draft.repeat = .never }
            if !calendars.contains(where: { $0.id == draft.calendarId }), let calendar = calendars.first {
                draft.calendarId = calendar.id
            }
        } catch {
            self.problem = .other(message(for: error))
            return
        }
        fill(EventForm(draft))
        self.problem = problem
        isTitleFocused = true
    }

    /// The core changes the repeat rule only for the whole series.
    private var canChangeOnlyThis: Bool { details?.draft.repeat == form?.draft.repeat }

    private func askOrSave() {
        if let details, details.draft == form?.draft {
            Task {
                await keep(nil)
                dismiss()
            }
        } else if form?.endsTooEarly(old: details?.draft.repeat) == true {
            problem = .other(String(localized: "The last day is before the start."))
        } else if details?.repeats == true {
            isAskingToSave = true
        } else {
            save(.allOccurrences)
        }
    }

    private func save(_ scope: EditScope) {
        guard let draft = form?.draft else { return }
        run {
            if let details {
                try await model.client.updateEvent(
                    occurrenceId: details.occurrenceId, revision: details.revision, draft: draft, scope: scope)
            } else {
                try await model.client.createEvent(draft: draft)
            }
        }
    }

    private func delete(_ scope: EditScope) {
        guard let details else { return }
        run {
            try await model.client.deleteEvent(
                occurrenceId: details.occurrenceId, revision: details.revision, scope: scope)
        }
    }

    private func checkAgain(_ saveID: String) {
        // If this cannot be answered either, the change is still unconfirmed.
        run(ifThrown: .unconfirmed(saveID: saveID)) {
            do {
                return try await model.client.retrySave(saveId: saveID)
            } catch CoreError.NotFound {
                // A sync has found it on the server meanwhile, so the core no longer keeps it.
                return .saved
            }
        }
    }

    private func run(ifThrown: SaveProblem? = nil, _ change: @escaping @MainActor () async throws -> SaveResult) {
        guard !isBusy else { return }
        isBusy = true
        problem = ifThrown
        Task {
            defer { isBusy = false }
            do {
                switch try await change() {
                case .saved:
                    await keep(nil)
                    dismiss()
                case .conflict:
                    outdated = details?.revision
                    problem = .conflict
                case .refused(let reason, _): problem = .refused(reason)
                case .unconfirmed(let saveID):
                    await keep(saveID)
                    problem = .unconfirmed(saveID: saveID)
                }
            } catch CoreError.SessionEnded {
                // Another bar says so, with a way to sign in.
                problem = ifThrown
            } catch {
                problem = ifThrown ?? .other(message(for: error))
            }
        }
    }

    /// Has the core forget the change it kept until now, if there was one.
    private func keep(_ saveID: String?) async {
        let old = keptSaveID
        keptSaveID = saveID
        if let old, old != saveID {
            // It fails if this was the change that is now saved: the core has forgotten that one.
            try? await model.client.dismissSave(saveId: old)
        }
    }
}

/// When to look whether a change without an answer was found on the server.
private struct SettledCheck: Equatable {
    let saveID: String?
    let syncReads: Int
    let isBusy: Bool
}

private struct EventFields: View {
    @Binding var form: EventForm
    let calendars: [Calendar]
    /// Set if the event stays in the calendar it is in.
    let fixedCalendar: String?
    @FocusState.Binding var isTitleFocused: Bool

    var body: some View {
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
                Toggle("All day", isOn: Binding(get: { form.isAllDay }, set: { form.setAllDay($0) }))
                    .accessibilityIdentifier("eventAllDay")
                DatePicker("Starts", selection: Binding(get: { form.start }, set: { form.moveStart(to: $0) }),
                           displayedComponents: components)
                DatePicker("Ends", selection: $form.end, in: form.start..., displayedComponents: components)
                if !form.isAllDay && form.zone != deviceZone() {
                    LabeledContent("Time zone", value: form.zone ?? String(localized: "Floating"))
                }
            }
            Section { repeatFields }
            Section {
                TextField("Notes", text: $form.notes, axis: .vertical)
                    .lineLimit(3...8)
            }
        }
        .formStyle(.grouped)
        // The fields hold clock times as dates in GMT.
        .environment(\.timeZone, .gmt)
        .environment(\.calendar, pickerCalendar)
    }

    private var components: DatePickerComponents {
        form.isAllDay ? .date : [.date, .hourAndMinute]
    }

    private var pickerCalendar: SystemCalendar {
        var calendar = SystemCalendar.current
        calendar.timeZone = .gmt
        return calendar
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

// SPDX-License-Identifier: AGPL-3.0-only
import SwiftUI

/// Creates, changes or deletes an event. It closes when the core has the change, saved or waiting for
/// the server, or when the user closes it; until then the fields keep what was typed.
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
    /// The change this editor was opened for. The core keeps it until this editor has saved, so
    /// closing the editor loses nothing.
    @State private var keptID: String?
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
            SignInView(client: model.client, session: model.session, isCovered: state.isAskingToQuit) {
                isSigningIn = false
            }
        }
        .onChange(of: hasChanges, initial: true) { _, hasChanges in state.editorHasChanges = hasChanges }
        .onDisappear { state.editorHasChanges = false }
        .onChange(of: isSettled) { _, isSettled in if isSettled { dismiss() } }
        .task {
            calendars = model.calendars.filter(\.canWrite)
            switch target {
            case .new(let day):
                guard let calendar = calendars.first else { return dismiss() }
                fill(EventForm(newOn: day, calendarID: calendar.id))
                isTitleFocused = true
            case .existing(let id):
                await load(id)
            case .kept(let change, let problem):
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

    /// Nothing is left to do for the kept change.
    private var isSettled: Bool {
        guard let keptID, !isBusy else { return false }
        return !model.waiting.contains { $0.changeId == keptID }
    }

    private var canEdit: Bool { canWrite && !isBusy }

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
                Button("Cancel") { dismiss() }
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
                        Text("Events changed on their own stay as they are.")
                    }
            } else {
                Button("Done") { dismiss() }
                    .keyboardShortcut(.defaultAction)
                    .disabled(isCovered)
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
                case .refused(let reason): Text(message(for: reason))
                case .other(let text): Text(text)
                }
            }
            .fixedSize(horizontal: false, vertical: true)
            .accessibilityIdentifier("problem")
            Spacer()
            if problem == .conflict, let details {
                Button("Discard and Reload") { Task { await reload(details.occurrenceId) } }
                    // The event could not be changed then.
                    .disabled(model.hasEnded)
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
                if details.revision != outdated { return show(details) }
            } catch CoreError.NotFound {
                problem = .other(message(for: CoreError.NotFound))
                return
            } catch {}
            try? await Task.sleep(for: .milliseconds(250))
        }
    }

    /// Shows what the user typed over the event as it is now.
    private func reopen(_ change: WaitingChange, _ problem: SaveProblem) async {
        guard case .forEvent(let occurrenceID, let scope, var draft?) = change.content else { return dismiss() }
        keptID = change.changeId
        isBusy = true
        defer { isBusy = false }
        do {
            guard let occurrenceID else { throw CoreError.NotFound }
            let now = try await model.client.eventDetails(occurrenceId: occurrenceID)
            // In a calendar that became read-only it is as good as gone.
            guard now.canWrite || calendars.isEmpty else { throw CoreError.NotFound }
            details = now
        } catch CoreError.NotFound {
            // It becomes a new event. The draft of one occurrence has the rule of its series.
            if scope == .thisOccurrence { draft.repeat = .never }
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
                if let keptID { try? await model.client.discardChange(changeId: keptID) }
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
                    occurrenceId: details.occurrenceId, revision: details.revision, draft: draft, scope: scope,
                    replaces: keptID)
            } else {
                try await model.client.createEvent(draft: draft, replaces: keptID)
            }
        }
    }

    private func delete(_ scope: EditScope) {
        guard let details else { return }
        run {
            try await model.client.deleteEvent(
                occurrenceId: details.occurrenceId, revision: details.revision, scope: scope, replaces: keptID)
        }
    }

    private func run(_ change: @escaping @MainActor () async throws -> SaveResult) {
        guard !isBusy else { return }
        isBusy = true
        problem = nil
        Task {
            defer { isBusy = false }
            do {
                switch try await change() {
                case .saved, .waiting: dismiss()
                case .conflict:
                    outdated = details?.revision
                    problem = .conflict
                case .refused(let reason, _): problem = .refused(reason)
                }
            } catch CoreError.SessionEnded {
                // Another bar says so, with a way to sign in.
            } catch {
                problem = .other(message(for: error))
            }
        }
    }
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

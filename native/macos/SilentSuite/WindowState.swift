// SPDX-License-Identifier: AGPL-3.0-only
import SwiftUI

enum CalendarMode: CaseIterable {
    case week, month, agenda

    var title: LocalizedStringResource {
        switch self {
        case .month: "Month"
        case .week: "Week"
        case .agenda: "Agenda"
        }
    }
}

/// What the window is about, as the sidebar offers it.
enum WindowArea: String, CaseIterable {
    case calendar, tasks, notes, contacts
    /// Of an own server.
    case admin
    case settings

    var title: LocalizedStringResource {
        switch self {
        case .calendar: "Calendar"
        case .tasks: "Tasks"
        case .notes: "Notes"
        case .contacts: "Contacts"
        case .admin: "Admin"
        case .settings: "Settings"
        }
    }

    var icon: Lucide {
        switch self {
        case .calendar: .calendarDays
        case .tasks: .squareCheckBig
        case .notes: .stickyNote
        case .contacts: .users
        case .admin: .shield
        case .settings: .settings
        }
    }

    /// Nothing where the app cannot make anything yet.
    var newTitle: LocalizedStringResource? {
        switch self {
        case .calendar: "New Event"
        case .tasks: "New Task"
        case .contacts: "New Contact"
        case .notes, .admin, .settings: nil
        }
    }
}

/// Why a change is not saved.
enum SaveProblem: Hashable {
    case conflict
    case refused(RefusalReason)
    case other(String)
}

enum EditorTarget: Hashable, Identifiable {
    case new(Date, minutes: Range<Int>?)
    case existing(occurrenceID: String)
    case reschedule(id: String, revision: String, start: Date, end: Date, display: CalendarDisplay)
    case newNote(notebookID: String, fixed: Bool = false)
    case note(NoteDetails)
    case newTask
    case taskInRow(UUID)
    case task(id: String, readOnly: Bool = false)
    case newContact
    case contact(id: String)
    /// A change that the core keeps because it was not saved, and why.
    case kept(WaitingChange, SaveProblem)

    var id: Self { self }
}

/// What the window shows. The toolbar, the menu bar and the views share it.
@MainActor @Observable
final class WindowState {
    var language = AppLanguage.en {
        didSet { preferences?.set(language.rawValue, forKey: "appLanguage") }
    }

    func canOpenAccountSettings(_ model: AppModel) -> Bool {
        canLeavePage(model, closing: nil)
    }

    func canLeavePage(_ model: AppModel, closing target: EditorTarget?, reauthenticating: Bool = false) -> Bool {
        editor == target && !editorHasChanges && !hasQuickTaskDraft &&
            listEditing.field == nil && !listEditing.busy && listConfirmation == nil &&
            firstImport == nil && importSelection == nil && model.importID == nil &&
            !choosingFreePlan && model.offlineCopyTarget == nil && isSigningInAgain == reauthenticating &&
            !isAskingToQuit && !isChecking && changing.isEmpty
    }

    var settingsTopic: SettingsTopic?
    var choosingFreePlan = false
    var planningBusy = false
    var sendingInvitation = false
    var changingBirthdays = false
    var changingNoteLinks = false
    var deletingKeptChanges = false
    var registering = false
    var linkedNote: (owner: ObjectIdentifier, id: String)?
    var linkedContact: (owner: ObjectIdentifier, id: String)?
    // The modal sheet must stay interactive until recovery codes have been acknowledged.
    var securitySheet: (id: UUID, session: SessionState)?

    // Writing the revoked renewal grant can change only the remembered flag.
    // Keep Settings mounted across that transition so it does not destroy the receipt.
    func settingsIdentity(_ session: SessionState?) -> SessionState? {
        guard let original = securitySheet?.session,
              case .signedIn(let name, let server, false, .readWrite, _) = original,
              case .signedIn(let user, let url, false, .readWrite, _) = session,
              name == user, server == url else { return session }
        return original
    }

    var contentBlocked: Bool { registering || choosingFreePlan || planningBusy || sendingInvitation || changingBirthdays || changingNoteLinks }
    var navigationBlocked: Bool { contentBlocked || securitySheet != nil || deletingKeptChanges }
    var hasQuickTaskDraft = false
    var area = WindowArea.calendar {
        didSet {
            if area != oldValue {
                if area != .contacts { linkedContact = nil }
                if area != .notes { linkedNote = nil }
                if listEditing.field?.list == nil { listEditing.field = nil }
                settingsTopic = nil
                search = ""
                resetNotebookFilter()
                preferences?.set(area == .admin ? WindowArea.calendar.rawValue : area.rawValue, forKey: Self.areaKey)
            }
        }
    }
    var search = ""
    // Narrowing belongs to this visit. Visibility and the star are device preferences.
    var selectedNotebooks: Set<String> = []
    var previewNotebook: String?

    func resetNotebookFilter() {
        selectedNotebooks = []
        previewNotebook = nil
    }

    func changeNotebooks(_ model: AppModel, stillCurrent: @escaping @MainActor () -> Bool = { true },
                         _ change: @escaping @MainActor () -> Void) {
        guard area == .notes, !model.isLocked, !isAskingToQuit, !model.preferences.signingOut else { return }
        guard editor != nil else {
            change()
            return
        }
        guard noteInPane != nil, let note = activeNote, !note.moving, !note.deleting else { return }
        let session = model.session
        Task {
            await note.flush()
            guard area == .notes, activeNote === note, noteInPane != nil, note.canPreview, !note.changed,
                  !note.busy, !note.conflict, note.problem == nil, !isAskingToQuit,
                  !isSigningInAgain, session == model.session, !model.preferences.signingOut, stillCurrent() else { return }
            editor = nil
            change()
        }
    }

    func chooseNotebook(_ id: String, additive: Bool, model: AppModel) {
        changeNotebooks(model) { [self] in
            guard model.listChoices.ready, model.notebooks.contains(where: { $0.id == id }) else { return }
            model.listChoices.show(id, true, in: .notes, model: model)
            if additive {
                selectedNotebooks.formSymmetricDifference([id])
            } else {
                selectedNotebooks = selectedNotebooks == [id] ? [] : [id]
            }
        }
    }

    func revealNote(in id: String, clearSearch: Bool = true) {
        // A kept note can be recovered while another page owns the search field.
        guard area == .notes else { return }
        if !selectedNotebooks.isEmpty { selectedNotebooks.insert(id) }
        if clearSearch { search = "" }
    }

    var mode = CalendarMode.week
    var date = Clock.now
    var today = Clock.now
    var editor: EditorTarget?

    // Keep an existing note in the same editor slot as a sheet. Commands, reminders and
    // account changes must see it even while the note list is reloading.
    var noteInPane: EditorTarget? {
        if case .note = editor { return editor }
        return nil
    }

    var editingTaskRow: Bool {
        if case .taskInRow = editor { return true }
        return false
    }

    var editingInPlace: Bool { noteInPane != nil || editingTaskRow }

    var sheetEditor: EditorTarget? {
        get { editingInPlace ? nil : editor }
        set { if !editingInPlace { editor = newValue } }
    }

    /// Whether closing the editor now loses what was typed, or the result of a save.
    var editorHasChanges = false
    var listEditing = ListEditing()
    var activeNote: NoteSession?

    func writableNotebooks(_ model: AppModel) -> [ItemList] {
        guard model.allowsNoteWrites else { return [] }
        return model.notebooks.filter {
            $0.canWrite && model.listChoices.hidden[.notes]?.contains($0.id) != true
        }
    }

    func newNoteTarget(_ model: AppModel) -> ItemList? {
        let books = writableNotebooks(model)
        let selected = books.filter { selectedNotebooks.contains($0.id) }
        let candidates = selected.isEmpty ? books : selected
        return candidates.first { $0.id == model.listChoices.defaults[.notes] }
            ?? candidates.first { $0.id == previewNotebook } ?? candidates.first
    }

    var isAskingToQuit = false
    var isSigningInAgain = false
    var firstImport: FirstImport?
    var importSelection: ImportSelection?
    var listConfirmation: ListConfirmation?
    /// Goes up when the user asks for the search field.
    var searchRequests = 0
    /// The tasks and contacts that are being changed without an editor.
    private(set) var changing: Set<String> = []
    /// While the changes that wait are sent again.
    private(set) var isChecking = false

    private(set) var theme = Theme.system
    private(set) var isCollapsed = false
    @ObservationIgnored private var preferences: UserDefaults?
    private static let areaKey = "lastPage"
    private static let themeKey = "theme"
    private static let collapsedKey = "sidebarIsCollapsed"

    /// What the user chose before. Without a choice the sidebar is open where there is room for it.
    func readChoices(_ settings: UserDefaults, width: CGFloat) {
        LocalPalette.shared.load(settings)
        area = settings.string(forKey: Self.areaKey).flatMap(WindowArea.init(rawValue:)) ?? .calendar
        language = settings.string(forKey: "appLanguage").flatMap(AppLanguage.init(rawValue:)) ?? .en
        preferences = settings
        theme = settings.string(forKey: Self.themeKey).flatMap(Theme.init(rawValue:)) ?? .system
        theme.apply()
        isCollapsed = settings.object(forKey: Self.collapsedKey) as? Bool ?? (width < 1280)
    }

    func choose(_ theme: Theme, _ settings: UserDefaults) {
        self.theme = theme
        theme.apply()
        settings.set(theme.rawValue, forKey: Self.themeKey)
    }

    func toggleSidebar(_ settings: UserDefaults) {
        withAnimation(.timingCurve(0.4, 0, 0.2, 1, duration: 0.2)) { isCollapsed.toggle() }
        settings.set(isCollapsed, forKey: Self.collapsedKey)
    }

    var display = CalendarDisplay()
    private var calendar: SystemCalendar {
        var calendar = SystemCalendar.current
        calendar.firstWeekday = display.firstWeekday
        return calendar
    }

    /// The six weeks of the small calendar. Every view shows days of these.
    var sixWeeks: [Date] { sixWeeks(containing: date) }

    func sixWeeks(containing date: Date) -> [Date] {
        let month = calendar.dateInterval(of: .month, for: date)!.start
        let first = calendar.dateInterval(of: .weekOfYear, for: month)!.start
        return (0..<42).map { calendar.date(byAdding: .day, value: $0, to: first)! }
    }

    /// The days the current view covers.
    var days: [Date] { days(for: mode) }

    // SwiftUI can still evaluate the outgoing month after Agenda has selected a partial week.
    func days(for mode: CalendarMode) -> [Date] {
        let month = calendar.dateInterval(of: .month, for: date)!
        let week = calendar.dateInterval(of: .weekOfYear, for: mode == .month ? month.start : date)!
        var day = mode == .agenda ? month.start : week.start
        let end = mode == .week ? week.end : month.end
        var days: [Date] = []
        // The month grid is made of whole weeks.
        while day < end || (mode == .month && days.count % 7 != 0) {
            days.append(day)
            day = calendar.date(byAdding: .day, value: 1, to: day)!
        }
        return days
    }

    var title: String {
        guard mode == .week, let first = days.first, let last = days.last else {
            return date.formatted(.dateTime.month(.wide).year().locale(language.locale))
        }
        return (first..<last).formatted(.interval.day().month(.wide).year().locale(language.locale))
    }

    /// The fourth day determines which year a week belongs to, also across New Year.
    var weekNumber: Int {
        let middle = days[3]
        return ((calendar.ordinality(of: .day, in: .year, for: middle) ?? 1) - 1) / 7 + 1
    }

    var timeZoneNote: String {
        let offset = display.clock.timeZone.secondsFromGMT(for: date) / 60
        let minutes = abs(offset) % 60
        let fraction = minutes == 0 ? "" : String(format: ":%02d", minutes)
        let sign = offset < 0 ? "-" : "+"
        return String(localized: "Times in \(display.zone) (GMT\(sign)\(abs(offset) / 60)\(fraction))")
    }

    /// Today if it is on screen, otherwise the first day that belongs to the view.
    var dayForNewEvent: Date {
        let granularity: SystemCalendar.Component = mode == .week ? .weekOfYear : .month
        if calendar.isDate(today, equalTo: date, toGranularity: granularity) { return today }
        return calendar.dateInterval(of: granularity, for: date)!.start
    }

    func move(by step: Int) {
        // From the first day, so that stepping from the 31st never skips a month.
        let unit: SystemCalendar.Component = mode == .week ? .weekOfYear : .month
        date = calendar.date(byAdding: unit, value: step, to: calendar.dateInterval(of: unit, for: date)!.start)!
    }

    /// In the small calendar, which shows the month that the page is about.
    func moveMonth(by step: Int) {
        date = calendar.date(byAdding: .month, value: step, to: calendar.dateInterval(of: .month, for: date)!.start)!
    }

    func isToday(_ day: Date) -> Bool { calendar.isDate(day, inSameDayAs: today) }

    func createNew(_ model: AppModel) {
        switch area {
        case .calendar: editor = .new(dayForNewEvent, minutes: nil)
        case .tasks:
            guard editor == nil else { return }
            editor = .newTask
        case .contacts: editor = .newContact
        case .notes:
            // Clearing a search can close the preview that supplies the destination.
            guard editor == nil, let target = newNoteTarget(model) else { return }
            search = ""
            editor = .newNote(notebookID: target.id)
        case .admin, .settings: break
        }
    }

    func canCreateNew(_ model: AppModel) -> Bool {
        switch area {
        case .calendar: model.canCreate
        case .tasks: model.taskLists.contains(where: \.canWrite)
        case .contacts: model.addressBooks.contains(where: \.canWrite)
        case .notes: !writableNotebooks(model).isEmpty
        case .admin, .settings: false
        }
    }

    /// For a change to the task or contact `id` that is made without an editor. Only what went wrong is
    /// shown. Until `read` has the new version, another click would change one that is not there any more.
    func change(_ id: String, _ title: String, read: @MainActor () async -> Void,
                _ change: @MainActor () async throws -> SaveResult) async {
        guard changing.insert(id).inserted else { return }
        var reason: String?
        do {
            switch try await change() {
            case .saved, .waiting: break
            case .conflict: reason = String(localized: "It was changed elsewhere.")
            case .refused(let why, _): reason = message(for: why)
            }
        } catch {
            reason = message(for: error)
        }
        await read()
        changing.remove(id)
        if let reason { await NSAlert.say(String(localized: "“\(title)” was not saved"), reason) }
    }

    func checkAgain(_ model: AppModel) async {
        guard !isChecking, !navigationBlocked, !model.isLocked else { return }
        let owner = model.preferences
        let session = model.session
        isChecking = true
        let unanswered = await checkAll(model, owner: owner, session: session)
        isChecking = false
        guard model.preferences === owner, model.session == session, !model.isLocked else { return }
        if let unanswered, editor == nil { await NSAlert.say(unanswered) }
    }

    /// Report why a change is still pending. Refused changes can also be handled offline.
    private func checkAll(_ model: AppModel, owner: AccountPreferences, session: SessionState?) async -> String? {
        var unanswered: String?
        var planNotice: String?
        for change in model.waiting {
            guard model.preferences === owner, model.session == session, !model.isLocked else { return nil }
            var problem: SaveProblem? = switch change.state {
            case .conflict: .conflict
            case .refused(let reason): .refused(reason)
            case .waiting, .unreadable: nil
            }
            // Once refused or conflicted, a cut must never be resubmitted by Check Again.
            // A still-waiting transaction may need its original reply.
            let failedSplit: Bool
            if case .forEvent(_, _, .thisAndFuture, _, _) = change.content {
                failedSplit = problem != nil
            } else {
                failedSplit = false
            }
            // Without an answer for one there is none for the others.
            if !failedSplit && change.state != .unreadable && unanswered == nil {
                do {
                    switch try await model.client.retryChange(changeId: change.changeId) {
                    case .saved: continue
                    case .conflict: problem = .conflict
                    case .refused(let reason, _): problem = .refused(reason)
                    case .waiting(let id):
                        // The retry may have learned a new reason or joined an older change.
                        // Read the returned entry without submitting another attempt.
                        problem = nil
                        let pending = (try? await model.client.waitingChanges()) ?? model.waiting
                        if let reason = pending.first(where: { $0.changeId == id })?.planWaitMessage {
                            // A plan refusal on this list need not block the next change.
                            planNotice = language.string(reason)
                        } else {
                            unanswered = String(localized: "The server did not answer.")
                        }
                    }
                } catch CoreError.NotFound {
                    // Nothing is left to do for it, for example because a sync has sent it.
                    continue
                } catch {
                    unanswered = message(for: error)
                    // The error may have come after it was made to wait again.
                    let now = try? await model.client.waitingChanges()
                    if now?.first(where: { $0.changeId == change.changeId })?.state == .waiting { problem = nil }
                }
            }
            // A retry or queue read can outlive the session that supplied the draft.
            guard model.preferences === owner, model.session == session, !model.isLocked else { return nil }
            if change.state != .unreadable && (problem == nil || change.content == .unknown) { continue }
            // Nothing may come over an editor that was opened meanwhile. The change stays in the list.
            if await isEdited(change, problem, model) { return nil }
        }
        return unanswered ?? planNotice
    }

    /// Asks what to do with a change that was not saved. Unless the user discards it, or edits and
    /// then saves it, the core keeps it. Without a problem it is one that cannot be read.
    private func isEdited(_ change: WaitingChange, _ problem: SaveProblem?, _ model: AppModel) async -> Bool {
        guard editor == nil else { return true }
        let alert = NSAlert()
        var canEdit = false
        switch change.content {
        case .forNote(_, _, nil), .forEvent(_, _, _, nil, _), .forTask(_, _, nil), .forContact(_, _, nil, _, _):
            alert.messageText = String(localized: "“\(change.title)” was not deleted")
        case .unknown:
            alert.messageText = String(localized: "Changes on this Mac could not be read")
        case .forEvent:
            alert.messageText = String(localized: "“\(change.title)” was not saved")
            canEdit = model.canCreate
        case .forNote:
            alert.messageText = String(localized: "“\(change.title)” was not saved")
            canEdit = model.allowsNoteWrites
        case .forTask:
            alert.messageText = String(localized: "“\(change.title)” was not saved")
            canEdit = model.taskLists.contains(where: \.canWrite)
        case .forContact:
            alert.messageText = String(localized: "“\(change.title)” was not saved")
            canEdit = model.addressBooks.contains(where: \.canWrite)
        }
        switch problem {
        case .conflict: alert.informativeText = String(localized: "It was changed elsewhere.")
        case .refused(let reason): alert.informativeText = message(for: reason)
        case .other, nil: break
        }
        if case .forEvent(_, _, .thisAndFuture, let draft, _) = change.content {
            let next = draft == nil
                ? String(localized: "Open the series again to review which events to delete.")
                : String(localized: "You can save the later events as a new series. Check for overlapping dates first.")
            alert.informativeText += " " + next
        }
        let edit = canEdit ? alert.addButton(withTitle: String(localized: "Edit")) : nil
        // Esc is the shortcut of a button with this name only in English.
        alert.addButton(withTitle: String(localized: "Cancel")).keyEquivalent = "\u{1b}"
        let discard = alert.addButton(withTitle: String(localized: "Discard"))
        discard.hasDestructiveAction = true

        let chosen = await alert.ask()
        if chosen == discard {
            do {
                try await model.client.discardChange(changeId: change.changeId)
            } catch {
                if let why = discardProblem(error), editor == nil { await NSAlert.say(why) }
            }
        } else if let edit, chosen == edit, let problem, editor == nil {
            // Read again: the core fits the draft to what is on the server now.
            let waiting = try? await model.client.waitingChanges()
            guard let now = waiting?.first(where: { $0.changeId == change.changeId }), editor == nil else { return false }
            editor = .kept(now, problem)
            return true
        }
        return false
    }

    func signOut(_ model: AppModel) async {
        let preferences = model.preferences
        guard !preferences.signingOut, !navigationBlocked, !editingInPlace, model.offlineCopyTarget == nil, model.importID == nil else { return }
        preferences.signingOut = true
        defer { preferences.signingOut = false }
        await preferences.pending?.value
        guard model.preferences === preferences else { return }
        if preferences.value?.unsent == true {
            let alert = NSAlert()
            alert.messageText = String(localized: "Discard unsent preferences?")
            alert.informativeText = String(localized: "Signing out removes preferences saved only on this Mac.")
            let discard = alert.addButton(withTitle: String(localized: "Discard and Sign Out"))
            discard.hasDestructiveAction = true
            discard.keyEquivalent = ""
            alert.addButton(withTitle: String(localized: "Cancel")).keyEquivalent = "\u{1b}"
            guard await alert.ask() == discard, model.preferences === preferences else { return }
        }
        await signOut(model.client)
    }

    private func signOut(_ client: CoreClient, discardingChanges: Bool = false) async {
        do {
            try await client.signOut(discardWaitingChanges: discardingChanges)
            resetNotebookFilter()
            search = ""
            date = Clock.now
        } catch CoreError.WaitingChanges(let count) {
            let alert = NSAlert()
            alert.messageText = String(localized: "Sign out and delete changes?")
            alert.informativeText = String(localized: "Changes the server has not confirmed: \(count)")
            let signOut = alert.addButton(withTitle: String(localized: "Sign Out"))
            signOut.hasDestructiveAction = true
            signOut.keyEquivalent = ""
            alert.addButton(withTitle: String(localized: "Cancel")).keyEquivalent = "\u{1b}"
            if await alert.ask() == signOut { await self.signOut(client, discardingChanges: true) }
        } catch CoreError.SessionStillStored {
            await NSAlert.say(
                String(localized: "You are still signed in"),
                String(localized: "The stored session could not be deleted. Try again."))
        } catch {
            await NSAlert.say(message(for: error))
        }
    }
}

// SPDX-License-Identifier: AGPL-3.0-only
import Foundation
import Observation

struct TrialStatus: Equatable {
    let session: SessionState
    let days: Int
    let deadline: ContinuousClock.Instant

    var label: LocalizedStringResource {
        days == 1 ? "Free trial · 1 day left" : "Free trial · \(days) days left"
    }

    var spoken: LocalizedStringResource {
        days == 1 ? "Free trial, 1 day left. Subscription details" : "Free trial, \(days) days left. Subscription details"
    }

    var short: LocalizedStringResource {
        days == 1 ? "· 1 day left" : "· \(days) days left"
    }
}

/// What the core says about the account and the days on screen.
///
/// The core's `ChangeListener` brings changes from this app and from sync. A storage switch
/// also checks the final state directly, because a refused change may send no notification.
@MainActor @Observable
final class AppModel {
    /// Nothing until the core has answered for the first time.
    private(set) var session: SessionState?
    private(set) var calendars: [Calendar] = []
    private(set) var occurrences: [CivilDate: [Occurrence]] = [:]
    private(set) var sync: SyncStatus?
    // A native sheet owns navigation from file selection through the last batch.
    var importID: UUID?
    var pendingFirstImport = false
    private(set) var offlineCopyTarget: Bool?
    private(set) var offlineCopyProblem: LocalizedStringResource?
    /// Changes the server has not confirmed, or has not taken.
    private(set) var waiting: [WaitingChange] = []
    private(set) var failed = false
    private(set) var taskLists: [ItemList] = []
    /// Those the search finds, which are all without one.
    private(set) var tasks: [TaskEntry] = []
    private(set) var tasksFailed = false
    private(set) var addressBooks: [ItemList] = []
    /// Search narrows only the list. The open card and counts follow every inventory refresh.
    private(set) var contacts: [ContactEntry] = []
    private(set) var contactsGeneration = 0
    private(set) var contactsFailed = false
    private(set) var preferences = AccountPreferences()
    var display: CalendarDisplay { CalendarDisplay(preferences.value) }
    private(set) var listChoices = ListChoices()
    private(set) var listGeneration = 0
    private(set) var notebooks: [ItemList] = []
    private(set) var notesGeneration = 0

    /// How many there are in each address book.
    private(set) var contactCounts: [String: Int] = [:]

    let reminders: Reminders
    /// What the user chose for this Mac, such as the theme.
    @ObservationIgnored let settings: UserDefaults
    /// The app shows a hidden window with it.
    @ObservationIgnored var showWindow: () -> Void = {}
    /// What a hidden window would keep from the user. There can be more than one, and each is news.
    @ObservationIgnored private var needs: Set<Need> = []
    private enum Need { case signedOut, ended, locked, noReminders }
    @ObservationIgnored private var isListening = false

    @ObservationIgnored let client: CoreClient
    @ObservationIgnored private var shownDays: (first: CivilDate, count: Int32)?
    private(set) var latestRequest = 0
    private var requestedZone: String?
    @ObservationIgnored private var taskSearch = ""
    @ObservationIgnored private var contactRequest = 0

    private var ended: (session: SessionState, notice: EndedNotice)?
    var endedNotice: EndedNotice? {
        guard let ended, session == ended.session, !isLocked, !preferences.signingOut else { return nil }
        return ended.notice
    }

    private var trial: TrialStatus?
    @ObservationIgnored private var trialDeadline: Task<Void, Never>?
    @ObservationIgnored private var noticeTask: Task<Void, Never>?

    var activeTrial: TrialStatus? {
        guard let trial, session == trial.session, !isLocked, !preferences.signingOut,
              trial.deadline > ContinuousClock().now else { return nil }
        return trial
    }

    private func clearTrial() {
        trialDeadline?.cancel()
        trialDeadline = nil
        trial = nil
    }

    /// The local notice may change without a new lastSynced value. Only core decides eligibility.
    func refreshAccessNotices() {
        noticeTask?.cancel()
        noticeTask = nil
        // Keep the current deadline armed even if the next read takes us past it.
        if activeTrial == nil { clearTrial() }
        if endedNotice == nil { ended = nil }
        guard let session, case .signedIn(_, _, true, let access, _) = session, !isLocked else { return }
        let owner = preferences
        if access == .readOnly {
            noticeTask = Task { [weak self, client] in
                let result = try? await client.endedNotice(session: session)
                guard !Task.isCancelled, let self, self.session == session, self.preferences === owner,
                      !self.isLocked else { return }
                self.ended = result.map { (session, $0) }
            }
            return
        }
        guard access == .readWrite else { return }
        noticeTask = Task { [weak self, client] in
            let start = ContinuousClock().now
            let result = try? await client.trialCountdown(session: session)
            guard !Task.isCancelled, let self, self.session == session, self.preferences === owner,
                  !self.isLocked else { return }
            guard let result, result.daysLeft > 0, result.refreshAfterMs > 0 else {
                clearTrial()
                return
            }
            // Count the read itself against the deadline, including time asleep.
            let deadline = start.advanced(by: .milliseconds(Int64(result.refreshAfterMs)))
            trialDeadline?.cancel()
            trial = deadline > ContinuousClock().now
                ? TrialStatus(session: session, days: Int(result.daysLeft), deadline: deadline) : nil
            trialDeadline = Task { [weak self] in
                do { try await Task.sleep(until: deadline, clock: .continuous) }
                catch { return }
                guard !Task.isCancelled else { return }
                self?.trial = nil
                self?.refreshAccessNotices()
            }
        }
    }

    init() throws {
        // A made-up account in memory, for the UI tests.
        if CommandLine.arguments.contains("--demo") {
            Clock.setDemoZone()
            client = try CoreClient.fake(today: CivilDate(Clock.now))
            // Its choices last as long as the account does, unless a test starts it once more.
            let name = Bundle.main.bundleIdentifier! + ".demo"
            settings = UserDefaults(suiteName: name)!
            if !CommandLine.arguments.contains("--again") { settings.removePersistentDomain(forName: name) }
            reminders = Reminders(client, settings)
        } else {
            let secrets: any SecretStore =
                if CommandLine.arguments.contains("--failing-key-store") {
                    FailingStore(isMissing: false)
                } else if CommandLine.arguments.contains("--no-key-store") {
                    FailingStore(isMissing: true)
                } else {
                    KeychainStore()
                }
            client = try CoreClient.open(
                dataFolder: DataFolder.claim().path(percentEncoded: false), secrets: secrets)
            settings = .standard
            reminders = Reminders(client, settings)
        }
    }

    var username: String? {
        switch session {
        case .signedIn(let username, _, _, _, _), .ended(let username, _, _): username
        case .opening, .signedOut, nil: nil
        }
    }

    /// Whether it is an account of SilentSuite's own server.
    var isHosted: Bool {
        switch session {
        case .signedIn(_, _, let hosted, _, _), .ended(_, _, let hosted): hosted
        case .opening, .signedOut, nil: false
        }
    }

    struct Account: Equatable {
        let username: String
        let server: String
        let hosted: Bool
    }

    var account: Account? {
        switch session {
        case .signedIn(let name, let server, let hosted, _, _), .ended(let name, let server, let hosted):
            Account(username: name, server: server, hosted: hosted)
        default: nil
        }
    }

    var allowsNoteWrites: Bool {
        account != nil && !isLocked && (!isHosted || CommandLine.arguments.contains("--demo"))
    }

    var hasEnded: Bool {
        if case .ended = session { true } else { false }
    }

    /// There is data on this Mac, but it cannot be shown before the account is checked again.
    var isLocked: Bool { sync?.copyState == .locked }

    /// How many changes are only in memory.
    var lostByQuitting: Int { waiting.count(where: { !$0.stored }) }

    var planWaitMessage: LocalizedStringResource? {
        guard case .signedIn = session, !isLocked else { return nil }
        let temporary = waiting.first { !$0.stored && $0.planWaitMessage != nil }
        return temporary?.planWaitMessage ?? waiting.lazy.compactMap(\.planWaitMessage).first
    }

    var canCreate: Bool { calendars.contains(where: \.canWrite) }

    func isProvider(_ id: String) -> Bool {
        calendars.contains { $0.id == id && $0.provider != nil }
    }

    /// The window calls it when it appears. It goes on while the window is hidden.
    func start() {
        guard !isListening else { return }
        isListening = true
        reminders.changed = { [weak self] in self?.comeUp() }
        Task { await reminders.showDue() }
        Task { await listen() }
    }

    private func listen() async {
        let (changes, continuation) = AsyncStream.makeStream(of: CoreChange.self)
        client.setListener(listener: Listener(continuation))
        await readSession()
        for await change in changes {
            switch change {
            case .session: await readSession()
            case .calendars, .events:
                listGeneration += 1
                await readCalendar()
            case .sync:
                let last = sync?.lastSynced
                await readSync()
                discoverConnections()
                refreshAccessNotices()
                if sync?.lastSynced != last { preferences.read(self) }
                if !listChoices.failed { await listChoices.load(self) }
                comeUp()
            case .tasks:
                listGeneration += 1
                await readTasks()
            case .contacts:
                listGeneration += 1
                await readContacts()
            case .notes:
                listGeneration += 1
                notesGeneration += 1
            case .reminders: await reminders.showDue()
            }
        }
    }

    func show(_ days: [Date]) async {
        guard let first = days.first else { return }
        shownDays = (CivilDate(first), Int32(days.count))
        await readCalendar()
    }

    private func readSession() async {
        do {
            let session = try await client.sessionState()
            // First, because it says whether the account's access is still being asked for.
            await readSync()
            notebooks = []
            notesGeneration += 1
            let previous = account
            // A restored session and an editor reauthentication both bypass the sign-in page.
            let newLogin = self.session == .signedOut
            self.session = session
            if case .signedIn = session {
                if newLogin { pendingFirstImport = true }
            } else {
                pendingFirstImport = false
            }
            if account != previous {
                clearCalendar()
                offlineCopyProblem = nil
                listChoices = ListChoices()
                preferences = AccountPreferences()
                clearContacts()
            }
            discoverConnections()
            refreshAccessNotices()
            await listChoices.load(self)
            if account != nil { preferences.read(self) }
            reminders.follow(session)
            comeUp()
        } catch {
            noticeTask?.cancel()
            ended = nil
            clearTrial()
            failed = true
        }
        await readCalendar()
        await readTasks()
        await readContacts()
    }

    /// Shows a hidden window as soon as there would be no more reminders, or nothing new for them.
    private func comeUp() {
        let before = needs
        needs = switch session {
        case .signedOut: [.signedOut]
        case .ended: [.ended]
        case .signedIn, .opening, nil: []
        }
        if username != nil {
            if isLocked { needs.insert(.locked) }
            if !reminders.areShown { needs.insert(.noReminders) }
        }
        if !needs.isSubset(of: before) { showWindow() }
    }

    // Discover sources once after login or unlock. The core schedules later
    // refreshes only if this server supports connected calendars.
    private var connectionsOwner: Account?

    private func discoverConnections() {
        guard let account, case .signedIn(_, _, _, let access, _) = session,
              access != .unconfirmed, !isLocked else {
            connectionsOwner = nil
            return
        }
        guard connectionsOwner != account, sync?.phase == .idle, sync?.lastSynced != nil else { return }
        connectionsOwner = account
        Task { [weak self] in
            guard let self, self.connectionsOwner == account, self.account == account,
                  !self.isLocked, !self.hasEnded else { return }
            _ = try? await self.client.calendarConnections()
        }
    }

    private func readSync() async {
        sync = try? await client.syncStatus()
        if isLocked {
            clearCalendar()
            clearContacts()
        }
        waiting = (try? await client.waitingChanges()) ?? []
    }

    var canImportFiles: Bool { canContinueImport && sync?.phase == .idle }

    // Only an approved operation can yield to routine sync. The core advances
    // sync instead of writing until it can recheck the same destination.
    var canContinueImport: Bool { !isHosted && canContinueFileImport }

    private var isSignedInForImport: Bool {
        if case .signedIn(_, _, _, .readWrite, true) = session { return true }
        return false
    }

    // Hosted accounts use this gate only for files. The app checks destination IDs
    // before preview and the core checks access again before each write batch.
    var canContinueFileImport: Bool {
        guard isSignedInForImport, canChangeOfflineCopy, offlineCopyTarget == nil, listChoices.ready,
              sync?.lastSynced != nil || (!isHosted && CommandLine.arguments.contains("--demo")) else { return false }
        return sync?.phase == .idle || (importID != nil && sync?.phase == .syncing)
    }

    var canChangeOfflineCopy: Bool {
        guard case .signedIn(_, _, _, _, true) = session, !preferences.signingOut,
              let copy = sync?.copyState else { return false }
        return copy == .kept || copy == .notKept
    }

    func setOfflineCopy(keep: Bool, for owner: Account) {
        guard offlineCopyTarget == nil, canChangeOfflineCopy, account == owner,
              let session, keep != (sync?.copyState == .kept) else { return }
        // Preferences are replaced on sign-out, even if the same login comes back.
        let scope = preferences
        offlineCopyTarget = keep
        offlineCopyProblem = nil
        Task {
            defer { offlineCopyTarget = nil }
            var accepted = false
            do {
                guard try await client.sessionState() == session, self.session == session,
                      preferences === scope, account == owner, canChangeOfflineCopy else { return }
                try await client.setOfflineCopy(keep: keep)
                accepted = true
            } catch {
                // Storage can fail after committing. Read the actual state before reporting it.
            }
            let current = try? await client.syncStatus()
            guard preferences === scope, account == owner, self.session == session, !isLocked else { return }
            sync = current
            if !accepted || current?.copyState != (keep ? OfflineCopy.kept : .notKept) {
                offlineCopyProblem = keep
                    ? "Could not confirm the offline copy. Check storage on this Mac and reopen SilentSuite."
                    : "Could not confirm removal. Reopen SilentSuite to check the offline copy."
            }
        }
    }

    var orderedNotebooks: [ItemList] {
        guard let id = listChoices.defaults[.notes], let first = notebooks.first(where: { $0.id == id }) else {
            return notebooks
        }
        return [first] + notebooks.filter { $0.id != id }
    }

    func readNotebooks() async throws {
        let generation = notesGeneration
        let books = try await client.notebooks()
        guard !Task.isCancelled, generation == notesGeneration else { return }
        notebooks = books.sorted {
            let order = $0.name.localizedStandardCompare($1.name)
            return order == .orderedSame ? $0.id < $1.id : order == .orderedAscending
        }
    }

    func findTasks(_ search: String) async {
        taskSearch = search
        await readTasks()
    }

    func readTasks() async {
        guard username != nil else {
            taskLists = []
            tasks = []
            tasksFailed = false
            return
        }
        let search = taskSearch
        let requestDisplay = display
        do {
            let lists = try await client.taskLists()
            let found = try await client.tasks(search: search, today: CivilDate(display.today), displayZone: display.zone)
            // The user may have typed on meanwhile.
            guard requestDisplay.zone == display.zone, search == taskSearch else { return }
            taskLists = lists
            tasks = found
            tasksFailed = false
        } catch {
            if requestDisplay.zone == display.zone && search == taskSearch { tasksFailed = true }
        }
    }

    private func clearContacts() {
        contactRequest += 1
        addressBooks = []
        contacts = []
        contactCounts = [:]
        contactsFailed = false
    }

    func readContacts() async {
        guard username != nil, !isLocked else { return clearContacts() }
        contactRequest += 1
        let request = contactRequest
        let owner = preferences
        do {
            let books = try await client.addressBooks()
            let found = try await client.contacts(search: "")
            guard preferences === owner, request == contactRequest, !isLocked else { return }
            addressBooks = books
            contacts = found
            contactCounts = Dictionary(grouping: found, by: \.bookId).mapValues(\.count)
            contactsFailed = false
            contactsGeneration += 1
        } catch {
            guard preferences === owner, request == contactRequest, !isLocked else { return }
            contactsFailed = true
        }
    }

    private func clearCalendar() {
        // Invalidate in-flight reads before another account or the lock screen can see names.
        latestRequest += 1
        calendars = []
        occurrences = [:]
        failed = false
    }

    private func readCalendar() async {
        guard username != nil, !isLocked else { return clearCalendar() }
        latestRequest += 1
        let request = latestRequest
        guard let shownDays else { return }
        let zone = display.zone
        if requestedZone != zone {
            occurrences = [:]
            requestedZone = zone
        }
        do {
            let calendars = try await client.calendars()
            let days = try await client.days(
                firstDay: shownDays.first, dayCount: shownDays.count, displayZone: zone)
            // The user may have moved on to other days meanwhile.
            guard request == latestRequest, display.zone == zone else { return }
            self.calendars = calendars
            occurrences = Dictionary(uniqueKeysWithValues: days.map { ($0.date, $0.occurrences) })
            failed = false
        } catch {
            if request == latestRequest { failed = true }
        }
    }
}

/// The core calls this on its own thread; the stream carries the change to the main one.
private final class Listener: ChangeListener {
    private let changes: AsyncStream<CoreChange>.Continuation

    init(_ changes: AsyncStream<CoreChange>.Continuation) {
        self.changes = changes
    }

    func changed(change: CoreChange) {
        changes.yield(change)
    }
}

extension WaitingChange {
    // A pending edit can sync later. A final refusal has separate recovery controls.
    var planWaitMessage: LocalizedStringResource? {
        guard state == .waiting, waitingReason == .planLimit else { return nil }
        if !stored {
            return "A plan limit is delaying sync. Sync will try again, but quitting now will lose this change."
        }
        return "A plan limit is keeping a change on this Mac. Sync will try again."
    }
}

func message(for reason: RefusalReason) -> String {
    switch reason {
    case .server: String(localized: "The server refused this change. It is not saved.")
    case .repeatDaysFixed:
        String(localized: "These events cannot all move to another day. Move only this one, or change the days.")
    case .notWritable: String(localized: "This is read-only now. The change is not saved.")
    case .planLimit: String(localized: "Your plan does not allow this change. It is not saved.")
    case .notStored: String(localized: "This change could be neither sent nor stored.")
    }
}

/// Why a kept change could not be discarded. Nothing if there was nothing left to discard.
func discardProblem(_ error: any Error) -> String? {
    switch error {
    case CoreError.NotFound: nil
    case CoreError.WaitingChanges: String(localized: "Other waiting changes are based on this one.")
    default: message(for: error)
    }
}

/// What the user is told. The core's own `detail` is English text for a bug report.
func message(for error: any Error) -> String {
    guard let error = error as? CoreError else { return String(localized: "Something went wrong.") }
    return switch error {
    case .WrongCredentials: String(localized: "Wrong email, username or password.")
    case .WrongTwoFactorCode: String(localized: "Wrong code.")
    case .NoSignInWaiting: String(localized: "That took too long. Sign in again.")
    case .InvalidServer: String(localized: "Enter a server address that starts with https://.")
    case .ServerUnreachable: String(localized: "The server cannot be reached.")
    case .NoHostedAccess: String(localized: "This account has no access to the app.")
    case .NotSignedIn, .SessionEnded: String(localized: "Your session has ended. Sign in again.")
    case .ReadOnly: String(localized: "This is read-only.")
    case .AccessUnconfirmed: String(localized: "This account is not confirmed yet.")
    case .Unsupported("an occurrence with another time zone than its series cannot move the series"):
        String(localized: "Open an unchanged occurrence to change the time or time zone for the series.")
    case .InvalidInput("edit the reminders on an unchanged occurrence"):
        String(localized: "To change reminders for all events, open a date you haven’t edited separately.")
    case .Unsupported: String(localized: "This is not possible yet.")
    case .NotFound: String(localized: "This no longer exists.")
    // Only signing in as somebody else comes here, signOut has a question of its own.
    case .WaitingChanges: String(localized: "Another account has unsaved changes. Sign out first.")
    case .TooManyAttempts(let seconds?):
        String(localized: "Too many attempts. Try again in \(Duration.seconds(seconds).formatted(.units(width: .wide))).")
    case .TooManyAttempts(nil): String(localized: "Too many attempts. Try again later.")
    default: String(localized: "Something went wrong.")
    }
}

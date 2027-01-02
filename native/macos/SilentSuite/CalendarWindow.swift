// SPDX-License-Identifier: AGPL-3.0-only
import SwiftUI

/// The window of an account: the sidebar, the bar, and the page under it.
struct CalendarWindow: View {
    let model: AppModel
    @Bindable var state: WindowState
    @Environment(\.colorScheme) private var scheme
    @Environment(\.accessibilityReduceTransparency) private var reduceTransparency
    @State private var layers = Layers()
    @State private var navigationFrame = CGRect.zero
    @State private var pickingDate = false
    @State private var roomForPlanning = false
    @FocusState private var titleFocused: Bool
    @FocusState private var skipFocused: Bool
    @FocusState private var retryFocused: Bool
    @FocusState private var contentFocused: Bool

    private var showingEvent: Bool {
        switch state.sheetEditor {
        case .new, .existing, .reschedule: return true
        case .kept(let change, _):
            if case .forEvent = change.content { return true }
            return false
        default: return false
        }
    }

    var body: some View {
        let editingInPlace = state.editingInPlace
        let waiting = waitingForData
        HStack(spacing: 0) {
            Button("Skip to content", action: skipToContent)
                .buttonStyle(WebButton(kind: .main))
                .focused($skipFocused)
                .onKeyPress(.return) {
                    skipToContent()
                    return .handled
                }
                .fixedSize()
                .opacity(skipFocused && KeyUse.shared.isOn ? 1 : 0.001)
                .allowsHitTesting(skipFocused && KeyUse.shared.isOn)
                .frame(width: 0, height: 0, alignment: .topLeading)
                .frame(maxHeight: .infinity, alignment: .top)
                .offset(x: 8, y: 8)
                .zIndex(1)
                .disabled(editingInPlace)
            Sidebar(model: model, state: state)
                .focusSection()
                .disabled(state.editingTaskRow)
                .allowsHitTesting(!state.editingTaskRow)
            VStack(spacing: 0) {
                PageBar(model: model, state: state)
                    .focusSection()
                    .disabled(editingInPlace)
                if !editingInPlace { AccessBar(model: model, state: state) }
                if state.area == .calendar && model.pendingFirstImport && !pickingDate {
                    FirstImportEntry(model: model, state: state, manual: false)
                }
                // Keep the tools and page mounted so a sync transition cannot discard
                // a quick-entry draft or interrupt loading the notebooks.
                VStack(spacing: 0) {
                    PageTools(model: model, state: state, contentFocused: $contentFocused,
                              titleFocused: $titleFocused, navigationFrame: $navigationFrame, pickingDate: $pickingDate)
                        .disabled(state.editingTaskRow)
                        .zIndex(1)
                    page
                        .frame(maxWidth: .infinity, maxHeight: .infinity)
                        .overlay {
                            if model.isLocked && !editingInPlace {
                                EmptyPage(.wifiOff, "No Connection", "Connect to the internet to see your data.") {
                                    Button("Try Again") { Task { try? await model.client.syncNow() } }
                                }
                            } else if hasFailed && !state.editingTaskRow {
                                EmptyPage(.triangleAlert, "Could Not Load Your Data")
                            }
                        }
                }
                .disabled(waiting)
                .allowsHitTesting(!waiting)
                // Once loaded, leave each decorative image's own hidden flag intact.
                .accessibilityHidden(true, isEnabled: waiting)
                .overlay {
                    if waiting && model.sync?.phase == .syncing {
                        ProgressView("Loading your data…")
                            .frame(maxWidth: .infinity, maxHeight: .infinity)
                            .background(Look.background)
                    } else if waiting && model.sync?.phase == .failed {
                        EmptyPage(.triangleAlert, "Could Not Load Your Data") {
                            Button("Try Again") { Task { try? await model.client.syncNow() } }
                                .focused($retryFocused)
                        }
                    } else if waiting {
                        EmptyPage(.wifiOff, "You’re offline", "Reconnect to load your data.") {
                            Button("Try Again") { Task { try? await model.client.syncNow() } }
                                .focused($retryFocused)
                        }
                    }
                }
            }
            let plan = model.listChoices.planning
            if roomForPlanning, state.area == .calendar, plan.visible(model) {
                PlanningPanel(model: model, state: state, plan: plan)
                    .id(ObjectIdentifier(plan))
                    .focusSection()
            }
        }
        .onGeometryChange(for: Bool.self, of: { $0.size.width >= 1024 }) { roomForPlanning = $0 }
        .task(id: model.planningSession) { await model.listChoices.planning.load(model) }
        .background(ScrollBars(page: state.area))
        .simultaneousGesture(TapGesture().onEnded { pickingDate = false },
                             including: pickingDate ? .all : .subviews)
        .overlay(alignment: .topLeading) {
            if pickingDate {
                MonthYearPicker(state: state) {
                    pickingDate = false
                    titleFocused = true
                }
                .offset(x: navigationFrame.maxX - 256, y: navigationFrame.maxY + 8)
            }
        }
        .onChange(of: state.area) { pickingDate = false }
        .onChange(of: state.mode) { pickingDate = false }
        .onChange(of: state.language) { model.listChoices.displayHolidays(in: state.language) }
        .onChange(of: state.editor != nil) { pickingDate = false }
        .layered(layers)
        .disabled(state.firstImport != nil)
        .accessibilityHidden(true, isEnabled: state.firstImport != nil)
        .overlay {
            if let flow = state.firstImport, flow.owns(model) {
                FirstImportView(model: model, state: state, flow: flow)
                    .id(ObjectIdentifier(flow))
            }
        }
        .onChange(of: model.importID == nil && state.firstImport?.owns(model) == false) { _, expired in
            if expired { state.firstImport = nil }
        }
        .navigationTitle("\(String(localized: state.language.text(state.area.title))) | \(AppInfo.name)")
        .task(id: GridRequest(days: state.sixWeeks, zone: state.display.zone)) { await model.show(state.sixWeeks) }
        .task(id: state.display.zone) {
            // Midnight in the selected zone can differ from midnight on this Mac.
            while !Task.isCancelled {
                let clock = state.display.clock
                state.today = state.display.today
                guard let next = clock.dateInterval(of: .day, for: Clock.now)?.end else { break }
                do { try await Task.sleep(for: .seconds(max(1, next.timeIntervalSince(Clock.now)))) }
                catch { break }
            }
        }
        // AppKit already dims the parent window underneath a native sheet.
        .blur(radius: showingEvent && !reduceTransparency ? 4 : 0)
        .overlay {
            if showingEvent {
                Color(light: 0x020617, dark: 0x000000)
                    .opacity(scheme == .dark ? 0.75 : 0.44)
                    .allowsHitTesting(false)
                    .accessibilityHidden(true)
            }
        }
        .sheet(item: $state.sheetEditor) { target in editor(target) }
        // Settings is rebuilt when a session ends. Keep the active review and
        // its acknowledged counts alive until dismissal or an account change.
        .sheet(item: $state.listConfirmation) { confirmation in
            ManageListReview(model: model, state: state, confirmation: confirmation)
                .interactiveDismissDisabled()
        }
        .sheet(item: $state.importSelection) { selection in
            ImportReview(model: model, state: state, selection: selection)
                .interactiveDismissDisabled()
        }
        .sheet(isPresented: $state.isSigningInAgain) {
            SignInView(model: model, state: state, editing: state.editingTaskRow || model.preferences.value?.unsent == true,
                       isCovered: state.isAskingToQuit) {
                state.isSigningInAgain = false
            }
        }
    }

    private struct GridRequest: Equatable {
        let days: [Date]
        let zone: String
    }

    private var waitingForData: Bool {
        guard let sync = model.sync, sync.lastSynced == nil, sync.phase != .idle,
              !model.isLocked, !model.hasEnded, !state.editingInPlace else { return false }
        // A copy enabled before the first sync can also be incomplete. Never
        // cover collections already available from a partial sync.
        switch state.area {
        case .calendar: return model.calendars.isEmpty
        case .tasks: return model.taskLists.isEmpty
        case .contacts: return model.addressBooks.isEmpty
        case .notes: return model.notebooks.isEmpty
        case .admin, .settings: return false
        }
    }

    private func skipToContent() {
        if waitingForData {
            retryFocused = true
            return
        }
        switch state.area {
        case .tasks, .contacts, .notes: state.searchRequests += 1
        default: contentFocused = true
        }
    }

    @ViewBuilder private var page: some View {
        switch state.area {
        case .calendar:
            Group {
                switch state.mode {
                case .month: MonthView(model: model, state: state)
                case .week: WeekView(model: model, state: state)
                case .agenda: AgendaView(model: model, state: state)
                }
            }
            .background(Look.background)
            .clipShape(.rect(cornerRadius: 8))
            .overlay { RoundedRectangle(cornerRadius: 8).strokeBorder(GridLook.outline).allowsHitTesting(false) }
            .padding(.horizontal, Look.Layout.contentPadding)
            .padding(.bottom, Look.Layout.contentPadding)
        case .tasks: TasksView(model: model, state: state)
        case .contacts:
            if !model.isLocked {
                ContactsView(model: model, state: state, owner: model.preferences)
                    .id(ObjectIdentifier(model.preferences))
            } else {
                // Keep the retry overlay mounted without retaining the locked contact list or card.
                Color.clear
            }
        case .notes:
            if !model.isLocked || state.noteInPane != nil {
                NotesView(model: model, state: state)
            }
        case .admin:
            if let account = model.account, !account.hosted, !model.isLocked, !model.hasEnded {
                AdminPage(model: model, account: account, contentFocused: $contentFocused).id(model.session)
            }
        case .settings:
            if !model.isLocked {
                SettingsPage(model: model, state: state, contentFocused: $contentFocused)
                    .id(state.settingsIdentity(model.session))
            }
        }
    }

    private var hasFailed: Bool {
        switch state.area {
        case .calendar: model.failed
        case .tasks: model.tasksFailed
        case .contacts: model.contactsFailed
        case .notes, .admin, .settings: false
        }
    }

    @ViewBuilder private func editor(_ target: EditorTarget) -> some View {
        switch target {
        case .new, .existing, .reschedule: EventEditor(model: model, state: state, target: target)
        case .newNote, .note: NoteEditor(model: model, state: state, target: target)
        case .taskInRow: EmptyView() // Owned by TasksView, never a sheet.
        case .newTask, .task: TaskEditor(model: model, state: state, target: target)
        case .newContact, .contact: ContactEditor(model: model, state: state, target: target)
        case .kept(let change, _):
            switch change.content {
            case .forNote: NoteEditor(model: model, state: state, target: target)
            case .forTask: TaskEditor(model: model, state: state, target: target)
            case .forContact: ContactEditor(model: model, state: state, target: target)
            case .forEvent, .unknown: EventEditor(model: model, state: state, target: target)
            }
        }
    }
}

/// Over the pages with something in them: what is shown, the way to other days, and the button for something new.
private struct PageTools: View {
    let model: AppModel
    @Bindable var state: WindowState

    var contentFocused: FocusState<Bool>.Binding
    var titleFocused: FocusState<Bool>.Binding
    @Binding var navigationFrame: CGRect
    @Binding var pickingDate: Bool
    @State private var width: CGFloat = 1040
    @State private var hoveringTitle = false
    @State private var searching = false
    @FocusState private var searchButtonFocused: Bool

    var body: some View {
        if let new = state.area.newTitle {
            VStack(spacing: 12) {
                if state.area == .calendar {
                    ToolbarRows(spread: true) {
                        ToolbarRows {
                            steps
                            dateLabel
                        }
                        .place($navigationFrame)
                        HStack(spacing: 8) {
                            IconButton(icon: .search, name: "Search events", kind: .calendar, size: 18, box: 40) {
                                state.searchRequests += 1
                            }
                            .focused($searchButtonFocused)
                            .accessibilityIdentifier("calendar-search-button")
                            .disabled(model.isLocked)
                            // View > Agenda and Command-3 stay available from both grid modes.
                            let modes = state.mode == .agenda ? CalendarMode.allCases : [.week, .month]
                            Segments(choices: modes.map { Choice(value: $0, title: state.language.text($0.title)) },
                                     selection: $state.mode, calendar: true)
                            if model.canCreate { addButton(new) }
                        }
                    }
                    // Keep the measured rows in place when search covers the toolbar.
                    .opacity(searching ? 0 : 1)
                    .disabled(searching)
                    .accessibilityHidden(searching)
                    .overlay(alignment: .topLeading) {
                        if searching && !model.isLocked { calendarSearch }
                    }
                    .zIndex(1)
                    .onChange(of: state.searchRequests) {
                        if !model.isLocked {
                            pickingDate = false
                            searching = true
                        }
                    }
                    .onChange(of: model.isLocked) {
                        if model.isLocked { searching = false; state.search = "" }
                    }
                    .onDisappear { searching = false }
                } else if state.area != .contacts {
                    HStack(spacing: 8) {
                        Text(state.language.text(state.area.title))
                            .line(.lg, .semibold)
                            .foregroundStyle(Look.foreground)
                            .accessibilityAddTraits(.isHeader)
                            .accessibilityIdentifier("page-title")
                        Spacer(minLength: 0)
                        addButton(new)
                    }
                }
                if state.area == .tasks {
                    TaskTools(model: model, state: state)
                } else if state.area == .contacts {
                    if !model.isLocked {
                        SearchField(text: $state.search, requests: state.searchRequests,
                                    prompt: state.language.text("Search contacts..."))
                    }
                } else if state.area != .calendar {
                    SearchField(text: $state.search, requests: state.searchRequests)
                } else {
                    if case .signedIn = model.session, !model.isLocked, !model.failed {
                        let connected = model.calendars.filter { $0.provider != nil }
                        if !connected.isEmpty {
                            ProviderCalendars(model: model, state: state, calendars: connected, choices: model.listChoices)
                        }
                    }
                }
            }
            .onGeometryChange(for: CGFloat.self, of: \.size.width) { width = $0 }
            .padding(.horizontal, Look.Layout.contentPadding)
            .padding(.top, Look.Layout.contentPadding)
            .padding(.bottom, 12)
        }
    }

    private var calendarSearch: some View {
        VStack(alignment: .leading, spacing: 4) {
            HStack(spacing: 8) {
                SearchField(text: $state.search, requests: state.searchRequests,
                            prompt: "Search events...", close: closeSearch)
                IconButton(icon: .x, name: "Close search", kind: .quiet, size: 18, box: 40, action: closeSearch)
                    .accessibilityIdentifier("close-calendar-search")
            }
            let query = state.search.trimmingCharacters(in: .whitespacesAndNewlines)
            if !query.isEmpty && !model.failed {
                EventResults(model: model, state: state, query: query)
                    .id(query)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .padding(8)
                    .background(Look.background, in: .rect(cornerRadius: 12))
                    .overlay { RoundedRectangle(cornerRadius: 12).strokeBorder(Look.border) }
            }
        }
        .fixedSize(horizontal: false, vertical: true)
        .onExitCommand(perform: closeSearch)
    }

    private func closeSearch() {
        state.search = ""
        searching = false
        Task {
            await KeyUse.afterViewUpdate()
            if state.area == .calendar && !searching { searchButtonFocused = true }
        }
    }

    private func addButton(_ new: LocalizedStringResource) -> some View {
        let calendar = state.area == .calendar
        let sidebar = state.isCollapsed ? Look.Layout.sidebarCollapsed : Look.Layout.sidebarExpanded
        return Button { state.createNew(model) } label: {
            HStack(spacing: 6) {
                Icon(.plus, 16)
                if state.area == .tasks { Text("New task") }
                else if !calendar { Text(new) }
                else if width + sidebar + 2 * Look.Layout.contentPadding >= 1024 { Text("New event") }
            }
        }
        .buttonStyle(WebButton(kind: .main, isSmall: true, calendar: calendar))
        .accessibilityLabel(Text(new))
        .hint { calendar && width + sidebar + 2 * Look.Layout.contentPadding < 1024 ? String(localized: new) : nil }
        .disabled(!state.canCreateNew(model))
        .fixedSize()
    }

    @ViewBuilder private var dateLabel: some View {
        let open = pickingDate
        Button { pickingDate = !open } label: {
            HStack(spacing: 6) {
                // Keep the Week range and time zone on one line at 768 points.
                Text(state.title)
                    .tracking(state.mode == .week ? -0.3 : 0)
                    .line(.lg, .semibold)
                    .foregroundStyle(Look.foreground)
                Icon(pickingDate ? .chevronUp : .chevronDown, 16).foregroundStyle(Look.muted)
            }
            .padding(.horizontal, 10)
            .frame(height: 40)
            .background(hoveringTitle ? Look.surface : .clear, in: .rect(cornerRadius: 12))
            .contentShape(.rect)
            .focusMark(gap: 2, color: Look.focusRing)
        }
        .buttonStyle(Bare())
        .focused(titleFocused)
        .onHover { hoveringTitle = $0 }
        .accessibilityLabel(state.title)
        .accessibilityAddTraits(.isHeader)
        .accessibilityValue(Text(state.language.text(open ? "Expanded" : "Collapsed")))
        .accessibilityIdentifier("page-title")
        .help(state.title)
        if state.mode == .week {
            Text("Week \(state.weekNumber)")
                .line(.xs, .medium)
                .foregroundStyle(Look.muted)
                .padding(.horizontal, 8)
                .padding(.vertical, 2)
                .background(Look.surface, in: .rect(cornerRadius: 6))
                .fixedSize()
                .accessibilityIdentifier("week-number")
                .help("Calendar week")
        }
        Text(state.timeZoneNote)
            .line(.xs)
            .foregroundStyle(Look.muted)
            .help(state.timeZoneNote)
    }

    private var steps: some View {
        HStack(spacing: 8) {
            Button(state.language.string("Today")) { state.date = state.display.today }
                .focused(contentFocused)
                .buttonStyle(WebButton(isSmall: true, calendar: true))
            IconButton(icon: .chevronLeft, name: "Previous", kind: .calendar, size: 20, box: 40) { state.move(by: -1) }
            IconButton(icon: .chevronRight, name: "Next", kind: .calendar, size: 20, box: 40) { state.move(by: 1) }
        }
    }
}

/// Only the trial has a known history. Access alone says nothing about a previous subscription.
struct EndedMessage: View {
    let model: AppModel
    let state: WindowState
    let notice: EndedNotice
    let inCard: Bool

    var body: some View {
        let title = state.language.string(notice == .trial ? "Your free trial ended." : "Your access ended.")
        let detail = state.language.string("Your data is safe and read-only.")
        if inCard {
            VStack(alignment: .leading, spacing: 4) {
                Text(verbatim: title).paragraph(.base, .semibold)
                    .accessibilityIdentifier("ended-title")
                Text(verbatim: detail).paragraph(.sm).foregroundStyle(Look.muted)
                link(.export, "Export your data")
                    .buttonStyle(Bare())
            }
        } else {
            Banner(icon: .lock, multiline: true) {
                Text(verbatim: "\(title) \(detail)")
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .accessibilityIdentifier("ended-banner")
                HStack(spacing: 12) {
                    link(.subscription, notice == .trial ? "Subscribe" : "Subscription")
                        .buttonStyle(Bare())
                        .help(Text(state.language.text("Subscription")))
                    link(.export, "Export data")
                }
                .fixedSize()
            }
        }
    }

    private func link(_ topic: SettingsTopic, _ label: LocalizedStringResource) -> some View {
        let owner = model.preferences
        let session = model.session
        func open() {
            guard state.canOpenAccountSettings(model), model.preferences === owner,
                  model.session == session, model.endedNotice == notice else { return }
            state.area = .settings
            state.settingsTopic = topic
        }
        return Button(action: open) {
            if topic == .subscription {
                Text(state.language.text(label)).line(.sm, .semibold)
                    .foregroundStyle(Color(light: 0xffffff, dark: 0x451a03))
                    .padding(.horizontal, 12).padding(.vertical, 6)
                    .panel(Color(light: 0xb45309, dark: 0xfbbf24), line: .clear, radius: Look.Radius.lg)
                    .focusMark(gap: 2, color: Color(light: 0x92400e, dark: 0xfcd34d))
            } else if inCard {
                Text(state.language.text(label)).line(.sm, .medium)
                    .foregroundStyle(Look.primaryText)
                    .frame(minHeight: 44).contentShape(.rect).focusMark()
            } else {
                Text(state.language.text(label))
            }
        }
        .onKeyPress(.return) {
            open()
            return .handled
        }
        .disabled(!state.canOpenAccountSettings(model) ||
                  (state.area == .settings && state.settingsTopic == topic))
        .accessibilityIdentifier("ended-" + topic.rawValue)
    }
}

/// Why the whole account cannot be changed, if it cannot, and changes that wait.
private struct AccessBar: View {
    let model: AppModel
    let state: WindowState

    var body: some View {
        VStack(spacing: 0) {
            access
            let plan = model.listChoices.planning
            if case .signedIn = model.session, !model.isLocked, let warning = plan.warning {
                Banner(icon: .triangleAlert, multiline: true) {
                    Text(verbatim: warning).accessibilityIdentifier("planning-warning")
                    Spacer()
                    Button("Dismiss") { plan.warning = nil }
                }
            }
            if case .signedIn = model.session, !model.isLocked, let notice = model.preferences.moveNotice {
                Banner(icon: .triangleAlert, multiline: true) {
                    Text(verbatim: notice)
                        .accessibilityIdentifier("event-move-notice")
                    Spacer()
                    Button("Dismiss") { model.preferences.moveNotice = nil }
                }
            }
            if case .signedIn = model.session, !model.isLocked, let notice = model.preferences.noteMoveNotice {
                Banner(icon: .triangleAlert, multiline: true) {
                    Text(verbatim: notice).accessibilityIdentifier("note-move-notice")
                    Spacer()
                    Button("Dismiss") { model.preferences.noteMoveNotice = nil }
                }
            }
            if case .signedIn = model.session, !model.isLocked, let notice = model.preferences.noteLinkNotice {
                Banner(icon: .triangleAlert, multiline: true) {
                    Text(state.language.text(notice)).accessibilityIdentifier("note-link-notice")
                    Spacer()
                    Button("Dismiss") { model.preferences.noteLinkNotice = nil }
                }
            }
            if case .signedIn = model.session, !model.isLocked, let notice = model.preferences.taskMoveNotice {
                Banner(icon: .triangleAlert, multiline: true) {
                    Text(verbatim: notice).accessibilityIdentifier("task-move-notice")
                    Spacer()
                    Button("Dismiss") { model.preferences.taskMoveNotice = nil }
                }
            }
            if !model.waiting.isEmpty && !model.isLocked {
                let reason = model.planWaitMessage
                Banner(icon: .cloudOff, multiline: reason != nil) {
                    let titles = model.waiting.map(\.title).filter { !$0.isEmpty }
                    VStack(alignment: .leading, spacing: 2) {
                        Group {
                            if titles.isEmpty {
                                Text("Changes not confirmed by the server: \(model.waiting.count)")
                            } else {
                                Text("Not confirmed by the server: \(titles.formatted())")
                            }
                        }
                        .lineLimit(1)
                        if let reason {
                            Text(state.language.text(reason)).accessibilityIdentifier("pending-plan-limit")
                        }
                    }
                    Spacer()
                    Button("Check Again") { Task { await state.checkAgain(model) } }
                        .fixedSize()
                        .disabled(state.isChecking)
                }
            }
        }
    }

    @ViewBuilder private var access: some View {
        switch model.session {
        case .signedIn(_, _, _, .readOnly, _):
            if let notice = model.endedNotice {
                if state.area != .settings || state.settingsTopic != .subscription {
                    EndedMessage(model: model, state: state, notice: notice, inCard: false)
                }
            } else {
                bar(.lock) { Text("This account is read-only.") }
            }
        // The core asks the hosted service before it syncs, so the answer is there when it is done.
        case .signedIn(_, _, _, .unconfirmed, _)
            where !model.isLocked && model.sync.map({ $0.phase != .syncing }) ?? false:
            bar { Text("This account is not confirmed yet. Changes are off.") }
        case .ended:
            bar {
                Text("Your session has ended.")
                Spacer()
                Button("Sign In") { state.isSigningInAgain = true }
            }
        default:
            EmptyView()
        }
    }

    private func bar(_ icon: Lucide = .triangleAlert, @ViewBuilder _ content: () -> some View) -> some View {
        Banner(icon: icon, content: content)
    }
}

/// A search covers all dates. Only the core chooses the occurrence of a series to open.
private struct EventResults: View {
    let model: AppModel
    let state: WindowState
    let query: String
    @State private var found: [Occurrence]?
    @State private var failed = false

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            if let found {
                let shown = found.filter { model.listChoices.hidden[.calendar]?.contains($0.calendarId) != true }
                if shown.isEmpty {
                    Text("No results").line(.xs).foregroundStyle(Look.muted)
                } else {
                    ScrollView {
                        LazyVStack(spacing: 4) {
                            ForEach(shown, id: \.id) { occurrence in
                                EventResult(occurrence: occurrence, state: state,
                                            calendar: model.calendars.first { $0.id == occurrence.calendarId })
                            }
                        }
                    }
                    .frame(height: CGFloat(min(shown.count, 5) * 56 - 4))
                }
            } else if failed {
                Text("Could not search events.").line(.xs).foregroundStyle(Look.dangerText)
            } else {
                ProgressView().controlSize(.small)
            }
        }
        // A different query replaces this view. A save or sync also invalidates off-screen matches.
        .task(id: model.latestRequest) {
            found = nil
            failed = false
            do {
                try await Task.sleep(for: .milliseconds(150))
                let matches = try await model.client.searchEvents(
                    search: query, today: CivilDate(state.today), displayZone: state.display.zone)
                if !Task.isCancelled { found = matches }
            } catch {
                if !Task.isCancelled { failed = true }
            }
        }
    }
}

private struct EventResult: View {
    let occurrence: Occurrence
    let state: WindowState
    let calendar: Calendar?
    @State private var hovered = false

    var body: some View {
        let first: CivilDate = switch occurrence.span {
        case .allDay(let day, _): day
        case .timed(let start, _, _): start.date
        }
        let event = DayEvent(occurrence: occurrence, calendar: calendar, day: first, display: state.display)
        let day = SystemCalendar.gmt.dateComponents([.year, .month, .day], from: first.gmtDate())
        let date = SystemCalendar(identifier: .gregorian).date(from: day) ?? state.date
        let when = [state.display.date(first, fallback: date.formatted(Date.FormatStyle(date: .abbreviated, locale: state.language.locale))), event.startText]
            .compactMap { $0 }.joined(separator: ", ")
        let detail = [calendar?.name, when].compactMap { $0 }.joined(separator: " · ")
        Button {
            state.date = date
            state.editor = .existing(occurrenceID: occurrence.id)
        } label: {
            VStack(alignment: .leading, spacing: 0) {
                HStack(spacing: 8) {
                    Circle().fill(event.color).frame(width: 10, height: 10)
                    Text(event.title).line(.sm, .medium).foregroundStyle(Look.foreground)
                }
                Text(detail).line(.xs).foregroundStyle(Look.muted).padding(.leading, 16)
            }
            .padding(.horizontal, 12)
            .padding(.vertical, 8)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(hovered ? Look.surface : .clear, in: .rect(cornerRadius: 6))
            .contentShape(.rect)
            .focusMark(color: Look.focusRing)
        }
        .buttonStyle(Bare())
        .onHover { hovered = $0 }
        .accessibilityLabel(event.title + ", " + detail)
        .accessibilityIdentifier("event-result")
    }
}

/// Wrap whole groups without replacing their controls. Calendar spreads groups on
/// the same row. Notes keeps the last group trailing even when it wraps.
struct ToolbarRows: Layout {
    var spread = false
    var trailingLast = false
    var rowGap: CGFloat = 8

    func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize {
        let frames = frames(for: subviews, width: proposal.width ?? .infinity)
        let width = proposal.width.flatMap { $0.isFinite ? $0 : nil } ?? frames.map(\.maxX).max() ?? 0
        return CGSize(width: width, height: frames.map(\.maxY).max() ?? 0)
    }

    func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) {
        for (view, frame) in zip(subviews, frames(for: subviews, width: bounds.width)) {
            view.place(at: CGPoint(x: bounds.minX + frame.minX, y: bounds.minY + frame.minY),
                       proposal: ProposedViewSize(frame.size))
        }
    }

    private func frames(for views: Subviews, width: CGFloat) -> [CGRect] {
        let sizes = views.map { view in
            let ideal = view.sizeThatFits(.unspecified)
            return ideal.width > width ? view.sizeThatFits(.init(width: width, height: nil)) : ideal
        }
        var frames: [CGRect] = []
        var y: CGFloat = 0
        var start = 0
        while start < sizes.count {
            var end = start + 1
            var length = sizes[start].width
            var height = sizes[start].height
            while end < sizes.count, length + 8 + sizes[end].width <= width {
                length += 8 + sizes[end].width
                height = max(height, sizes[end].height)
                end += 1
            }
            var x: CGFloat = 0
            for index in start..<end {
                let size = sizes[index]
                if width.isFinite && ((spread && index > start) || (trailingLast && index == sizes.count - 1)) {
                    x = width - size.width
                }
                frames.append(CGRect(x: x, y: y + (height - size.height) / 2, width: size.width, height: size.height))
                x += size.width + 8
            }
            y += height + rowGap
            start = end
        }
        return frames
    }
}

private struct MonthYearPicker: View {
    let state: WindowState
    let close: () -> Void
    @State private var hovered: Int?
    @FocusState private var focused: Int?
    @State private var keys: Any?

    var body: some View {
        let calendar = pickerCalendar
        let year = calendar.component(.year, from: state.date)
        let month = calendar.component(.month, from: state.date)
        VStack(spacing: 12) {
            Menu {
                ForEach((year - 10)...(year + 10), id: \.self) { value in
                    Button { select(value, month) } label: {
                        if value == year {
                            Label(String(value), systemImage: "checkmark")
                        } else {
                            Text(String(value))
                        }
                    }
                }
            } label: {
                HStack {
                    Text(String(year)).line(.sm, .medium)
                    Spacer()
                    Icon(.chevronDown, 16)
                }
                .foregroundStyle(Look.foreground)
                .padding(.horizontal, 12)
                .frame(height: 40)
                .panel(Look.background, radius: 12)
                .focusMark(color: Look.focusRing)
            }
            .menuStyle(.button)
            .menuIndicator(.hidden)
            .buttonStyle(BareMenu())
            .accessibilityLabel(Text(state.language.text("Year")))
            .accessibilityValue(String(year))
            .accessibilityIdentifier("calendar-year")
            Grid(horizontalSpacing: 6, verticalSpacing: 6) {
                ForEach(0..<4, id: \.self) { row in
                    GridRow {
                        ForEach(1...3, id: \.self) { column in
                            let number = row * 3 + column
                            monthButton(number, year: year, selected: month == number)
                        }
                    }
                }
            }
        }
        .padding(13)
        .frame(width: 256)
        .panel(Look.surface, radius: 16, shadows: Look.Shadows.xl)
        .accessibilityElement(children: .contain)
        .accessibilityLabel(state.title)
        .onAppear {
            focused = month
            // Escape still closes the picker after Tab has moved past the last month.
            let window = NSApp.keyWindow
            keys = NSEvent.addLocalMonitorForEvents(matching: .keyDown) { event in
                guard event.keyCode == 53, event.window === window else { return event }
                close()
                return nil
            }
        }
        .onDisappear { keys.map(NSEvent.removeMonitor) }
    }

    private var pickerCalendar: SystemCalendar {
        var calendar = SystemCalendar(identifier: .gregorian)
        calendar.locale = state.language.locale
        return calendar
    }

    private func monthButton(_ number: Int, year: Int, selected: Bool) -> some View {
        let name = pickerCalendar.standaloneMonthSymbols[number - 1]
        return Button {
            select(year, number)
            close()
        } label: {
            Text(String(name.prefix(3)))
                .line(.xs, .medium)
                .foregroundStyle(selected ? .white : Look.foreground)
                .frame(maxWidth: .infinity, minHeight: 36)
                .background(selected ? Look.primaryStrong : hovered == number ? Look.background : .clear,
                            in: .rect(cornerRadius: 12))
                .contentShape(.rect)
                .focusMark(color: Look.focusRing)
        }
        .buttonStyle(Bare())
        .focused($focused, equals: number)
        .onHover { hovered = $0 ? number : nil }
        .accessibilityLabel(name)
        .accessibilityIdentifier("calendar-month-\(number)")
        .accessibilityAddTraits(selected ? .isSelected : [])
    }

    private func select(_ year: Int, _ month: Int) {
        if let date = pickerCalendar.date(from: DateComponents(year: year, month: month, day: 1)) {
            state.date = date
        }
    }
}

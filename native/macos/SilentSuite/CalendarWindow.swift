// SPDX-License-Identifier: AGPL-3.0-only
import SwiftUI

/// The window of an account: the sidebar, the bar, and the page under it.
struct CalendarWindow: View {
    @Environment(\.colorScheme) private var scheme
    let model: AppModel
    @Bindable var state: WindowState
    @State private var layers = Layers()
    @FocusState private var skipFocused: Bool
    @FocusState private var contentFocused: Bool

    var body: some View {
        let editingInPlace = state.editingInPlace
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
                .disabled(editingInPlace)
                .allowsHitTesting(!editingInPlace)
            VStack(spacing: 0) {
                PageBar(model: model, state: state)
                    .focusSection()
                    .disabled(editingInPlace)
                if !editingInPlace { AccessBar(model: model, state: state) }
                PageTools(model: model, state: state, contentFocused: $contentFocused)
                    .disabled(state.editingTaskRow)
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
        }
        .background(ScrollBars(page: state.area))
        .layered(layers)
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
        .sheet(item: $state.sheetEditor) { target in editor(target) }
        .sheet(isPresented: $state.isSigningInAgain) {
            SignInView(client: model.client, session: model.session, editing: state.editingTaskRow || model.preferences.value?.unsent == true,
                       isCovered: state.isAskingToQuit) {
                state.isSigningInAgain = false
            }
        }
    }

    private struct GridRequest: Equatable {
        let days: [Date]
        let zone: String
    }

    private func skipToContent() {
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
            .overlay { RoundedRectangle(cornerRadius: 8).strokeBorder(GridLook.frame(scheme)).allowsHitTesting(false) }
            .padding(.horizontal, Look.Layout.contentPadding)
            .padding(.bottom, Look.Layout.contentPadding)
        case .tasks: TasksView(model: model, state: state)
        case .contacts: ContactsView(model: model, state: state)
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
                    .id(model.session)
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
    @State private var width: CGFloat = 1040

    // A 768-point window leaves 680 points with the sidebar collapsed, 496 with it open.
    private var inlineDate: Bool { width >= (state.mode == .agenda ? 720 : 620) }
    private var wrapWeek: Bool { state.mode == .week && inlineDate && width < 760 }

    var body: some View {
        if let new = state.area.newTitle {
            VStack(spacing: 12) {
                HStack(spacing: 8) {
                    if state.area == .calendar {
                        steps.fixedSize()
                        if inlineDate { dateLabel }
                    } else {
                        Text(state.language.text(state.area.title))
                            .line(.lg, .semibold)
                            .foregroundStyle(Look.foreground)
                            .accessibilityAddTraits(.isHeader)
                            .accessibilityIdentifier("page-title")
                    }
                    Spacer(minLength: 0)
                    if state.area == .calendar {
                        // View > Agenda and Command-3 stay available from both grid modes.
                        let modes = state.mode == .agenda ? CalendarMode.allCases : [.week, .month]
                        Segments(choices: modes.map { Choice(value: $0, title: state.language.text($0.title)) }, selection: $state.mode)
                            .fixedSize()
                    }
                    if state.area != .calendar || model.canCreate {
                        Button { state.createNew() } label: {
                            HStack(spacing: 6) {
                                Icon(.plus, 16)
                                if state.area == .tasks { Text("New task") }
                                else if state.area != .calendar { Text(new) }
                                else if width >= 880 { Text("New event") }
                            }
                        }
                        .buttonStyle(WebButton(kind: .main, isSmall: true))
                        .accessibilityLabel(Text(new))
                        .disabled(!state.canCreateNew(model))
                        .fixedSize()
                    }
                }
                if state.area == .tasks {
                    TaskTools(model: model, state: state)
                } else if state.area != .calendar {
                    SearchField(text: $state.search, requests: state.searchRequests)
                } else {
                    if !inlineDate {
                        HStack(spacing: 8) {
                            dateLabel
                            Spacer(minLength: 0)
                        }
                    }
                    VStack(alignment: .leading, spacing: 8) {
                        SearchField(text: $state.search, requests: state.searchRequests, prompt: "Search events...")
                            .disabled(model.isLocked)
                        let query = state.search.trimmingCharacters(in: .whitespacesAndNewlines)
                        if !query.isEmpty && !model.isLocked && !model.failed {
                            EventResults(model: model, state: state, query: query)
                                .id(query)
                        }
                    }
                    .frame(maxWidth: 448, alignment: .leading)
                    .padding(.horizontal, 4)
                    .frame(maxWidth: .infinity, alignment: .leading)
                }
            }
            .onGeometryChange(for: CGFloat.self, of: \.size.width) { width = $0 }
            .padding(.horizontal, Look.Layout.contentPadding)
            .padding(.top, Look.Layout.contentPadding)
            .padding(.bottom, 12)
        }
    }

    @ViewBuilder private var dateLabel: some View {
        Text(state.title)
            // A week crossing New Year can need both years and a third line.
            .lineLimit(wrapWeek ? nil : 1)
            .paragraph(.lg, .semibold)
            .frame(width: wrapWeek ? 142 : nil, alignment: .leading)
            .frame(minHeight: TextSize.lg.height * (wrapWeek ? 2 : 1), alignment: .leading)
            .foregroundStyle(Look.foreground)
            .accessibilityAddTraits(.isHeader)
            .accessibilityIdentifier("page-title")
            .help(state.title)
            .layoutPriority(1)
        if state.mode == .week {
            Text("Week \(state.weekNumber)")
                .lineLimit(wrapWeek ? 2 : 1)
                .paragraph(.xs, .medium)
                .frame(width: wrapWeek ? 36 : nil)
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
                .buttonStyle(WebButton(isSmall: true, radius: Look.Radius.md))
            IconButton(icon: .chevronLeft, name: "Previous", kind: .quiet, size: 20) { state.move(by: -1) }
            IconButton(icon: .chevronRight, name: "Next", kind: .quiet, size: 20) { state.move(by: 1) }
        }
    }
}

/// Why the whole account cannot be changed, if it cannot, and changes that wait.
private struct AccessBar: View {
    let model: AppModel
    let state: WindowState

    var body: some View {
        VStack(spacing: 0) {
            access
            if !model.waiting.isEmpty && !model.isLocked {
                bar(.cloudOff) {
                    let titles = model.waiting.map(\.title).filter { !$0.isEmpty }
                    Group {
                        if titles.isEmpty {
                            Text("Changes not confirmed by the server: \(model.waiting.count)")
                        } else {
                            Text("Not confirmed by the server: \(titles.formatted())")
                        }
                    }
                    Spacer()
                    Button("Check Again") { Task { await state.checkAgain(model) } }
                        .disabled(state.isChecking)
                }
            }
        }
    }

    @ViewBuilder private var access: some View {
        switch model.session {
        case .signedIn(_, _, _, .readOnly, _):
            bar(.lock) { Text("This account is read-only.") }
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

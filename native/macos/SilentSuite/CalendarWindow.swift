// SPDX-License-Identifier: AGPL-3.0-only
import SwiftUI

/// The window of an account: the sidebar, the bar, and the page under it.
struct CalendarWindow: View {
    let model: AppModel
    @Bindable var state: WindowState
    @State private var layers = Layers()
    @FocusState private var skipFocused: Bool
    @FocusState private var contentFocused: Bool

    var body: some View {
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
            Sidebar(model: model, state: state)
                .focusSection()
            VStack(spacing: 0) {
                PageBar(model: model, state: state)
                    .focusSection()
                AccessBar(model: model, state: state)
                PageTools(model: model, state: state, contentFocused: $contentFocused)
                page
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
                    .overlay {
                        if model.isLocked {
                            EmptyPage(.wifiOff, "No Connection", "Connect to the internet to see your data.") {
                                Button("Try Again") { Task { try? await model.client.syncNow() } }
                            }
                        } else if hasFailed {
                            EmptyPage(.triangleAlert, "Could Not Load Your Data")
                        }
                    }
            }
        }
        .background(ScrollBars(page: state.area))
        .layered(layers)
        .navigationTitle("\(String(localized: state.area.title)) | \(AppInfo.name)")
        .task(id: state.sixWeeks) { await model.show(state.sixWeeks) }
        .onReceive(NotificationCenter.default.publisher(for: .NSCalendarDayChanged).receive(on: RunLoop.main)) { _ in
            state.today = Clock.now
        }
        .sheet(item: $state.editor) { target in editor(target) }
        .sheet(isPresented: $state.isSigningInAgain) {
            SignInView(client: model.client, session: model.session, isCovered: state.isAskingToQuit) {
                state.isSigningInAgain = false
            }
        }
    }

    private func skipToContent() {
        switch state.area {
        case .tasks, .contacts: state.searchRequests += 1
        default: contentFocused = true
        }
    }

    @ViewBuilder private var page: some View {
        switch state.area {
        case .calendar:
            switch state.mode {
            case .month: MonthView(model: model, state: state)
            case .week: WeekView(model: model, state: state)
            case .agenda: AgendaView(model: model, state: state)
            }
        case .tasks: TasksView(model: model, state: state)
        case .contacts: ContactsView(model: model, state: state)
        case .notes, .admin:
            EmptyPage(state.area.icon, "Not available yet", "Use the web app for this.")
                .focusable()
                .focused($contentFocused)
                .focusMark(focused: contentFocused, gap: -4)
        case .settings:
            EmptyPage(state.area.icon, "Not available yet", "Use the web app for this.") {
                SettingsLink { Text("Reminders") }.focused($contentFocused)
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
        case .new, .existing: EventEditor(model: model, state: state, target: target)
        case .newTask, .task: TaskEditor(model: model, state: state, target: target)
        case .newContact, .contact: ContactEditor(model: model, state: state, target: target)
        case .kept(let change, _):
            switch change.content {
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

    var body: some View {
        if let new = state.area.newTitle {
            VStack(spacing: 12) {
                HStack(spacing: 8) {
                    if state.area == .calendar { steps }
                    Text(state.area == .calendar ? state.title : String(localized: state.area.title))
                        .line(.lg, .semibold)
                        .foregroundStyle(Look.foreground)
                        .accessibilityAddTraits(.isHeader)
                        .accessibilityIdentifier("page-title")
                    Spacer(minLength: 8)
                    if state.area == .calendar {
                        Segments(choices: CalendarMode.allCases.map { Choice(value: $0, title: $0.title) },
                                 selection: $state.mode)
                    }
                    Button { state.createNew() } label: {
                        HStack(spacing: 6) {
                            Icon(.plus, 16)
                            Text(new)
                        }
                    }
                    .buttonStyle(WebButton(kind: .main, isSmall: true))
                    .accessibilityLabel(Text(new))
                    .disabled(!state.canCreateNew(model))
                }
                if state.area != .calendar { SearchField(text: $state.search, requests: state.searchRequests) }
            }
            .padding(.horizontal, Look.Layout.contentPadding)
            .padding(.top, Look.Layout.contentPadding)
            .padding(.bottom, 12)
        }
    }

    private var steps: some View {
        HStack(spacing: 8) {
            Button("Today") { state.date = Clock.now }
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

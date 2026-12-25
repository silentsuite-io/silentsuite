// SPDX-License-Identifier: AGPL-3.0-only
import SwiftUI

struct CalendarWindow: View {
    let model: AppModel
    @Bindable var state: WindowState
    @State private var selectedCollection: String?

    var body: some View {
        NavigationSplitView {
            // Two lists: the arrow keys change the area in the first, and would do so on their way to the
            // checkboxes. Without a list here the Tab key does not get out of the sidebar.
            VStack(spacing: 0) {
                List(selection: Binding<WindowArea?>(get: { state.area },
                                                     set: { if let area = $0 { state.area = area } })) {
                    ForEach(WindowArea.allCases, id: \.self) { area in
                        Label { Text(area.title) } icon: { Image(systemName: area.symbol) }
                            .tag(area)
                    }
                }
                .scrollDisabled(true)
                // Three rows of the largest size that System Settings offers.
                .frame(height: 116)
                List(collections, selection: $selectedCollection, rowContent: collectionToggle)
                    .accessibilityLabel(Text(state.area.collectionsTitle))
                    .onKeyPress(.space) {
                        guard let id = selectedCollection, collections.contains(where: { $0.id == id }) else {
                            return .ignored
                        }
                        isShown(id).wrappedValue.toggle()
                        return .handled
                    }
            }
            .navigationSplitViewColumnWidth(min: 160, ideal: 200)
        } detail: {
            Group {
                switch state.area {
                case .calendar:
                    Group {
                        switch state.mode {
                        case .month: MonthView(model: model, state: state)
                        case .week: WeekView(model: model, state: state)
                        case .agenda: AgendaView(model: model, state: state)
                        }
                    }
                    .navigationTitle(state.title)
                case .tasks:
                    TasksView(model: model, state: state)
                        .navigationTitle(Text(WindowArea.tasks.title))
                case .contacts:
                    ContactsView(model: model, state: state)
                        .navigationTitle(Text(WindowArea.contacts.title))
                }
            }
            .overlay {
                if model.isLocked {
                    ContentUnavailableView {
                        Label("No Connection", systemImage: "wifi.slash")
                    } description: {
                        Text("Connect to the internet to see your data.")
                    } actions: {
                        Button("Try Again") { Task { try? await model.client.syncNow() } }
                    }
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
                    .background()
                } else if hasFailed {
                    ContentUnavailableView("Could Not Load Your Data", systemImage: "exclamationmark.triangle")
                        .frame(maxWidth: .infinity, maxHeight: .infinity)
                        .background()
                }
            }
            .safeAreaInset(edge: .top, spacing: 0) { AccessBar(model: model, state: state) }
            .toolbar { toolbar }
        }
        .task(id: state.days) { await model.show(state.days) }
        .onReceive(NotificationCenter.default.publisher(for: .NSCalendarDayChanged).receive(on: RunLoop.main)) { _ in
            state.today = .now
        }
        .sheet(item: $state.editor) { target in editor(target) }
        .sheet(isPresented: $state.isSigningInAgain) {
            SignInView(client: model.client, session: model.session, isCovered: state.isAskingToQuit) {
                state.isSigningInAgain = false
            }
        }
        .alert(
            "Sign out and delete changes?",
            isPresented: Binding(get: { state.changesLostBySignOut != nil },
                                 set: { if !$0 { state.changesLostBySignOut = nil } }),
            presenting: state.changesLostBySignOut
        ) { _ in
            Button("Sign Out", role: .destructive) {
                Task { await state.signOut(model.client, discardingChanges: true) }
            }
            Button("Cancel", role: .cancel) {}
        } message: { count in
            Text("Changes the server has not confirmed: \(count)")
        }
    }

    private var hasFailed: Bool {
        switch state.area {
        case .calendar: model.failed
        case .tasks: model.tasksFailed
        case .contacts: model.contactsFailed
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

    /// A calendar, a task list or an address book.
    private struct Collection: Identifiable {
        let id: String
        let name: String
        let color: String
        let canWrite: Bool
    }

    private var collections: [Collection] {
        switch state.area {
        case .calendar:
            model.calendars.map { Collection(id: $0.id, name: $0.name, color: $0.color, canWrite: $0.canWrite) }
        case .tasks:
            model.taskLists.map { Collection(id: $0.id, name: $0.name, color: $0.color, canWrite: $0.canWrite) }
        case .contacts:
            model.addressBooks.map { Collection(id: $0.id, name: $0.name, color: $0.color, canWrite: $0.canWrite) }
        }
    }

    private func collectionToggle(_ collection: Collection) -> some View {
        Toggle(isOn: isShown(collection.id)) {
            HStack {
                Label {
                    Text(collection.name)
                } icon: {
                    Image(systemName: "circle.fill").foregroundStyle(Color(hex: collection.color))
                }
                if !collection.canWrite {
                    Spacer()
                    Image(systemName: "lock")
                        .foregroundStyle(.secondary)
                        .help("Read-only")
                }
            }
        }
        .toggleStyle(.checkbox)
        .accessibilityLabel(collection.name)
        .accessibilityHint(collection.canWrite ? "" : String(localized: "Read-only"))
    }

    @ToolbarContentBuilder private var toolbar: some ToolbarContent {
        if state.area == .calendar {
            ToolbarItem(placement: .principal) {
                Picker("View", selection: $state.mode) {
                    ForEach(CalendarMode.allCases, id: \.self) { Text($0.title) }
                }
                .pickerStyle(.segmented)
            }
        }
        ToolbarItemGroup {
            SyncButton(model: model)
            Button { state.createNew() } label: {
                Label { Text(state.area.newTitle) } icon: { Image(systemName: "plus") }
            }
            .help(Text(state.area.newTitle))
            .disabled(!state.canCreateNew(model))
        }
        if state.area == .calendar {
            ToolbarItemGroup {
                Button("Previous", systemImage: "chevron.backward") { state.move(by: -1) }
                    .help("Previous")
                Button("Today") { state.date = .now }
                Button("Next", systemImage: "chevron.forward") { state.move(by: 1) }
                    .help("Next")
            }
        }
    }

    private func isShown(_ id: String) -> Binding<Bool> {
        Binding(
            get: { !state.hidden.contains(id) },
            set: { shown in
                if shown { state.hidden.remove(id) } else { state.hidden.insert(id) }
            }
        )
    }
}

private struct SyncButton: View {
    let model: AppModel

    var body: some View {
        Button { Task { try? await model.client.syncNow() } } label: {
            Label("Sync", systemImage: symbol)
        }
        .help(help)
        .accessibilityValue(help)
        .disabled(model.sync?.phase == .syncing)
    }

    private var symbol: String {
        switch model.sync?.phase {
        case .offline: "wifi.slash"
        case .failed: "exclamationmark.arrow.triangle.2.circlepath"
        case .idle, .syncing, nil: "arrow.triangle.2.circlepath"
        }
    }

    private var help: String {
        switch model.sync?.phase {
        case .syncing: String(localized: "Syncing")
        case .offline: String(localized: "Offline")
        case .failed: String(localized: "Sync failed")
        case .idle, nil:
            if let last = model.sync?.lastSynced {
                String(localized: "Synced \(last.formatted(date: .abbreviated, time: .shortened))")
            } else {
                String(localized: "Not synced yet")
            }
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
                bar {
                    let titles = model.waiting.map(\.title).filter { !$0.isEmpty }
                    Group {
                        if titles.isEmpty {
                            Text("Changes not confirmed by the server: \(model.waiting.count)")
                        } else {
                            Text("Not confirmed by the server: \(titles.formatted())")
                        }
                    }
                    .lineLimit(1)
                    Button("Check Again") { Task { await state.checkAgain(model) } }
                        .disabled(state.isChecking)
                }
            }
        }
    }

    @ViewBuilder private var access: some View {
        switch model.session {
        case .signedIn(_, _, _, .readOnly, _):
            bar { Text("This account is read-only.") }
        // The core asks the hosted service before it syncs, so the answer is there when it is done.
        case .signedIn(_, _, _, .unconfirmed, _)
            where !model.isLocked && model.sync.map({ $0.phase != .syncing }) ?? false:
            bar { Text("This account is not confirmed yet. Changes are off.") }
        case .ended:
            bar {
                Text("Your session has ended.")
                Button("Sign In") { state.isSigningInAgain = true }
            }
        default:
            EmptyView()
        }
    }

    private func bar(@ViewBuilder _ content: () -> some View) -> some View {
        HStack(content: content)
            .frame(maxWidth: .infinity)
            .padding(8)
            .background(.bar)
    }
}

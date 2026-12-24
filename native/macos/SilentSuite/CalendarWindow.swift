// SPDX-License-Identifier: AGPL-3.0-only
import SwiftUI

struct CalendarWindow: View {
    let model: AppModel
    @Bindable var state: WindowState

    var body: some View {
        NavigationSplitView {
            List(model.calendars, id: \.id) { calendar in
                Toggle(isOn: isShown(calendar.id)) {
                    HStack {
                        Label {
                            Text(calendar.name)
                        } icon: {
                            Image(systemName: "circle.fill").foregroundStyle(Color(hex: calendar.color))
                        }
                        if !calendar.canWrite {
                            Spacer()
                            Image(systemName: "lock")
                                .foregroundStyle(.secondary)
                                .help("Read-only")
                        }
                    }
                }
                .toggleStyle(.checkbox)
                .accessibilityLabel(calendar.name)
                .accessibilityHint(calendar.canWrite ? "" : String(localized: "Read-only"))
            }
            .navigationSplitViewColumnWidth(min: 160, ideal: 200)
        } detail: {
            Group {
                switch state.mode {
                case .month: MonthView(model: model, state: state)
                case .week: WeekView(model: model, state: state)
                case .agenda: AgendaView(model: model, state: state)
                }
            }
            .overlay {
                if model.failed {
                    ContentUnavailableView("Could Not Load the Calendar", systemImage: "exclamationmark.triangle")
                        .background()
                }
            }
            .safeAreaInset(edge: .top, spacing: 0) { AccessBar(model: model, state: state) }
            .navigationTitle(state.title)
            .toolbar { toolbar }
        }
        .task(id: state.days) { await model.show(state.days) }
        .onReceive(NotificationCenter.default.publisher(for: .NSCalendarDayChanged).receive(on: RunLoop.main)) { _ in
            state.today = .now
        }
        .sheet(item: $state.editor) { target in
            EventEditor(model: model, target: target)
        }
        .sheet(isPresented: $state.isSigningInAgain) {
            SignInView(client: model.client, session: model.session) { state.isSigningInAgain = false }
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
        .alert(
            "“\(state.notSaved ?? "")” was not saved",
            isPresented: Binding(get: { state.notSaved != nil }, set: { if !$0 { state.notSaved = nil } })
        ) {
            Button("OK") {}
        } message: {
            Text("The server refused the change, or the event was changed elsewhere.")
        }
    }

    @ToolbarContentBuilder private var toolbar: some ToolbarContent {
        ToolbarItem(placement: .principal) {
            Picker("View", selection: $state.mode) {
                ForEach(CalendarMode.allCases, id: \.self) { Text($0.title) }
            }
            .pickerStyle(.segmented)
        }
        ToolbarItemGroup {
            SyncButton(model: model)
            Button("New Event", systemImage: "plus") { state.editor = .new(state.dayForNewEvent) }
                .help("New Event")
                .disabled(!model.canCreate)
            Button("Previous", systemImage: "chevron.backward") { state.move(by: -1) }
                .help("Previous")
            Button("Today") { state.date = .now }
            Button("Next", systemImage: "chevron.forward") { state.move(by: 1) }
                .help("Next")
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

/// Why the whole account cannot be changed, if it cannot, and changes that got no answer.
private struct AccessBar: View {
    let model: AppModel
    let state: WindowState

    var body: some View {
        VStack(spacing: 0) {
            access
            if !model.unconfirmed.isEmpty {
                bar {
                    Text("Not confirmed by the server: \(model.unconfirmed.map(\.title).formatted())")
                        .lineLimit(1)
                    Button("Check Again") {
                        Task { await state.checkAgain(model.unconfirmed, model.client) }
                    }
                }
            }
        }
    }

    @ViewBuilder private var access: some View {
        switch model.session {
        case .signedIn(_, _, _, .readOnly):
            bar { Text("This account is read-only.") }
        case .signedIn(_, _, _, .unconfirmed):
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

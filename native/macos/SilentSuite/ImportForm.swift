// SPDX-License-Identifier: AGPL-3.0-only
import SwiftUI
import UniformTypeIdentifiers

// Let UI tests act between two real server batches, even on a fast loopback connection.
func yieldImportBatch(changed: Bool) async {
    if changed && CommandLine.arguments.contains("--slow-import-batches") {
        try? await Task.sleep(for: .seconds(10))
    }
    await Task.yield()
}

extension WindowArea {
    @MainActor func importLists(_ client: CoreClient) async throws -> [ItemList] {
        switch self {
        case .calendar: try await client.calendars().filter { $0.provider == nil }.map {
            ItemList(id: $0.id, name: $0.name, color: $0.color, canWrite: $0.canWrite)
        }
        case .tasks: try await client.taskLists()
        case .contacts: try await client.addressBooks()
        case .notes: try await client.notebooks()
        default: []
        }
    }
}

struct ImportSelection: Identifiable {
    let id: UUID
    let account: AppModel.Account
    let scope: AccountPreferences
    let kind: ListKind
    let destination: ItemList
    let urls: [URL]
    let extensions: [String]
    let restore: Bool
    let first: FirstImport?
    let completed: (@MainActor () -> Void)?
}

struct ImportForm: View {
    let model: AppModel
    let state: WindowState
    let account: AppModel.Account

    var first: FirstImport? = nil
    var guided: WindowArea? = nil
    var completed: (@MainActor () -> Void)? = nil

    private final class Owner { weak var window: NSWindow? }
    @State private var owner = Owner()
    @State private var panel: NSOpenPanel?
    @State private var managed: [ManagedList] = []
    @State private var lists: [WindowArea: [ItemList]] = [:]
    @State private var chosen: [WindowArea: String] = [:]
    @State private var restore = false
    @State private var loading = true
    @State private var problem = false

    private var areas: [WindowArea] {
        if first != nil { return [.calendar, .contacts, .tasks] }
        if let guided { return [guided] }
        return model.listChoices.markdownImport ? [.calendar, .tasks, .contacts, .notes] : [.calendar, .tasks, .contacts]
    }

    private struct Request: Equatable {
        let generation: Int
        let areas: [WindowArea]
        let available: Bool
    }

    private var onPage: Bool {
        if let first { return state.firstImport === first && first.owns(model) }
        return state.firstImport == nil && state.area == .settings && state.settingsTopic == .import
    }

    private var canContinue: Bool {
        first == nil ? model.canContinueImport : model.canContinueFileImport
    }

    private var available: Bool {
        model.account == account && canContinue && model.sync?.phase == .idle &&
            !model.listChoices.savingMarkdown && onPage
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 20) {
            if !available {
                Text(reason).paragraph(.sm).accessibilityIdentifier("import-unavailable")
            } else if loading {
                ProgressView("Checking lists…")
            } else {
                if problem {
                    Text("Some lists couldn’t be checked. Sync and try again.").paragraph(.sm)
                    Button("Check lists again") { Task { await load() } }.buttonStyle(WebButton())
                }
                if first == nil && guided == nil && !managed.isEmpty {
                    ImportedData(rows: managed, waiting: model.sync?.waitingChanges != 0) { row, deleting in
                        guard available, !state.isAskingToQuit, model.importID == nil,
                              model.sync?.waitingChanges == 0 else { return }
                        let confirmation = ListConfirmation(row: row, deleting: deleting, account: account,
                                                            scope: model.preferences)
                        model.importID = confirmation.id
                        state.listConfirmation = confirmation
                    }
                }
                ForEach(areas, id: \.self) { area in
                    if guided == nil && area != .calendar { Divider() }
                    section(area)
                }
                VStack(alignment: .leading, spacing: 4) {
                    if first != nil {
                        Text("Up to 10,000 files, 64 MB total.").paragraph(.xs)
                    } else {
                        Text("Choose up to 10,000 files, 64 MB total. Only writable lists on this server can receive imports.")
                            .paragraph(.xs)
                    }
                    if first == nil && guided == nil && !model.listChoices.markdownImport {
                        Text("To import Markdown notes, turn on Import Markdown notes in Settings › Experimental.")
                            .paragraph(.xs)
                    }
                }
                .foregroundStyle(Look.muted)
            }
        }
        .background(WindowReader { owner.window = $0 })
        .task(id: Request(generation: model.listGeneration, areas: areas,
                          available: available && model.importID == nil)) {
            // Freeze the chosen destination from opening the file panel until
            // the review closes. A sync can otherwise empty the lists mid-pick.
            if model.importID == nil { await load() }
        }
        .onDisappear { panel?.cancel(nil) }
    }

    private var reason: LocalizedStringResource {
        if model.hasEnded || model.isLocked { return "Sign in again to import files." }
        if case .signedIn(_, _, _, let access, let remembered) = model.session {
            if access != .readWrite { return "Import requires confirmed write access." }
            if !remembered { return "Choose Keep me signed in when signing in to import files." }
        }
        if model.sync?.copyState == .failed || model.listChoices.failed {
            return "Check encrypted storage on this Mac before importing files."
        }
        if model.sync?.phase == .syncing { return "Wait for sync to finish before importing files." }
        return "Connect to your server and sync before importing files."
    }

    private func section(_ area: WindowArea) -> some View {
        let (title, label, formats, limits): (String, String, [String], String) = switch area {
        case .calendar: ("Calendar Events", "Calendar", ["ics"], "ICS · 10 MB")
        case .tasks: ("Tasks", "Task list", ["ics", "csv"], "ICS or Todoist CSV · 10 MB")
        case .contacts: ("Contacts", "Address book", ["vcf"], "VCF · 50 MB")
        default: ("Notes", "Notebook", ["md"], "Markdown · 512 KB")
        }
        let heading = first == nil ? title : state.language.string(area.title)
        let pickerLabel = first == nil ? label : state.language.string(
            area == .calendar ? "Calendar" : area == .contacts ? "Address book" : "Task list")
        let rows = lists[area] ?? []
        let id = chosen[area] ?? ""
        let selected = rows.first { $0.id == id }
        return VStack(alignment: .leading, spacing: 10) {
            HStack(spacing: 8) {
                Icon(area.icon, 20).foregroundStyle(Look.primaryText)
                Text(verbatim: heading).line(.sm, .semibold).accessibilityAddTraits(.isHeader)
                Spacer()
                Text(verbatim: first != nil && area == .tasks ? "ICS · Todoist CSV · 10 MB" : limits).line(.xs).foregroundStyle(Look.muted)
            }
            if rows.isEmpty {
                Text("No writable destination. Create a list in the sidebar or sync again.")
                    .paragraph(.sm).foregroundStyle(Look.muted)
            } else {
                if first != nil && area == .calendar {
                    Text("Choose one or more .ics files. All events go into the selected calendar.")
                        .paragraph(.sm).foregroundStyle(Look.muted)
                }
                HStack(spacing: 12) {
                    Picker(pickerLabel, selection: Binding(get: { selected?.id ?? "" }, set: { chosen[area] = $0 })) {
                        if selected == nil { Text("Choose a destination").tag("") }
                        ForEach(rows, id: \.id) { row in Text(verbatim: row.name).tag(row.id) }
                    }
                    .controlSize(.large)
                    .accessibilityIdentifier("import-list-" + area.rawValue)
                    Button {
                        if let selected { Task { await choose(area, selected, formats) } }
                    } label: {
                        HStack(spacing: 8) { Icon(.upload, 16); Text("Choose files…") }
                    }
                    .buttonStyle(WebButton())
                    .disabled(selected == nil || model.importID != nil)
                    .accessibilityLabel(Text("Choose files for \(heading)"))
                    .accessibilityIdentifier("import-files-" + area.rawValue)
                }
                if area == .notes {
                    Toggle("Restore note titles and dates from SilentSuite export headers", isOn: $restore)
                        .accessibilityIdentifier("import-restore")
                    Text("Leave this off to keep the entire file as the note body. Only exact export headers can be restored.")
                        .paragraph(.xs).foregroundStyle(Look.muted)
                }
            }
        }
    }

    private func load() async {
        guard available else { lists = [:]; managed = []; return }
        loading = true
        var fetched: [WindowArea: [ItemList]] = [:]
        var checked: [ManagedList] = []
        var failed = false
        var permitted: Set<String> = []
        if first != nil {
            do { permitted = Set(try await model.client.importDestinations()) }
            catch { failed = true }
        }
        for area in areas {
            guard !Task.isCancelled, available else { return }
            do {
                let rows = try await area.importLists(model.client)
                if first != nil {
                    fetched[area] = rows.filter { $0.canWrite && permitted.contains($0.id) }
                    continue
                }
                for row in rows where row.canWrite || area != .notes {
                    guard !Task.isCancelled, available else { return }
                    // Connected calendars have no ordinary list controls.
                    let info: ListControls
                    do { info = try await model.client.listControls(id: row.id) }
                    catch CoreError.NotFound where area == .calendar && !row.canWrite { continue }
                    if area != .notes && info.deleteBlock != .generated && info.deleteBlock != .notLoaded {
                        checked.append(ManagedList(area: area, list: row, controls: info))
                    }
                    guard row.canWrite else { continue }
                    switch info.deleteBlock {
                    case .generated, .readOnly, .notLoaded, .unreadable: continue
                    default: fetched[area, default: []].append(row)
                    }
                }
            } catch { failed = true }
        }
        guard !Task.isCancelled, available else { return }
        lists = fetched
        managed = checked
        for area in areas where chosen[area] == nil {
            let preferred = model.listChoices.defaults[area]
            chosen[area] = fetched[area]?.first(where: { $0.id == preferred })?.id ?? fetched[area]?.first?.id
        }
        problem = failed
        loading = false
    }

    private func choose(_ area: WindowArea, _ destination: ItemList, _ formats: [String]) async {
        guard available, model.importID == nil, !state.isAskingToQuit,
              let kind = area.listKind, let window = owner.window else { return }
        let id = UUID()
        let scope = model.preferences
        let picker = NSOpenPanel()
        picker.allowsMultipleSelection = true
        picker.canChooseDirectories = false
        picker.resolvesAliases = false
        picker.allowedContentTypes = formats.compactMap { UTType(filenameExtension: $0) }
        picker.message = state.language.string("Choose local files to review before import.")
        model.importID = id
        panel = picker
        let answer = await picker.beginSheetModal(for: window)
        panel = nil
        guard model.importID == id else { return }
        guard answer == .OK, !picker.urls.isEmpty, scope === model.preferences,
              model.account == account, onPage else {
            model.importID = nil
            return
        }
        // Keep the selection through a sync. The preview checks the exact
        // destination again, and cannot start until sync is idle.
        guard canContinue, !model.listChoices.savingMarkdown,
              chosen[area] == destination.id,
              model.sync?.phase == .syncing || lists[area]?.contains(where: { $0.id == destination.id }) == true else {
            model.importID = nil
            await NSAlert.say("Couldn’t check the destination.", "Wait for sync to finish and choose the files again.")
            return
        }
        state.importSelection = ImportSelection(id: id, account: account, scope: scope, kind: kind,
                                                destination: destination, urls: picker.urls, extensions: formats,
                                                restore: area == .notes && restore, first: first, completed: completed)
    }
}

// SPDX-License-Identifier: AGPL-3.0-only
import SwiftUI

struct ExportForm: View {
    let model: AppModel
    let account: AppModel.Account
    private let areas: [WindowArea] = [.calendar, .tasks, .contacts, .notes]

    private struct Source: Identifiable {
        let id: String
        let name: String
        let count: Int
    }

    @State private var sources: [WindowArea: [Source]] = [:]
    @State private var selections: [WindowArea: String] = [:]
    @State private var loading = true
    @State private var request: [WindowArea] = []
    @State private var progress = ""
    @State private var result = ""
    @State private var panel: NSSavePanel?
    // The main window can change while the archive is being prepared.
    private final class Owner { weak var window: NSWindow? }
    @State private var owner = Owner()

    private var current: Bool {
        !Task.isCancelled && model.account == account && !model.isLocked && !model.hasEnded
    }

    private var hasData: Bool {
        sources[.notes]?.isEmpty == false || sources.values.joined().contains { $0.count > 0 }
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 20) {
            if loading { ProgressView("Checking lists…") }
            if !loading && (model.sync?.waitingChanges ?? 0) > 0 {
                Text("Some changes are waiting to sync. Sync affected lists before exporting.").paragraph(.xs)
            }
            if !result.isEmpty {
                Text(verbatim: result).paragraph(.sm).accessibilityIdentifier("export-result")
            }
            if !progress.isEmpty { Text(verbatim: progress).line(.sm) }
            ForEach(areas, id: \.self) { area in
                if let lists = sources[area] {
                    section(area, lists)
                } else if !loading {
                    Text("\(Text(area.title)) didn’t finish loading. Sync again before exporting.").paragraph(.sm)
                }
            }
            Divider()
            Button { request = areas } label: {
                HStack { Icon(.download, 16); Text("Export All Data (.zip)") }.frame(maxWidth: .infinity)
            }
            .buttonStyle(WebButton())
            .disabled(loading || sources.count != areas.count || !hasData)
            Text("Includes calendars, task lists, address books and notes. Exports are unencrypted. Choose a safe location.")
                .paragraph(.xs).foregroundStyle(Look.muted)
        }
        .background(WindowReader { owner.window = $0 })
        .disabled(!request.isEmpty)
        .task(id: model.listGeneration) { await load() }
        .task(id: request) {
            if !request.isEmpty { await save(request) }
        }
        .onDisappear { panel?.cancel(nil) }
    }

    private func section(_ area: WindowArea, _ lists: [Source]) -> some View {
        let labels: (String, String, String, String) = switch area {
        case .calendar: ("Calendar", "All calendars", "Calendar", "events")
        case .tasks: ("Task list", "All task lists", "Tasks", "tasks")
        case .contacts: ("Address book", "All address books", "Contacts", "contacts")
        default: ("Notebook", "All notebooks", "Notes", "notes")
        }
        let selected = selections[area] ?? ""
        // Keep a removed selection disabled instead of expanding it to every list.
        let matching = lists.filter { selected.isEmpty || $0.id == selected }
        let count = matching.reduce(0) { $0 + $1.count }
        return VStack(alignment: .leading, spacing: 8) {
            Text(verbatim: labels.0).line(.sm, .medium)
            Picker(labels.0, selection: Binding(get: { selected }, set: { selections[area] = $0 })) {
                Text(verbatim: labels.1).tag("")
                ForEach(lists) { list in Text(verbatim: list.name).tag(list.id) }
            }
            .labelsHidden()
            .controlSize(.large)
            .frame(height: 33)
            .frame(maxWidth: 320)
            .accessibilityIdentifier("export-list-" + area.rawValue)
            Button { request = [area] } label: {
                HStack {
                    Icon(.download, 16)
                    Text("Export \(labels.2) (\(count) \(labels.3))")
                }.frame(maxWidth: .infinity)
            }
            .buttonStyle(WebButton(kind: .main))
            .accessibilityIdentifier("export-" + area.rawValue)
            .disabled(loading || (area == .notes ? matching.isEmpty : count == 0))
            if area == .notes {
                Text("ZIP with one folder per notebook and one Markdown file per note. Requires a connection. Counts are estimates.")
                    .paragraph(.xs).foregroundStyle(Look.muted)
            }
        }
    }

    private func load() async {
        loading = true
        for area in areas {
            guard current else { return }
            do {
                let rows: [(String, String)] = switch area {
                case .calendar: try await model.client.calendars().map { ($0.id, $0.name) }
                case .tasks: try await model.client.taskLists().map { ($0.id, $0.name) }
                case .contacts: try await model.client.addressBooks().map { ($0.id, $0.name) }
                default: try await model.client.notebooks().map { ($0.id, $0.name) }
                }
                var lists: [Source] = []
                for (id, name) in rows {
                    guard current else { return }
                    let info = try await model.client.listControls(id: id)
                    guard info.deleteBlock != .notLoaded else { throw CocoaError(.fileReadUnknown) }
                    lists.append(Source(id: id, name: name, count: Int(info.count)))
                }
                guard current else { return }
                sources[area] = lists
            } catch {
                guard current else { return }
                sources[area] = nil
            }
        }
        loading = false
    }

    private func save(_ requested: [WindowArea]) async {
        defer { request = []; progress = ""; panel = nil }
        guard current else { return }
        result = ""
        let all = requested.count > 1
        let zip = all || requested == [.notes]
        do {
            var rootFiles: [ExportFile] = []
            var notes: ExportData?
            var suggestedName = "silentsuite-export.zip"
            var included = 0, skipped = 0
            for (index, area) in requested.enumerated() {
                guard current, let kind = area.listKind else { return }
                progress = all ? "Preparing… \(index * 100 / requested.count)%" : "Preparing export…"
                let selected = selections[area] ?? ""
                let data = try await model.client.exportData(kind: kind, listId: all || selected.isEmpty ? nil : selected)
                guard current else { return }
                included += Int(data.count)
                skipped += Int(data.skipped)
                if !all { suggestedName = try ExportArchive.checkedName(data.suggestedName) }
                if area == .notes {
                    notes = data
                } else {
                    guard data.folders.isEmpty, data.files.count == 1, let file = data.files.first,
                          file.folder == nil else { throw CocoaError(.fileReadCorruptFile) }
                    rootFiles.append(file)
                }
            }
            guard included > 0 || notes?.folders.isEmpty == false else {
                result = "Nothing exported. \(skipped) items skipped."
                return
            }
            progress = zip ? "Preparing ZIP…" : "Preparing file…"
            let bytes: Data
            if let notes {
                bytes = try await ExportArchive.make(notes, alongside: rootFiles)
            } else {
                guard !zip, let file = rootFiles.first else { throw CocoaError(.fileReadCorruptFile) }
                bytes = Data(file.bytes)
            }
            guard current else { return }
            guard let window = owner.window else {
                result = "Could not open Save. Return to Export and try again."
                return
            }
            let picker = NSSavePanel()
            picker.nameFieldStringValue = suggestedName
            picker.message = "This file is unencrypted. Choose a safe location."
            picker.canCreateDirectories = true
            panel = picker
            // The system panel asks before replacing an existing file.
            let response = await picker.beginSheetModal(for: window)
            guard current, response == .OK, let url = picker.url, url.isFileURL else { return }
            try bytes.write(to: url, options: .atomic)
            if included == 0, skipped == 0, let notes {
                result = notes.folders.count == 1 ? "Exported one empty notebook." : "Exported \(notes.folders.count) empty notebooks."
            } else {
                result = "Exported \(included) items. \(skipped) skipped."
            }
        } catch CoreError.WaitingChanges {
            if current { result = "Some changes are waiting to sync. Sync before exporting." }
        } catch {
            if current { result = "Export failed. Check the connection and save location, sync, then try again." }
        }
    }
}

// SPDX-License-Identifier: AGPL-3.0-only
import AppKit
import SwiftUI

struct FreePlanChoices: View {
    let model: AppModel
    let state: WindowState
    let account: SettingsAccount
    private enum Control: Hashable {
        case list(String)
        case note(String)
    }

    @FocusState private var focused: Control?
    @State private var restoreFocus: Control?
    @State private var focusSnapshot: UUID?
    @Namespace private var choices
    @Environment(\.resetFocus) private var resetFocus

    private var language: AppLanguage { state.language }

    // A replacement snapshot can arrive while a sync or write still disables the controls.
    private var readyID: UUID? {
        guard let snapshot = account.choices, account.canChoose(snapshot, model, state) else { return nil }
        return snapshot.id
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            if let percent = account.details?.storagePercent {
                storage(percent)
            }
            if let snapshot = account.choices {
                let groups = self.groups(snapshot.lists.lists)
                if !groups.isEmpty {
                    Text(language.text("Choose which collections to use on Free. Your other collections stay available to read and export. Extra incoming shares are paused."))
                        .paragraph(.sm)
                    ForEach(groups) { group in
                        picker(group, snapshot)
                            .disabled(!canSelect(in: group, snapshot))
                    }
                    .disabled(!account.canChoose(snapshot, model, state))
                }
            }
            if let snapshot = account.choices, case .only(let id) = snapshot.access,
               snapshot.allows(.list(id)), model.planWaitMessage != nil, !account.readFailed {
                Text(language.text("Only the collection with pending changes can be selected until they sync."))
                    .paragraph(.sm).foregroundStyle(Look.muted)
                    .accessibilityIdentifier("free-plan-limited")
            } else if model.planWaitMessage != nil {
                Text(language.text("Free choices are paused until pending changes sync. Manage your plan or make space in the web app, then sync again."))
                    .paragraph(.sm).foregroundStyle(Look.muted)
                    .accessibilityIdentifier("free-plan-waiting")
            } else if !model.waiting.isEmpty {
                Text(language.text("Sync pending changes before changing your Free choices."))
                    .paragraph(.sm).foregroundStyle(Look.muted)
                    .accessibilityIdentifier("free-waiting")
            }
            if account.readFailed || account.writeFailed {
                Text(language.text("Couldn’t confirm your choices. Check your connection and try again."))
                    .paragraph(.sm).foregroundStyle(Look.dangerText)
                    .accessibilityIdentifier("free-error")
            }
            if busy && account.details?.storagePercent == nil {
                ProgressView().controlSize(.small)
                    .accessibilityLabel(Text(language.text("Check storage and collections")))
            } else if !busy && (account.details?.storagePercent == nil || account.readFailed || account.writeFailed) {
                Button(action: account.reload) {
                    Text(language.text("Check storage and collections")).underline().line(.sm)
                }
                .buttonStyle(Bare())
                .accessibilityIdentifier("free-refresh")
            }
            if let snapshot = account.choices, snapshot.access.allowsNotes,
               let notes = snapshot.notes, notes.notes.count > 10 {
                noteChoices(notes, snapshot)
                    .disabled(account.readFailed || !account.canChoose(snapshot, model, state))
            }
        }
        .focusScope(choices)
        .onChange(of: account.readFailed && !account.loading) { _, failed in
            if failed { restoreFocus = nil }
        }
        .task(id: readyID) {
            // The window is disabled during a write. Wait for the refreshed controls
            // and follow the same note even if sync has reordered the list.
            guard let target = restoreFocus, let snapshot = account.choices, snapshot.id == readyID else { return }
            // One plan write notifies each collection separately. Coalesce successive
            // snapshots so an intermediate reload cannot disable the restored responder.
            do { try await Task.sleep(for: .milliseconds(200)) } catch { return }
            guard !Task.isCancelled, restoreFocus == target, snapshot.id == readyID else { return }
            if case .list(let groupID) = target {
                guard let group = groups(snapshot.lists.lists).first(where: { $0.id == groupID }),
                      canSelect(in: group, snapshot) else { restoreFocus = nil; return }
                focusSnapshot = snapshot.id
                return
            }
            guard case .note(let id) = target else { return }
            // AppKit resigned the disabled control. Request a fresh transition.
            if focused == target { focused = nil }
            await KeyUse.afterViewUpdate()
            guard !Task.isCancelled, restoreFocus == target else { return }
            guard snapshot.id == readyID else { return }
            defer {
                if !Task.isCancelled, restoreFocus == target {
                    restoreFocus = nil
                }
            }
            guard snapshot.access.allowsNotes, !account.readFailed, let rows = snapshot.notes?.notes, rows.count > 10,
                  let row = rows.first(where: { $0.id == id }),
                  row.selected || rows.count(where: \.selected) < 10 else { return }
            resetFocus(in: choices)
            await KeyUse.afterViewUpdate()
            guard !Task.isCancelled, snapshot.id == readyID, restoreFocus == target else { return }
            if focused != target { focused = target }
        }
    }

    private func choose(_ change: SettingsAccount.Change, from snapshot: SettingsAccount.Choices, control: Control) {
        guard account.choose(change, from: snapshot, model: model, state: state) else { return }
        // A menu takes keyboard focus away from its picker before calling the setter.
        restoreFocus = control
        focused = nil
    }

    private var busy: Bool { account.loading || model.sync?.phase == .syncing }

    private func storage(_ percent: UInt32) -> some View {
        VStack(spacing: 8) {
            HStack {
                Text(language.text("Storage")).line(.sm).foregroundStyle(Look.muted)
                Spacer()
                if busy { ProgressView().controlSize(.small).accessibilityLabel(Text(language.text("Check storage and collections"))) }
                Text(verbatim: "\(percent)%").line(.sm, .semibold)
                    .accessibilityIdentifier("free-percent")
            }
            ProgressView(value: Double(percent), total: 100)
                .progressViewStyle(.linear)
                .accessibilityLabel(Text(language.text("Storage")))
                .frame(height: 8)
                .overlay {
                    GeometryReader { proxy in
                        Capsule().fill(Look.background)
                            .overlay(alignment: .leading) {
                                Capsule().fill(percent >= 80 ? Look.Shade.amber500 : Look.primaryText)
                                    .frame(width: proxy.size.width * CGFloat(percent) / 100)
                            }
                            .overlay { Capsule().strokeBorder(Look.border) }
                    }
                    .accessibilityHidden(true)
                }
        }
    }

    private struct ListGroup: Identifiable {
        let id: String
        let title: String
        let rows: [PlanList]
    }

    private func groups(_ lists: [PlanList]) -> [ListGroup] {
        let kinds: [(ListKind?, String, LocalizedStringResource)] = [
            (.event, "calendar", "Calendar"), (.contact, "contacts", "Address book"),
            (.task, "tasks", "Task list"), (.note, "notes", "Notebook"), (nil, "incoming", "Shared with you")
        ]
        return kinds.compactMap { kind, id, label in
            let rows = lists.filter { $0.ownedKind == kind }
            guard rows.count > 1 || rows.first?.selected == false else { return nil }
            return ListGroup(id: id, title: language.string(label), rows: rows)
        }
    }

    // Keep server order for paused shares. Even a generated fallback can collide with a real name.
    private func names(_ values: [String], fallback: String) -> [String] {
        var used = Set<String>()
        return values.enumerated().map { index, value in
            let trimmed = value.trimmingCharacters(in: .whitespacesAndNewlines)
            let base = trimmed.isEmpty ? "\(fallback) \(index + 1)" : trimmed
            var name = base
            var suffix = 2
            while !used.insert(name).inserted {
                name = "\(base) (\(suffix))"
                suffix += 1
            }
            return name
        }
    }

    private func canSelect(in group: ListGroup, _ snapshot: SettingsAccount.Choices) -> Bool {
        group.rows.contains { !$0.selected && snapshot.access.allowsList($0.id) }
    }

    private func picker(_ group: ListGroup, _ snapshot: SettingsAccount.Choices) -> some View {
        let labels = names(group.rows.map(\.name), fallback: group.title)
        let selected = group.rows.firstIndex(where: \.selected)
        let placeholder = language.string("Choose a collection")
        return VStack(alignment: .leading, spacing: 4) {
            Text(verbatim: group.title).line(.sm)
            FreeListPopup(ids: group.rows.map(\.id), labels: labels, placeholder: placeholder, selected: selected,
                          enabled: group.rows.map { snapshot.access.allowsList($0.id) },
                          restore: restoreFocus == .list(group.id) && focusSnapshot == snapshot.id && readyID == snapshot.id,
                          restored: { focused = .list(group.id); restoreFocus = nil }) { id in
                guard group.rows.contains(where: { $0.id == id && !$0.selected }) else { return }
                choose(.list(id), from: snapshot, control: .list(group.id))
            }
            .focused($focused, equals: .list(group.id))
            .frame(minWidth: 0, maxWidth: .infinity, minHeight: 40)
            .contentShape(.rect)
            .overlay {
                HStack {
                    Text(verbatim: selected.map { labels[$0] } ?? placeholder).line(.sm)
                    Spacer()
                    Icon(.chevronDown, 16)
                }
                .padding(.horizontal, 10)
                .frame(height: 40)
                .panel(Look.background, radius: 6)
                .allowsHitTesting(false)
                .accessibilityHidden(true)
            }
            .focusMark(focused: focused == .list(group.id))
            .accessibilityLabel(Text(verbatim: group.title))
            .accessibilityIdentifier("free-list-" + group.id)
        }
    }

    private func noteChoices(_ notes: FreeNotes, _ snapshot: SettingsAccount.Choices) -> some View {
        let selected = notes.notes.filter(\.selected).map(\.id)
        let titles = names(notes.notes.map(\.title), fallback: language.string("Untitled"))
        return VStack(alignment: .leading, spacing: 0) {
            Text(language.text("Choose up to 10 notes to edit on Free. The rest stay readable."))
                .paragraph(.sm).accessibilityAddTraits(.isHeader)
            Text(language.text("This choice doesn’t enable editing hosted notes on this Mac."))
                .paragraph(.xs).foregroundStyle(Look.muted)
            ScrollView {
                VStack(spacing: 0) {
                    ForEach(Array(notes.notes.enumerated()), id: \.element.id) { index, note in
                        Toggle(isOn: Binding(get: { note.selected }, set: { on in
                            guard on != note.selected, !on || selected.count < 10 else { return }
                            let ids = on ? selected + [note.id] : selected.filter { $0 != note.id }
                            choose(.notes(ids), from: snapshot, control: .note(note.id))
                        })) {
                            Text(verbatim: titles[index]).line(.sm)
                                .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
                        }
                        .toggleStyle(WebCheckbox())
                        .focused($focused, equals: .note(note.id))
                        .prefersDefaultFocus(restoreFocus == .note(note.id), in: choices)
                        .accessibilityIdentifier("free-note-\(index)")
                        .disabled(!note.selected && selected.count >= 10)
                    }
                }
                .padding(.horizontal, 4)
            }
            .frame(height: 240)
        }
    }
}

// SwiftUI's menu picker can move focus to the first checkbox after a write.
// Let AppKit return focus to the current popup when it is enabled again.
private struct FreeListPopup: NSViewRepresentable {
    let ids: [String]
    let labels: [String]
    let placeholder: String
    let selected: Int?
    let enabled: [Bool]
    let restore: Bool
    let restored: @MainActor () -> Void
    let choose: @MainActor (String) -> Void

    @MainActor final class Coordinator: NSObject {
        var restoring = false
        var action: (@MainActor (String) -> Void)?

        @objc func changed(_ sender: NSPopUpButton) {
            guard sender.isEnabled, let id = sender.selectedItem?.representedObject as? String else { return }
            action?(id)
        }
    }

    func makeCoordinator() -> Coordinator { Coordinator() }

    func makeNSView(context: Context) -> NSPopUpButton {
        let button = NSPopUpButton(frame: .zero, pullsDown: false)
        button.controlSize = .large
        button.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
        button.menu?.autoenablesItems = false
        button.target = context.coordinator
        button.action = #selector(Coordinator.changed(_:))
        return button
    }

    func updateNSView(_ button: NSPopUpButton, context: Context) {
        context.coordinator.action = choose
        let titles = [placeholder] + labels
        if button.itemTitles != titles {
            button.removeAllItems()
            for title in titles {
                button.menu?.addItem(NSMenuItem(title: title, action: nil, keyEquivalent: ""))
            }
        }
        button.item(at: 0)?.isEnabled = false
        for index in enabled.indices {
            button.item(at: index + 1)?.representedObject = ids[index]
            button.item(at: index + 1)?.isEnabled = enabled[index]
        }
        let index = selected.map { $0 + 1 } ?? 0
        if button.indexOfSelectedItem != index { button.selectItem(at: index) }
        button.isEnabled = context.environment.isEnabled
        // Restore the mounted control only once AppKit has enabled it.
        // SwiftUI can replace the original menu sender during a refresh.
        let coordinator = context.coordinator
        guard restore && button.isEnabled else {
            coordinator.restoring = false
            return
        }
        guard !coordinator.restoring else { return }
        coordinator.restoring = true
        DispatchQueue.main.async { [weak button] in
            defer { coordinator.restoring = false }
            guard coordinator.restoring, let button, button.isEnabled,
                  let window = button.window, window.isKeyWindow,
                  window.makeFirstResponder(button) else { return }
            restored()
        }
    }
}

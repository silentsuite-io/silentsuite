// SPDX-License-Identifier: AGPL-3.0-only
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
    // AppKit can resign a disabled popup without clearing SwiftUI's focus binding.
    // Only return to the same mounted control, never a popup from another window.
    private final class Popup {
        weak var button: NSPopUpButton?
    }
    @State private var popup = Popup()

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
        .onChange(of: account.readFailed && !account.loading) { _, failed in
            if failed { restoreFocus = nil; popup.button = nil }
        }
        .task(id: readyID) {
            // The window is disabled during a write. Wait for the refreshed controls
            // and follow the same note even if sync has reordered the list.
            guard !Task.isCancelled, let target = restoreFocus, let snapshot = account.choices, snapshot.id == readyID else { return }
            // The menu can restore the old binding when it closes, even though
            // AppKit resigned the disabled control. Request a fresh transition.
            if focused == target { focused = nil }
            await KeyUse.afterViewUpdate()
            guard !Task.isCancelled, restoreFocus == target else { return }
            guard snapshot.id == readyID else { return }
            defer {
                if !Task.isCancelled, restoreFocus == target {
                    restoreFocus = nil
                    popup.button = nil
                }
            }
            switch target {
            case .list(let id):
                guard groups(snapshot.lists.lists).contains(where: {
                    $0.id == id && canSelect(in: $0, snapshot)
                }) else { return }
            case .note(let id):
                guard snapshot.access.allowsNotes, !account.readFailed, let rows = snapshot.notes?.notes, rows.count > 10,
                      let row = rows.first(where: { $0.id == id }),
                      row.selected || rows.count(where: \.selected) < 10 else { return }
            }
            focused = target
            // AppKit may still be resigning the previous, disabled menu control.
            await KeyUse.afterViewUpdate()
            guard !Task.isCancelled, snapshot.id == readyID, restoreFocus == target else { return }
            if case .list = target, let button = popup.button, button.isEnabled,
               let window = button.window, window.isKeyWindow, window.firstResponder !== button,
               focused == nil || focused == target {
                window.makeFirstResponder(button)
            }
            if focused == nil { focused = target }
        }
    }

    private func choose(_ change: SettingsAccount.Change, from snapshot: SettingsAccount.Choices, control: Control) {
        let sender = NSApp.keyWindow?.firstResponder as? NSPopUpButton
        guard account.choose(change, from: snapshot, model: model, state: state) else { return }
        popup.button = sender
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
        let selection = Binding<String?>(get: { selected.map { group.rows[$0].id } }, set: { id in
            guard let id, group.rows.contains(where: { $0.id == id && !$0.selected }) else { return }
            choose(.list(id), from: snapshot, control: .list(group.id))
        })
        return VStack(alignment: .leading, spacing: 4) {
            Text(verbatim: group.title).line(.sm)
            Picker(selection: selection) {
                Text(verbatim: placeholder).tag(nil as String?).disabled(true)
                ForEach(Array(group.rows.enumerated()), id: \.element.id) { index, row in
                    Text(verbatim: labels[index]).tag(Optional(row.id))
                        .disabled(!snapshot.access.allowsList(row.id))
                }
            } label: { Text(verbatim: group.title) }
            .labelsHidden()
            .pickerStyle(.menu)
            .controlSize(.large)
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

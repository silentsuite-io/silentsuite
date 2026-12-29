// SPDX-License-Identifier: AGPL-3.0-only
import SwiftUI

struct FreePlanChoices: View {
    let model: AppModel
    let state: WindowState
    let account: SettingsAccount
    @FocusState private var focused: String?

    private var language: AppLanguage { state.language }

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
                    }
                    .disabled(!account.canChoose(snapshot, model, state))
                }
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
            if let snapshot = account.choices, let notes = snapshot.notes, notes.notes.count > 10 {
                noteChoices(notes, snapshot)
                    .disabled(account.readFailed || !account.canChoose(snapshot, model, state))
            }
        }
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

    private func picker(_ group: ListGroup, _ snapshot: SettingsAccount.Choices) -> some View {
        let labels = names(group.rows.map(\.name), fallback: group.title)
        let selected = group.rows.firstIndex(where: \.selected)
        let placeholder = language.string("Choose a collection")
        let selection = Binding<String?>(get: { selected.map { group.rows[$0].id } }, set: { id in
            guard let id, group.rows.contains(where: { $0.id == id && !$0.selected }) else { return }
            account.choose(.list(id), from: snapshot, model: model, state: state)
        })
        return VStack(alignment: .leading, spacing: 4) {
            Text(verbatim: group.title).line(.sm)
            Picker(selection: selection) {
                Text(verbatim: placeholder).tag(nil as String?).disabled(true)
                ForEach(Array(group.rows.enumerated()), id: \.element.id) { index, row in
                    Text(verbatim: labels[index]).tag(Optional(row.id))
                }
            } label: { Text(verbatim: group.title) }
            .labelsHidden()
            .pickerStyle(.menu)
            .controlSize(.large)
            .focused($focused, equals: group.id)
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
            .focusMark(focused: focused == group.id)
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
                            account.choose(.notes(ids), from: snapshot, model: model, state: state)
                        })) {
                            Text(verbatim: titles[index]).line(.sm)
                                .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
                        }
                        .toggleStyle(WebCheckbox())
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

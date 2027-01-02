// SPDX-License-Identifier: AGPL-3.0-only
import SwiftUI

extension WindowArea {
    var listKind: ListKind? {
        switch self {
        case .calendar: .event
        case .tasks: .task
        case .contacts: .contact
        case .notes: .note
        default: nil
        }
    }

    var listPlaceholder: LocalizedStringResource {
        switch self {
        case .calendar: "Calendar name"
        case .contacts: "Address book name"
        case .notes: "Notebook name"
        default: "List name"
        }
    }

    var palette: [(hex: String, name: LocalizedStringResource)] {
        let colors: [(String, LocalizedStringResource)] = [
            ("#10b981", "Emerald"), ("#3b82f6", "Blue"), ("#f59e0b", "Amber"), ("#ef4444", "Red"),
            ("#8b5cf6", "Violet"), ("#ec4899", "Pink"), ("#06b6d4", "Cyan"), ("#f97316", "Orange")
        ]
        let order = switch self {
        case .tasks: [1, 0, 2, 3, 4, 5, 6, 7]
        case .contacts: [4, 0, 1, 2, 3, 5, 6, 7]
        case .notes: [2, 1, 0, 3, 4, 5, 6, 7]
        default: Array(colors.indices)
        }
        return order.map { colors[$0] }
    }
}

@MainActor @Observable
final class ListEditing {
    struct Field {
        let id = UUID()
        let area: WindowArea
        let account: AppModel.Account
        let list: ItemList?
        let revision: String?
        var color: String
        var name: String
    }

    var field: Field?
    private(set) var busy = false
    private(set) var unconfirmed: Set<String> = []

    func allowed(_ model: AppModel) -> Bool {
        !busy && model.account != nil && !model.hasEnded && !model.isLocked &&
            (!model.isHosted || CommandLine.arguments.contains("--demo"))
    }

    func begin(_ model: AppModel, area: WindowArea, lists: [ItemList]) {
        guard area != .notes || !model.listChoices.firstNotebook.settingUp || !model.notebooks.isEmpty,
              allowed(model), field == nil, let account = model.account else { return }
        let used = Set(lists.map { $0.color.lowercased() })
        let palette = area.palette
        let color = palette.first { !used.contains($0.hex) } ?? palette[lists.count % palette.count]
        field = Field(area: area, account: account, list: nil, revision: nil, color: color.hex, name: "")
    }

    func finish(_ model: AppModel) {
        guard let field, !busy, field.account == model.account, let kind = field.area.listKind else { return }
        let name = field.name.trimmingCharacters(in: .whitespacesAndNewlines)
        self.field = nil
        guard !name.isEmpty, field.list?.name != name else { return }
        guard allowed(model) else { self.field = field; return }
        send(model, restoring: field) {
            if let list = field.list {
                guard let revision = field.revision else { throw CoreError.NotFound }
                return try await model.client.changeList(id: list.id, revision: revision, name: name, color: nil)
            }
            return try await model.client.createList(kind: kind, name: name, color: field.color)
        }
    }

    func remove(_ model: AppModel, list: ItemList, controls: ListControls, words: WindowArea.Words) async {
        guard allowed(model), controls.deleteBlock == nil else { return }
        let account = model.account
        let alert = NSAlert()
        alert.messageText = String(localized: words.delete) + "?"
        alert.informativeText = String(localized: "“\(list.name)” and all its items (\(controls.count)) will be deleted. This cannot be undone.")
        let delete = alert.addButton(withTitle: String(localized: words.delete))
        delete.hasDestructiveAction = true
        delete.keyEquivalent = ""
        alert.addButton(withTitle: String(localized: "Cancel")).keyEquivalent = "\u{1b}"
        guard await alert.ask() == delete, account == model.account else { return }
        send(model) { try await model.client.deleteList(id: list.id, revision: controls.revision) }
    }

    func send(_ model: AppModel, restoring edit: Field? = nil,
              _ operation: @escaping @MainActor () async throws -> ListOutcome) {
        guard allowed(model), let account = model.account else { return }
        busy = true
        Task {
            defer { busy = false }
            guard account == model.account else { return }
            do {
                let outcome = try await operation()
                guard account == model.account else { return }
                switch outcome.status {
                case .done:
                    unconfirmed.remove(outcome.id)
                case .unconfirmed:
                    // The write may already exist. Refresh only, never repeat a create.
                    unconfirmed.insert(outcome.id)
                    try? await model.client.syncNow()
                    if account == model.account {
                        await NSAlert.say(String(localized: "The server did not confirm the change."),
                                          String(localized: "Check the refreshed list before making another change."))
                    }
                case .conflict:
                    try? await model.client.syncNow()
                    if account == model.account {
                        await NSAlert.say(String(localized: "The list changed elsewhere. Check it before editing again."))
                    }
                case .refused:
                    await NSAlert.say(String(localized: "The server refused this change."))
                    if account == model.account { field = edit }
                }
            } catch {
                guard account == model.account else { return }
                await NSAlert.say(message(for: error))
                if account == model.account { field = edit }
            }
        }
    }
}

struct ListNameField: View {
    let model: AppModel
    @Bindable var editing: ListEditing
    @FocusState private var focused: Bool

    var body: some View {
        if let field = editing.field {
            // AppKit can read the binding while removing the cancelled field.
            let name = Binding(
                get: { editing.field?.id == field.id ? (editing.field?.name ?? field.name) : field.name },
                set: { if editing.field?.id == field.id { editing.field?.name = $0 } }
            )
            let calendar = field.area == .calendar
            let adding = field.list == nil
            TextField(String(localized: field.area.listPlaceholder), text: name)
                .textFieldStyle(.plain)
                .inter(.xs)
                .padding(.horizontal, adding ? 8 : 4)
                .padding(.vertical, calendar ? 0 : (adding ? 6 : 4))
                .frame(height: calendar ? (adding ? 30 : 20) : nil)
                .background {
                    if adding {
                        RoundedRectangle(cornerRadius: 6).fill(Look.background)
                            .overlay { RoundedRectangle(cornerRadius: 6).strokeBorder(focused ? Look.focusRing : Look.border) }
                    }
                }
                .overlay {
                    // Show the active input for pointer users as well as keyboard users.
                    if calendar && focused {
                        RoundedRectangle(cornerRadius: adding ? 8 : 6, style: .circular)
                            .strokeBorder(Look.focusRing, lineWidth: adding ? 4 : 2)
                            .padding(adding ? -4 : -2)
                            .allowsHitTesting(false)
                    }
                }
                .focusMark(focused: !calendar && focused)
                // Let the rename ring extend into the gaps without shifting the name.
                .padding(.horizontal, calendar && !adding ? -4 : 0)
                .padding(.top, calendar && !adding ? 4 : 0)
                .accessibilityIdentifier("list-name")
                .focused($focused)
                .task(id: field.id) {
                    // The actions menu restores focus as it dismisses.
                    await Task.yield()
                    guard !Task.isCancelled, editing.field?.id == field.id else { return }
                    focused = true
                }
                .onSubmit {
                    guard editing.field?.id == field.id else { return }
                    if field.list != nil || !field.name.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                        editing.finish(model)
                    }
                }
                .onExitCommand { if editing.field?.id == field.id { editing.field = nil } }
                .onChange(of: focused) { _, value in
                    // Only a rename saves on blur. Moving to a color must leave a new list unsaved.
                    guard !adding, editing.field?.id == field.id else { return }
                    if value {
                        DispatchQueue.main.async {
                            guard focused, editing.field?.id == field.id else { return }
                            NSApp.sendAction(#selector(NSText.selectAll(_:)), to: nil, from: nil)
                        }
                    } else {
                        editing.finish(model)
                    }
                }
        }
    }
}

struct NewListForm: View {
    let model: AppModel
    @Bindable var editing: ListEditing
    @State private var choosing = false
    private let colors = WindowArea.calendar.palette

    var body: some View {
        if let field = editing.field, field.list == nil {
            VStack(alignment: .leading, spacing: 8) {
                ListNameField(model: model, editing: editing)
                Grid(alignment: .leading, horizontalSpacing: 4, verticalSpacing: 4) {
                    GridRow {
                        ForEach(0..<6) { index in swatch(index, field) }
                    }
                    GridRow {
                        ForEach(6..<8) { index in swatch(index, field) }
                        customColor(field)
                    }
                }
                HStack(spacing: 8) {
                    Button { if editing.field?.id == field.id { editing.finish(model) } } label: {
                        Text("Create").line(.xs, .medium).foregroundStyle(.white)
                            .padding(.horizontal, 12).frame(height: 28)
                            .background(Look.primaryStrong, in: .rect(cornerRadius: 6))
                    }
                    .focusMark(gap: 2)
                    .disabled(field.name.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || !editing.allowed(model))
                    .accessibilityIdentifier("create-list")
                    Button { if editing.field?.id == field.id { editing.field = nil } } label: {
                        Text("Cancel").line(.xs).foregroundStyle(Look.muted)
                            .padding(.horizontal, 4).frame(height: 28).contentShape(.rect)
                    }
                    .focusMark(gap: 2)
                    .accessibilityIdentifier("cancel-list")
                }
                .buttonStyle(Bare())
                Text("Edit name and color later via ⋯").line(.xs).foregroundStyle(Look.muted)
            }
            .onExitCommand { if !choosing && editing.field?.id == field.id { editing.field = nil } }
        }
    }

    private func swatch(_ index: Int, _ field: ListEditing.Field) -> some View {
        let color = colors[index]
        let selected = color.hex == field.color.lowercased()
        return Button { if editing.field?.id == field.id { editing.field?.color = color.hex } } label: {
            Circle().fill(Color(hex: color.hex)).frame(width: 20, height: 20)
                .frame(width: 28, height: 28)
                .overlay { if selected { Circle().strokeBorder(Look.accentLine500, lineWidth: 2) } }
                .contentShape(.rect)
        }
        .buttonStyle(Bare())
        .focusMark()
        .accessibilityLabel(Text(color.name))
        .hint(color.name)
        .accessibilityAddTraits(selected ? .isSelected : [])
    }

    private func customColor(_ field: ListEditing.Field) -> some View {
        let selected = !colors.contains { $0.hex == field.color.lowercased() }
        return Button { choosing = true } label: {
            Icon(.plus, 14, label: "Custom color")
                .frame(width: 20, height: 20)
                .background(selected ? Color(hex: field.color) : Color.clear, in: Circle())
                .overlay { Circle().strokeBorder(Look.foreground) }
                .frame(width: 28, height: 28)
                .overlay { if selected { Circle().strokeBorder(Look.accentLine500, lineWidth: 2) } }
                .contentShape(.rect)
        }
        .buttonStyle(Bare())
        .focusMark()
        .accessibilityIdentifier("new-list-color")
        .accessibilityAddTraits(selected ? .isSelected : [])
        .popover(isPresented: $choosing) {
            ColorChoicePanel(current: field.color, title: "Custom color", prefix: "list-color") { value in
                choosing = false
                if let value, editing.field?.id == field.id {
                    editing.field?.color = value
                }
            }
        }
    }
}

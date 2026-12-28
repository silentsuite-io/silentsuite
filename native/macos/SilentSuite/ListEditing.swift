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
        let area: WindowArea
        let account: AppModel.Account
        let list: ItemList?
        let revision: String?
        let color: String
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
            let name = Binding(get: { editing.field?.name ?? field.name }, set: { editing.field?.name = $0 })
            TextField(String(localized: field.area.listPlaceholder), text: name)
                .textFieldStyle(.plain)
                .inter(.xs)
                .padding(4)
                .focusMark()
                .accessibilityIdentifier("list-name")
                .focused($focused)
                .onAppear {
                    focused = true
                    if field.list != nil {
                        DispatchQueue.main.async {
                            guard focused else { return }
                            NSApp.sendAction(#selector(NSText.selectAll(_:)), to: nil, from: nil)
                        }
                    }
                }
                .onSubmit { editing.finish(model) }
                .onExitCommand { editing.field = nil }
                .onChange(of: focused) { _, value in if !value { editing.finish(model) } }
        }
    }
}

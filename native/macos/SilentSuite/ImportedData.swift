// SPDX-License-Identifier: AGPL-3.0-only
import SwiftUI

struct ManagedList: Identifiable {
    let area: WindowArea
    let list: ItemList
    let controls: ListControls

    var id: String { list.id }
    var canClear: Bool {
        list.canWrite && controls.canEdit && controls.count > 0 &&
            (controls.deleteBlock == nil || controls.deleteBlock == .lastOne)
    }
    var canDelete: Bool { list.canWrite && controls.canEdit && controls.deleteBlock == nil }

    var clearTitle: String {
        switch area {
        case .calendar: "Clear events"
        case .tasks: "Clear tasks"
        default: "Clear contacts"
        }
    }

    var deleteTitle: String { area.words.map { String(localized: $0.delete) } ?? "" }

    func items(_ count: UInt32) -> String {
        let noun = switch area {
        case .calendar: "event"
        case .tasks: "task"
        default: "contact"
        }
        return "\(count) \(noun)" + (count == 1 ? "" : "s")
    }
}

struct ImportedData: View {
    let rows: [ManagedList]
    let waiting: Bool
    let review: (ManagedList, Bool) -> Void

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            VStack(alignment: .leading, spacing: 4) {
                Text("Manage imported data").line(.sm, .medium).accessibilityAddTraits(.isHeader)
                Text("Clear the contents of a calendar/list/address book, or delete extra collections and everything inside them.")
                    .paragraph(.xs).foregroundStyle(Look.muted)
                if waiting {
                    Text("Wait for pending changes to sync.").paragraph(.xs)
                }
            }
            VStack(alignment: .leading, spacing: 16) {
                ForEach([WindowArea.calendar, .tasks, .contacts], id: \.self) { area in
                    let group = rows.filter { $0.area == area }
                    if !group.isEmpty, let words = area.words {
                        VStack(alignment: .leading, spacing: 8) {
                            Text(words.title).textCase(.uppercase).line(.xs, .semibold)
                                .foregroundStyle(Look.muted).accessibilityAddTraits(.isHeader)
                            VStack(spacing: 4) {
                                ForEach(group) { row in
                                    listRow(row)
                                }
                            }
                        }
                    }
                }
            }
        }
        .padding(17)
        .panel(Look.surface.opacity(0.4), radius: 8)
    }

    private func listRow(_ row: ManagedList) -> some View {
        HStack(spacing: 8) {
            VStack(alignment: .leading, spacing: 2) {
                HStack(spacing: 8) {
                    RoundedRectangle(cornerRadius: 2).fill(Color(hex: row.list.color))
                        .frame(width: 12, height: 12)
                    Text(verbatim: row.list.name).line(.sm, .medium)
                }
                Text(verbatim: row.items(row.controls.count)).line(.xs).foregroundStyle(Look.muted)
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            action(row, deleting: false).disabled(!row.canClear)
            if row.canDelete && rows.contains(where: {
                $0.area == row.area && $0.id != row.id && $0.list.canWrite
            }) {
                action(row, deleting: true)
            }
        }
        .disabled(waiting)
        .padding(.horizontal, 13).padding(.vertical, 9)
        .panel(Look.background, radius: 6)
    }

    private func action(_ row: ManagedList, deleting: Bool) -> some View {
        let title = deleting ? row.deleteTitle : row.clearTitle
        return Button {
            review(row, deleting)
        } label: {
            HStack(spacing: 4) {
                if deleting { Icon(.trash2, 12) }
                Text(verbatim: title).line(.xs, .medium)
            }
            .fixedSize()
            .foregroundStyle(deleting ? Look.dangerText : Look.foreground)
            .padding(.horizontal, 13).padding(.vertical, 7)
            .panel(.clear, line: deleting ? Look.Shade.red500.opacity(0.4) : Look.border, radius: 6)
            .contentShape(.rect).focusMark()
        }
        .buttonStyle(Bare())
        .accessibilityLabel(Text(verbatim: title + (deleting ? " " : " in ") + row.list.name))
        .accessibilityIdentifier((deleting ? "manage-delete-" : "manage-clear-") + row.area.rawValue)
    }
}

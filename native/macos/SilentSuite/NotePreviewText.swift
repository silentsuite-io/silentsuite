// SPDX-License-Identifier: AGPL-3.0-only
import SwiftUI

// Move the entire action group below the notebook on narrow panes.
// Layout keeps the original controls and their keyboard focus during a resize.
struct NoteToolbar<Leading: View, Actions: View>: View {
    @ViewBuilder let leading: Leading
    @ViewBuilder let actions: Actions

    var body: some View {
        ToolbarRows(trailingLast: true, rowGap: 4) {
            HStack(spacing: 4) { leading }
                .frame(minWidth: 224, minHeight: 40, alignment: .leading)
            // Reserve the reader's Preview and Edit group before details arrive.
            HStack(spacing: 4) { actions }
                .frame(minWidth: 176, minHeight: 40, alignment: .trailing)
        }
    }
}

struct NoteTitleRow: ViewModifier {
    let inline: Bool

    func body(content: Content) -> some View {
        if inline {
            content.font(Inter.font(18, .semibold))
                .foregroundStyle(Look.foreground)
                .frame(maxWidth: .infinity, alignment: .leading)
                .frame(height: 22)
                .padding(.bottom, 11)
                .overlay(alignment: .bottom) { Look.border.frame(height: 1) }
        } else {
            content.font(.title3.weight(.semibold))
        }
    }
}

struct NotebookFace: View {
    let name: String
    let selectable: Bool

    var body: some View {
        HStack(spacing: 4) {
            Text(verbatim: name).line(.xs)
            Spacer(minLength: 0)
            if selectable { Icon(.chevronDown, 14) }
        }
        .foregroundStyle(Look.foreground)
        .padding(.leading, 13)
        .padding(.trailing, 6)
        .frame(width: 141, height: 40)
        .panel(Look.surface, radius: 6)
    }
}

struct NoteBookLabel: View {
    let book: ItemList

    var body: some View {
        HStack(spacing: 6) {
            Circle().fill(Color(hex: book.color)).frame(width: 10, height: 10)
            NotebookFace(name: book.name, selectable: false)
                .help(book.name)
        }
    }
}

struct NotePreviewButton: View {
    let active: Bool
    let action: () -> Void

    var body: some View {
        Button(action: action) {
            HStack(spacing: 6) {
                Icon(.eye, 16)
                Text("Preview").line(.sm)
            }
            .foregroundStyle(Look.foreground)
            .frame(width: 100, height: 40)
            .panel(active ? Look.accentLine500.opacity(0.1) : .clear,
                   line: active ? Look.accentLine500.opacity(0.4) : Look.border, radius: 8)
            .contentShape(.rect).focusMark()
        }
        .buttonStyle(Bare())
        .accessibilityLabel(active ? "Show source" : "Preview")
        .accessibilityAddTraits(active ? .isSelected : [])
        .hint(active ? "Return to editor" : "Preview Markdown")
    }
}

// SPDX-License-Identifier: AGPL-3.0-only
import SwiftUI

struct NoteBookLabel: View {
    let book: ItemList

    var body: some View {
        HStack(spacing: 6) {
            Circle().fill(Color(hex: book.color)).frame(width: 10, height: 10)
            Text(verbatim: book.name).line(.xs)
                .padding(.horizontal, 12)
                .frame(maxWidth: 141, minHeight: 40, alignment: .leading)
                .panel(Look.surface, radius: 6)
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
            .padding(.horizontal, 12).frame(height: 40)
            .panel(active ? Look.accentLine500.opacity(0.1) : .clear,
                   line: active ? Look.accentLine500.opacity(0.4) : Look.border, radius: 8)
            .contentShape(.rect).focusMark()
        }
        .buttonStyle(Bare())
        .accessibilityLabel(active ? "Show source" : "Preview")
        .accessibilityAddTraits(active ? .isSelected : [])
        .help(active ? "Show source" : "Preview")
    }
}

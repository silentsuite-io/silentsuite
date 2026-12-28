// SPDX-License-Identifier: AGPL-3.0-only
import SwiftUI

struct LabelChip: View {
    let model: AppModel
    let label: String
    var remove: (() -> Void)?
    // Inline tasks can open this picker without an editor sheet.
    @Environment(EditorState.self) private var editor: EditorState?
    @Environment(\.isEnabled) private var enabled
    @State private var choosing = false
    @State private var owner: ListChoices?
    @State private var proposed = ""

    var body: some View {
        let choices = model.listChoices
        let style = choices.style(for: label)
        HStack(spacing: 4) {
            Icon(.tag, 12)
            Text(verbatim: label).line(.xs, .medium)
            if enabled, let remove {
                if !style.key.isEmpty && choices.canColorLabels(model) {
                    Button {
                        owner = choices
                        proposed = style.background
                        choosing = true
                    } label: {
                        Icon(.palette, 12).frame(width: 20, height: 20).contentShape(.rect).focusMark()
                    }
                    .buttonStyle(Bare())
                    .accessibilityLabel("Change color for \(label)")
                    .accessibilityValue(Text(verbatim: "\(style.background), text \(style.foreground)"))
                    .help("Change color for \(label)")
                    .popover(isPresented: $choosing) {
                        if owner === choices {
                            picker(choices, current: style.background)
                        }
                    }
                }
                Button(action: remove) {
                    Icon(.x, 12).frame(width: 20, height: 20).contentShape(.rect).focusMark()
                }
                .buttonStyle(Bare())
                .accessibilityLabel("Remove \(label)")
                .help("Remove \(label)")
            }
        }
        .foregroundStyle(Color(hex: style.foreground))
        .padding(.horizontal, 8).padding(.vertical, 2)
        .background(Color(hex: style.background), in: .capsule)
        .onChange(of: ObjectIdentifier(choices)) { choosing = false; owner = nil }
    }

    private func picker(_ choices: ListChoices, current: String) -> some View {
        VStack(alignment: .leading, spacing: 12) {
            Text("Label color").line(.sm, .semibold)
            HStack {
                ColorPicker("Custom color", selection: $proposed.rgb(fallback: current), supportsOpacity: false)
                TextField("Hex color", text: $proposed)
                    .frame(width: 88)
                    .accessibilityIdentifier("label-color-hex")
            }
            HStack {
                Spacer()
                Button("Cancel") { choosing = false }
                    .keyboardShortcut(.cancelAction)
                    .accessibilityIdentifier("label-color-cancel")
                Button("Apply") {
                    choosing = false
                    guard owner === choices, choices.canColorLabels(model) else { return }
                    choices.setLabelColor(proposed, for: label, model: model)
                }
                .keyboardShortcut(.defaultAction)
                .disabled(!ListChoices.validColor(proposed) || proposed.lowercased() == current)
                .accessibilityIdentifier("label-color-apply")
            }
        }
        .padding(14)
        .frame(width: 280)
        .foregroundStyle(Look.foreground)
        .onAppear { editor?.choosingLabelColor = true }
        .onDisappear { editor?.choosingLabelColor = false }
        .onExitCommand { choosing = false }
    }
}

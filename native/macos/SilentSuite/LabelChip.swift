// SPDX-License-Identifier: AGPL-3.0-only
import SwiftUI

struct LabelChip: View {
    let model: AppModel
    let label: String
    var remove: (() -> Void)?
    // Inline tasks can open this picker without an editor sheet.
    @Environment(EditorState.self) private var editor: EditorState?
    @Environment(\.isEnabled) private var enabled
    private struct Selection: Identifiable {
        let id = UUID()
        let owner: ListChoices
        let current: String
    }
    @State private var selection: Selection?

    var body: some View {
        let choices = model.listChoices
        let style = choices.style(for: label)
        HStack(spacing: 4) {
            Icon(.tag, 12)
            Text(verbatim: label).line(.xs, .medium)
            if enabled, let remove {
                if !style.key.isEmpty && choices.canColorLabels(model) {
                    Button {
                        selection = Selection(owner: choices, current: style.background)
                    } label: {
                        Icon(.palette, 12, label: "Change color for \(label)").frame(width: 20, height: 20).contentShape(.rect).focusMark()
                    }
                    .buttonStyle(Bare())
                    .accessibilityLabel("Change color for \(label)")
                    .accessibilityIdentifier("Change color for \(label)")
                    .accessibilityValue(Text(verbatim: "\(style.background), text \(style.foreground)"))
                    .help("Change color for \(label)")
                    // Present the owner and initial color together, even on the first click.
                    .popover(item: $selection) { item in
                        ColorChoicePanel(current: item.current) { color in
                            selection = nil
                            guard let color, item.owner === model.listChoices,
                                  item.owner.canColorLabels(model) else { return }
                            item.owner.setLabelColor(color, for: label, model: model)
                        }
                        .onAppear { editor?.choosingLabelColor = true }
                        .onDisappear { editor?.choosingLabelColor = false }
                    }
                }
                Button(action: remove) {
                    Icon(.x, 12, label: "Remove \(label)").frame(width: 20, height: 20).contentShape(.rect).focusMark()
                }
                .buttonStyle(Bare())
                .accessibilityLabel("Remove \(label)")
                .help("Remove \(label)")
            }
        }
        .foregroundStyle(Color(hex: style.foreground))
        .padding(.horizontal, 8).padding(.vertical, 2)
        .background(Color(hex: style.background), in: .capsule)
        .onChange(of: ObjectIdentifier(choices)) { selection = nil }
    }
}

struct ColorChoicePanel: View {
    let title: LocalizedStringResource
    let prefix: String
    let current: String
    @State private var proposed: String
    @FocusState private var hexFocused: Bool
    let finish: (String?) -> Void

    init(current: String, title: LocalizedStringResource = "Label color", prefix: String = "label-color",
         finish: @escaping (String?) -> Void) {
        self.title = title
        self.prefix = prefix
        self.current = current
        _proposed = State(initialValue: current)
        self.finish = finish
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            Text(title).line(.sm, .semibold)
            HStack {
                ColorPicker("Custom color", selection: $proposed.rgb(fallback: current), supportsOpacity: false)
                TextField("Hex color", text: $proposed)
                    .frame(width: 88)
                    .focused($hexFocused)
                    .accessibilityIdentifier(prefix + "-hex")
            }
            HStack {
                Spacer()
                Button("Cancel") { finish(nil) }
                    .keyboardShortcut(.cancelAction)
                    .accessibilityIdentifier(prefix + "-cancel")
                Button("Apply") { finish(proposed) }
                    .keyboardShortcut(.defaultAction)
                    .disabled(!ListChoices.validColor(proposed) || proposed.lowercased() == current)
                    .accessibilityIdentifier(prefix + "-apply")
            }
        }
        .padding(14)
        .frame(width: 280)
        .foregroundStyle(Look.foreground)
        .onAppear { hexFocused = true }
        .onExitCommand { finish(nil) }
    }
}

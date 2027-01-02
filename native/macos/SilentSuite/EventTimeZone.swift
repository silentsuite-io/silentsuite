// SPDX-License-Identifier: AGPL-3.0-only
import SwiftUI

struct EventTimeZone: View {
    @Environment(EditorState.self) private var editor
    @Binding var zone: String?
    let original: EventSpan?
    @State private var zones: [String]?
    @State private var choosing = false
    @FocusState.Binding var focused: Bool

    private var display: String { editor.model.display.zone }
    private var name: String { zone ?? String(localized: "Floating") }
    private var writable: Bool {
        guard case .signedIn(_, _, _, .readWrite, _) = editor.model.session else { return false }
        return editor.canEdit && !editor.model.isLocked && !editor.window.isAskingToQuit
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack(spacing: 12) {
                Icon(.globe, 16).foregroundStyle(Look.primaryText)
                Button { choosing = true } label: {
                    HStack {
                        Text(verbatim: name.replacingOccurrences(of: "_", with: " ")).line(.sm)
                        Spacer()
                        Icon(.chevronDown, 14)
                    }
                    .foregroundStyle(Look.foreground)
                    .padding(.horizontal, 12)
                    .frame(height: 40)
                    .panel(Look.surface, radius: 8, shadows: Look.Shadows.sm)
                    .contentShape(.rect)
                    .focusMark()
                }
                .buttonStyle(Bare())
                .focused($focused)
                .accessibilityLabel("Event time zone")
                .accessibilityValue(Text(verbatim: name))
                .accessibilityIdentifier("event-zone")
                .help(name)
                .disabled(!writable || (zones?.isEmpty ?? true))
                .popover(isPresented: $choosing) {
                    EventZonePicker(zones: zones ?? [], current: zone) { selection in
                        guard choosing, writable, zones?.contains(selection) == true else { return }
                        // Start and end are wall clocks. Only the zone in the draft changes.
                        zone = selection
                        choosing = false
                    }
                    .onAppear { editor.choosingEventZone = true }
                    .onDisappear {
                        editor.choosingEventZone = false
                        focused = true
                    }
                }
            }
            // The search list has no entry for floating clocks or custom names.
            if case .timed(_, _, let saved)? = original, saved != zone,
               let zones, !zones.contains(saved ?? "") {
                Button("Restore original time zone") {
                    guard writable else { return }
                    zone = saved
                    focused = true
                }
                .accessibilityIdentifier("event-zone-restore")
                .disabled(!writable)
                .padding(.leading, 28)
            }
            if zone != display {
                Text("Event time: \(name). Calendar display: \(display).")
                    .paragraph(.xs).foregroundStyle(Look.muted).padding(.leading, 28)
                    .accessibilityIdentifier("event-zone-display")
            }
            if let zones, zones.isEmpty {
                Text("Time zones unavailable.").paragraph(.xs).foregroundStyle(Look.muted)
            } else if let zones, let zone, !zones.contains(zone) {
                Text("This time zone isn’t listed. If it’s unrecognized, you can only edit text for the whole event or series.")
                    .paragraph(.xs).foregroundStyle(Look.muted).padding(.leading, 28)
            }
        }
        .task {
            let names = try? await editor.model.client.timeZones()
            if !Task.isCancelled { zones = names ?? [] }
        }
        .onChange(of: writable) { if !writable { choosing = false } }
    }
}

private struct EventZonePicker: View {
    let zones: [String]
    let current: String?
    let select: (String) -> Void
    @Environment(\.dismiss) private var dismiss
    @FocusState private var searching: Bool
    @State private var search = ""
    @State private var highlighted: String?

    private var matches: [String] {
        let filter = search.trimmingCharacters(in: .whitespacesAndNewlines).replacingOccurrences(of: " ", with: "_")
        return filter.isEmpty ? zones : zones.filter { $0.localizedCaseInsensitiveContains(filter) }
    }

    var body: some View {
        let results = matches
        VStack(alignment: .leading, spacing: 10) {
            TextField("Search time zones", text: $search)
                .textFieldStyle(.roundedBorder)
                .focused($searching)
                .accessibilityIdentifier("event-zone-search")
                .accessibilityHint("Use the arrow keys to highlight a time zone, Return to choose it or Escape to cancel.")
                .onSubmit {
                    if let highlighted, results.contains(highlighted) { select(highlighted) }
                }
                .onKeyPress(keys: [.upArrow, .downArrow], phases: [.down, .repeat]) { key in
                    guard !results.isEmpty else { return .ignored }
                    let index = highlighted.flatMap { results.firstIndex(of: $0) } ?? -1
                    highlighted = results[min(results.count - 1, max(0, index + (key.key == .downArrow ? 1 : -1)))]
                    return .handled
                }
            ScrollViewReader { reader in
                ScrollView {
                    LazyVStack(spacing: 2) {
                        if results.isEmpty { Text("No matching time zones").foregroundStyle(Look.muted) }
                        ForEach(results, id: \.self) { item in
                            Button { select(item) } label: {
                                HStack {
                                    Text(verbatim: item.replacingOccurrences(of: "_", with: " ")).line(.sm)
                                    Spacer()
                                    if item == current { Icon(.check, 14) }
                                }
                                .padding(8)
                                .background(item == highlighted ? Look.primary.opacity(0.14) : Color.clear,
                                            in: .rect(cornerRadius: 6))
                                .contentShape(.rect)
                                .focusMark()
                            }
                            .buttonStyle(Bare())
                            .accessibilityLabel(Text(verbatim: item))
                            .accessibilityAddTraits(item == current ? .isSelected : [])
                            .id(item)
                        }
                    }
                }
                .onChange(of: highlighted) {
                    if let highlighted { reader.scrollTo(highlighted, anchor: .center) }
                }
                .focusWhenShown($searching)
                .onAppear {
                    if let current, results.contains(current) { highlighted = current }
                }
                .onChange(of: search) {
                    if search.isEmpty {
                        highlighted = current
                    } else {
                        highlighted = results.first { $0.caseInsensitiveCompare(search) == .orderedSame } ?? results.first
                    }
                }
            }
            Button("Cancel") { dismiss() }.keyboardShortcut(.cancelAction)
        }
        .foregroundStyle(Look.foreground)
        .padding(12)
        .frame(width: 350, height: 340)
        .onExitCommand { dismiss() }
    }
}

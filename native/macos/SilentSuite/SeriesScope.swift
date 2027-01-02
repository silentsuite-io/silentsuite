// SPDX-License-Identifier: AGPL-3.0-only
import SwiftUI

enum SeriesAction: Hashable, Identifiable {
    case edit, delete
    case move(from: String, to: String, series: Bool)
    var id: Self { self }
}

struct SeriesScope: View {
    let action: SeriesAction
    let allowSingle: Bool
    let futureChanges: UInt32?
    let warning: String?
    let choose: (EditScope) -> Void
    @Environment(\.dismiss) private var dismiss
    @FocusState private var cancelFocused: Bool
    @State private var confirming = false
    @State private var hovered: EditScope?

    private var deleting: Bool { action == .delete }

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            VStack(alignment: .leading, spacing: 4) {
                if case .move(let source, let destination, let series) = action {
                    Text(series ? "Move recurring event" : "Move event")
                        .line(.base, .semibold).accessibilityAddTraits(.isHeader)
                    Text("From “\(source)” to “\(destination)”")
                        .paragraph(.sm).foregroundStyle(Look.muted)
                } else {
                    Text(deleting ? "Delete recurring event" : "Edit recurring event")
                        .line(.base, .semibold).accessibilityAddTraits(.isHeader)
                    Text(deleting ? "This is a recurring event. Choose how broadly to delete it." :
                            "This is a recurring event. Choose how broadly to edit it.")
                        .paragraph(.sm).foregroundStyle(Look.muted)
                }
            }
            .padding(.horizontal, 20).padding(.vertical, 16)
            Look.border.frame(height: 1)
            VStack(spacing: 8) {
                if allowSingle {
                    option(.thisOccurrence, "This event", id: "Only This Event",
                           detail: deleting ? "Only remove this single occurrence" : "Only modify this single occurrence")
                }
                if futureChanges != nil {
                    option(.thisAndFuture, "This and all future events", id: "This and all future events",
                           detail: deleting ? "Remove this and all future occurrences" : "Modify this and all future occurrences")
                }
                if case .move(_, _, let series) = action {
                    option(.allOccurrences, series ? "Move all events" : "Move event", id: "confirm-event-move",
                           detail: series ? "Only the whole series can move to another calendar." :
                               "Save your edits in the new calendar and remove the original.")
                } else {
                    option(.allOccurrences, "All events", id: "All Events",
                           detail: deleting ? "Permanently delete all occurrences" : "Modify every occurrence of this event")
                }
                if let warning {
                    Text(verbatim: warning).paragraph(.xs).foregroundStyle(Look.muted)
                        .frame(maxWidth: .infinity, alignment: .leading)
                }
            }
            .padding(.horizontal, 20).padding(.vertical, 16)
            Look.border.frame(height: 1)
            HStack {
                Spacer()
                Button("Cancel") { dismiss() }
                    .buttonStyle(WebButton(kind: .outline, radius: 20))
                    .keyboardShortcut(.cancelAction)
                    .focused($cancelFocused)
                    .accessibilityIdentifier("cancel-series")
            }
            .padding(.horizontal, 20).padding(.vertical, 16)
            .background(Look.surface.opacity(0.35))
        }
        .frame(width: 448)
        .foregroundStyle(Look.foreground)
        .background(Look.background)
        .defaultFocus($cancelFocused, true, priority: .userInitiated)
        .focusWhenShown($cancelFocused)
        .alert("Delete this and all future events?", isPresented: $confirming) {
            Button("Cancel", role: .cancel) {}
            Button("Delete future events", role: .destructive) { choose(.thisAndFuture) }
        } message: {
            if let count = futureChanges {
                if count == 1 {
                    Text("This also deletes 1 individually changed occurrence.")
                } else {
                    Text("This also deletes \(Int(count)) individually changed occurrences.")
                }
            }
        }
    }

    private func option(_ scope: EditScope, _ title: LocalizedStringKey, id: String,
                        detail: LocalizedStringKey) -> some View {
        let danger = deleting && scope == .allOccurrences
        let highlighted = hovered == scope
        return Button(role: deleting ? .destructive : nil) {
            if scope == .thisAndFuture && deleting && (futureChanges ?? 0) > 0 {
                confirming = true
            } else {
                choose(scope)
            }
        } label: {
            VStack(alignment: .leading, spacing: 2) {
                Text(title).line(.sm, .semibold).foregroundStyle(danger ? Look.dangerText : Look.foreground)
                Text(detail).paragraph(.xs).foregroundStyle(Look.muted)
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(.horizontal, 16).padding(.vertical, 12)
            .panel(danger ? Look.Shade.red500.opacity(highlighted ? 0.1 : 0.05) : Look.surface.opacity(highlighted ? 1 : 0.6),
                   line: danger ? Look.Shade.red500.opacity(0.3) : highlighted ? Look.focusRing : Look.border,
                   radius: 16, shadows: Look.Shadows.sm)
            .contentShape(.rect)
            .focusMark()
        }
        .buttonStyle(Bare())
        .accessibilityLabel(Text(title))
        .accessibilityHint(Text(detail))
        .accessibilityIdentifier(id)
        .onHover { inside in hovered = inside ? scope : nil }
    }
}

// SPDX-License-Identifier: AGPL-3.0-only
import SwiftUI

/// The task card and the three editor sheets share the same label completion rules.
struct LabelInput: View {
    let model: AppModel
    @Binding var form: LabelsForm
    @FocusState.Binding var focused: Bool
    var inline = false
    @Environment(\.isEnabled) private var enabled

    private struct Scope: Equatable {
        let session: SessionState
        let owner: ListChoices

        static func == (lhs: Self, rhs: Self) -> Bool {
            lhs.owner === rhs.owner && lhs.session == rhs.session
        }
    }

    private struct Query: Equatable {
        let scope: Scope
        let form: LabelsForm
    }

    private struct Lookup: Equatable {
        let query: Query?
        let refreshed: Bool
    }

    @State private var attempted: Scope?
    @State private var refreshed: Scope?
    @State private var resultsFor: Query?
    @State private var results: [String] = []
    @State private var selected = 0
    @State private var showing = false
    @State private var hovering = false
    @State private var keys: Any?

    private var scope: Scope? {
        guard enabled, !model.isLocked, !model.preferences.signingOut, let session = model.session,
              case .signedIn(_, _, _, .readWrite, _) = session else { return nil }
        return Scope(session: session, owner: model.listChoices)
    }

    private var query: Query? {
        guard showing, let scope else { return nil }
        return Query(scope: scope, form: form)
    }

    private var matches: [String] {
        guard let query, query == resultsFor else { return [] }
        return results
    }

    var body: some View {
        let owner = scope
        let lookup = Lookup(query: query, refreshed: refreshed == owner)
        Group {
            if inline {
                taskField
            } else {
                VStack(alignment: .leading, spacing: 8) {
                    field
                    suggestions
                }
            }
        }
        .onChange(of: focused && enabled, initial: true) { focusChanged() }
        .onChange(of: owner) { clearResults() }
        .onDisappear {
            stopKeys()
            showing = false
            clearResults()
        }
        .task(id: focused ? owner : nil) {
            // The core refreshes remote history on its worker. Local reads need not wait for it.
            guard focused, let owner, attempted != owner, !Task.isCancelled, scope == owner else { return }
            attempted = owner
            do {
                try await model.client.refreshLabelSuggestions()
                guard !Task.isCancelled, scope == owner else { return }
                refreshed = owner
            } catch {
                // Accepted local labels are still useful offline.
            }
        }
        .task(id: lookup) {
            guard let query = lookup.query, !Task.isCancelled, self.query == query else { return }
            guard let labels = try? await model.client.labelSuggestions(text: query.form.typed, chosen: query.form.labels),
                  !Task.isCancelled, self.query == query,
                  (try? await model.client.sessionState()) == query.scope.session,
                  !Task.isCancelled, self.query == query else { return }
            let previous = resultsFor == query && results.indices.contains(selected) ? results[selected] : nil
            resultsFor = query
            results = Array(labels.prefix(6))
            selected = previous.flatMap { results.firstIndex(of: $0) } ?? 0
        }
    }

    private func clearResults() {
        resultsFor = nil
        results = []
        selected = 0
        hovering = false
    }

    private var field: some View {
        TextField("Add Label", text: Binding(get: { form.typed }, set: {
            form.typed = $0
            showing = true
        }), prompt: inline ? Text(verbatim: "") : nil)
        .accessibilityLabel("Add Label")
        .accessibilityIdentifier(inline ? "task-label" : "label")
        .accessibilityHint("Use the arrow keys to select a suggestion, Return to add it or Escape to hide suggestions.")
        .focused($focused)
        .onSubmit { commit() }
        .simultaneousGesture(TapGesture().onEnded {
            selected = 0
            showing = true
        })
    }

    private var taskField: some View {
        HStack(alignment: .top, spacing: 8) {
            Icon(.tag, 14).foregroundStyle(Look.muted).padding(.top, 12)
            VStack(spacing: 14) {
                HStack(spacing: 6) {
                    if !form.labels.isEmpty {
                        EditableLabels(model: model, form: $form)
                    }
                    field.textFieldStyle(.plain).frame(minWidth: 100)
                }
                suggestions
            }
            .padding(.horizontal, 9)
            .padding(.vertical, 7)
            .frame(minHeight: 38)
            .panel(Look.surface, line: focused ? Look.primary : Look.border, radius: 6)
            .overlay {
                if focused {
                    RoundedRectangle(cornerRadius: 7).stroke(Look.primary, lineWidth: 2)
                        .allowsHitTesting(false)
                }
            }
        }
        .padding(.top, 5)
    }

    @ViewBuilder private var suggestions: some View {
        let items = matches
        if !items.isEmpty {
            VStack(spacing: 0) {
                ForEach(items.indices, id: \.self) { index in
                    let label = items[index]
                    Button { choose(label) } label: {
                        Text(verbatim: label).line(.sm)
                            .foregroundStyle(index == selected ? Look.primaryText : Look.foreground)
                            .padding(.horizontal, 8)
                            .frame(maxWidth: .infinity, minHeight: 28, alignment: .leading)
                            .background(index == selected ? Look.primary.opacity(0.15) : Color.clear,
                                        in: .rect(cornerRadius: 4))
                            .contentShape(.rect)
                    }
                    .buttonStyle(Bare())
                    .focusable(false)
                    .accessibilityIdentifier("label-suggestion-" + label)
                    .accessibilityAddTraits(index == selected ? .isSelected : [])
                    .onHover { if $0 { selected = index } }
                }
            }
            .padding(5)
            .panel(Look.surface, radius: 6, shadows: Look.Shadows.lg)
            .accessibilityElement(children: .contain)
            .accessibilityLabel("Label suggestions")
            .onHover {
                hovering = $0
                if !$0 && !focused { showing = false }
            }
        }
    }

    private func choose(_ label: String) {
        guard matches.contains(label) else { return }
        var next = form
        next.typed = label
        next.add()
        showing = false
        form = next
    }

    private func commit() {
        let items = matches
        if items.indices.contains(selected) {
            choose(items[selected])
        } else {
            showing = false
            form.add()
        }
    }

    private func stopKeys() {
        keys.map(NSEvent.removeMonitor)
        keys = nil
    }

    private func focusChanged() {
        stopKeys()
        guard focused, enabled else {
            // A pointer press can blur the text field before the button gets its mouse-up.
            if !hovering || NSEvent.pressedMouseButtons & 1 == 0 { showing = false }
            return
        }
        showing = true
        selected = 0
        // Handle completion before the sheet's default and cancel shortcuts, only in this field.
        keys = NSEvent.addLocalMonitorForEvents(matching: .keyDown) { [weak window = NSApp.keyWindow] event in
            guard let window, event.window === window, focused, scope != nil,
                  event.modifierFlags.isDisjoint(with: [.command, .control, .option, .shift]),
                  (window.firstResponder as? NSTextView)?.hasMarkedText() != true else { return event }
            let items = matches
            switch event.specialKey {
            case .downArrow where !items.isEmpty:
                selected = (selected + 1) % items.count
            case .upArrow where !items.isEmpty:
                selected = (selected + items.count - 1) % items.count
            case .carriageReturn, .enter:
                guard !items.isEmpty || !form.typed.isEmpty else { return event }
                commit()
            default:
                guard event.keyCode == 53, showing, !items.isEmpty else { return event }
                showing = false
            }
            return nil
        }
    }
}

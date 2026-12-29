// SPDX-License-Identifier: AGPL-3.0-only
import SwiftUI

/// The logo, the small month, the lists of the page, and the way to the other pages.
struct Sidebar: View {
    let model: AppModel
    let state: WindowState

    var body: some View {
        VStack(spacing: 0) {
            HStack(spacing: state.isCollapsed ? 0 : 8) {
                Logo(size: 32)
                if !state.isCollapsed { BrandName(isHosted: model.isHosted) }
                Spacer(minLength: 0)
            }
            .padding(.horizontal, 12)
            .frame(height: Look.Layout.sidebarHeaderHeight)
            ScrollView(.vertical) {
                VStack(spacing: 0) {
                    if !state.isCollapsed {
                        SmallCalendar(model: model, state: state)
                            .disabled(state.noteInPane != nil)
                            .padding(.top, 1)
                            .overlay(alignment: .top) { Look.border.frame(height: 1) }
                        if let words = state.area.words, !model.isLocked {
                            // The web scrollbar takes 10 points. A Mac scroller can take 15,
                            // so borrow the difference from the panel’s trailing padding.
                            let addingCalendar = state.area == .calendar && state.listEditing.field?.area == .calendar &&
                                state.listEditing.field?.list == nil
                            ListPanel(model: model, state: state, words: words)
                                .frame(width: addingCalendar ? Look.Layout.sidebarExpanded - 1 - 10 : nil)
                                .frame(minWidth: 0, maxWidth: .infinity, alignment: .leading)
                        }
                        Look.border.frame(height: 1)
                    }
                    VStack(spacing: 4) {
                        ForEach([WindowArea.calendar, .tasks, .notes, .contacts], id: \.self, content: link)
                    }
                    .padding(.horizontal, 8)
                    .padding(.vertical, 8)
                }
            }
            .scrollBounceBehavior(.basedOnSize)
            Look.border.frame(height: 1)
            VStack(spacing: 4) {
                if !model.isHosted { link(.admin) }
                if let trial = model.activeTrial { trialLink(trial) }
                link(.settings)
                SidebarRow(icon: state.isCollapsed ? .chevronRight : .chevronLeft, title: "Collapse",
                           isCollapsed: state.isCollapsed, hasHint: false) { state.toggleSidebar(model.settings) }
                    .accessibilityLabel(state.isCollapsed ? "Expand sidebar" : "Collapse sidebar")
            }
            .padding(8)
        }
        .padding(.trailing, 1)
        .frame(width: state.isCollapsed ? Look.Layout.sidebarCollapsed : Look.Layout.sidebarExpanded)
        .background(Look.surface)
        .overlay(alignment: .trailing) { Look.border.frame(width: 1) }
        .clipped()
        .accessibilityElement(children: .contain)
        .accessibilityLabel("Main navigation")
    }

    private var canOpenTrial: Bool {
        state.editor == nil && !state.editorHasChanges && !state.hasQuickTaskDraft &&
            state.listEditing.field == nil && !state.listEditing.busy && state.listConfirmation == nil &&
            state.firstImport == nil && state.importSelection == nil && model.importID == nil &&
            !state.choosingFreePlan && model.offlineCopyTarget == nil && !state.isSigningInAgain &&
            !state.isAskingToQuit && !state.isChecking && state.changing.isEmpty
    }

    private func trialLink(_ trial: TrialStatus) -> some View {
        let owner = model.preferences
        let title = state.language.text(trial.label)
        return SidebarRow(icon: .info, title: title, isCollapsed: state.isCollapsed,
                          trialLabel: state.language.text(trial.spoken)) {
            guard canOpenTrial, model.preferences === owner, model.activeTrial == trial else { return }
            state.area = .settings
            state.settingsTopic = .subscription
        }
        .disabled(!canOpenTrial)
        .help(Text(title))
        .accessibilityIdentifier("trial-status")
    }

    private func link(_ area: WindowArea) -> some View {
        SidebarRow(icon: area.icon, title: state.language.text(area.title), isActive: state.area == area, isCollapsed: state.isCollapsed) {
            state.area = area
            if area == .settings { state.settingsTopic = nil }
        }
        .disabled(state.noteInPane != nil)
        .accessibilityAddTraits(state.area == area ? .isSelected : [])
    }
}

/// As in the logo of the web app: the address of SilentSuite's own server, or the name.
struct BrandName: View {
    let isHosted: Bool

    var body: some View {
        Group {
            if isHosted {
                Text("\(Text(verbatim: "app.").foregroundStyle(Look.primaryText))\(Text(verbatim: "silentsuite"))\(Text(verbatim: ".io").foregroundStyle(Look.primaryText))")
            } else {
                Text(verbatim: "SilentSuite")
            }
        }
        .tracking(-0.04 * TextSize.sm.points)
        .line(.sm, .semibold)
        .foregroundStyle(Look.foreground)
    }
}

private struct SidebarRow: View {
    let icon: Lucide
    let title: LocalizedStringResource
    var isActive = false
    let isCollapsed: Bool
    var hasHint = true
    var trialLabel: LocalizedStringResource?
    let action: () -> Void
    @Environment(Layers.self) private var layers
    @State private var frame = CGRect.zero
    @FocusState private var isFocused: Bool

    var body: some View {
        Button(action: action) {
            HStack(spacing: isCollapsed ? 0 : 12) {
                Icon(icon, 20)
                if !isCollapsed { Text(title).line(.sm, isActive ? .medium : .normal) }
                Spacer(minLength: 0)
            }
            .padding(8)
            .frame(minHeight: trialLabel == nil ? nil : 44)
        }
        .buttonStyle(RowFace(isActive: isActive, isTrial: trialLabel != nil))
        .focusMark(focused: isFocused, gap: 2)
        .accessibilityLabel(Text(trialLabel ?? title))
        .place($frame)
        .focused($isFocused)
        .onKeyPress(.return) {
            action()
            return .handled
        }
        .onHover(perform: showHint)
        .onChange(of: title) {
            if trialLabel != nil && layers.hint?.frame == frame { showHint(true) }
        }
        .onDisappear {
            if trialLabel != nil && layers.hint?.frame == frame { layers.hint = nil }
        }
        .onChange(of: isFocused) { showHint(isFocused && KeyUse.shared.isOn) }
    }

    /// The name, which is not beside the icon then.
    private func showHint(_ isOn: Bool) {
        guard hasHint else { return }
        layers.hint = isOn && isCollapsed
            ? Layers.Hint(side: .trailing, text: { String(localized: title) }, frame: frame) : nil
    }
}

private struct RowFace: ButtonStyle {
    let isActive: Bool
    let isTrial: Bool
    @State private var isHovered = false

    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .foregroundStyle(isTrial ? Color(light: 0xb45309, dark: 0xfbbf24) :
                                isActive ? Look.primaryText : isHovered ? Look.foreground : Look.muted)
            .background(isActive ? Look.primary.opacity(0.1) : isHovered ? Look.background : .clear,
                        in: .rect(cornerRadius: Look.Radius.md, style: .circular))
            .contentShape(.rect)
            .onHover { isHovered = $0 }
            .animation(.timingCurve(0.4, 0, 0.2, 1, duration: 0.15), value: isHovered)
    }
}

extension WindowArea {
    struct Words {
        let title: LocalizedStringResource
        let add: LocalizedStringResource
        let theDefault: LocalizedStringResource
        let delete: LocalizedStringResource
        let onlyAdmin: LocalizedStringResource
        let another: LocalizedStringResource
    }

    /// What the lists of the page are called. Without words it has none.
    var words: Words? {
        switch self {
        case .calendar:
            Words(title: "Calendars", add: "Add calendar", theDefault: "Default calendar", delete: "Delete calendar",
                  onlyAdmin: "Only an admin of this shared calendar can delete it.",
                  another: "Create another calendar before deleting.")
        case .tasks:
            Words(title: "Task Lists", add: "Add task list", theDefault: "Default task list", delete: "Delete task list",
                  onlyAdmin: "Only an admin of this shared task list can delete it.",
                  another: "Create another task list before deleting.")
        case .contacts:
            Words(title: "Address Books", add: "Add address book", theDefault: "Default address book",
                  delete: "Delete address book",
                  onlyAdmin: "Only an admin of this shared address book can delete it.",
                  another: "Create another address book before deleting.")
        case .notes:
            Words(title: "Notebooks", add: "Add notebook", theDefault: "Default notebook", delete: "Delete notebook",
                  onlyAdmin: "Only an admin of this shared notebook can delete it.",
                  another: "Create another notebook before deleting.")
        case .admin, .settings: nil
        }
    }
}

/// The lists of the current page, including notebooks.
private struct ListPanel: View {
    let model: AppModel
    let state: WindowState
    let words: WindowArea.Words

    var body: some View {
        let lists = self.lists
        let preferred = model.listChoices.defaults[state.area]
        let first = lists.first { $0.id == preferred && $0.canWrite }?.id
            ?? (state.area == .calendar ? lists.first(where: \.canWrite)?.id : nil)
        VStack(alignment: .leading, spacing: 0) {
            HStack {
                Text(state.language.text(words.title))
                    .textCase(.uppercase)
                    .tracking(0.05 * TextSize.px10.points)
                    .line(.px10, .semibold)
                    .foregroundStyle(Look.muted)
                    .accessibilityAddTraits(.isHeader)
                Spacer()
                IconButton(icon: .plus, name: words.add, kind: .tiny, size: 14, box: 18) {
                    state.listEditing.begin(model, area: state.area, lists: lists)
                }
                .disabled(state.noteInPane != nil || !state.listEditing.allowed(model) || state.listEditing.field != nil ||
                          (state.area == .notes && model.listChoices.firstNotebook.settingUp && model.notebooks.isEmpty))
            }
            .padding(.bottom, 4)
            if model.listChoices.failed {
                Button("Retry list preferences") { Task { await model.listChoices.load(model) } }
            }
            VStack(spacing: 2) {
                if state.area == .notes {
                    let all = state.selectedNotebooks.isEmpty
                    Button { state.changeNotebooks(model) { state.selectedNotebooks = [] } } label: {
                        HStack(spacing: 8) {
                            Icon(.layers, 14)
                            Text("All notebooks").line(.xs, .medium)
                        }
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .padding(6)
                        .contentShape(.rect)
                        .focusMark()
                    }
                    .buttonStyle(Bare())
                    .foregroundStyle(all ? Look.primaryText : Look.foreground)
                    .notebookSelection(all)
                    .accessibilityAddTraits(all ? .isSelected : [])
                }
                ForEach(lists, id: \.id) { list in
                    ListRow(model: model, state: state, list: list, words: words, isDefault: list.id == first,
                            count: state.area == .contacts ? model.contactCounts[list.id] ?? 0 : nil,
                            isShown: Binding(get: {
                                model.listChoices.hidden[state.area]?.contains(list.id) != true
                            }, set: { shown in
                                if state.area == .notes {
                                    state.changeNotebooks(model) {
                                        guard model.notebooks.contains(where: { $0.id == list.id }) else { return }
                                        model.listChoices.show(list.id, shown, in: .notes, model: model)
                                        if !shown { state.selectedNotebooks.remove(list.id) }
                                    }
                                } else {
                                    model.listChoices.show(list.id, shown, in: state.area, model: model)
                                }
                            }))
                }
                if let field = state.listEditing.field, field.area == state.area, field.list == nil {
                    NewListForm(model: model, editing: state.listEditing)
                        .padding(.horizontal, 4)
                        .padding(.vertical, 8)
                }
            }
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 8)
    }

    private var lists: [ItemList] {
        switch state.area {
        case .calendar: model.calendars.map { ItemList(id: $0.id, name: $0.name, color: $0.color, canWrite: $0.canWrite) }
        case .tasks: model.taskLists
        case .contacts: model.addressBooks
        case .notes: model.orderedNotebooks
        case .admin, .settings: []
        }
    }
}

private extension View {
    func notebookSelection(_ active: Bool) -> some View {
        background(active ? Look.primary.opacity(0.1) : .clear, in: .rect(cornerRadius: 4))
            .overlay(alignment: .leading) {
                if active { Look.primaryText.frame(width: 3).allowsHitTesting(false) }
            }
    }
}

private struct ListRow: View {
    let model: AppModel
    let state: WindowState
    let list: ItemList
    let words: WindowArea.Words
    let isDefault: Bool
    let count: Int?
    @Binding var isShown: Bool
    @Environment(Layers.self) private var layers
    @State private var isHovered = false
    @State private var frame = CGRect.zero
    @State private var id = UUID()

    @State private var controls: ListControls?
    @State private var choosingColor = false
    @State private var customColor = ""
    @State private var colorRevision: String?

    private var editing: ListEditing { state.listEditing }
    private var canEdit: Bool {
        editing.allowed(model) && editing.field == nil && controls?.canEdit == true && controls?.deleteBlock != .generated
    }

    private var selected: Bool { state.area == .notes && state.selectedNotebooks.contains(list.id) }

    private var visibilityHint: String {
        let access = list.canWrite ? "" : String(localized: "Read-only")
        guard state.area == .notes else { return access }
        let action = isShown ? String(localized: "Hide \(list.name)") : String(localized: "Show \(list.name)")
        return [access, action].filter { !$0.isEmpty }.joined(separator: ". ")
    }

    private var canCreateNote: Bool {
        state.area == .notes && list.canWrite && model.allowsNoteWrites && !model.hasEnded
    }

    private func createNote() {
        guard canCreateNote, model.listChoices.ready, editing.field == nil, state.editor == nil,
              !state.isSigningInAgain, !state.isAskingToQuit, !model.preferences.signingOut,
              model.notebooks.contains(where: { $0.id == list.id && $0.canWrite }) else { return }
        model.listChoices.show(list.id, true, in: .notes, model: model)
        guard state.writableNotebooks(model).contains(where: { $0.id == list.id }) else { return }
        state.revealNote(in: list.id)
        state.editor = .newNote(notebookID: list.id, fixed: true)
    }

    private var hint: LocalizedStringResource? {
        switch controls?.deleteBlock {
        case .lastOne: words.another
        case .notAdmin: words.onlyAdmin
        case .generated: "Managed by Birthdays."
        case .waitingChanges: "Wait for pending changes to sync."
        case .notLoaded, .unreadable: "This list could not be checked."
        case .readOnly: "Read-only"
        case nil: nil
        }
    }

    var body: some View {
        HStack(spacing: 8) {
            Toggle(list.name, isOn: $isShown)
                .disabled(!model.listChoices.ready)
                .toggleStyle(ColorBox(color: Color(hex: list.color)))
                .accessibilityHint(visibilityHint)
            if editing.field?.list?.id == list.id {
                ListNameField(model: model, editing: editing)
            } else if state.area == .notes {
                Button {
                    let additive = !NSEvent.modifierFlags.isDisjoint(with: [.control, .command])
                    if !additive, let event = NSApp.currentEvent, event.type == .leftMouseUp, event.clickCount > 1 { return }
                    state.chooseNotebook(list.id, additive: additive, model: model)
                } label: {
                    Text(list.name).line(.xs, selected ? .medium : .normal)
                        .foregroundStyle(selected ? Look.primaryText : isShown ? Look.foreground : Look.muted)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .contentShape(.rect)
                        .focusMark()
                }
                .buttonStyle(Bare())
                .disabled(!model.listChoices.ready)
                .onKeyPress(keys: [.return, .space], phases: [.down, .repeat]) { key in
                    if key.phase == .down {
                        state.chooseNotebook(list.id, additive: !key.modifiers.isDisjoint(with: [.control, .command]), model: model)
                    }
                    return .handled
                }
                .accessibilityIdentifier("notebook-filter-\(list.id)")
                .accessibilityAddTraits(selected ? .isSelected : [])
                .accessibilityHint(isShown ? "" : String(localized: "Show \(list.name)"))
                .accessibilityAction(named: Text(selected ? "Remove from selection" : "Add to selection")) {
                    state.chooseNotebook(list.id, additive: true, model: model)
                }
                .accessibilityAction(named: Text(isShown ? "Hide \(list.name)" : "Show \(list.name)")) {
                    isShown.toggle()
                }
            } else {
                Text(list.name)
                    .line(.xs)
                    .foregroundStyle(isShown ? Look.foreground : Look.muted)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .contentShape(.rect)
                    .onTapGesture { isShown.toggle() }
                    // The box has the name.
                    .accessibilityHidden(true)
            }
            if editing.unconfirmed.contains(list.id) {
                Icon(.triangleAlert, 12).foregroundStyle(Look.Shade.amber500)
                    .accessibilityLabel("Unconfirmed change")
            }
            if let count {
                Text(count, format: .number)
                    .monospacedDigit()
                    .line(.px10)
                    .foregroundStyle(Look.muted)
                    .accessibilityLabel("\(count) contacts")
            }
            HStack(spacing: 0) {
                if isDefault {
                    Icon(.star, 12, isFilled: true).foregroundStyle(Look.star)
                        .accessibilityHidden(false)
                        .accessibilityLabel(Text(words.theDefault))
                }
                Spacer(minLength: 0)
                if canCreateNote {
                    IconButton(icon: .plus, name: "New note in \(list.name)", kind: .tiny, size: 14, box: 24,
                               action: createNote)
                        .accessibilityIdentifier("sidebar-new-note-\(list.id)")
                        .disabled(editing.field != nil || !model.listChoices.ready || state.editor != nil)
                }
                MenuButton(name: "Open \(list.name) actions", width: state.area == .notes ? 212 : 176, isSmall: true,
                           hint: hint,
                           around: (frame, id)) { items } label: {
                    Icon(.ellipsis, 14, label: "Open \(list.name) actions").frame(width: 24, height: 24)
                }
                    .buttonStyle(IconFace(kind: .tiny))
                    .accessibilityLabel("Open \(list.name) actions")
            }
            .frame(width: canCreateNote ? (isDefault ? 64 : 48) : 40, height: 20)
        }
        .padding(4)
        .background(selected ? .clear : layers.isOpen(id) ? Look.border.opacity(0.5) : isHovered ? Look.background : .clear,
                    in: .rect(cornerRadius: Look.Radius.base, style: .circular))
        .onHover { isHovered = $0 }
        .help(list.canWrite ? "" : String(localized: "Read-only"))
        .notebookSelection(selected)
        .place($frame)
        .task(id: ControlRequest(list: list, generation: model.listGeneration, waiting: model.waiting.map(\.changeId))) {
            let current = try? await model.client.listControls(id: list.id)
            if !Task.isCancelled { controls = current }
        }
        .popover(isPresented: $choosingColor) {
            VStack(spacing: 8) {
                HStack(spacing: 4) {
                    let palette = WindowArea.calendar.palette
                    ForEach(palette.indices, id: \.self) { index in
                        let color = palette[index]
                        let selected = color.hex == list.color.lowercased()
                        Button { chooseColor(color.hex) } label: {
                            Circle().fill(Color(hex: color.hex)).frame(width: 20, height: 20)
                                .frame(width: 28, height: 28)
                                .overlay {
                                    if selected { Circle().strokeBorder(Look.primary, lineWidth: 2) }
                                }
                                .contentShape(.rect)
                        }
                        .buttonStyle(Bare())
                        .accessibilityLabel(Text(color.name))
                        .accessibilityAddTraits(selected ? .isSelected : [])
                    }
                }
                HStack {
                    ColorPicker("Custom color", selection: $customColor.rgb(fallback: list.color), supportsOpacity: false)
                    Button("Apply") { chooseColor(customColor) }
                        .disabled(customColor == list.color.lowercased())
                }
            }
            .padding(10)
        }
    }

    private func chooseColor(_ hex: String) {
        choosingColor = false
        guard canEdit, let colorRevision, controls?.revision == colorRevision, hex != list.color.lowercased() else { return }
        editing.send(model) {
            try await model.client.changeList(id: list.id, revision: colorRevision, name: nil, color: hex)
        }
    }

    private struct ControlRequest: Equatable {
        let list: ItemList
        let generation: Int
        let waiting: [String]
    }

    private var items: [WebMenu.Item] {
        // The confirmation and mutation must both use the revision displayed when this menu opened.
        let controls = self.controls
        var actions: [WebMenu.Item] = []
        if state.area == .notes {
            let owner = model.listChoices
            actions = [
                .init(icon: selected ? .check : .plus, title: selected ? "Remove from selection" : "Add to selection",
                      isOn: model.listChoices.ready) {
                    guard model.listChoices === owner else { return }
                    state.chooseNotebook(list.id, additive: true, model: model)
                },
                .init(icon: isShown ? .eyeOff : .eye, title: isShown ? "Hide notebook" : "Show notebook",
                      isOn: model.listChoices.ready) {
                    guard model.listChoices === owner, state.area == .notes else { return }
                    isShown.toggle()
                }
            ]
            if state.noteInPane != nil { return actions }
        }
        return actions + [
            .init(icon: .pencil, title: "Rename", isOn: canEdit) {
                guard canEdit, let controls, let account = model.account else { return }
                editing.field = .init(area: state.area, account: account, list: list, revision: controls.revision,
                                      color: list.color, name: list.name)
            },
            isDefault
                ? .init(icon: .star, title: words.theDefault, kind: .star, isOn: false, action: {})
                : .init(icon: .star, title: "Set as default",
                        isOn: list.canWrite && controls != nil && controls?.deleteBlock != .generated && model.listChoices.ready) {
                    model.listChoices.setDefault(list.id, in: state.area, model: model)
                },
            .init(icon: .palette, title: "Change color", isOn: canEdit) {
                customColor = list.color.lowercased()
                colorRevision = controls?.revision
                choosingColor = true
            },
            .init(icon: .trash2, title: words.delete, kind: .danger, isOn: canEdit && controls?.deleteBlock == nil) {
                guard canEdit, let controls else { return }
                Task { await editing.remove(model, list: list, controls: controls, words: words) }
            }
        ]
    }
}

/// The square of a list: full while the list is shown, and only its outline while it is hidden.
private struct ColorBox: ToggleStyle {
    let color: Color

    func makeBody(configuration: Configuration) -> some View {
        Button { configuration.isOn.toggle() } label: {
            Group {
                if configuration.isOn {
                    RoundedRectangle(cornerRadius: Look.Radius.sm, style: .circular).fill(color)
                } else {
                    RoundedRectangle(cornerRadius: Look.Radius.sm, style: .circular).strokeBorder(color, lineWidth: 2)
                }
            }
            .frame(width: 12, height: 12)
            .frame(width: 20, height: 20)
            .contentShape(.rect)
            .focusMark(color: Look.focusRing)
        }
        .buttonStyle(Bare())
        .accessibilityRepresentation {
            Toggle(isOn: configuration.$isOn) { configuration.label }.toggleStyle(.checkbox)
        }
    }
}

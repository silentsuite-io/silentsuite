// SPDX-License-Identifier: AGPL-3.0-only
import SwiftUI

/// The logo, the small month, the lists of the page, and the way to the other pages.
struct Sidebar: View {
    let model: AppModel
    let state: WindowState

    var body: some View {
        VStack(spacing: 0) {
            HStack(spacing: 8) {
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
                            .padding(.top, 1)
                            .overlay(alignment: .top) { Look.border.frame(height: 1) }
                        if state.area == .notes && !model.isLocked {
                            NotebookPanel(books: model.notebooks, state: state)
                        } else if let words = state.area.words {
                            ListPanel(model: model, state: state, words: words)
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

    private func link(_ area: WindowArea) -> some View {
        SidebarRow(icon: area.icon, title: area.title, isActive: state.area == area, isCollapsed: state.isCollapsed) {
            state.area = area
        }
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
    let action: () -> Void
    @Environment(Layers.self) private var layers
    @State private var frame = CGRect.zero
    @FocusState private var isFocused: Bool

    var body: some View {
        Button(action: action) {
            HStack(spacing: 12) {
                Icon(icon, 20)
                if !isCollapsed { Text(title).line(.sm, isActive ? .medium : .normal) }
                Spacer(minLength: 0)
            }
            .padding(8)
        }
        .buttonStyle(RowFace(isActive: isActive))
        .focusMark(focused: isFocused, gap: 2)
        .accessibilityLabel(Text(title))
        .place($frame)
        .focused($isFocused)
        .onKeyPress(.return) {
            action()
            return .handled
        }
        .onHover(perform: showHint)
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
    @State private var isHovered = false

    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .foregroundStyle(isActive ? Look.primaryText : isHovered ? Look.foreground : Look.muted)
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
        case .notes, .admin, .settings: nil
        }
    }
}

/// The calendars, the task lists or the address books.
private struct ListPanel: View {
    let model: AppModel
    let state: WindowState
    let words: WindowArea.Words

    var body: some View {
        let lists = self.lists
        // The core does not know which one the user chose. New events go to this one. For the other lists
        // the web app marks none until one was chosen.
        let first = state.area == .calendar ? lists.first(where: \.canWrite)?.id : nil
        VStack(alignment: .leading, spacing: 0) {
            HStack {
                Text(words.title)
                    .textCase(.uppercase)
                    .tracking(0.05 * TextSize.px10.points)
                    .line(.px10, .semibold)
                    .foregroundStyle(Look.muted)
                    .accessibilityAddTraits(.isHeader)
                Spacer()
                IconButton(icon: .plus, name: words.add, kind: .tiny, size: 14, box: 18) { NSAlert.sayNotYet() }
            }
            .padding(.bottom, 4)
            VStack(spacing: 2) {
                ForEach(lists, id: \.id) { list in
                    ListRow(list: list, words: words, isDefault: list.id == first, isLast: lists.count == 1,
                            count: state.area == .contacts ? model.contactCounts[list.id] ?? 0 : nil,
                            isShown: Binding(get: { !state.hidden.contains(list.id) }, set: { isShown in
                                if isShown { state.hidden.remove(list.id) } else { state.hidden.insert(list.id) }
                            }))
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
        case .notes, .admin, .settings: []
        }
    }
}

private struct ListRow: View {
    let list: ItemList
    let words: WindowArea.Words
    let isDefault: Bool
    let isLast: Bool
    let count: Int?
    @Binding var isShown: Bool
    @Environment(Layers.self) private var layers
    @State private var isHovered = false
    @State private var frame = CGRect.zero
    @State private var id = UUID()

    var body: some View {
        HStack(spacing: 8) {
            Toggle(list.name, isOn: $isShown)
                .toggleStyle(ColorBox(color: Color(hex: list.color)))
                .accessibilityHint(list.canWrite ? "" : String(localized: "Read-only"))
            Text(list.name)
                .line(.xs)
                .foregroundStyle(isShown ? Look.foreground : Look.muted)
                .frame(maxWidth: .infinity, alignment: .leading)
                .contentShape(.rect)
                .onTapGesture { isShown.toggle() }
                // The box has the name.
                .accessibilityHidden(true)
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
                MenuButton(name: "Open \(list.name) actions", width: 176, isSmall: true,
                           hint: !list.canWrite ? words.onlyAdmin : isLast ? words.another : nil,
                           around: (frame, id)) { items } label: {
                    Icon(.ellipsis, 14, label: "Open \(list.name) actions").frame(width: 24, height: 24)
                }
                    .buttonStyle(IconFace(kind: .tiny))
                    .accessibilityLabel("Open \(list.name) actions")
            }
            .frame(width: 40, height: 20)
        }
        .padding(4)
        .background(layers.isOpen(id) ? Look.border.opacity(0.5) : isHovered ? Look.background : .clear,
                    in: .rect(cornerRadius: Look.Radius.base, style: .circular))
        .onHover { isHovered = $0 }
        .help(list.canWrite ? "" : String(localized: "Read-only"))
        .place($frame)
    }

    private var items: [WebMenu.Item] {
        [
            .init(icon: .pencil, title: "Rename", action: NSAlert.sayNotYet),
            isDefault
                ? .init(icon: .star, title: words.theDefault, kind: .star, isOn: false, action: {})
                : .init(icon: .star, title: "Set as default", action: NSAlert.sayNotYet),
            .init(icon: .palette, title: "Change color", action: NSAlert.sayNotYet),
            .init(icon: .trash2, title: words.delete, kind: .danger, isOn: list.canWrite && !isLast,
                  action: NSAlert.sayNotYet),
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

/// Hiding a notebook excludes it from both the list and local search.
private struct NotebookPanel: View {
    let books: [ItemList]
    let state: WindowState

    var body: some View {
        VStack(alignment: .leading, spacing: 2) {
            Text("Notebooks").textCase(.uppercase).tracking(0.5)
                .line(.px10, .semibold).foregroundStyle(Look.muted)
                .accessibilityAddTraits(.isHeader)
            Button { state.notebook = nil } label: {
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
            .foregroundStyle(state.notebook == nil ? Look.primaryText : Look.foreground)
            .background(state.notebook == nil ? Look.primary.opacity(0.1) : .clear, in: .rect(cornerRadius: 4))
            .accessibilityAddTraits(state.notebook == nil ? .isSelected : [])
            ForEach(books, id: \.id) { book in
                let selected = state.notebook == book.id
                let visible = !state.hiddenNotebooks.contains(book.id)
                HStack(spacing: 8) {
                    Toggle(book.name, isOn: Binding(get: { visible }, set: { shown in
                        if shown {
                            state.hiddenNotebooks.remove(book.id)
                        } else {
                            state.hiddenNotebooks.insert(book.id)
                            if selected { state.notebook = nil }
                        }
                    }))
                    .toggleStyle(ColorBox(color: Color(hex: book.color)))
                    Button { state.chooseNotebook(book.id) } label: {
                        Text(book.name).line(.xs, selected ? .medium : .normal)
                            .foregroundStyle(selected ? Look.primaryText : visible ? Look.foreground : Look.muted)
                            .frame(maxWidth: .infinity, alignment: .leading)
                            .contentShape(.rect)
                            .focusMark()
                    }
                    .buttonStyle(Bare())
                    .accessibilityAddTraits(selected ? .isSelected : [])
                }
                .padding(4)
                .background(selected ? Look.primary.opacity(0.1) : .clear, in: .rect(cornerRadius: 4))
            }
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 8)
    }
}

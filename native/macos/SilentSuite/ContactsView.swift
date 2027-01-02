// SPDX-License-Identifier: AGPL-3.0-only
import SwiftUI

/// The contacts of all address books that are shown, and the card of the selected one.
struct ContactsView: View {
    let model: AppModel
    let state: WindowState
    let owner: AccountPreferences

    private struct Search: Equatable {
        let text: String
        let generation: Int
        let retry: Int
    }

    @State private var retry = 0
    @State private var matches: Set<String>?
    @State private var searchFailed = false
    @State private var selection: String?
    @State private var favorites = false
    @State private var hovered: String?
    @State private var wide = false
    @FocusState private var listFocused: Bool

    var body: some View {
        let hidden = model.listChoices.hidden[.contacts] ?? []
        let visible = model.contacts.filter { !hidden.contains($0.bookId) }
        let search = Search(text: state.search, generation: model.contactsGeneration, retry: retry)
        let shown = visible.filter {
            (!favorites || $0.favorite) && (search.text.isEmpty || matches?.contains($0.id) == true)
        }
        let selected = visible.first { $0.id == selection }
        VStack(alignment: .leading, spacing: 12) {
            HStack(spacing: 8) {
                HStack(spacing: 0) {
                    filter("All", false)
                    filter("Favorites", true)
                }
                .padding(4)
                .background(Look.surface, in: .rect(cornerRadius: 8))
                if !model.contactsFailed, !model.addressBooks.isEmpty {
                    let total = model.contactCounts.values.reduce(0, +)
                    Text(state.language.text(total == 1 ? "1 contact" : "\(total) contacts"))
                        .line(.sm).monospacedDigit().foregroundStyle(Look.muted)
                }
                Spacer(minLength: 0)
                Button { state.createNew(model) } label: {
                    HStack(spacing: 6) {
                        Icon(.plus, 16)
                        if wide { Text("New Contact") }
                    }
                }
                .buttonStyle(WebButton(kind: .main, calendar: true))
                .disabled(!state.canCreateNew(model))
                .accessibilityLabel("New Contact")
                .hint { wide ? nil : String(localized: "New Contact") }
            }
            .onGeometryChange(for: Bool.self, of: { $0.size.width >= 768 }) { wide = $0 }
            if searchFailed && !search.text.isEmpty {
                HStack {
                    Text("Could Not Load Your Data").paragraph(.sm)
                    Button("Try Again") { retry += 1 }
                        .buttonStyle(WebButton(isSmall: true))
                }
            }
            if searchFailed && !search.text.isEmpty && selected == nil {
                Spacer()
            } else if shown.isEmpty && selected == nil {
                if !search.text.isEmpty && matches == nil {
                    ProgressView().frame(maxWidth: .infinity, maxHeight: .infinity)
                } else if !search.text.isEmpty {
                    EmptyPage(.search, "No Results")
                } else if favorites {
                    EmptyPage(.star, state.language.text("No favorite contacts"),
                              state.language.text("Star a contact to see it here."))
                } else {
                    EmptyPage(.users, "No Contacts")
                }
            } else {
                GeometryReader { space in
                    // Use the available content, so expanding the sidebar can switch to one pane.
                    let split = space.size.width >= 640
                    let width: CGFloat = 312
                    // One Tab loop for the list and the card. A split view traps focus after the last link.
                    HStack(spacing: 0) {
                        if split || selected == nil {
                            list(shown)
                                .frame(width: split ? width : nil)
                                .focusSection()
                        }
                        if let contact = selected {
                            ContactCard(model: model, state: state, contact: contact, language: state.language, compact: !split,
                                        changing: state.changing.contains(contact.id),
                                        back: {
                                            selection = nil
                                            listFocused = true
                                        },
                                        edit: { open(contact) }, toggleFavorite: { toggleFavorite(contact) })
                                .id(contact.id)
                                // The card's ScrollView already reserves space for a non-overlay scroller.
                                .padding(.leading, split ? 32 : 0)
                                .focusSection()
                        } else if split {
                            EmptyPage(.users, state.language.text("Select a contact"),
                                      state.language.text("Choose a contact from the list to view their details."))
                                .padding(.leading, 32)
                        }
                    }
                    .frame(width: space.size.width, height: space.size.height)
                }
            }
        }
        .padding([.horizontal, .bottom], Look.Layout.contentPadding)
        .disabled(model.contactsFailed)
        .accessibilityHidden(true, isEnabled: model.contactsFailed)
        .onAppear {
            guard let link = state.linkedContact else { return }
            state.linkedContact = nil
            guard link.owner == ObjectIdentifier(owner), owner === model.preferences, !model.isLocked,
                  !model.contactsFailed, model.listChoices.ready, visible.contains(where: { $0.id == link.id })
            else { return }
            selection = link.id
        }
        .task {
            guard !Task.isCancelled, owner === model.preferences, !model.isLocked else { return }
            if model.addressBooks.isEmpty || model.contactsFailed { await model.readContacts() }
        }
        .task(id: search) {
            guard !Task.isCancelled, owner === model.preferences, !model.isLocked else { return }
            guard !search.text.isEmpty else {
                matches = nil
                searchFailed = false
                return
            }
            // Only the core can search secondary numbers, addresses and structured names.
            let rows = try? await model.client.contacts(search: search.text)
            guard !Task.isCancelled, owner === model.preferences, !model.isLocked,
                  search.generation == model.contactsGeneration, state.search == search.text else { return }
            matches = rows.map { Set($0.map(\.id)) }
            searchFailed = rows == nil
        }
    }

    private func filter(_ title: LocalizedStringResource, _ value: Bool) -> some View {
        let selected = favorites == value
        return Button { favorites = value } label: {
            Text(state.language.text(title))
                .line(.sm).foregroundStyle(selected ? .white : Look.muted)
                .padding(.horizontal, 12).frame(height: 44)
                .background(selected ? Look.primaryStrong : .clear, in: .rect(cornerRadius: 6))
                .contentShape(.rect)
                .focusMark(gap: 2, color: Look.focusRing)
        }
        .buttonStyle(Bare())
        .accessibilityAddTraits(selected ? .isSelected : [])
    }

    private func list(_ shown: [ContactEntry]) -> some View {
        // Filtering can remove a row without closing the open card.
        let current = shown.first { $0.id == selection }
        let binding = Binding<String?>(get: { current?.id }, set: { id in
            if let id {
                selection = id
            } else if current != nil {
                selection = nil
            }
        })
        return List(shown, id: \.id, selection: binding) { contact in
            row(contact)
                .background { Look.background.padding(.horizontal, -32).padding(.bottom, -2).allowsHitTesting(false) }
                .listRowBackground(Look.background)
                .listRowSeparator(.hidden)
                .listRowInsets(EdgeInsets(top: 0, leading: 0, bottom: 2, trailing: 0))
        }
        .listStyle(.plain)
        .contentMargins(.horizontal, 0, for: .scrollContent)
        .scrollContentBackground(.hidden)
        .focused($listFocused)
        .accessibilityLabel("Contacts")
        .contextMenu(forSelectionType: String.self) { ids in
            let contact = shown.first { $0.id == ids.first }
            Group {
                Button("Edit") { open(contact) }
                Button(contact?.favorite == true ? "Remove from Favorites" : "Add to Favorites") {
                    if let contact { toggleFavorite(contact) }
                }
            }
            .disabled(contact?.canWrite != true)
        } primaryAction: { ids in
            open(shown.first { $0.id == ids.first })
        }
        .onKeyPress(.return) {
            guard let current else { return .ignored }
            open(current)
            return .handled
        }
    }

    private func editable(_ contact: ContactEntry) -> Bool {
        owner === model.preferences && !owner.signingOut && !model.isLocked && !model.contactsFailed &&
            contact.canWrite && !state.navigationBlocked && state.editor == nil &&
            !state.changing.contains(contact.id) &&
            model.contacts.contains(contact) && model.listChoices.hidden[.contacts]?.contains(contact.bookId) != true
    }

    private func open(_ contact: ContactEntry?) {
        if let contact, editable(contact) { state.editor = .contact(id: contact.id) }
    }

    private func toggleFavorite(_ contact: ContactEntry) {
        let session = model.session
        Task {
            guard model.session == session, editable(contact) else { return }
            await state.change(contact.id, contact.name, read: model.readContacts) {
                try await model.client.setContactFavorite(
                    contactId: contact.id, revision: contact.revision, favorite: !contact.favorite)
            }
        }
    }

    private func row(_ contact: ContactEntry) -> some View {
        let selected = selection == contact.id
        return HStack(spacing: 12) {
            StoredAvatar(client: model.client, contact: contact, size: 36)
            VStack(alignment: .leading, spacing: 0) {
                Text(verbatim: contact.name)
                    .inter(.sm, .medium).lineLimit(2)
                    .foregroundStyle(Look.foreground)
                let detail = contact.email.isEmpty ? contact.phone : contact.email
                if !detail.isEmpty {
                    Text(verbatim: detail).line(.xs).foregroundStyle(Look.muted)
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            if contact.waiting {
                ColorDot(color: .secondary, isWaiting: true, size: 8)
            }
            FavoriteButton(contact: contact, language: state.language, inList: true) { toggleFavorite(contact) }
                .disabled(state.changing.contains(contact.id))
        }
        .padding(.vertical, 11)
        .padding(.horizontal, 13)
        .panel(selected ? Look.Shade.accent600.opacity(0.15) : hovered == contact.id ? Look.surface : .clear,
               line: selected ? Look.accentLine500.opacity(0.3) : .clear, radius: 8)
        .onHover { inside in
            if inside { hovered = contact.id } else if hovered == contact.id { hovered = nil }
        }
    }
}

struct FavoriteButton: View {
    let contact: ContactEntry
    let language: AppLanguage
    let inList: Bool
    let action: () -> Void

    var body: some View {
        let title: LocalizedStringResource = contact.favorite ? "Remove from Favorites" : "Add to Favorites"
        let named: LocalizedStringResource = contact.favorite
            ? "Remove \(contact.name) from favorites" : "Add \(contact.name) to favorites"
        let label = language.text(inList ? named : title)
        return Button(action: action) {
            Icon(.star, 20, isFilled: contact.favorite, label: label)
                .foregroundStyle(Color(light: 0x92400e, dark: 0xfbbf24))
                .frame(width: 44, height: 44)
                .contentShape(.rect)
                .focusMark(gap: 0, color: Look.focusRing)
        }
        .buttonStyle(Bare())
        // The card has the same button. From a row of the list, macOS 27 does not let the Tab key go on.
        .skippedByTab(inList)
        .accessibilityLabel(Text(label))
        .hint(label)
        .disabled(!contact.canWrite)
    }
}

/// The photo of a stored contact, or its initials.
struct StoredAvatar: View {
    let client: CoreClient
    let contact: ContactEntry
    let size: CGFloat
    @State private var photo: Data?

    var body: some View {
        ContactAvatar(name: contact.name, given: contact.given, family: contact.family,
                      photo: photo, size: size, isGroup: contact.isGroup, stored: true)
            .task(id: contact) {
                let loaded = contact.hasPhoto ? try? await client.contactPhoto(contactId: contact.id) : nil
                guard !Task.isCancelled else { return }
                photo = loaded
            }
    }
}

struct ContactAvatar: View {
    let name: String
    let given: String
    let family: String
    let photo: Data?
    let size: CGFloat
    var isGroup = false
    var stored = false

    var body: some View {
        Group {
            if let photo, let image = NSImage(data: photo) {
                Image(nsImage: image).resizable().scaledToFill()
            } else {
                let style = contactAvatarStyle(name: name, given: given, family: family)
                Circle().fill(stored ? Color(hex: style.background) : Look.surface).overlay {
                    if !stored && (isGroup || name.trimmingCharacters(in: .whitespaces).isEmpty) {
                        Image(systemName: isGroup ? "person.2.fill" : "person.fill")
                    } else {
                        Text(verbatim: style.initials)
                    }
                }
                .font(stored ? Inter.font(size == 36 ? 14 : 24, .semibold) : .system(size: size * 0.4))
                .foregroundStyle(stored ? Color.white : .secondary)
            }
        }
        .frame(width: size, height: size)
        .clipShape(.circle)
        .accessibilityHidden(true)
    }
}

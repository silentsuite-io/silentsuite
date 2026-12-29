// SPDX-License-Identifier: AGPL-3.0-only
import SwiftUI

/// The contacts of all address books that are shown, and the card of the selected one.
struct ContactsView: View {
    let model: AppModel
    let state: WindowState
    @State private var selection: String?

    var body: some View {
        let shown = model.contacts.filter { model.listChoices.hidden[.contacts]?.contains($0.bookId) != true }
        // Keep both columns in the window's Tab order. A split view creates a separate
        // key loop for the card, trapping focus after the last contact link.
        HStack(spacing: 0) {
            List(shown, id: \.id, selection: $selection) { row($0) }
                .scrollContentBackground(.hidden)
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
                    guard let contact = shown.first(where: { $0.id == selection }) else { return .ignored }
                    open(contact)
                    return .handled
                }
                .frame(minWidth: 200, idealWidth: 320, maxWidth: 384)
                .focusSection()
            Look.border.frame(width: 1)
            Group {
                if let contact = shown.first(where: { $0.id == selection }) {
                    ContactCard(model: model, contact: contact, edit: { open(contact) },
                                toggleFavorite: { toggleFavorite(contact) })
                        .id(contact.id)
                } else {
                    Color.clear
                }
            }
            .frame(minWidth: 320, maxWidth: .infinity, maxHeight: .infinity)
            .focusSection()
        }
        .overlay {
            if shown.isEmpty {
                if state.search.isEmpty {
                    EmptyPage(.users, "No Contacts")
                } else {
                    EmptyPage(.search, "No Results")
                }
            }
        }
        .task(id: state.search) { await model.findContacts(state.search) }
    }

    private func open(_ contact: ContactEntry?) {
        if let contact, contact.canWrite { state.editor = .contact(id: contact.id) }
    }

    private func toggleFavorite(_ contact: ContactEntry) {
        Task {
            await state.change(contact.id, contact.name, read: model.readContacts) {
                try await model.client.setContactFavorite(
                    contactId: contact.id, revision: contact.revision, favorite: !contact.favorite)
            }
        }
    }

    private func row(_ contact: ContactEntry) -> some View {
        HStack(spacing: 8) {
            StoredAvatar(client: model.client, contact: contact, size: 28)
            VStack(alignment: .leading) {
                Text(contact.name)
                let detail = contact.email.isEmpty ? contact.phone : contact.email
                if !detail.isEmpty {
                    Text(detail)
                        .inter(.xs)
                        .foregroundStyle(.secondary)
                }
            }
            Spacer()
            if contact.waiting {
                ColorDot(color: .secondary, isWaiting: true, size: 8)
            }
            if contact.favorite {
                Image(systemName: "star.fill")
                    .foregroundStyle(.yellow)
                    .accessibilityLabel("Favorite")
            }
        }
        .lineLimit(1)
        .padding(.vertical, 2)
    }
}

private struct ContactCard: View {
    let model: AppModel
    private var client: CoreClient { model.client }
    let contact: ContactEntry
    let edit: () -> Void
    let toggleFavorite: () -> Void
    @State private var details: ContactDetails?
    @State private var hasFailed = false

    var body: some View {
        VStack(spacing: 0) {
            header
            if let details {
                Form { sections(details) }
                    .formStyle(.grouped)
                    .scrollContentBackground(.hidden)
                    .textSelection(.enabled)
            } else if hasFailed {
                EmptyPage(.triangleAlert, "Could Not Load Your Data")
            } else {
                Spacer()
            }
        }
        .task(id: contact) {
            do {
                let loaded = try await client.contactDetails(contactId: contact.id)
                guard !Task.isCancelled else { return }
                details = loaded
                hasFailed = false
            } catch {
                guard !Task.isCancelled else { return }
                details = nil
                hasFailed = true
            }
        }
    }

    private var header: some View {
        HStack(spacing: 12) {
            StoredAvatar(client: client, contact: contact, size: 56)
            VStack(alignment: .leading) {
                Text(contact.name)
                    .inter(.lg, .semibold)
                    .accessibilityIdentifier("card")
                let work = [details?.draft.jobTitle ?? "", contact.company].filter { !$0.isEmpty && $0 != contact.name }
                if !work.isEmpty {
                    Text(work.joined(separator: ", ")).foregroundStyle(.secondary)
                }
            }
            Spacer()
            if contact.canWrite {
                let title: LocalizedStringKey = contact.favorite ? "Remove from Favorites" : "Add to Favorites"
                Button(title, systemImage: contact.favorite ? "star.fill" : "star", action: toggleFavorite)
                    .labelStyle(.iconOnly)
                    .buttonStyle(.borderless)
                    .help(title)
                Button("Edit", action: edit)
            }
        }
        .padding([.top, .horizontal], 20)
    }

    @ViewBuilder private func sections(_ details: ContactDetails) -> some View {
        let draft = details.draft
        if !draft.middle.isEmpty || draft.departments.contains(where: { !$0.isEmpty }) {
            Section {
                if !draft.middle.isEmpty { LabeledContent("Middle name", value: draft.middle) }
                ForEach(Array(draft.departments.enumerated()), id: \.offset) { _, department in
                    if !department.isEmpty { LabeledContent("Department", value: department) }
                }
            }
        }
        if !draft.phones.isEmpty {
            Section {
                ForEach(Array(draft.phones.enumerated()), id: \.offset) { _, row in
                    LabeledContent(RowKind.name(row.kind)) {
                        link("tel", row.value.filter { "+*#0123456789".contains($0) }, row.value)
                    }
                }
            }
        }
        if !draft.emails.isEmpty {
            Section {
                ForEach(Array(draft.emails.enumerated()), id: \.offset) { _, row in
                    LabeledContent(RowKind.name(row.kind)) { link("mailto", row.value, row.value) }
                }
            }
        }
        ForEach(Array(draft.addresses.enumerated()), id: \.offset) { _, row in
            if row.poBox.isEmpty && row.secondLine.isEmpty {
                Section { LabeledContent(RowKind.name(row.kind), value: row.text) }
            } else {
                Section(RowKind.name(row.kind)) {
                    if !row.text.isEmpty { Text(row.text) }
                    if !row.poBox.isEmpty { LabeledContent("PO box", value: row.poBox) }
                    if !row.secondLine.isEmpty { LabeledContent("Address line 2", value: row.secondLine) }
                }
            }
        }
        if let born = draft.born {
            Section { LabeledContent("Birthday", value: born.shownText) }
        }
        if !draft.notes.isEmpty {
            Section { Text(draft.notes) }
        }
        if !draft.labels.isEmpty {
            Section("Labels") {
                ForEach(Array(draft.labels.enumerated()), id: \.offset) { _, label in
                    LabelChip(model: model, label: label)
                }
            }
        }
        if !draft.more.isEmpty {
            Section("More fields") {
                ForEach(Array(draft.more.enumerated()), id: \.offset) { _, row in
                    LabeledContent(row.displayTitle) {
                        if row.field == "kind" && row.value.caseInsensitiveCompare("org") == .orderedSame {
                            Text("Organization")
                        } else if let url = row.link {
                            Link(destination: url) { Text(verbatim: row.value) }
                        } else {
                            Text(verbatim: row.value)
                        }
                    }
                    .fixedSize(horizontal: false, vertical: true)
                }
            }
        }
        if !details.otherFields.isEmpty {
            Section("Other fields") {
                ForEach(Array(details.otherFields.enumerated()), id: \.offset) { _, row in
                    LabeledContent(row.name) { Text(verbatim: row.value) }
                        .fixedSize(horizontal: false, vertical: true)
                }
            }
        }
    }

    /// The card may have come from somebody else, so only the address goes into the link.
    @ViewBuilder private func link(_ scheme: String, _ address: String, _ text: String) -> some View {
        let safe = address.addingPercentEncoding(withAllowedCharacters: .alphanumerics.union(.init(charactersIn: "+*@.-_")))
        if let safe, !address.isEmpty, let url = URL(string: scheme + ":" + safe) {
            Link(text, destination: url)
        } else {
            Text(text)
        }
    }
}

/// The photo of a stored contact, or its initials.
private struct StoredAvatar: View {
    let client: CoreClient
    let contact: ContactEntry
    let size: CGFloat
    @State private var photo: Data?

    var body: some View {
        ContactAvatar(name: contact.name, photo: photo, size: size, isGroup: contact.isGroup)
            .task(id: contact) {
                photo = contact.hasPhoto ? try? await client.contactPhoto(contactId: contact.id) : nil
            }
    }
}

struct ContactAvatar: View {
    let name: String
    let photo: Data?
    let size: CGFloat
    var isGroup = false

    var body: some View {
        Group {
            if let photo, let image = NSImage(data: photo) {
                Image(nsImage: image).resizable().scaledToFill()
            } else {
                Circle().fill(Look.surface).overlay {
                    if isGroup || initials.isEmpty {
                        Image(systemName: isGroup ? "person.2.fill" : "person.fill")
                    } else {
                        Text(initials)
                    }
                }
                .font(.system(size: size * 0.4))
                .foregroundStyle(.secondary)
            }
        }
        .frame(width: size, height: size)
        .clipShape(.circle)
        .accessibilityHidden(true)
    }

    private var initials: String {
        let words = name.split(separator: " ")
        let ends = words.count > 1 ? [words[0], words[words.count - 1]] : words
        return ends.compactMap { $0.first.map(String.init) }.joined().uppercased()
    }
}

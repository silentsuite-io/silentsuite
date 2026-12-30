// SPDX-License-Identifier: AGPL-3.0-only
import SwiftUI

struct ContactCard: View {
    let model: AppModel
    let state: WindowState
    private var client: CoreClient { model.client }
    let contact: ContactEntry
    let language: AppLanguage
    let compact: Bool
    let changing: Bool
    let back: () -> Void
    let edit: () -> Void
    let toggleFavorite: () -> Void
    @State private var details: ContactDetails?
    @State private var hasFailed = false

    var body: some View {
        ScrollView {
            VStack(spacing: 0) {
                header
                if let details, details.revision == contact.revision {
                    VStack(alignment: .leading, spacing: 20) { sections(details) }
                        .textSelection(.enabled)
                } else if hasFailed {
                    EmptyPage(.triangleAlert, "Could Not Load Your Data")
                }
                if !contact.waiting, let details {
                    NoteLinks(model: model, state: state,
                              source: .contact(id: contact.id, revision: contact.revision, book: contact.bookId))
                        .disabled(details.revision != contact.revision)
                }
            }
            .foregroundStyle(Look.foreground)
            .frame(maxWidth: .infinity)
        }
        .task(id: contact) {
            let owner = model.preferences
            let loaded = try? await client.contactDetails(contactId: contact.id)
            guard !Task.isCancelled, owner === model.preferences, !model.isLocked else { return }
            if let loaded, loaded.contactId == contact.id, loaded.revision == contact.revision {
                details = loaded
                hasFailed = false
            } else {
                details = nil
                hasFailed = true
            }
        }
    }

    private var header: some View {
        VStack(spacing: 0) {
            HStack(spacing: 4) {
                if compact {
                    IconButton(icon: .arrowLeft, name: language.text("Back"), action: back)
                        .accessibilityIdentifier("contacts-back")
                        .keyboardShortcut(.cancelAction)
                }
                Spacer()
                FavoriteButton(contact: contact, language: language, inList: false, action: toggleFavorite)
                    .disabled(changing)
                if contact.canWrite {
                    // Delete stays in the editor, which owns revision conflicts and pending changes.
                    IconButton(icon: .pencil, name: language.text("Edit"), kind: .quiet, box: 28, action: edit)
                        .help(Text(language.text("Edit")))
                        .disabled(changing)
                }
            }
            StoredAvatar(client: client, contact: contact, size: 64)
                .padding(.top, 8)
                .padding(.bottom, 12)
            Text(verbatim: contact.name)
                .paragraph(.lg, .semibold)
                .accessibilityIdentifier("card")
            if let details, details.revision == contact.revision {
                let title = details.draft.jobTitle
                let company = contact.company == contact.name ? "" : contact.company
                if !title.isEmpty || !company.isEmpty {
                    let subtitle = title.isEmpty ? company : company.isEmpty ? title :
                        language.string("\(title) at \(company)")
                    Text(verbatim: subtitle).paragraph(.sm).foregroundStyle(Look.muted)
                }
            }
        }
        .multilineTextAlignment(.center)
        .padding(.bottom, 24)
    }

    private func section<Content: View>(_ icon: Lucide, _ title: LocalizedStringResource,
                                        @ViewBuilder content: () -> Content) -> some View {
        VStack(alignment: .leading, spacing: 6) {
            HStack(spacing: 8) {
                Icon(icon, 16)
                Text(language.text(title)).textCase(.uppercase).line(.xs, .medium)
                    .accessibilityAddTraits(.isHeader)
            }
            .foregroundStyle(Look.muted)
            .padding(.bottom, 2)
            content()
        }
        .inter(.sm)
        .tint(Look.foreground)
        .buttonStyle(.borderless)
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(.horizontal, 17)
        .padding(.vertical, 13)
        .panel(Look.surface, radius: 8)
    }

    private func field<Content: View>(_ label: String, @ViewBuilder value: () -> Content) -> some View {
        HStack(alignment: .firstTextBaseline, spacing: 4) {
            HStack(alignment: .firstTextBaseline, spacing: 0) {
                Text(verbatim: label)
                Text(verbatim: ":")
            }
            .foregroundStyle(Look.muted)
            value()
        }
        .frame(minHeight: 20)
        .fixedSize(horizontal: false, vertical: true)
    }

    @ViewBuilder private func sections(_ details: ContactDetails) -> some View {
        let draft = details.draft
        if !draft.phones.isEmpty {
            section(.phone, "Phone") {
                ForEach(Array(draft.phones.enumerated()), id: \.offset) { _, row in
                    field(row.kind == "cell" ? language.string("Cell") : RowKind.name(row.kind)) {
                        link("tel", row.value.filter { "+*#0123456789".contains($0) }, row.value)
                    }
                }
            }
        }
        if !draft.emails.isEmpty {
            section(.mail, "Email") {
                ForEach(Array(draft.emails.enumerated()), id: \.offset) { _, row in
                    let kind = RowKind.name(row.kind)
                    field(kind) {
                        link("mailto", row.value, row.value)
                            .accessibilityLabel(Text(verbatim: kind + ", " + language.string("Email address")))
                            .accessibilityValue(Text(verbatim: row.value))
                            .accessibilityIdentifier(row.value)
                    }
                }
            }
        }
        if !draft.addresses.isEmpty {
            section(.mapPin, "Address") {
                ForEach(Array(draft.addresses.enumerated()), id: \.offset) { _, row in
                    let parts = [row.street, row.city, row.region, row.postalCode, row.country]
                    let address = parts.filter { !$0.isEmpty }.joined(separator: ", ")
                    if !address.isEmpty {
                        field(RowKind.name(row.kind)) { Text(verbatim: address) }
                    } else {
                        Text(verbatim: RowKind.name(row.kind)).foregroundStyle(Look.muted)
                    }
                    if !row.poBox.isEmpty { field(language.string("PO box")) { Text(verbatim: row.poBox) } }
                    if !row.secondLine.isEmpty {
                        field(language.string("Address line 2")) { Text(verbatim: row.secondLine) }
                    }
                }
            }
        }
        if !draft.company.isEmpty || !draft.jobTitle.isEmpty || draft.departments.contains(where: { !$0.isEmpty }) {
            section(.building2, "Work") {
                if !draft.company.isEmpty {
                    field(language.string("Organization")) { Text(verbatim: draft.company) }
                }
                if !draft.jobTitle.isEmpty {
                    field(language.string("Job title")) { Text(verbatim: draft.jobTitle) }
                }
                ForEach(Array(draft.departments.enumerated()), id: \.offset) { _, department in
                    if !department.isEmpty { field(language.string("Department")) { Text(verbatim: department) } }
                }
            }
        }
        if !draft.middle.isEmpty || draft.born != nil || !draft.notes.isEmpty {
            section(.user, "Personal") {
                if !draft.middle.isEmpty { field(language.string("Middle name")) { Text(verbatim: draft.middle) } }
                if let born = draft.born {
                    HStack {
                        Text(language.text("Birthday")).foregroundStyle(Look.muted)
                        Text(verbatim: born.shownText)
                    }
                }
                if !draft.notes.isEmpty { Text(verbatim: draft.notes).paragraph(.sm) }
            }
        }
        if !draft.labels.isEmpty {
            section(.tag, "Labels") {
                ForEach(Array(draft.labels.enumerated()), id: \.offset) { _, label in
                    LabelChip(model: model, label: label)
                }
            }
        }
        if !draft.more.isEmpty {
            section(.list, "More fields") {
                ForEach(Array(draft.more.enumerated()), id: \.offset) { _, row in
                    field(row.displayTitle) {
                        if row.field == "kind" && row.value.caseInsensitiveCompare("org") == .orderedSame {
                            Text("Organization")
                        } else if let url = row.link {
                            Link(destination: url) { Text(verbatim: row.value) }
                        } else {
                            Text(verbatim: row.value)
                        }
                    }
                }
            }
        }
        if !details.otherFields.isEmpty {
            section(.file, "Other fields") {
                ForEach(Array(details.otherFields.enumerated()), id: \.offset) { _, row in
                    field(row.name) { Text(verbatim: row.value) }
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

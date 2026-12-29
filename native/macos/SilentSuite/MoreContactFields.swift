// SPDX-License-Identifier: AGPL-3.0-only
import SwiftUI

extension ContactField {
    // These are the core's property keys. A translated title never becomes part of the card.
    static let keys = [
        "nickname", "phoneticGiven", "phoneticMiddle", "phoneticFamily", "role", "website",
        "social", "im", "anniversary", "gender", "relationship", "language", "timezone",
        "coordinates", "date", "calendar", "availability", "calendarAddress", "kind", "member",
        "pronouns", "expertise", "hobby", "interest", "birthplace", "deathplace", "deathdate",
        "directory", "mailer", "sortName", "agent", "deliveryLabel"
    ]

    static func title(_ key: String) -> String {
        NSLocalizedString("contact.field." + key, value: key, comment: "Contact property")
    }

    static func label(_ key: String) -> String {
        NSLocalizedString("contact.type." + key, value: key, comment: "Contact property label")
    }

    var choices: [String]? {
        switch field {
        case "website": ["home", "work", "other"]
        case "relationship": [
            "spouse", "child", "parent", "sibling", "friend", "partner", "kin", "co-worker",
            "colleague", "emergency", "contact", "acquaintance", "met", "co-resident", "neighbor",
            "muse", "crush", "date", "sweetheart", "me", "agent", "other"
        ]
        default: nil
        }
    }

    var displayTitle: String {
        let title = Self.title(field)
        guard !kind.isEmpty else { return title }
        let label = Self.label(kind)
        return "\(title) (\(label))"
    }

    // Only the web client's link fields and external schemes are actionable.
    var link: URL? {
        guard ["website", "social", "im", "calendar", "availability", "calendarAddress", "directory"].contains(field),
              let url = URL(string: value), let scheme = url.scheme?.lowercased(),
              ["https", "http", "mailto", "tel"].contains(scheme) else { return nil }
        return url
    }
}

struct MoreContactFields: View {
    @Binding var form: ContactForm
    @FocusState private var focused: UUID?

    private var available: [String] {
        ContactField.keys.filter { key in
            !["kind", "gender", "anniversary"].contains(key) || !form.more.contains { $0.value.field == key }
        }
    }

    var body: some View {
        Section {
            ForEach($form.more) { row in
                field(row.value, id: row.id)
            }
            Picker("More fields", selection: Binding(get: { "" }, set: { add($0) })) {
                Text("Add field").tag("")
                ForEach(available, id: \.self) { key in
                    Text(ContactField.title(key)).tag(key)
                }
            }
            .pickerStyle(.menu)
            .accessibilityIdentifier("contact-add-field")
        }
    }

    private func add(_ key: String) {
        guard available.contains(key) else { return }
        let row = ContactForm.Row(value: ContactField(storedRow: nil, field: key, kind: "", value: ""))
        form.more.append(row)
        focused = row.id
    }

    private func field(_ binding: Binding<ContactField>, id: UUID) -> some View {
        let row = binding.wrappedValue
        let title = ContactField.title(row.field)
        return VStack(alignment: .leading, spacing: 6) {
            HStack {
                Text(title)
                Spacer()
                Button("Remove \(title)", systemImage: "minus.circle") {
                    form.more.removeAll { $0.id == id }
                }
                .labelStyle(.iconOnly)
                .buttonStyle(.borderless)
                .accessibilityIdentifier("contact-remove-" + row.field)
            }
            if let choices = row.choices {
                Picker("Label", selection: binding.kind) {
                    Text("Label").tag("")
                    if !row.kind.isEmpty && !choices.contains(row.kind) {
                        Text(row.kind).tag(row.kind)
                    }
                    ForEach(choices, id: \.self) { label in
                        Text(ContactField.label(label)).tag(label)
                    }
                }
                .pickerStyle(.menu)
                .accessibilityIdentifier("contact-label-" + row.field)
            } else if row.field == "date" || row.field == "social" {
                let label: LocalizedStringKey = row.field == "date" ? "Label" : "Social network"
                TextField(label, text: binding.kind, prompt: Text(label))
                    .accessibilityIdentifier("contact-label-" + row.field)
            } else if !row.kind.isEmpty {
                Text(row.kind).foregroundStyle(.secondary)
            }
            TextField(title, text: binding.value, prompt: Text(title), axis: .vertical)
                .labelsHidden()
                .accessibilityLabel(Text(title))
                .accessibilityIdentifier("contact-value-" + row.field)
                .focused($focused, equals: id)
            if row.field == "kind" && row.value.isEmpty {
                Text("Enter “group” for a group contact.").font(.caption).foregroundStyle(.secondary)
            }
            if let issue = form.problem(row) {
                Text(issue).font(.caption).foregroundStyle(.secondary)
            }
        }
        .textFieldStyle(.roundedBorder)
    }
}

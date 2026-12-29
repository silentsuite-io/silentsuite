// SPDX-License-Identifier: AGPL-3.0-only
import SwiftUI

/// Creates, changes or deletes a contact.
struct ContactEditor: View {
    let target: EditorTarget

    @State private var editor: EditorState
    /// Nothing for a new contact.
    @State private var details: ContactDetails?
    @State private var form: ContactForm?
    /// What the fields were filled with.
    @State private var filled: ContactDraft?
    @State private var photo = PhotoEdit.keep
    /// The one of a kept change is not typed.
    @State private var filledPhoto = PhotoEdit.keep
    /// The one that is stored.
    @State private var storedPhoto: Data?
    /// Those a new contact can be in. See `EventEditor.calendars`.
    @State private var books: [ItemList] = []
    @State private var isAskingToDelete = false
    @State private var isChoosingPhoto = false
    @State private var isPhotoUnusable = false
    /// The contact has to become a new one, which cannot get the photo it had.
    @State private var isPhotoLost = false
    @FocusState private var isNameFocused: Bool
    @FocusState private var focusedDepartment: UUID?

    init(model: AppModel, state: WindowState, target: EditorTarget) {
        self.target = target
        _editor = State(initialValue: EditorState(model, state))
    }

    private var client: CoreClient { editor.model.client }

    var body: some View {
        EditorFrame(editor: editor, isFilled: form != nil, canSave: form?.canSave == true,
                    hasTyped: form.map { $0.draft != filled || photo != filledPhoto } ?? false,
                    isStored: details != nil, save: save, delete: { isAskingToDelete = true }, reload: reload,
                    adopt: findSaved) {
            if let form = Binding($form) { fields(form) }
        }
        .confirmationDialog("Delete this contact?", isPresented: $isAskingToDelete) {
            Button("Delete Contact", role: .destructive, action: delete)
        }
        .fileImporter(isPresented: $isChoosingPhoto, allowedContentTypes: [.image]) { result in
            guard case .success(let file) = result else { return }
            if let jpeg = contactPhoto(from: file) {
                photo = .replace(jpeg: jpeg)
            } else {
                isPhotoUnusable = true
            }
        }
        .alert("This picture cannot be used.", isPresented: $isPhotoUnusable) {}
        .task {
            books = editor.model.addressBooks.filter(\.canWrite)
            switch target {
            case .contact(let id):
                await editor.load { await show(try await client.contactDetails(contactId: id)) }
            case .kept(let change, let problem):
                await editor.load { try await reopen(change, problem) }
            default:
                let preferred = editor.model.listChoices.defaults[.contacts]
                guard let book = books.first(where: { $0.id == preferred }) ?? books.first else { return editor.close() }
                fill(ContactForm(bookID: book.id))
                isNameFocused = true
            }
        }
    }

    private var shownPhoto: Data? {
        switch photo {
        case .keep: storedPhoto
        case .remove: nil
        case .replace(let jpeg): jpeg
        }
    }

    /// The rows of phones, emails and addresses have no labels, so their fields say what they are for.
    private func fields(_ form: Binding<ContactForm>) -> some View {
        Form {
            Section {
                HStack {
                    ContactAvatar(name: form.wrappedValue.given + " " + form.wrappedValue.family,
                                  photo: shownPhoto, size: 48, isGroup: form.wrappedValue.isGroup)
                    if form.wrappedValue.isGroup, form.wrappedValue.given.isEmpty,
                       form.wrappedValue.family.isEmpty, !form.wrappedValue.shownName.isEmpty {
                        Text(form.wrappedValue.shownName).lineLimit(1)
                    }
                    Spacer()
                    Button("Choose Photo…") { isChoosingPhoto = true }
                    if shownPhoto != nil {
                        Button("Remove Photo") { photo = storedPhoto == nil ? .keep : .remove }
                    }
                }
                if isPhotoLost && photo == .keep {
                    Text("The old photo cannot be kept.").foregroundStyle(.secondary)
                }
            }
            Section {
                TextField("Given Name", text: form.given)
                    .focused($isNameFocused)
                    .accessibilityIdentifier("title")
                TextField("Middle name", text: form.middle)
                    .accessibilityIdentifier("middleName")
                TextField("Family Name", text: form.family)
                    .accessibilityIdentifier("familyName")
                TextField("Prefix", text: form.prefix)
                TextField("Suffix", text: form.suffix)
            }
            Section {
                rows(form.phones, RowKind.phone, "removePhone") { row in
                    TextField("Phone", text: row.value, prompt: Text("Phone")).accessibilityIdentifier("phone")
                }
                Button("Add Phone") { form.wrappedValue.addPhone() }
            }
            Section {
                rows(form.emails, RowKind.place, "removeEmail") { row in
                    TextField("Email", text: row.value, prompt: Text("Email")).accessibilityIdentifier("email")
                }
                Button("Add Email") { form.wrappedValue.addEmail() }
            }
            Section {
                rows(form.addresses, RowKind.place, "removeAddress") { row in
                    VStack {
                        TextField("PO box", text: row.poBox, prompt: Text("PO box"))
                            .accessibilityLabel("PO box")
                            .accessibilityIdentifier("poBox")
                        TextField("Street", text: row.street, prompt: Text("Street"), axis: .vertical)
                        TextField("Address line 2", text: row.secondLine, prompt: Text("Address line 2"))
                            .accessibilityLabel("Address line 2")
                            .accessibilityIdentifier("secondLine")
                        TextField("Postal Code", text: row.postalCode, prompt: Text("Postal Code"))
                        TextField("City", text: row.city, prompt: Text("City"))
                            .accessibilityIdentifier("city")
                        TextField("State", text: row.region, prompt: Text("State"))
                        TextField("Country", text: row.country, prompt: Text("Country"))
                    }
                }
                Button("Add Address") { form.wrappedValue.addAddress() }
            }
            Section {
                TextField("Company", text: form.company)
                TextField("Job Title", text: form.jobTitle)
                ForEach(form.departments) { department in
                    HStack {
                        TextField("Department", text: department.name, prompt: Text("Department"))
                            .focused($focusedDepartment, equals: department.id)
                            .accessibilityIdentifier("department")
                        Button("Remove department", systemImage: "minus.circle") {
                            form.departments.wrappedValue.removeAll { $0.id == department.id }
                        }
                        .labelStyle(.iconOnly)
                        .buttonStyle(.borderless)
                        .accessibilityIdentifier("removeDepartment")
                    }
                }
                Button("Add department") {
                    let department = ContactForm.Department()
                    form.departments.wrappedValue.append(department)
                    focusedDepartment = department.id
                }
            }
            Section {
                // The core cannot move a contact to another address book yet.
                if let details {
                    LabeledContent(
                        "Address Book",
                        value: editor.model.addressBooks.first { $0.id == details.draft.bookId }?.name ?? "")
                } else {
                    Picker("Address Book", selection: form.bookID) {
                        ForEach(books, id: \.id) { Text($0.name).tag($0.id) }
                    }
                }
            }
            Section {
                BirthdayFields(form: form.birthday)
                TextField("Notes", text: form.notes, axis: .vertical)
                    .lineLimit(3...8)
            }
            MoreContactFields(form: form)
            Section { LabelsFields(model: editor.model, form: form.labels) }
        }
        .formStyle(.grouped)
    }

    private func rows<Value>(_ rows: Binding<[ContactForm.Row<Value>]>, _ kinds: [String], _ remove: String,
                             @ViewBuilder field: @escaping (Binding<Value>) -> some View) -> some View {
        ForEach(rows) { row in
            HStack(alignment: .firstTextBaseline) {
                let kind = row.wrappedValue.value.kind
                Picker("Kind", selection: row.value.kind) {
                    ForEach(kinds.contains(kind) ? kinds : [kind] + kinds, id: \.self) { kind in
                        Text(RowKind.name(kind)).tag(kind)
                    }
                }
                .fixedSize()
                field(row.value)
                Button("Remove", systemImage: "minus.circle") {
                    rows.wrappedValue.removeAll { $0.id == row.id }
                }
                .labelStyle(.iconOnly)
                .buttonStyle(.borderless)
                .accessibilityIdentifier(remove)
            }
            .labelsHidden()
        }
    }

    private func show(_ details: ContactDetails) async {
        await use(details)
        photo = .keep
        fill(ContactForm(details.draft))
    }

    private func use(_ details: ContactDetails) async {
        storedPhoto = try? await client.contactPhoto(contactId: details.contactId)
        self.details = details
        editor.canWrite = details.canWrite
        editor.revision = details.revision
    }

    private func fill(_ form: ContactForm) {
        self.form = form
        filled = form.draft
        filledPhoto = photo
    }

    private func reload() {
        guard let id = details?.contactId else { return }
        editor.reload { outdated in
            let now = try await client.contactDetails(contactId: id)
            guard now.revision != outdated else { return false }
            await show(now)
            return true
        }
    }

    /// Shows what the user typed over the contact as it is now. See `EventEditor.reopen`.
    private func reopen(_ change: WaitingChange, _ problem: SaveProblem) async throws {
        guard case .forContact(let contactID, let revision, var draft?, let photo, let photoLost) = change.content else {
            return editor.close()
        }
        editor.keptID = change.changeId
        do {
            guard let contactID else { throw CoreError.NotFound }
            let now = try await client.contactDetails(contactId: contactID)
            guard now.canWrite || books.isEmpty else { throw CoreError.NotFound }
            await use(now)
            // The rows of the draft belong to this version, which can be older than the one just read.
            if let revision { editor.revision = revision }
        } catch CoreError.NotFound {
            if !books.contains(where: { $0.id == draft.bookId }), let book = books.first {
                draft.bookId = book.id
            }
            draft.makeNew()
        }
        self.photo = photo
        isPhotoLost = photoLost
        fill(ContactForm(draft))
        editor.problem = problem
        isNameFocused = true
    }

    /// See `EditorFrame.adopt`. It is the contact that says what the kept change said.
    private func findSaved() async {
        guard let saved = filled else { return }
        let contacts = try? await client.contacts(search: "")
        for contact in contacts ?? [] where contact.bookId == saved.bookId {
            guard let now = try? await client.contactDetails(contactId: contact.id), now.canWrite,
                  now.draft.isSaved(from: saved) else { continue }
            await use(now)
            // The core cannot move it to the one the user may have chosen.
            form?.bookID = saved.bookId
            form?.adoptFields(now.draft.more)
            filled?.more = now.draft.more
            editor.keptID = nil
            return
        }
    }

    private func save() {
        guard let form, form.canSave else { return }
        let draft = form.draft
        if let details, details.draft == draft, photo == .keep { return editor.closeUnchanged() }
        editor.run {
            if let details {
                try await client.updateContact(
                    contactId: details.contactId, revision: editor.revision ?? details.revision, draft: draft,
                    photo: photo, replaces: editor.keptID)
            } else {
                try await client.createContact(draft: draft, photo: photo, replaces: editor.keptID)
            }
        }
    }

    private func delete() {
        guard let details else { return }
        editor.run {
            try await client.deleteContact(
                contactId: details.contactId, revision: editor.revision ?? details.revision,
                replaces: editor.keptID)
        }
    }
}

private struct BirthdayFields: View {
    @Binding var form: BirthdayForm

    var body: some View {
        LabeledContent("Birthday") {
            HStack {
                if form.isSet {
                    if let words = form.words {
                        Text(words)
                    } else if form.hasYear {
                        DatePicker("Birthday", selection: $form.date, displayedComponents: .date)
                            // The date is in GMT.
                            .environment(\.timeZone, .gmt)
                            .environment(\.calendar, .pickerInGMT)
                    } else {
                        yearless
                    }
                }
                Toggle("Birthday", isOn: $form.isSet)
                    .accessibilityIdentifier("birthday")
                    .toggleStyle(.switch)
                    .controlSize(.mini)
            }
            .labelsHidden()
        }
        if form.isSet && form.words == nil {
            Toggle("No Year", isOn: Binding(get: { !form.hasYear }, set: { form.hasYear = !$0 }))
                .controlSize(.mini)
                .accessibilityIdentifier("no-year")
        }
    }

    @ViewBuilder private var yearless: some View {
        let days = SystemCalendar.gmt.range(of: .day, in: .month, for: form.date)?.count ?? 31
        Picker("Day", selection: Binding(get: { form.day }, set: { form.setDay(month: form.month, day: $0) })) {
            ForEach(1...Int32(days), id: \.self) { Text(Int($0), format: .number).tag($0) }
        }
        .fixedSize()
        Picker("Month", selection: Binding(get: { form.month }, set: { form.setDay(month: $0, day: form.day) })) {
            ForEach(1...Int32(12), id: \.self) { month in
                Text(CivilDate(year: 2000, month: month, day: 1).gmtDate(),
                     format: Date.FormatStyle(timeZone: .gmt).month(.wide)).tag(month)
            }
        }
        .fixedSize()
    }
}

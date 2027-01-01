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
    @FocusState private var labelFocused: Bool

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

    private func fields(_ form: Binding<ContactForm>) -> some View {
        ScrollViewReader { reader in
            ScrollView {
                // Keep every field mounted for the sheet's Tab loop, including offscreen rows.
                VStack(alignment: .leading, spacing: 20) {
                    photoFields(form.wrappedValue)
                    nameFields(form)
                    section(.phone, "Phone") {
                        rows(form.phones, RowKind.phone, "removePhone") { row in
                            TextField("Phone", text: row.value, prompt: Text("Phone"))
                                .accessibilityLabel("Phone")
                                .accessibilityIdentifier("phone")
                                .contactInput()
                        }
                        add("Add Phone") { form.wrappedValue.addPhone() }
                    }
                    section(.mail, "Email") {
                        rows(form.emails, RowKind.place, "removeEmail") { row in
                            TextField("Email", text: row.value, prompt: Text("Email"))
                                .accessibilityIdentifier("email")
                                .contactInput()
                        }
                        add("Add Email") { form.wrappedValue.addEmail() }
                    }
                    addressFields(form)
                    workFields(form)
                    bookField(form)
                    section(.cake, "Personal") {
                        BirthdayFields(form: form.birthday)
                        TextField("Notes", text: form.notes, axis: .vertical)
                            .lineLimit(3...8)
                            .contactInput()
                    }
                    MoreContactFields(form: form)
                    section(.tag, "Labels") {
                        if !form.wrappedValue.labels.labels.isEmpty {
                            EditableLabels(model: editor.model, form: form.labels)
                        }
                        LabelInput(model: editor.model, form: form.labels, focused: $labelFocused)
                            .contactInput()
                            .id("contact-labels")
                            .onGeometryChange(for: CGFloat.self, of: \.size.height) { height in
                                if labelFocused && height > 38 { reader.scrollTo("contact-labels", anchor: .bottom) }
                            }
                    }
                }
                .inter(.sm)
                .foregroundStyle(Look.foreground)
                .padding(16)
            }
        }
    }

    private func photoFields(_ form: ContactForm) -> some View {
        VStack(spacing: 6) {
            let name = form.shownName.isEmpty ? form.given + " " + form.family : form.shownName
            ContactAvatar(name: name, given: form.given, family: form.family,
                          photo: shownPhoto, size: 64, isGroup: form.isGroup, stored: details != nil)
            if form.isGroup, form.given.isEmpty, form.family.isEmpty, !form.shownName.isEmpty {
                Text(form.shownName).lineLimit(1)
            }
            HStack(spacing: 16) {
                Button("Choose Photo…") { isChoosingPhoto = true }
                if shownPhoto != nil {
                    Button("Remove Photo") { photo = storedPhoto == nil ? .keep : .remove }
                }
            }
            .buttonStyle(.borderless)
            .inter(.xs, .medium)
            .foregroundStyle(Look.primaryText)
            if isPhotoLost && photo == .keep {
                Text("The old photo cannot be kept.").foregroundStyle(.secondary)
            }
        }
        .frame(maxWidth: .infinity)
    }

    private func nameFields(_ form: Binding<ContactForm>) -> some View {
        section(.user, "Name") {
            TextField("Given Name", text: form.given)
                .accessibilityLabel("Given Name")
                .focused($isNameFocused)
                .accessibilityIdentifier("title")
                .contactInput()
            HStack(spacing: 8) {
                TextField("Middle name", text: form.middle)
                    .accessibilityLabel("Middle name")
                    .accessibilityIdentifier("middleName")
                    .contactInput()
                TextField("Family Name", text: form.family)
                    .accessibilityLabel("Family Name")
                    .accessibilityIdentifier("familyName")
                    .contactInput()
            }
            HStack(spacing: 8) {
                TextField("Prefix", text: form.prefix)
                    .accessibilityLabel("Prefix").contactInput()
                TextField("Suffix", text: form.suffix)
                    .accessibilityLabel("Suffix").contactInput()
            }
        }
    }

    private func addressFields(_ form: Binding<ContactForm>) -> some View {
        section(.mapPin, "Address") {
            rows(form.addresses, RowKind.place, "removeAddress") { row in
                VStack(spacing: 6) {
                    TextField("PO box", text: row.poBox, prompt: Text("PO box"))
                        .accessibilityLabel("PO box")
                        .accessibilityIdentifier("poBox")
                        .contactInput()
                    TextField("Street", text: row.street, prompt: Text("Street"), axis: .vertical)
                        .contactInput()
                    TextField("Address line 2", text: row.secondLine, prompt: Text("Address line 2"))
                        .accessibilityLabel("Address line 2")
                        .accessibilityIdentifier("secondLine")
                        .contactInput()
                    HStack(spacing: 8) {
                        TextField("Postal Code", text: row.postalCode).contactInput()
                        TextField("City", text: row.city).accessibilityIdentifier("city").contactInput()
                    }
                    HStack(spacing: 8) {
                        TextField("State", text: row.region).contactInput()
                        TextField("Country", text: row.country).contactInput()
                    }
                }
            }
            add("Add Address") { form.wrappedValue.addAddress() }
        }
    }

    private func workFields(_ form: Binding<ContactForm>) -> some View {
        section(.building2, "Work") {
            TextField("Company", text: form.company).contactInput()
            TextField("Job Title", text: form.jobTitle).contactInput()
            ForEach(form.departments) { department in
                HStack(spacing: 8) {
                    TextField("Department", text: department.name, prompt: Text("Department"))
                        .focused($focusedDepartment, equals: department.id)
                        .accessibilityIdentifier("department")
                        .contactInput()
                    IconButton(icon: .x, name: "Remove department", kind: .quiet, box: 24) {
                        form.departments.wrappedValue.removeAll { $0.id == department.id }
                    }
                    .accessibilityIdentifier("removeDepartment")
                }
            }
            add("Add department") {
                let department = ContactForm.Department()
                form.departments.wrappedValue.append(department)
                focusedDepartment = department.id
            }
        }
    }

    @ViewBuilder private func bookField(_ form: Binding<ContactForm>) -> some View {
        // The core cannot move a contact to another address book yet.
        if let details {
            LabeledContent("Address Book",
                           value: editor.model.addressBooks.first { $0.id == details.draft.bookId }?.name ?? "")
        } else {
            Picker("Address Book", selection: form.bookID) {
                ForEach(books, id: \.id) { Text($0.name).tag($0.id) }
            }
        }
    }

    private func section<Content: View>(_ icon: Lucide, _ title: LocalizedStringResource,
                                        @ViewBuilder content: () -> Content) -> some View {
        VStack(alignment: .leading, spacing: 6) {
            HStack(spacing: 8) {
                Icon(icon, 16)
                Text(editor.window.language.text(title)).textCase(.uppercase).line(.xs, .medium)
                    .accessibilityAddTraits(.isHeader)
            }
            .foregroundStyle(Look.muted)
            .padding(.bottom, 2)
            content()
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(.horizontal, 17)
        .padding(.vertical, 13)
        .panel(Look.surface, radius: 8)
    }

    private func add(_ title: LocalizedStringKey, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            HStack(spacing: 3) {
                Icon(.plus, 12)
                Text(title).line(.xs)
            }
            .foregroundStyle(Look.primaryText)
            .frame(minHeight: 24)
            .contentShape(.rect)
            .focusMark()
        }
        .buttonStyle(Bare())
        .accessibilityLabel(Text(title))
    }

    private func rows<Value>(_ rows: Binding<[ContactForm.Row<Value>]>, _ kinds: [String], _ remove: String,
                             @ViewBuilder field: @escaping (Binding<Value>) -> some View) -> some View {
        ForEach(rows) { row in
            HStack(alignment: .top, spacing: 8) {
                let kind = row.wrappedValue.value.kind
                Picker("Kind", selection: row.value.kind) {
                    ForEach(kinds.contains(kind) ? kinds : [kind] + kinds, id: \.self) { kind in
                        Text(kind == "cell" ? editor.window.language.string("Cell") : RowKind.name(kind)).tag(kind)
                    }
                }
                .labelsHidden()
                .accessibilityLabel("Kind")
                .frame(width: kinds == RowKind.phone ? 124 : 90, height: 34)
                field(row.value)
                IconButton(icon: .x, name: "Remove", kind: .quiet, box: 24) {
                    rows.wrappedValue.removeAll { $0.id == row.id }
                }
                .accessibilityIdentifier(remove)
                .frame(height: 34)
            }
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

extension View {
    func contactInput() -> some View {
        textFieldStyle(.plain)
            .padding(.horizontal, 12)
            .padding(.vertical, 7)
            .frame(minWidth: 0, maxWidth: .infinity, minHeight: 34, alignment: .leading)
            .panel(Look.surface, radius: 6)
            .focusMark(gap: 1, color: Look.focusRing)
    }
}

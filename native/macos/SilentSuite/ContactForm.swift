// SPDX-License-Identifier: AGPL-3.0-only
import Foundation
import ImageIO
import UniformTypeIdentifiers

/// A repeated field with a stable position in the stored card.
protocol EditedRow: Equatable {
    var storedRow: Int32? { get }
    var kind: String { get set }
    var isEmpty: Bool { get }
}

extension ContactDraft {
    /// The card is gone, so its rows are new ones.
    mutating func makeNew() {
        for row in phones.indices { phones[row].storedRow = nil }
        for row in emails.indices { emails[row].storedRow = nil }
        for row in addresses.indices { addresses[row].storedRow = nil }
        for row in more.indices { more[row].storedRow = nil }
    }

    /// Whether this card, which is stored, came from the new card `draft`. Its rows have a place now,
    /// and the core may have made its name.
    func isSaved(from draft: ContactDraft) -> Bool {
        var card = self
        card.makeNew()
        if draft.shownName.isEmpty { card.shownName = "" }
        return card == draft
    }
}

extension ContactRow: EditedRow {
    var isEmpty: Bool { value.trimmingCharacters(in: .whitespaces).isEmpty }
}

extension ContactField: EditedRow {
    // A label alone is still a draft, even before a value has been entered.
    var isEmpty: Bool { value.isEmpty && kind.isEmpty }
}

extension AddressRow: EditedRow {
    var isEmpty: Bool {
        [poBox, secondLine, street, city, region, postalCode, country].allSatisfy {
            $0.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
        }
    }

    var text: String {
        [street, [postalCode, city].filter { !$0.isEmpty }.joined(separator: " "), region, country]
            .filter { !$0.isEmpty }.joined(separator: "\n")
    }
}

/// The contact editor's fields. A draft that goes in comes out unchanged unless the user changed it.
struct ContactForm {
    struct Row<Value: EditedRow>: Identifiable {
        let id = UUID()
        var value: Value
    }

    struct Department: Identifiable {
        let id = UUID()
        var name = ""
        // An imported ORG can have an empty component between two departments.
        var keepEmpty = false
    }

    var given = ""
    var middle = ""
    var family = ""
    var prefix = ""
    var suffix = ""
    var phones: [Row<ContactRow>] = []
    var emails: [Row<ContactRow>] = []
    var addresses: [Row<AddressRow>] = []
    var more: [Row<ContactField>] = []
    var company = ""
    var departments: [Department] = []
    var jobTitle = ""
    var bookID: String
    var birthday = BirthdayForm(nil)
    var notes = ""
    var labels = LabelsForm(labels: [])
    private var favorite = false
    /// What the fields were filled with. Nothing for a new contact.
    private var stored: ContactDraft?
    private var originalFields: [UUID] = []

    init(bookID: String) {
        self.bookID = bookID
        addPhone()
        addEmail()
    }

    init(_ draft: ContactDraft) {
        given = draft.given
        middle = draft.middle
        family = draft.family
        prefix = draft.prefix
        suffix = draft.suffix
        phones = draft.phones.map { Row(value: $0) }
        emails = draft.emails.map { Row(value: $0) }
        addresses = draft.addresses.map { Row(value: $0) }
        more = draft.more.map { Row(value: $0) }
        company = draft.company
        departments = draft.departments.map { Department(name: $0, keepEmpty: $0.isEmpty) }
        jobTitle = draft.jobTitle
        bookID = draft.bookId
        birthday = BirthdayForm(draft.born)
        notes = draft.notes
        labels = LabelsForm(labels: draft.labels)
        favorite = draft.favorite
        stored = draft
        originalFields = more.filter { $0.value.storedRow != nil || !$0.value.isEmpty }.map(\.id)
    }

    /// A kept creation was confirmed while it was being edited. The user may already have
    /// removed fields or added new ones, so match the original rows by their editor IDs.
    mutating func adoptFields(_ saved: [ContactField]) {
        let confirmed = Dictionary(uniqueKeysWithValues: zip(originalFields, saved))
        for index in more.indices {
            if let row = confirmed[more[index].id] {
                more[index].value.storedRow = row.storedRow
            }
        }
        stored?.more = saved
    }

    mutating func addPhone() {
        phones.append(Row(value: ContactRow(storedRow: nil, kind: "cell", value: "")))
    }

    mutating func addEmail() {
        emails.append(Row(value: ContactRow(storedRow: nil, kind: "home", value: "")))
    }

    mutating func addAddress() {
        addresses.append(Row(value: AddressRow(
            storedRow: nil, kind: "home", poBox: "", secondLine: "",
            street: "", city: "", region: "", postalCode: "", country: "")))
    }

    /// The core needs one of them, or the name an imported card came with.
    var hasName: Bool {
        [given, family, company, shownName].contains { !$0.trimmingCharacters(in: .whitespaces).isEmpty }
    }

    var isGroup: Bool {
        more.contains { $0.value.field == "kind" &&
            $0.value.value.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() == "group" }
    }

    var canSave: Bool { hasName && more.allSatisfy { problem($0.value) == nil } }

    func problem(_ row: ContactField) -> String? {
        // The core drops blank values. Only the Remove button should delete a stored property.
        if row.value.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            return row.storedRow == nil && row.isEmpty ? nil : String(localized: "Enter a value or remove this field.")
        }
        if row.value.contains(where: { $0 == "\r" || $0 == "\n" || $0 == "\r\n" }),
           stored?.more.contains(where: { $0.storedRow == row.storedRow && $0.field == row.field && $0.value == row.value }) != true {
            return String(localized: "Use one line for this field.")
        }
        if row.field == "social", row.kind.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
           !row.value.contains(/^[A-Za-z][A-Za-z0-9+.-]*:/), stored?.more.contains(row) != true {
            return String(localized: "Enter a profile URL or fill in the social network first to use a username.")
        }
        return nil
    }

    /// The name in the list. A card can have one that is not made of its other fields, so it stays
    /// until those change. When it is empty, the core makes a new one.
    var shownName: String {
        guard let stored, given == stored.given, family == stored.family else { return "" }
        let isCompany = given.isEmpty && family.isEmpty && stored.shownName == stored.company
        return isCompany && company != stored.company ? "" : stored.shownName
    }

    var draft: ContactDraft {
        ContactDraft(
            bookId: bookID, shownName: shownName, prefix: prefix, given: given, middle: middle,
            family: family, suffix: suffix, company: company,
            departments: departments.filter { $0.keepEmpty || !$0.name.isEmpty }.map(\.name),
            jobTitle: jobTitle, notes: notes, phones: filled(phones), emails: filled(emails),
            addresses: filled(addresses), more: filled(more), born: birthday.value,
            labels: labels.all, favorite: favorite)
    }

    /// Without new rows that nothing was typed into.
    private func filled<Value>(_ rows: [Row<Value>]) -> [Value] {
        rows.map(\.value).filter { $0.storedRow != nil || !$0.isEmpty }
    }
}

struct BirthdayForm {
    /// Some cards have a text here, which can only be removed.
    private(set) var words: String?
    var isSet: Bool {
        didSet { if !isSet { words = nil } }
    }
    var hasYear = true {
        didSet { if !hasYear { setDay(month: month, day: day) } }
    }
    /// As a date in GMT, see `SystemCalendar.gmt`. Without a year it is in 2000, which has all days.
    var date = CivilDate(Clock.now).gmtDate()

    init(_ stored: Birthday?) {
        isSet = stored != nil
        switch stored {
        case .date(let year, let month, let day):
            hasYear = year != nil
            date = CivilDate(year: year ?? 2000, month: month, day: day).gmtDate()
        case .text(let words): self.words = words
        case nil: break
        }
    }

    var month: Int32 { CivilDate(gmt: date).month }
    var day: Int32 { CivilDate(gmt: date).day }

    /// For one without a year.
    mutating func setDay(month: Int32, day: Int32) {
        let first = CivilDate(year: 2000, month: month, day: 1).gmtDate()
        let days = SystemCalendar.gmt.range(of: .day, in: .month, for: first)!.count
        date = CivilDate(year: 2000, month: month, day: min(day, Int32(days))).gmtDate()
    }

    var value: Birthday? {
        guard isSet else { return nil }
        if let words { return .text(words: words) }
        let date = CivilDate(gmt: date)
        return .date(year: hasYear ? date.year : nil, month: date.month, day: date.day)
    }
}

extension Birthday {
    var shownText: String {
        switch self {
        case .text(let words): return words
        case .date(let year, let month, let day):
            var style = Date.FormatStyle(timeZone: .gmt).day().month(.wide)
            if year != nil { style = style.year() }
            return CivilDate(year: year ?? 2000, month: month, day: day).gmtDate().formatted(style)
        }
    }
}

/// What the core takes for new rows. Any other kind is a label from the card.
enum RowKind {
    static let phone = ["cell", "home", "work", "voice", "fax", "home,fax", "work,fax", "pager", "text", "video",
                        "textphone", "callback", "main", "car", "msg", "bbs", "modem", "isdn", "pcs", "other"]
    static let place = ["home", "work", "other"]

    static func name(_ kind: String) -> String {
        switch kind {
        case "cell": String(localized: "Mobile")
        case "home": String(localized: "Home")
        case "work": String(localized: "Work")
        case "voice": String(localized: "Voice")
        case "fax": String(localized: "Fax")
        case "home,fax": String(localized: "Home Fax")
        case "work,fax": String(localized: "Work Fax")
        case "pager": String(localized: "Pager")
        case "text": String(localized: "Text Messages")
        case "video": String(localized: "Video")
        case "textphone": String(localized: "Textphone")
        case "callback": String(localized: "Callback")
        case "main": String(localized: "Main")
        case "car": String(localized: "Car")
        case "msg": String(localized: "Answering Service")
        case "bbs": String(localized: "BBS")
        case "modem": String(localized: "Modem")
        case "isdn": String(localized: "ISDN")
        case "pcs": String(localized: "PCS")
        case "other": String(localized: "Other")
        default: kind
        }
    }
}

/// The picture in the size the web app stores, or nothing if the file is not a picture.
func contactPhoto(from file: URL) -> Data? {
    let options = [
        kCGImageSourceCreateThumbnailFromImageAlways: true,
        kCGImageSourceCreateThumbnailWithTransform: true,
        kCGImageSourceThumbnailMaxPixelSize: 256,
    ] as CFDictionary
    let jpeg = NSMutableData()
    guard let source = CGImageSourceCreateWithURL(file as CFURL, nil),
          let picture = CGImageSourceCreateThumbnailAtIndex(source, 0, options),
          let target = CGImageDestinationCreateWithData(jpeg, UTType.jpeg.identifier as CFString, 1, nil)
    else { return nil }
    CGImageDestinationAddImage(target, picture, nil)
    return CGImageDestinationFinalize(target) ? jpeg as Data : nil
}

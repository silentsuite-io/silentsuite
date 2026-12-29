//! The cases of `contact.test.ts`, `contact-components.test.ts`, `vcard-birthday.test.ts`,
//! `vcard-unfold.test.ts` and `vcard-compatibility.test.ts` in `packages/core/src`. A difference is
//! that a card keeps each line that nobody changed, also a damaged one.

use std::fs;
use std::path::Path;
use std::time::{Duration, Instant};

use jiff::tz::TimeZone;
use serde_json::Value;

use super::*;

const NOW: i64 = 1_773_144_000_000; // 2026-03-10T12:00:00Z
const JPEG: [u8; 5] = [0xff, 0xd8, 0xff, 0xe0, 0x01];

fn with_version(version: &str, lines: &[&str]) -> String {
    let lines: String = lines.iter().map(|line| format!("{line}\r\n")).collect();
    format!("BEGIN:VCARD\r\nVERSION:{version}\r\nUID:synthetic\r\n{lines}END:VCARD\r\n")
}

fn card(lines: &[&str]) -> String {
    let mut all = vec!["FN:Example"];
    all.extend(lines);
    with_version("3.0", &all)
}

fn read(content: &str) -> Contact {
    Contact::read(content).unwrap()
}

fn draft(content: &str) -> ContactDraft {
    read(content).draft("book")
}

fn row(place: i32, kind: &str, value: &str) -> ContactRow {
    ContactRow {
        stored_row: Some(place),
        kind: kind.to_owned(),
        value: value.to_owned(),
    }
}

fn new_row(kind: &str, value: &str) -> ContactRow {
    ContactRow {
        stored_row: None,
        ..row(0, kind, value)
    }
}

fn saved(content: &str, typed: ContactDraft, photo: &PhotoEdit) -> String {
    let typed = checked(typed, Some(&draft(content)), None).unwrap();
    let host = TimeZone::UTC;
    let stamp = Stamp {
        uid: "",
        now: NOW,
        host: &host,
    };
    let saved = update(content, &typed, photo, &stamp).unwrap();
    assert_eq!(draft(&saved), rows::numbered(&typed));
    saved
}

/// Saves what `change` makes of the draft.
fn edit(content: &str, change: impl FnOnce(&mut ContactDraft)) -> String {
    let mut typed = draft(content);
    change(&mut typed);
    saved(content, typed, &PhotoEdit::Keep)
}

fn rename(content: &str) -> String {
    edit(content, |draft| draft.shown_name = "Renamed".to_owned())
}

/// The logical lines but the frame.
fn lines(content: &str) -> Vec<String> {
    let content = content.replace("\r\n ", "");
    let lines = content.lines().map(str::to_owned);
    let frame = ["BEGIN:", "END:", "VERSION:", "UID:", "REV:"];
    lines
        .filter(|line| !frame.iter().any(|start| line.starts_with(start)))
        .collect()
}

fn full() -> ContactDraft {
    ContactDraft {
        book_id: "book".to_owned(),
        shown_name: "O'Connor, Mary; Jr.".to_owned(),
        prefix: "Dr.".to_owned(),
        given: "Mary".to_owned(),
        middle: String::new(),
        family: "O'Connor".to_owned(),
        suffix: "PhD".to_owned(),
        company: "Acme; Corp".to_owned(),
        departments: Vec::new(),
        job_title: "Senior Engineer".to_owned(),
        notes: "Multi\nline, with\\n".to_owned(),
        phones: vec![new_row("cell", "+111"), new_row("callback", "+222")],
        emails: vec![new_row("home", "home@example.com")],
        addresses: vec![AddressRow {
            stored_row: None,
            kind: "work".to_owned(),
            po_box: String::new(),
            second_line: String::new(),
            street: "Main Street 1, back".to_owned(),
            city: "Town".to_owned(),
            region: String::new(),
            postal_code: "12345".to_owned(),
            country: "Germany".to_owned(),
        }],
        more: Vec::new(),
        born: Some(Birthday::Date {
            year: Some(1990),
            month: 1,
            day: 15,
        }),
        labels: vec!["Team, Alpha".to_owned(), "VIP".to_owned()],
        favorite: true,
    }
}

fn created(typed: &ContactDraft, photo: &PhotoEdit) -> String {
    let host = TimeZone::UTC;
    let stamp = Stamp {
        uid: "new-1",
        now: NOW,
        host: &host,
    };
    let typed = checked(typed.clone(), None, None).unwrap();
    create(&typed, photo, &stamp).unwrap()
}

#[test]
fn a_new_contact_is_read_as_it_was_typed() {
    let jpeg = JPEG.to_vec();
    let content = created(&full(), &PhotoEdit::Replace { jpeg });
    assert_eq!(draft(&content), rows::numbered(&full()));
    assert_eq!(photo(&content).unwrap(), JPEG);
    assert!(content.contains("UID:new-1\r\n") && content.contains("VERSION:3.0\r\n"));
    let expected = [
        "PRODID:-//SilentSuite//EN",
        "N:O'Connor;Mary;;Dr.;PhD",
        "FN:O'Connor\\, Mary\\; Jr.",
        "TITLE:Senior Engineer",
        "NOTE:Multi\\nline\\, with\\\\n",
        "ORG:Acme\\; Corp",
        "BDAY:1990-01-15",
        "CATEGORIES:Team\\, Alpha,VIP",
        "X-SILENTSUITE-FAVORITE:1",
        "TEL;TYPE=cell:+111",
        "TEL;TYPE=X-CALLBACK:+222",
        "EMAIL;TYPE=home:home@example.com",
        "ADR;TYPE=work:;;Main Street 1\\, back;Town;;12345;Germany",
        "PHOTO;ENCODING=b;TYPE=JPEG:/9j/4AE=",
    ];
    assert_eq!(lines(&content), expected);
    assert!(content.contains("REV:20260310T120000Z\r\n"));
}

#[test]
fn a_contact_can_be_only_a_company() {
    let empty = draft(&with_version("3.0", &[]));
    assert_eq!(read(&with_version("3.0", &[])).name(), "Untitled");
    let nameless = checked(empty.clone(), None, None);
    assert!(matches!(nameless, Err(CoreError::InvalidInput { .. })));
    let company = ContactDraft {
        company: "Acme".to_owned(),
        ..empty
    };
    let content = created(&company, &PhotoEdit::Keep);
    assert_eq!(draft(&content).shown_name, "Acme");
    let expected = ["PRODID:-//SilentSuite//EN", "N:;;;;", "FN:Acme", "ORG:Acme"];
    assert_eq!(lines(&content), expected);
    assert_eq!(Contact::read("BEGIN:VEVENT\nEND:VEVENT"), None);
}

/// The files the web app and the Bridge are tested with.
#[test]
fn the_item_format_corpus_is_read_as_expected() {
    let corpus =
        Path::new(env!("CARGO_MANIFEST_DIR")).join("../../packages/core/fixtures/item-format");
    let manifest = fs::read_to_string(corpus.join("manifest.json")).unwrap();
    let manifest: Value = serde_json::from_str(&manifest).unwrap();
    let all = manifest["fixtures"].as_array().unwrap().iter();
    let mut count = 0;
    for fixture in all.filter(|fixture| fixture["kind"] == "vcard") {
        let path = fixture["path"].as_str().unwrap();
        let content = fs::read_to_string(corpus.join(path)).unwrap();
        let read = draft(&content);
        let is_row = |rows: &[ContactRow], expected: &Value| {
            let expected = expected.as_array().unwrap().iter();
            let expected = expected.map(|row| (row["type"].as_str(), row["value"].as_str()));
            let rows = rows.iter();
            rows.map(|row| (Some(row.kind.as_str()), Some(row.value.as_str())))
                .eq(expected)
        };
        let has_number = |number: &Value| {
            let mut phones = read.phones.iter();
            phones.any(|row| Some(row.value.as_str()) == number.as_str())
        };
        for (key, expected) in fixture["expected"].as_object().unwrap() {
            let is_right = match key.as_str() {
                "uid" => content.contains(&format!("UID:{}", expected.as_str().unwrap())),
                "fn" => read.shown_name == *expected,
                "n" => {
                    let part = |name: &str| expected[name].as_str().unwrap_or_default();
                    [&read.family, &read.given, &read.prefix, &read.suffix]
                        == [
                            part("family"),
                            part("given"),
                            part("prefix"),
                            part("suffix"),
                        ]
                }
                "org" => read.company == *expected,
                "title" => read.job_title == *expected,
                "categories" => Value::from(read.labels.clone()) == *expected,
                "note" => read.notes == *expected,
                "email" => is_row(&read.emails, expected),
                "tel" => is_row(&read.phones, expected),
                "telUri" => content.contains(expected.as_str().unwrap()),
                "telNumber" | "cellNumber" => has_number(expected),
                "favorite" => read.favorite == *expected,
                key => panic!("unknown expectation {key}"),
            };
            assert!(is_right, "{path} {key}");
        }
        // Every byte but those of the new name stays.
        let name = format!("FN:{}\r\n", escape(&read.shown_name));
        let content = content.replace("\r\n", "\n").replace('\n', "\r\n");
        let without = |content: &str| {
            let lines = content.split_inclusive("\r\n");
            let lines = lines.filter(|line| !line.starts_with("REV:"));
            lines.collect::<String>()
        };
        let expected = without(&content).replace(&name, "FN:Renamed\r\n");
        assert_eq!(without(&rename(&content)), expected, "{path}");
        count += 1;
    }
    assert_eq!(count, 3);
}

#[test]
fn an_edit_leaves_alone_what_the_apps_do_not_show() {
    let kept = [
        "X-TESTA:testA",
        "x-TestB:testB",
        "X-FOO:1",
        "X-Foo:3",
        "URL:https://example.invalid/a",
        "NICKNAME:Jo",
        "RELATED;TYPE=friend:urn:uuid:synthetic",
        "ANNIVERSARY:20000101",
        "item7.X-FOO;TYPE=a,b;X-P=\"q;r:s\":v",
        "item7.X-ABLabel:Lbl",
        "X-Q;encoding=\"Quoted-Printable\":=C3=A9",
        "X-D1;ENCODING=QUOTED-PRINTABLE;ENCODING=8BIT:x",
        "X-NOCOLON",
        "LOGO;VALUE=uri:https://example.invalid/logo.png",
        "PHOTO;VALUE=URI:https://example.invalid/me.jpg",
        "TEL;VALUE=uri;TYPE=\"voice,home\":tel:%2B123;ext=45",
        "TEL;TYPE=cell:",
    ];
    // Folded in a way of its own, and with line ends of its own.
    let folded = "X-LONG:é中🙂 a\\,b\r\n  and\n\tmore\nX-ODD:last\r\n";
    let content = card(&kept).replace("END:VCARD", &format!("{folded}END:VCARD"));
    assert!(!read(&content).has_photo);
    let first = edit(&content, |draft| {
        draft.shown_name = "John Q. Doe".to_owned();
        draft.phones.push(new_row("cell", "+1 234 000000"));
        draft.favorite = true;
    });
    let second = edit(&first, |draft| draft.favorite = false);
    for saved in [first, second] {
        assert!(saved.contains(folded));
        for line in kept {
            assert_eq!(saved.matches(&format!("{line}\r\n")).count(), 1, "{line}");
        }
        assert!(saved.contains("TEL;TYPE=cell:+1 234 000000\r\n"));
        let phones = draft(&saved).phones;
        assert_eq!(phones[0], row(0, "voice,home", "+123;ext=45"));
        assert_eq!(phones.len(), 2);
    }
}

#[test]
fn only_exactly_one_is_a_favorite() {
    let favorite = "X-SILENTSUITE-FAVORITE:1";
    assert!(draft(&card(&["X-SILENTSUITE-FAVORITE:0", favorite])).favorite);
    assert!(!draft(&card(&["X-SILENTSUITE-FAVORITE: 1"])).favorite);
    assert!(!draft(&card(&[])).favorite);
    let content = card(&[favorite, "item3.X-SILENTSUITE-FAVORITE;TYPE=pref:1"]);
    let less = edit(&content, |draft| draft.favorite = false);
    assert!(!less.contains("FAVORITE"));
    let more = edit(&less, |draft| draft.favorite = true);
    assert_eq!(more.matches(favorite).count(), 1);
}

#[test]
fn labels_of_all_lines_are_one_list() {
    let content = card(&["CATEGORIES:Friends, Work,friends", "CATEGORIES:A\\,B,,WORK"]);
    assert_eq!(draft(&content).labels, ["Friends", "Work", "A,B"]);
    let less = edit(&content, |draft| {
        draft.labels = vec!["New".to_owned(), " new ".to_owned(), String::new()];
    });
    assert_eq!(lines(&less), ["FN:Example", "CATEGORIES:New"]);
    let none = edit(&less, |draft| draft.labels.clear());
    assert_eq!(lines(&none), ["FN:Example"]);
}

// Parts of names and addresses.

fn with_parts(name: &str, address: &str) -> String {
    card(&[&format!("N:{name}"), &format!("ADR;TYPE=home:{address}")])
}

#[test]
fn unchanged_components_keep_their_original_spelling() {
    for (name, address, new_name, new_address) in [
        (
            r"Public;John;Quinlan,James\, Jr.;;",
            r"PO\;Box;Floor\, 2,Apartment 4;Main Street;;;;",
            r"Private;John;Quinlan,James\, Jr.;;",
            r"PO\;Box;Floor\, 2,Apartment 4;Main Street;New\, Town;;;",
        ),
        // A backslash at the end must not take in what follows.
        (
            r"Public;John;Q\",
            r"Box;Apt;Street\",
            r"Private;John;Q\",
            r"Box;Apt;Street\\;New\, Town",
        ),
    ] {
        let content = with_parts(name, address);
        let read = draft(&content);
        assert_eq!(
            (read.family.as_str(), read.given.as_str()),
            ("Public", "John")
        );
        let saved = rename(&content);
        assert!(saved.contains(&format!("N:{name}\r\n")));
        assert!(saved.contains(&format!("ADR;TYPE=home:{address}\r\n")));
        let saved = edit(&content, |draft| {
            draft.family = "Private".to_owned();
            draft.addresses[0].city = "New, Town".to_owned();
        });
        assert!(saved.contains(&format!("N:{new_name}\r\n")), "{saved}");
        assert!(
            saved.contains(&format!("ADR;TYPE=home:{new_address}\r\n")),
            "{saved}"
        );
    }
    let longer = edit(&card(&["N:Public;John;Q\\"]), |draft| {
        draft.suffix = "Esq.".to_owned();
    });
    assert!(longer.contains("N:Public;John;Q\\\\;;Esq.\r\n"));
}

#[test]
fn an_address_with_only_a_box_stays() {
    let content = with_parts("Public;John;;;", "PO Box 123;;;;;;");
    assert_eq!(draft(&content).addresses[0].po_box, "PO Box 123");
    assert!(rename(&content).contains("ADR;TYPE=home:PO Box 123;;;;;;\r\n"));
}

#[test]
fn an_encoded_line_becomes_plain_when_it_changes() {
    let content = card(&[
        "N;ENCODING=QUOTED-PRINTABLE:Public;John;Quinlan=2C Jr.,James;;",
        "ADR;TYPE=home;ENCODING=QUOTED-PRINTABLE;CHARSET=UTF-8:Box=3B12;;Rue=3B =C3=",
        "=A9;;;;",
    ]);
    let read = draft(&content);
    assert_eq!(read.addresses[0].street, "Rue; é");
    let saved = edit(&content, |draft| {
        draft.family = "Private".to_owned();
        draft.addresses[0].city = "Town".to_owned();
    });
    assert!(saved.contains("N:Private;John;Quinlan\\, Jr.,James;;\r\n"));
    assert!(saved.contains("ADR;TYPE=home:Box\\;12;;Rue\\; é;Town;;;\r\n"));
}

#[test]
fn edit_structured_contact_fields_without_losing_parameters() {
    let source = card(&[
        "N:Lee;Ada;Lou;Dr.;Jr.",
        "ADR;TYPE=home:Box 2;Apartment 3;Street;City;;;",
        r"item1.ORG;LANGUAGE=it:Acme\; Ltd;Engineering;Maps",
    ]);
    let original = draft(&source);
    assert_eq!(original.middle, "Lou");
    assert_eq!(original.departments, ["Engineering", "Maps"]);
    assert_eq!(original.addresses[0].second_line, "Apartment 3");
    let changed = edit(&source, |draft| {
        draft.middle = "Marie".into();
        draft.departments = vec!["Sales; Places".into()];
        draft.addresses[0].po_box = "Box 4".into();
        draft.addresses[0].second_line.clear();
    });
    assert!(changed.contains("N:Lee;Ada;Marie;Dr.;Jr.\r\n"));
    assert!(changed.contains("ADR;TYPE=home:Box 4;;Street;City;;;\r\n"));
    assert!(changed.contains(r"item1.ORG;LANGUAGE=it:Acme\; Ltd;Sales\; Places"));
    assert_eq!(draft(&changed).departments, ["Sales; Places"]);
    let cleared = edit(&changed, |draft| draft.departments.clear());
    assert!(cleared.contains("item1.ORG;LANGUAGE=it:Acme\\; Ltd\r\n"));
}

#[test]
fn the_departments_of_a_company_stay() {
    let content = card(&["ORG:Acme;Research;Labs"]);
    assert_eq!(draft(&content).company, "Acme");
    let other = edit(&content, |draft| draft.company = "B; C".to_owned());
    assert!(other.contains("ORG:B\\; C;Research;Labs\r\n"));
    let none = edit(&content, |draft| draft.company.clear());
    assert!(none.contains("ORG:;Research;Labs\r\n"));
    let gone = edit(&card(&["ORG:Acme"]), |draft| draft.company.clear());
    assert_eq!(lines(&gone), ["FN:Example"]);
}

// Numbers and addresses.

#[test]
fn the_kind_of_a_number_is_read_from_types_and_labels() {
    for (kind, lines) in [
        ("home,voice", vec!["TEL;HOME;VOICE:1"]),
        ("work,cell,pref", vec!["TEL;TYPE=\"WORK,CELL\";TYPE=PREF:1"]),
        ("other", vec!["TEL:1"]),
        ("other", vec!["TEL;:1"]),
        ("Mary", vec!["TEL;TYPE=X-Mary:1"]),
        ("X-Mary", vec!["TEL;TYPE=X-X-Mary:1"]),
        ("home,Mary", vec!["TEL;TYPE=HOME,X-Mary:1"]),
        ("callback", vec!["TEL;TYPE=X-CALLBACK:1"]),
        ("x-", vec!["TEL;TYPE=X-:1"]),
        (
            "Desk: west; \"A\"",
            vec!["item1.X-ABLabel:Desk: west; \"A\"", "item1.TEL;HOME:1"],
        ),
        ("home", vec!["ITEM2.TEL:1", "item2.X-ABLabel:_$!<Home>!$_"]),
        (
            "Desk West",
            vec!["a.TEL:1", "a.X-ABLabel:_$!<Desk West>!$_"],
        ),
        ("X-Mary", vec!["a.TEL:1", "a.X-ABLabel:X-Mary"]),
    ] {
        let content = card(&lines);
        assert_eq!(draft(&content).phones, [row(0, kind, "1")]);
        // A changed number keeps its label.
        let saved = edit(&content, |draft| draft.phones[0].value = "2".to_owned());
        assert_eq!(draft(&saved).phones, [row(0, kind, "2")]);
    }
}

#[test]
fn rows_are_changed_added_and_deleted_one_by_one() {
    let content = card(&[
        "TEL;TYPE=home;PREF=1:111",
        "item1.TEL;X-A=b:222",
        "item1.X-ABLabel:Boat",
        "item1.X-OTHER:c",
        "TEL;VALUE=uri;TYPE=work:tel:333",
        "NOTE:n",
        "item2.EMAIL:a@example.invalid",
        "item2.X-ABLabel:Club",
    ]);
    let read = draft(&content);
    let phones = [
        row(0, "home", "111"),
        row(1, "Boat", "222"),
        row(2, "work", "333"),
    ];
    assert_eq!(read.phones, phones);

    let changed = edit(&content, |draft| {
        draft.phones[0].kind = "cell".to_owned();
        draft.phones[1].value = "999".to_owned();
        draft.phones[2].value = "444".to_owned();
        draft.phones.insert(0, new_row("fax", "555"));
        draft.emails[0].kind = "work".to_owned();
        draft.emails.push(new_row("other", " "));
    });
    let expected = [
        "FN:Example",
        "TEL;PREF=1;TYPE=cell:111",
        "item1.TEL;X-A=b:999",
        "item1.X-ABLabel:Boat",
        "item1.X-OTHER:c",
        "TEL;TYPE=work:444",
        "TEL;TYPE=fax:555",
        "NOTE:n",
        "item2.EMAIL;TYPE=work:a@example.invalid",
    ];
    assert_eq!(lines(&changed), expected);

    let less = edit(&content, |draft| {
        draft.phones.remove(1);
        draft.emails.clear();
    });
    let expected = [
        "FN:Example",
        "TEL;TYPE=home;PREF=1:111",
        "item1.X-ABLabel:Boat",
        "item1.X-OTHER:c",
        "TEL;VALUE=uri;TYPE=work:tel:333",
        "NOTE:n",
    ];
    assert_eq!(lines(&less), expected);

    // Someone else's label can come from a kept draft.
    let mut typed = read;
    typed.phones[2].kind = "Boat".to_owned();
    assert!(checked(typed.clone(), Some(&draft(&content)), None).is_err());
    assert!(checked(typed.clone(), Some(&draft(&content)), Some(&typed)).is_ok());
    typed.phones[2].stored_row = Some(1);
    assert!(checked(typed, Some(&draft(&content)), None).is_err());
}

#[test]
fn a_label_that_two_rows_share_stays_for_the_other() {
    let content = card(&["a.TEL:1", "a.EMAIL:e@example.invalid", "a.X-ABLabel:Boat"]);
    let saved = edit(&content, |draft| draft.phones[0].kind = "home".to_owned());
    let expected = [
        "FN:Example",
        "TEL;TYPE=home:1",
        "a.EMAIL:e@example.invalid",
        "a.X-ABLabel:Boat",
    ];
    assert_eq!(lines(&saved), expected);
    let mut card = Card::read(&content).unwrap();
    // Not a group that something else is in.
    card.add_labeled("TEL", "Two Words", "2");
    let added = card.write();
    assert!(added.contains("item1.TEL:2\r\nitem1.X-ABLabel:Two Words\r\n"));
    let two = [row(0, "Boat", "1"), row(1, "Two Words", "2")];
    assert_eq!(draft(&added).phones, two);
}

/// A value cannot become a line of its own.
#[test]
fn line_ends_in_a_value_stay_in_it() {
    let text = "a\r\nX-SILENTSUITE-FAVORITE:1\rtail\nnext";
    let mut typed = full();
    typed.favorite = false;
    typed.emails[0].value = text.to_owned();
    typed.company = text.to_owned();
    typed.labels = vec![text.to_owned()];
    let host = TimeZone::UTC;
    let stamp = Stamp {
        uid: "1",
        now: NOW,
        host: &host,
    };
    let typed = checked(typed, None, None).unwrap();
    let content = create(&typed, &PhotoEdit::Keep, &stamp).unwrap();
    let read = draft(&content);
    let expected = "a\nX-SILENTSUITE-FAVORITE:1\ntail\nnext";
    assert!(!read.favorite);
    assert_eq!(read.emails[0].value, expected);
    assert_eq!(read.company, expected);
    assert_eq!(read.labels, [expected]);
}

// Birthdays.

fn born(year: Option<i32>, month: i32, day: i32) -> Birthday {
    Birthday::Date { year, month, day }
}

#[test]
fn birthdays_are_read_in_every_form() {
    let april = |year| born(year, 4, 16);
    for (line, expected) in [
        ("BDAY:1990-04-16", april(Some(1990))),
        ("BDAY:19900416", april(Some(1990))),
        ("BDAY:1990-04-16T10:00:00Z", april(Some(1990))),
        ("BDAY:--0416", april(None)),
        ("BDAY;VALUE=date:--04-16", april(None)),
        ("BDAY;VALUE=date-and-or-time:--04-16", april(None)),
        ("BDAY;X-APPLE-OMIT-YEAR=1604:1604-04-16", april(None)),
        ("BDAY;x-apple-omit-year=1900:19000416", april(None)),
        ("BDAY;X-APPLE-OMIT-YEAR=1604:1990-04-16", april(Some(1990))),
        ("BDAY:--02-29", born(None, 2, 29)),
    ] {
        assert_eq!(draft(&card(&[line])).born, Some(expected), "{line}");
        assert!(rename(&card(&[line])).contains(&format!("{line}\r\n")));
    }
    for text in [
        "--0230",
        "--1301",
        "--04",
        "---16",
        "2023-02-30",
        "--04-1",
        "1990",
        "é",
    ] {
        let words = text.to_owned();
        let read = draft(&card(&[&format!("BDAY:{text}")])).born;
        assert_eq!(read, Some(Birthday::Text { words }));
    }
    let words = "circa 1800, or so".to_owned();
    let content = card(&["BDAY;VALUE=text:circa 1800\\, or so"]);
    assert_eq!(draft(&content).born, Some(Birthday::Text { words }));
    let words = "--0416".to_owned();
    let content = card(&["BDAY;VALUE=TEXT:--0416"]);
    assert_eq!(draft(&content).born, Some(Birthday::Text { words }));
    assert_eq!(draft(&card(&["BDAY:"])).born, None);
}

#[test]
fn a_birthday_is_written_as_the_version_allows() {
    let write = |version: &str, day: Option<Birthday>| {
        let content = with_version(version, &["FN:Example", "BDAY;VALUE=text:long ago"]);
        let saved = edit(&content, |draft| draft.born = day);
        lines(&saved)[1..].join("|")
    };
    assert_eq!(
        write("3.0", Some(born(Some(1990), 4, 16))),
        "BDAY:1990-04-16"
    );
    let marked = "BDAY;X-APPLE-OMIT-YEAR=1604:1604-02-29";
    assert_eq!(write("3.0", Some(born(None, 2, 29))), marked);
    assert_eq!(write("4.0", Some(born(Some(1990), 4, 16))), "BDAY:19900416");
    assert_eq!(write("4.0", Some(born(None, 4, 16))), "BDAY:--0416");
    assert_eq!(write("3.0", None), "");
    let mut typed = full();
    typed.born = Some(born(None, 2, 30));
    assert!(checked(typed, None, None).is_err());
}

// Photos.

#[test]
fn only_a_photo_in_the_card_is_shown() {
    let long = format!("PHOTO:{}", STANDARD.encode([7; 90]));
    for (line, expected) in [
        ("PHOTO;ENCODING=b;TYPE=JPEG:/9j/4AE=", Some(JPEG.to_vec())),
        (
            "PHOTO;ENCODING=BASE64;JPEG:/9j/\r\n 4AE",
            Some(JPEG.to_vec()),
        ),
        (
            "PHOTO:data:image/jpeg;base64\\,/9j/4AE=",
            Some(JPEG.to_vec()),
        ),
        (
            "PHOTO;VALUE=uri:data:image/png;base64,/9j/4AE=",
            Some(JPEG.to_vec()),
        ),
        (long.as_str(), Some(vec![7; 90])),
        ("PHOTO:data:text/html;base64,/9j/4AE=", None),
        ("PHOTO;VALUE=URI:icons/me", None),
        ("PHOTO:https://example.invalid/me.jpg", None),
        ("PHOTO;ENCODING=b:not base64!", None),
        ("PHOTO:", None),
    ] {
        let content = card(&[line]);
        assert_eq!(photo(&content), expected, "{line}");
        assert_eq!(read(&content).has_photo, expected.is_some(), "{line}");
        assert!(rename(&content).contains(line));
    }
}

#[test]
fn a_photo_can_be_replaced_and_removed() {
    let content = card(&[
        "PHOTO;VALUE=URI:https://example.invalid/a",
        "PHOTO:b",
        "NOTE:n",
    ]);
    let none = saved(&content, draft(&content), &PhotoEdit::Remove);
    assert_eq!(lines(&none), ["FN:Example", "NOTE:n"]);
    let replace = PhotoEdit::Replace {
        jpeg: JPEG.to_vec(),
    };
    let other = saved(&content, draft(&content), &replace);
    let inline = "PHOTO;ENCODING=b;TYPE=JPEG:/9j/4AE=";
    assert_eq!(lines(&other), ["FN:Example", inline, "NOTE:n"]);
    let content = with_version("4.0", &["FN:Example"]);
    let other = saved(&content, draft(&content), &replace);
    let inline = "PHOTO:data:image/jpeg;base64,/9j/4AE=";
    assert_eq!(lines(&other), ["FN:Example", inline]);
    assert_eq!(photo(&other).unwrap(), JPEG);

    let large = |size| {
        let mut jpeg = JPEG.to_vec();
        jpeg.resize(size, 0);
        PhotoEdit::Replace { jpeg }
    };
    assert_eq!(check_photo(&large(LARGEST_PHOTO)), Ok(()));
    assert!(check_photo(&large(LARGEST_PHOTO + 1)).is_err());
    for content in [card(&[]), with_version("4.0", &["FN:Example"])] {
        let largest = saved(&content, draft(&content), &large(LARGEST_PHOTO));
        assert_eq!(photo(&largest).unwrap().len(), LARGEST_PHOTO);
    }
}

/// It is not shown, but it stays.
#[test]
fn a_photo_that_is_too_long_stays() {
    let line = format!("item1.PHOTO;ENCODING=b;TYPE=PNG:{}", "AAAA".repeat(250_001));
    let content = card(&[&line]);
    assert!(!read(&content).has_photo);
    assert!(rename(&content).contains(&line));
}

// Encodings and damaged cards.

#[test]
fn declared_encodings_are_decoded() {
    let qp = "ENCODING=QUOTED-PRINTABLE";
    let read = draft(&card(&[
        &format!("CATEGORIES;{qp}:Team=2C West,Caf=C3=A9,Path=5C=5Cn"),
        &format!("NOTE;{qp}:=C3=A9=0A="),
        " =E6=97=A5=E6=9C=AC\\nline\\\\nLiteral",
        &format!("TITLE;CHARSET=ISO-8859-1;{qp}:Caf=E9"),
        "ORG:A=3BB",
    ]));
    assert_eq!(read.labels, ["Team, West", "Café", "Path\\n"]);
    assert_eq!(read.notes, "é\n 日本\nline\\nLiteral");
    assert_eq!(read.job_title, "Café");
    assert_eq!(read.company, "A=3BB");
}

/// A card that is not understood is shown, but a change could lose something.
#[test]
fn what_is_not_understood_can_only_be_read() {
    let qp = "ENCODING=QUOTED-PRINTABLE";
    for (line, notes) in [
        (format!("NOTE;{qp}:bad=41=QZ\\n"), "bad=41=QZ\\n"),
        (format!("NOTE;{qp}:bad=C3"), "bad=C3"),
        (format!("NOTE;{qp};CHARSET=made-up:=E9"), "=E9"),
        ("NOTE;ENCODING=BASE64:aGVsbG8=".to_owned(), "aGVsbG8="),
        (format!("NOTE;{qp}:unfinished="), "unfinished="),
    ] {
        let content = card(&[&line]);
        assert_eq!(draft(&content).notes, notes);
        assert!(!read(&content).can_change, "{line}");
    }
    let can_change = |content: &str| read(content).can_change;
    assert!(can_change(&card(&[])));
    assert!(can_change(&card(&[]).replace("\r\n", "\n")));
    assert!(!can_change(&with_version("2.1", &["FN:Old"])));
    let two = card(&["BEGIN:VCARD", "FN:Inner", "END:VCARD"]);
    assert!(!can_change(&two));
    assert!(!can_change(&card(&[]).replace("END:VCARD", "")));
    for line in ["KIND:group", "X-ADDRESSBOOKSERVER-KIND:Group"] {
        let group = read(&card(&[line, "MEMBER:urn:uuid:1"]));
        assert!(group.is_group && group.can_change);
    }
    let person = read(&card(&["KIND:individual"]));
    assert!(!person.is_group && person.can_change);
}

/// The logical lines of a card with these physical ones.
fn unfolded(lines: &str) -> Vec<String> {
    let content = format!("BEGIN:VCARD\r\n{lines}\r\nEND:VCARD");
    let card = Card::read(&content).unwrap();
    assert_eq!(card.write(), content);
    let lines = card.properties().map(|(_, one)| {
        let name = one.name.to_lowercase();
        format!("{name}={}", one.value)
    });
    let lines = lines.filter(|line| !line.starts_with("begin") && !line.starts_with("end"));
    lines.collect()
}

#[test]
fn lines_are_unfolded_as_in_the_web_app() {
    let qp = "ENCODING=QUOTED-PRINTABLE";
    assert_eq!(unfolded("NOTE:abc\r\n def\r\n\tghi"), ["note=abcdefghi"]);
    let soft = format!("NOTE;{qp}:caf=C3=\r\n=A9 =\r\nmore");
    assert_eq!(unfolded(&soft), ["note=caf=C3=A9 more"]);
    // Behind a soft break spaces and colons belong to the text.
    assert_eq!(unfolded(&format!("NOTE;{qp}:a=\r\n  :b")), ["note=a  :b"]);
    let folded = format!("NOTE;ENC\r\n ODING={}:a=\r\nb", "QUOTED-PRINTABLE");
    assert_eq!(unfolded(&folded), ["note=ab"]);
    let quoted = format!("X-A;LABEL=\"a:b\";{qp}:v=\r\nw");
    assert_eq!(unfolded(&quoted), ["x-a=vw"]);
    assert_eq!(unfolded("NOTE:a=\r\n b=\r\nc:d"), ["note=a=b=", "c=d"]);
    for boundary in [" BEGIN:VCARD", " END:VCARD", "\tEND:VCARD"] {
        let lines = format!("NOTE;{qp}:a=\r\n{boundary}\r\nFN:x");
        assert_eq!(
            unfolded(&lines),
            [format!("note=a{boundary}"), "fn=x".to_owned()]
        );
    }
}

#[test]
fn a_huge_card_is_read_in_bounded_time() {
    let note = "n".repeat(74) + "\r\n ";
    let encoded = "=41".repeat(24) + "=\r\n";
    let header = "\r\n a=".repeat(50_000);
    let soft_header = "\r\na=".repeat(50_000);
    let labeled = (0..100_000).map(|at| format!("i{at}.TEL:{at}\r\ni{at}.X-ABLabel:l{at}"));
    let started = Instant::now();
    for line in [
        format!("NOTE:{}end", note.repeat(54_000)),
        format!(
            "NOTE;ENCODING=QUOTED-PRINTABLE:{}41",
            encoded.repeat(54_000)
        ),
        format!("X-A;X-P={header}:v"),
        format!("X-A;ENCODING=QUOTED-PRINTABLE;X-P={soft_header}:v"),
        format!(
            "CATEGORIES;ENCODING=QUOTED-PRINTABLE:{}",
            "a,".repeat(100_000)
        ),
        labeled.collect::<Vec<_>>().join("\r\n"),
    ] {
        Contact::read(&card(&[&line])).unwrap();
    }
    assert!(started.elapsed() < Duration::from_secs(60));
}

// Kept drafts.

#[test]
fn a_kept_draft_takes_over_what_the_user_did_not_change() {
    let base = rows::numbered(&full());
    let mut typed = base.clone();
    typed.notes = "Mine".to_owned();
    typed.phones[0].value = "+199".to_owned();
    let mut now = base.clone();
    now.notes = "Theirs".to_owned();
    now.company = "Theirs".to_owned();
    now.favorite = false;
    now.phones.insert(0, new_row("work", "+300"));
    let now = rows::numbered(&now);
    fit(&mut typed, &base, &now);
    let mut expected = now.clone();
    expected.notes = "Mine".to_owned();
    expected.phones = vec![
        row(1, "cell", "+199"),
        row(2, "callback", "+222"),
        row(0, "work", "+300"),
    ];
    assert_eq!(typed, expected);
}

#[test]
fn older_kept_edits_still_point_to_the_right_address() {
    let base = card(&[
        "ADR;TYPE=home:Box 2;;;;;;",
        "ADR;TYPE=work:;;Office;;;;",
        "ADR;TYPE=work:;;Studio;;;;",
        "URL:https://example.org",
    ]);
    let changed = base
        .replace("ADR;TYPE=work:;;Office;;;;\r\n", "")
        .replace("Studio", "Shop");
    let mut origins: rows::Origins =
        serde_json::from_str(r#"{"phones":[],"emails":[],"addresses":[1]}"#).unwrap();
    origins.upgrade(&base, &changed);
    let mut typed = draft(&changed);
    origins.apply(&mut typed);
    assert_eq!(typed.addresses[0].stored_row, Some(0));
    assert_eq!(typed.addresses[1].stored_row, Some(2));
    assert_eq!(typed.more[0].stored_row, Some(0));
    assert_eq!(
        saved(&base, typed, &PhotoEdit::Keep)
            .matches("ADR;")
            .count(),
        2
    );
}

#[test]
fn extended_fields_keep_their_aliases_and_isolate_group_label_edits() {
    let content = card(&[
        "item1.TEL:111",
        "item1.X-ABDATE;X-APPLE-OMIT-YEAR=1604:1604-01-03",
        "item1.X-ABLabel:Birthday",
        "X-SKYPE;LANGUAGE=it:Original",
        r"NICKNAME:A\,B,C",
        "SOCIALPROFILE;SERVICE-TYPE=Mastodon:https://example.org/@name",
        r"X-CUSTOM;LANGUAGE=en:Two\, values",
        "X-SILENTSUITE-PRIVATE:private",
    ]);
    let other = crate::vcard::fields::other(&content);
    assert_eq!(other.len(), 1);
    assert_eq!(other[0].value, "Two, values");
    let saved = edit(&content, |typed| {
        assert_eq!(typed.more.len(), 4);
        assert_eq!(typed.more[2].value, r"A\,B,C");
        typed.more[0].kind = "Graduation".into();
        typed.more[1].value = "Changed".into();
        typed.more[2].value = r"A\,B,New".into();
        typed.more[3].kind = "New; service".into();
        typed.more[3].value = "@local".into();
    });
    assert!(saved.contains("X-SKYPE;LANGUAGE=it:Changed"));
    assert!(saved.contains("item1.X-ABLabel:Birthday"));
    assert!(saved.contains("item2.X-ABDATE;X-APPLE-OMIT-YEAR=1604:1604-01-03"));
    assert!(saved.contains("item2.X-ABLabel:Graduation"));
    assert!(saved.contains("X-SILENTSUITE-PRIVATE:private"));
    assert_eq!(draft(&saved).phones[0].kind, "Birthday");
}

#[test]
fn a_group_can_edit_members_without_replacing_unknown_properties() {
    let content = card(&["KIND:group", "MEMBER:urn:uuid:1", "X-EXTRA:kept"]);
    let changed = edit(&content, |typed| {
        typed.more[1].value = "urn:uuid:2".into();
        typed.more.push(ContactField {
            stored_row: None,
            field: "member".into(),
            kind: String::new(),
            value: "urn:uuid:3".into(),
        });
    });
    assert!(read(&changed).is_group);
    assert!(changed.contains("MEMBER:urn:uuid:2"));
    assert!(changed.contains("MEMBER:urn:uuid:3"));
    assert!(changed.contains("X-EXTRA:kept"));
    let removed = edit(&changed, |d| {
        d.more.remove(1);
    });
    assert!(!removed.contains("MEMBER:urn:uuid:2"));
    assert!(removed.contains("MEMBER:urn:uuid:3"));
}

#[test]
fn property_changes_cannot_add_lines_or_change_a_stored_field_key() {
    let old = draft(&card(&["URL:https://example.org"]));
    for field in ["website", "member", "made-up"] {
        let mut typed = old.clone();
        typed.more[0].field = field.into();
        if field == "website" {
            typed.more[0].value = "https://example.org\r\nFN:Other".into();
        }
        assert!(checked(typed, Some(&old), None).is_err());
    }
}

#[test]
fn web_field_names_and_aliases_survive_edits() {
    let json = include_str!("../../../../packages/core/fixtures/contact-fields.json");
    let cases: Vec<Vec<&str>> = serde_json::from_str(json).unwrap();
    assert_eq!(cases.len(), 32);
    for case in cases {
        let field = case[0];
        for name in &case[1..] {
            let line = format!("{name};X-ID=1:M");
            let changed = edit(&card(&[&line]), |typed| {
                assert_eq!(typed.more[0].field, field);
                typed.more[0].value = "F".into();
            });
            assert!(changed.contains(&format!("{name};X-ID=1")), "{name}");
            assert_eq!(draft(&changed).more[0].value, "F");
        }
    }
}

#[test]
fn grouped_address_hints_and_undecodable_fields_survive_edits() {
    let content = card(&[
        "item1.ADR;TYPE=home:;;Main;Town;;;",
        "item1.X-ABADR:us",
        "ROLE;ENCODING=QUOTED-PRINTABLE:=XX",
    ]);
    let changed = edit(&content, |d| d.addresses[0].kind = "work".into());
    assert!(changed.contains("item1.ADR;TYPE=work:;;Main;Town;;;"));
    assert!(changed.contains("item1.X-ABADR:us"));
    assert!(draft(&changed).more.is_empty());
    assert_eq!(crate::vcard::fields::other(&changed)[0].value, "=XX");
}

#[test]
fn relabeling_a_long_encoded_field_keeps_its_value() {
    let prefix = "ROLE;ENCODING=QUOTED-PRINTABLE";
    let pad = "a".repeat(74 - prefix.len() - ";TYPE=work:".len());
    let content = card(&[&format!("{prefix}:{pad}=21end")]);
    let changed = edit(&content, |d| d.more[0].kind = "work".into());
    assert_eq!(draft(&changed).more[0].value, format!("{pad}!end"));
}

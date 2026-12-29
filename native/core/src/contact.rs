//! Stored contacts and changes to them, following `packages/core/src/models/contact.ts`. A change
//! writes anew only the lines it is about; everything else in the card stays, known or not.

pub(crate) mod rows;

use std::collections::BTreeSet;

use base64::engine::general_purpose::{STANDARD, STANDARD_PAD_INDIFFERENT};
use base64::Engine;

use crate::days::{date, invalid};
use crate::event::edit::{unsupported, Form, Stamp};
use crate::ical::{escape, unescape};
use crate::lists::keep_change;
use crate::types::*;
use crate::vcard::{Card, Property};
use crate::Result;
use rows::Row;

const FAVORITE: &str = "X-SILENTSUITE-FAVORITE";
const PHONES: &[&str] = &[
    "cell",
    "home",
    "work",
    "voice",
    "fax",
    "home,fax",
    "work,fax",
    "pager",
    "text",
    "video",
    "textphone",
    "callback",
    "main",
    "car",
    "msg",
    "bbs",
    "modem",
    "isdn",
    "pcs",
    "other",
];
const PLACES: &[&str] = &["home", "work", "other"];
/// Still shown when a vCard 4.0 has it as a `data:` address.
const LARGEST_PHOTO: usize = 749_980;
/// In base64 and with the start of such an address, as in the web app.
const LONGEST_PHOTO: usize = 1_000_000;
/// The year some apps write for a birthday without one. It has a 29th of February.
const NO_YEAR: i32 = 1604;

#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct Contact {
    /// Without an address book.
    pub(crate) draft: ContactDraft,
    pub(crate) has_photo: bool,
    pub(crate) is_group: bool,
    /// False if a change could lose something.
    pub(crate) can_change: bool,
}

impl ContactDraft {
    pub(crate) fn is_group(&self) -> bool {
        self.more
            .iter()
            .any(|row| row.field == "kind" && row.value.trim().eq_ignore_ascii_case("group"))
    }
}

impl Contact {
    /// `None` for content that is not a contact.
    pub(crate) fn read(content: &str) -> Option<Self> {
        Some(Self::of(&Card::read(content)?))
    }

    fn of(card: &Card) -> Self {
        let mut draft = ContactDraft {
            book_id: String::new(),
            shown_name: String::new(),
            prefix: String::new(),
            given: String::new(),
            middle: String::new(),
            family: String::new(),
            suffix: String::new(),
            company: String::new(),
            departments: Vec::new(),
            job_title: String::new(),
            notes: String::new(),
            phones: stored_phones(card)
                .into_iter()
                .map(|(_, row)| row)
                .collect(),
            emails: stored_emails(card)
                .into_iter()
                .map(|(_, row)| row)
                .collect(),
            addresses: stored_addresses(card)
                .into_iter()
                .map(|(_, row)| row)
                .collect(),
            more: card.fields().into_iter().map(|(_, row)| row).collect(),
            born: None,
            labels: Vec::new(),
            favorite: false,
        };
        let mut is_readable = true;
        let mut is_group = false;
        for (_, property) in card.properties() {
            match property.name.as_str() {
                "FN" => draft.shown_name = property.text(),
                "N" => {
                    let mut parts = property.components().into_iter();
                    let mut next = || parts.next().unwrap_or_default();
                    (draft.family, draft.given) = (next(), next());
                    draft.middle = next();
                    (draft.prefix, draft.suffix) = (next(), next());
                }
                "ORG" => {
                    let mut parts = property.components().into_iter();
                    draft.company = parts.next().unwrap_or_default();
                    draft.departments = parts.collect();
                }
                "TITLE" => draft.job_title = property.text(),
                "NOTE" => draft.notes = property.text(),
                "BDAY" => draft.born = birthday(&property),
                "CATEGORIES" => add_labels(&mut draft.labels, property.texts()),
                "TEL" | "EMAIL" | "ADR" | "X-ABLABEL" => {}
                FAVORITE => {
                    draft.favorite |= property.value == "1";
                    continue;
                }
                "KIND" | "X-ADDRESSBOOKSERVER-KIND" => {
                    is_group |= property.value.trim().eq_ignore_ascii_case("group");
                    continue;
                }
                _ => continue,
            }
            is_readable &= property.is_readable();
        }
        if draft.shown_name.trim().is_empty() {
            draft.shown_name = name_of(&draft);
        }
        let version = card.last("VERSION");
        let is_old = version.is_some_and(|(_, version)| version.value.trim() == "2.1");
        Self {
            draft: rows::numbered(&draft),
            has_photo: photo_of(card).is_some(),
            is_group,
            can_change: is_readable && !is_old && card.is_whole(),
        }
    }

    /// For the editor.
    pub(crate) fn draft(&self, book_id: &str) -> ContactDraft {
        ContactDraft {
            book_id: book_id.to_owned(),
            ..self.draft.clone()
        }
    }

    pub(crate) fn name(&self) -> &str {
        if self.draft.shown_name.is_empty() {
            "Untitled"
        } else {
            &self.draft.shown_name
        }
    }
}

/// A photo that is only linked is never loaded.
pub(crate) fn photo(content: &str) -> Option<Vec<u8>> {
    photo_of(&Card::read(content)?)
}

/// What the user has done to the photo. Without `base` it is a new contact.
pub(crate) fn photo_edit(base: Option<&str>, left: &str) -> PhotoEdit {
    let is_same = base.is_some_and(|base| written_photo(base) == written_photo(left));
    match photo(left) {
        _ if is_same => PhotoEdit::Keep,
        None if base.is_some() => PhotoEdit::Remove,
        None => PhotoEdit::Keep,
        Some(jpeg) => {
            // Another client can have put another kind of picture there, which cannot be saved anew.
            let new = PhotoEdit::Replace { jpeg };
            check_photo(&new).map_or(PhotoEdit::Keep, |()| new)
        }
    }
}

/// As it is in the card. A photo that is only linked can have been removed, too.
fn written_photo(content: &str) -> Option<String> {
    let card = Card::read(content)?;
    let (_, photo) = card.last("PHOTO")?;
    Some(photo.value.to_owned())
}

/// Also one that cannot be read or is only linked.
pub(crate) fn has_picture(content: &str) -> bool {
    written_photo(content).is_some_and(|photo| !photo.trim().is_empty())
}

fn photo_of(card: &Card) -> Option<Vec<u8>> {
    let (_, photo) = card.last("PHOTO")?;
    if photo.value.len() > LONGEST_PHOTO {
        return None;
    }
    let value = unescape(photo.value);
    let starts = |text: &str| {
        let start = value.get(..text.len());
        start.is_some_and(|start| start.eq_ignore_ascii_case(text))
    };
    let is_link = photo.has_value_type("URI") || photo.has_value_type("URL");
    let encoded = if starts("data:") {
        let (kind, data) = value.split_once(',')?;
        let is_image = starts("data:image/") && kind.to_ascii_lowercase().ends_with(";base64");
        is_image.then_some(data)?
    } else if is_link || starts("http://") || starts("https://") {
        return None;
    } else if matches!(photo.encoding().as_deref(), Some("B" | "BASE64")) || value.len() > 100 {
        value.as_str()
    } else {
        return None;
    };
    let encoded: String = encoded.chars().filter(|c| !c.is_whitespace()).collect();
    let bytes = STANDARD_PAD_INDIFFERENT.decode(encoded).ok()?;
    (!bytes.is_empty()).then_some(bytes)
}

type Stored<R> = Vec<(usize, R)>;

/// With the places of their lines. Empty ones are not shown.
fn stored_rows<R: Row>(
    card: &Card,
    name: &str,
    read: impl Fn(String, &Property) -> R,
) -> Stored<R> {
    let labels = card.labels();
    let found = card.properties().filter(|(_, one)| one.name == name);
    let found = found.map(|(at, one)| (at, read(Card::kind(&one, &labels), &one)));
    found.filter(|(_, row)| !row.is_empty()).collect()
}

fn stored_phones(card: &Card) -> Stored<ContactRow> {
    stored_rows(card, "TEL", |kind, phone| ContactRow {
        stored_row: None,
        kind,
        value: plain_number(phone.text()),
    })
}

fn stored_emails(card: &Card) -> Stored<ContactRow> {
    stored_rows(card, "EMAIL", |kind, email| ContactRow {
        stored_row: None,
        kind,
        value: email.text(),
    })
}

fn stored_addresses(card: &Card) -> Stored<AddressRow> {
    stored_rows(card, "ADR", |kind, address| {
        let mut parts = address.components().into_iter();
        let mut next = || parts.next().unwrap_or_default();
        AddressRow {
            stored_row: None,
            kind,
            po_box: next(),
            second_line: next(),
            street: next(),
            city: next(),
            region: next(),
            postal_code: next(),
            country: next(),
        }
    })
}

/// A number can be written as a `tel:` address.
fn plain_number(value: String) -> String {
    let is_address = |start: &str| start.eq_ignore_ascii_case("tel:");
    if !value.get(..4).is_some_and(is_address) {
        return value;
    }
    let number = value[4..].to_owned();
    let mut bytes = Vec::new();
    let mut rest = number.as_bytes();
    while let [first, after @ ..] = rest {
        rest = after;
        if *first != b'%' {
            bytes.push(*first);
            continue;
        }
        let digit = |at: usize| char::from(*after.get(at)?).to_digit(16);
        let byte = digit(0).zip(digit(1)).map(|(high, low)| high * 16 + low);
        let Some(byte) = byte.and_then(|byte| u8::try_from(byte).ok()) else {
            return number;
        };
        bytes.push(byte);
        rest = &after[2..];
    }
    String::from_utf8(bytes).unwrap_or(number)
}

/// A label counts once, however it is written.
fn add_labels(labels: &mut Vec<String>, more: Vec<String>) {
    let known = labels.iter().map(|label| label.to_lowercase());
    let mut known: BTreeSet<String> = known.collect();
    for label in more {
        let label = label.trim();
        if !label.is_empty() && known.insert(label.to_lowercase()) {
            labels.push(label.to_owned());
        }
    }
}

/// What is not a whole date is shown as it is written.
pub(crate) fn birthday(property: &Property) -> Option<Birthday> {
    let value = property.value.trim();
    if value.is_empty() {
        return None;
    }
    let day = (!property.has_value_type("text"))
        .then(|| {
            // A time of birth is left out.
            let day = value.split(['T', 't']).next()?;
            let (year, day) = match day.strip_prefix("--") {
                Some(day) => (None, day),
                None => (Some(day.get(..4)?), day.get(4..)?),
            };
            let digits = day.strip_prefix('-').unwrap_or(day);
            let digits = match digits.len() {
                5 if digits.as_bytes()[2] == b'-' => digits.replacen('-', "", 1),
                _ => digits.to_owned(),
            };
            let is_date = digits.len() == 4 && digits.bytes().all(|digit| digit.is_ascii_digit());
            let is_year = |year: &str| year.bytes().all(|digit| digit.is_ascii_digit());
            if !is_date || !year.is_none_or(is_year) {
                return None;
            }
            let marked = property.parameter("X-APPLE-OMIT-YEAR");
            let year = year.filter(|year| marked.as_deref() != Some(*year));
            Some(Birthday::Date {
                year: year.map(str::parse).transpose().ok()?,
                month: digits[..2].parse().ok()?,
                day: digits[2..].parse().ok()?,
            })
        })
        .flatten()
        .filter(|day| check_birthday(day).is_ok());
    Some(day.unwrap_or_else(|| Birthday::Text {
        words: property.text(),
    }))
}

fn check_birthday(day: &Birthday) -> Result<()> {
    if let Birthday::Date { year, month, day } = *day {
        // Without a year it can be the 29th of February.
        let year = year.unwrap_or(NO_YEAR);
        if !(1..=9999).contains(&year) {
            return Err(invalid("not a year"));
        }
        date(CivilDate { year, month, day })?;
    }
    Ok(())
}

fn birthday_line(born: &Birthday, is_version_4: bool) -> String {
    match born {
        Birthday::Text { words } => format!("BDAY;VALUE=text:{}", escape(words)),
        Birthday::Date {
            year: Some(year),
            month,
            day,
        } if is_version_4 => format!("BDAY:{year:04}{month:02}{day:02}"),
        Birthday::Date {
            year: Some(year),
            month,
            day,
        } => format!("BDAY:{year:04}-{month:02}-{day:02}"),
        Birthday::Date {
            year: None,
            month,
            day,
        } if is_version_4 => format!("BDAY:--{month:02}{day:02}"),
        // This version has no date without a year.
        Birthday::Date {
            year: None,
            month,
            day,
        } => format!("BDAY;X-APPLE-OMIT-YEAR={NO_YEAR}:{NO_YEAR}-{month:02}-{day:02}"),
    }
}

fn name_of(draft: &ContactDraft) -> String {
    let name = format!("{} {}", draft.given.trim(), draft.family.trim());
    if name.trim().is_empty() {
        draft.company.trim().to_owned()
    } else {
        name.trim().to_owned()
    }
}

/// What the user typed, if it can be saved: without empty rows, and with those of the card first and
/// in their order. `before` is the contact that is changed. `kept` is the draft of an entry that this
/// one replaces: a label in it can be of a row that the contact does not have any more.
pub(crate) fn checked(
    mut draft: ContactDraft,
    before: Option<&ContactDraft>,
    kept: Option<&ContactDraft>,
) -> Result<ContactDraft> {
    if draft.shown_name.trim().is_empty() {
        draft.shown_name = name_of(&draft);
        if draft.shown_name.is_empty() {
            return Err(invalid("a contact needs a name"));
        }
    }
    if let Some(born) = &draft.born {
        check_birthday(born)?;
    }
    let labels = std::mem::take(&mut draft.labels);
    add_labels(&mut draft.labels, labels);
    let fields = before.map(|c| c.more.as_slice()).unwrap_or_default();
    let retained = kept.map(|c| c.more.as_slice()).unwrap_or_default();
    crate::vcard::fields::check(&mut draft.more, fields, retained)?;
    if before.is_none_or(|old| old.departments != draft.departments) {
        draft.departments.retain(|d| !d.trim().is_empty());
    }
    let rows = |contact: Option<&ContactDraft>| match contact {
        Some(contact) => (
            contact.phones.clone(),
            contact.emails.clone(),
            contact.addresses.clone(),
        ),
        None => (Vec::new(), Vec::new(), Vec::new()),
    };
    let (before, kept) = (rows(before), rows(kept));
    rows::check(&mut draft.phones, &before.0, &kept.0, PHONES)?;
    rows::check(&mut draft.emails, &before.1, &kept.1, PLACES)?;
    rows::check(&mut draft.addresses, &before.2, &kept.2, PLACES)?;
    Ok(draft)
}

pub(crate) fn check_photo(photo: &PhotoEdit) -> Result<()> {
    match photo {
        PhotoEdit::Replace { jpeg } if !jpeg.starts_with(&[0xff, 0xd8, 0xff]) => {
            Err(invalid("the photo is not a JPEG"))
        }
        PhotoEdit::Replace { jpeg } if jpeg.len() > LARGEST_PHOTO => {
            Err(invalid("the photo is too large"))
        }
        _ => Ok(()),
    }
}

/// The content of a new contact. `typed` is [`checked`].
pub(crate) fn create(typed: &ContactDraft, photo: &PhotoEdit, stamp: &Stamp) -> Result<String> {
    write(Card::new(stamp.uid), typed, photo, stamp)
}

/// `typed` is [`checked`]. Afterwards its rows are those of the card, in the same order.
pub(crate) fn update(
    content: &str,
    typed: &ContactDraft,
    photo: &PhotoEdit,
    stamp: &Stamp,
) -> Result<String> {
    let card = Card::read(content).filter(|card| Contact::of(card).can_change);
    let card = card.ok_or_else(|| unsupported("this contact cannot be changed safely"))?;
    write(card, typed, photo, stamp)
}

fn write(mut card: Card, typed: &ContactDraft, photo: &PhotoEdit, stamp: &Stamp) -> Result<String> {
    let old = Contact::of(&card).draft;
    for (name, old, new) in [
        ("FN", &old.shown_name, &typed.shown_name),
        ("TITLE", &old.job_title, &typed.job_title),
        ("NOTE", &old.notes, &typed.notes),
    ] {
        if old != new {
            card.set_text(name, new);
        }
    }
    set_parts(
        &mut card,
        "N",
        &[
            (0, &old.family, &typed.family),
            (1, &old.given, &typed.given),
            (2, &old.middle, &typed.middle),
            (3, &old.prefix, &typed.prefix),
            (4, &old.suffix, &typed.suffix),
        ],
        5,
    );
    if old.departments == typed.departments {
        set_parts(&mut card, "ORG", &[(0, &old.company, &typed.company)], 1);
    } else if typed.company.is_empty() && typed.departments.is_empty() {
        card.remove("ORG");
    } else {
        card.set_organization(&typed.company, &typed.departments);
    }
    if old.born != typed.born {
        match &typed.born {
            Some(born) => {
                let line = birthday_line(born, card.is_version_4());
                card.set("BDAY", line);
            }
            None => card.remove("BDAY"),
        }
    }
    if old.labels != typed.labels {
        let labels: Vec<String> = typed.labels.iter().map(|label| escape(label)).collect();
        if labels.is_empty() {
            card.remove("CATEGORIES");
        } else {
            card.set("CATEGORIES", format!("CATEGORIES:{}", labels.join(",")));
        }
    }
    if old.favorite != typed.favorite {
        if typed.favorite {
            card.set(FAVORITE, format!("{FAVORITE}:1"));
        } else {
            card.remove(FAVORITE);
        }
    }

    set_rows(&mut card, "TEL", stored_phones, &typed.phones);
    set_rows(&mut card, "EMAIL", stored_emails, &typed.emails);
    set_rows(&mut card, "ADR", stored_addresses, &typed.addresses);
    card.set_fields(&typed.more)?;
    match photo {
        PhotoEdit::Keep => {}
        PhotoEdit::Remove => card.remove("PHOTO"),
        PhotoEdit::Replace { jpeg } => {
            let jpeg = STANDARD.encode(jpeg);
            let line = if card.is_version_4() {
                format!("PHOTO:data:image/jpeg;base64,{jpeg}")
            } else {
                format!("PHOTO;ENCODING=b;TYPE=JPEG:{jpeg}")
            };
            card.set("PHOTO", line);
        }
    }
    card.set("REV", Form::Utc.line("REV", &[stamp.now]));

    let content = card.write();
    // Nothing is saved that could not be read again.
    let saved = Contact::read(&content).filter(|contact| contact.can_change);
    let is_same = saved.is_some_and(|saved| {
        let saved = saved.draft;
        saved.phones.len() == typed.phones.len()
            && saved.emails.len() == typed.emails.len()
            && saved.addresses.len() == typed.addresses.len()
            && saved.more.len() == typed.more.len()
    });
    if !is_same {
        return Err(CoreError::Internal {
            detail: "the changed contact cannot be read".to_owned(),
        });
    }
    Ok(content)
}

/// `parts` are places in the value with the old and the new text.
fn set_parts(card: &mut Card, name: &str, parts: &[(usize, &String, &String)], count: usize) {
    let changed = parts.iter().filter(|(_, old, new)| old != new);
    let changed: Vec<(usize, &str)> = changed.map(|(at, _, new)| (*at, new.as_str())).collect();
    if changed.is_empty() {
        return;
    }
    if card.last(name).is_none() {
        card.add(name, &";".repeat(count - 1));
    }
    let at = card.last(name).map(|(at, _)| at);
    card.set_components(at.expect("it was just added"), &changed);
    let is_empty = |value: &str| value.chars().all(|char| char == ';');
    if name != "N" && card.last(name).is_some_and(|(_, one)| is_empty(one.value)) {
        card.remove(name);
    }
}

fn set_rows<R: Row>(card: &mut Card, name: &str, stored: fn(&Card) -> Stored<R>, typed: &[R]) {
    let stored = stored(card);
    // From the last to the first, because a new label moves the lines behind it.
    for (place, (at, old)) in stored.iter().enumerate().rev() {
        let Some(new) = typed.iter().find(|row| row.place() == Some(place)) else {
            card.remove_labeled(*at);
            continue;
        };
        new.write_value(old, card, *at);
        if old.kind() != new.kind() {
            card.set_kind(*at, new.kind());
        }
    }
    for row in typed.iter().filter(|row| row.place().is_none()) {
        card.add_labeled(name, row.kind(), &row.new_value());
    }
}

/// Makes a kept draft fit the contact as it is now. `base` is what the user had opened.
pub(crate) fn fit(typed: &mut ContactDraft, base: &ContactDraft, now: &ContactDraft) {
    keep_change(&mut typed.shown_name, &base.shown_name, &now.shown_name);
    keep_change(&mut typed.prefix, &base.prefix, &now.prefix);
    keep_change(&mut typed.given, &base.given, &now.given);
    keep_change(&mut typed.family, &base.family, &now.family);
    keep_change(&mut typed.suffix, &base.suffix, &now.suffix);
    keep_change(&mut typed.middle, &base.middle, &now.middle);
    keep_change(&mut typed.departments, &base.departments, &now.departments);
    keep_change(&mut typed.company, &base.company, &now.company);
    keep_change(&mut typed.job_title, &base.job_title, &now.job_title);
    keep_change(&mut typed.notes, &base.notes, &now.notes);
    keep_change(&mut typed.born, &base.born, &now.born);
    keep_change(&mut typed.labels, &base.labels, &now.labels);
    keep_change(&mut typed.favorite, &base.favorite, &now.favorite);
    rows::fit(&mut typed.more, &base.more, &now.more);
    rows::fit(&mut typed.phones, &base.phones, &now.phones);
    rows::fit(&mut typed.emails, &base.emails, &now.emails);
    rows::fit(&mut typed.addresses, &base.addresses, &now.addresses);
}

#[cfg(test)]
mod tests;

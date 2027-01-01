//! File previews only. Import identities are assigned across the entire selection.
use std::borrow::Cow;
use std::collections::BTreeSet;

use icu_normalizer::ComposingNormalizerBorrowed;

use super::Entry;
use crate::vcard::Card;

pub(super) fn markdown(
    name: &str,
    bytes: &[u8],
    modified_ms: Option<i64>,
    restore: bool,
) -> Option<Entry> {
    let (stem, extension) = name.rsplit_once('.')?;
    if !extension.eq_ignore_ascii_case("md")
        || name.split(['/', '\\']).any(|part| part.starts_with('.'))
        || bytes.len() > 512 * 1024
        || bytes.contains(&0)
    {
        return None;
    }
    let text = std::str::from_utf8(bytes).ok()?;
    let saved = if restore { export_header(text) } else { None };
    let (title, date, body) = saved.unwrap_or_else(|| (stem.replace('\\', "/"), None, text));
    let title = if title.trim().is_empty() {
        "Untitled".to_owned()
    } else {
        title
    };
    Some(Entry {
        csv_hash: None,
        incomplete: false,
        key: ComposingNormalizerBorrowed::new_nfc()
            .normalize(&title)
            .into_owned(),
        title,
        content: body.to_owned(),
        modified_ms: date.or(modified_ms),
    })
}

fn export_header(text: &str) -> Option<(String, Option<i64>, &str)> {
    let mut rest = text.strip_prefix("---\n")?;
    let mut title = None;
    let mut modified = None;
    if let Some(after) = rest.strip_prefix("title: ") {
        let (value, next) = after.split_once('\n')?;
        title = Some(serde_json::from_str::<String>(value).ok()?);
        rest = next;
    }
    if let Some(after) = rest.strip_prefix("modified: ") {
        let (value, next) = after.split_once('\n')?;
        modified = Some(value.parse::<jiff::Timestamp>().ok()?.as_millisecond());
        rest = next;
    }
    let body = rest.strip_prefix("---\n")?;
    // Our quoted scalar is a JSON string, but JSON accepts other spellings too.
    // Only strip a header the exporter would have written byte for byte.
    let header = crate::export::note_header(title.as_deref(), modified);
    let end = text.len() - body.len();
    if header.as_slice() != &text.as_bytes()[..end] {
        return None;
    }
    let title = title.unwrap_or_else(|| "Untitled".to_owned());
    Some((title, modified, body))
}

fn safe_uid(uid: &str) -> bool {
    !uid.is_empty() && !uid.bytes().any(|b| b.is_ascii_control())
}

fn whole(text: &str) -> Option<Card> {
    if text.lines().any(|line| line.contains(['\r', '\0'])) {
        return None;
    }
    Card::read(text).filter(Card::is_whole)
}

fn uid(card: &Card) -> Option<String> {
    let (_, property) = card.last("UID")?;
    safe_uid(property.value).then(|| property.value.to_owned())
}

pub(super) fn contact_key(text: &str) -> Option<String> {
    uid(&whole(text)?)
}

pub(super) fn copy_contact(text: &str, uid: &str) -> Option<String> {
    if !safe_uid(uid) {
        return None;
    }
    let mut card = whole(text)?;
    card.set("UID", format!("UID:{uid}"));
    let copy = card.write();
    (contact_key(&copy).as_deref() == Some(uid)).then_some(copy)
}

fn contact(content: String) -> Option<Entry> {
    let card = whole(&content)?;
    // Reject undecodable text, but keep photos and unmodelled fields opaque.
    let mut title = String::new();
    let mut labels = None;
    for (_, property) in card.properties() {
        let text = match property.name.as_str() {
            "FN" | "N" | "ORG" | "TITLE" | "CATEGORIES" | "NOTE" | "TEL" | "EMAIL" | "ADR" => true,
            "X-ABLABEL" => {
                // Import reads only the labels consumed by the web parser.
                // Other groups stay opaque even when their labels cannot be decoded.
                let used = labels.get_or_insert_with(|| {
                    card.properties()
                        .filter(|(_, p)| matches!(p.name.as_str(), "TEL" | "EMAIL" | "ADR"))
                        .map(|(_, p)| p.group)
                        .collect::<BTreeSet<_>>()
                });
                !property.group.is_empty() && used.contains(&property.group)
            }
            _ => false,
        };
        if !text {
            continue;
        }
        if !property.is_readable() {
            return None;
        }
        if property.name == "FN" {
            title = property.text();
        }
    }
    if title.is_empty() {
        title = "Untitled".to_owned();
    }
    Some(Entry {
        csv_hash: None,
        incomplete: false,
        key: uid(&card).unwrap_or_default(),
        title,
        content,
        modified_ms: None,
    })
}

pub(super) fn contacts(bytes: &[u8]) -> (Vec<Entry>, u32) {
    if bytes.len() > 50 * 1024 * 1024 {
        return (Vec::new(), 1);
    }
    let text = contact_text(bytes);
    let mut entries = Vec::new();
    let mut skipped = 0;
    let mut current: Option<String> = None;
    // Match splitVCardFile: CRLF between physical lines, no final line ending.
    // An indented boundary is part of the previous field, including in a note.
    for line in text.trim_start_matches('\u{feff}').lines() {
        let boundary = line.trim_end();
        if boundary.eq_ignore_ascii_case("BEGIN:VCARD") {
            if current.replace(line.to_owned()).is_some() {
                skipped += 1;
            }
        } else if let Some(card) = &mut current {
            card.push_str("\r\n");
            card.push_str(line);
            if boundary.eq_ignore_ascii_case("END:VCARD") {
                if let Some(entry) = current.take().and_then(contact) {
                    entries.push(entry);
                } else {
                    skipped += 1;
                }
            }
        }
    }
    (entries, skipped + u32::from(current.is_some()))
}

// Older address books can mix UTF-8 and Windows-1252. Decide per logical
// line so one Outlook field cannot corrupt the rest of the address book.
pub(super) fn contact_text(bytes: &[u8]) -> Cow<'_, str> {
    if let Ok(text) = std::str::from_utf8(bytes) {
        return Cow::Borrowed(text);
    }
    let mut result = String::with_capacity(bytes.len());
    let mut start = 0;
    for (at, &byte) in bytes.iter().enumerate() {
        if byte == b'\n' && !matches!(bytes.get(at + 1), Some(b' ' | b'\t')) {
            decode_line(&bytes[start..=at], &mut result);
            start = at + 1;
        }
    }
    decode_line(&bytes[start..], &mut result);
    Cow::Owned(result)
}

fn decode_line(bytes: &[u8], result: &mut String) {
    if let Ok(line) = std::str::from_utf8(bytes) {
        result.push_str(line);
        return;
    }
    // A byte-counting writer may have folded in the middle of a character.
    let mut joined = Vec::with_capacity(bytes.len());
    let mut rest = bytes;
    while let Some((&first, after)) = rest.split_first() {
        joined.push(first);
        rest = after;
        if !first.is_ascii() {
            let after_cr = after.strip_prefix(b"\r").unwrap_or(after);
            if let [b'\n', b' ' | b'\t', next, ..] = after_cr {
                if next & 0xc0 == 0x80 {
                    rest = &after_cr[2..];
                }
            }
        }
    }
    if let Ok(line) = std::str::from_utf8(&joined) {
        result.push_str(line);
        return;
    }
    // Only these 32 positions differ from the direct byte-to-char mapping.
    const C1: [char; 32] = [
        '€', '\u{81}', '‚', 'ƒ', '„', '…', '†', '‡', 'ˆ', '‰', 'Š', '‹', 'Œ', '\u{8d}', 'Ž',
        '\u{8f}', '\u{90}', '‘', '’', '“', '”', '•', '–', '—', '˜', '™', 'š', '›', 'œ', '\u{9d}',
        'ž', 'Ÿ',
    ];
    for &byte in bytes {
        result.push(match byte {
            0x80..=0x9f => C1[usize::from(byte - 0x80)],
            _ => char::from(byte),
        });
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde::Deserialize;

    #[derive(Deserialize)]
    struct Examples {
        markdown: Vec<Note>,
        contacts: Vec<Book>,
    }

    #[derive(Deserialize)]
    struct Note {
        name: String,
        input: String,
        restore: bool,
        title: String,
        key: Option<String>,
        modified: i64,
        body: Option<String>,
    }

    #[derive(Deserialize)]
    struct Book {
        input: String,
        entries: Vec<(String, String)>,
        skipped: u32,
    }

    #[test]
    fn shared_web_examples() {
        let json = include_str!("../../../../packages/core/fixtures/desktop-import-text.json");
        let examples: Examples = serde_json::from_str(json).unwrap();
        for note in examples.markdown {
            let bytes = note.input.as_bytes();
            let entry = markdown(&note.name, bytes, Some(42), note.restore).unwrap();
            assert_eq!(entry.title, note.title);
            assert_eq!(entry.key, note.key.unwrap_or(note.title));
            assert_eq!(entry.modified_ms, Some(note.modified));
            let body = note.body.filter(|_| note.restore).unwrap_or(note.input);
            assert_eq!(entry.content, body);
        }
        for book in examples.contacts {
            let (entries, skipped) = contacts(book.input.as_bytes());
            assert_eq!(skipped, book.skipped);
            assert_eq!(entries.len(), book.entries.len());
            for (entry, (key, title)) in entries.into_iter().zip(book.entries) {
                assert_eq!(entry.key, key);
                assert_eq!(entry.title, title);
                assert_eq!(entry.modified_ms, None);
                assert_eq!(
                    contact_key(&entry.content),
                    (!key.is_empty()).then_some(key)
                );
            }
        }
    }

    #[test]
    fn markdown_limits_and_paths() {
        let hidden = [".md", ".x.md", "Dir/.trash/a.md", ".dir\\a.md", "a.txt"];
        for name in hidden {
            assert!(markdown(name, b"", None, false).is_none());
        }
        let mut bytes = vec![b'a'; 512 * 1024];
        let note = markdown("  .md", &bytes, None, true).unwrap();
        assert_eq!(note.title, "Untitled");
        assert_eq!(note.modified_ms, None);
        bytes.push(b'a');
        assert!(markdown("a.md", &bytes, None, false).is_none());
        assert!(markdown("a.md", b"no\0", None, false).is_none());
        assert!(markdown("a.md", b"\xff", None, false).is_none());
    }

    #[test]
    fn keep_non_export_headers_as_written() {
        for header in [
            "---\ntitle: unquoted\n---\n",
            "---\ntitle: \"A\"\r\n---\n",
            "---\ntitle: \"A\"\ntitle: \"B\"\n---\n",
            "---\nmodified: 2026-02-29T00:00:00.000Z\n---\n",
            "---\nmodified: 2026-01-01T00:00:00Z\n---\n",
            "---\ntitle: \"A\"\n---",
        ] {
            let note = markdown("Keep.md", header.as_bytes(), Some(7), true).unwrap();
            assert_eq!(note.title, "Keep");
            assert_eq!(note.content, header);
            assert_eq!(note.modified_ms, Some(7));
        }
    }

    #[test]
    fn mixed_outlook_and_utf8_including_a_fold_inside_one_character() {
        let raw = b"BEGIN:VCARD\nFN:\x93Zo\xeb\x94\nNOTE:\xe6\x9d\xb1\nEND:VCARD\n\
                    BEGIN:VCARD\nFN:Ren\xc3\r\n \xa9\nEND:VCARD";
        let (cards, skipped) = contacts(raw);
        assert_eq!(skipped, 0);
        assert_eq!(cards[0].title, "“Zoë”");
        assert!(cards[0].content.contains("NOTE:東"));
        assert_eq!(cards[1].title, "René");
    }

    #[test]
    fn copies_change_only_the_uid_and_keep_hidden_fields() {
        let other = "VERSION:4.0\r\nFN:One\r\nPHOTO;ENCODING=b:YWJj\r\nX-KEEP:one\r\n two\r\n";
        let ids = "item.UID;VALUE=text:old\r\n folded\r\nUID:last";
        let card = format!("BEGIN:VCARD\r\n{other}{ids}\r\nEND:VCARD");
        let (entries, skipped) = contacts(card.as_bytes());
        assert_eq!(skipped, 0);
        assert_eq!(entries[0].content, card);
        assert_eq!(contact_key(&card).as_deref(), Some("last"));
        let copied = copy_contact(&card, "new").unwrap();
        assert_eq!(
            copied,
            format!("BEGIN:VCARD\r\n{other}UID:new\r\nEND:VCARD")
        );
        let missing = "BEGIN:VCARD\nFN:One\nEND:VCARD";
        let uid = "名前".repeat(20);
        let copied = copy_contact(missing, &uid).unwrap();
        assert_eq!(contact_key(&copied), Some(uid));
        for bad in ["", "one\r\nFN:two", "one\0", "one\u{7f}"] {
            assert!(copy_contact(&card, bad).is_none());
        }
        let pair = format!("{card}\n{missing}");
        assert!(contact_key(&pair).is_none());
        assert!(copy_contact(&pair, "new").is_none());
    }
}

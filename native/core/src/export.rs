//! In-memory files for the native save dialog and archive writers.

use std::collections::{BTreeMap, HashSet};

use icu_normalizer::ComposingNormalizerBorrowed;

use crate::ical::export::CalendarFile;
use crate::types::*;
use crate::vcard::Card;
use crate::zones::fields;

pub(crate) fn incomplete() -> CoreError {
    CoreError::ServerUnreachable {
        detail: "sync before exporting incomplete data".to_owned(),
    }
}

pub(crate) struct Export {
    kind: ListKind,
    name: String,
    calendar: CalendarFile,
    cards: String,
    notes: Vec<ExportFile>,
    count: u32,
    pub(crate) skipped: u32,
}

impl Export {
    pub(crate) fn new(kind: ListKind, list: Option<&str>) -> Self {
        let (prefix, extension) = match kind {
            ListKind::Event => ("calendar", "ics"),
            ListKind::Task => ("tasks", "ics"),
            ListKind::Contact => ("contacts", "vcf"),
            ListKind::Note => ("notes", "zip"),
        };
        let mut name = format!("silentsuite-{prefix}");
        if let Some(list) = list {
            let lower = list.to_lowercase();
            let words = lower.split(|c: char| !c.is_ascii_alphanumeric());
            let parts: Vec<_> = words.filter(|s| !s.is_empty()).collect();
            let mut slug = parts.join("-");
            slug.truncate(100);
            name.push('-');
            name.push_str(if slug.is_empty() { "collection" } else { &slug });
        }
        Self {
            kind,
            name: format!("{name}.{extension}"),
            calendar: CalendarFile::default(),
            cards: String::new(),
            notes: Vec::new(),
            count: 0,
            skipped: 0,
        }
    }

    pub(crate) fn add(&mut self, text: &str) {
        let text = text
            .trim_start_matches('\u{feff}')
            .trim_matches(['\r', '\n']);
        let saved = match self.kind {
            ListKind::Event => self.calendar.add(text, "VEVENT"),
            ListKind::Task => self.calendar.add(text, "VTODO"),
            ListKind::Contact => {
                let intact = text.lines().all(|line| !line.contains(['\r', '\0']));
                if intact && Card::read(text).is_some_and(|card| card.is_whole()) {
                    for line in text.lines() {
                        self.cards.push_str(line);
                        self.cards.push_str("\r\n");
                    }
                    true
                } else {
                    false
                }
            }
            ListKind::Note => unreachable!(),
        };
        if saved {
            self.count += 1;
        } else {
            self.skipped += 1;
        }
    }

    pub(crate) fn note(
        &mut self,
        book: &str,
        title: Option<&str>,
        modified: Option<i64>,
        body: &[u8],
    ) {
        let book = safe_name(book, "Notebook");
        let title = title.filter(|s| !s.trim().is_empty());
        let base = safe_name(title.unwrap_or_default(), "Untitled");
        let mut head = String::from("---\n");
        if let Some(title) = title {
            head.push_str("title: \"");
            for c in title.chars() {
                match c {
                    '"' => head.push_str("\\\""),
                    '\\' => head.push_str("\\\\"),
                    '\n' => head.push_str("\\n"),
                    '\r' => head.push_str("\\r"),
                    '\t' => head.push_str("\\t"),
                    '\u{2028}' | '\u{2029}' | '\u{feff}' | '\u{fffe}' | '\u{ffff}' => {
                        head.push_str(&format!("\\u{:04x}", c as u32));
                    }
                    _ if c.is_control() => head.push_str(&format!("\\u{:04x}", c as u32)),
                    _ => head.push(c),
                }
            }
            head.push_str("\"\n");
        }
        let iso_range = -62_167_219_200_000..=253_402_300_799_999;
        if let Some(ms) = modified.filter(|ms| iso_range.contains(ms)) {
            let date = fields(ms);
            let time = date.time;
            head.push_str(&format!(
                "modified: {:04}-{:02}-{:02}T{:02}:{:02}:{:02}.{:03}Z\n",
                date.year,
                date.month + 1,
                date.day,
                time / 3_600_000,
                time / 60_000 % 60,
                time / 1000 % 60,
                time % 1000,
            ));
        }
        head.push_str("---\n");
        let mut bytes = head.into_bytes();
        bytes.extend_from_slice(body);
        self.notes.push(ExportFile {
            name: format!("{book} - {base}"),
            bytes,
        });
        self.count += 1;
    }

    pub(crate) fn finish(self) -> ExportData {
        let files = if self.kind == ListKind::Note {
            unique_names(self.notes)
        } else {
            let text = match self.kind {
                ListKind::Contact => self.cards,
                _ => self.calendar.finish(),
            };
            vec![ExportFile {
                name: self.name,
                bytes: text.into_bytes(),
            }]
        };
        ExportData {
            files,
            count: self.count,
            skipped: self.skipped,
        }
    }
}

// One flat path component. Normalize before filtering compatibility slashes and dots.
fn safe_name(raw: &str, fallback: &str) -> String {
    let normalized = ComposingNormalizerBorrowed::new_nfkc().normalize(raw);
    let mut name = String::new();
    for c in normalized.chars() {
        let c = match c {
            c if c.is_whitespace() => ' ',
            c if c.is_alphanumeric() || " ._-()".contains(c) => c,
            _ => '_',
        };
        let leading = name.is_empty() && matches!(c, '.' | ' ');
        if leading || (c == ' ' && name.ends_with(' ')) {
            continue;
        }
        if name.len() + c.len_utf8() > 60 {
            break;
        }
        name.push(c);
    }
    let name = name.trim_end_matches([' ', '.']);
    let first = name.split('.').next().unwrap_or_default();
    let stem = first.trim_end().to_ascii_uppercase();
    let device = matches!(stem.as_str(), "CON" | "PRN" | "AUX" | "NUL")
        || (stem.starts_with("COM") || stem.starts_with("LPT"))
            && stem.len() == 4
            && stem.as_bytes()[3].is_ascii_digit();
    if name.is_empty() {
        fallback.to_owned()
    } else if device {
        format!("_{name}")
    } else {
        name.to_owned()
    }
}

// Reserve originals before generating suffixes so "A (2)" never gets overwritten.
fn unique_names(mut files: Vec<ExportFile>) -> Vec<ExportFile> {
    let key = |name: &str| name.to_uppercase().to_lowercase();
    let mut taken: HashSet<_> = files.iter().map(|file| key(&file.name)).collect();
    let mut next = BTreeMap::new();
    for file in &mut files {
        let number = next.entry(key(&file.name)).or_insert(1);
        if *number == 1 {
            file.name.push_str(".md");
        } else {
            loop {
                let name = format!("{} ({number})", file.name);
                if taken.insert(key(&name)) {
                    file.name = format!("{name}.md");
                    break;
                }
                *number += 1;
            }
        }
        *number += 1;
    }
    files.sort_by(|a, b| a.name.cmp(&b.name));
    files
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn one_calendar_with_overrides_alarms_and_a_single_zone_definition() {
        let mut export = Export::new(ListKind::Event, Some("../My Work!"));
        let item = |uid, zone| {
            format!(
                "BEGIN:VCALENDAR\nBEGIN:VTIMEZONE\nTZID:Custom\nX-ID:{zone}\nEND:VTIMEZONE\n\
                 BEGIN:VEVENT\nUID:{uid}\nDTSTART:20260601T090000Z\nRRULE:FREQ=DAILY\n\
                 BEGIN:VALARM\nACTION:DISPLAY\nTRIGGER:-PT15M\nEND:VALARM\nEND:VEVENT\n\
                 BEGIN:VEVENT\nUID:{uid}\nRECURRENCE-ID:20260602T090000Z\n\
                 DTSTART:20260602T100000Z\nX-KEEP:yes\nEND:VEVENT\nEND:VCALENDAR"
            )
        };
        export.add(&item(1, 1));
        export.add(&item(2, 1));
        export.add(&item(3, 2));
        export.add("BEGIN:VEVENT\nEND:VCALENDAR");
        let data = export.finish();
        assert_eq!((data.count, data.skipped), (2, 2));
        assert_eq!(data.files[0].name, "silentsuite-calendar-my-work.ics");
        let text = std::str::from_utf8(&data.files[0].bytes).unwrap();
        assert_eq!(text.matches("BEGIN:VCALENDAR").count(), 1);
        assert_eq!(text.matches("BEGIN:VTIMEZONE").count(), 1);
        assert_eq!(text.matches("BEGIN:VALARM").count(), 2);
        assert_eq!(text.matches("X-KEEP:yes").count(), 2);
        assert!(text.ends_with("END:VEVENT\r\nEND:VCALENDAR"));
    }

    #[test]
    fn task_and_contact_preserve_unknown_properties_and_crlf() {
        let mut tasks = Export::new(ListKind::Task, None);
        tasks.add("BEGIN:VTODO\nUID:1\nX-ROW:test\nEND:VTODO");
        let task = tasks.finish().files.remove(0);
        assert_eq!(task.name, "silentsuite-tasks.ics");
        let text = std::str::from_utf8(&task.bytes).unwrap();
        assert!(text.contains("X-ROW:test\r\n"));
        let mut contacts = Export::new(ListKind::Contact, None);
        let card = "BEGIN:VCARD\nVERSION:3.0\nFN:Å\nX-ROW:1\nEND:VCARD\n";
        contacts.add(card);
        contacts.add("BEGIN:VCARD");
        let data = contacts.finish();
        assert_eq!((data.count, data.skipped), (1, 1));
        assert_eq!(data.files[0].name, "silentsuite-contacts.vcf");
        assert!(data.files[0].bytes == card.replace('\n', "\r\n").as_bytes());
    }

    #[test]
    fn flat_markdown_names_and_lossless_frontmatter() {
        let mut export = Export::new(ListKind::Note, None);
        for title in ["A", "a", "A (2)", "../ＣＯＮ／\\x\u{202e}"] {
            export.note("..\\Work", Some(title), None, b"");
        }
        let data = export.finish();
        assert_eq!(data.count, 4);
        let mut names = HashSet::new();
        for file in data.files {
            assert!(names.insert(file.name.to_lowercase()));
            assert!(!file.name.contains(['/', '\\', '\u{202e}']));
            assert!(!file.name.starts_with('.'));
        }
        assert_eq!(safe_name("ＣＯＮ.txt", "x"), "_CON.txt");
        let mut export = Export::new(ListKind::Note, None);
        export.note("Work", Some("a\"\n---"), Some(1), b"\0\xff");
        let data = export.finish();
        let head = b"---\ntitle: \"a\\\"\\n---\"\nmodified: 1970-01-01T00:00:00.001Z\n---\n";
        assert!(data.files[0].bytes.starts_with(head));
        assert!(data.files[0].bytes.ends_with(b"\0\xff"));
    }
}

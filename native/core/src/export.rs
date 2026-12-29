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
    books: BTreeMap<String, Notebook>,
    count: u32,
    pub(crate) skipped: u32,
}

struct Notebook {
    name: String,
    files: BTreeMap<String, ExportFile>,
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
            books: BTreeMap::new(),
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

    pub(crate) fn notebook(&mut self, id: &str, name: &str) {
        self.books.insert(
            id.to_owned(),
            Notebook {
                name: safe_name(name, "Notebook"),
                files: BTreeMap::new(),
            },
        );
    }

    pub(crate) fn note(
        &mut self,
        book: &str,
        uid: &str,
        title: Option<&str>,
        modified: Option<i64>,
        body: &[u8],
    ) {
        let notebook = self.books.get_mut(book).expect("registered notebook");
        let base = safe_name(title.unwrap_or_default(), "Untitled");
        let mut bytes = note_header(title, modified);
        bytes.extend_from_slice(body);
        notebook.files.insert(
            uid.to_owned(),
            ExportFile {
                name: base,
                folder: None,
                bytes,
            },
        );
        self.count += 1;
    }

    pub(crate) fn finish(self) -> ExportData {
        let mut folders = Vec::new();
        let files = if self.kind == ListKind::Note {
            // Reserve original names first, in stable ID order at each level.
            let mut books: Vec<_> = self.books.into_values().collect();
            unique_names(books.iter_mut().map(|b| &mut b.name));
            let mut files = Vec::new();
            for mut book in books {
                unique_names(book.files.values_mut().map(|f| &mut f.name));
                for mut file in book.files.into_values() {
                    file.folder = Some(book.name.clone());
                    file.name.push_str(".md");
                    files.push(file);
                }
                folders.push(book.name);
            }
            folders.sort();
            files.sort_by(|a, b| (&a.folder, &a.name).cmp(&(&b.folder, &b.name)));
            files
        } else {
            let text = match self.kind {
                ListKind::Contact => self.cards,
                _ => self.calendar.finish(),
            };
            vec![ExportFile {
                name: self.name.clone(),
                folder: None,
                bytes: text.into_bytes(),
            }]
        };
        ExportData {
            suggested_name: self.name,
            folders,
            files,
            count: self.count,
            skipped: self.skipped,
        }
    }
}

pub(crate) fn note_header(title: Option<&str>, modified: Option<i64>) -> Vec<u8> {
    let mut head = String::from("---\n");
    if let Some(title) = title.filter(|s| !s.trim().is_empty()) {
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
    head.into_bytes()
}

// One flat path component. Normalize before filtering compatibility slashes and dots.
fn safe_name(raw: &str, fallback: &str) -> String {
    let normalized = ComposingNormalizerBorrowed::new_nfkc().normalize(raw);
    let mut name = String::new();
    for c in normalized.chars() {
        let c = match c {
            '\t'..='\r' | '\u{85}' | '\u{2028}' | '\u{2029}' => ' ',
            c if c.is_control() || r#"<>:"/\|?*"#.contains(c) => '_',
            '\u{61c}'
            | '\u{200e}'
            | '\u{200f}'
            | '\u{202a}'..='\u{202e}'
            | '\u{2066}'..='\u{2069}'
            | '¥'
            | '₩'
            | '⁄'
            | '∕'
            | '∖'
            | '⧵'
            | '⧸'
            | '⧹' => '_',
            // Remaining Default_Ignorable_Code_Point ranges from notes-export.ts.
            c if matches!(c as u32, 0xad | 0x34f | 0x115f..=0x1160 | 0x17b4..=0x17b5
                | 0x180b..=0x180f | 0x200b..=0x200d | 0x2060..=0x206f | 0x3164
                | 0xfe00..=0xfe0f | 0xfeff | 0xffa0 | 0xfff0..=0xfff8 | 0x1bca0..=0x1bca3
                | 0x1d173..=0x1d17a | 0xe0000..=0xe0fff) =>
            {
                continue
            }
            c => c,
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
    // Removing invisible marks can bring a combining mark next to its base.
    // Normalize before allocating distinct filenames on macOS and Windows.
    let normalized = ComposingNormalizerBorrowed::new_nfkc().normalize(&name);
    let name = normalized.trim_matches(|c: char| c == '.' || c.is_whitespace());
    let first = name.split('.').next().unwrap_or_default();
    let stem = first.trim_end().to_ascii_uppercase();
    let device = matches!(
        stem.as_str(),
        "CON" | "PRN" | "AUX" | "NUL" | "CONIN$" | "CONOUT$"
    ) || (stem.starts_with("COM") || stem.starts_with("LPT"))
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
fn unique_names<'a>(entries: impl Iterator<Item = &'a mut String>) {
    let names: Vec<_> = entries.collect();
    let key = |name: &str| name.to_uppercase().to_lowercase();
    let mut taken: HashSet<_> = names.iter().map(|name| key(name)).collect();
    let mut next = BTreeMap::new();
    for name in names {
        let number = next.entry(key(name)).or_insert(1);
        if *number > 1 {
            loop {
                let candidate = format!("{name} ({number})");
                if taken.insert(key(&candidate)) {
                    *name = candidate;
                    break;
                }
                *number += 1;
            }
        }
        *number += 1;
    }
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
    fn identical_notebook_names_keep_every_folder_and_use_separate_file_names() {
        let mut export = Export::new(ListKind::Note, Some("My Work"));
        export.notebook("z", "ideas");
        export.notebook("a", "Ideas");
        export.notebook("b", "Ideas (2)");
        export.note("z", "a", Some("Draft"), None, b"z");
        export.note("a", "a", Some("Draft"), None, b"a");
        let data = export.finish();
        assert_eq!(data.suggested_name, "silentsuite-notes-my-work.zip");
        assert_eq!(data.folders, ["Ideas", "Ideas (2)", "ideas (3)"]);
        assert_eq!(data.files.len(), 2);
        for (file, folder) in data.files.iter().zip(["Ideas", "ideas (3)"]) {
            assert_eq!(file.folder.as_deref(), Some(folder));
            assert_eq!(file.name, "Draft.md");
        }
        assert_eq!(safe_name("e\u{200d}\u{301}", "x"), "é");
        assert_eq!(safe_name("\u{1680}", "x"), "x");
        assert_eq!(safe_name("آية \u{06dd} ١", "x"), "آية \u{06dd} ١");
        assert_eq!(safe_name("CONOUT$.txt", "x"), "_CONOUT$.txt");
        assert_eq!(safe_name("a\u{200b}\u{202e}b🚀", "x"), "a_b🚀");
        assert_eq!(safe_name(".. /a\\b ", "x"), "_a_b");
    }

    #[test]
    fn notebook_folders_and_lossless_frontmatter() {
        let mut export = Export::new(ListKind::Note, None);
        export.notebook("work", "..\\Work");
        for title in ["A", "a", "A (2)", "../ＣＯＮ／\\x\u{202e}"] {
            export.note("work", title, Some(title), None, b"");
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
        export.notebook("work", "Work");
        export.note("work", "one", Some("a\"\n---"), Some(1), b"\0\xff");
        let data = export.finish();
        let head = b"---\ntitle: \"a\\\"\\n---\"\nmodified: 1970-01-01T00:00:00.001Z\n---\n";
        assert!(data.files[0].bytes.starts_with(head));
        assert!(data.files[0].bytes.ends_with(b"\0\xff"));
    }
}

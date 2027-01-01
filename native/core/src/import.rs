//! File import. Only the worker holds the contents. A preview is for one list
//! in one open session and does not authorize any writes.
mod calendar;
mod csv;
mod text;

use std::collections::{HashMap, HashSet};

use aws_lc_rs::digest::{digest, SHA256};
use icu_normalizer::ComposingNormalizerBorrowed;

use crate::days::invalid;
use crate::{DuplicateChoice, ImportFile, ImportPreview, ImportProgress, ListKind, Result};

pub(crate) struct Entry {
    pub(crate) key: String,
    pub(crate) title: String,
    pub(crate) content: String,
    pub(crate) modified_ms: Option<i64>,
    csv_hash: Option<String>,
    incomplete: bool,
}

impl Entry {
    pub(crate) fn set_uid(&mut self, kind: ListKind, uid: &str) -> Result<()> {
        let task = kind == ListKind::Task;
        let copy = match kind {
            ListKind::Event | ListKind::Task => calendar::copy_calendar(&self.content, task, uid),
            ListKind::Contact => text::copy_contact(&self.content, uid),
            ListKind::Note => return Err(invalid("notes have no file UID")),
        };
        let copy = copy.ok_or_else(|| invalid("could not assign a file UID"))?;
        self.key = key(kind, &copy).ok_or_else(|| invalid("missing file UID"))?;
        self.content = copy;
        Ok(())
    }
}

pub(crate) fn key(kind: ListKind, value: &str) -> Option<String> {
    match kind {
        ListKind::Note => Some(
            ComposingNormalizerBorrowed::new_nfc()
                .normalize(value)
                .into_owned(),
        ),
        ListKind::Contact => text::contact_key(value),
        ListKind::Event | ListKind::Task => calendar::calendar_key(value, kind == ListKind::Task),
    }
}

fn hash_text(source: &str) -> String {
    let hash = digest(&SHA256, source.as_bytes());
    hash.as_ref().iter().map(|b| format!("{b:02x}")).collect()
}

// Reserve explicit UIDs even in later files. Count identical inputs in one pass
// so a large set of identical cards does not scan from suffix 1 each time.
fn assign(kind: ListKind, entries: &mut [Entry]) -> Result<()> {
    let reserved: HashSet<_> = entries
        .iter()
        .filter_map(|entry| entry.key.lines().next().map(str::to_owned))
        .collect();
    let mut assigned = HashSet::new();
    let mut counts = HashMap::new();
    for entry in entries {
        if !entry.key.is_empty() && assigned.insert(entry.key.clone()) {
            continue;
        }
        let identity = match kind {
            ListKind::Event | ListKind::Task if !entry.key.is_empty() => {
                calendar::identity(&entry.content, kind == ListKind::Task)
            }
            _ => None,
        };
        let source = identity.as_deref().unwrap_or(&entry.content);
        let hash = entry.csv_hash.take().unwrap_or_else(|| hash_text(source));
        let n = counts.entry(hash.clone()).or_insert(0_u32);
        loop {
            *n += 1;
            let uid = format!("import-{hash}-{n}");
            if !reserved.contains(&uid) {
                entry.set_uid(kind, &uid)?;
                break;
            }
        }
    }
    Ok(())
}

pub(crate) struct Selection {
    pub(crate) entries: Vec<Entry>,
    pub(crate) skipped: u32,
}

impl Selection {
    pub(crate) fn read(kind: ListKind, files: Vec<ImportFile>, restore: bool) -> Result<Self> {
        if files.is_empty() || files.len() > 10_000 {
            return Err(invalid("choose between one and 10000 files"));
        }
        let mut entries = Vec::new();
        let mut skipped = 0;
        let mut input = 0;
        let mut output = 0;
        for file in files {
            let ImportFile {
                name,
                bytes,
                modified_ms,
            } = file;
            let extension = name
                .rsplit_once('.')
                .map(|(_, ext)| ext.to_ascii_lowercase());
            let limit = match (kind, extension.as_deref()) {
                (ListKind::Note, Some("md")) => 512 * 1024,
                (ListKind::Contact, Some("vcf")) => 50 * 1024 * 1024,
                (ListKind::Task, Some("csv")) => 10 * 1024 * 1024,
                (ListKind::Task | ListKind::Event, Some("ics")) => 10 * 1024 * 1024,
                _ => return Err(invalid("unexpected file type")),
            };
            input += bytes.len();
            if bytes.len() > limit || input > 64 * 1024 * 1024 {
                return Err(invalid("file or selection is too large"));
            }
            let (items, bad) = match kind {
                ListKind::Note => match text::markdown(&name, &bytes, modified_ms, restore) {
                    Some(note) => (vec![note], 0),
                    None => (Vec::new(), 1),
                },
                ListKind::Contact => text::contacts(&bytes),
                ListKind::Task if extension.as_deref() == Some("csv") => csv::tasks(&bytes),
                ListKind::Event | ListKind::Task => {
                    calendar::calendar(&bytes, kind == ListKind::Task)
                }
            };
            skipped += bad;
            for item in items {
                output += item.content.len() + item.key.len() + item.title.len();
                if output > 64 * 1024 * 1024 || entries.len() >= 100_000 {
                    return Err(invalid("choose a smaller selection"));
                }
                entries.push(item);
            }
        }
        if kind != ListKind::Note {
            assign(kind, &mut entries)?;
        }
        Ok(Self { entries, skipped })
    }
}

#[derive(PartialEq, Eq)]
pub(crate) struct Target {
    pub(crate) uid: String,
    pub(crate) revision: String,
}

// None as a map value is an ambiguous match, distinct from an absent key.
pub(crate) type Index = HashMap<String, Option<Target>>;

pub(crate) struct Plan {
    pub(crate) id: String,
    pub(crate) kind: ListKind,
    pub(crate) list: String,
    pub(crate) selection: Selection,
    pub(crate) index: Index,
    pub(crate) revision: String,
    pub(crate) choice: Option<DuplicateChoice>,
    pub(crate) progress: ImportProgress,
}

impl Plan {
    pub(crate) fn preview(&mut self) -> ImportPreview {
        let mut matches = 0;
        let mut ambiguous = 0;
        let mut seen = HashSet::new();
        for entry in &self.selection.entries {
            if !seen.insert(&entry.key) {
                if let Some(target) = self.index.get_mut(&entry.key) {
                    *target = None;
                }
            }
        }
        let mut titles = Vec::new();
        let mut incomplete = 0;
        for entry in &self.selection.entries {
            if let Some(target) = self.index.get(&entry.key) {
                matches += 1;
                ambiguous += u32::from(target.is_none());
            }
            incomplete += u32::from(entry.incomplete);
            titles.push(entry.title.clone());
        }
        ImportPreview {
            id: self.id.clone(),
            titles,
            incomplete,
            skipped: self.selection.skipped,
            matches,
            ambiguous,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn file(name: &str, content: &str) -> ImportFile {
        ImportFile {
            name: name.into(),
            bytes: content.as_bytes().to_vec(),
            modified_ms: None,
        }
    }

    #[test]
    fn missing_and_repeated_ids_are_stable_across_the_selection() {
        let card = "BEGIN:VCARD\r\nVERSION:3.0\r\nFN:Family\r\nEND:VCARD";
        let read = |files| Selection::read(ListKind::Contact, files, false).unwrap();
        let first = read(vec![file("a.vcf", card)]);
        let uid = &first.entries[0].key;
        assert!(uid.starts_with("import-") && uid.ends_with("-1"));
        let explicit = card.replace("FN:", &format!("UID:{uid}\r\nFN:"));
        let selection = || {
            read(vec![
                file("a.vcf", card),
                file("b.vcf", &explicit),
                file("c.vcf", &explicit),
                file("d.vcf", card),
            ])
        };
        let keys = || {
            selection()
                .entries
                .into_iter()
                .map(|entry| entry.key)
                .collect::<Vec<_>>()
        };
        let ids = keys();
        assert_eq!(ids, keys());
        assert_eq!(&ids[1], uid);
        assert!(ids[0].ends_with("-2") && ids[3].ends_with("-3"));
        assert_eq!(ids.iter().collect::<HashSet<_>>().len(), 4);
    }

    #[test]
    fn only_a_repeated_calendar_uid_ignores_a_fresh_stamp() {
        let read = |stamp| {
            let item =
                format!("BEGIN:VTODO\r\nUID:work\r\nDTSTAMP:{stamp}\r\nSUMMARY:Lunch\r\nEND:VTODO");
            let files = vec![file("a.ics", &item), file("b.ics", &item)];
            let mut rows = Selection::read(ListKind::Task, files, false).unwrap();
            assert_eq!(rows.entries[0].key, "work");
            rows.entries.pop().unwrap()
        };
        let first = read("20261228T120000Z");
        let later = read("20261229T120000Z");
        assert_eq!(first.key, later.key);
        assert_ne!(first.content, later.content);
    }

    #[test]
    fn markdown_titles_match_without_case_folding_and_csv_gets_an_id() {
        let notes = vec![
            file("Café.md", "one"),
            file("Cafe\u{301}.md", "two"),
            file("café.md", "three"),
        ];
        let read = Selection::read(ListKind::Note, notes, false).unwrap();
        assert_eq!(read.entries[0].key, read.entries[1].key);
        assert_ne!(read.entries[0].key, read.entries[2].key);
        let files = vec![file("tasks.csv", "TYPE,CONTENT\ntask,Milk\n")];
        let tasks = Selection::read(ListKind::Task, files, false).unwrap();
        assert!(tasks.entries[0].key.starts_with("import-"));
        assert!(tasks.entries[0].content.contains("UID:import-"));
        let wrong = vec![file("a.vcf", "")];
        assert!(Selection::read(ListKind::Event, wrong, false).is_err());
    }
}

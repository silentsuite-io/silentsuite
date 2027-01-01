//! Todoist task previews, following TaskImport.tsx and parseTodoistDate.
//! Only the selection assigns UIDs, so identical rows must stay distinct.

use std::iter::Peekable;
use std::str::Chars;

use super::{text::contact_text, Entry};
use crate::days::date_time;
use crate::event::edit::{clock, Form};
use crate::ical::{Component, Document};
use crate::zones::resolve_time_zone;
use crate::{CivilDate, CivilDateTime};

const FILE_LIMIT: usize = 10 * 1024 * 1024;
const MAX_COLUMNS: usize = 256;

// Read one logical record at a time. Even a discarded record must consume its
// quoted line breaks, or text in a description could become another task.
fn record(input: &mut Peekable<Chars<'_>>) -> Option<Vec<String>> {
    let mut fields = Vec::new();
    let mut field = String::new();
    let mut quoted = false;
    let mut closed = false;
    let mut valid = true;
    while let Some(c) = input.next() {
        if c.is_control() && !matches!(c, '\r' | '\n' | '\t') {
            valid = false;
        }
        if quoted {
            match c {
                '"' if input.next_if_eq(&'"').is_some() => field.push('"'),
                '"' => {
                    quoted = false;
                    closed = true;
                }
                _ => field.push(c),
            }
            continue;
        }
        match c {
            '\n' => break,
            '\r' if input.next_if_eq(&'\n').is_some() => break,
            ',' => {
                // Todoist has about a dozen columns. Bound auxiliary storage
                // even for a file made entirely of separators.
                if fields.len() < MAX_COLUMNS - 1 {
                    fields.push(std::mem::take(&mut field));
                } else {
                    valid = false;
                    field.clear();
                }
                closed = false;
            }
            '"' if field.is_empty() && !closed => quoted = true,
            '"' | '\r' => valid = false,
            _ if closed => valid = false,
            _ => field.push(c),
        }
    }
    fields.push(field);
    (valid && !quoted).then_some(fields)
}

pub(super) fn tasks(bytes: &[u8]) -> (Vec<Entry>, u32) {
    if bytes.len() > FILE_LIMIT {
        return (Vec::new(), 1);
    }
    let text = contact_text(bytes);
    let mut input = text.trim_start_matches('\u{feff}').chars().peekable();
    let Some(mut header) = record(&mut input) else {
        return (Vec::new(), 1);
    };
    for name in &mut header {
        *name = name.trim().to_ascii_uppercase();
    }
    let columns = [
        "CONTENT",
        "TYPE",
        "DESCRIPTION",
        "PRIORITY",
        "DATE",
        "TIMEZONE",
        "DURATION",
        "DEADLINE",
    ];
    let mut indices = [None; 8];
    for (index, name) in header.iter().enumerate() {
        if let Some(column) = columns.iter().position(|&key| key == name.as_str()) {
            if indices[column].replace(index).is_some() {
                return (Vec::new(), 1);
            }
        }
    }
    if indices[0].is_none() {
        return (Vec::new(), 1);
    }

    let mut entries = Vec::new();
    let mut skipped = 0;
    let mut output = 0;
    let mut rows = std::iter::from_fn(|| {
        input.peek()?;
        Some(record(&mut input))
    })
    .filter(|row| {
        row.as_ref()
            .is_none_or(|r| r.iter().any(|s| !s.trim().is_empty()))
    })
    .map(|row| row.filter(|r| r.len() == header.len()))
    .peekable();
    while let Some(row) = rows.next() {
        let Some(row) = row else {
            skipped += 1;
            continue;
        };
        let [title, kind, notes, priority, date, zone, duration, deadline] =
            indices.map(|index| index.map_or("", |i| row[i].as_str()));
        if ["section", "meta", "note"]
            .iter()
            .any(|value| kind.trim().eq_ignore_ascii_case(value))
        {
            continue;
        }
        // Consume only adjacent comments before deriving the task's import identity.
        // A malformed row also ends the group, so comments cannot cross a skipped task.
        let mut description = indices[2].map(|_| notes.to_owned());
        if let (Some(kind), Some(content)) = (indices[1], indices[0]) {
            while let Some(Some(comment)) = rows.next_if(|next| {
                next.as_ref()
                    .is_some_and(|r| r[kind].trim().eq_ignore_ascii_case("note"))
            }) {
                if comment[content].is_empty() {
                    continue;
                }
                let text = description.get_or_insert_with(String::new);
                if !text.is_empty() {
                    text.push_str("\n\n");
                }
                text.push_str(&comment[content]);
            }
        }
        let done = kind.trim().eq_ignore_ascii_case("completed");
        let Some(mut item) = task(
            title,
            done,
            description.as_deref(),
            priority.trim(),
            date.trim(),
            zone.trim(),
        ) else {
            skipped += 1;
            continue;
        };
        // Empty durations can be exported as "None". Only numeric values count.
        let has_digit = |s: &str| s.bytes().any(|b| b.is_ascii_digit());
        item.incomplete |= has_digit(duration) || has_digit(deadline);
        output += item.content.len() + item.title.len();
        entries.push(item);
        // Stop as soon as the selection will reject this file. A short row
        // repeated millions of times must not allocate millions of entries.
        if entries.len() > 100_000 || output > 64 * 1024 * 1024 {
            break;
        }
    }
    (entries, skipped)
}

// TaskImport.tsx hashes JSON.stringify(todo) before converting to iCalendar.
// Field order and missing vs empty description both affect the generated UID.
#[derive(serde::Serialize)]
struct Identity<'a> {
    uid: &'a str,
    summary: &'a str,
    #[serde(skip_serializing_if = "Option::is_none")]
    description: Option<&'a str>,
    status: &'a str,
    #[serde(skip_serializing_if = "Option::is_none")]
    priority: Option<u8>,
    #[serde(skip_serializing_if = "Option::is_none")]
    due: Option<&'a str>,
    #[serde(rename = "dueParams", skip_serializing_if = "Option::is_none")]
    due_params: Option<serde_json::Value>,
}

fn task(
    title: &str,
    done: bool,
    notes: Option<&str>,
    priority: &str,
    date: &str,
    zone: &str,
) -> Option<Entry> {
    if title.trim().is_empty() {
        return None;
    }
    let mut todo = Component::new("VTODO");
    let normalize = |text: &str| text.replace("\r\n", "\n").replace('\r', "\n");
    let summary = normalize(title);
    todo.set_text("SUMMARY", &summary);
    todo.set_text("DESCRIPTION", &normalize(notes.unwrap_or_default()));
    let status = if done { "COMPLETED" } else { "NEEDS-ACTION" };
    todo.add(format!("STATUS:{status}"));
    let number = match priority {
        "1" => Some(1),
        "2" => Some(5),
        "3" => Some(9),
        _ => None,
    };
    if let Some(number) = number {
        todo.add(format!("PRIORITY:{number}"));
    }
    // Todoist also exports phrases like "every day". Like the web client,
    // keep the task without inventing a deadline for a recurring phrase.
    let looks_dated = date.starts_with(|c: char| c.is_ascii_digit())
        || date
            .split_whitespace()
            .next()
            .is_some_and(|word| MONTHS.contains(&word));
    let line = if looks_dated {
        Some(due(date, zone)?)
    } else {
        None
    };
    let identity = Identity {
        uid: "",
        summary: title,
        description: notes,
        status,
        priority: number,
        due: line.as_ref().and_then(|s| s.rsplit(':').next()),
        due_params: line
            .as_ref()
            .filter(|s| s.starts_with("DUE;TZID="))
            .map(|_| serde_json::json!({ "TZID": zone })),
    };
    let hash = super::hash_text(&serde_json::to_string(&identity).ok()?);
    if let Some(line) = line {
        todo.add(line);
    }
    Some(Entry {
        csv_hash: Some(hash),
        incomplete: !date.is_empty() && !looks_dated,
        key: String::new(),
        title: summary,
        content: Document::new(todo).write(),
        modified_ms: None,
    })
}

fn number(value: &str, width: usize) -> Option<i32> {
    if value.len() != width || !value.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    value.parse().ok()
}

const MONTHS: [&str; 12] = [
    "Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec",
];

// Use the two shapes Todoist exports. A host-dependent date parser can turn
// February 30 into a day in March or interpret a date in the device's zone.
fn due(value: &str, zone: &str) -> Option<String> {
    let iso = value.as_bytes().first()?.is_ascii_digit();
    let (year, month, day, time) = if iso {
        let (date, time) = match value.split_once(['T', ' ']) {
            Some((date, time)) => (date, Some(time)),
            None => (value, None),
        };
        let (year, rest) = date.split_once('-')?;
        let (month, day) = rest.split_once('-')?;
        (year, number(month, 2)?, number(day, 2)?, time)
    } else {
        let mut parts = value.split_whitespace();
        let name = parts.next()?;
        let month = MONTHS.iter().position(|&m| m == name)? as i32 + 1;
        let day = parts.next()?;
        let year = parts.next()?;
        let time = parts.next();
        if parts.next().is_some() {
            return None;
        }
        (
            year,
            month,
            number(day, 1).or_else(|| number(day, 2))?,
            time,
        )
    };
    let year = number(year, 4)?;
    if year < 100 {
        return None;
    }
    let mut at = CivilDateTime {
        date: CivilDate { year, month, day },
        hour: 0,
        minute: 0,
        second: 0,
    };
    let mut form = Form::Date;
    if let Some(time) = time {
        let (hour, rest) = time.split_once(':')?;
        let minute = if let Some((minute, second)) = rest.split_once(':') {
            if !iso || number(second, 2)? >= 60 {
                return None;
            }
            minute
        } else {
            rest
        };
        // Todoist imports have minute precision, including ISO timestamps.
        at.hour = number(hour, if !iso && hour.len() == 1 { 1 } else { 2 })?;
        at.minute = number(minute, 2)?;
        form = Form::Floating;
        if !zone.is_empty() && !zone.contains('"') && !zone.contains(char::is_whitespace) {
            if let Some(known) = resolve_time_zone(zone) {
                form = Form::Zone(zone.to_owned(), known);
            }
        }
    }
    date_time(at).ok()?;
    Some(form.line("DUE", &[clock(&at).ok()?]))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::import::calendar::{calendar_key, copy_calendar};
    use crate::task::Task;
    use crate::{TaskPriority, TaskProgress};

    #[test]
    fn report_lost_schedule_details_only_for_tasks_in_the_preview() {
        let csv = concat!(
            "TYPE,CONTENT,DATE,DURATION,DEADLINE\n",
            "task,Water plants,every monday,45,2026-12-24\n",
            "task,Walk,jeden Montag,,\n",
            "task,Read,2026-12-05 14:30,45,\n",
            "task,Book,2026-12-05,,2026-12-24\n",
            "task,Plain,,None,\n",
            "task,Meeting,Oct 15 2026,,\n",
            "note,Comment,,45,\n",
            "task,Invalid,2026-02-30,45,\n",
        );
        let (items, skipped) = tasks(csv.as_bytes());
        assert_eq!(skipped, 1);
        assert_eq!(items.len(), 6);
        for (i, item) in items.iter().enumerate() {
            assert_eq!(item.incomplete, i < 4, "{}", item.title);
        }
        let (plain, _) = tasks(b"CONTENT\nWater plants");
        assert_eq!(items[0].csv_hash, plain[0].csv_hash);
    }

    #[test]
    fn repeat_import_matches_web_with_absent_and_empty_description() {
        let cases = [
            (
                "CONTENT\nMilk",
                "78ad4e4dfef4cd4a21f7e9a375d47d9a8c66efbb3c22c17080019d294562344e",
            ),
            (
                "TYPE,CONTENT,DESCRIPTION,PRIORITY,DATE,TIMEZONE\n\
                 completed,Milk,,2,2026-12-05 14:30,Europe/Berlin",
                "4ded9f73c2d9d238523cea791561142bc047ff3efeb99478672ef92c1bb87cfc",
            ),
        ];
        for (csv, hash) in cases {
            let (mut entries, skipped) = tasks(csv.as_bytes());
            assert_eq!(skipped, 0);
            super::super::assign(crate::ListKind::Task, &mut entries).unwrap();
            assert_eq!(entries[0].key, format!("import-{hash}-1"));
        }
    }

    #[test]
    fn comments_are_part_of_the_web_import_identity() {
        let csv = "TYPE,CONTENT\nnote,Orphan\ntask,Milk\nnote,First\n\nNOTE,Second\n";
        let (items, skipped) = tasks(csv.as_bytes());
        assert_eq!((items.len(), skipped), (1, 0));
        let saved = copy_calendar(&items[0].content, true, "assigned").unwrap();
        assert_eq!(Task::read(&saved).unwrap().draft.notes, "First\n\nSecond");
        assert_eq!(
            items[0].csv_hash.as_deref(),
            Some("c345dfd3e2bf7c9dc6d166f45c80a4aba3abcb52fb7ee86c675e4375ffdd46b3")
        );
    }

    #[test]
    fn comments_do_not_cross_sections_metadata_or_invalid_tasks() {
        let csv = concat!(
            "TYPE,CONTENT,DESCRIPTION\n",
            "completed,Order,Two\nnote,\"Call, then buy\",\n",
            "section,Later,\nnote,Orphan,\n",
            "task,Next,\nmeta,Layout,\nnote,Orphan,\n",
            "task,Last,\ntask,Incomplete\nnote,Orphan,\n",
        );
        let (items, skipped) = tasks(csv.as_bytes());
        assert_eq!((items.len(), skipped), (3, 1));
        for (item, expected) in items.iter().zip(["Two\n\nCall, then buy", "", ""]) {
            let saved = copy_calendar(&item.content, true, "assigned").unwrap();
            assert_eq!(Task::read(&saved).unwrap().draft.notes, expected);
        }
    }

    #[test]
    fn multiline_todoist_export_round_trips_as_one_task_per_row() {
        let csv = concat!(
            "TYPE,CONTENT,DESCRIPTION,PRIORITY,INDENT,AUTHOR,RESPONSIBLE,DATE,DATE_LANG,TIMEZONE,DURATION,DURATION_UNIT\n",
            "task,\"Buy eggs, milk\nand tea\",\"Desc one\nDesc \"\"two\"\"\",2,1,me,,Oct 15 2025,,,,\n",
            "section,Section name,,,,,,,,,,\n",
            "completed,Later task,\"After, with comma\",1,2,me,,Oct 16 2025,,,,\n",
        );
        for ending in ["\n", "\r\n"] {
            let (items, skipped) = tasks(csv.replace('\n', ending).as_bytes());
            assert_eq!((items.len(), skipped), (2, 0));
            assert_eq!(items[0].title, "Buy eggs, milk\nand tea");
            assert!(items[0].key.is_empty());
            assert!(items[0].modified_ms.is_none());
            let saved = copy_calendar(&items[0].content, true, "assigned").unwrap();
            assert_eq!(calendar_key(&saved, true).as_deref(), Some("assigned"));
            let first = Task::read(&saved).unwrap().draft;
            assert_eq!(first.title, items[0].title);
            assert_eq!(first.notes, "Desc one\nDesc \"two\"");
            assert_eq!(first.priority, Some(TaskPriority::Medium));
            assert_eq!(first.progress, TaskProgress::NeedsAction);
            assert!(saved.contains("DUE;VALUE=DATE:20251015\r\n"));
            let next = Task::read(&items[1].content).unwrap().draft;
            assert_eq!(next.title, "Later task");
            assert_eq!(next.notes, "After, with comma");
            assert_eq!(next.priority, Some(TaskPriority::Urgent));
            assert_eq!(next.progress, TaskProgress::Completed);
        }
    }

    #[test]
    fn date_shapes_and_zones_match_todoist_previews() {
        let csv = concat!(
            "date,timezone,content,priority\n",
            "2026-12-05 14:30,Europe/Berlin,Meeting,3\n",
            "Dec 5 2026 9:05,Not/AZone,Call,4\n",
            "2026-12-05,Europe/Berlin,Day,\n",
            "2026-12-05T14:30:15,,Floating,\n",
            "Feb 29 2024 00:01,UTC,Leap day,\n",
            ",,Backlog,",
        );
        let (items, skipped) = tasks(csv.as_bytes());
        assert_eq!((items.len(), skipped), (6, 0));
        for (item, expected) in items.iter().zip([
            "DUE;TZID=Europe/Berlin:20261205T143000",
            "DUE:20261205T090500",
            "DUE;VALUE=DATE:20261205",
            "DUE:20261205T143000",
            "DUE;TZID=UTC:20240229T000100",
        ]) {
            assert!(item.content.lines().any(|line| line == expected));
            assert!(Task::read(&item.content).unwrap().draft.due.is_some());
        }
        assert!(items[0].content.contains("PRIORITY:9"));
        assert!(!items[1].content.contains("PRIORITY"));
        assert!(!items[5].content.contains("DUE"));
    }

    #[test]
    fn recurring_phrases_keep_the_task_without_a_guessed_due_date() {
        for phrase in [
            "every! 3 days",
            "daily",
            "after 3 days",
            "jeden Tag",
            "every january 31",
        ] {
            let csv = format!("CONTENT,DATE\nMilk,{phrase}");
            let (items, skipped) = tasks(csv.as_bytes());
            assert_eq!((items.len(), skipped), (1, 0));
            assert!(!items[0].content.contains("DUE"));
            assert_eq!(items[0].csv_hash, tasks(b"CONTENT\nMilk").0[0].csv_hash);
        }
    }

    #[test]
    fn invalid_dates_and_broken_records_are_skipped_not_shifted() {
        let csv = concat!(
            "TYPE,CONTENT,DATE\n",
            ",,\n",
            "task,Bad day,2026-02-30\n",
            "task,Bad time,2026-12-05 25:00\n",
            "task,Bad seconds,2026-12-05T12:15:61\n",
            "task,Unsupported,every day\n",
            "task,Missing column\n",
            "task,Too,many,columns\n",
            "task,\"Trailing\"text,\n",
            "task,Bad\"quote,\n",
            "task,,\n",
            "task,Null\0byte,\n",
            "task,Safe,2026-12-05\n",
            "task,\"Never closed\n",
            "task,Inside broken quote,\n",
        );
        let (items, skipped) = tasks(csv.as_bytes());
        assert_eq!((items.len(), skipped), (2, 10));
        assert_eq!(items[0].title, "Unsupported");
        assert!(!items[0].content.contains("DUE:"));
        assert_eq!(items[1].title, "Safe");
    }

    #[test]
    fn csv_values_cannot_create_properties_or_components() {
        let csv = concat!(
            "CONTENT,DESCRIPTION,DATE,TIMEZONE\n",
            "\"Name\nUID:other\",\"a;b\\c\nEND:VTODO\nBEGIN:VTODO\nUID:evil\",",
            "2026-10-12 15:00,\"UTC\nPRIORITY:1\"\n",
        );
        let (items, skipped) = tasks(csv.as_bytes());
        assert_eq!((items.len(), skipped), (1, 0));
        let copy = copy_calendar(&items[0].content, true, "safe").unwrap();
        assert_eq!(calendar_key(&copy, true).as_deref(), Some("safe"));
        let task = Task::read(&copy).unwrap().draft;
        assert_eq!(task.title, "Name\nUID:other");
        assert_eq!(task.notes, "a;b\\c\nEND:VTODO\nBEGIN:VTODO\nUID:evil");
        assert_eq!(task.priority, None);
        assert!(copy.contains("DUE:20261012T150000\r\n"));
    }

    #[test]
    fn keep_equal_rows_for_selection_wide_identity_and_bound_input() {
        let csv = b"\xef\xbb\xbfCONTENT\nCaf\xe9\n\nCaf\xe9";
        let (items, skipped) = tasks(csv);
        assert_eq!((items.len(), skipped), (2, 0));
        assert_eq!(items[0].title, "Café");
        assert_eq!(items[0].content, items[1].content);
        assert_eq!(items[0].content, tasks(csv).0[0].content);
        for bad in ["TYPE\ntask", "CONTENT,content\na,b", "\"CONTENT\nbad"] {
            assert_eq!(tasks(bad.as_bytes()).1, 1);
        }
        let wide = format!("CONTENT{}", ",other".repeat(MAX_COLUMNS));
        assert_eq!(tasks(wide.as_bytes()).1, 1);
        assert_eq!(tasks(&vec![b'x'; FILE_LIMIT + 1]).1, 1);
    }
}

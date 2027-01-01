//! One entry per series, including its changed dates and the zone definitions
//! it references. Keep the original properties, including ones we cannot edit.

use std::collections::{BTreeSet, HashMap, HashSet};

use jiff::tz::TimeZone;

use super::{text::contact_text, Entry};
use crate::event::When;
use crate::ical::{import, Component, Property};
use crate::zones::resolve_time_zone;

const FILE_LIMIT: usize = 10 * 1024 * 1024;

fn kind(task: bool) -> &'static str {
    if task {
        "VTODO"
    } else {
        "VEVENT"
    }
}

fn safe(value: &str) -> bool {
    !value.is_empty() && !value.bytes().any(|byte| byte.is_ascii_control())
}

fn key(main: &Component) -> Option<String> {
    let uid = main.property("UID")?.value;
    if !safe(uid) {
        return None;
    }
    match main.property("RECURRENCE-ID") {
        Some(slot) if safe(slot.value) => Some(format!("{uid}\n{}", slot.value)),
        Some(_) => None,
        None => Some(uid.to_owned()),
    }
}

pub(super) fn calendar_key(text: &str, task: bool) -> Option<String> {
    key(import::family(text, kind(task))?.main())
}

// A fresh DTSTAMP on export does not make another copy of a repeated
// UID. Only strip component stamps from the comparison, never the saved text.
pub(super) fn identity(text: &str, task: bool) -> Option<String> {
    let mut document = import::family(text, kind(task))?;
    let strip = |block: &mut Component| block.retain(|property| property.name != "DTSTAMP");
    strip(document.main_mut());
    document.retain_overrides(|block| {
        strip(block);
        true
    });
    Some(document.write())
}

pub(super) fn copy_calendar(text: &str, task: bool, uid: &str) -> Option<String> {
    if !safe(uid) {
        return None;
    }
    let mut document = import::family(text, kind(task))?;
    let replace = |component: &mut Component| component.set("UID", format!("UID:{uid}"));
    replace(document.main_mut());
    document.retain_overrides(|block| {
        replace(block);
        true
    });
    Some(document.write())
}

type Zones = HashMap<String, Option<String>>;

pub(super) fn calendar(bytes: &[u8], task: bool) -> (Vec<Entry>, u32) {
    if bytes.len() > FILE_LIMIT {
        return (Vec::new(), 1);
    }
    let text = contact_text(bytes);
    let text = text.trim_start_matches('\u{feff}');
    let Some(blocks) = import::components(text, kind(task)) else {
        return (Vec::new(), 1);
    };
    let mut zones = Zones::new();
    let mut groups: Vec<Vec<Component>> = Vec::new();
    let mut by_uid = HashMap::new();
    for block in blocks {
        if block.import_kind("VTIMEZONE") {
            if let Some(id) = block.property("TZID") {
                let mut definition = String::new();
                block.import_lines(&mut definition);
                let value = block.import_zones().map(|_| definition);
                zones
                    .entry(id.value.to_owned())
                    .and_modify(|previous| {
                        if *previous != value {
                            *previous = None;
                        }
                    })
                    .or_insert(value);
            }
        } else if block.import_kind(kind(task)) {
            let uid = block.property("UID").map_or("", |p| p.value);
            let index = if uid.is_empty() {
                groups.len()
            } else {
                *by_uid.entry(uid.to_owned()).or_insert(groups.len())
            };
            if index == groups.len() {
                groups.push(Vec::new());
            }
            groups[index].push(block);
        }
    }

    let mut entries = Vec::new();
    let mut skipped = 0;
    // A single large definition can be referenced by thousands of small items.
    // Bound the bytes materialized across all entries, including repeated zones.
    let mut remaining = 64 * 1024 * 1024;
    for mut group in groups {
        let mut masters: Vec<_> = group
            .iter()
            .enumerate()
            .filter(|(_, block)| block.property("RECURRENCE-ID").is_none())
            .map(|(index, _)| index)
            .collect();
        if masters.is_empty() {
            // Standalone changed dates each have their own duplicate key.
            masters.extend(0..group.len());
        } else if masters.len() == 1 {
            group[..=masters[0]].rotate_right(1);
            masters[0] = 0;
        } else if masters.len() < group.len() && ambiguous(&group, &masters) {
            skipped += masters.len() as u32;
            continue;
        }
        masters.push(group.len());
        for range in masters.windows(2) {
            let unit = &group[range[0]..range[1]];
            match entry(unit, task, &zones, remaining) {
                Some(item) => {
                    remaining -= item.content.len();
                    entries.push(item);
                }
                None => skipped += 1,
            }
        }
    }
    (entries, skipped)
}

// Exports place edits immediately after the master they belong to. With
// different schedules, an edit could be attached to the wrong copy.
fn ambiguous(group: &[Component], masters: &[usize]) -> bool {
    let schedule = |index: usize| {
        group[index]
            .properties()
            .filter(|p| matches!(p.name.as_str(), "DTSTART" | "DUE" | "RRULE" | "RDATE"))
            .map(|p| (p.name.clone(), p.value, p.parameter("TZID")))
            .collect::<Vec<_>>()
    };
    masters[0] != 0
        || masters
            .windows(2)
            .any(|pair| schedule(pair[0]) != schedule(pair[1]))
}

fn entry(unit: &[Component], task: bool, zones: &Zones, remaining: usize) -> Option<Entry> {
    let main = unit.first()?;
    let mut used = BTreeSet::new();
    let mut slots = HashSet::new();
    let anchor = main.property("DTSTART").or_else(|| main.property("DUE"));
    let zone = anchor.as_ref().and_then(|p| p.parameter("TZID"));
    for block in unit {
        for name in block.import_zones()? {
            if zones.contains_key(name) {
                used.insert(name);
            } else {
                resolve_time_zone(name)?;
            }
        }
        let mut unique = HashSet::new();
        for property in block.properties() {
            match property.name.as_str() {
                "UID" | "DTSTART" | "DTEND" | "DUE" | "RECURRENCE-ID" => {
                    if !unique.insert(property.name.clone()) {
                        return None;
                    }
                    if property.name == "UID" {
                        continue;
                    }
                    let time = date(property.value, &property)?;
                    if property.name == "RECURRENCE-ID" {
                        let slot = time.instant(zone, &TimeZone::UTC)?;
                        if !slots.insert((time.is_date(), slot)) {
                            return None;
                        }
                    }
                }
                "RDATE" | "EXDATE" => {
                    for value in property.value.split(',') {
                        let start = value.split_once('/').map_or(value, |(start, _)| start);
                        date(start, &property)?;
                    }
                }
                _ => {}
            }
        }
        if !task && !unique.contains("DTSTART") {
            let cancelled = block
                .property("STATUS")
                .is_some_and(|p| p.value.eq_ignore_ascii_case("CANCELLED"));
            if !cancelled || !unique.contains("RECURRENCE-ID") {
                return None;
            }
        }
    }

    let mut content =
        String::from("BEGIN:VCALENDAR\r\nVERSION:2.0\r\nPRODID:-//SilentSuite//EN\r\n");
    let mut body = String::new();
    for block in unit {
        block.import_lines(&mut body);
    }
    body.push_str("END:VCALENDAR\r\n");
    let mut available = remaining.checked_sub(content.len() + body.len())?;
    let mut definitions = Vec::new();
    for name in used {
        let definition = zones.get(name)?.as_ref()?;
        available = available.checked_sub(definition.len())?;
        definitions.push(definition);
    }
    for definition in definitions {
        content.push_str(definition);
    }
    content.push_str(&body);
    let fallback = if task {
        "Untitled Task"
    } else {
        "Untitled Event"
    };
    let title = main
        .properties()
        .filter(|p| p.name == "SUMMARY")
        .map(|p| p.text())
        .last()
        .filter(|title| !title.is_empty())
        .unwrap_or_else(|| fallback.to_owned());
    Some(Entry {
        csv_hash: None,
        incomplete: false,
        key: key(main).unwrap_or_default(),
        title,
        content,
        modified_ms: None,
    })
}

// When accepts rollover dates from stored items. Do not silently move a new
// import to a different day or let a malformed slot replace a real occurrence.
fn date(value: &str, property: &Property) -> Option<When> {
    let digits = |part: &str| part.bytes().all(|b| b.is_ascii_digit());
    if !digits(value.get(..8)?) {
        return None;
    }
    jiff::civil::Date::new(
        value[..4].parse().ok()?,
        value[4..6].parse().ok()?,
        value[6..8].parse().ok()?,
    )
    .ok()?;
    if value.len() > 8 {
        let time = value[8..].strip_prefix('T')?;
        let time = time.strip_suffix('Z').unwrap_or(time);
        if time.len() != 6 || !digits(time) {
            return None;
        }
        jiff::civil::Time::new(
            time[..2].parse().ok()?,
            time[2..4].parse().ok()?,
            time[4..].parse().ok()?,
            0,
        )
        .ok()?;
    }
    Some(When::read(value, property))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ical::CalendarItem;

    #[test]
    fn same_families_as_web_and_copies_change_only_their_own_uids() {
        let fixture: serde_json::Value = serde_json::from_str(include_str!(
            "../../../../packages/core/fixtures/desktop-import-calendar.json"
        ))
        .unwrap();
        let text = fixture["lines"]
            .as_array()
            .unwrap()
            .iter()
            .map(|line| line.as_str().unwrap())
            .collect::<Vec<_>>()
            .join("\r\n");
        for (task, name) in [(false, "events"), (true, "tasks")] {
            let (items, skipped) = calendar(text.as_bytes(), task);
            assert_eq!(skipped, 0);
            let expected = fixture[name].as_array().unwrap();
            assert_eq!(items.len(), expected.len());
            for (item, wanted) in items.iter().zip(expected) {
                assert_eq!(item.key, wanted["key"].as_str().unwrap());
                assert_eq!(item.title, wanted["title"].as_str().unwrap());
                assert_eq!(
                    calendar_key(&item.content, task).unwrap_or_default(),
                    item.key
                );
                let copied = copy_calendar(&item.content, task, "fresh").unwrap();
                let after = CalendarItem::read(&copied, kind(task)).unwrap();
                assert_eq!(
                    after.overrides.len(),
                    wanted["changes"].as_u64().unwrap() as usize
                );
                let suffix = item.key.split_once('\n').map_or("", |(_, slot)| slot);
                let new_key = calendar_key(&copied, task).unwrap();
                assert_eq!(new_key.split('\n').next(), Some("fresh"));
                assert_eq!(
                    new_key.split_once('\n').map_or("", |(_, slot)| slot),
                    suffix
                );
                assert!(!copied.contains("UID:meet"));
                assert_eq!(
                    copied.contains("BEGIN:VTIMEZONE"),
                    !task && item.key == "meet"
                );
            }
            if task {
                assert!(items[0].content.contains("RELATED-TO:parent"));
                assert!(crate::task::Task::read(&items[0].content).is_some());
            } else {
                let copy = copy_calendar(&items[0].content, false, "fresh").unwrap();
                for kept in [
                    "UID:alarm",
                    "SUMMARY:Moved",
                    "X-COLOR:pine",
                    "TRIGGER:-PT15M",
                ] {
                    assert!(copy.contains(kept));
                }
                assert!(crate::event::Event::read(&copy).is_some());
            }
        }
    }

    fn events(body: &str) -> (Vec<Entry>, u32) {
        let text = format!("BEGIN:VCALENDAR\n{body}END:VCALENDAR");
        calendar(text.as_bytes(), false)
    }

    #[test]
    fn repeated_copies_and_separate_dates_stay_distinct() {
        let series = "BEGIN:VEVENT\nUID:a\nDTSTART:20261101\nRRULE:FREQ=DAILY\nEND:VEVENT\n";
        let change = "BEGIN:VEVENT\nUID:a\nRECURRENCE-ID:20261102\nSTATUS:CANCELLED\nEND:VEVENT\n";
        let (items, skipped) = events(&format!("{series}{change}{series}{change}"));
        assert_eq!((items.len(), skipped), (2, 0));
        for item in items {
            assert_eq!(item.key, "a");
            assert_eq!(item.content.matches("RECURRENCE-ID").count(), 1);
        }
        let later = change.replace("20261102", "20261103");
        let (items, skipped) = events(&format!("{change}{later}"));
        assert_eq!(skipped, 0);
        assert_eq!(items[0].key, "a\n20261102");
        assert_eq!(items[1].key, "a\n20261103");
        assert_eq!(events(&format!("{change}{series}{series}")).1, 2);
        let other = series.replace("DAILY", "WEEKLY");
        assert_eq!(events(&format!("{series}{change}{other}")).1, 2);
        assert_eq!(events(&format!("{series}{change}{change}")).1, 1);
    }

    #[test]
    fn skip_whole_bad_families_without_losing_valid_siblings() {
        let (items, skipped) = events(concat!(
            "BEGIN:VTIMEZONE\nTZID:Custom/Here\nEND:VTIMEZONE\n",
            "BEGIN:VEVENT\nUID:a\nDTSTART:20261201\nEND:VEVENT\n",
            "BEGIN:VEVENT\nUID:a\nRECURRENCE-ID:20261202\nDTSTART:20260230\nEND:VEVENT\n",
            "BEGIN:VEVENT\nUID:b\nDTSTART:20261201\nRDATE;TZID=Unknown/Absent:20261202T090000\nEND:VEVENT\n",
            "BEGIN:VEVENT\nUID:c\nDTSTART;TZID=\"Custom/Here\":20261201T090000\nEND:VEVENT\n",
            "BEGIN:VEVENT\nUID:d\nUID:e\nDTSTART:20261201\nEND:VEVENT\n",
            "BEGIN:VEVENT\nUID:f\nDTSTART:20261201\nBEGIN:VALARM\nEND:OTHER\nEND:VEVENT\n",
        ));
        assert_eq!((items.len(), skipped), (1, 4));
        assert_eq!(items[0].key, "c");
        assert!(items[0].content.contains("TZID:Custom/Here"));
    }

    #[test]
    fn only_a_single_unambiguous_family_can_be_copied_or_matched() {
        let first = "BEGIN:VTODO\nUID:one\nEND:VTODO\n";
        let second = "BEGIN:VTODO\nUID:two\nEND:VTODO\n";
        let both = format!("BEGIN:VCALENDAR\n{first}{second}END:VCALENDAR");
        assert!(calendar_key(&both, true).is_none());
        assert!(copy_calendar(&both, true, "three").is_none());
        assert!(copy_calendar(first, true, "bad\nEND:VTODO").is_none());
        assert!(calendar_key(first, false).is_none());
        let unsafe_uid = first.replace("one", "bad\tid");
        let (items, skipped) = calendar(unsafe_uid.as_bytes(), true);
        assert_eq!(skipped, 0);
        assert_eq!(items[0].key, "");
        let copied = copy_calendar(&items[0].content, true, "three").unwrap();
        assert_eq!(calendar_key(&copied, true).as_deref(), Some("three"));
    }

    #[test]
    fn accepts_bom_legacy_text_and_a_fold_through_a_character() {
        let bytes =
            b"\xef\xbb\xbfBEGIN:VTODO\r\nSUMMARY:Caf\xc3\r\n \xa9\r\nNOTE:\x80\r\nEND:VTODO";
        let (items, skipped) = calendar(bytes, true);
        assert_eq!(skipped, 0);
        assert_eq!(items[0].title, "Café");
        assert!(items[0].content.contains("NOTE:€"));
        assert_eq!(calendar(&vec![b' '; FILE_LIMIT + 1], true).1, 1);
        assert_eq!(calendar(b"BEGIN:VTODO\nSUMMARY:Broken", true).1, 1);
        assert_eq!(events("BEGIN:VEVENT\nDTSTART:20261101\n").1, 1);
    }
}

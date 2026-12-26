//! Combine stored calendar components, including their original alarms and overrides.

use std::collections::BTreeMap;

use super::{fold, marker, Component, Document, Marker};
use crate::zones::{civil_at, fields, resolve_time_zone, wall_time_in_zone};

#[derive(Default)]
pub(crate) struct CalendarFile {
    zones: BTreeMap<String, Component>,
    entries: String,
}

impl CalendarFile {
    pub(crate) fn add(&mut self, text: &str, kind: &str) -> bool {
        let Some(document) = Document::read(text, kind) else {
            return false;
        };
        let mut pending = BTreeMap::new();
        let uid = document.main().property("UID").map(|p| p.value.to_owned());
        let mut items = String::new();
        for (index, block) in document.components.into_iter().enumerate() {
            if !balanced(&block) {
                return false;
            }
            if block.is_a(kind) {
                if index != document.main {
                    let same = block.property("UID").map(|p| p.value) == uid.as_deref();
                    if !same || uid.is_none() || block.property("RECURRENCE-ID").is_none() {
                        return false;
                    }
                }
                for line in &block.0 {
                    fold(line, &mut items);
                }
            } else if block.is_a("VTIMEZONE") {
                let Some(id) = block.property("TZID").map(|p| p.value.to_owned()) else {
                    return false;
                };
                if id.is_empty() {
                    return false;
                }
                if let Some(old) = pending.get(&id).or_else(|| self.zones.get(&id)) {
                    if old == &block {
                        continue;
                    }
                    // Using another item's definition for an unknown zone could move the event.
                    let Some(zone) = resolve_time_zone(&id) else {
                        return false;
                    };
                    let year = fields(jiff::Timestamp::now().as_millisecond()).year;
                    let offset = |month| {
                        let at = civil_at(year, month, 1).unwrap();
                        wall_time_in_zone(&zone, at) - at
                    };
                    if offset(0) == offset(6) || seasonal(old) || !seasonal(&block) {
                        continue;
                    }
                }
                pending.insert(id, block);
            } else {
                return false;
            }
        }
        // Commit definitions only once the entire item is usable.
        self.zones.extend(pending);
        self.entries.push_str(&items);
        true
    }

    pub(crate) fn finish(self) -> String {
        let mut text =
            String::from("BEGIN:VCALENDAR\r\nVERSION:2.0\r\nPRODID:-//SilentSuite//EN\r\n");
        for block in self.zones.into_values() {
            for line in block.0 {
                fold(&line, &mut text);
            }
        }
        text.push_str(&self.entries);
        text.push_str("END:VCALENDAR");
        text
    }
}

fn seasonal(block: &Component) -> bool {
    !block.inner("STANDARD").is_empty() && !block.inner("DAYLIGHT").is_empty()
}

// A malformed END must not close another item's component in the combined file.
fn balanced(block: &Component) -> bool {
    let mut stack = Vec::new();
    for line in &block.0 {
        if line.contains(['\r', '\0']) {
            return false;
        }
        match marker(line) {
            Marker::Begin => stack.push(&line[6..]),
            Marker::End => {
                let begin = stack.pop();
                if begin.is_none_or(|name| !name.eq_ignore_ascii_case(&line[4..])) {
                    return false;
                }
            }
            Marker::None => {}
        }
    }
    stack.is_empty()
}

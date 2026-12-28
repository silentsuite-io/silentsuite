//! Strict boundaries for a file that can contain many unrelated stored items.

use super::{
    blocks, fold, is, marker, outside_quotes, unfold, Component, Document, Marker, Property,
};
use crate::zones::decode_time_zone;

pub(crate) fn components(text: &str, kind: &str) -> Option<Vec<Component>> {
    let lines = unfold(text);
    if !is(lines.first()?, "BEGIN:VCALENDAR") {
        let single = Component(lines);
        return (single.is_a(kind) && checked(&single)).then_some(vec![single]);
    }
    let (end, inner) = lines[1..].split_last()?;
    if !is(end, "END:VCALENDAR") {
        return None;
    }
    let mut depth = 0usize;
    for line in inner {
        match marker(line) {
            Marker::Begin => depth += 1,
            Marker::End => depth = depth.checked_sub(1)?,
            Marker::None => {}
        }
    }
    if depth != 0 {
        return None;
    }
    blocks(&lines)
}

// Depth alone would allow an END of a different kind, or a nested event that
// another reader could mistake for an independent item.
fn checked(block: &Component) -> bool {
    let mut stack: Vec<&str> = Vec::new();
    for (index, line) in block.0.iter().enumerate() {
        if line.contains(['\r', '\0']) || (index > 0 && stack.is_empty()) {
            return false;
        }
        match marker(line) {
            Marker::Begin => {
                let name = line[6..].trim_end();
                if name.is_empty()
                    || (index > 0
                        && ["VCALENDAR", "VEVENT", "VTODO", "VTIMEZONE"]
                            .iter()
                            .any(|kind| name.eq_ignore_ascii_case(kind)))
                {
                    return false;
                }
                stack.push(name);
            }
            Marker::End => {
                let name = line[4..].trim_end();
                if stack
                    .pop()
                    .is_none_or(|start| !start.eq_ignore_ascii_case(name))
                {
                    return false;
                }
            }
            Marker::None => {
                if outside_quotes(line, ':').next().is_none()
                    || matches!(Property::read(line).name.as_str(), "BEGIN" | "END")
                {
                    return false;
                }
            }
        }
    }
    stack.is_empty()
}

impl Component {
    pub(crate) fn import_kind(&self, kind: &str) -> bool {
        self.is_a(kind)
    }

    pub(crate) fn import_lines(&self, output: &mut String) {
        for line in &self.0 {
            fold(line, output);
        }
    }

    /// Check parameters inside alarms and extensions as well as on dates.
    pub(crate) fn import_zones(&self) -> Option<Vec<&str>> {
        if !checked(self) {
            return None;
        }
        let mut names = Vec::new();
        for line in &self.0 {
            let property = Property::read(line);
            for (name, value) in property.parameters {
                if name == "TZID" {
                    let zone = decode_time_zone(value);
                    if zone.is_empty() || zone.contains('"') || zone.chars().any(char::is_control) {
                        return None;
                    }
                    names.push(zone);
                }
            }
        }
        Some(names)
    }
}

/// Accept exactly one family for matching or copying. A stored item containing
/// unrelated components must never become an update target for just one of them.
pub(crate) fn family(text: &str, kind: &str) -> Option<Document> {
    let document = Document::read(text, kind)?;
    let uid = document.main().property("UID").map(|p| p.value);
    let detached = document.main().property("RECURRENCE-ID").is_some();
    for (index, block) in document.components.iter().enumerate() {
        if !checked(block) {
            return None;
        }
        if block.is_a("VTIMEZONE") {
            continue;
        }
        if !block.is_a(kind)
            || block.lines_of("UID").len() > 1
            || block.lines_of("RECURRENCE-ID").len() > 1
            || (index != document.main
                && (detached
                    || uid.is_none_or(str::is_empty)
                    || block.property("UID").map(|p| p.value) != uid
                    || block.property("RECURRENCE-ID").is_none()))
        {
            return None;
        }
    }
    Some(document)
}

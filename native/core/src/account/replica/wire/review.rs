//! Compare only the pinned component. Calendar structure and folds have already
//! been checked by calendar(). Keep at most one component's fields in memory.

use super::operation;
use crate::ical::{outside_quotes, Property};
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};

pub(super) fn compare(text: &str, op: &Value) -> Option<Vec<Value>> {
    let component = op.get("componentKey")?;
    let uid = component.get("uid")?.as_str()?;
    let mut depth = 0;
    let mut event = false;
    let mut fields: HashMap<String, &str> = HashMap::new();
    let mut occurrences = HashSet::new();
    let mut result = None;
    for line in text.lines() {
        let (key, value) = line.split_once(':')?;
        let name = key.split(';').next()?.to_ascii_uppercase();
        // Scheduling anywhere in the record makes the whole series view-only.
        if matches!(
            name.rsplit('.').next()?,
            "METHOD" | "ATTENDEE" | "ORGANIZER"
        ) {
            return None;
        }
        match name.as_str() {
            "BEGIN" => {
                depth += 1;
                if depth == 2 {
                    event = value.eq_ignore_ascii_case("VEVENT");
                }
            }
            "END" => {
                if depth == 2 && event {
                    if Property::read(fields.get("UID")?).value != uid {
                        return None;
                    }
                    let occurrence = match fields.get("RECURRENCE-ID") {
                        Some(line) => temporal(line)?,
                        None => {
                            temporal(fields.get("DTSTART")?)?;
                            if let Some(end) = fields.get("DTEND") {
                                temporal(end)?;
                            }
                            Value::Null
                        }
                    };
                    if occurrence == component["recurrenceId"] {
                        result = Some(current(&fields, op["changes"].as_array()?)?);
                    }
                    if !occurrences.insert(occurrence) {
                        return None;
                    }
                    fields.clear();
                }
                depth -= 1;
            }
            _ if depth == 2 && event => {
                let relevant = matches!(
                    name.as_str(),
                    "UID"
                        | "RECURRENCE-ID"
                        | "DTSTART"
                        | "DTEND"
                        | "SUMMARY"
                        | "LOCATION"
                        | "DESCRIPTION"
                );
                if relevant && fields.insert(name, line).is_some() {
                    return None;
                }
            }
            _ => {}
        }
    }
    if !occurrences.contains(&Value::Null) {
        return None;
    }
    result
}

fn current(fields: &HashMap<String, &str>, changes: &[Value]) -> Option<Vec<Value>> {
    let mut values = Vec::with_capacity(changes.len());
    for change in changes {
        let field = change["field"].as_str()?;
        let line = fields.get(field);
        if matches!(field, "DTSTART" | "DTEND") {
            let value = temporal(line?)?;
            let after = &change["after"];
            if value["form"] != after["form"] || value["tzid"] != after["tzid"] {
                return None;
            }
            values.push(value);
        } else {
            let text = line.map(|line| Property::read(line).text());
            if text.as_ref().is_some_and(|s| s.len() > 4096) {
                return None;
            }
            values.push(Value::from(text));
        }
    }
    Some(values)
}

fn temporal(line: &str) -> Option<Value> {
    let colon = outside_quotes(line, ':').next()?;
    let left = &line[..colon];
    let stamp = &line[colon + 1..];
    let mut zone = None;
    let mut kind = None;
    // Property::parameter normally takes the last value. For comparison a
    // repeated domain parameter would leave the original intent ambiguous.
    let mut separators = outside_quotes(left, ';').peekable();
    while let Some(start) = separators.next() {
        let end = separators.peek().copied().unwrap_or(left.len());
        let (key, raw) = left[start + 1..end].split_once('=')?;
        let value = if let Some(quoted) = raw.strip_prefix('"') {
            quoted.strip_suffix('"')?
        } else {
            raw
        };
        if key.eq_ignore_ascii_case("TZID") {
            if value.contains('"') || zone.replace(value).is_some() {
                return None;
            }
        } else if key.eq_ignore_ascii_case("VALUE") && kind.replace(value).is_some() {
            return None;
        }
    }
    let expected = if stamp.len() == 8 {
        "DATE"
    } else {
        "DATE-TIME"
    };
    if kind.is_some_and(|k| !k.eq_ignore_ascii_case(expected)) {
        return None;
    }
    let form = if zone.is_some() {
        "tzid"
    } else if stamp.len() == 8 {
        "date"
    } else if stamp.ends_with('Z') {
        "utc"
    } else {
        "floating"
    };
    let mut value = json!({"form": form, "value": stamp});
    if let Some(zone) = zone {
        value["tzid"] = zone.into();
    }
    operation::temporal(&value)?;
    Some(value)
}

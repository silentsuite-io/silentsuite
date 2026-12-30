//! Keep the validated operation alongside its display values for conflict review.
//! This does not establish write access or confirm the provider version.

use super::{calendar, sdk_uid, uuid, Header, Proposal};
use base64::engine::general_purpose::STANDARD;
use base64::Engine;
use serde::de::{DeserializeSeed, Error, MapAccess, SeqAccess, Visitor};
use serde_json::Value;
use std::collections::HashSet;
use std::fmt;

// Parse before any map can lose duplicate keys. The deepest allowed operation
// value is a scalar inside a change's temporal value. Only changes is an array.
struct Level(u8);

impl<'de> DeserializeSeed<'de> for Level {
    type Value = Value;

    fn deserialize<D: serde::Deserializer<'de>>(self, deserializer: D) -> Result<Value, D::Error> {
        deserializer.deserialize_any(self)
    }
}

impl<'de> Visitor<'de> for Level {
    type Value = Value;

    fn expecting(&self, out: &mut fmt::Formatter<'_>) -> fmt::Result {
        out.write_str("a calendar proposal value")
    }

    fn visit_unit<E>(self) -> Result<Value, E> {
        Ok(Value::Null)
    }

    fn visit_str<E>(self, text: &str) -> Result<Value, E> {
        Ok(Value::from(text))
    }

    fn visit_u64<E>(self, number: u64) -> Result<Value, E> {
        Ok(Value::from(number))
    }

    fn visit_map<M: MapAccess<'de>>(self, mut map: M) -> Result<Value, M::Error> {
        if self.0 >= 4 {
            return Err(M::Error::custom("nested proposal"));
        }
        let mut fields = serde_json::Map::new();
        while let Some(key) = map.next_key::<String>()? {
            if fields.len() >= 11 || fields.contains_key(&key) {
                return Err(M::Error::custom("unexpected proposal field"));
            }
            fields.insert(key, map.next_value_seed(Level(self.0 + 1))?);
        }
        Ok(Value::Object(fields))
    }

    fn visit_seq<A: SeqAccess<'de>>(self, mut seq: A) -> Result<Value, A::Error> {
        if self.0 != 1 {
            return Err(A::Error::custom("nested proposal array"));
        }
        let mut values = Vec::new();
        while let Some(value) = seq.next_element_seed(Level(2))? {
            if values.len() == 5 {
                return Err(A::Error::custom("too many changes"));
            }
            values.push(value);
        }
        Ok(Value::Array(values))
    }
}

pub(super) fn read(
    header: &Header,
    uid: Option<&str>,
    epoch: i32,
    body: &[u8],
) -> Option<(Proposal, Value)> {
    let mut json = serde_json::Deserializer::from_slice(body);
    let data = Level(0).deserialize(&mut json).ok()?;
    json.end().ok()?;
    let action = data.get("action")?.as_str()?;
    let state = data.get("state")?.as_str()?;
    let event = data.get("eventUid")?.as_str()?;
    if data.as_object()?.len() != 10 + usize::from(action == "create")
        || data.get("v")?.as_u64()? != 1
        || data.get("connectionId")?.as_str()? != header.connection_id
        || data.get("epoch")?.as_i64()? != i64::from(epoch)
        || !matches!(
            state,
            "queued" | "needs-confirmation" | "conflict" | "denied" | "unsupported"
        )
        || !sdk_uid(event)
        || Some(event) == uid
        || event == header.control_uid
    {
        return None;
    }
    let previous = data.get("predecessorOpUid")?;
    if !previous.is_null() {
        let id = previous.as_str()?;
        if !sdk_uid(id) || Some(id) == uid || id == header.control_uid || id == event {
            return None;
        }
    }
    let key = data.get("componentKey")?.as_object()?;
    let title = key.get("uid")?.as_str()?;
    if key.len() != 2 || !identifier_text(title, 1024) {
        return None;
    }
    let recurrence = key.get("recurrenceId")?;
    let occurrence = if recurrence.is_null() {
        None
    } else {
        Some(temporal(recurrence)?)
    };
    let base = data.get("baseProviderVersion")?;
    let changes = data.get("changes")?.as_array()?;
    match action {
        "create" => {
            let master = previous.is_null() && base.is_null() && occurrence.is_none();
            if !master || !changes.is_empty() {
                return None;
            }
            let encoded = data.get("createVevent")?.as_str()?;
            const LIMIT: usize = 64 * 1024;
            if encoded.is_empty() || encoded.len() > 4 * LIMIT.div_ceil(3) {
                return None;
            }
            let bytes = STANDARD.decode(encoded).ok()?;
            if bytes.len() > LIMIT || STANDARD.encode(&bytes) != encoded {
                return None;
            }
            calendar(&bytes, Some(title))?;
        }
        "update" if uuid(base.as_str()?) && !changes.is_empty() => {}
        "delete" if uuid(base.as_str()?) && changes.is_empty() => {}
        _ => return None,
    }
    let mut seen = HashSet::new();
    let mut proposed = Vec::new();
    for change in changes {
        let field = change.get("field")?.as_str()?;
        let before = change.get("before")?;
        let after = change.get("after")?;
        if change.as_object()?.len() != 3 || !seen.insert(field) || before == after {
            return None;
        }
        let _ = display(field, before)?;
        proposed.push((field.to_owned(), display(field, after)?));
    }
    let proposal = Proposal {
        epoch,
        event_uid: event.to_owned(),
        title: title.to_owned(),
        action: action.to_owned(),
        state: state.to_owned(),
        occurrence,
        changes: proposed,
    };
    Some((proposal, data))
}

fn identifier_text(value: &str, limit: usize) -> bool {
    !value.is_empty() && value.len() <= limit && !value.bytes().any(|b| b.is_ascii_control())
}

pub(super) fn display(field: &str, value: &Value) -> Option<Option<String>> {
    match field {
        "DTEND" if value.is_null() => Some(None),
        "DTSTART" | "DTEND" => Some(Some(temporal(value)?)),
        "SUMMARY" | "DESCRIPTION" | "LOCATION" => {
            if value.is_null() {
                return Some(None);
            }
            let text = value.as_str()?;
            let invalid = |b: u8| b.is_ascii_control() && !matches!(b, b'\t' | b'\n');
            (text.len() <= 4096 && !text.bytes().any(invalid)).then(|| Some(text.to_owned()))
        }
        _ => None,
    }
}

pub(super) fn temporal(value: &Value) -> Option<String> {
    let form = value.get("form")?.as_str()?;
    let stamp = value.get("value")?.as_str()?;
    if value.as_object()?.len() != 2 + usize::from(form == "tzid") {
        return None;
    }
    let zone = if form == "tzid" {
        Some(value.get("tzid")?.as_str()?)
    } else {
        None
    };
    stamp_display(form, stamp, zone)
}

fn stamp_display(form: &str, stamp: &str, zone: Option<&str>) -> Option<String> {
    let pattern = match form {
        "date" => "00000000",
        "utc" => "00000000T000000Z",
        "floating" | "tzid" => "00000000T000000",
        _ => return None,
    };
    if stamp.len() != pattern.len()
        || !stamp.bytes().zip(pattern.bytes()).all(|(byte, expected)| {
            if expected == b'0' {
                byte.is_ascii_digit()
            } else {
                byte == expected
            }
        })
    {
        return None;
    }
    let year = stamp[..4].parse().ok()?;
    let month = stamp[4..6].parse().ok()?;
    let day = stamp[6..8].parse().ok()?;
    let _ = jiff::civil::Date::new(year, month, day).ok()?;
    if year == 0
        || (form != "date"
            && (&stamp[9..11] > "23" || &stamp[11..13] > "59" || &stamp[13..15] > "60"))
    {
        return None;
    }
    if let Some(zone) = zone {
        return identifier_text(zone, 256).then(|| format!("{stamp} {zone}"));
    }
    Some(stamp.to_owned())
}

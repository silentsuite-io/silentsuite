//! Decode v1 replica records and prepare reviewed operation frames.
//! The caller checks the SDK collection type and selects the control by exact UID.

use crate::account::connections::identifier;
use rmp::decode;
use serde::Deserialize;
use serde_json::Value;
use std::collections::HashSet;

mod operation;
mod review;

const MAX_HEADER: usize = 2048;
const MAX_EVENT: usize = 1024 * 1024;
const MAX_OPERATION: usize = 96 * 1024;

struct Frame<'a> {
    epoch: i32,
    prefix: &'a [u8],
    body: &'a [u8],
    provider_version: Option<&'a str>,
}

struct Reviewed<'a> {
    prefix: &'a [u8],
    version: &'a str,
    operation: Value,
}

fn operation_frame(prefix: &[u8], data: &Value) -> Option<Vec<u8>> {
    let json = serde_json::to_vec(data).ok()?;
    if json.len() > MAX_OPERATION {
        return None;
    }
    let mut updated = prefix.to_vec();
    updated.extend_from_slice(&json);
    Some(updated)
}

pub(super) struct Header {
    pub(super) connection_id: String,
    pub(super) control_uid: String,
}

pub(super) struct Proposal {
    pub(super) epoch: i32,
    pub(super) event_uid: String,
    pub(super) title: String,
    pub(super) action: String,
    pub(super) state: String,
    pub(super) occurrence: Option<String>,
    pub(super) changes: Vec<(String, Option<String>)>,
}

impl Proposal {
    pub(super) fn decidable(&self) -> bool {
        matches!(self.state.as_str(), "conflict" | "denied" | "unsupported")
    }
}

pub(super) struct Control {
    pub(super) epoch: i32,
    pub(super) state: String,
    pub(super) last_confirmed_exchange: Option<String>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct Collection {
    v: i32,
    connection_id: String,
    control_uid: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct ControlBody {
    v: i32,
    connection_id: String,
    epoch: i32,
    owner_host_id: String,
    state: String,
    capabilities: Capabilities,
    // Required even when null.
    #[serde(deserialize_with = "Option::deserialize")]
    last_confirmed_exchange: Option<String>,
    source_key: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Capabilities {
    read: bool,
    #[serde(rename = "create")]
    _create: bool,
    update: bool,
    delete: bool,
}

fn json<T: serde::de::DeserializeOwned>(bytes: &[u8]) -> Option<T> {
    // Typed structs reject duplicate decoded keys at both levels. Serde also
    // accepts positional arrays, and no valid v1 key or value here contains '['.
    if bytes.len() > MAX_HEADER || bytes.contains(&b'[') {
        return None;
    }
    serde_json::from_slice(bytes).ok()
}

fn uuid(id: &str) -> bool {
    identifier(id)
        && id.as_bytes()[14] == b'4'
        && matches!(id.as_bytes()[19], b'8' | b'9' | b'a' | b'b')
}

fn sdk_uid(uid: &str) -> bool {
    (1..=128).contains(&uid.len())
        && uid
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-'))
}

fn timestamp(text: &str) -> bool {
    let Some(utc) = text.strip_suffix('Z') else {
        return false;
    };
    let whole = match utc.split_once('.') {
        Some((main, fraction)) => {
            if !(1..=3).contains(&fraction.len()) || !fraction.bytes().all(|b| b.is_ascii_digit()) {
                return false;
            }
            main
        }
        None => utc,
    };
    let pattern = b"0000-00-00T00:00:00";
    whole.len() == pattern.len()
        && whole
            .bytes()
            .zip(pattern)
            .all(|(byte, &expected)| match expected {
                b'0' => byte.is_ascii_digit(),
                _ => byte == expected,
            })
        && !whole.starts_with("0000")
        && whole.as_bytes()[17] < b'6'
        && text.parse::<jiff::Timestamp>().is_ok()
}

impl Header {
    pub(super) fn read(bytes: &[u8]) -> Option<Self> {
        let data: Collection = json(bytes)?;
        if data.v != 1 || !uuid(&data.connection_id) || !sdk_uid(&data.control_uid) {
            return None;
        }
        Some(Self {
            connection_id: data.connection_id,
            control_uid: data.control_uid,
        })
    }

    pub(super) fn control(&self, frame: &[u8]) -> Option<Control> {
        let data = self.control_body(frame)?;
        Some(Control {
            epoch: data.epoch,
            state: data.state,
            last_confirmed_exchange: data.last_confirmed_exchange,
        })
    }

    fn control_body(&self, frame: &[u8]) -> Option<ControlBody> {
        let Frame { epoch, body, .. } = self.decode(frame, Kind::Control)?;
        let data: ControlBody = json(body)?;
        if data.v != 1
            || data.connection_id != self.connection_id
            || data.epoch != epoch
            || !uuid(&data.owner_host_id)
            || !matches!(
                data.state.as_str(),
                "initializing" | "active" | "paused" | "disconnected"
            )
            || !data.capabilities.read
            || !data
                .last_confirmed_exchange
                .as_deref()
                .is_none_or(timestamp)
            || data.source_key.len() != 64
            || !data
                .source_key
                .bytes()
                .all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
        {
            return None;
        }
        Some(data)
    }

    pub(super) fn event(&self, uid: &str, frame: &[u8], epoch: i32) -> Option<String> {
        if !sdk_uid(uid) || uid == self.control_uid {
            return None;
        }
        let event = self.decode(frame, Kind::Event(None))?;
        if event.epoch != epoch {
            return None;
        }
        calendar(event.body, None)
    }

    pub(super) fn proposal(&self, uid: &str, frame: &[u8]) -> Option<Proposal> {
        if !sdk_uid(uid) || uid == self.control_uid {
            return None;
        }
        let op = self.decode(frame, Kind::Operation)?;
        let (proposal, _) = operation::read(self, Some(uid), op.epoch, op.body)?;
        Some(proposal)
    }

    pub(super) fn discard(&self, marker: &[u8], uid: &str, frame: &[u8]) -> Option<Vec<u8>> {
        let control = self.control(marker)?;
        let proposal = self.proposal(uid, frame)?;
        if control.state != "active" || proposal.epoch != control.epoch || !proposal.decidable() {
            return None;
        }
        // The strict decoder above has checked the entire JSON object, including
        // duplicate keys. Preserve the exact frame header and all other fields.
        let original = self.decode(frame, Kind::Operation)?;
        let mut data: Value = serde_json::from_slice(original.body).ok()?;
        data["state"] = "discarded".into();
        operation_frame(original.prefix, &data)
    }

    /// The caller pins the records and validates their SDK IDs with proposal/event.
    /// Keep a slot for every change, even if the provider already has that value.
    pub(super) fn review(
        &self,
        control_frame: &[u8],
        event_frame: &[u8],
        operation_frame: &[u8],
    ) -> Option<Vec<Option<String>>> {
        let reviewed = self.reviewed(control_frame, event_frame, operation_frame)?;
        reviewed.operation["changes"]
            .as_array()?
            .iter()
            .map(|change| operation::display(change["field"].as_str()?, &change["before"]))
            .collect()
    }

    /// The caller discards the original in the same transaction. An update that
    /// already matches the provider needs only that discard, never an empty edit.
    pub(super) fn replacement(
        &self,
        marker: &[u8],
        event: &[u8],
        frame: &[u8],
    ) -> Option<Option<Vec<u8>>> {
        let reviewed = self.reviewed(marker, event, frame)?;
        let mut data = reviewed.operation;
        let changes = data["changes"].as_array_mut()?;
        changes.retain(|change| change["before"] != change["after"]);
        if changes.is_empty() && data["action"] == "update" {
            return Some(None);
        }
        data["state"] = "queued".into();
        data["baseProviderVersion"] = reviewed.version.into();
        data["predecessorOpUid"] = Value::Null;
        let bytes = operation_frame(reviewed.prefix, &data)?;
        let next = self.decode(&bytes, Kind::Operation)?;
        operation::read(self, None, next.epoch, next.body)?;
        Some(Some(bytes))
    }

    fn reviewed<'a>(
        &self,
        marker: &[u8],
        event: &'a [u8],
        frame: &'a [u8],
    ) -> Option<Reviewed<'a>> {
        let control = self.control_body(marker)?;
        let original = self.decode(frame, Kind::Operation)?;
        if control.state != "active" || control.epoch != original.epoch {
            return None;
        }
        let (op, mut operation) = operation::read(self, None, original.epoch, original.body)?;
        let allowed = match op.action.as_str() {
            "update" => control.capabilities.update,
            "delete" if op.occurrence.is_none() => control.capabilities.delete,
            _ => false,
        };
        if !allowed || op.state != "conflict" {
            return None;
        }
        let live = self.decode(event, Kind::Event(Some(&op.action)))?;
        if live.epoch != original.epoch {
            return None;
        }
        let current = review::compare(&calendar(live.body, None)?, &operation)?;
        let changes = operation["changes"].as_array_mut()?;
        if current.len() != changes.len() {
            return None;
        }
        // Both display and replacement use the same typed provider values.
        for (change, value) in changes.iter_mut().zip(current) {
            change["before"] = value;
        }
        Some(Reviewed {
            prefix: original.prefix,
            version: live.provider_version?,
            operation,
        })
    }

    fn decode<'a>(&self, frame: &'a [u8], kind: Kind<'_>) -> Option<Frame<'a>> {
        let (prefix, rest) = frame.split_at_checked(4)?;
        let size = u32::from_be_bytes(prefix.try_into().ok()?) as usize;
        if !(1..=MAX_HEADER).contains(&size) {
            return None;
        }
        let (mut meta, body) = rest.split_at_checked(size)?;
        let (name, count, limit) = match kind {
            Kind::Control => ("control", 4, MAX_HEADER),
            Kind::Event(_) => ("event", 7, MAX_EVENT),
            Kind::Operation => ("operation", 4, MAX_OPERATION),
        };
        if body.len() > limit || decode::read_map_len(&mut meta).ok()? != count {
            return None;
        }
        // Exact size plus unique, known string keys makes every field mandatory.
        let event = matches!(kind, Kind::Event(_));
        let mut keys = HashSet::new();
        let mut epoch = 0;
        let mut provider_version = None;
        for _ in 0..count {
            let key = string(&mut meta)?;
            if !keys.insert(key) {
                return None;
            }
            match key {
                "externalKind" if string(&mut meta)? == name => {}
                "v" if integer(&mut meta)? == 1 => {}
                "connectionId" if string(&mut meta)? == self.connection_id => {}
                "epoch" => epoch = integer(&mut meta)?,
                "visibility" if event && string(&mut meta)? == "live" => {}
                "providerVersion" if event => {
                    let version = string(&mut meta)?;
                    if !uuid(version) {
                        return None;
                    }
                    provider_version = Some(version);
                }
                "capabilities" => {
                    let Kind::Event(action) = kind else {
                        return None;
                    };
                    readable(&mut meta, action)?;
                }
                _ => return None,
            }
        }
        (meta.is_empty() && epoch > 0).then_some(Frame {
            epoch,
            prefix: &frame[..4 + size],
            body,
            provider_version,
        })
    }
}

#[derive(PartialEq, Eq, Clone, Copy)]
enum Kind<'a> {
    Control,
    Event(Option<&'a str>),
    Operation,
}

fn string<'a>(input: &mut &'a [u8]) -> Option<&'a str> {
    let length = decode::read_str_len(input).ok()? as usize;
    let (bytes, rest) = input.split_at_checked(length)?;
    *input = rest;
    std::str::from_utf8(bytes).ok()
}

fn integer(input: &mut &[u8]) -> Option<i32> {
    decode::read_int(input).ok()
}

fn readable(input: &mut &[u8], action: Option<&str>) -> Option<()> {
    if decode::read_map_len(input).ok()? != 4 {
        return None;
    }
    let mut keys = HashSet::new();
    for _ in 0..4 {
        let key = string(input)?;
        if !matches!(key, "read" | "create" | "update" | "delete") || !keys.insert(key) {
            return None;
        }
        let allowed = decode::read_bool(input).ok()?;
        if (key == "read" || Some(key) == action) && !allowed {
            return None;
        }
    }
    Some(())
}

fn calendar(bytes: &[u8], create_uid: Option<&str>) -> Option<String> {
    // A CRLF or LF fold can split a UTF-8 character. Preserve all other bytes.
    let mut unfolded = Vec::with_capacity(bytes.len());
    let mut start = 0;
    for (i, pair) in bytes.windows(2).enumerate() {
        if matches!(pair, [b'\n', b' ' | b'\t']) {
            let line = &bytes[start..i];
            unfolded.extend_from_slice(line.strip_suffix(b"\r").unwrap_or(line));
            start = i + 2;
        }
    }
    unfolded.extend_from_slice(&bytes[start..]);
    let text = String::from_utf8(unfolded).ok()?;
    let mut stack: Vec<&str> = Vec::new();
    let mut required = HashSet::new();
    let mut event = false;
    let mut complete = false;
    for line in text.lines() {
        if complete || line.bytes().any(|b| b.is_ascii_control() && b != b'\t') {
            return None;
        }
        let (key, component) = line.split_once(':')?;
        let name = key.split(';').next()?;
        let begin = name.eq_ignore_ascii_case("BEGIN");
        if !begin && !name.eq_ignore_ascii_case("END") {
            if stack.is_empty() {
                return None;
            }
            if let Some(uid) = create_uid.filter(|_| stack.len() == 1) {
                if !name.is_ascii() || name.eq_ignore_ascii_case("RECURRENCE-ID") {
                    return None;
                }
                let field = name.to_ascii_uppercase();
                if field == "UID" && (key != name || component != uid) {
                    return None;
                }
                if matches!(field.as_str(), "UID" | "DTSTART" | "DTSTAMP")
                    && (line.ends_with(':') || !required.insert(field))
                {
                    return None;
                }
            }
            continue;
        }
        if name != key
            || component.is_empty()
            || !component
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b == b'-')
        {
            return None;
        }
        if !begin {
            if !stack.pop()?.eq_ignore_ascii_case(component) {
                return None;
            }
            complete = stack.is_empty();
            continue;
        }
        let is_event = component.eq_ignore_ascii_case("VEVENT");
        let allowed = match stack.len() {
            0 if create_uid.is_some() => is_event,
            0 => component.eq_ignore_ascii_case("VCALENDAR"),
            1 if create_uid.is_none() => is_event || component.eq_ignore_ascii_case("VTIMEZONE"),
            1..=7 => !matches!(
                component.to_ascii_uppercase().as_str(),
                "VCALENDAR" | "VEVENT" | "VTIMEZONE" | "VTODO" | "VJOURNAL" | "VFREEBUSY"
            ),
            _ => false,
        };
        if !allowed {
            return None;
        }
        event |= is_event;
        stack.push(component);
    }
    (complete && event && (create_uid.is_none() || required.len() == 3)).then_some(text)
}

// The ordinary calendar reader tolerates unrelated siblings. A provider record
// represents exactly one series, so silently selecting the first would be misleading.
pub(super) fn one_series(text: &str) -> bool {
    use crate::event::When;
    use crate::ical::CalendarItem;

    let mut siblings = None;
    let item = CalendarItem::read_with_siblings(text, "VEVENT", |others| {
        siblings = Some(others.len());
    });
    let Some(item) = item else {
        return false;
    };
    if siblings != Some(item.overrides.len())
        || item.main.property("RECURRENCE-ID").is_some()
        || item.main.property("UID").is_none_or(|p| p.value.is_empty())
    {
        return false;
    }
    let mut seen = HashSet::new();
    item.overrides.iter().all(|part| {
        part.property("RECURRENCE-ID").is_some_and(|p| {
            let at = When::read(p.value, &p);
            let Some(time) = at.civil() else {
                return false;
            };
            seen.insert((time, at.is_date(), at.is_utc(), at.zone))
        })
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::Value;

    mod review;

    #[test]
    fn only_project_one_unambiguous_series() {
        let series = |events: &str| one_series(&format!("BEGIN:VCALENDAR\n{events}END:VCALENDAR"));
        let main = "BEGIN:VEVENT\nUID:1\nEND:VEVENT\n";
        let change = "BEGIN:VEVENT\nUID:1\nRECURRENCE-ID:20260601\nEND:VEVENT\n";
        assert!(series(&format!("{change}{main}")));
        assert!(!series(change));
        assert!(!series(&main.replace("UID:1", "UID:")));
        assert!(!series(&main.repeat(2)));
        assert!(!series(&format!("{main}{change}{change}")));
        assert!(!series(
            &format!("{main}{change}").replace("UID:1\nREC", "UID:2\nREC")
        ));
    }

    fn vectors() -> (Header, Value) {
        let data = include_str!("../../../../../tests/fixtures/external-caldav/wire-v1.json");
        let cases: Value = serde_json::from_str(data).unwrap();
        let text = cases["collection"]["text"].as_str().unwrap();
        (Header::read(text.as_bytes()).unwrap(), cases)
    }

    fn hex(text: &str) -> Vec<u8> {
        (0..text.len())
            .step_by(2)
            .map(|i| u8::from_str_radix(&text[i..i + 2], 16).unwrap())
            .collect()
    }

    fn body(data: &Value) -> Vec<u8> {
        if let Some(text) = data["text"].as_str() {
            return text.as_bytes().to_vec();
        }
        if let Some(encoded) = data["hex"].as_str() {
            return hex(encoded);
        }
        if let Some(count) = data["repeat"]["count"].as_u64() {
            return vec![data["repeat"]["byte"].as_u64().unwrap() as u8; count as usize];
        }
        let bytes: &[u8] = match data["fixture"].as_str().unwrap() {
            "editable-event.ics" => {
                include_bytes!("../../../../../tests/fixtures/external-caldav/editable-event.ics")
            }
            "recurring-event.ics" => {
                include_bytes!("../../../../../tests/fixtures/external-caldav/recurring-event.ics")
            }
            "scheduling-event.ics" => {
                include_bytes!("../../../../../tests/fixtures/external-caldav/scheduling-event.ics")
            }
            _ => panic!("unknown fixture"),
        };
        bytes.to_vec()
    }

    fn frame(meta: &[u8], body: &[u8], length: Option<u64>) -> Vec<u8> {
        let size = length.unwrap_or(meta.len() as u64) as u32;
        [size.to_be_bytes().as_slice(), meta, body].concat()
    }

    #[test]
    fn discard_changes_only_the_state_of_an_active_decision() {
        let (header, cases) = vectors();
        let records = cases["records"].as_array().unwrap();
        let find = |name: &str| records.iter().find(|r| r["name"] == name).unwrap();
        let encode = |r: &Value| {
            let meta = hex(r["metaHex"].as_str().unwrap());
            frame(&meta, &body(&r["body"]), None)
        };
        let marker = encode(find("control"));
        for name in [
            "pending",
            "disposition-conflict",
            "disposition-denied",
            "disposition-unsupported",
            "disposition-discarded",
        ] {
            let record = find(name);
            let uid = record["uid"].as_str().unwrap();
            let original = encode(record);
            let result = header.discard(&marker, uid, &original);
            if matches!(name, "pending" | "disposition-discarded") {
                assert!(result.is_none());
                continue;
            }
            let discarded = result.unwrap();
            let start = original.len() - body(&record["body"]).len();
            assert_eq!(original[..start], discarded[..start]);
            let mut expected: Value = serde_json::from_slice(&original[start..]).unwrap();
            expected["state"] = Value::from("discarded");
            let actual: Value = serde_json::from_slice(&discarded[start..]).unwrap();
            assert_eq!(actual, expected);
            assert!(header.discard(&marker, uid, &discarded).is_none());
            assert!(header
                .discard(&marker, &header.control_uid, &original)
                .is_none());
        }
    }

    #[test]
    fn shared_wire_vectors() {
        let (header, cases) = vectors();
        let collection = &cases["collection"];
        assert_eq!(collection["decoded"]["connectionId"], header.connection_id);
        assert_eq!(collection["decoded"]["controlUid"], header.control_uid);
        for case in cases["invalidCollections"].as_array().unwrap() {
            if case["type"] == collection["type"] {
                let bytes = case["text"].as_str().unwrap().as_bytes();
                assert!(Header::read(bytes).is_none());
            }
        }
        for record in cases["records"].as_array().unwrap() {
            let name = record["name"].as_str().unwrap();
            let uid = record["uid"].as_str().unwrap();
            let meta = hex(record["metaHex"].as_str().unwrap());
            let bytes = body(&record["body"]);
            let raw = frame(&meta, &bytes, record["headerLength"].as_u64());
            check_proposal(header.proposal(uid, &raw), record, &bytes);
            let epoch = record["controlEpoch"].as_i64().unwrap_or(1) as i32;
            let event = header.event(uid, &raw, epoch);
            assert_eq!(record["eventList"], event.is_some(), "{name}");
            if name == "folded-utf8-event" {
                assert!(event.unwrap().contains("SUMMARY:Folded 📅\r\n"));
            } else if name == "event" {
                assert_eq!(event.unwrap().as_bytes(), bytes);
            }
            let control = if uid == header.control_uid {
                header.control(&raw)
            } else {
                None
            };
            assert_eq!(control.is_some(), record["kind"] == "control", "{name}");
            if let Some(control) = control {
                assert_eq!(control.epoch, 1);
                assert_eq!(control.state, "active");
                let stamp =
                    (name == "last-confirmed-exchange").then_some("2026-03-19T13:40:00.123Z");
                assert_eq!(control.last_confirmed_exchange.as_deref(), stamp);
            }
        }
    }

    fn check_proposal(proposal: Option<Proposal>, record: &Value, bytes: &[u8]) {
        let name = record["name"].as_str().unwrap();
        if record["kind"] != "operation" {
            assert!(proposal.is_none(), "{name}");
            return;
        }
        let data: Value = serde_json::from_slice(bytes).unwrap();
        if data["state"] == "applied" || data["state"] == "discarded" {
            assert!(proposal.is_none(), "{name}");
            return;
        }
        let row = proposal.expect(name);
        assert_eq!(data["epoch"], row.epoch);
        assert_eq!(data["eventUid"], row.event_uid);
        assert_eq!(data["componentKey"]["uid"], row.title);
        assert_eq!(data["action"], row.action);
        assert_eq!(data["state"], row.state);
        let display = |value: &Value| match value["tzid"].as_str() {
            Some(zone) => Some(format!("{} {zone}", value["value"].as_str().unwrap())),
            None => value
                .as_str()
                .or(value["value"].as_str())
                .map(str::to_owned),
        };
        assert_eq!(
            display(&data["componentKey"]["recurrenceId"]),
            row.occurrence
        );
        let changes = data["changes"].as_array().unwrap();
        assert_eq!(changes.len(), row.changes.len());
        for (change, (field, after)) in changes.iter().zip(row.changes) {
            assert_eq!(change["field"], field);
            assert_eq!(display(&change["after"]), after);
        }
    }

    #[test]
    fn proposals_require_distinct_storage_ids_and_explicit_nulls() {
        let (header, cases) = vectors();
        let pending = cases["records"]
            .as_array()
            .unwrap()
            .iter()
            .find(|r| r["name"] == "pending")
            .unwrap();
        let meta = hex(pending["metaHex"].as_str().unwrap());
        let bytes = body(&pending["body"]);
        let raw = frame(&meta, &bytes, None);
        let row = header.proposal("op", &raw).unwrap();
        for uid in ["", "bad!", &header.control_uid, &row.event_uid] {
            assert!(header.proposal(uid, &raw).is_none());
        }
        let mut data: Value = serde_json::from_slice(&bytes).unwrap();
        data.as_object_mut().unwrap().remove("predecessorOpUid");
        let raw = frame(&meta, data.to_string().as_bytes(), None);
        assert!(header.proposal("op", &raw).is_none());
    }

    #[test]
    fn control_requires_complete_readable_json() {
        let (header, cases) = vectors();
        let record = &cases["records"][0];
        let meta = hex(record["metaHex"].as_str().unwrap());
        let valid = record["body"]["text"].as_str().unwrap();
        let accepts = |json: &str| {
            let raw = frame(&meta, json.as_bytes(), None);
            header.control(&raw).is_some()
        };
        assert!(accepts(valid));
        for invalid in [
            valid.replace("\"read\":true", "\"read\":false"),
            valid.replace("\"read\":true", "\"read\":true,\"r\\u0065ad\":true"),
            valid.replace("\"lastConfirmedExchange\":null,", ""),
            valid.replace("null", "\"2026-02-29T12:00:00Z\""),
            valid.replace("null", "\"2026-03-19T13:40:60Z\""),
            valid.replace("null", "\"2026-03-19T13:40:00.0000Z\""),
            valid.replace("\"epoch\":1", "\"epoch\":2"),
            valid.replace("\"v\":1", "\"v\":1e0"),
            valid.replace("-4222-", "-1222-"),
            valid.replace("active", "unknown"),
            valid.replace(
                "{\"read\":true,\"create\":true,\"update\":true,\"delete\":true}",
                "[true,true,true,true]",
            ),
            format!("{valid}{}", " ".repeat(MAX_HEADER)),
        ] {
            assert!(!accepts(&invalid));
        }
    }

    #[test]
    fn require_identity_and_effective_read_access() {
        let (header, cases) = vectors();
        let collection = cases["collection"]["text"].as_str().unwrap();
        for bad in ["-0111-8111-", "-4111-7111-"] {
            let invalid = collection.replace("-4111-8111-", bad);
            assert!(Header::read(invalid.as_bytes()).is_none());
        }
        let event = &cases["records"][1];
        let bytes = body(&event["body"]);
        let mut encoded = hex(event["metaHex"].as_str().unwrap());
        let valid = frame(&encoded, &bytes, None);
        assert!(header.event("a", &valid, 1).is_some());
        for uid in ["", "a+", "a\n", &"a".repeat(129)] {
            assert!(header.event(uid, &valid, 1).is_none());
        }
        assert!(header.event("a", &valid, 2).is_none());
        // Preserve the map size while replacing a required key with a duplicate.
        let start = encoded.windows(6).position(|w| w == b"update").unwrap();
        encoded[start..start + 6].copy_from_slice(b"create");
        let duplicate = frame(&encoded, &bytes, None);
        assert!(header.event("a", &duplicate, 1).is_none());

        let mut meta = event["meta"].clone();
        let reordered = frame(&rmp_serde::to_vec_named(&meta).unwrap(), &bytes, None);
        assert!(header.event("a", &reordered, 1).is_some());
        meta["capabilities"]["read"] = Value::Bool(false);
        let denied = frame(&rmp_serde::to_vec_named(&meta).unwrap(), &bytes, None);
        assert!(header.event("a", &denied, 1).is_none());
    }
}

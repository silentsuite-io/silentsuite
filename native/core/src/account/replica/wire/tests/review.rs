use super::{body, frame, hex, vectors, Header, Value};
use serde_json::json;

fn records() -> (Value, Value, Value) {
    let (_, cases) = vectors();
    let records = cases["records"].as_array().unwrap();
    let pending = records.iter().find(|r| r["name"] == "pending").unwrap();
    let control = serde_json::from_slice(&body(&records[0]["body"])).unwrap();
    let mut op: Value = serde_json::from_slice(&body(&pending["body"])).unwrap();
    op["state"] = json!("conflict");
    (control, records[1]["meta"].clone(), op)
}

fn frames(control: &Value, meta: &Value, op: &Value, events: &str) -> (Header, [Vec<u8>; 3]) {
    let (header, cases) = vectors();
    let records = cases["records"].as_array().unwrap();
    let encode = |name: &str, data: &Value| {
        let record = records.iter().find(|r| r["name"] == name).unwrap();
        let meta = hex(record["metaHex"].as_str().unwrap());
        frame(&meta, data.to_string().as_bytes(), None)
    };
    let text = format!("BEGIN:VCALENDAR\n{events}END:VCALENDAR");
    let encoded = rmp_serde::to_vec_named(meta).unwrap();
    let event = frame(&encoded, text.as_bytes(), None);
    let marker = encode("control", control);
    (header, [marker, event, encode("pending", op)])
}

fn review(control: &Value, meta: &Value, op: &Value, events: &str) -> Option<Vec<Option<String>>> {
    let (header, [marker, event, original]) = frames(control, meta, op, events);
    let values = header.review(&marker, &event, &original);
    let replacement = header.replacement(&marker, &event, &original);
    assert_eq!(values.is_some(), replacement.is_some());
    values
}

fn replacement(control: &Value, meta: &Value, op: &Value, events: &str) -> Option<Value> {
    let (header, [marker, event, original]) = frames(control, meta, op, events);
    let next = header.replacement(&marker, &event, &original).unwrap()?;
    let start = original.len() - op.to_string().len();
    assert_eq!(original[..start], next[..start]);
    let row = header.proposal("replacement", &next).unwrap();
    assert_eq!(row.state, "queued");
    Some(serde_json::from_slice(&next[start..]).unwrap())
}

const MAIN: &str = "BEGIN:VEVENT\nUID:editable-event@example.invalid\nDTSTART:20260324T140000Z\nSUMMARY:Revised workshop\nEND:VEVENT\n";

#[test]
fn keeps_change_order_including_missing_and_already_equal_values() {
    let (control, meta, mut op) = records();
    op["changes"] = json!([
        {"field":"LOCATION","before":"A","after":"B"},
        {"field":"SUMMARY","before":"Original","after":"Revised workshop"},
        {"field":"DESCRIPTION","before":"Old","after":null}
    ]);
    let event = MAIN.replace(
        "END:VEVENT",
        "DESCRIPTION:One\\, two\\nThr\r\n ee\nBEGIN:VALARM\nLOCATION:Alarm\nEND:VALARM\nEND:VEVENT",
    );
    assert_eq!(
        review(&control, &meta, &op, &event),
        Some(vec![
            None,
            Some("Revised workshop".into()),
            Some("One, two\nThree".into())
        ])
    );
    for extra in [
        "METHOD:PUBLISH",
        "item.oRgaNiZeR:x",
        "ATTE\n NDEE;CN=A:x",
        "SUMMARY:Other",
        "UID:other",
        &format!("DESCRIPTION:{}", "a".repeat(4097)),
    ] {
        let event = MAIN.replace("SUMMARY:Revised workshop", &format!("{extra}\nSUMMARY:x"));
        assert!(review(&control, &meta, &op, &event).is_none());
    }
    assert!(review(&control, &meta, &op, &MAIN.repeat(2)).is_none());
    assert!(review(&control, &meta, &op, &MAIN.replace("editable", "other")).is_none());
}

#[test]
fn requires_live_active_matching_generation_and_action_rights() {
    let (control, meta, mut op) = records();
    for action in ["update", "delete"] {
        op["action"] = json!(action);
        if action == "delete" {
            op["changes"] = json!([]);
        }
        let check = |c: &Value, m: &Value| review(c, m, &op, MAIN);
        assert!(check(&control, &meta).is_some());
        for key in ["read", action] {
            let mut denied = control.clone();
            denied["capabilities"][key] = json!(false);
            assert!(check(&denied, &meta).is_none());
            let mut denied = meta.clone();
            denied["capabilities"][key] = json!(false);
            assert!(check(&control, &denied).is_none());
        }
        let mut paused = control.clone();
        paused["state"] = json!("paused");
        assert!(check(&paused, &meta).is_none());
        let mut stale = meta.clone();
        stale["epoch"] = json!(2);
        assert!(check(&control, &stale).is_none());
        let mut hidden = meta.clone();
        hidden["visibility"] = json!("pending");
        assert!(check(&control, &hidden).is_none());
    }
}

#[test]
fn override_requires_exact_key_and_time_domain() {
    let (control, meta, mut op) = records();
    let at = |value: &str| json!({"form":"tzid","tzid":"Europe/Vienna","value":value});
    op["componentKey"]["recurrenceId"] = at("20260329T090000");
    op["changes"] = json!([
        {"field":"DTSTART","before":at("20260329T090000"),"after":at("20260329T110000")}
    ]);
    let part = "BEGIN:VEVENT\nUID:editable-event@example.invalid\nRECURRENCE-ID;TZID=Europe/Vienna:20260329T090000\nDTSTART;TZID=\"Europe/Vienna\":20260329T113000\nEND:VEVENT\n";
    let event = format!("{part}{MAIN}");
    assert_eq!(
        review(&control, &meta, &op, &event),
        Some(vec![Some("20260329T113000 Europe/Vienna".into())])
    );
    let next = replacement(&control, &meta, &op, &event).unwrap();
    assert_eq!(next["componentKey"], op["componentKey"]);
    assert_eq!(next["changes"][0]["before"], at("20260329T113000"));
    assert_eq!(next["changes"][0]["after"], at("20260329T110000"));
    for wrong in [
        MAIN.to_owned(),
        part.to_owned(),
        format!("{event}{part}"),
        event.replace("090000", "090001"),
        event.replace(";TZID=Europe/Vienna", ""),
        event.replace("\"Europe/Vienna\"", "Europe/Berlin"),
        event.replace("\"Europe/Vienna\"", "UTC;TZID=Europe/Vienna"),
        event.replace("113000", "113000Z"),
        event.replace("113000", "253000"),
    ] {
        assert!(review(&control, &meta, &op, &wrong).is_none());
    }
    op["action"] = json!("delete");
    op["changes"] = json!([]);
    assert!(review(&control, &meta, &op, &event).is_none());
}

#[test]
fn distinguishes_utc_floating_and_date_and_requires_both_end_values() {
    let (control, meta, mut op) = records();
    op["changes"] = json!([{
        "field":"DTEND",
        "before":{"form":"utc","value":"20260324T143000Z"},
        "after":{"form":"utc","value":"20260324T150000Z"}
    }]);
    let with_end = |end: &str| MAIN.replace("END:VEVENT", &format!("DTEND{end}\nEND:VEVENT"));
    let event = with_end(":20260324T150000Z");
    assert_eq!(
        review(&control, &meta, &op, &event),
        Some(vec![Some("20260324T150000Z".into())])
    );
    assert_eq!(replacement(&control, &meta, &op, &event), None);
    for wrong in [
        MAIN.to_owned(),
        with_end(":20260324T150000"),
        with_end(";VALUE=DATE:20260325"),
        with_end(";VALUE=DATE:20260324T150000Z"),
    ] {
        assert!(review(&control, &meta, &op, &wrong).is_none());
    }
    op["changes"][0]["after"] = Value::Null;
    assert!(review(&control, &meta, &op, &event).is_none());
}

#[test]
fn rebase_updates_only_differences_in_order_against_the_current_provider_version() {
    let (control, mut meta, mut op) = records();
    meta["providerVersion"] = json!("55555555-5555-4555-8555-555555555555");
    op["predecessorOpUid"] = json!("earlier");
    op["changes"] = json!([
        {"field":"DESCRIPTION","before":"Old","after":null},
        {"field":"SUMMARY","before":"Original","after":"Revised workshop"},
        {"field":"LOCATION","before":"Old room","after":"New room"},
        {"field":"DTSTART","before":{"form":"utc","value":"20260324T130000Z"},
            "after":{"form":"utc","value":"20260324T150000Z"}}
    ]);
    let event = MAIN.replace("END:VEVENT", "DESCRIPTION:One\\, two\\nThree\nEND:VEVENT");
    let next = replacement(&control, &meta, &op, &event).unwrap();
    let mut expected = op;
    expected["state"] = json!("queued");
    expected["predecessorOpUid"] = Value::Null;
    expected["baseProviderVersion"] = meta["providerVersion"].clone();
    expected["changes"] = json!([
        {"field":"DESCRIPTION","before":"One, two\nThree","after":null},
        {"field":"LOCATION","before":null,"after":"New room"},
        {"field":"DTSTART","before":{"form":"utc","value":"20260324T140000Z"},
            "after":{"form":"utc","value":"20260324T150000Z"}}
    ]);
    assert_eq!(next, expected);
}

#[test]
fn only_an_already_matching_update_skips_the_replacement() {
    let (control, mut meta, mut op) = records();
    assert_eq!(replacement(&control, &meta, &op, MAIN), None);
    let (header, [marker, event, original]) = frames(&control, &meta, &op, MAIN);
    let mut malformed = original;
    assert_eq!(malformed.pop(), Some(b'}'));
    malformed.extend_from_slice(br#","state":"conflict"}"#);
    assert!(header.replacement(&marker, &event, &malformed).is_none());
    for state in ["denied", "unsupported", "queued", "needs-confirmation"] {
        let mut other = op.clone();
        other["state"] = json!(state);
        assert!(review(&control, &meta, &other, MAIN).is_none());
    }

    meta["providerVersion"] = json!("55555555-5555-4555-8555-555555555555");
    op["action"] = json!("delete");
    op["changes"] = json!([]);
    op["predecessorOpUid"] = json!("earlier");
    let next = replacement(&control, &meta, &op, MAIN).unwrap();
    assert_eq!(next["action"], "delete");
    assert_eq!(next["changes"], json!([]));
    assert_eq!(next["baseProviderVersion"], meta["providerVersion"]);
    assert_eq!(next["predecessorOpUid"], Value::Null);
}

//! Version 1 of packages/core/src/models/preferences.ts.

use serde_json::{json, Value};
use std::cmp::Ordering;

const START: &str = "dayStartHour";
const END: &str = "dayEndHour";
const RELEASE: &str = "lastSeenReleaseNotes";

fn valid(key: &str, value: &Value) -> bool {
    match key {
        "timeFormat" => matches!(value.as_str(), Some("12h" | "24h")),
        "firstDayOfWeek" => matches!(value.as_str(), Some("monday" | "sunday")),
        "defaultReminder" => matches!(
            value.as_str(),
            Some("none" | "5" | "15" | "30" | "60" | "1440")
        ),
        "defaultTimezone" => value.as_str().is_some_and(|s| !s.trim().is_empty()),
        "dateFormat" => matches!(
            value.as_str(),
            Some(
                "DD/MM/YYYY" | "MM/DD/YYYY" | "DD.MM.YYYY" | "YYYY/MM/DD" | "YYYY-MM-DD" | "system"
            )
        ),
        "feedbackPromptFirstSeenAt" | "feedbackPromptLastShownAt" => timestamp(value),
        "feedbackPromptOff" | "nowFreeNoticeSeen" => value.is_boolean(),
        "tasksCompletedExpanded" | "tasksCancelledExpanded" => value.is_boolean(),
        START | END => value
            .as_f64()
            .is_some_and(|n| n.fract() == 0.0 && (0.0..=24.0).contains(&n)),
        RELEASE => value.is_string(),
        _ => false,
    }
}

fn timestamp(value: &Value) -> bool {
    value.as_f64().is_some_and(|n| n.is_finite() && n >= 0.0)
}

fn ordered(fields: &Value) -> bool {
    fields[START]["value"].as_f64() < fields[END]["value"].as_f64()
}

// Called after each merge step too. A pair assembled from two devices can be invalid.
fn finish(record: &mut Value) {
    let fields = &mut record["fields"];
    if !ordered(fields) {
        fields[START]["value"] = json!(7);
        fields[END]["value"] = json!(23);
    }
    let mut latest = json!(0);
    for field in fields.as_object().unwrap().values() {
        if field["updatedAt"].as_f64() > latest.as_f64() {
            latest = field["updatedAt"].clone();
        }
    }
    record["updatedAt"] = latest;
}

fn normalize(input: &Value) -> Value {
    let mut record = json!({"schemaVersion": 1, "fields": {}});
    let root = &input["updatedAt"];
    // Only the original fields inherit the item time. A legacy rewrite omitting
    // a newer setting must not reset a choice made on another device.
    for (key, default, inherits) in [
        ("timeFormat", json!("12h"), true),
        ("firstDayOfWeek", json!("monday"), true),
        ("defaultReminder", json!("15"), true),
        ("defaultTimezone", json!("system"), true),
        ("dateFormat", json!("system"), true),
        ("feedbackPromptFirstSeenAt", json!(0), false),
        ("feedbackPromptLastShownAt", json!(0), false),
        ("feedbackPromptOff", json!(false), false),
        (START, json!(7), true),
        (END, json!(23), true),
        (RELEASE, json!(""), false),
        ("nowFreeNoticeSeen", json!(false), false),
        ("tasksCompletedExpanded", json!(false), false),
        ("tasksCancelledExpanded", json!(false), false),
    ] {
        let field = &input["fields"][key];
        let time = if timestamp(&field["updatedAt"]) {
            field["updatedAt"].clone()
        } else if inherits && timestamp(root) {
            root.clone()
        } else {
            json!(0)
        };
        let value = &field["value"];
        // Old browsers wrote their device zone at time zero without a user choice.
        let legacy_zone = key == "defaultTimezone" && time.as_f64() == Some(0.0);
        let value = if valid(key, value) && !legacy_zone {
            value
        } else {
            &default
        };
        record["fields"][key] = json!({"value": value, "updatedAt": time});
    }
    finish(&mut record);
    record
}

pub(crate) fn parse(text: &str) -> Option<Value> {
    if text.starts_with("silentsuite-note-choice-v1") {
        return None;
    }
    let raw: Value = serde_json::from_str(text).ok()?;
    raw.is_object().then(|| overlay(&raw, &normalize(&raw)))
}

// Numeric collation for release tags, including prerelease numbers such as rc.10.
// Compare digit runs without parsing into a bounded integer.
fn numeric_order(mut a: &str, mut b: &str) -> Ordering {
    while !a.is_empty() && !b.is_empty() {
        let order = if a.as_bytes()[0].is_ascii_digit() && b.as_bytes()[0].is_ascii_digit() {
            let digits = |s: &str| s.bytes().take_while(u8::is_ascii_digit).count();
            let (left, rest_a) = a.split_at(digits(a));
            let (right, rest_b) = b.split_at(digits(b));
            a = rest_a;
            b = rest_b;
            let left = left.trim_start_matches('0');
            let right = right.trim_start_matches('0');
            left.len().cmp(&right.len()).then_with(|| left.cmp(right))
        } else {
            let left = a.chars().next().unwrap();
            let right = b.chars().next().unwrap();
            a = &a[left.len_utf8()..];
            b = &b[right.len_utf8()..];
            left.cmp(&right)
        };
        if !order.is_eq() {
            return order;
        }
    }
    a.len().cmp(&b.len())
}

fn release_order(a: &Value, b: &Value) -> Ordering {
    let mut a = a.as_str().unwrap().split('-');
    let mut b = b.as_str().unwrap().split('-');
    numeric_order(a.next().unwrap(), b.next().unwrap()).then_with(|| {
        let left = a.next().unwrap_or_default();
        let right = b.next().unwrap_or_default();
        left.is_empty()
            .cmp(&right.is_empty())
            .then_with(|| numeric_order(left, right))
    })
}

pub(crate) fn merge(records: &[Value]) -> Value {
    let mut merged = normalize(&Value::Null);
    for record in records {
        let normalized = normalize(record);
        for (key, incoming) in normalized["fields"].as_object().unwrap() {
            let current = &mut merged["fields"][key];
            let order = if key == RELEASE {
                release_order(&incoming["value"], &current["value"])
            } else {
                Ordering::Equal
            };
            let newer = incoming["updatedAt"].as_f64() >= current["updatedAt"].as_f64();
            if order.is_gt() || (order.is_eq() && newer) {
                *current = incoming.clone();
            }
        }
        finish(&mut merged);
    }
    merged
}

pub(crate) fn change(record: &mut Value, key: &str, value: Value, now: i64) -> bool {
    if now < 0 || !valid(key, &value) || (key == "defaultTimezone" && now == 0) {
        return false;
    }
    let mut next = normalize(record);
    let fields = &mut next["fields"];
    fields[key]["value"] = value;
    if !ordered(fields) {
        return false;
    }
    match key {
        // The web saves both bounds in one operation.
        START | END => {
            fields[START]["updatedAt"] = json!(now);
            fields[END]["updatedAt"] = json!(now);
        }
        // These web setters advance even on repeated writes in one millisecond.
        RELEASE
        | "tasksCompletedExpanded"
        | "tasksCancelledExpanded"
        | "feedbackPromptOff"
        | "feedbackPromptFirstSeenAt"
        | "feedbackPromptLastShownAt" => {
            let previous = &fields[key]["updatedAt"];
            let time = if let Some(ms) = previous.as_i64() {
                json!(now.max(ms.saturating_add(1)))
            } else {
                json!((now as f64).max(previous.as_f64().unwrap() + 1.0))
            };
            fields[key]["updatedAt"] = time;
        }
        _ => fields[key]["updatedAt"] = json!(now),
    }
    finish(&mut next);
    *record = overlay(record, &next);
    true
}

/// Keep extensions from the target item only, including metadata on known fields.
pub(crate) fn overlay(destination: &Value, merged: &Value) -> Value {
    let mut result = destination.clone();
    if !result.is_object() {
        result = json!({});
    }
    result["schemaVersion"] = json!(1);
    result["updatedAt"] = merged["updatedAt"].clone();
    if !result["fields"].is_object() {
        result["fields"] = json!({});
    }
    if let Some(fields) = merged["fields"].as_object() {
        for (key, field) in fields {
            if !valid(key, &field["value"]) {
                continue;
            }
            let target = &mut result["fields"][key];
            if !target.is_object() {
                *target = json!({});
            }
            target["value"] = field["value"].clone();
            target["updatedAt"] = field["updatedAt"].clone();
        }
    }
    result
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rejects_unreadable_items_and_skips_note_choices() {
        for text in ["{", "null", "[]", "silentsuite-note-choice-v1\n{}"] {
            assert!(parse(text).is_none());
        }
        assert_eq!(parse("{}").unwrap(), merge(&[]));
    }

    #[test]
    fn legacy_rewrites_preserve_newer_fields_and_ignore_undated_zones() {
        let legacy = json!({"updatedAt": 50, "fields": {
            "timeFormat": {"value": "24h", "updatedAt": -1},
            "defaultTimezone": {"value": "Europe/Amsterdam", "updatedAt": 0},
            "firstDayOfWeek": {"value": "friday"},
            "dayStartHour": {"value": 7.5}
        }});
        let other = json!({"fields": {
            "tasksCompletedExpanded": {"value": true, "updatedAt": 3},
            "feedbackPromptFirstSeenAt": {"value": 1.5, "updatedAt": 4}
        }});
        let merged = merge(&[other, legacy]);
        let fields = &merged["fields"];
        assert_eq!(fields.as_object().unwrap().len(), 14);
        assert_eq!(merged["updatedAt"], 50);
        assert_eq!(
            fields["timeFormat"],
            json!({"value": "24h", "updatedAt": 50})
        );
        assert_eq!(fields["defaultTimezone"]["value"], "system");
        assert_eq!(fields["firstDayOfWeek"]["value"], "monday");
        assert_eq!(fields[START]["value"], 7);
        assert_eq!(fields["tasksCompletedExpanded"]["value"], true);
        assert_eq!(fields["feedbackPromptFirstSeenAt"]["value"], 1.5);
    }

    #[test]
    fn later_input_wins_ties_and_crossed_hours_reset_as_a_pair() {
        let a = json!({"fields": {
            "dayStartHour": {"value": 19, "updatedAt": 7},
            "timeFormat": {"value": "24h", "updatedAt": 1}
        }});
        let b = json!({"fields": {
            "dayEndHour": {"value": 17, "updatedAt": 6},
            "timeFormat": {"value": "12h", "updatedAt": 1}
        }});
        let merged = merge(&[a, b]);
        assert_eq!(merged["fields"]["timeFormat"]["value"], "12h");
        assert_eq!(merged["fields"][START], json!({"value": 7, "updatedAt": 7}));
        assert_eq!(merged["fields"][END], json!({"value": 23, "updatedAt": 6}));
    }

    #[test]
    fn newer_release_wins_even_with_an_older_timestamp() {
        for (newer, older) in [
            ("0.5.24-beta", "0.5.9-beta"),
            ("1.0-rc.10", "1.0-rc.2"),
            ("1.0", "1.0-rc.10"),
        ] {
            let a = json!({"fields": {(RELEASE): {"value": newer, "updatedAt": 1}}});
            let b = json!({"fields": {(RELEASE): {"value": older, "updatedAt": 9}}});
            for items in [[a.clone(), b.clone()], [b, a]] {
                assert_eq!(merge(&items)["fields"][RELEASE]["value"], newer);
            }
        }
    }

    #[test]
    fn invalid_changes_are_atomic_and_accepted_values_round_trip() {
        let mut record = merge(&[]);
        for (key, good, bad) in [
            ("timeFormat", json!("24h"), json!("24")),
            ("firstDayOfWeek", json!("sunday"), json!("friday")),
            ("defaultReminder", json!("1440"), json!(1440)),
            ("defaultTimezone", json!("UTC"), json!("  ")),
            ("dateFormat", json!("DD.MM.YYYY"), json!("DD")),
            ("feedbackPromptFirstSeenAt", json!(1), json!(-1)),
            ("feedbackPromptLastShownAt", json!(2), json!("2")),
            ("feedbackPromptOff", json!(true), json!(1)),
            (START, json!(0), json!(23)),
            (END, json!(24), json!(0)),
            (RELEASE, json!("0.6"), json!(6)),
            ("nowFreeNoticeSeen", json!(true), json!(null)),
            ("tasksCompletedExpanded", json!(true), json!("true")),
            ("tasksCancelledExpanded", json!(true), json!(0)),
        ] {
            let before = record.clone();
            assert!(!change(&mut record, key, bad, 5));
            assert_eq!(record, before);
            assert!(change(&mut record, key, good.clone(), 5));
            assert_eq!(record["fields"][key]["value"], good);
            assert_eq!(record["fields"][key]["updatedAt"], 5);
        }
        assert!(!change(&mut record, "future", json!(true), 6));
        assert_eq!(parse(&record.to_string()).unwrap(), record);
    }

    #[test]
    fn stamps_both_hours_and_advances_repeated_task_edits() {
        let mut record = merge(&[]);
        assert!(change(&mut record, START, json!(6), 8));
        assert_eq!(record["fields"][END]["updatedAt"], 8);
        let key = "tasksCompletedExpanded";
        assert!(change(&mut record, key, json!(true), 9));
        assert!(change(&mut record, key, json!(false), 9));
        assert_eq!(record["fields"][key]["updatedAt"], 10);
        assert_eq!(record["updatedAt"], 10);
    }

    #[test]
    fn only_destination_extensions_survive() {
        let target =
            parse(r#"{"extra":42,"fields":{"future":{"value":[1]},"timeFormat":{"unit":"h"}}}"#)
                .unwrap();
        let mut other = json!({"fields": {"future": false, "other": true}});
        assert!(change(&mut other, "timeFormat", json!("24h"), 8));
        let result = overlay(&target, &merge(&[other]));
        assert_eq!(result["extra"], 42);
        assert_eq!(result["fields"]["future"], json!({"value": [1]}));
        assert!(result["fields"].get("other").is_none());
        assert_eq!(result["fields"]["timeFormat"]["unit"], "h");
        assert_eq!(result["fields"]["timeFormat"]["value"], "24h");
    }
}

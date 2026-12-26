//! `packages/core/fixtures/reminders.json`, which the web app and Android read as well.

use jiff::tz::TimeZone;
use jiff::Timestamp;
use serde_json::Value;

use super::Mark;
use crate::event::alarms::rings;
use crate::kind::{Kind, Parsed};
use crate::zones::wall_time_to_instant;

const FIXTURE: &str = include_str!("../../../../packages/core/fixtures/reminders.json");

fn at(text: &Value) -> i64 {
    let time: Timestamp = text.as_str().unwrap().parse().unwrap();
    time.as_millisecond()
}

fn zone(name: &Value) -> TimeZone {
    TimeZone::get(name.as_str().unwrap()).unwrap()
}

fn read(ics: &str) -> Parsed {
    let is_task = ics.contains("BEGIN:VTODO");
    let kind = if is_task { Kind::Task } else { Kind::Event };
    Parsed::read(kind, ics).unwrap()
}

/// The end of the time is not a part of it in the web app.
fn times(ics: &str, after: i64, until: i64, host: &TimeZone) -> Vec<i64> {
    let item = read(ics);
    let (alarms, event) = match &item {
        Parsed::Event(event) => (&event.alarms, Some(&**event)),
        Parsed::Task(task) => (&task.alarms, task.as_event.as_deref()),
        Parsed::Contact(_) | Parsed::Note(_) => unreachable!(),
    };
    let found = rings(alarms, event, Mark::new(after, host), until - 1, host);
    let mut times: Vec<i64> = found.iter().map(|ring| ring.at).collect();
    times.sort_unstable();
    times
}

#[test]
fn the_same_alarms_ring_as_in_the_web_app() {
    let fixture: Value = serde_json::from_str(FIXTURE).unwrap();
    let host = zone(&fixture["timeZone"]);
    let (now, until) = (at(&fixture["now"]), at(&fixture["until"]));
    let mut read_cases = 0;
    for case in fixture["cases"].as_array().unwrap() {
        // One case is about an item that is gone.
        let Some(ics) = case["ics"].as_str() else {
            continue;
        };
        let expected = case["expected"].as_array().unwrap().iter();
        let expected: Vec<i64> = expected.map(|one| at(&one[1])).collect();
        assert_eq!(times(ics, now, until, &host), expected, "{}", case["name"]);
        // The app looks at each minute on its own.
        for at in expected {
            let found = times(ics, at - 60_000, at + 1, &host);
            assert_eq!(found, [at], "{}", case["name"]);
        }
        read_cases += 1;
    }
    assert_eq!(read_cases, 13);
}

#[test]
fn an_alarm_without_a_zone_goes_with_the_device() {
    let fixture: Value = serde_json::from_str(FIXTURE).unwrap();
    let travel = &fixture["travel"];
    let (now, until) = (at(&fixture["now"]), at(&fixture["until"]));
    for name in ["from", "to"] {
        let host = zone(&travel[name]);
        for slot in travel["slots"].as_array().unwrap() {
            let found = times(slot["ics"].as_str().unwrap(), now, until, &host);
            let wall = format!("{}Z", slot["wall"].as_str().unwrap());
            let wall = at(&Value::String(wall));
            assert_eq!(found, [wall_time_to_instant(&host, wall)], "{name}");
        }
    }
    let midnight = travel["slots"][1]["ics"].as_str().unwrap();
    let found = times(midnight, now, until, &zone(&travel["to"]));
    assert_eq!(found, [at(&travel["pendingAt"])]);
}

#[test]
fn only_alarms_that_can_be_read_ring() {
    let (start, end) = (1_772_874_000_000, 1_772_877_600_000); // 2026-03-07, 9:00 and 10:00 UTC.
    let minute = 60_000;
    let event = "BEGIN:VEVENT\r\nUID:1\r\nDTSTART:20260307T090000Z\r\nDTEND:20260307T100000Z\r\n";
    let task = "BEGIN:VTODO\r\nUID:1\r\nDTSTART:20260307T090000Z\r\nDUE:20260307T100000Z\r\n";
    let shown = "ACTION:display\r\n";
    for (alarm, in_event, in_task) in [
        ("TRIGGER:-PT15M", Some(start - 15 * minute), true),
        ("TRIGGER:+PT15M", Some(start + 15 * minute), true),
        ("TRIGGER:-P1DT1H", Some(start - 25 * 60 * minute), true),
        ("TRIGGER:-P1W", Some(start - 7 * 24 * 60 * minute), true),
        ("TRIGGER;RELATED=END:PT5M", Some(end + 5 * minute), true),
        ("TRIGGER;RELATED=\"END\":PT5M", Some(end + 5 * minute), true),
        (
            "TRIGGER;VALUE=DATE-TIME:20260301T000000Z",
            Some(1_772_323_200_000),
            true,
        ),
        // The web app is stricter with tasks.
        ("TRIGGER;RELATED=X:PT0S", Some(start), false),
        ("TRIGGER;VALUE=X:PT0S", Some(start), false),
        ("TRIGGER;VALUE=DATE-TIME:20260301T000000", None, true),
        ("TRIGGER;VALUE=DATE-TIME:20260230T000000Z", None, true),
        ("TRIGGER;VALUE=DATE-TIME:20260301T240000Z", None, true),
        ("TRIGGER:P", None, true),
        ("TRIGGER:P1DT", None, true),
        ("TRIGGER:P1W1D", None, true),
        ("TRIGGER:15M", None, true),
        ("TRIGGER:-P99999999W", None, true),
        ("X-A:b", None, true),
    ] {
        for (item, kind, rings) in [(event, "VEVENT", true), (task, "VTODO", in_task)] {
            let text = format!("{item}BEGIN:VALARM\r\n{shown}{alarm}\r\nEND:VALARM\r\nEND:{kind}");
            let expected: Vec<i64> = in_event.filter(|_| rings).into_iter().collect();
            let far = 30 * 24 * 60 * minute;
            let utc = TimeZone::UTC;
            assert_eq!(
                times(&text, start - far, start + far, &utc),
                expected,
                "{kind} {alarm}"
            );
            let silent = text.replace(shown, "ACTION:EMAIL\r\n");
            assert_eq!(times(&silent, start - far, start + far, &utc), [0; 0]);
        }
    }
}

#[test]
fn a_zone_nobody_knows_leaves_only_alarms_at_a_fixed_time() {
    let alarm =
        |trigger: &str| format!("BEGIN:VALARM\r\nACTION:DISPLAY\r\n{trigger}\r\nEND:VALARM\r\n");
    let alarms = alarm("TRIGGER:PT0S") + &alarm("TRIGGER;VALUE=DATE-TIME:20260307T080000Z");
    let start = "DTSTART;TZID=Nowhere:20260307T090000";
    let fixed = 1_772_870_400_000;
    for kind in ["VEVENT", "VTODO"] {
        let text = format!("BEGIN:{kind}\r\nUID:1\r\n{start}\r\n{alarms}END:{kind}");
        let day = 24 * 60 * 60 * 1000;
        assert_eq!(
            times(&text, fixed - day, fixed + day, &TimeZone::UTC),
            [fixed]
        );
    }
    // Without the zone of its end a task still has its start.
    let dates = "DTSTART:20260307T090000Z\r\nDUE;TZID=Nowhere:20260307T100000";
    let alarms = alarm("TRIGGER:PT0S") + &alarm("TRIGGER;RELATED=END:PT0S");
    let text = format!("BEGIN:VTODO\r\nUID:1\r\n{dates}\r\n{alarms}END:VTODO");
    let start = 1_772_874_000_000;
    let day = 24 * 60 * 60 * 1000;
    let found = times(&text, start - day, start + day, &TimeZone::UTC);
    assert_eq!(found, [start]);
}

#[test]
fn a_deleted_occurrence_needs_no_start() {
    let text = "BEGIN:VCALENDAR\nBEGIN:VEVENT\nUID:1\nDTSTART:20260307T090000Z\n\
                RRULE:FREQ=DAILY;COUNT=2\nEND:VEVENT\nBEGIN:VEVENT\nUID:1\n\
                RECURRENCE-ID:20260308T090000Z\nSTATUS:CANCELLED\nEND:VEVENT\nEND:VCALENDAR";
    let Parsed::Event(event) = read(text) else {
        unreachable!()
    };
    let range = 1_772_841_600_000..1_773_446_400_000;
    assert_eq!(event.shown_in(&range, &TimeZone::UTC).len(), 1);
}

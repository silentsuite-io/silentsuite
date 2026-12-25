//! The cases of `calendar-event-retention.test.ts`, `calendar-event-overrides.test.ts` and
//! `calendar-event-timezones.test.ts` in `packages/core/src/models`. Left out are those about how the
//! web app writes an event anew: here every line that nobody changed stays, and what belongs to a
//! series moves with it.

use jiff::Timestamp;

use super::edit::{self, Edited, Stamp};
use super::*;

const TIMEZONE: &str = "BEGIN:VTIMEZONE\nTZID:Europe/Vienna\nBEGIN:STANDARD\n\
    DTSTART:19701025T030000\nRRULE:FREQ=YEARLY;BYMONTH=10;BYDAY=-1SU\nTZOFFSETFROM:+0200\n\
    TZOFFSETTO:+0100\nEND:STANDARD\nEND:VTIMEZONE\n";
const SERIES: &str = "BEGIN:VEVENT\nUID:1\nDTSTART;TZID=Europe/Vienna:20260706T100000\n\
    DTEND;TZID=Europe/Vienna:20260706T110000\nRRULE:FREQ=WEEKLY;COUNT=4\nSUMMARY:Planning\n\
    END:VEVENT\n";
/// The third occurrence at another time.
const CHANGED: &str = "BEGIN:VEVENT\nUID:1\nRECURRENCE-ID;TZID=Europe/Vienna:20260720T100000\n\
    DTSTART;TZID=Europe/Vienna:20260720T140000\nDTEND;TZID=Europe/Vienna:20260720T150000\n\
    SUMMARY:Moved\nBEGIN:VALARM\nACTION:DISPLAY\nTRIGGER:-PT5M\nEND:VALARM\nEND:VEVENT\n";
/// The fourth one in another place.
const ELSEWHERE: &str = "BEGIN:VEVENT\nUID:1\n\
    RECURRENCE-ID;TZID=Europe/Vienna:20260727T100000\n\
    DTSTART;TZID=Europe/Vienna:20260727T100000\nDTEND;TZID=Europe/Vienna:20260727T110000\n\
    SUMMARY:Planning\nLOCATION:Room 2\nEND:VEVENT\n";

fn item(blocks: &[&str]) -> String {
    let blocks = blocks.concat();
    format!("BEGIN:VCALENDAR\nVERSION:2.0\n{blocks}END:VCALENDAR\n").replace('\n', "\r\n")
}

fn event(lines: &str) -> String {
    item(&[&format!("BEGIN:VEVENT\nUID:1\n{lines}\nEND:VEVENT\n")])
}

fn stamp() -> Stamp<'static> {
    static UTC: TimeZone = TimeZone::UTC;
    Stamp {
        uid: "new",
        now: 0,
        host: &UTC,
    }
}

/// Opens the first occurrence and saves it again.
fn save(content: &str, change: impl FnOnce(&mut EventDraft)) -> String {
    let event = Event::read(content).unwrap();
    let host = TimeZone::UTC;
    let key = event
        .repeats()
        .then(|| event.key(event.start_at(&host), &host));
    let mut draft = event.occurrence(key, &host).unwrap().draft("home", &host);
    change(&mut draft);
    let scope = EditScope::AllOccurrences;
    match edit::update(content, key, &draft, scope, &stamp()).unwrap() {
        Edited::Content(content, None) => content,
        other => panic!("{other:?}"),
    }
}

fn rename(content: &str) -> String {
    save(content, |draft| draft.title = "Renamed".to_owned())
}

fn lines(content: &str) -> Vec<String> {
    let whole = content.replace("\r\n ", "");
    let lines = whole.split("\r\n").map(str::to_owned);
    lines
        .filter(|line| !line.starts_with("LAST-MODIFIED"))
        .collect()
}

/// Start and end of each occurrence in 2026.
fn times(content: &str) -> Vec<(String, String)> {
    let at = |text: &str| text.parse::<Timestamp>().unwrap().as_millisecond();
    let year = at("2026-01-01T00:00:00Z")..at("2027-01-01T00:00:00Z");
    let text = |at: CivilDateTime| {
        let CivilDate { month, day, .. } = at.date;
        format!("{month:02}-{day:02}T{:02}:{:02}", at.hour, at.minute)
    };
    let event = Event::read(content).unwrap();
    let shown = event.shown_in(&year, &TimeZone::UTC);
    let shown = shown
        .iter()
        .map(|one| match one.span(&TimeZone::UTC, "UTC") {
            EventSpan::Timed { start, end, .. } => (text(start), text(end)),
            EventSpan::AllDay { .. } => panic!("a whole day"),
        });
    let mut times: Vec<_> = shown.collect();
    times.sort();
    times
}

fn starts(content: &str) -> Vec<String> {
    times(content).into_iter().map(|(start, _)| start).collect()
}

/// A new title changes nothing else.
fn check_rename(content: &str) {
    let renamed = rename(content);
    let is_other = |line: &String| !line.starts_with("SUMMARY");
    let rest = |content: &str| -> Vec<String> {
        let lines = lines(content).into_iter();
        lines.filter(is_other).collect()
    };
    assert_eq!(rest(&renamed), rest(content));
    assert!(lines(&renamed).contains(&"SUMMARY:Renamed".to_owned()));
    assert_eq!(times(&renamed), times(content));
}

#[test]
fn a_new_title_keeps_all_that_is_not_known() {
    check_rename(&event(
        "DTSTAMP:20260101T000000Z\nDTSTART;TZID=Europe/Vienna:20260706T100000\nDURATION:PT1H30M\n\
         RRULE:FREQ=WEEKLY;COUNT=4\nCATEGORIES:Work\nSTATUS:CONFIRMED\nTRANSP:TRANSPARENT\n\
         CLASS:PRIVATE\nSEQUENCE:3\nURL:https://example.invalid/meeting\n\
         ORGANIZER;CN=Org:mailto:org@example.invalid\n\
         ATTENDEE;CN=Guest;PARTSTAT=ACCEPTED:mailto:guest@example.invalid\nX-EXAMPLE-PROP:keep-me\n\
         RDATE;TZID=Europe/Vienna:20260901T100000\nBEGIN:VALARM\nACTION:DISPLAY\n\
         TRIGGER:-PT15M\nDESCRIPTION:Reminder\nEND:VALARM\nBEGIN:X-EXAMPLE-COMPONENT\n\
         X-INNER:1\nEND:X-EXAMPLE-COMPONENT",
    ));
}

#[test]
fn what_is_inside_another_component_is_not_of_the_event() {
    let content = event(
        "SUMMARY:Planning\nDTSTART:20260706T100000Z\nBEGIN:X-EXAMPLE-COMPONENT\n\
         SUMMARY:inner summary\nEND:X-EXAMPLE-COMPONENT",
    );
    let renamed = rename(&content);
    assert!(renamed.contains("SUMMARY:Renamed\r\n"));
    assert!(renamed.contains("SUMMARY:inner summary\r\n"));
}

#[test]
fn a_length_is_written_as_an_end_once_it_is_changed() {
    let content = event("DTSTART;TZID=Europe/Vienna:20260706T100000\nDURATION:PT1H30M");
    let time = |start: &str, end: &str| (start.to_owned(), end.to_owned());
    assert_eq!(times(&content), [time("07-06T08:00", "07-06T09:30")]);
    let longer = save(&content, |draft| {
        let EventSpan::Timed { end, .. } = &mut draft.span else {
            panic!("a whole day");
        };
        (end.hour, end.minute) = (12, 0);
    });
    assert!(longer.contains("DTEND;TZID=Europe/Vienna:20260706T120000\r\n"));
    assert!(!longer.contains("DURATION"));

    // Nobody knows what this one means.
    let damaged = event("DTSTART:20260706T100000Z\nDURATION:-PT1H");
    assert_eq!(times(&damaged), [time("07-06T10:00", "07-06T10:00")]);
}

#[test]
fn a_length_in_days_keeps_the_clock_when_the_clocks_change() {
    // The clocks in New York go forward on 8 March 2026.
    for (start, length, from, to) in [
        ("20260307T100000", "P1D", "03-07T15:00", "03-08T14:00"),
        ("20260305T100000", "P1W", "03-05T15:00", "03-12T14:00"),
        ("20260307T100000", "P1DT2H", "03-07T15:00", "03-08T16:00"),
    ] {
        let content = event(&format!(
            "DTSTART;TZID=America/New_York:{start}\nDURATION:{length}"
        ));
        assert_eq!(times(&content), [(from.to_owned(), to.to_owned())]);
        check_rename(&content);
    }
    let utc = event("DTSTART:20260307T150000Z\nDURATION:P1D");
    assert_eq!(times(&utc)[0].1, "03-08T15:00");
    for length in ["P1D", "P1W"] {
        let content = event(&format!(
            "DTSTART;TZID=America/New_York:20260226T100000\nDURATION:{length}\n\
             RRULE:FREQ=WEEKLY;COUNT=4"
        ));
        let expected = ["02-26T15:00", "03-05T15:00", "03-12T14:00", "03-19T14:00"];
        assert_eq!(starts(&content), expected);
        check_rename(&content);
    }
}

#[test]
fn only_whole_lines_begin_and_end_an_event() {
    let content = event(
        "DTSTART:20260706T100000Z\nDESCRIPTION:text END:VEVENT more\nSUMMARY:after\nX-AFTER:1",
    );
    check_rename(&content);
    save(&content, |draft| {
        assert_eq!(draft.description, "text END:VEVENT more");
        assert_eq!(draft.title, "after");
        draft.title.push('!');
    });
    let folded = content.replace("BEGIN:VCALENDAR", "begin:vcal\r\n endar");
    assert_eq!(times(&folded), times(&content));
}

#[test]
fn a_new_title_keeps_the_zones_and_the_changed_occurrences() {
    check_rename(&item(&[TIMEZONE, SERIES, CHANGED, ELSEWHERE]));
    let long = CHANGED.replace("Moved", &"x".repeat(120));
    let renamed = rename(&item(&[SERIES, &long]));
    assert!(renamed.split("\r\n").all(|line| line.len() <= 75));
    assert!(renamed.replace("\r\n ", "").contains(&"x".repeat(120)));
    let day = "BEGIN:VEVENT\nUID:1\nDTSTART;VALUE=DATE:20260706\nRRULE:FREQ=DAILY;COUNT=5\n\
               END:VEVENT\n";
    let moved = "BEGIN:VEVENT\nUID:1\nRECURRENCE-ID;VALUE=DATE:20260707\n\
                 DTSTART;VALUE=DATE:20260708\nSUMMARY:Moved day\nEND:VEVENT\n";
    let renamed = rename(&item(&[day, moved]));
    assert!(renamed.contains(&moved.replace('\n', "\r\n")));
}

#[test]
fn the_series_is_opened_also_if_a_changed_occurrence_comes_first() {
    let renamed = rename(&item(&[CHANGED, TIMEZONE, SERIES]));
    assert!(renamed.contains(&CHANGED.replace('\n', "\r\n")));
    assert!(renamed.contains("SUMMARY:Renamed\r\n"));
    let expected = ["07-06T08:00", "07-13T08:00", "07-20T12:00", "07-27T08:00"];
    assert_eq!(starts(&renamed), expected);
}

#[test]
fn a_new_text_or_end_keeps_the_changed_occurrences() {
    let source = item(&[SERIES, CHANGED, ELSEWHERE]);
    let edits: [fn(&mut EventDraft); 3] = [
        |draft| draft.description = "Agenda".to_owned(),
        |draft| draft.location = "Room 1".to_owned(),
        |draft| {
            if let EventSpan::Timed { end, .. } = &mut draft.span {
                end.minute = 30;
            }
        },
    ];
    for edit in edits {
        let saved = save(&source, edit);
        let changed = [CHANGED, ELSEWHERE].concat().replace('\n', "\r\n");
        assert!(saved.contains(&changed), "{saved}");
    }
}

#[test]
fn a_deleted_occurrence_takes_only_its_own_change_with_it() {
    let quoted = CHANGED.replace(
        "ID;TZID=Europe/Vienna:20260720T10",
        "ID;TZID=\"Europe/Vienna\":20260720T10",
    );
    let monthly = SERIES.replace("FREQ=WEEKLY;COUNT=4", "FREQ=MONTHLY;BYDAY=1MO;COUNT=5");
    let august = CHANGED
        .replace(
            "ID;TZID=Europe/Vienna:20260720",
            "ID;TZID=Europe/Vienna:20260803",
        )
        .replace(":20260720T", ":20260804T");
    for (series, changed, deleted, stays) in [
        (SERIES, CHANGED, 2, false),
        (SERIES, CHANGED, 1, true),
        (SERIES, &quoted, 2, false),
        (SERIES, &quoted, 1, true),
        (&monthly, &august, 0, true),
    ] {
        let content = item(&[series, changed]);
        let event = Event::read(&content).unwrap();
        let first = event.start_at(&TimeZone::UTC);
        let key = event.key(first + deleted * 7 * DAY_MS, &TimeZone::UTC);
        let left = edit::exclude(&content, key, &stamp()).unwrap();
        assert_eq!(left.contains(&changed.replace('\n', "\r\n")), stays);
        assert_eq!(starts(&left).len(), starts(&content).len() - 1);
    }
}

#[test]
fn every_deleted_occurrence_is_read_in_its_own_zone() {
    let content = event(
        "DTSTART;TZID=Europe/Berlin:20260315T100000\nRRULE:FREQ=DAILY;COUNT=4\n\
         EXDATE;TZID=Europe/Berlin:20260316T100000\nEXDATE;TZID=America/New_York:20260317T050000",
    );
    assert_eq!(starts(&content), ["03-15T09:00", "03-18T09:00"]);
    check_rename(&content);

    // The hour comes twice on 1 November, and only the second one is deleted.
    let twice = event(
        "DTSTART;TZID=America/New_York:20261025T013000\nRRULE:FREQ=DAILY;COUNT=10\n\
         EXDATE:20261101T063000Z\nEXDATE;TZID=America/New_York:20261102T013000",
    );
    let starts = starts(&twice);
    assert_eq!(starts[6..], ["10-31T05:30", "11-01T05:30", "11-03T06:30"]);
    check_rename(&twice);
}

#[test]
fn zones_are_known_by_other_names_too() {
    for (zone, start) in [
        ("\"America/New_York\"", "11-17T15:00"),
        ("W. Europe Standard Time", "11-17T09:00"),
        ("Custom/Unrecognised", "11-17T10:00"),
        ("\"(UTC+01:00) Amsterdam, Berlin\"", "11-17T10:00"),
    ] {
        let content = event(&format!(
            "DTSTART;TZID={zone}:20261117T100000\nDTEND;TZID={zone}:20261117T110000"
        ));
        assert_eq!(starts(&content), [start], "{zone}");
        check_rename(&content);
    }
    let content =
        event("DTSTART;TZID=W. Europe Standard Time:20260328T100000\nRRULE:FREQ=DAILY;COUNT=3");
    let expected = ["03-28T09:00", "03-29T08:00", "03-30T08:00"];
    assert_eq!(starts(&content), expected);
}

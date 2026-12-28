//! Reminders in the real account, with a made-up clock and time zone.

use super::offline_tests::*;
use super::*;
use crate::reminders::{Mark, LATE_MS};
use crate::test_server::Loses;

const MINUTE: i64 = 60_000;
const HOUR: i64 = 60 * MINUTE;

/// On 2 June 2026, a Tuesday. Lunch is from 10 to 11 in Berlin, two hours before UTC.
fn at(hour: i64, minute: i64) -> i64 {
    const MIDNIGHT: i64 = 1_780_351_200_000;
    MIDNIGHT + hour * HOUR + minute * MINUTE
}

fn zone(name: &str) -> TimeZone {
    TimeZone::get(name).unwrap()
}

fn berlin() -> TimeZone {
    zone("Europe/Berlin")
}

fn alarm(trigger: &str) -> String {
    format!("BEGIN:VALARM\r\nACTION:DISPLAY\r\n{trigger}\r\nEND:VALARM\r\n")
}

fn event_with(lines: &str, trigger: &str) -> String {
    let alarm = alarm(trigger);
    format!("BEGIN:VEVENT\r\nUID:1\r\nSUMMARY:x\r\n{lines}\r\n{alarm}END:VEVENT")
}

fn task_with(lines: &str, trigger: &str) -> String {
    let alarm = alarm(trigger);
    format!("BEGIN:VTODO\r\nUID:1\r\nSUMMARY:x\r\n{lines}\r\n{alarm}END:VTODO")
}

/// It rings at 9:45.
fn lunch() -> String {
    let end = format!("{}END:VEVENT", alarm("TRIGGER:-PT15M"));
    event("Lunch").replace("END:VEVENT", &end)
}

/// A device that has these events and tasks.
fn device(contents: &[String]) -> Device {
    let device = Device::new(false);
    let list = device.other.add_collection(Kind::Task, "Tasks");
    for content in contents {
        let is_task = content.contains("BEGIN:VTODO");
        let place = if is_task { &list } else { &device.calendar };
        device.other.add(place, content);
    }
    device.sync_once();
    device
}

fn take_in_zone(account: &mut RealAccount, now: i64, host: &TimeZone) -> Vec<Reminder> {
    account.take_at(now, host, (host, "Here"))
}

fn take(account: &mut RealAccount, now: i64) -> Vec<String> {
    let due = take_in_zone(account, now, &berlin());
    due.into_iter().map(|one| one.title).collect()
}

/// What rings if the app looks at `now` and had looked at `before`.
fn due(content: &str, before: i64, now: i64) -> Vec<Reminder> {
    let is_task = content.contains("BEGIN:VTODO");
    let kind = if is_task { Kind::Task } else { Kind::Event };
    let mut collection = CollectionView {
        kind,
        ..CollectionView::default()
    };
    let item = StoredItem::read(kind, "r1".to_owned(), content.to_owned());
    collection.items.insert("item".to_owned(), item.unwrap());
    let mut view = View::default();
    view.collections.insert("list".to_owned(), collection);
    let host = berlin();
    view.due_reminders(Mark::new(before, &host), now, &host, (&host, "Here"))
}

#[test]
fn a_new_alarm_survives_offline_edits_restart_and_delivery() {
    use super::queue_tests::{draft, rename, started, waits, SAVED};

    let device = device(&[]);
    let mut account = device.start_offline();
    let swim = draft(&device.calendar, "Swim");
    waits(account.create_event_with_reminder(&swim, None, Some(15)));
    waits(rename(&mut account, "Swim", "Pool"));
    waits(rename(&mut account, "Pool", "Dive"));
    account.set_offline_copy(false).unwrap();
    account.set_offline_copy(true).unwrap();
    drop(account);

    let mut account = device.start_offline();
    waits(rename(&mut account, "Dive", "Practice"));
    // The draft starts on June 3 at 10:00 in Berlin.
    let rings = at(9, 45) + 24 * HOUR;
    assert!(take(&mut account, rings - MINUTE).is_empty());
    assert_eq!(take(&mut account, rings), ["Practice"]);
    assert!(take(&mut account, rings).is_empty());
    drop(account);

    let mut account = started(&device);
    assert_eq!(rename(&mut account, "Practice", "Lesson"), SAVED);
    let events = device.other.contents(&device.calendar);
    assert_eq!(events.len(), 1);
    let text = events.values().next().unwrap();
    assert!(text.contains("SUMMARY:Lesson"));
    assert_eq!(text.matches("BEGIN:VALARM").count(), 1);
    assert!(text.contains("TRIGGER:-PT15M\r\nDESCRIPTION:Swim\r\nEND:VALARM"));
}

#[test]
fn a_reminder_rings_once_also_after_a_restart() {
    let device = device(&[lunch()]);
    let mut account = device.start_offline();
    assert_eq!(take(&mut account, at(9, 0)), nothing());
    assert_eq!(take(&mut account, at(9, 44)), nothing());
    drop(account);

    let mut account = device.start_offline();
    assert_eq!(take(&mut account, at(9, 45)), ["Lunch"]);
    assert_eq!(take(&mut account, at(9, 45)), nothing());
    drop(account);
    assert_eq!(take(&mut device.start_offline(), at(9, 46)), nothing());
}

#[test]
fn the_first_look_finds_nothing_old() {
    let device = device(&[lunch()]);
    let mut account = device.start_offline();
    assert_eq!(take(&mut account, at(9, 45)), nothing());
    assert_eq!(take(&mut account, at(9, 46)), nothing());
}

#[test]
fn a_look_only_says_that_something_is_due() {
    let device = device(&[lunch()]);
    let mut account = device.start_offline();
    let (changes, heard) = std::sync::mpsc::channel();
    account.changes = changes;
    let host = berlin();
    account.look_at(at(9, 0), &host);
    account.look_at(at(9, 44), &host);
    assert!(heard.try_recv().is_err());
    account.look_at(at(9, 45), &host);
    assert_eq!(heard.try_recv(), Ok(CoreChange::Reminders));
    account.look_at(at(9, 46), &host);
    assert_eq!(heard.try_recv(), Ok(CoreChange::Reminders));
    assert_eq!(take(&mut account, at(9, 47)), ["Lunch"]);
    account.look_at(at(9, 48), &host);
    assert!(heard.try_recv().is_err());
}

#[test]
fn nobody_looks_before_the_app_has_asked() {
    let device = device(&[]);
    let mut account = device.start_offline();
    assert_eq!(account.next_look(), None);
    account.look();
    assert_eq!(account.open.as_ref().unwrap().looks.mark, None);
    assert_eq!(account.take_due_reminders("UTC"), Ok(Vec::new()));
    assert!(account.next_look().is_some());
    assert!(account.open.as_ref().unwrap().looks.mark.is_some());
    assert!(account.take_due_reminders("Nowhere").is_err());
}

#[test]
fn what_a_sync_brings_too_late_can_ring_only_after_a_restart() {
    let device = device(&[]);
    device.line.loses.set(Loses::Nothing);
    let mut account = device.start();
    assert_eq!(take(&mut account, at(9, 0)), nothing());
    assert_eq!(take(&mut account, at(9, 50)), nothing());
    device.other.add(&device.calendar, &lunch());
    assert_eq!(sync(&mut account), SyncPhase::Idle);
    assert_eq!(take(&mut account, at(9, 51)), nothing());
    drop(account);
    // The second look was not stored, because it came soon after the first.
    assert_eq!(take(&mut device.start_offline(), at(9, 52)), ["Lunch"]);
}

#[test]
fn after_the_clock_was_set_back_it_rings_on() {
    let device = device(&[lunch()]);
    let mut account = device.start_offline();
    assert_eq!(take(&mut account, at(48, 0)), nothing());
    // Set right while the app runs.
    assert_eq!(take(&mut account, at(9, 0)), nothing());
    drop(account);
    assert_eq!(take(&mut device.start_offline(), at(9, 50)), ["Lunch"]);
}

#[test]
fn after_the_clock_was_set_back_while_the_app_was_closed_it_rings_on() {
    let device = device(&[lunch()]);
    let mut account = device.start_offline();
    assert_eq!(take(&mut account, at(48, 0)), nothing());
    drop(account);
    assert_eq!(take(&mut device.start_offline(), at(9, 50)), ["Lunch"]);
}

#[test]
fn a_failed_cache_write_does_not_repeat_a_delivered_reminder() {
    let device = device(&[lunch()]);
    device.line.loses.set(Loses::Nothing);
    let mut account = device.start();
    assert_eq!(take(&mut account, at(9, 0)), nothing());
    account.open.as_mut().unwrap().copy.fill_disk();
    let long = format!("X-LONG:{}\r\nSUMMARY", "x".repeat(99_999));
    let long = event("Dinner").replace("SUMMARY", &long);
    device.other.add(&device.calendar, &long);
    assert_eq!(sync(&mut account), SyncPhase::Idle);
    assert_eq!(copy_state(&account), OfflineCopy::Failed);
    assert_eq!(take(&mut account, at(9, 45)), ["Lunch"]);
    assert_eq!(take(&mut account, at(9, 46)), nothing());
    drop(account);
    assert_eq!(take(&mut device.start_offline(), at(9, 47)), nothing());
}

#[test]
fn a_late_one_rings_for_an_hour_or_while_it_is_ahead() {
    let berlin = "TZID=Europe/Berlin";
    let on = |date: &str| format!("DTSTART;VALUE=DATE:{date}");
    let start = format!("DTSTART;{berlin}:20260602T100000");
    let event = |lines: &str, trigger: &str| event_with(lines, trigger);
    let fixed = "TRIGGER;VALUE=DATE-TIME:20260602T060000Z"; // 8:00
    let before = "TRIGGER:-PT2H";
    let end = "TRIGGER;RELATED=END:-PT2H";
    let timed = format!("{start}\r\nDTEND;{berlin}:20260602T110000");
    // Each still rings at the first time and no more at the second.
    let cases = [
        // Without a date there is only the hour.
        (task_with("X-A:b", fixed), at(9, 0), at(9, 1)),
        (event(&timed, before), at(10, 59), at(11, 0)),
        (event(&timed, fixed), at(10, 59), at(11, 0)),
        (event(&start, before), at(9, 59), at(10, 0)),
        // No occurrence of a series, but the hour.
        (
            event(&format!("{timed}\r\nRRULE:FREQ=DAILY"), fixed),
            at(9, 0),
            at(9, 1),
        ),
        (
            event(&on("20260602"), "TRIGGER:PT0S"),
            at(23, 59),
            at(24, 0),
        ),
        (task_with(&start, before), at(9, 59), at(10, 0)),
        (
            task_with(&format!("{start}\r\nDURATION:PT3H"), before),
            at(12, 59),
            at(13, 0),
        ),
        (
            task_with(&format!("DUE;{berlin}:20260602T100000"), end),
            at(9, 59),
            at(10, 0),
        ),
        (
            task_with("DUE;VALUE=DATE:20260602", "TRIGGER;RELATED=END:PT0S"),
            at(23, 59),
            at(24, 0),
        ),
        (
            task_with(&format!("{start}\r\nDUE;VALUE=DATE:20260603"), before),
            at(47, 59),
            at(48, 0),
        ),
        // It is due on the day it starts, which begins before the start.
        (
            task_with(&format!("{start}\r\nDUE;VALUE=DATE:20260602"), before),
            at(23, 59),
            at(24, 0),
        ),
        (
            task_with(&format!("{start}\r\nDUE;VALUE=DATE:20260602"), end),
            at(23, 59),
            at(24, 0),
        ),
    ];
    for (content, last, over) in cases {
        let early = at(-3, 0);
        assert_eq!(due(&content, early, last).len(), 1, "{content}");
        assert_eq!(due(&content, early, over), [], "{content}");
    }
}

#[test]
fn a_reminder_says_when_its_event_is() {
    let day = |day: i32| TaskDate::Day {
        on: CivilDate {
            year: 2026,
            month: 6,
            day,
        },
    };
    let time = |hour: i32| TaskDate::Timed {
        at: CivilDateTime {
            date: CivilDate {
                year: 2026,
                month: 6,
                day: 2,
            },
            hour,
            minute: 0,
            second: 0,
        },
        zone: Some("Here".to_owned()),
    };
    let fixed = "TRIGGER;VALUE=DATE-TIME:20260602T074500Z";
    let start = "DTSTART:20260602T080000Z";
    let daily = format!("{start}\r\nRRULE:FREQ=DAILY");
    for (content, when) in [
        (event_with(start, "TRIGGER:-PT15M"), Some(time(10))),
        (event_with(start, fixed), Some(time(10))),
        (event_with(&daily, "TRIGGER:-PT15M"), Some(time(10))),
        (event_with(&daily, fixed), None),
        (
            event_with("DTSTART;VALUE=DATE:20260603", fixed),
            Some(day(3)),
        ),
        (task_with(start, fixed), Some(time(10))),
        (
            task_with(&format!("{start}\r\nDUE:20260602T100000Z"), fixed),
            Some(time(12)),
        ),
        (
            task_with(&format!("{start}\r\nDUE;VALUE=DATE:20260604"), fixed),
            Some(day(4)),
        ),
        (task_with("X-A:b", fixed), None),
    ] {
        let due = due(&content, at(9, 0), at(9, 45));
        assert_eq!(due.len(), 1, "{content}");
        assert_eq!(due[0].when, when, "{content}");
    }
}

#[test]
fn two_occurrences_at_the_same_time_have_two_reminders() {
    let series = event_with(
        "DTSTART:20260601T080000Z\r\nRRULE:FREQ=DAILY;COUNT=3",
        "TRIGGER:-PT15M",
    );
    let moved = |day: &str| {
        let lines = format!("RECURRENCE-ID:{day}T080000Z\r\nDTSTART:20260602T120000Z");
        format!("BEGIN:VEVENT\r\nUID:1\r\n{lines}\r\nEND:VEVENT")
    };
    let (first, last) = (moved("20260601"), moved("20260603"));
    let content = format!("BEGIN:VCALENDAR\r\n{series}\r\n{first}\r\n{last}\r\nEND:VCALENDAR");
    let due = due(&content, at(13, 44), at(13, 45));
    assert_eq!(due.len(), 2);
    assert_ne!(due[0].id, due[1].id);
}

#[test]
fn a_reminder_opens_the_occurrence_it_is_about() {
    let lines = "DTSTART:20260525T080000Z\r\nRRULE:FREQ=DAILY";
    for trigger in ["TRIGGER:-PT15M", "TRIGGER;VALUE=DATE-TIME:20260602T074500Z"] {
        let device = device(&[event_with(lines, trigger)]);
        let mut account = device.start_offline();
        assert_eq!(take(&mut account, at(9, 0)), nothing());
        let due = take_in_zone(&mut account, at(9, 45), &berlin());
        let [Reminder {
            target: ReminderTarget::ForEvent { occurrence_id },
            ..
        }] = &due[..]
        else {
            panic!("expected one event");
        };
        let shown = lock(&account.view)
            .event_details(occurrence_id, &berlin())
            .unwrap();
        let EventSpan::Timed { start, .. } = shown.draft.span else {
            panic!("expected a time");
        };
        assert_eq!((start.date.month, start.date.day), (6, 2));
    }
}

#[test]
fn on_the_way_to_another_zone_nothing_is_skipped() {
    let floating = event_with("DTSTART:20260602T100000", "TRIGGER:PT0S");
    let whole_day = event_with("DTSTART;VALUE=DATE:20260603", "TRIGGER:PT0S");
    let fixed = event_with("DTSTART;TZID=Europe/Berlin:20260602T091500", "TRIGGER:PT0S");
    let helsinki = zone("Europe/Helsinki");
    let device = device(&[floating, fixed, whole_day]);
    let mut account = device.start_offline();
    let count = |account: &mut RealAccount, now: i64, host: &TimeZone| {
        take_in_zone(account, now, host).len()
    };
    assert_eq!(count(&mut account, at(9, 0), &berlin()), 0);
    assert_eq!(count(&mut account, at(9, 30), &berlin()), 1);
    // It is 10:40 there, and 9:40 in Berlin. The one from 9:15 in Berlin does not come again.
    assert_eq!(count(&mut account, at(9, 40), &helsinki), 1);
    assert_eq!(count(&mut account, at(9, 41), &helsinki), 0);

    // Back again, 10:00 comes a second time.
    assert_eq!(count(&mut account, at(9, 42), &berlin()), 0);
    drop(account);
    let mut account = device.start_offline();
    assert_eq!(count(&mut account, at(10, 0), &berlin()), 1);
    assert_eq!(count(&mut account, at(23, 30), &berlin()), 0);
    // It is 0:40 there.
    let due = take_in_zone(&mut account, at(23, 40), &helsinki);
    let on = CivilDate {
        year: 2026,
        month: 6,
        day: 3,
    };
    assert_eq!(due.len(), 1);
    assert_eq!(due[0].when, Some(TaskDate::Day { on }));
}

#[test]
fn a_time_that_the_clock_skips_or_repeats_rings_once() {
    // On 29 March there is no 2:30 in Berlin, and on 25 October there are two.
    for (date, midnight) in [
        ("20260329", 1_774_738_800_000),
        ("20261025", 1_792_879_200_000),
    ] {
        let lines = format!("DTSTART:{date}T023000");
        let device = device(&[event_with(&lines, "TRIGGER:PT0S")]);
        let mut account = device.start_offline();
        let minutes = 0..6 * 60;
        let rings = minutes.map(|minute| take(&mut account, midnight + minute * MINUTE).len());
        assert_eq!(rings.sum::<usize>(), 1, "{date}");
    }
}

#[test]
fn a_clock_reading_that_another_zone_skips_starts_before_the_gap() {
    // 2:30 on 8 March 2026 in Bogota.
    let mark = Mark::new(1_772_955_000_000, &zone("America/Bogota"));
    assert_eq!(mark.by_the_clock(&zone("America/Bogota")), mark.at);
    // 1:30 in New York.
    let there = mark.by_the_clock(&zone("America/New_York"));
    assert_eq!(there, mark.at - HOUR);
}

#[test]
fn a_locked_account_rings_when_it_is_open_again() {
    let device = Device::new(true);
    device.other.add(&device.calendar, &lunch());
    device.sync_once();
    assert_eq!(take(&mut device.start_offline(), at(9, 0)), nothing());
    device.set_admitted_at(now() - 8 * 24 * HOUR);
    let mut account = device.start_offline();
    assert_eq!(copy_state(&account), OfflineCopy::Locked);
    assert_eq!(take(&mut account, at(9, 46)), nothing());
    lock(&account.view).is_locked = false;
    assert_eq!(take(&mut account, at(9, 50)), ["Lunch"]);
}

#[test]
fn after_the_session_ended_it_rings_on_and_a_sign_in_loses_nothing() {
    let early = lunch()
        .replace("Lunch", "Early")
        .replace("-PT15M", "-PT30M");
    let device = device(&[lunch(), early]);
    device.line.loses.set(Loses::Nothing);
    let mut account = device.start();
    assert_eq!(take(&mut account, at(9, 0)), nothing());
    device.server.has_ended.set(true);
    sync(&mut account);
    assert_eq!(access(&account), None);
    assert_eq!(take(&mut account, at(9, 30)), ["Early"]);

    device.server.has_ended.set(false);
    assert_eq!(sign_in(&mut account, true), Ok(SignInStep::Done));
    assert_eq!(take(&mut account, at(9, 45)), nothing());
    account.step();
    assert!(!lock(&account.view).collections.is_empty());
    assert_eq!(take(&mut account, at(9, 45)), nothing());
    assert_eq!(sync(&mut account), SyncPhase::Idle);
    assert_eq!(take(&mut account, at(9, 46)), ["Lunch"]);
    drop(account);
    assert_eq!(take(&mut device.start_offline(), at(9, 47)), nothing());
}

#[test]
fn signing_out_forgets_when_it_looked() {
    let device = device(&[lunch()]);
    let mut account = device.start_offline();
    assert_eq!(take(&mut account, at(9, 0)), nothing());
    account.sign_out(false).unwrap();
    assert_eq!(take(&mut account, at(9, 46)), nothing());
    assert_eq!(
        account.take_due_reminders("UTC"),
        Err(CoreError::NotSignedIn)
    );
    device.line.loses.set(Loses::Nothing);
    assert_eq!(sign_in(&mut account, true), Ok(SignInStep::Done));
    assert_eq!(sync(&mut account), SyncPhase::Idle);
    assert_eq!(take(&mut account, at(9, 47)), nothing());
}

#[test]
fn an_event_whose_deletion_waits_does_not_ring() {
    let device = device(&[lunch()]);
    let mut account = device.start_offline();
    assert_eq!(take(&mut account, at(9, 0)), nothing());
    let uid = lock(&account.view).collections[&device.calendar]
        .items
        .keys()
        .next()
        .unwrap()
        .clone();
    let id = format!("{}/{uid}", device.calendar);
    let revision = lock(&account.view)
        .event_details(&id, &berlin())
        .unwrap()
        .revision;
    let deleted = account.delete_event(&id, &revision, EditScope::AllOccurrences, None);
    assert!(matches!(deleted, Ok(SaveResult::Waiting { .. })));
    assert_eq!(take(&mut account, at(9, 45)), nothing());
}

#[test]
fn an_alarm_at_the_mark_has_rung_and_one_an_hour_ago_rings() {
    let fixed = task_with("X-A:b", "TRIGGER;VALUE=DATE-TIME:20260602T074500Z");
    assert_eq!(due(&fixed, at(9, 45), at(9, 46)), []);
    assert_eq!(due(&fixed, at(9, 45) - 1, at(9, 45) + LATE_MS).len(), 1);
}

#[test]
fn a_missed_reminder_waits_for_refill_and_rings_only_once_without_a_cache() {
    let device = device(&[lunch()]);
    let mut account = device.start_offline();
    assert_eq!(take(&mut account, at(9, 44)), nothing());
    account.set_offline_copy(false).unwrap();
    drop(account);

    let mut account = device.start_offline();
    device.line.loses.set(Loses::Nothing);
    account.step(); // List only. Lose the connection before the items.
    device.line.loses.set(Loses::Everything);
    assert_eq!(sync(&mut account), SyncPhase::Offline);
    assert_eq!(take(&mut account, at(9, 45)), nothing());
    device.line.loses.set(Loses::Nothing);
    assert_eq!(sync(&mut account), SyncPhase::Idle);
    assert_eq!(take(&mut account, at(9, 46)), ["Lunch"]);
    drop(account);

    let mut account = device.start();
    assert_eq!(sync(&mut account), SyncPhase::Idle);
    assert_eq!(take(&mut account, at(9, 47)), nothing());
}

#[test]
fn a_broken_list_does_not_silence_reminders_in_the_other_lists() {
    let device = device(&[lunch()]);
    let mut account = device.start_offline();
    assert_eq!(take(&mut account, at(9, 44)), nothing());
    account.set_offline_copy(false).unwrap();
    drop(account);

    let other = device.other.add_calendar("Broken");
    device.line.loses.set(Loses::Nothing);
    let mut account = device.start();
    account.step();
    device.server.remove(&other); // Listing its items now fails.
    assert_eq!(sync(&mut account), SyncPhase::Failed);
    assert_eq!(take(&mut account, at(9, 46)), ["Lunch"]);
}

#[test]
fn restarting_with_only_collection_headers_preserves_the_reminder_mark() {
    let device = device(&[lunch()]);
    let mut account = device.start_offline();
    assert_eq!(take(&mut account, at(9, 44)), nothing());
    account.set_offline_copy(false).unwrap();
    drop(account);

    device.line.loses.set(Loses::Nothing);
    let mut account = device.start();
    account.step();
    account.set_offline_copy(true).unwrap();
    drop(account);
    let mut account = device.start_offline();
    assert_eq!(take(&mut account, at(9, 45)), nothing());
    device.line.loses.set(Loses::Nothing);
    assert_eq!(sync(&mut account), SyncPhase::Idle);
    assert_eq!(take(&mut account, at(9, 46)), ["Lunch"]);
}

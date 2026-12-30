//! The cases of `packages/core/src/models/task.test.ts`.

use super::*;

const NOW: i64 = 1_773_144_000_000; // 2026-03-10T12:00:00Z

fn task(lines: &[&str]) -> String {
    let lines = lines.join("\r\n");
    format!(
        "BEGIN:VCALENDAR\r\nVERSION:2.0\r\nPRODID:-//Example//Other Client//EN\r\nBEGIN:VTODO\r\n\
         UID:task-1\r\n{lines}\r\nEND:VTODO\r\nEND:VCALENDAR\r\n"
    )
}

fn draft(content: &str) -> TaskDraft {
    Task::read(content).unwrap().draft("list")
}

#[test]
fn due_clock_converts_only_a_plain_start_or_midnight() {
    let zone = Some("Europe/Berlin");
    let mut typed = full();
    editor_dates(&mut typed, None, false).unwrap();
    assert_eq!(typed.start, Some(at(2026, 3, 18, 0, zone)));
    assert_eq!(draft(&created(&typed)), typed);
    let before = typed.clone();
    typed.due = Some(on(2026, 3, 20));
    editor_dates(&mut typed, Some(&before), false).unwrap();
    assert_eq!(typed.start, Some(on(2026, 3, 18)));
    let mut imported = before.clone();
    imported.start = Some(at(2026, 3, 18, 12, zone));
    let mut edit = imported.clone();
    edit.due = typed.due;
    assert!(editor_dates(&mut edit, Some(&imported), false).is_err());
    edit.due = None;
    editor_dates(&mut edit, Some(&imported), false).unwrap();
    assert_eq!(edit.start, imported.start);
}

#[test]
fn due_clock_preserves_repeating_anchors_and_untouched_mixed_dates() {
    let mut old = full();
    let mut edit = old.clone();
    edit.title = "Renamed".to_owned();
    editor_dates(&mut edit, Some(&old), false).unwrap();
    assert_eq!(edit.start, old.start);
    old.start = None;
    assert!(editor_dates(&mut edit, Some(&old), true).is_err());
    old.due = Some(on(2026, 3, 20));
    edit.start = None;
    assert!(editor_dates(&mut edit, Some(&old), true).is_err());
    old.due = None;
    old.start = Some(at(2026, 3, 18, 0, None));
    edit.start.clone_from(&old.start);
    editor_dates(&mut edit, Some(&old), true).unwrap();
    assert_eq!(edit.start, old.start);
    edit.due = Some(on(2026, 3, 20));
    assert!(editor_dates(&mut edit, Some(&old), true).is_err());
}

fn on(year: i32, month: i32, day: i32) -> TaskDate {
    TaskDate::Day {
        on: CivilDate { year, month, day },
    }
}

fn at(year: i32, month: i32, day: i32, hour: i32, zone: Option<&str>) -> TaskDate {
    TaskDate::Timed {
        at: CivilDateTime {
            date: CivilDate { year, month, day },
            hour,
            minute: 0,
            second: 0,
        },
        zone: zone.map(str::to_owned),
    }
}

/// Saves what `change` makes of the draft and gives back the logical lines.
fn edit(content: &str, change: impl FnOnce(&mut TaskDraft)) -> Vec<String> {
    let mut typed = draft(content);
    change(&mut typed);
    let typed = checked(typed).unwrap();
    let host = TimeZone::UTC;
    let stamp = Stamp {
        uid: "",
        now: NOW,
        host: &host,
    };
    let saved = update(content, &typed, &stamp).unwrap();
    assert_eq!(draft(&saved), typed);
    lines(&saved)
}

fn lines(content: &str) -> Vec<String> {
    let content = content.replace("\r\n ", "");
    content.lines().map(str::to_owned).collect()
}

fn has(lines: &[String], wanted: &str) -> bool {
    match lines.iter().filter(|line| *line == wanted).count() {
        0 => false,
        1 => true,
        count => panic!("{wanted} is there {count} times"),
    }
}

/// The names at the start of the lines.
fn named<'a>(lines: &'a [String], names: &[&str]) -> Vec<&'a str> {
    let is_named = |line: &&String| {
        let name = line.split([':', ';']).next().unwrap_or_default();
        names.contains(&name)
    };
    lines.iter().filter(is_named).map(String::as_str).collect()
}

fn full() -> TaskDraft {
    TaskDraft {
        list_id: "list".to_owned(),
        title: "Roundtrip Test, Special; chars".to_owned(),
        notes: "Multi\nline\ndescription \\n".to_owned(),
        place: "Office".to_owned(),
        link: "https://example.com/tasks/1?a=1,2;b".to_owned(),
        start: Some(on(2026, 3, 18)),
        due: Some(at(2026, 3, 20, 17, Some("Europe/Berlin"))),
        priority: Some(TaskPriority::High),
        progress: TaskProgress::InProgress,
        percent: 45,
        labels: vec!["Side, Project".to_owned(), "Personal".to_owned()],
        reminder: TaskReminder::Off,
    }
}

fn created(draft: &TaskDraft) -> String {
    let host = TimeZone::UTC;
    let stamp = Stamp {
        uid: "new-1",
        now: NOW,
        host: &host,
    };
    create(&checked(draft.clone()).unwrap(), &stamp).unwrap()
}

#[test]
fn a_new_task_is_read_as_it_was_typed() {
    let content = created(&full());
    assert_eq!(draft(&content), full());
    let saved = lines(&content);
    for line in [
        "BEGIN:VCALENDAR",
        "VERSION:2.0",
        "PRODID:-//SilentSuite//EN",
        "UID:new-1",
        "CREATED:20260310T120000Z",
        "LAST-MODIFIED:20260310T120000Z",
        "SUMMARY:Roundtrip Test\\, Special\\; chars",
        "DTSTART;VALUE=DATE:20260318",
        "DUE;TZID=Europe/Berlin:20260320T170000",
        "STATUS:IN-PROCESS",
        "PERCENT-COMPLETE:45",
        "PRIORITY:2",
        "LOCATION:Office",
        "URL:https://example.com/tasks/1?a=1,2;b",
        "CATEGORIES:Side\\, Project,Personal",
    ] {
        assert!(has(&saved, line), "{line}");
    }

    let small = TaskDraft {
        title: "Small".to_owned(),
        notes: String::new(),
        place: String::new(),
        link: String::new(),
        start: None,
        due: None,
        priority: None,
        progress: TaskProgress::NeedsAction,
        percent: 0,
        labels: Vec::new(),
        ..full()
    };
    let content = created(&small);
    assert_eq!(draft(&content), small);
    let empty = [
        "DESCRIPTION",
        "LOCATION",
        "URL",
        "DTSTART",
        "DUE",
        "PRIORITY",
        "CATEGORIES",
        "COMPLETED",
    ];
    assert!(named(&lines(&content), &empty).is_empty());
    assert!(has(&lines(&content), "STATUS:NEEDS-ACTION"));
}

#[test]
fn a_task_of_another_client_is_read() {
    let old = "BEGIN:VTODO\nUID:old\nSUMMARY:Old\nPRIORITY:5\nSTATUS:NEEDS-ACTION\nEND:VTODO";
    let read = draft(old);
    assert_eq!(read.title, "Old");
    assert_eq!(read.priority, Some(TaskPriority::Medium));
    assert_eq!(read.progress, TaskProgress::NeedsAction);
    assert!(read.labels.is_empty() && Task::read(old).unwrap().can_change);

    let nameless = Task::read(&task(&["PRIORITY:0"])).unwrap();
    assert_eq!(nameless.title(), "Untitled");
    assert_eq!(nameless.draft("").priority, None);

    for (number, priority) in [
        (1, TaskPriority::Urgent),
        (2, TaskPriority::High),
        (4, TaskPriority::High),
        (6, TaskPriority::Medium),
        (7, TaskPriority::Low),
        (9, TaskPriority::Low),
    ] {
        let read = draft(&task(&[&format!("PRIORITY:{number}")]));
        assert_eq!(read.priority, Some(priority));
    }
    let labels = draft(&task(&["CATEGORIES:A, B\\,C ,", "CATEGORIES:D"])).labels;
    assert_eq!(labels, ["A", "B,C", "D"]);
    assert_eq!(Task::read("BEGIN:VEVENT\nUID:1\nEND:VEVENT"), None);
}

#[test]
fn done_is_told_in_several_ways() {
    let progress = |lines: &[&str]| {
        let read = draft(&task(lines));
        (read.progress, read.percent)
    };
    let done = (TaskProgress::Completed, 100);
    assert_eq!(progress(&["STATUS:COMPLETED"]), done);
    let ended = "COMPLETED:20260310T120000";
    assert_eq!(progress(&[ended]), done);
    let all = "PERCENT-COMPLETE:100";
    assert_eq!(progress(&["STATUS:NEEDS-ACTION", all]), done);
    let open = |percent| (TaskProgress::NeedsAction, percent);
    assert_eq!(progress(&["PERCENT-COMPLETE:50"]), open(50));
    assert_eq!(progress(&["STATUS:NEEDS-ACTION", ended]), open(0));
    assert_eq!(progress(&["STATUS:needs-action"]), open(0));
    let cancelled = ["STATUS:CANCELLED", "PERCENT-COMPLETE:125"];
    assert_eq!(progress(&cancelled), (TaskProgress::Cancelled, 99));
}

#[test]
fn a_task_can_be_done_and_open_again() {
    let content = task(&["SUMMARY:Done elsewhere", "STATUS:NEEDS-ACTION"]);
    let done = edit(&content, |draft| draft.progress = TaskProgress::Completed);
    for line in [
        "STATUS:COMPLETED",
        "COMPLETED:20260310T120000Z",
        "PERCENT-COMPLETE:100",
    ] {
        assert!(has(&done, line), "{line}");
    }
    // Without a priority it stays without one.
    assert!(named(&done, &["PRIORITY"]).is_empty());
    let open = edit(&done.join("\r\n"), |draft| {
        (draft.progress, draft.percent) = (TaskProgress::NeedsAction, 0);
    });
    assert!(has(&open, "STATUS:NEEDS-ACTION") && has(&open, "PERCENT-COMPLETE:0"));
    assert!(named(&open, &["COMPLETED"]).is_empty());
}

/// How each form is shown, that it stays, and which instant it is.
#[test]
fn dates_keep_their_form() {
    for (line, expected, berlin) in [
        ("DUE;VALUE=DATE:20260601", on(2026, 6, 1), on(2026, 6, 1)),
        ("DUE:20260601", on(2026, 6, 1), on(2026, 6, 1)),
        (
            "DUE:20260601T090000Z",
            at(2026, 6, 1, 9, Some("UTC")),
            at(2026, 6, 1, 11, Some("Europe/Berlin")),
        ),
        (
            "DUE:20260601T000000Z",
            at(2026, 6, 1, 0, Some("UTC")),
            at(2026, 6, 1, 2, Some("Europe/Berlin")),
        ),
        (
            "DUE:20260601T000000",
            at(2026, 6, 1, 0, None),
            at(2026, 6, 1, 0, Some("Europe/Berlin")),
        ),
        (
            "DUE;TZID=\"America/New_York\":20260601T090000",
            at(2026, 6, 1, 9, Some("America/New_York")),
            at(2026, 6, 1, 15, Some("Europe/Berlin")),
        ),
        (
            "DUE;TZID=Pacific Standard Time:20260115T090000",
            at(2026, 1, 15, 9, Some("America/Los_Angeles")),
            at(2026, 1, 15, 18, Some("Europe/Berlin")),
        ),
        // Nobody knows this zone, so it is the time that is written.
        (
            "DUE;TZID=\"/mozilla.org/20070129_1/Europe/Berlin\":20260601T090000",
            at(2026, 6, 1, 9, None),
            at(2026, 6, 1, 9, Some("Europe/Berlin")),
        ),
        // A time that does not exist, and one that comes twice.
        (
            "DUE;TZID=America/New_York:20260308T020000",
            at(2026, 3, 8, 2, Some("America/New_York")),
            at(2026, 3, 8, 8, Some("Europe/Berlin")),
        ),
        (
            "DUE;TZID=America/New_York:20261101T010000",
            at(2026, 11, 1, 1, Some("America/New_York")),
            at(2026, 11, 1, 6, Some("Europe/Berlin")),
        ),
    ] {
        let start = "DTSTART;TZID=Europe/Berlin:20260101T080000";
        let content = task(&["SUMMARY:Dates", start, line]);
        let read = Task::read(&content).unwrap();
        assert_eq!(read.draft("").due, Some(expected), "{line}");
        let zone = TimeZone::get("Europe/Berlin").unwrap();
        assert_eq!(read.due_in(&zone, "Europe/Berlin"), Some(berlin), "{line}");
        let saved = edit(&content, |draft| draft.title = "Other".to_owned());
        assert!(has(&saved, line) && has(&saved, start), "{line}");
    }
    let read = draft(&task(&["DUE:soon", "DTSTART:"]));
    assert_eq!((read.start, read.due), (None, None));
}

#[test]
fn a_changed_date_keeps_the_name_of_its_zone() {
    let due = |before: &str, after: TaskDate| {
        let saved = edit(&task(&[before]), |draft| draft.due = Some(after));
        let found = named(&saved, &["DUE"]);
        assert_eq!(found.len(), 1);
        found[0].to_owned()
    };
    let windows = "DUE;TZID=Pacific Standard Time:20260115T090000";
    let los_angeles = Some("America/Los_Angeles");
    assert_eq!(
        due(windows, at(2026, 1, 16, 9, los_angeles)),
        "DUE;TZID=Pacific Standard Time:20260116T090000"
    );
    assert_eq!(
        due(windows, at(2026, 1, 16, 9, Some("Europe/Berlin"))),
        "DUE;TZID=Europe/Berlin:20260116T090000"
    );
    assert_eq!(
        due(windows, at(2026, 1, 16, 9, None)),
        "DUE:20260116T090000"
    );
    assert_eq!(due(windows, on(2026, 1, 16)), "DUE;VALUE=DATE:20260116");
    let utc = "DUE:20260601T090000Z";
    assert_eq!(
        due(utc, at(2026, 6, 1, 10, Some("UTC"))),
        "DUE:20260601T100000Z"
    );
}

#[test]
fn what_cannot_be_saved_is_refused() {
    let refused = |change: &dyn Fn(&mut TaskDraft)| {
        let mut draft = full();
        change(&mut draft);
        matches!(checked(draft), Err(CoreError::InvalidInput { .. }))
    };
    assert!(refused(&|draft| draft.percent = 101));
    assert!(refused(&|draft| draft.due = Some(on(2026, 2, 30))));
    assert!(refused(&|draft| draft.due = Some(at(2026, 2, 1, 24, None))));
    let nowhere = || Some(at(2026, 2, 1, 2, Some("Nowhere/Here")));
    assert!(refused(&|draft| draft.start = nowhere()));
    let line = "https://example.com\r\nSTATUS:COMPLETED";
    let content = created(&TaskDraft {
        link: line.to_owned(),
        ..full()
    });
    assert_eq!(draft(&content).progress, TaskProgress::InProgress);
}

const ALARM: [&str; 9] = [
    "BEGIN:VALARM",
    "ACTION:EMAIL",
    "UID:alarm-uid-1",
    "SUMMARY:Alarm subject",
    "DESCRIPTION:Reminder body",
    "LOCATION:Alarm location",
    "ATTENDEE:mailto:someone@example.com",
    "TRIGGER:-PT15M",
    "END:VALARM",
];

#[test]
fn an_edit_leaves_alone_what_the_apps_do_not_show() {
    let kept = [
        "DTSTART:20261107T090000Z",
        "CREATED:20261101T080000Z",
        "RRULE:FREQ=WEEKLY;BYDAY=SA",
        "RELATED-TO;RELTYPE=PARENT:parent-uid-1",
        "X-EXAMPLE-ORDER:3",
        "DESCRIPTION:Real description",
        "LOCATION:Home",
    ];
    let mut all = vec!["SUMMARY:Water plants", "STATUS:NEEDS-ACTION"];
    all.extend(kept);
    all.extend(ALARM);
    let content = task(&all);
    let read = draft(&content);
    assert_eq!(read.notes, "Real description");
    assert_eq!(read.place, "Home");
    assert!(Task::read(&content).unwrap().repeats);

    let mut saved = content;
    for title in ["Water all plants", "Edit two"] {
        let after = edit(&saved, |draft| {
            draft.title = title.to_owned();
            draft.progress = TaskProgress::Completed;
        });
        assert_eq!(named(&after, &["SUMMARY"])[0], format!("SUMMARY:{title}"));
        assert!(has(&after, "STATUS:COMPLETED") && has(&after, "UID:task-1"));
        for line in kept.iter().chain(&ALARM) {
            assert!(has(&after, line), "{line}");
        }
        let alarm = after.iter().position(|line| line == ALARM[0]).unwrap();
        assert_eq!(after[alarm..alarm + ALARM.len()], ALARM);
        saved = after.join("\r\n");
    }
}

const START_ALARM: [&str; 4] = [
    "BEGIN:VALARM",
    "DESCRIPTION:Start reminder",
    "TRIGGER:-PT15M",
    "END:VALARM",
];
const END_ALARM: [&str; 4] = [
    "BEGIN:VALARM",
    "DESCRIPTION:End reminder",
    "TRIGGER;RELATED=END:-PT5M",
    "END:VALARM",
];
const FIXED_ALARM: [&str; 4] = [
    "BEGIN:VALARM",
    "DESCRIPTION:Fixed reminder",
    "TRIGGER;VALUE=DATE-TIME:20261110T070000Z",
    "END:VALARM",
];

/// A task with a start in UTC and everything that hangs on it.
fn timed() -> String {
    let mut all = vec![
        "SUMMARY:Timed",
        "DTSTART:20261110T090000Z",
        "DURATION:PT1H",
        "RRULE:FREQ=DAILY;UNTIL=20261120T090000Z",
        "EXDATE:20261112T090000Z",
        "RDATE:20261120T090000Z",
        "X-KEEP:1",
    ];
    all.extend(START_ALARM);
    all.extend(END_ALARM);
    all.extend(FIXED_ALARM);
    task(&all)
}

fn reminders(lines: &[String]) -> [bool; 3] {
    [START_ALARM, END_ALARM, FIXED_ALARM].map(|alarm| has(lines, alarm[1]))
}

#[test]
fn what_hangs_on_a_date_goes_with_it() {
    let hanging = ["DURATION", "RRULE", "EXDATE", "RDATE"];
    let renamed = edit(&timed(), |draft| draft.title = "Other".to_owned());
    assert_eq!(named(&renamed, &hanging).len(), 4);
    assert_eq!(reminders(&renamed), [true; 3]);

    let none: [&str; 0] = [];
    let without = edit(&timed(), |draft| draft.start = None);
    assert_eq!(named(&without, &hanging), none);
    assert_eq!(reminders(&without), [false, false, true]);
    assert!(has(&without, "X-KEEP:1"));

    let whole_day = edit(&timed(), |draft| draft.start = Some(on(2026, 11, 10)));
    assert!(has(&whole_day, "DTSTART;VALUE=DATE:20261110"));
    assert_eq!(named(&whole_day, &hanging), none);
    assert_eq!(reminders(&whole_day), [true, false, true]);

    // Another time of the same form changes nothing about the rest.
    let moved = edit(&timed(), |draft| {
        draft.start = Some(at(2026, 11, 10, 14, Some("UTC")));
    });
    assert_eq!(named(&moved, &hanging).len(), 4);

    // A due date takes the place of a duration. The rule is about the start.
    let due = edit(&timed(), |draft| {
        draft.due = Some(at(2026, 11, 12, 17, Some("UTC")));
    });
    assert!(has(&due, "DUE:20261112T170000Z"));
    assert_eq!(named(&due, &hanging).len(), 3);
    assert_eq!(reminders(&due), [true; 3]);
}

/// Some apps repeat a task that has only a due date.
#[test]
fn a_rule_and_an_alarm_without_a_start_stay_when_the_due_date_moves() {
    let rule = "RRULE:FREQ=DAILY;UNTIL=20261120T090000Z";
    let mut lines = vec!["DUE;VALUE=DATE:20261110", rule];
    lines.extend(START_ALARM);
    let saved = edit(&task(&lines), |draft| draft.due = Some(on(2026, 11, 12)));
    assert!(has(&saved, rule) && has(&saved, "DUE;VALUE=DATE:20261112"));
    assert_eq!(reminders(&saved), [true, false, false]);
}

#[test]
fn an_all_day_rule_does_not_fit_a_time() {
    let lines = [
        "DTSTART;VALUE=DATE:20261110",
        "RRULE:FREQ=DAILY;COUNT=5",
        "EXDATE;VALUE=DATE:20261112",
        "RDATE;VALUE=DATE:20261120",
    ];
    let saved = edit(&task(&lines), |draft| {
        draft.start = Some(at(2026, 11, 10, 14, None));
    });
    assert!(has(&saved, "DTSTART:20261110T140000"));
    let left = named(&saved, &["RRULE", "EXDATE", "RDATE"]);
    assert_eq!(left, ["RRULE:FREQ=DAILY;COUNT=5"]);
}

#[test]
fn a_single_changed_time_keeps_its_place_only_in_the_same_form() {
    let slot = "RECURRENCE-ID:20261103T090000Z";
    let content = task(&["SUMMARY:Moved", "DTSTART:20261110T090000Z", slot]);
    let renamed = edit(&content, |draft| draft.title = "Other".to_owned());
    assert!(has(&renamed, slot));
    let floating = edit(&content, |draft| {
        draft.start = Some(at(2026, 11, 10, 14, None));
    });
    assert!(!has(&floating, slot) && has(&floating, "DTSTART:20261110T140000"));
}

fn series() -> String {
    let changed = |uid: &str, slot: &str, title: &str| {
        format!(
            "BEGIN:VTODO\r\nUID:{uid}\r\nRECURRENCE-ID{slot}\r\nSUMMARY:{title}\r\nEND:VTODO\r\n"
        )
    };
    [
        "BEGIN:VCALENDAR\r\nVERSION:2.0\r\n",
        &changed("series", ";VALUE=DATE:20260317", "Day override"),
        "BEGIN:VTIMEZONE\r\nTZID:Europe/Berlin\r\nEND:VTIMEZONE\r\n",
        "BEGIN:VTODO\r\nUID:series\r\nSUMMARY:Master\r\nDTSTART;VALUE=DATE:20260315\r\n",
        "RRULE:FREQ=DAILY;COUNT=5\r\nX-EXTRA:test\r\nBEGIN:VALARM\r\nTRIGGER:-PT15M\r\n",
        "END:VALARM\r\nEND:VTODO\r\n",
        &changed("series", ":20260318T100000", "Floating override"),
        &changed("series", ":20260318T100000Z", "UTC override"),
        "END:VCALENDAR",
    ]
    .concat()
}

#[test]
fn an_edit_is_about_the_whole_series() {
    let all = [
        "SUMMARY:Day override",
        "SUMMARY:Floating override",
        "SUMMARY:UTC override",
    ];
    assert_eq!(draft(&series()).title, "Master");
    let left = |lines: &[String]| all.map(|title| has(lines, title));
    // Nothing is lost that has nothing to do with the change.
    let renamed = edit(&series(), |draft| draft.title = "Renamed".to_owned());
    assert_eq!(left(&renamed), [true; 3]);
    assert!(has(&renamed, "TZID:Europe/Berlin") && has(&renamed, "X-EXTRA:test"));

    // This imported alarm depends on DTSTART. Removing its anchor is the
    // only edit here that should also remove the alarm.
    assert!(has(&renamed, "TRIGGER:-PT15M"));
    let mut expected = draft(&series());
    assert_eq!(expected.reminder, TaskReminder::Imported);
    expected.start = None;
    let saved = save_reminder(&series(), expected.clone()).unwrap();
    expected.reminder = TaskReminder::Off;
    assert_eq!(draft(&saved), expected);
    let without = lines(&saved);
    assert!(!has(&without, "BEGIN:VALARM"));
    assert_eq!(left(&without), [false; 3]);
    let timed = edit(&series(), |draft| {
        draft.start = Some(at(2026, 3, 15, 10, None));
    });
    assert_eq!(left(&timed), [false, true, false]);
    assert!(has(&timed, "TRIGGER:-PT15M"));
    assert!(has(&timed, "RRULE:FREQ=DAILY;COUNT=5"));
}

#[test]
fn a_damaged_task_can_only_be_read() {
    let content = task(&["SUMMARY:Cut", "BEGIN:VALARM", "TRIGGER:-PT5M"]);
    let read = Task::read(&content).unwrap();
    assert!(!read.can_change);
    let host = TimeZone::UTC;
    let stamp = Stamp {
        uid: "",
        now: NOW,
        host: &host,
    };
    let saved = update(&content, &read.draft(""), &stamp);
    assert!(matches!(saved, Err(CoreError::Unsupported { .. })));
}

#[test]
fn a_kept_draft_takes_over_what_the_user_did_not_change() {
    let base = full();
    let mut typed = full();
    typed.title = "Mine".to_owned();
    typed.progress = TaskProgress::Completed;
    typed.percent = 100;
    let mut now = full();
    now.title = "Theirs".to_owned();
    now.notes = "Theirs".to_owned();
    now.percent = 60;
    now.due = None;
    fit(&mut typed, &base, &now);
    let expected = TaskDraft {
        title: "Mine".to_owned(),
        progress: TaskProgress::Completed,
        percent: 100,
        ..now
    };
    assert_eq!(typed, expected);
}

#[test]
fn task_links_include_extra_components_and_trim_the_identity() {
    let source = task(&[
        "SUMMARY:Shown",
        "END:VTODO",
        "BEGIN:VTODO",
        "UID:other",
        "RELATED-TO;RELTYPE=PARENT: parent ",
    ])
    .replace("UID:task-1", "UID: task-1 ");
    let stored = Task::read(&source).unwrap();
    assert_eq!(stored.uid, "task-1");
    assert_eq!(stored.related, ["parent"]);
}

#[test]
fn an_uneditable_child_still_links_its_parent_in_a_changed_occurrence() {
    let source = task(&[
        "SUMMARY:Shown",
        "END:VTODO",
        "BEGIN:VTODO",
        "UID:task-1",
        "RECURRENCE-ID:20261229",
        "RELATED-TO:parent",
    ]);
    for broken in [
        source.replace("END:VCALENDAR", ""),
        format!("{source}unrelated text"),
    ] {
        let stored = Task::read(&broken).unwrap();
        assert!(!stored.can_change);
        assert_eq!(stored.related, ["parent"]);
    }
}

fn save_reminder(content: &str, typed: TaskDraft) -> Result<String> {
    let stamp = Stamp {
        uid: "task-1",
        now: NOW,
        host: &TimeZone::UTC,
    };
    update(content, &checked(typed)?, &stamp)
}

#[test]
fn task_reminder_follows_the_due_time_without_an_implicit_default() {
    use TaskReminder::{Before, Off};

    assert_eq!(draft(&created(&full())).reminder, Off);
    for (minutes, trigger) in [(0, "PT0S"), (15, "-PT15M"), (120, "-PT2H"), (1440, "-P1D")] {
        let typed = TaskDraft {
            reminder: Before { minutes },
            ..full()
        };
        let content = created(&typed);
        assert_eq!(draft(&content), typed);
        let expected = format!(
            "BEGIN:VALARM\r\nACTION:DISPLAY\r\nTRIGGER;RELATED=END:{trigger}\r\n\
             DESCRIPTION:Reminder\r\nEND:VALARM"
        );
        assert!(content.contains(&expected));
        let cleared = edit(&content, |task| task.reminder = Off);
        assert!(!has(&cleared, "BEGIN:VALARM"));
        for due in [None, Some(on(2026, 3, 20))] {
            let mut changed = typed.clone();
            changed.due = due;
            let saved = save_reminder(&content, changed).unwrap();
            assert!(!saved.contains("VALARM"));
            assert_eq!(draft(&saved).reminder, Off);
        }
    }
    let mut invalid = full();
    invalid.reminder = Before { minutes: -1 };
    assert!(checked(invalid).is_err());
}

#[test]
fn editing_only_replaces_the_trigger_value_in_place() {
    let trigger = "trigger;RELATED=END;X-LINK=\"urn:test\";VALUE=DURATION:-PT900S";
    let content = task(&[
        "DUE:20260601T090000Z",
        "BEGIN:VALARM",
        "ACTION:DISPLAY",
        trigger,
        "DESCRIPTION:Call the office",
        "X-KEEP:yes",
        "END:VALARM",
        "BEGIN:X-OTHER",
        "X-DATA:value",
        "END:X-OTHER",
    ]);
    assert_eq!(
        draft(&content).reminder,
        TaskReminder::Before { minutes: 15 }
    );
    let same = edit(&content, |task| task.title = "Renamed".into());
    assert!(has(&same, trigger));
    let saved = edit(&content, |task| {
        task.reminder = TaskReminder::Before { minutes: 60 };
    });
    let original = lines(&content).join("\n");
    let (_, tail) = original.split_once("BEGIN:VALARM").unwrap();
    assert!(saved
        .join("\n")
        .ends_with(&tail.replace("-PT900S", "-PT1H")));
}

#[test]
fn imported_task_alarms_survive_due_edits_and_cannot_be_replaced() {
    let due = "DUE:20260601T090000Z";
    let simple = "TRIGGER;RELATED=END:-PT5M";
    for properties in [
        "TRIGGER:-PT15M",
        "TRIGGER;RELATED=START:-PT15M",
        "TRIGGER;RELATED=END:PT15M",
        "TRIGGER;RELATED=END:-PT61S",
        "TRIGGER;VALUE=DATE-TIME:20260601T090000Z",
        "TRIGGER;RELATED=START;RELATED=END:-PT15M",
        "TRIGGER;RELATED=END:-PT5M\r\nREPEAT:6\r\nDURATION:PT5M",
        "TRIGGER;RELATED=END:-PT5M\r\nDURATION:PT5M",
        "TRIGGER;RELATED=END:-PT5M\r\nTRIGGER;RELATED=END:-PT15M",
        "TRIGGER;RELATED=END:-PT5M\r\nACTION:AUDIO",
        "TRIGGER;RELATED=END:-PT5M\r\nEND:VALARM\r\nBEGIN:VALARM\r\nACTION:AUDIO\r\nTRIGGER:-PT1H",
    ] {
        let alarm = format!("BEGIN:VALARM\r\nACTION:DISPLAY\r\n{properties}\r\nEND:VALARM");
        let content = task(&[due, &alarm]);
        let mut typed = draft(&content);
        assert_eq!(typed.reminder, TaskReminder::Imported, "{properties}");
        typed.reminder = TaskReminder::Before { minutes: 15 };
        assert!(save_reminder(&content, typed).is_err());
        let saved = edit(&content, |task| task.due = None);
        assert!(saved.join("\r\n").contains(&alarm));
    }
    let original = task(&[
        "DUE;VALUE=DATE:20260601",
        "BEGIN:VALARM",
        "ACTION:DISPLAY",
        simple,
        "END:VALARM",
    ]);
    let mut typed = draft(&original);
    typed.due = Some(on(2026, 6, 5));
    typed.reminder = TaskReminder::Before { minutes: 60 };
    assert!(save_reminder(&original, typed).unwrap().contains(simple));
}

#[test]
fn fitting_a_kept_task_compares_the_entire_alarm() {
    let base = task(&[
        "DUE:20260601T090000Z",
        "BEGIN:VALARM",
        "ACTION:DISPLAY",
        "TRIGGER;RELATED=END:-PT15M",
        "DESCRIPTION:Old",
        "END:VALARM",
    ]);
    let original = Task::read(&base).unwrap();
    let mut typed = original.draft("list");
    typed.due = Some(on(2026, 6, 1));
    typed.reminder = TaskReminder::Off;
    let latest = base.replace("DESCRIPTION:Old", "DESCRIPTION:New");
    let now = Task::read(&latest).unwrap();
    fit_kept(&mut typed, Some(&original), &now);
    let saved = save_reminder(&latest, typed).unwrap();
    assert!(saved.contains("DESCRIPTION:New"));
    assert!(saved.contains("TRIGGER;RELATED=END:-PT15M"));

    let mut typed = original.draft("list");
    typed.reminder = TaskReminder::Before { minutes: 60 };
    fit_kept(&mut typed, Some(&original), &original);
    assert_eq!(typed.reminder, TaskReminder::Before { minutes: 60 });
    let removed = Task::read(&task(&["DUE:20260601T090000Z"])).unwrap();
    fit_kept(&mut typed, Some(&original), &removed);
    assert_eq!(typed.reminder, TaskReminder::Off);
}

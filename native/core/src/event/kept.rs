//! What the user typed for an event whose change the server did not take, made to fit the event as
//! it is now.
//!
//! For a whole event two schedules are never merged. What is saved without another change in the
//! editor has either the schedule that the user left or the one that the event has now. Reckoning a
//! third one from both went wrong in ways that nobody would have seen.

use std::collections::BTreeMap;

use jiff::tz::TimeZone;

use super::edit::{self, Edited, Stamp};
use super::{known_zone, Event, Shown};
use crate::recurrence::{expand, is_same_rule};
use crate::types::*;
use crate::zones::{wall_time_to_instant, DAY_MS, MAX_MS};

/// The versions of an event that a kept change is about.
pub(crate) struct Versions<'a> {
    /// The server's version that the change goes back to.
    pub(crate) base: &'a Event,
    /// The version the user has edited. It is another one than `base` if an older change was in it.
    pub(crate) edited: &'a Event,
    /// As the user left it.
    pub(crate) left: &'a Event,
    /// As it is shown now, and its content.
    pub(crate) now: &'a Event,
    pub(crate) content: &'a str,
}

#[derive(Debug, PartialEq, Eq)]
pub(crate) struct Fitted {
    /// An occurrence that exists now.
    pub(crate) key: Option<i64>,
    pub(crate) draft: EventDraft,
    /// The user has chosen another time or rule than the one in `draft`.
    pub(crate) is_replaced: bool,
}

/// The kept draft of a whole event, opened at `key`. `None` if no occurrence is left.
pub(crate) fn fit(
    versions: &Versions,
    key: Option<i64>,
    typed: &EventDraft,
    stamp: &Stamp,
) -> Option<Fitted> {
    let host = stamp.host;
    let Versions {
        base,
        edited,
        left,
        now,
        content,
    } = versions;
    let before = base.occurrence(key, host);
    let before = before.or_else(|| base.shown_near(key, host));
    let texts_of = |shown: &Shown| {
        let shown = shown.draft(&typed.calendar_id, host);
        match &before {
            Some(before) => with_texts(&before.draft(&typed.calendar_id, host), typed, shown),
            None => with_all_texts(typed, shown),
        }
    };
    if has_same_schedule(base, now, host) {
        if let Some(shown) = now.occurrence(key, host) {
            let texts = texts_of(&shown);
            let mut draft = EventDraft {
                labels: texts.labels,
                title: texts.title,
                location: texts.location,
                description: texts.description,
                ..typed.clone()
            };
            let reset = fit_reminders(base, left, now, shown.event, &mut draft);
            // Edits that were put together, or that began with an older one, can mean something else
            // when only the last one is made. So it is tried first.
            let tried = edit::update(content, key, &draft, EditScope::AllOccurrences, stamp);
            let is_as_left = matches!(tried, Ok(Edited::Content(tried, None))
                if Event::read(&tried).is_some_and(|tried| has_same_schedule(&tried, left, host)));
            if is_as_left {
                return Some(Fitted {
                    key,
                    draft,
                    is_replaced: reset,
                });
            }
        }
    }
    let shown = now.shown_near(key, host)?;
    let is_same = |other: &Event| has_same_times(left, other, host);
    let mut draft = texts_of(&shown);
    let reset = fit_reminders(base, left, now, shown.event, &mut draft);
    Some(Fitted {
        key: shown.key,
        draft,
        is_replaced: reset || (!is_same(now) && !(is_same(base) && is_same(edited))),
    })
}

fn fit_reminders(
    base: &Event,
    left: &Event,
    now: &Event,
    shown: &Event,
    draft: &mut EventDraft,
) -> bool {
    // When alarms conflict the event still exists. Keep its revision usable
    // and ask the user to check the current rows before saving.
    if shown.replaces.is_some() {
        draft.reminders = super::reminders::rows(&shown.stored_alarms, shown.all_day);
        return base.stored_alarms != left.stored_alarms;
    }
    if super::reminders::rebase(base, left, now, draft).is_some() {
        return false;
    }
    draft.reminders = super::reminders::rows(&now.stored_alarms, now.all_day);
    true
}

/// The detached event is stored as the second item of a queued single edit.
pub(crate) fn fit_one_reminders(
    base: Option<&Event>,
    detached: &Event,
    now: &Event,
    key: Option<i64>,
    host: &TimeZone,
    draft: &mut EventDraft,
) -> Option<()> {
    let source = base?.occurrence(key, host)?.event;
    let target = now.occurrence(key, host)?.event;
    if source.replaces.is_some() != target.replaces.is_some() {
        return None;
    }
    super::reminders::rebase(source, detached, target, draft)
}

/// The kept draft of one occurrence, with the rule of the series, which the apps compare to offer
/// "only this event". What the user did not change is as it is now. `None` if the occurrence is gone.
pub(crate) fn fit_one(
    base: Option<&Event>,
    now: &Event,
    key: Option<i64>,
    typed: &EventDraft,
    host: &TimeZone,
) -> Option<EventDraft> {
    let shown = now.occurrence(key, host)?;
    let shown = shown.draft(&typed.calendar_id, host);
    let Some(before) = base.and_then(|base| base.occurrence(key, host)) else {
        return Some(EventDraft {
            repeat: shown.repeat,
            ..typed.clone()
        });
    };
    let before = before.draft(&typed.calendar_id, host);
    let span = merged_span(&before.span, &typed.span, &shown.span);
    Some(EventDraft {
        span,
        ..with_texts(&before, typed, shown)
    })
}

/// The series that the user left, for a new event. Also says whether something of it cannot be in a
/// draft: days that were deleted or changed on their own, and a rule the editor cannot show.
pub(crate) fn as_new(left: &Event, typed: &EventDraft, host: &TimeZone) -> (EventDraft, bool) {
    let start = left.start_at(host);
    let series = Shown {
        key: None,
        start,
        end: left.end_from(start, host),
        event: left,
        series: left,
    };
    let mut series = with_all_texts(typed, series.draft(&typed.calendar_id, host));
    // A copy is made from the final stored content, not the pre-edit source.
    series.reminders = super::reminders::rows(&left.stored_alarms, left.all_day);
    let is_custom = matches!(
        series.repeat,
        RepeatRule::Custom | RepeatRule::Pattern { .. }
    );
    let has_own_days =
        left.repeats() && !(left.excluded.is_empty() && left.replaced(host).is_empty());
    let repeat = if is_custom {
        RepeatRule::Never
    } else {
        series.repeat.clone()
    };
    (
        EventDraft { repeat, ..series },
        is_custom || has_own_days || !left.fewer_dates.is_empty(),
    )
}

/// `now` with the texts that the user typed instead of the ones in `before`.
pub(crate) fn with_texts(before: &EventDraft, typed: &EventDraft, now: EventDraft) -> EventDraft {
    let pick = |before: &String, typed: &String, now: String| {
        if typed == before {
            now
        } else {
            typed.clone()
        }
    };
    EventDraft {
        reminders: if typed.reminders.is_some() && typed.reminders != before.reminders {
            typed.reminders.clone()
        } else {
            now.reminders
        },
        labels: if typed.labels.is_some() && typed.labels != before.labels {
            typed.labels.clone()
        } else {
            now.labels
        },
        title: pick(&before.title, &typed.title, now.title),
        location: pick(&before.location, &typed.location, now.location),
        description: pick(&before.description, &typed.description, now.description),
        ..now
    }
}

fn with_all_texts(typed: &EventDraft, now: EventDraft) -> EventDraft {
    EventDraft {
        labels: typed.labels.clone().or(now.labels),
        title: typed.title.clone(),
        location: typed.location.clone(),
        description: typed.description.clone(),
        ..now
    }
}

/// The start and the end are taken from `now` if the user did not change them, each with its day,
/// clock and zone. If they do not go together, both are as typed.
pub(crate) fn merged_span(before: &EventSpan, typed: &EventSpan, now: &EventSpan) -> EventSpan {
    fn pick<T: PartialEq + Copy>(before: T, typed: T, now: T) -> T {
        if typed == before {
            now
        } else {
            typed
        }
    }
    if typed == before {
        return now.clone();
    }
    match (before, typed, now) {
        (
            EventSpan::AllDay {
                first_day: old_first,
                last_day: old_last,
            },
            EventSpan::AllDay {
                first_day,
                last_day,
            },
            EventSpan::AllDay {
                first_day: new_first,
                last_day: new_last,
            },
        ) => {
            let first_day = pick(*old_first, *first_day, *new_first);
            let last_day = pick(*old_last, *last_day, *new_last);
            if first_day <= last_day {
                return EventSpan::AllDay {
                    first_day,
                    last_day,
                };
            }
        }
        (
            EventSpan::Timed {
                start: old_start,
                end: old_end,
                zone: old_zone,
            },
            EventSpan::Timed { start, end, zone },
            EventSpan::Timed {
                start: new_start,
                end: new_end,
                zone: new_zone,
            },
        ) if zone == old_zone && zone == new_zone => {
            let start = pick(*old_start, *start, *new_start);
            let end = pick(*old_end, *end, *new_end);
            if start <= end {
                return EventSpan::Timed {
                    start,
                    end,
                    zone: zone.clone(),
                };
            }
        }
        _ => {}
    }
    typed.clone()
}

/// Whether both take place at the same times and always will, however that is written.
fn has_same_schedule(one: &Event, other: &Event, host: &TimeZone) -> bool {
    let excluded = |event: &Event| {
        let days = event.excluded(host).into_iter();
        let mut days: Vec<i64> = days.map(|at| event.key(at, host)).collect();
        days.sort_unstable();
        days.dedup();
        days
    };
    let changed = |event: &Event| -> BTreeMap<i64, Option<(bool, i64, i64)>> {
        let changed = event.replaced(host).into_iter();
        let times = |changed: &Event| {
            let start = changed.start_at(host);
            let end = event.end_of_override(changed, start, host);
            (!changed.cancelled).then_some((changed.all_day, start, end))
        };
        changed
            .map(|(instance, changed)| (event.key(instance, host), times(changed)))
            .collect()
    };
    has_same_times(one, other, host)
        && one.more_dates == other.more_dates
        && one.fewer_dates == other.fewer_dates
        && excluded(one) == excluded(other)
        && changed(one) == changed(other)
}

/// Whether the start, the end, the zone and the rule are the same.
fn has_same_times(one: &Event, other: &Event, host: &TimeZone) -> bool {
    let times = |event: &Event| {
        let zone = event.repeat_zone().map(known_zone);
        (event.all_day, zone, event.first_times(host))
    };
    let is_same_rule = match (one.series(host), other.series(host)) {
        (Some(one), Some(other)) => is_same_rule(&one, &other),
        (None, None) => true,
        _ => false,
    };
    is_same_rule && times(one) == times(other)
}

impl Event {
    /// The occurrence with this key. If it is gone or was changed on its own, the nearest one that
    /// was not. If all of them were changed, the nearest of those.
    pub(crate) fn shown_near(&self, key: Option<i64>, host: &TimeZone) -> Option<Shown<'_>> {
        let Some(series) = self.series(host) else {
            return self.occurrence(None, host);
        };
        let replaced = self.replaced(host);
        let mut hidden = self.excluded(host);
        hidden.extend(replaced.iter().map(|(instance, _)| *instance));
        let wanted = match key {
            // What did not repeat before is the first one.
            None => series.start,
            Some(key) if self.repeat_zone().is_none() => wall_time_to_instant(host, key),
            Some(key) => key,
        };
        let distance = |at: &i64| (at.abs_diff(wanted), *at);
        // Most are found in the first range.
        let ranges = [40 * DAY_MS, 800 * DAY_MS, 2 * MAX_MS];
        let unchanged = ranges.into_iter().find_map(|range| {
            let from = wanted.saturating_sub(range).max(series.start);
            let to = wanted.saturating_add(range).min(MAX_MS);
            let near = expand(&series, from, to, &hidden);
            near.into_iter().min_by_key(distance)
        });
        let changed = || {
            let shown = replaced.iter().filter(|(_, changed)| !changed.cancelled);
            shown.map(|(instance, _)| *instance).min_by_key(distance)
        };
        let found = unchanged.or_else(changed)?;
        self.occurrence(Some(self.key(found, host)), host)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const ALL: EditScope = EditScope::AllOccurrences;
    const DAY: i64 = DAY_MS;
    const HOUR: i64 = DAY / 24;
    /// Monday, 1 June 2026, 10:00 in Berlin.
    const FIRST: i64 = 1_780_300_800_000;

    fn berlin() -> TimeZone {
        TimeZone::get("Europe/Berlin").unwrap()
    }

    fn stamp(host: &TimeZone) -> Stamp<'_> {
        Stamp {
            uid: "new",
            now: FIRST,
            host,
        }
    }

    fn item(lines: &str) -> String {
        let lines = lines.replace("Z=", ";TZID=Europe/Berlin:");
        format!("BEGIN:VCALENDAR\nVERSION:2.0\nBEGIN:VEVENT\nUID:1\n{lines}\nEND:VEVENT\nEND:VCALENDAR\n")
            .replace('\n', "\r\n")
    }

    /// Mondays from 1 June to 27 July 2026. The third one was deleted, and the fourth is later.
    fn weekly() -> String {
        item(
            "SUMMARY:Weekly\nDTSTARTZ=20260601T100000\nDTENDZ=20260601T110000\n\
             RRULE:FREQ=WEEKLY;BYDAY=MO;UNTIL=20260727T215959Z\nEXDATEZ=20260615T100000\nEND:VEVENT\n\
             BEGIN:VEVENT\nUID:1\nRECURRENCE-IDZ=20260622T100000\nSUMMARY:Later\n\
             DTSTARTZ=20260622T150000\nDTENDZ=20260622T160000",
        )
    }

    fn daily() -> String {
        item(
            "SUMMARY:Daily\nDTSTARTZ=20260601T100000\nDTENDZ=20260601T110000\n\
             RRULE:FREQ=DAILY;COUNT=60",
        )
    }

    fn single() -> String {
        item("SUMMARY:Once\nDTSTARTZ=20260601T100000\nDTENDZ=20260601T110000")
    }

    fn read(content: &str) -> Event {
        Event::read(content).unwrap()
    }

    fn draft_at(content: &str, key: Option<i64>, host: &TimeZone) -> EventDraft {
        let event = read(content);
        event.occurrence(key, host).unwrap().draft("home", host)
    }

    /// With a changed draft of the occurrence `key`.
    fn edit_in(
        content: &str,
        key: Option<i64>,
        host: &TimeZone,
        edit: impl FnOnce(&mut EventDraft),
    ) -> (String, EventDraft) {
        let mut draft = draft_at(content, key, host);
        edit(&mut draft);
        let edited = edit::update(content, key, &draft, ALL, &stamp(host));
        let Ok(Edited::Content(content, None)) = edited else {
            panic!("{edited:?}");
        };
        (content, draft)
    }

    fn edit(
        content: &str,
        key: Option<i64>,
        edit: impl FnOnce(&mut EventDraft),
    ) -> (String, EventDraft) {
        edit_in(content, key, &berlin(), edit)
    }

    fn rename(draft: &mut EventDraft) {
        draft.title = "Renamed".to_owned();
    }

    fn move_by(draft: &mut EventDraft, days: i32, hours: i32) {
        let EventSpan::Timed { start, end, .. } = &mut draft.span else {
            panic!("not all day");
        };
        for time in [start, end] {
            time.date.day += days;
            time.hour += hours;
        }
    }

    fn set_rule(draft: &mut EventDraft, interval: i32, ends: RepeatEnd) {
        if let RepeatRule::Every {
            interval: old_interval,
            ends: old_ends,
            ..
        } = &mut draft.repeat
        {
            (*old_interval, *old_ends) = (interval, ends);
        }
    }

    const LAST: RepeatEnd = RepeatEnd::OnDate {
        last_day: CivilDate {
            year: 2026,
            month: 7,
            day: 7,
        },
    };

    type Edit = (&'static str, fn(&mut EventDraft));

    /// What changes the time or the rule. The first three are also for an event that does not repeat.
    const EDITS: [Edit; 5] = [
        ("day", |draft| move_by(draft, 1, 0)),
        ("clock", |draft| move_by(draft, 0, 1)),
        ("zone", |draft| {
            if let EventSpan::Timed { zone, .. } = &mut draft.span {
                *zone = Some("America/New_York".to_owned());
            }
        }),
        ("rule", |draft| set_rule(draft, 2, LAST)),
        ("last day", |draft| set_rule(draft, 1, LAST)),
    ];

    struct Kept {
        fitted: Fitted,
        /// The kept draft, saved as it is.
        saved: Event,
    }

    fn keep(base: &str, left: &str, now: &str, key: Option<i64>, typed: &EventDraft) -> Kept {
        let host = berlin();
        let versions = Versions {
            base: &read(base),
            edited: &read(base),
            left: &read(left),
            now: &read(now),
            content: now,
        };
        let fitted = fit(&versions, key, typed, &stamp(&host)).unwrap();
        let saved = edit::update(now, fitted.key, &fitted.draft, ALL, &stamp(&host));
        let Ok(Edited::Content(saved, None)) = saved else {
            panic!("{saved:?}");
        };
        Kept {
            fitted,
            saved: read(&saved),
        }
    }

    fn is_same(one: &Event, other: &str) -> bool {
        has_same_schedule(one, &read(other), &berlin())
    }

    /// The first one, a later one and, in the weekly series, a changed one.
    fn keys(content: &str) -> Vec<Option<i64>> {
        if read(content).repeats() {
            [0, 7, 21].map(|days| Some(FIRST + days * DAY)).to_vec()
        } else {
            vec![None]
        }
    }

    #[test]
    fn a_schedule_that_only_the_user_changed_is_kept() {
        for (base, edits) in [
            (weekly(), &EDITS[..]),
            (daily(), &EDITS[..]),
            (single(), &EDITS[..3]),
        ] {
            let (now, _) = edit(&base, keys(&base)[0], |draft| {
                draft.location = "Room 1".to_owned();
            });
            for key in keys(&base) {
                for (name, change) in edits {
                    let (left, typed) = edit(&base, key, change);
                    let kept = keep(&base, &left, &now, key, &typed);
                    assert!(is_same(&kept.saved, &left), "{name} {key:?}");
                    assert!(!kept.fitted.is_replaced, "{name}");
                    assert_eq!(
                        (kept.fitted.key, &kept.fitted.draft.span),
                        (key, &typed.span)
                    );
                    assert_eq!(kept.saved.location.as_deref(), Some("Room 1"));
                }
            }
        }
    }

    /// What another client can do to the schedule beside [`EDITS`].
    fn others(base: &str) -> Vec<String> {
        let host = berlin();
        let key = keys(base)[0];
        let edits = if key.is_some() {
            &EDITS[..]
        } else {
            &EDITS[..3]
        };
        let custom = "RRULE:FREQ=MONTHLY;BYDAY=2TU\r\nEND:VEVENT";
        let mut others: Vec<String> = edits
            .iter()
            .map(|(_, change)| edit(base, key, change).0)
            .collect();
        if key.is_some() {
            let second = FIRST + 7 * DAY;
            others.push(edit::exclude(base, second, &stamp(&host)).unwrap());
            let moved = "END:VEVENT\r\nBEGIN:VEVENT\r\nUID:1\r\n\
                RECURRENCE-ID;TZID=Europe/Berlin:20260608T100000\r\n\
                DTSTART;TZID=Europe/Berlin:20260608T120000\r\nEND:VEVENT\r\nEND:VCALENDAR";
            others.push(base.replace("END:VEVENT\r\nEND:VCALENDAR", moved));
            others.push(edit(base, key, |draft| draft.repeat = RepeatRule::Never).0);
            let start = base.find("RRULE").unwrap();
            let end = start + base[start..].find("\r\n").unwrap();
            others.push(format!(
                "{}RRULE:FREQ=MONTHLY;BYDAY=1MO{}",
                &base[..start],
                &base[end..]
            ));
            for line in ["RDATE:20260603T080000Z", "EXRULE:FREQ=MONTHLY"] {
                others.push(base.replacen("END:VEVENT", &format!("{line}\r\nEND:VEVENT"), 1));
            }
        } else {
            others.push(base.replacen("END:VEVENT", custom, 1));
        }
        others
    }

    #[test]
    fn a_schedule_that_only_the_other_client_changed_is_kept() {
        for base in [weekly(), daily(), single()] {
            for (index, now) in others(&base).iter().enumerate() {
                for key in keys(&base) {
                    let (left, typed) = edit(&base, key, rename);
                    let kept = keep(&base, &left, now, key, &typed);
                    assert!(is_same(&kept.saved, now), "{index} {key:?}");
                    assert!(!kept.fitted.is_replaced, "{index} {key:?}");
                    assert_eq!(kept.saved.title.as_deref(), Some("Renamed"));
                }
            }
        }
    }

    #[test]
    fn two_changed_schedules_are_not_put_together() {
        for (base, edits) in [
            (weekly(), &EDITS[..]),
            (daily(), &EDITS[..]),
            (single(), &EDITS[..3]),
        ] {
            for (index, now) in others(&base).iter().enumerate() {
                for key in keys(&base) {
                    for (place, (name, change)) in edits.iter().enumerate() {
                        let (left, typed) = edit(&base, key, change);
                        let kept = keep(&base, &left, now, key, &typed);
                        assert!(is_same(&kept.saved, now), "{index} {name} {key:?}");
                        // Both did the same, so nothing was lost.
                        let is_replaced = !is_same(&read(&left), now);
                        assert_eq!(
                            kept.fitted.is_replaced, is_replaced,
                            "{index} {name} {key:?}"
                        );
                        assert_eq!(is_replaced, place != index);
                    }
                }
            }
        }
    }

    #[test]
    fn a_series_that_the_web_app_moved_away_from_its_rule_is_kept() {
        // Its weekday and last day stay behind.
        let now = weekly().replace(
            "DTSTART;TZID=Europe/Berlin:20260601",
            "DTSTART;TZID=Europe/Berlin:20260604",
        );
        let now = now.replace(
            "DTEND;TZID=Europe/Berlin:20260601",
            "DTEND;TZID=Europe/Berlin:20260604",
        );
        let key = Some(FIRST + 7 * DAY);
        let (left, typed) = edit(&weekly(), key, |draft| move_by(draft, 1, 0));
        let kept = keep(&weekly(), &left, &now, key, &typed);
        assert!(is_same(&kept.saved, &now) && kept.fitted.is_replaced);
    }

    #[test]
    fn the_same_schedule_in_other_words_is_the_same() {
        let base = weekly();
        for (old, new) in [
            ("FREQ=WEEKLY;BYDAY=MO", "BYDAY=mo;INTERVAL=1;FREQ=WEEKLY"),
            ("UNTIL=20260727T215959Z", "UNTIL=20260727T215959Z;WKST=MO"),
            ("DTEND;TZID=Europe/Berlin:20260601T110000", "DURATION:PT1H"),
            (
                "EXDATE;TZID=Europe/Berlin:20260615T100000",
                "EXDATE:20260615T080000Z",
            ),
        ] {
            let now = base.replace(old, new);
            assert_ne!(now, base);
            assert!(is_same(&read(&base), &now), "{new}");
            let key = Some(FIRST);
            let (left, typed) = edit(&base, key, |draft| move_by(draft, 1, 0));
            assert!(is_same(&keep(&base, &left, &now, key, &typed).saved, &left));
        }
        let other = base.replace("FREQ=WEEKLY;", "FREQ=WEEKLY;BYHOUR=9;");
        assert!(!is_same(&read(&base), &other));
    }

    #[test]
    fn texts_are_those_of_the_occurrence_that_is_opened() {
        // Another client gives the opened occurrence its own title and place, but not another time.
        let base = daily();
        let own = "END:VEVENT\r\nBEGIN:VEVENT\r\nUID:1\r\nSUMMARY:Own\r\n\
            RECURRENCE-ID;TZID=Europe/Berlin:20260603T100000\r\nDTSTART;TZID=Europe/Berlin:20260603T100000\r\n\
            END:VEVENT\r\nEND:VCALENDAR";
        let now = base.replace("END:VEVENT\r\nEND:VCALENDAR", own);
        let key = Some(FIRST + 2 * DAY);
        let (left, typed) = edit(&base, key, |draft| draft.location = "Room 2".to_owned());
        let kept = keep(&base, &left, &now, key, &typed);
        assert_eq!(kept.fitted.key, Some(FIRST + DAY));
        assert_eq!(kept.fitted.draft.title, "Daily");
        assert_eq!(kept.fitted.draft.location, "Room 2");
        assert!(is_same(&kept.saved, &now) && !kept.fitted.is_replaced);
    }

    #[test]
    fn an_occurrence_that_was_changed_is_opened_only_if_there_is_no_other() {
        let base = daily().replace("COUNT=60", "COUNT=2");
        let own = |day: i32| {
            format!(
                "BEGIN:VEVENT\r\nUID:1\r\nRECURRENCE-ID;TZID=Europe/Berlin:2026060{day}T100000\r\n\
                 DTSTART;TZID=Europe/Berlin:2026060{day}T150000\r\nEND:VEVENT\r\n"
            )
        };
        let with = |own: &str| base.replace("END:VCALENDAR", &format!("{own}END:VCALENDAR"));
        let key = Some(FIRST);
        let (left, typed) = edit(&base, key, rename);
        let kept = keep(&base, &left, &with(&own(1)), key, &typed);
        assert_eq!(kept.fitted.key, Some(FIRST + DAY));
        let now = with(&(own(1) + &own(2)));
        let kept = keep(&base, &left, &now, key, &typed);
        assert_eq!(kept.fitted.key, key);
        assert_eq!(kept.fitted.draft.span, draft_at(&now, key, &berlin()).span);
        assert!(is_same(&kept.saved, &now));

        // Nothing is left of this one.
        let host = berlin();
        let now = edit::exclude(&base, FIRST, &stamp(&host)).unwrap();
        let now = edit::exclude(&now, FIRST + DAY, &stamp(&host)).unwrap();
        let versions = Versions {
            base: &read(&base),
            edited: &read(&base),
            left: &read(&left),
            now: &read(&now),
            content: &now,
        };
        assert_eq!(fit(&versions, key, &typed, &stamp(&host)), None);
    }

    /// Edits that were put together or build on each other have a draft that begins with a later version.
    #[test]
    fn a_series_that_was_moved_twice_is_never_in_a_third_place() {
        let now = edit(&weekly(), Some(FIRST), rename).0;
        for days in [0, 7, 21] {
            let key = FIRST + days * DAY;
            let (once, _) = edit(&weekly(), Some(key), |draft| move_by(draft, 1, 0));
            let (left, typed) = edit(&once, Some(key + DAY), |draft| move_by(draft, 1, 1));
            let kept = keep(&weekly(), &left, &now, Some(key), &typed);
            let has_left = is_same(&kept.saved, &left);
            assert!(has_left || is_same(&kept.saved, &now));
            assert_eq!(kept.fitted.is_replaced, !has_left);

            // Only the first of two changes was saved.
            let kept = keep(&once, &left, &once, Some(key + DAY), &typed);
            assert!(is_same(&kept.saved, &left) && !kept.fitted.is_replaced);
        }
        // The first edit moved it, and the second has only a new title.
        let (once, _) = edit(&weekly(), Some(FIRST), |draft| move_by(draft, 1, 0));
        let (left, typed) = edit(&once, Some(FIRST + DAY), rename);
        let versions = Versions {
            base: &read(&weekly()),
            edited: &read(&once),
            left: &read(&left),
            now: &read(&now),
            content: &now,
        };
        let host = berlin();
        let fitted = fit(&versions, Some(FIRST + DAY), &typed, &stamp(&host)).unwrap();
        assert!(fitted.is_replaced);
    }

    #[test]
    fn a_time_without_a_zone_stays_when_the_device_travels() {
        let base = daily().replace(";TZID=Europe/Berlin", "");
        // The same clock time everywhere, as if it were in UTC.
        let key = Some(FIRST + 2 * HOUR + 2 * DAY);
        let (left, typed) = edit(&base, key, |draft| move_by(draft, 1, 0));
        let (now, _) = edit(&base, key, |draft| draft.location = "Room 1".to_owned());
        let host = TimeZone::get("America/New_York").unwrap();
        let versions = Versions {
            base: &read(&base),
            edited: &read(&base),
            left: &read(&left),
            now: &read(&now),
            content: &now,
        };
        let fitted = fit(&versions, key, &typed, &stamp(&host)).unwrap();
        assert_eq!((fitted.key, fitted.is_replaced), (key, false));
        assert_eq!(fitted.draft.span, typed.span);
    }

    fn all_times(content: &str) -> Vec<(i64, i64)> {
        let host = berlin();
        let event = read(content);
        let shown = event.shown_in(&(FIRST - 30 * DAY..FIRST + 500 * DAY), &host);
        let mut times: Vec<_> = shown.iter().map(|shown| (shown.start, shown.end)).collect();
        times.sort_unstable();
        times
    }

    #[test]
    fn a_new_event_takes_place_when_the_user_left_the_old_one() {
        let host = berlin();
        let plain = item(
            "SUMMARY:Plain\nDTSTARTZ=20260601T100000\nDTENDZ=20260601T110000\n\
             RRULE:FREQ=WEEKLY;BYDAY=MO;UNTIL=20260727T215959Z",
        );
        let custom = plain.replace("BYDAY=MO", "BYDAY=MO;BYMONTH=6");
        let third = Some(FIRST + 14 * DAY);
        let later: fn(&mut EventDraft) = |draft| move_by(draft, 1, 1);
        let hour_later: fn(&mut EventDraft) = |draft| move_by(draft, 0, 1);
        for (base, key, is_incomplete) in [
            (plain, third, false),
            (
                daily().replace("COUNT=60", "COUNT=10"),
                Some(FIRST + 2 * DAY),
                false,
            ),
            (single(), None, false),
            // It cannot say which days were deleted or changed.
            (weekly(), Some(FIRST + 7 * DAY), true),
            // The editor cannot make this rule.
            (custom, Some(FIRST), true),
        ] {
            let is_custom = base.contains("BYMONTH");
            // Such a rule names its days.
            let later = if is_custom { hour_later } else { later };
            for change in [later, rename] {
                let (left, typed) = edit(&base, key, change);
                let (draft, says_so) = as_new(&read(&left), &typed, &host);
                assert_eq!(says_so, is_incomplete);
                assert_eq!(draft.title, typed.title);
                let made = edit::create(&draft, &stamp(&host)).unwrap();
                if is_custom {
                    assert_eq!(draft.repeat, RepeatRule::Never);
                    assert_eq!(all_times(&made)[0], all_times(&left)[0]);
                } else {
                    assert!(has_same_times(&read(&made), &read(&left), &host));
                }
                if !is_incomplete {
                    assert_eq!(all_times(&made), all_times(&left));
                }
            }
        }
    }

    #[test]
    fn one_occurrence_has_what_the_user_changed_and_the_rest_as_it_is_now() {
        let host = berlin();
        let base = daily();
        let key = Some(FIRST + 2 * DAY);
        let mut typed = draft_at(&base, key, &host);
        typed.title = "Mine".to_owned();
        if let EventSpan::Timed { end, .. } = &mut typed.span {
            end.hour = 13;
        }
        // The other client ends later, has another rule and a place.
        let now = base.replace(
            "DTEND;TZID=Europe/Berlin:20260601T110000",
            "DTEND;TZID=Europe/Berlin:20260601T113000",
        );
        let now = now.replace("COUNT=60", "COUNT=30\r\nLOCATION:Room 1");
        let fitted = fit_one(Some(&read(&base)), &read(&now), key, &typed, &host).unwrap();
        let current = draft_at(&now, key, &host);
        assert_eq!(
            (fitted.title.as_str(), fitted.location.as_str()),
            ("Mine", "Room 1")
        );
        assert_eq!(fitted.repeat, current.repeat);
        // The end is the user's.
        assert_eq!(fitted.span, typed.span);
        // With only a title, the time is the other client's.
        let renamed = EventDraft {
            title: "Mine".to_owned(),
            ..draft_at(&base, key, &host)
        };
        let fitted = fit_one(Some(&read(&base)), &read(&now), key, &renamed, &host).unwrap();
        assert_eq!(fitted.span, current.span);
        // It is gone.
        let now = edit::exclude(&base, FIRST + 2 * DAY, &stamp(&host)).unwrap();
        assert_eq!(
            fit_one(Some(&read(&base)), &read(&now), key, &typed, &host),
            None
        );
    }
}

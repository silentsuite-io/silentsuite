//! Cut on the original occurrence slot. Both results are prepared before the
//! queue is touched, so a failed edit can never leave only the earlier half.
use super::*;
use crate::recurrence::{
    occurrence_wall_clock, occurrences_before, until_date_before, until_time_before,
};

fn unsafe_split() -> CoreError {
    unsupported("splitting this series could change or hide an appointment")
}

fn change_limit(raw: &str, limit: &str) -> String {
    let mut parts: Vec<_> = raw
        .split(';')
        .filter(|part| {
            !part.split_once('=').is_some_and(|(key, _)| {
                key.eq_ignore_ascii_case("COUNT") || key.eq_ignore_ascii_case("UNTIL")
            })
        })
        .collect();
    parts.push(limit);
    format!("RRULE:{}", parts.join(";"))
}

fn remaining(rule: &mut RepeatRule, used: usize) -> Result<Option<i32>> {
    let (RepeatRule::Every { ends, .. } | RepeatRule::Pattern { ends, .. }) = rule else {
        return Err(unsafe_split());
    };
    if let RepeatEnd::AfterCount { count } = ends {
        *count = count
            .checked_sub(i32::try_from(used).map_err(|_| unsafe_split())?)
            .filter(|n| *n > 0)
            .ok_or_else(unsafe_split)?;
        return Ok(Some(*count));
    }
    Ok(None)
}

pub(super) struct Cut {
    pub earlier: String,
    later: Document,
    used: usize,
}

/// Exclusions count against COUNT, even when they are invisible. Overrides
/// follow RECURRENCE-ID, never the displayed start of the replacement.
pub(super) fn cut(event: &Event, mut earlier: Document, key: i64, stamp: &Stamp) -> Result<Cut> {
    let host = stamp.host;
    let series = event.series(host).ok_or_else(unsafe_split)?;
    let shown = event
        .occurrence(Some(key), host)
        .ok_or(CoreError::NotFound)?;
    if !shown.can_move()
        || !event.fewer_dates.is_empty()
        || !earlier.splittable()
        || !earlier.main().can_replace_value("RRULE")
        || event
            .zone()
            .is_some_and(|zone| resolve_time_zone(zone).is_none())
    {
        return Err(unsafe_split());
    }
    let at = if series.zone.is_none() {
        wall_time_to_instant(host, key)
    } else {
        key
    };
    // A rewritten limit must not silently override another limit.
    let mut keys = std::collections::BTreeSet::new();
    for part in series.rule.split(';') {
        let (name, value) = part.split_once('=').ok_or_else(unsafe_split)?;
        if value.is_empty() || !keys.insert(name.to_ascii_uppercase()) {
            return Err(unsafe_split());
        }
    }
    if keys.contains("COUNT") && keys.contains("UNTIL") {
        return Err(unsafe_split());
    }
    let wall = occurrence_wall_clock(&series, at).ok_or_else(unsafe_split)?;
    let used = occurrences_before(&series, at);
    // The first slot has no earlier series. The editor offers All for it.
    if used == 0 {
        return Err(unsafe_split());
    }
    let until = if event.all_day {
        until_date_before(at, host, series.zone)
    } else {
        until_time_before(at, host, series.zone, Some(&wall))
    };
    let mut later = earlier.clone();
    let mut generated = event.clone();
    generated.more_dates.clear();
    let mut rule = generated.repeat_rule(host);
    let count = remaining(&mut rule, used)?;
    let form = Form::of(event);
    let mut slots = std::collections::BTreeSet::new();
    let master_uid = earlier
        .main()
        .property("UID")
        .ok_or_else(unsafe_split)?
        .value
        .to_owned();
    for changed in &event.overrides {
        let when = changed.replaces.as_ref().ok_or_else(unsafe_split)?;
        let instant = when.instant(event.zone(), host).ok_or_else(unsafe_split)?;
        if when.is_date() != event.all_day
            || !slots.insert(instant)
            || when
                .zone
                .as_deref()
                .is_some_and(|zone| resolve_time_zone(zone).is_none())
        {
            return Err(unsafe_split());
        }
    }
    for (future, doc) in [(false, &mut earlier), (true, &mut later)] {
        let mut valid = true;
        let mut seen = 0;
        doc.retain_overrides(|block| {
            seen += 1;
            let Some(slot) = replaced_key(event, block, host) else {
                valid = false;
                return true;
            };
            if block.property("UID").is_none_or(|p| p.value != master_uid)
                || block
                    .property("RECURRENCE-ID")
                    .is_some_and(|p| p.parameter("RANGE").is_some())
                || block.property("ATTENDEE").is_some()
                || block.property("RRULE").is_some()
            {
                valid = false;
            }
            if future {
                block.set_text("UID", stamp.uid);
            }
            (slot >= key) == future
        });
        if !valid || seen != slots.len() {
            return Err(unsafe_split());
        }
        let main = doc.main_mut();
        main.retain_dates(|property, value| {
            let when = When::read(value, property);
            if when.is_date() != event.all_day
                || when.value != value
                || when
                    .zone
                    .as_deref()
                    .is_some_and(|zone| resolve_time_zone(zone).is_none())
            {
                return None;
            }
            let instant = when.instant(event.zone(), host)?;
            Some((instant >= at) == future)
        })
        .ok_or_else(unsafe_split)?;
        set_stamp(main, "LAST-MODIFIED", stamp.now);
    }
    earlier.main_mut().set(
        "RRULE",
        change_limit(series.rule, &format!("UNTIL={until}")),
    );
    let main = later.main_mut();
    main.set_text("UID", stamp.uid);
    set_stamp(main, "CREATED", stamp.now);
    set_stamp(main, "DTSTAMP", stamp.now);
    if let Some(count) = count {
        main.set(
            "RRULE",
            change_limit(series.rule, &format!("COUNT={count}")),
        );
    }
    let start = form.civil(key);
    // A gap would silently change every later start if we copied its resolved time.
    if !event.all_day && time_text(start) != wall {
        return Err(unsafe_split());
    }
    main.set("DTSTART", form.line("DTSTART", &[start]));
    if event.end.is_some() {
        let end = if event.all_day {
            let (first, last) = event.first_times(host);
            start + last - first
        } else {
            form.civil(event.key(event.end_from(at, host), host))
        };
        main.set("DTEND", form.line("DTEND", &[end]));
        // A wall clock in the second pass of a repeated hour reads back
        // in the first pass. Do not shorten every later occurrence.
        if !event.all_day {
            let stored = Event::read_component(main).ok_or_else(unsafe_split)?;
            let expected = event.end_from(at, host);
            if expected < at || stored.end_from(at, host) != expected {
                return Err(unsafe_split());
            }
        }
    }
    Ok(Cut {
        earlier: checked_series(earlier, host)?,
        later,
        used,
    })
}

impl Cut {
    pub(super) fn edit(
        self,
        before: &EventDraft,
        draft: &EventDraft,
        stamp: &Stamp,
    ) -> Result<Edited> {
        let event = Event::read(&self.later.write()).ok_or_else(unsafe_split)?;
        let mut next = draft.clone();
        let mut original = before.clone();
        if original.repeat == RepeatRule::Custom {
            // Extra dates can be partitioned, but the client cannot shift
            // them or rewrite their schedule without an explicit editor.
            if next.repeat != original.repeat || next.span != original.span {
                return Err(unsafe_split());
            }
            original.repeat = event.repeat_rule(stamp.host);
            next.repeat = original.repeat.clone();
        } else {
            remaining(&mut original.repeat, self.used)?;
        }
        if next.repeat == before.repeat {
            next.repeat = original.repeat.clone();
        }
        // Never hide a later exception under a changed schedule.
        if (!event.overrides.is_empty() || !event.excluded.is_empty())
            && (next.repeat != original.repeat || next.span != original.span)
        {
            return Err(unsafe_split());
        }
        match update_all(&event, self.later, &original, &next, stamp, false)? {
            Edited::Content(content, None) => Ok(Edited::Content(self.earlier, Some(content))),
            Edited::Refused(reason) => Ok(Edited::Refused(reason)),
            _ => Err(unsafe_split()),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::super::tests::{change, item, shown, times_of, weekly};
    use super::*;

    #[test]
    fn both_series_limits_match_the_web() {
        let data = include_str!("../../../../../packages/core/fixtures/series-split.json");
        type Case<'a> = (&'a str, &'a str, i32, &'a str, &'a str);
        for (start, rule, day, until, remaining) in serde_json::from_str::<Vec<Case>>(data).unwrap()
        {
            let original = item(&format!("SUMMARY:Earlier\n{start}\nRRULE:{rule}"));
            let edit = change(&original, day, EditScope::ThisAndFuture, |draft| {
                draft.title = "Later".into();
            });
            let Edited::Content(old, Some(new)) = edit.unwrap() else {
                panic!("no split")
            };
            assert!(old.contains(&format!("UNTIL={until}")));
            assert!(new.contains(&format!("RRULE:{remaining}")));
            assert!(old.contains("UID:1\r\n"));
            assert!(new.contains("UID:new\r\n"));
            assert!(old.contains("SUMMARY:Earlier"));
            assert!(new.contains("SUMMARY:Later"));
            let mut days = times_of(&old);
            days.extend(times_of(&new));
            assert_eq!(days, times_of(&original));
        }
    }

    #[test]
    fn exceptions_follow_the_original_slot_and_still_count() {
        let original = weekly("FREQ=DAILY;COUNT=7\nEXDATE;TZID=Europe/Berlin:20260602T100000,20260606T100000\nEND:VEVENT\nBEGIN:VEVENT\nUID:1\nRECURRENCE-ID;TZID=Europe/Berlin:20260605T100000\nDTSTART;TZID=Europe/Berlin:20260603T140000\nSUMMARY:Moved");
        let Edited::Content(old, Some(new)) = change(&original, 4, EditScope::ThisAndFuture, |d| {
            d.title = "Later".into()
        })
        .unwrap() else {
            panic!("no split")
        };
        assert_eq!(times_of(&old), [(1, 10), (3, 10)]);
        assert_eq!(times_of(&new), [(3, 14), (4, 10), (7, 10)]);
        assert_eq!(new.matches("UID:new\r\n").count(), 2);
        assert!(new.contains("COUNT=4"));
        assert!(!old.contains("SUMMARY:Moved"));
        let cut = shown(&original)
            .into_iter()
            .find(|((day, _), ..)| *day == 4)
            .unwrap()
            .1
            .unwrap();
        let truncated = super::super::tests::stamped(|s| truncate(&original, cut, s)).unwrap();
        assert_eq!(truncated, old);
    }

    #[test]
    fn retained_dates_keep_their_own_timezone_and_side() {
        let original =
            weekly("FREQ=DAILY;COUNT=7\nRDATE;TZID=Europe/London:20260602T110000,20260609T110000");
        let Edited::Content(old, Some(new)) = change(&original, 4, EditScope::ThisAndFuture, |d| {
            d.title = "Later".into()
        })
        .unwrap() else {
            panic!("no split")
        };
        assert!(old.contains("RDATE;TZID=Europe/London:20260602T110000\r\n"));
        assert!(new.contains("RDATE;TZID=Europe/London:20260609T110000\r\n"));
        assert!(!old.contains("20260609T110000"));
        assert!(!new.contains("20260602T110000"));
    }

    #[test]
    fn refuses_hidden_or_ambiguous_series_and_the_first_slot() {
        let scope = EditScope::ThisAndFuture;
        let plain = weekly("FREQ=DAILY;COUNT=3");
        assert!(change(&plain, 1, scope, |_| {}).is_err());
        for extra in [
            "ATTENDEE:mailto:a@example.org",
            "EXRULE:FREQ=MONTHLY",
            "RDATE;VALUE=PERIOD:20260610T080000Z/PT1H",
            "RRULE:FREQ=DAILY",
            "EXDATE:broken",
        ] {
            let series = weekly(&format!("FREQ=DAILY;COUNT=3\n{extra}"));
            assert!(change(&series, 2, scope, |_| {}).is_err(), "{extra}");
        }
    }

    #[test]
    fn ambiguous_limits_and_empty_earlier_series_offer_no_split() {
        for rule in [
            "FREQ=DAILY;COUNT=3;UNTIL=20260604T100000Z",
            "FREQ=DAILY;UNTIL=20260604T100000Z;COUNT=3",
            "FREQ=DAILY;COUNT=4;COUNT=3",
            "FREQ=DAILY;COUNT=3\nEXDATE;TZID=Europe/Berlin:20260601T100000",
        ] {
            let original = weekly(rule);
            assert!(change(&original, 2, EditScope::ThisAndFuture, |_| {}).is_err());
        }
    }

    #[test]
    fn a_repeated_end_hour_must_not_shorten_the_later_series() {
        super::super::tests::stamped(|stamp| {
            let host = stamp.host;
            for (start, end, frequency, safe) in [
                ("20261017T220000", "20261018T030000", "WEEKLY", false),
                ("20261024T023000", "20261024T030000", "DAILY", false),
                ("20261010T220000", "20261011T030000", "WEEKLY", true),
            ] {
                let original = item(&format!(
                    "SUMMARY:Clock\nDTSTART;TZID=Europe/Berlin:{start}\nDTEND;TZID=Europe/Berlin:{end}\nRRULE:FREQ={frequency};COUNT=4"
                ));
                let event = Event::read(&original).unwrap();
                let first = event.start_at(host);
                let series = event.series(host).unwrap();
                let key = crate::recurrence::expand(&series, first, first + 20 * DAY_MS, &[])[1];
                let shown = event.occurrence(Some(key), host).unwrap();
                assert_eq!(shown.future_changes(&original, host).is_some(), safe);
                let mut draft = shown.draft("home", host);
                draft.title = "Renamed".into();
                let scope = EditScope::ThisAndFuture;
                let result = update(&original, Some(key), &draft, scope, stamp);
                if safe {
                    assert!(matches!(result, Ok(Edited::Content(_, Some(_)))));
                } else {
                    assert!(matches!(result, Err(CoreError::Unsupported { .. })));
                }
            }
        });
    }
}

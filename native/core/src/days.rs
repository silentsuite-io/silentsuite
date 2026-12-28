//! Days as the apps show them, and the conversions between their plain values and `jiff`.

use jiff::civil::{Date, DateTime};
use jiff::tz::TimeZone;
use jiff::Span;

use crate::types::*;
use crate::zones::resolve_time_zone;
use crate::Result;

/// The most days one call can ask for: a year and the days around it in a grid.
const MAX_DAYS: i32 = 400;

/// The first and the last day of `day_count` days.
pub(crate) fn range(first_day: CivilDate, day_count: i32) -> Result<(Date, Date)> {
    if !(1..=MAX_DAYS).contains(&day_count) {
        return Err(invalid("day_count is out of range"));
    }
    let first = date(first_day)?;
    Ok((first, add_days(first, i64::from(day_count) - 1)?))
}

/// Puts each occurrence on every day it touches.
pub(crate) fn arrange(
    first: Date,
    day_count: i32,
    mut shown: Vec<Occurrence>,
) -> Result<Vec<DayEvents>> {
    shown.sort_by_key(|occurrence| (sort_key(&occurrence.span), occurrence.title.clone()));
    (0..i64::from(day_count))
        .map(|offset| {
            let day = civil(add_days(first, offset)?);
            Ok(DayEvents {
                date: day,
                occurrences: shown
                    .iter()
                    .filter(|occurrence| covers(&occurrence.span, day))
                    .cloned()
                    .collect(),
            })
        })
        .collect()
}

pub(crate) fn covers(span: &EventSpan, day: CivilDate) -> bool {
    match span {
        EventSpan::AllDay {
            first_day,
            last_day,
        } => (*first_day..=*last_day).contains(&day),
        EventSpan::Timed { start, end, .. } => {
            let midnight = CivilDateTime {
                date: day,
                hour: 0,
                minute: 0,
                second: 0,
            };
            start.date == day || (start.date < day && *end > midnight)
        }
    }
}

pub(crate) fn single_day_block(span: &EventSpan) -> bool {
    matches!(span, EventSpan::Timed { start, end, .. } if start.date == end.date && end > start)
}

pub(crate) fn sort_key(span: &EventSpan) -> (bool, CivilDateTime) {
    match span {
        EventSpan::AllDay { first_day, .. } => (
            false,
            CivilDateTime {
                date: *first_day,
                hour: 0,
                minute: 0,
                second: 0,
            },
        ),
        EventSpan::Timed { start, .. } => (true, *start),
    }
}

pub(crate) fn days_between(from: Date, to: Date) -> i64 {
    to.duration_since(from).as_hours() / 24
}

pub(crate) fn add_days(day: Date, days: i64) -> Result<Date> {
    Span::new()
        .try_days(days)
        .and_then(|span| day.checked_add(span))
        .map_err(|_| invalid("the date is out of range"))
}

pub(crate) fn date(value: CivilDate) -> Result<Date> {
    let day = || {
        Date::new(
            value.year.try_into().ok()?,
            value.month.try_into().ok()?,
            value.day.try_into().ok()?,
        )
        .ok()
    };
    day().ok_or_else(|| invalid("not a date"))
}

pub(crate) fn date_time(value: CivilDateTime) -> Result<DateTime> {
    let part = |number: i32| i8::try_from(number).map_err(|_| invalid("not a time"));
    let day = date(value.date)?;
    DateTime::new(
        day.year(),
        day.month(),
        day.day(),
        part(value.hour)?,
        part(value.minute)?,
        part(value.second)?,
        0,
    )
    .map_err(|_| invalid("not a time"))
}

pub(crate) fn civil(day: Date) -> CivilDate {
    CivilDate {
        year: day.year().into(),
        month: day.month().into(),
        day: day.day().into(),
    }
}

pub(crate) fn civil_time(time: DateTime) -> CivilDateTime {
    CivilDateTime {
        date: civil(time.date()),
        hour: time.hour().into(),
        minute: time.minute().into(),
        second: time.second().into(),
    }
}

pub(crate) fn time_zone(name: &str) -> Result<TimeZone> {
    TimeZone::get(name).map_err(|_| invalid("unknown time zone"))
}

pub(crate) fn invalid(detail: &str) -> CoreError {
    CoreError::InvalidInput {
        detail: detail.to_owned(),
    }
}

/// Moving one named weekday keeps its neighbours in their original slots.
/// Do not change their order or combine two dates under one exception key.
#[derive(Clone, Copy)]
pub(crate) struct DayShift {
    days: i64,
    only: Option<i64>,
}

impl DayShift {
    pub(crate) fn at(self, day: Date) -> i64 {
        let weekday = i64::from(day.weekday().to_monday_zero_offset());
        if self.only.is_some_and(|from| from != weekday) {
            0
        } else {
            self.days
        }
    }

    // A leftover exception can otherwise hide an occurrence newly
    // scheduled on this weekday, even if the old rule did not use it.
    pub(crate) fn collides(self, day: Date) -> bool {
        let weekday = i64::from(day.weekday().to_monday_zero_offset());
        self.only.is_some_and(|from| from + self.days == weekday)
    }

    pub(crate) fn selective(self) -> bool {
        self.only.is_some()
    }
}

pub(crate) fn move_rule(
    before: &RepeatRule,
    after: &RepeatRule,
    days: i64,
    opened: Date,
    first: Date,
) -> Result<Option<(RepeatRule, DayShift)>> {
    let mut shift = DayShift { days, only: None };
    let mut rule = after.clone();
    let RepeatRule::Every { weekdays, ends, .. } = &mut rule else {
        return Ok((*after == RepeatRule::Never || days == 0).then_some((rule, shift)));
    };
    let RepeatRule::Every {
        weekdays: old_weekdays,
        ends: old_ends,
        ..
    } = before
    else {
        return Ok(Some((rule, shift)));
    };
    if *weekdays == *old_weekdays && days % 7 != 0 {
        match weekdays.as_mut_slice() {
            [] => {}
            [only] => *only = move_weekday(*only, days),
            _ => {
                let from = i64::from(opened.weekday().to_monday_zero_offset());
                let to = from + days;
                // DTSTART counts even if BYDAY omits it. Moving a weekday
                // past such a start can add or remove a slot under COUNT.
                let anchor = i64::from(first.weekday().to_monday_zero_offset());
                if before != after
                    || !(0..7).contains(&to)
                    || !old_weekdays.iter().any(|day| *day as i64 == anchor)
                {
                    return Ok(None);
                }
                let mut changed = false;
                for day in weekdays {
                    let index = *day as i64;
                    if index == from && !changed {
                        *day = move_weekday(*day, days);
                        changed = true;
                    } else if (from.min(to)..=from.max(to)).contains(&index) {
                        return Ok(None);
                    }
                }
                if !changed {
                    return Ok(None);
                }
                shift.only = Some(from);
            }
        }
    }
    if *ends == *old_ends {
        if let RepeatEnd::OnDate { last_day } = ends {
            let last = date(*last_day)?;
            let distance = if let Some(from) = shift.only {
                // Keep the same final week. Include the moved day exactly when
                // the old cutoff included it.
                let end = i64::from(last.weekday().to_monday_zero_offset());
                if end >= from {
                    (from + days - end).max(0)
                } else {
                    (from + days - end - 1).min(0)
                }
            } else {
                days
            };
            *last_day = civil(add_days(last, distance)?);
        }
    }
    Ok(Some((rule, shift)))
}

fn move_weekday(weekday: Weekday, days: i64) -> Weekday {
    const ALL: [Weekday; 7] = [
        Weekday::Monday,
        Weekday::Tuesday,
        Weekday::Wednesday,
        Weekday::Thursday,
        Weekday::Friday,
        Weekday::Saturday,
        Weekday::Sunday,
    ];
    let index = (weekday as i64 + days).rem_euclid(7);
    ALL[usize::try_from(index).unwrap_or_default()]
}

/// Whether an event can be saved like this.
pub(crate) fn check(draft: &EventDraft) -> Result<()> {
    check_fields(draft)?;
    check_zone(&draft.span)
}

pub(crate) fn check_zone(span: &EventSpan) -> Result<()> {
    if let EventSpan::Timed {
        zone: Some(zone), ..
    } = span
    {
        resolve_time_zone(zone).ok_or_else(|| invalid("unknown time zone"))?;
    }
    Ok(())
}

pub(crate) fn check_fields(draft: &EventDraft) -> Result<()> {
    match &draft.span {
        EventSpan::AllDay {
            first_day,
            last_day,
        } => {
            if date(*last_day)? < date(*first_day)? {
                return Err(invalid("the event ends before it starts"));
            }
        }
        EventSpan::Timed { start, end, .. } => {
            let (start, end) = (date_time(*start)?, date_time(*end)?);
            if end < start {
                return Err(invalid("the event ends before it starts"));
            }
        }
    }
    if let RepeatRule::Every { interval, ends, .. } | RepeatRule::Pattern { interval, ends, .. } =
        &draft.repeat
    {
        if !(1..=999).contains(interval) {
            return Err(invalid("the repeat interval must be 1 to 999"));
        }
        match ends {
            RepeatEnd::AfterCount { count } if *count < 1 => {
                return Err(invalid("the repeat count must be at least 1"));
            }
            RepeatEnd::OnDate { last_day } => {
                date(*last_day)?;
            }
            _ => {}
        }
    }
    Ok(())
}

//! Days as the apps show them, and the conversions between their plain values and `jiff`.

use jiff::civil::{Date, DateTime};
use jiff::tz::TimeZone;
use jiff::Span;

use crate::types::*;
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

fn covers(span: &EventSpan, day: CivilDate) -> bool {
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

fn sort_key(span: &EventSpan) -> (bool, CivilDateTime) {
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

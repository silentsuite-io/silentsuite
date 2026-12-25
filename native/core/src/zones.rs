//! Wall clock and instant conversion, with the same results as
//! `packages/core/src/utils/zoned-time.ts`.
//!
//! Instants are milliseconds since 1970 in UTC. "Civil" values are wall clock fields written as if
//! they were UTC, also in milliseconds, so that calendar arithmetic needs no time zone.

use std::collections::HashMap;
use std::sync::LazyLock;

use jiff::tz::{Offset, TimeZone, TimeZoneDatabase};
use jiff::Timestamp;

pub(crate) const DAY_MS: i64 = 86_400_000;
/// The largest date a JavaScript `Date` can hold.
pub(crate) const MAX_MS: i64 = 8_640_000_000_000_000;

/// Read from the web app's own table, so there is one copy of it.
static WINDOWS_TO_IANA: LazyLock<HashMap<&str, &str>> = LazyLock::new(|| {
    include_str!("../../../packages/core/src/utils/windows-zones.ts")
        .lines()
        .filter_map(|line| {
            line.trim()
                .strip_prefix('"')?
                .strip_suffix("\",")?
                .split_once("\": \"")
        })
        .collect()
});

/// A TZID parameter without its quotes.
pub(crate) fn decode_time_zone(value: &str) -> &str {
    value
        .strip_prefix('"')
        .and_then(|rest| rest.strip_suffix('"'))
        .unwrap_or(value)
}

/// The zone a TZID means: an IANA name, a Windows name or a fixed offset such as `+02:00`. `None`
/// means the label is not recognised.
pub(crate) fn resolve_time_zone(value: &str) -> Option<TimeZone> {
    let decoded = decode_time_zone(value);
    let name = WINDOWS_TO_IANA.get(decoded).copied().unwrap_or(decoded);
    if name.starts_with(['+', '-']) {
        return fixed_offset(name);
    }
    // The system's zone folder also holds files that are not zone names.
    let lower = name.to_ascii_lowercase();
    let is_name = name.starts_with(|c: char| c.is_ascii_alphabetic())
        && name
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || "_+-/".contains(c))
        && !["posix/", "right/"].iter().any(|p| lower.starts_with(p))
        && !["posixrules", "localtime", "factory", "etc/unknown"].contains(&lower.as_str());
    if !is_name {
        return None;
    }
    // Some systems leave out older names such as US/Pacific, which calendars still use.
    TimeZone::get(name)
        .or_else(|_| TimeZoneDatabase::bundled().get(name))
        .ok()
}

/// `+hh`, `+hhmm` or `+hh:mm`.
fn fixed_offset(name: &str) -> Option<TimeZone> {
    let digits = &name.as_bytes()[1..];
    let digits: Vec<i32> = match digits {
        [_, _] | [_, _, _, _] => digits.to_vec(),
        [a, b, b':', c, d] => vec![*a, *b, *c, *d],
        _ => return None,
    }
    .into_iter()
    .map(|digit| digit.is_ascii_digit().then(|| i32::from(digit - b'0')))
    .collect::<Option<_>>()?;
    let hours = digits[0] * 10 + digits[1];
    let minutes = digits.get(2..4).map_or(0, |m| m[0] * 10 + m[1]);
    if hours > 23 || minutes > 59 {
        return None;
    }
    let seconds = (hours * 60 + minutes) * 60;
    let seconds = if name.starts_with('-') {
        -seconds
    } else {
        seconds
    };
    Offset::from_seconds(seconds).ok().map(TimeZone::fixed)
}

fn offset_ms(zone: &TimeZone, instant: i64) -> i64 {
    // Outside the years the time zone library knows, the nearest offset it knows applies.
    let instant = instant.clamp(
        Timestamp::MIN.as_millisecond(),
        Timestamp::MAX.as_millisecond(),
    );
    Timestamp::from_millisecond(instant).map_or(0, |instant| {
        i64::from(zone.to_offset(instant).seconds()) * 1000
    })
}

/// The wall clock of `instant` in `zone`.
pub(crate) fn wall_time_in_zone(zone: &TimeZone, instant: i64) -> i64 {
    instant + offset_ms(zone, instant)
}

/// The instant of a wall clock time in `zone`. As RFC 5545 section 3.3.5 says, a repeated local
/// time means its first occurrence, and a skipped one uses the offset from before the gap.
pub(crate) fn wall_time_to_instant(zone: &TimeZone, wall: i64) -> i64 {
    let before = offset_ms(zone, wall - DAY_MS);
    let after = offset_ms(zone, wall + DAY_MS);
    [before, after]
        .into_iter()
        .map(|offset| wall - offset)
        .filter(|instant| wall_time_in_zone(zone, *instant) == wall)
        .min()
        .unwrap_or(wall - before)
}

/// The fields of a civil value. `month` counts from 0 as in the web app, `weekday` from Sunday.
#[derive(Clone, Copy)]
pub(crate) struct Fields {
    pub(crate) year: i64,
    pub(crate) month: i64,
    pub(crate) day: i64,
    pub(crate) weekday: i64,
    /// Milliseconds since midnight.
    pub(crate) time: i64,
}

pub(crate) fn fields(civil: i64) -> Fields {
    let days = civil.div_euclid(DAY_MS);
    // Counting years from March puts the leap day last. An era is 400 years.
    let shifted = days + 719_468;
    let era = shifted.div_euclid(146_097);
    let day_of_era = shifted.rem_euclid(146_097);
    let year_of_era =
        (day_of_era - day_of_era / 1460 + day_of_era / 36_524 - day_of_era / 146_096) / 365;
    let day_of_year = day_of_era - (365 * year_of_era + year_of_era / 4 - year_of_era / 100);
    let from_march = (5 * day_of_year + 2) / 153;
    let month = (from_march + 2) % 12;
    Fields {
        year: year_of_era + era * 400 + i64::from(month < 2),
        month,
        day: day_of_year - (153 * from_march + 2) / 5 + 1,
        weekday: (days + 4).rem_euclid(7),
        time: civil.rem_euclid(DAY_MS),
    }
}

/// Midnight of a date. A month or day out of range rolls over, as with `Date.UTC`: day 0 is the
/// last day of the month before. `None` is a date JavaScript cannot hold.
pub(crate) fn civil_at(year: i64, month: i64, day: i64) -> Option<i64> {
    // Far outside what a date can hold, and small enough that nothing below overflows.
    const LIMIT: i64 = 100_000_000;
    if [year, month, day].iter().any(|part| part.abs() > LIMIT) {
        return None;
    }
    let year = year + month.div_euclid(12);
    let month = month.rem_euclid(12);
    let from_march = (month + 10) % 12;
    let year = year - i64::from(month < 2);
    let era = year.div_euclid(400);
    let year_of_era = year.rem_euclid(400);
    let day_of_year = (153 * from_march + 2) / 5;
    let day_of_era = year_of_era * 365 + year_of_era / 4 - year_of_era / 100 + day_of_year;
    let days = era * 146_097 + day_of_era - 719_468 + day - 1;
    let civil = days * DAY_MS;
    (civil.abs() <= MAX_MS).then_some(civil)
}

//! Repeating events: a direct port of `packages/core/src/utils/recurrence.ts`, so that the desktop
//! apps show a series on the same days as the web app. Keep the two alike. Both are tested against
//! `packages/core/fixtures/recurrence-vectors.json`.

use std::collections::HashSet;

use jiff::tz::TimeZone;

use crate::zones::{
    civil_at, fields, resolve_time_zone, wall_time_in_zone, wall_time_to_instant, DAY_MS,
};

/// Stands for JavaScript's NaN in a list of numbers: it equals no day or month.
const NOT_A_NUMBER: i64 = i64::MIN;
const MAX_SAFE_INTEGER: i64 = 9_007_199_254_740_991;
const MAX_PERIODS: i64 = 10_000;

/// Civil and instant orderings can disagree only when two values are closer than the largest
/// difference of two UTC offsets (26 hours). Beyond this margin a civil comparison decides.
const CIVIL_MARGIN_MS: i64 = 36 * 60 * 60 * 1000;

pub(crate) struct Series<'a> {
    pub(crate) rule: &'a str,
    /// DTSTART as an instant.
    pub(crate) start: i64,
    /// The time zone of this device.
    pub(crate) host: &'a TimeZone,
    /// The zone the start's wall clock repeats in. `None` is the device's zone, for all-day and
    /// floating events. A label that is not recognised counts as UTC.
    pub(crate) zone: Option<&'a str>,
    /// The wall clock (`YYYYMMDDTHHMMSS`) meant by a start inside a daylight saving gap, which the
    /// instant cannot give back. Ignored unless it resolves to exactly `start`.
    pub(crate) start_wall_clock: Option<&'a str>,
}

#[derive(Default, PartialEq, Eq)]
struct Rule {
    frequency: String,
    interval: i64,
    count: Option<i64>,
    until: Option<String>,
    by_day: Vec<String>,
    by_month: Vec<i64>,
    by_month_day: Vec<i64>,
    by_set_position: Vec<i64>,
    week_start: i64,
}

impl Rule {
    fn parse(rule: &str) -> Self {
        let rule = match rule.get(..6) {
            Some(prefix) if prefix.eq_ignore_ascii_case("RRULE:") => &rule[6..],
            _ => rule,
        };
        // The last of two equal names counts, and an empty value is no value.
        let part = |name: &str| {
            rule.split(';')
                .filter_map(|segment| segment.split_once('='))
                .rfind(|(key, _)| key.to_uppercase() == name)
                .map(|(_, value)| value)
        };
        let filled = |name: &str| part(name).filter(|value| !value.is_empty());
        let list = |name: &str| {
            filled(name)
                .map(|value| value.split(',').collect::<Vec<_>>())
                .unwrap_or_default()
        };
        let numbers = |name: &str| {
            list(name)
                .into_iter()
                .map(|value| parse_int(value).unwrap_or(NOT_A_NUMBER))
                .collect()
        };
        Self {
            frequency: part("FREQ").unwrap_or("DAILY").to_uppercase(),
            interval: filled("INTERVAL")
                .and_then(parse_int)
                .filter(|interval| (1..=MAX_SAFE_INTEGER).contains(interval))
                .unwrap_or(1),
            count: filled("COUNT").and_then(parse_int),
            until: filled("UNTIL").map(str::to_owned),
            by_day: list("BYDAY").into_iter().map(str::to_uppercase).collect(),
            by_month: numbers("BYMONTH"),
            by_month_day: numbers("BYMONTHDAY"),
            by_set_position: list("BYSETPOS")
                .into_iter()
                .map(|value| match value.trim() {
                    "" => 0,
                    value => value.parse().unwrap_or(NOT_A_NUMBER),
                })
                .collect(),
            week_start: part("WKST")
                .and_then(|value| weekday(&value.to_uppercase()))
                .unwrap_or(1),
        }
    }

    fn is_supported(&self) -> bool {
        ["DAILY", "WEEKLY", "MONTHLY", "YEARLY"].contains(&self.frequency.as_str())
    }
}

/// Whether two rules say the same, however that is written. The names this file does not know are
/// compared as well.
pub(crate) fn is_same_rule(one: &Series, other: &Series) -> bool {
    let read = |series: &Series| {
        let mut rule = Rule::parse(series.rule);
        let zone = Zone::resolve(series.host, series.zone);
        let until = rule.until.take();
        let until = until.map(|until| parse_until(&until, &zone));
        rule.by_day.sort();
        for numbers in [
            &mut rule.by_month,
            &mut rule.by_month_day,
            &mut rule.by_set_position,
        ] {
            numbers.sort_unstable();
        }
        let known = [
            "FREQ",
            "INTERVAL",
            "COUNT",
            "UNTIL",
            "BYDAY",
            "BYMONTH",
            "BYMONTHDAY",
            "BYSETPOS",
            "WKST",
        ];
        let text = series.rule.to_uppercase();
        let mut others: Vec<String> = text
            .split(';')
            .filter(|part| !known.contains(&part.split('=').next().unwrap_or_default()))
            .filter(|part| !part.is_empty())
            .map(str::to_owned)
            .collect();
        others.sort();
        (rule, until, others)
    };
    read(one) == read(other)
}

/// JavaScript's `parseInt`: the number at the start of the text, whatever follows it.
fn parse_int(text: &str) -> Option<i64> {
    let text = text.trim_start();
    let (negative, digits) = match text.strip_prefix('-') {
        Some(rest) => (true, rest),
        None => (false, text.strip_prefix('+').unwrap_or(text)),
    };
    let end = digits
        .find(|c: char| !c.is_ascii_digit())
        .unwrap_or(digits.len());
    if end == 0 {
        return None;
    }
    let value = digits[..end].parse().unwrap_or(i64::MAX);
    Some(if negative { -value } else { value })
}

/// Counted from Sunday.
fn weekday(name: &str) -> Option<i64> {
    ["SU", "MO", "TU", "WE", "TH", "FR", "SA"]
        .iter()
        .position(|day| *day == name)
        .and_then(|day| i64::try_from(day).ok())
}

enum Zone<'a> {
    Host(&'a TimeZone),
    Utc,
    Iana(TimeZone),
}

impl<'a> Zone<'a> {
    fn resolve(host: &'a TimeZone, zone: Option<&str>) -> Self {
        match zone {
            None => Self::Host(host),
            Some(zone) if zone.eq_ignore_ascii_case("UTC") => Self::Utc,
            Some(zone) => resolve_time_zone(zone).map_or(Self::Utc, Self::Iana),
        }
    }

    fn to_civil(&self, instant: i64) -> i64 {
        match self {
            Self::Host(zone) => wall_time_in_zone(zone, instant),
            Self::Iana(zone) => wall_time_in_zone(zone, instant),
            Self::Utc => instant,
        }
    }

    fn instant_of(&self, civil: i64) -> i64 {
        match self {
            Self::Host(zone) => wall_time_to_instant(zone, civil),
            Self::Iana(zone) => wall_time_to_instant(zone, civil),
            Self::Utc => civil,
        }
    }

    /// Whether the device's calendar has the date of `civil`. A zone that skipped a whole day, as
    /// Pacific/Apia did on 2011-12-30, resolves that day to a later one. An hour gap does not.
    fn host_date_exists(&self, civil: i64) -> bool {
        let day = civil.div_euclid(DAY_MS);
        self.to_civil(self.instant_of(day * DAY_MS))
            .div_euclid(DAY_MS)
            == day
    }
}

/// `Date.UTC`, which reads the years 0 to 99 as 1900 to 1999.
fn date_utc(year: i64, month: i64, day: i64, hour: i64, minute: i64, second: i64) -> Option<i64> {
    let year = if (0..=99).contains(&year) {
        year + 1900
    } else {
        year
    };
    Some(civil_at(year, month, day)? + ((hour * 60 + minute) * 60 + second) * 1000)
}

/// Reads `YYYYMMDDTHHMMSS`.
fn parse_wall_clock(wall: &str) -> Option<i64> {
    let is_wall_clock = wall.len() == 15
        && wall.bytes().enumerate().all(|(at, byte)| {
            if at == 8 {
                byte == b'T'
            } else {
                byte.is_ascii_digit()
            }
        });
    if !is_wall_clock {
        return None;
    }
    let part = |from: usize, to: usize| parse_int(&wall[from..to]);
    date_utc(
        part(0, 4)?,
        part(4, 6)? - 1,
        part(6, 8)?,
        part(9, 11)?,
        part(11, 13)?,
        part(13, 15)?,
    )
}

/// UNTIL as an instant. A value with `Z` is absolute; a date or a floating time is a wall clock in
/// the zone. An unreadable one sets no limit.
fn parse_until(value: &str, zone: &Zone) -> Option<i64> {
    let clean: String = value
        .chars()
        .filter(|c| c.is_ascii_digit() || *c == 'T' || *c == 'Z')
        .collect();
    let part = |from: usize, to: usize| {
        let to = to.min(clean.len());
        parse_int(clean.get(from..to)?)
    };
    let (year, month, day) = (part(0, 4)?, part(4, 6)? - 1, part(6, 8)?);
    if clean.len() <= 8 {
        return Some(zone.instant_of(date_utc(year, month, day, 0, 0, 0)?));
    }
    let time = date_utc(year, month, day, part(9, 11)?, part(11, 13)?, part(13, 15)?)?;
    Some(if clean.ends_with('Z') {
        time
    } else {
        zone.instant_of(time)
    })
}

/// The start of a calendar period, whatever weekday or day of the month the series starts on.
fn period_start(rule: &Rule, start: i64, index: i64) -> Option<i64> {
    let from = fields(start);
    let step = index.checked_mul(rule.interval)?;
    match rule.frequency.as_str() {
        "YEARLY" => civil_at(from.year.checked_add(step)?, 0, 1),
        "MONTHLY" => civil_at(from.year, from.month.checked_add(step)?, 1),
        "WEEKLY" => civil_at(
            from.year,
            from.month,
            (from.day - (from.weekday - rule.week_start + 7) % 7)
                .checked_add(step.checked_mul(7)?)?,
        ),
        _ => civil_at(from.year, from.month, from.day.checked_add(step)?),
    }
}

fn matches_weekday(civil: i64, values: &[String], count_in_year: bool) -> bool {
    let date = fields(civil);
    values.iter().any(|value| {
        // The last two characters are the day; a number before them counts it.
        let Some(split) = value.len().checked_sub(2) else {
            return false;
        };
        let (Some(ordinal), Some(day)) = (value.get(..split), value.get(split..)) else {
            return false;
        };
        if weekday(day) != Some(date.weekday) {
            return false;
        }
        if ordinal.is_empty() {
            return true;
        }
        let digits = ordinal.strip_prefix(['+', '-']).unwrap_or(ordinal);
        if digits.is_empty() || !digits.bytes().all(|byte| byte.is_ascii_digit()) {
            return false;
        }
        let ordinal = parse_int(ordinal).unwrap_or(0);
        let (first, after) = if count_in_year {
            (civil_at(date.year, 0, 1), civil_at(date.year + 1, 0, 1))
        } else {
            (
                civil_at(date.year, date.month, 1),
                civil_at(date.year, date.month + 1, 1),
            )
        };
        let (Some(first), Some(after)) = (first, after) else {
            return false;
        };
        let at = civil - date.time;
        if ordinal > 0 {
            (at - first) / DAY_MS / 7 + 1 == ordinal
        } else {
            ordinal != 0 && (after - DAY_MS - at) / DAY_MS / 7 + 1 == -ordinal
        }
    })
}

/// The month days a rule names, with negative ones counted from the end.
fn month_day(value: i64, last: i64) -> i64 {
    if value < 0 {
        last + value + 1
    } else {
        value
    }
}

fn last_day_of_month(year: i64, month: i64) -> i64 {
    civil_at(year, month + 1, 0).map_or(0, |civil| fields(civil).day)
}

fn sorted(mut values: Vec<i64>) -> Vec<i64> {
    values.sort_unstable();
    values.dedup();
    values
}

fn without_repeats(values: Vec<i64>) -> Vec<i64> {
    let mut seen = HashSet::new();
    values
        .into_iter()
        .filter(|value| seen.insert(*value))
        .collect()
}

/// The unique candidates of one period. BYSETPOS is applied last.
fn period_candidates(rule: &Rule, start: i64, first: i64, zone: &Zone) -> Vec<i64> {
    let period = fields(first);
    let from = fields(start);
    let yearly = rule.frequency == "YEARLY";
    let mut possible = Vec::new();
    if yearly || rule.frequency == "MONTHLY" {
        // Choosing months and days first keeps a birthday from decades ago at one candidate a year.
        let months = if !yearly {
            vec![period.month]
        } else if !rule.by_month.is_empty() {
            sorted(
                rule.by_month
                    .iter()
                    .filter(|month| (1..=12).contains(*month))
                    .map(|month| month - 1)
                    .collect(),
            )
        } else if rule.by_day.is_empty() && rule.by_month_day.is_empty() {
            vec![from.month]
        } else {
            (0..12).collect()
        };
        for month in months {
            if !rule.by_month.is_empty() && !rule.by_month.contains(&(month + 1)) {
                continue;
            }
            let Some(month_start) = civil_at(period.year, month, 1) else {
                continue;
            };
            let last = last_day_of_month(period.year, month);
            let days = if !rule.by_month_day.is_empty() {
                sorted(
                    rule.by_month_day
                        .iter()
                        .map(|day| month_day(*day, last))
                        .collect(),
                )
            } else if !rule.by_day.is_empty() {
                (1..=last).collect()
            } else {
                vec![from.day]
            };
            for day in days {
                if (1..=last).contains(&day) {
                    possible.push(month_start + (day - 1) * DAY_MS + from.time);
                }
            }
        }
    } else {
        let days = if rule.frequency == "WEEKLY" { 7 } else { 1 };
        possible.extend((0..days).map(|day| first + day * DAY_MS + from.time));
    }

    let matches = |civil: i64| {
        let date = fields(civil);
        if !rule.by_month.is_empty() && !rule.by_month.contains(&(date.month + 1)) {
            return false;
        }
        if yearly
            && rule.by_month.is_empty()
            && rule.by_day.is_empty()
            && rule.by_month_day.is_empty()
            && date.month != from.month
        {
            return false;
        }
        if !rule.by_month_day.is_empty() {
            let last = last_day_of_month(date.year, date.month);
            if !rule
                .by_month_day
                .iter()
                .any(|day| month_day(*day, last) == date.day)
            {
                return false;
            }
        }
        if !rule.by_day.is_empty() {
            return matches_weekday(civil, &rule.by_day, yearly && rule.by_month.is_empty());
        }
        rule.frequency != "WEEKLY" || date.weekday == from.weekday
    };

    let mut candidates = Vec::new();
    for mut civil in possible {
        if !matches(civil) {
            continue;
        }
        if matches!(zone, Zone::Host(_)) && !zone.host_date_exists(civil) {
            civil = zone.to_civil(zone.instant_of(civil));
            // A skipped date may resolve to a different weekday or month.
            if !matches(civil) {
                continue;
            }
        }
        candidates.push(civil);
    }
    if rule.by_set_position.is_empty() {
        return without_repeats(candidates);
    }
    let count = i64::try_from(candidates.len()).unwrap_or(i64::MAX);
    sorted(
        rule.by_set_position
            .iter()
            .filter_map(|position| {
                let index = if *position > 0 {
                    position - 1
                } else {
                    count + position
                };
                candidates.get(usize::try_from(index).ok()?).copied()
            })
            .collect(),
    )
}

struct Occurrence {
    instant: i64,
    /// The wall clock in the series' zone.
    civil: i64,
}

/// The occurrences that start from `from` to `to`, both included, without the ones in `excluded`.
/// The start's wall clock repeats in the series' zone, so a time in a daylight saving gap moves
/// past the gap on that day only. The start always counts, even if the rule does not match it.
fn expand_with_civil(series: &Series, from: i64, to: i64, excluded: &[i64]) -> Vec<Occurrence> {
    let zone = Zone::resolve(series.host, series.zone);
    let rule = Rule::parse(series.rule);
    let excluded: HashSet<i64> = excluded.iter().copied().collect();
    let until = rule
        .until
        .as_deref()
        .and_then(|until| parse_until(until, &zone))
        .map(|until| (until, zone.to_civil(until)));
    let from_civil = zone.to_civil(from);
    let to_civil = zone.to_civil(to);

    let first_civil = match &zone {
        Zone::Iana(_) => series
            .start_wall_clock
            .and_then(parse_wall_clock)
            .filter(|civil| zone.instant_of(*civil) == series.start),
        _ => None,
    }
    .unwrap_or_else(|| zone.to_civil(series.start));

    let mut found = Vec::new();
    let mut count = 0;
    let mut previous = None;
    // Frequencies this engine does not expand, such as HOURLY, keep only the start.
    let periods = if rule.is_supported() { MAX_PERIODS } else { 1 };
    // An unbounded weekly series needs no running count. Skip whole old weeks
    // without changing the period index or cap. Host dates can roll into another
    // week when a date is skipped, so leave their duplicate checks intact.
    let skip_old_weeks = rule.frequency == "WEEKLY"
        && rule.count.is_none()
        && until.is_none()
        && !matches!(zone, Zone::Host(_));
    for index in 0..periods {
        let Some(first) = period_start(&rule, first_civil, index) else {
            break;
        };
        if first > to_civil + CIVIL_MARGIN_MS
            || until.is_some_and(|(_, civil)| first > civil + CIVIL_MARGIN_MS)
        {
            break;
        }
        if skip_old_weeks && index > 0 && first + 7 * DAY_MS + CIVIL_MARGIN_MS <= from_civil {
            continue;
        }
        let mut candidates = if rule.is_supported() {
            period_candidates(&rule, first_civil, first, &zone)
        } else {
            vec![first_civil]
        };
        candidates.retain(|civil| *civil >= first_civil);
        if index == 0 && !candidates.contains(&first_civil) {
            candidates.insert(0, first_civil);
        }
        for civil in candidates {
            // A date missing from the device's calendar is not a second candidate for the next day.
            if previous == Some(civil) {
                continue;
            }
            previous = Some(civil);
            let instant = if civil == first_civil {
                series.start
            } else {
                zone.instant_of(civil)
            };
            if let Some((until, until_civil)) = until {
                if civil > until_civil + CIVIL_MARGIN_MS || instant > until {
                    return found;
                }
            }
            if civil > to_civil + CIVIL_MARGIN_MS || instant > to {
                return found;
            }
            count += 1;
            if civil >= from_civil - CIVIL_MARGIN_MS
                && instant >= from
                && !excluded.contains(&instant)
            {
                found.push(Occurrence { instant, civil });
            }
            if rule.count.is_some_and(|limit| count >= limit) {
                return found;
            }
        }
    }
    found
}

/// The start of each occurrence from `from` to `to`, both included, each instant once.
pub(crate) fn expand(series: &Series, from: i64, to: i64, excluded: &[i64]) -> Vec<i64> {
    without_repeats(
        expand_with_civil(series, from, to, excluded)
            .into_iter()
            .map(|occurrence| occurrence.instant)
            .collect(),
    )
}

/// The wall clock (`YYYYMMDDTHHMMSS`) of the occurrence at `instance` in the series' zone. `None`
/// unless the rule gives exactly one occurrence there.
pub(crate) fn occurrence_wall_clock(series: &Series, instance: i64) -> Option<String> {
    match expand_with_civil(series, instance, instance, &[]).as_slice() {
        [only] => Some(format!(
            "{}T{}",
            date_text(only.civil),
            time_text(only.civil)
        )),
        _ => None,
    }
}

/// How many occurrences come before `instance`, counted as COUNT counts them.
pub(crate) fn occurrences_before(series: &Series, instance: i64) -> usize {
    if instance <= series.start {
        return 0;
    }
    expand_with_civil(series, series.start, instance - 1, &[]).len()
}

/// The date before `instance` as an UNTIL value that ends an all-day series before it.
pub(crate) fn until_date_before(instance: i64, host: &TimeZone, zone: Option<&str>) -> String {
    date_text(Zone::resolve(host, zone).to_civil(instance) - DAY_MS)
}

/// An UNTIL value that ends a timed series before the occurrence at `instance`. With a zone it is
/// one second before, in UTC, as RFC 5545 asks for. A floating series has no zone and ends with
/// the day before; `wall_clock` is the occurrence's own, so that a gap cannot move the date.
pub(crate) fn until_time_before(
    instance: i64,
    host: &TimeZone,
    zone: Option<&str>,
    wall_clock: Option<&str>,
) -> String {
    if zone.is_some() {
        let end = instance.div_euclid(1000) * 1000 - 1000;
        return format!("{}T{}Z", date_text(end), time_text(end));
    }
    let civil = wall_clock
        .and_then(parse_wall_clock)
        .unwrap_or_else(|| Zone::Host(host).to_civil(instance));
    format!("{}T235959", date_text(civil - DAY_MS))
}

fn date_text(civil: i64) -> String {
    let date = fields(civil);
    format!("{}{:02}{:02}", date.year, date.month + 1, date.day)
}

fn time_text(civil: i64) -> String {
    let seconds = fields(civil).time / 1000;
    format!(
        "{:02}{:02}{:02}",
        seconds / 3600,
        seconds / 60 % 60,
        seconds % 60
    )
}

#[cfg(test)]
mod tests {
    use jiff::civil::DateTime;
    use serde_json::Value;

    use super::*;

    fn vectors(section: &str) -> Vec<Value> {
        let file = include_str!("../../../packages/core/fixtures/recurrence-vectors.json");
        let vectors: Value = serde_json::from_str(file).unwrap();
        let cases = vectors[section].as_array().unwrap().clone();
        assert!(!cases.is_empty());
        cases
    }

    fn instant(value: &Value) -> i64 {
        // Not a jiff timestamp: one case reaches past the last instant jiff has.
        let time: DateTime = value
            .as_str()
            .unwrap()
            .trim_end_matches('Z')
            .parse()
            .unwrap();
        let midnight = civil_at(
            time.year().into(),
            i64::from(time.month()) - 1,
            time.day().into(),
        );
        midnight.unwrap()
            + i64::from(time.hour()) * 3_600_000
            + i64::from(time.minute()) * 60_000
            + i64::from(time.second()) * 1000
            + i64::from(time.millisecond())
    }

    fn instants(value: &Value) -> Vec<i64> {
        value
            .as_array()
            .into_iter()
            .flatten()
            .map(instant)
            .collect()
    }

    /// Every case is tried, so that one run shows all that differ.
    fn check(section: &str, passes: impl Fn(&Value) -> bool) {
        let cases = vectors(section);
        let failed: Vec<_> = cases.iter().filter(|case| !passes(case)).collect();
        assert!(
            failed.is_empty(),
            "{} of {} {section} cases differ, first: {:#?}",
            failed.len(),
            cases.len(),
            &failed[..failed.len().min(5)]
        );
    }

    fn with_series<T>(case: &Value, use_it: impl FnOnce(&Series) -> T) -> T {
        let host = resolve_time_zone(case["host"].as_str().unwrap()).unwrap();
        use_it(&Series {
            rule: case["rule"].as_str().unwrap(),
            start: instant(&case["start"]),
            host: &host,
            zone: case["zone"].as_str(),
            start_wall_clock: case["startWallClock"].as_str(),
        })
    }

    #[test]
    fn old_weekly_rules_keep_dst_exclusions_and_the_original_period_cap() {
        let case = serde_json::json!({
            "rule": "FREQ=WEEKLY;BYDAY=MO,WE",
            "host": "UTC", "zone": "Europe/Berlin",
            "start": "2020-01-06T09:00:00Z"
        });
        with_series(&case, |series| {
            let at = |s: &str| instant(&Value::from(s));
            let from = at("2026-03-25T09:00:00Z");
            let to = at("2026-04-01T08:00:00Z");
            let skip = at("2026-03-30T08:00:00Z");
            assert_eq!(expand(series, from, to, &[skip]), vec![from, to]);
            assert_eq!(expand(series, skip, skip, &[]), vec![skip]);
            let later = series.start + MAX_PERIODS * 7 * DAY_MS;
            assert!(expand(series, later, later + 7 * DAY_MS, &[]).is_empty());
        });
    }

    #[test]
    fn series_expand_as_in_the_web_app() {
        check("expand", |case| {
            let found = with_series(case, |series| {
                expand(
                    series,
                    instant(&case["from"]),
                    instant(&case["to"]),
                    &instants(&case["exdates"]),
                )
            });
            found == instants(&case["result"])
        });
    }

    #[test]
    fn occurrences_are_found_as_in_the_web_app() {
        check("occurrence", |case| {
            let at = instant(&case["instance"]);
            with_series(case, |series| {
                occurrence_wall_clock(series, at).as_deref() == case["wallClock"].as_str()
                    && Some(occurrences_before(series, at) as u64) == case["before"].as_u64()
            })
        });
    }

    #[test]
    fn a_series_ends_before_an_occurrence_as_in_the_web_app() {
        check("until", |case| {
            let host = resolve_time_zone(case["host"].as_str().unwrap()).unwrap();
            let at = instant(&case["instance"]);
            let (zone, wall) = (case["zone"].as_str(), case["wallClock"].as_str());
            until_date_before(at, &host, zone) == case["date"].as_str().unwrap()
                && until_time_before(at, &host, zone, wall) == case["time"].as_str().unwrap()
        });
    }

    #[test]
    fn zone_names_are_known_as_in_the_web_app() {
        check("zones", |case| {
            let known = resolve_time_zone(case["name"].as_str().unwrap());
            let expected = case["result"].as_str().map(resolve_time_zone);
            let offset = |zone: TimeZone| wall_time_in_zone(&zone, 1_800_000_000_000);
            known.map(offset) == expected.map(|zone| offset(zone.unwrap()))
        });
    }

    #[test]
    fn wall_clocks_convert_as_in_the_web_app() {
        check("wallTimes", |case| {
            let zone = resolve_time_zone(case["zone"].as_str().unwrap()).unwrap();
            let found = wall_time_to_instant(&zone, instant(&case["wall"]));
            found == instant(&case["instant"])
                && wall_time_in_zone(&zone, found) == instant(&case["shown"])
        });
    }

    #[test]
    fn dates_survive_a_round_trip() {
        for days in (-800_000..800_000).step_by(37) {
            let civil = days * DAY_MS;
            let date = fields(civil);
            assert_eq!(civil_at(date.year, date.month, date.day), Some(civil));
        }
        assert_eq!(civil_at(2024, 1, 29), civil_at(2024, 2, 0));
        assert_eq!(civil_at(2026, 12, 1), civil_at(2027, 0, 1));
        assert_eq!(civil_at(300_000, 0, 1), None);
    }
}

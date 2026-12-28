//! Move one date per month without treating "first Monday" as a fixed day offset.
//! The selector spelling follows moveMonthDay in the web recurrence library.
use super::*;
use jiff::civil::Date;

#[derive(Clone, Copy)]
enum Selector {
    Day(i8),
    Week(i8, i8),
}

fn weekday(day: Date) -> i8 {
    day.weekday().to_monday_zero_offset()
}

impl Selector {
    fn on(self, day: Date) -> Option<Date> {
        let last = day.days_in_month();
        let number = match self {
            Self::Day(n) if n < 0 => last + 1 + n,
            Self::Day(n) => n,
            Self::Week(n, wd) => {
                let base = if n > 0 { 1 } else { last };
                let edge = Date::new(day.year(), day.month(), base).ok()?;
                if n > 0 {
                    base + (wd - weekday(edge)).rem_euclid(7) + 7 * (n - 1)
                } else {
                    base - (weekday(edge) - wd).rem_euclid(7) + 7 * (n + 1)
                }
            }
        };
        Date::new(day.year(), day.month(), number).ok()
    }

    fn moved(self, day: Date) -> Option<Self> {
        let left = day.days_in_month() - day.day() + 1;
        match self {
            Self::Day(n) if n < 0 && left <= 7 => Some(Self::Day(-left)),
            Self::Day(_) if day.day() <= 28 => Some(Self::Day(day.day())),
            Self::Day(_) => None,
            Self::Week(n, _) => {
                let nth = (day.day() + 6) / 7;
                let position = if nth == 5 {
                    -1
                } else if (left + 6) / 7 == -n {
                    n
                } else {
                    nth
                };
                Some(Self::Week(position, weekday(day)))
            }
        }
    }
}

pub(super) struct Move {
    old: Selector,
    new: Selector,
    pub(super) line: String,
}

impl Move {
    pub(super) fn target(&self, day: Date) -> Option<Date> {
        if self.old.on(day)? != day {
            return None;
        }
        self.new.on(day)
    }
}

// Limit this path to one guaranteed slot in each selected month. A fifth
// weekday or a 31st can skip months and change the meaning of COUNT.
pub(super) fn prepare(raw: &str, from: Date, to: Date) -> Option<Move> {
    if (from.year(), from.month()) != (to.year(), to.month()) {
        return None;
    }
    let parts: Vec<_> = raw.split(';').collect();
    let value = |key: &str| {
        parts.iter().find_map(|part| {
            let (name, value) = part.split_once('=')?;
            name.eq_ignore_ascii_case(key).then_some(value)
        })
    };
    let pos = value("BYSETPOS");
    if value("FREQ")?.eq_ignore_ascii_case("YEARLY") {
        // BYSETPOS counts candidates across the year. Changing the first
        // weekday to the last could jump to another month of the year.
        let months = value("BYMONTH")?;
        if pos.is_some() && months.contains(',') {
            return None;
        }
    }
    let old = match (value("BYMONTHDAY"), value("BYDAY"), pos) {
        (Some(day), None, None) => {
            let n = day.parse::<i8>().ok()?;
            if !(-28..=28).contains(&n) || n == 0 {
                return None;
            }
            Selector::Day(n)
        }
        (None, Some(day), _) => {
            let (ordinal, name) = day.split_at_checked(day.len().checked_sub(2)?)?;
            if pos.is_some() && !ordinal.is_empty() {
                return None;
            }
            let n = pos.unwrap_or(ordinal).parse::<i8>().ok()?;
            if !(-4..=4).contains(&n) || n == 0 {
                return None;
            }
            let wd = WEEKDAYS.iter().position(|v| v.eq_ignore_ascii_case(name))?;
            Selector::Week(n, i8::try_from(wd).ok()?)
        }
        _ => return None,
    };
    let new = old.moved(to)?;
    if old.on(from)? != from || new.on(to)? != to {
        return None;
    }
    let mut rewritten = Vec::new();
    for part in parts {
        let (key, _) = part.split_once('=')?;
        rewritten.push(match new {
            Selector::Day(n) if key.eq_ignore_ascii_case("BYMONTHDAY") => format!("{key}={n}"),
            Selector::Week(n, _) if key.eq_ignore_ascii_case("BYSETPOS") => format!("{key}={n}"),
            Selector::Week(n, wd) if key.eq_ignore_ascii_case("BYDAY") => {
                let name = WEEKDAYS[usize::try_from(wd).ok()?];
                if pos.is_some() {
                    format!("{key}={name}")
                } else {
                    format!("{key}={n}{name}")
                }
            }
            _ => part.to_owned(),
        });
    }
    Some(Move {
        old,
        new,
        line: format!("RRULE:{}", rewritten.join(";")),
    })
}

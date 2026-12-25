//! Days and clock times. The core counts in wall clock times without a zone, so they are kept here
//! as if they were in UTC, which has no skipped or repeated hours.

use std::sync::OnceLock;

use gtk::prelude::*;
use gtk::{gio, glib};
use silentsuite_core::{CivilDate, CivilDateTime};

pub const DAY: i64 = 86_400;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Mode {
    Month,
    Week,
    Agenda,
}

impl Mode {
    pub fn name(self) -> &'static str {
        match self {
            Self::Month => "month",
            Self::Week => "week",
            Self::Agenda => "agenda",
        }
    }

    pub fn from_name(name: &str) -> Self {
        match name {
            "week" => Self::Week,
            "agenda" => Self::Agenda,
            _ => Self::Month,
        }
    }

    /// The days the view covers when it shows `date`, in weeks that start on `first_weekday`.
    pub fn days(self, date: CivilDate, first_weekday: i32) -> Vec<CivilDate> {
        let week_start = |day| add_days(day, -(weekday(day) - first_weekday).rem_euclid(7));
        let month = first_of_month(date);
        let next_month = add_months(month, 1);
        let (first, count) = match self {
            Self::Agenda => (month, days_between(month, next_month)),
            Self::Week => (week_start(date), 7),
            Self::Month => {
                // The grid is made of whole weeks.
                let first = week_start(month);
                (first, (days_between(first, next_month) + 6) / 7 * 7)
            }
        };
        (0..count).map(|day| add_days(first, day)).collect()
    }

    /// The first day of the next or an earlier month or week.
    pub fn step(self, date: CivilDate, steps: i32, first_weekday: i32) -> CivilDate {
        match self {
            Self::Week => add_days(self.days(date, first_weekday)[0], 7 * steps),
            Self::Month | Self::Agenda => add_months(first_of_month(date), steps),
        }
    }

    pub fn title(self, date: CivilDate, first_weekday: i32) -> String {
        if self != Self::Week {
            return text(date, "%OB %Y");
        }
        let days = self.days(date, first_weekday);
        let (first, last) = (days[0], days[6]);
        let end = text(last, "%-d, %Y");
        if first.month == last.month {
            format!("{}–{end}", text(first, "%B %-d"))
        } else if first.year == last.year {
            format!("{} – {}", text(first, "%B %-d"), text(last, "%B %-d, %Y"))
        } else {
            format!(
                "{} – {}",
                text(first, "%B %-d, %Y"),
                text(last, "%B %-d, %Y")
            )
        }
    }
}

static STOPPED: OnceLock<glib::DateTime> = OnceLock::new();

/// From now on it is this time, such as `2026-12-24T10:05:00`, so that pictures of the made-up account
/// can be compared.
pub fn stop_the_clock(time: &str) {
    let zone = glib::TimeZone::local();
    let time = glib::DateTime::from_iso8601(time, Some(&zone));
    let _ = STOPPED.set(time.expect("it is a time"));
}

pub fn now() -> glib::DateTime {
    let stopped = STOPPED.get().cloned();
    stopped.unwrap_or_else(|| glib::DateTime::now_local().expect("the clock is set"))
}

pub fn today() -> CivilDate {
    civil(&now())
}

/// The days that the small calendar shows: always six weeks, with the month of `date`.
pub fn six_weeks(date: CivilDate, first_weekday: i32) -> Vec<CivilDate> {
    let first = Mode::Month.days(date, first_weekday)[0];
    (0..42).map(|day| add_days(first, day)).collect()
}

pub fn utc(date: CivilDate) -> glib::DateTime {
    glib::DateTime::from_utc(date.year, date.month, date.day, 0, 0, 0.0)
        .expect("the day is in range")
}

pub fn civil(date: &glib::DateTime) -> CivilDate {
    CivilDate {
        year: date.year(),
        month: date.month(),
        day: date.day_of_month(),
    }
}

pub fn text(date: CivilDate, format: &str) -> String {
    let text = utc(date).format(format).expect("the format is valid");
    text.into()
}

/// The day by name if it is near.
pub fn near_text(date: CivilDate, today: CivilDate) -> String {
    match days_between(today, date) {
        -1 => "Yesterday".to_owned(),
        0 => "Today".to_owned(),
        1 => "Tomorrow".to_owned(),
        _ => text(date, "%-d %b %Y"),
    }
}

/// 1 is Monday, 7 is Sunday.
pub fn weekday(date: CivilDate) -> i32 {
    utc(date).day_of_week()
}

pub fn add_days(date: CivilDate, days: i32) -> CivilDate {
    civil(&utc(date).add_days(days).expect("the day is in range"))
}

pub fn add_months(date: CivilDate, months: i32) -> CivilDate {
    civil(&utc(date).add_months(months).expect("the day is in range"))
}

pub fn first_of_month(date: CivilDate) -> CivilDate {
    CivilDate { day: 1, ..date }
}

fn days_between(first: CivilDate, last: CivilDate) -> i32 {
    ((utc(last).to_unix() - utc(first).to_unix()) / DAY) as i32
}

/// A wall clock time as seconds, to calculate with.
pub fn seconds(time: CivilDateTime) -> i64 {
    utc(time.date).to_unix() + i64::from(time.hour * 3600 + time.minute * 60 + time.second)
}

pub fn clock(seconds: i64) -> CivilDateTime {
    let day = glib::DateTime::from_unix_utc(seconds).expect("the time is in range");
    let rest = seconds.rem_euclid(DAY) as i32;
    CivilDateTime {
        date: civil(&day),
        hour: rest / 3600,
        minute: rest / 60 % 60,
        second: rest % 60,
    }
}

/// The clock time in the format chosen in the system's settings.
pub fn time_text(hour: i32, minute: i32) -> String {
    static TWELVE_HOURS: OnceLock<bool> = OnceLock::new();
    let twelve_hours = *TWELVE_HOURS.get_or_init(|| {
        const SCHEMA: &str = "org.gnome.desktop.interface";
        // Asking for settings that are not installed ends the app.
        let installed = gio::SettingsSchemaSource::default()
            .and_then(|source| source.lookup(SCHEMA, true))
            .is_some_and(|schema| schema.has_key("clock-format"));
        installed && gio::Settings::new(SCHEMA).string("clock-format") == "12h"
    });
    let time = glib::DateTime::from_utc(2000, 1, 1, hour, minute, 0.0).expect("the time is valid");
    let format = if twelve_hours { "%-I:%M %p" } else { "%H:%M" };
    time.format(format).expect("the format is valid").into()
}

/// The first day of the week in the user's region: 1 is Monday, 7 is Sunday. GTK reads it the same
/// way for its own calendar but does not hand it out.
#[cfg(target_env = "gnu")]
pub fn first_weekday() -> i32 {
    use std::ffi::{c_char, c_int};

    // From langinfo.h.
    const WEEK_1STDAY: c_int = 0x20066;
    const FIRST_WEEKDAY: c_int = 0x20068;
    const SUNDAY: usize = 19_971_130;

    extern "C" {
        fn nl_langinfo(item: c_int) -> *const c_char;
    }
    // SAFETY: glibc answers the first with a number in place of the pointer, and the second with a
    // pointer to at least one byte that is valid until the locale changes.
    let (origin, first) = unsafe {
        (
            nl_langinfo(WEEK_1STDAY) as usize,
            i32::from(*nl_langinfo(FIRST_WEEKDAY)),
        )
    };
    // glibc fills only half of the pointer.
    let from_sunday = i32::from(origin & 0xFFFF_FFFF != SUNDAY) + first - 1;
    (from_sunday - 1).rem_euclid(7) + 1
}

#[cfg(not(target_env = "gnu"))]
pub fn first_weekday() -> i32 {
    1
}

#[cfg(test)]
mod tests {
    use super::*;

    fn day(year: i32, month: i32, day: i32) -> CivilDate {
        CivilDate { year, month, day }
    }

    #[test]
    fn a_month_is_shown_in_whole_weeks() {
        // 1 February 2027 is a Monday, and the month has 28 days.
        let days = Mode::Month.days(day(2027, 2, 14), 1);
        assert_eq!((days[0], days.len()), (day(2027, 2, 1), 28));
        let days = Mode::Month.days(day(2027, 2, 14), 7);
        assert_eq!((days[0], days.len()), (day(2027, 1, 31), 35));
        let days = Mode::Month.days(day(2026, 8, 31), 1);
        assert_eq!((days[0], days.len()), (day(2026, 7, 27), 42));
    }

    #[test]
    fn a_week_is_named_like_in_the_web_app() {
        let title = |date| Mode::Week.title(date, 1);
        assert_eq!(title(day(2026, 12, 24)), "December 21–27, 2026");
        assert_eq!(
            title(day(2026, 12, 1)),
            "November 30 – December 6, 2026"
        );
        assert_eq!(
            title(day(2026, 12, 31)),
            "December 28, 2026 – January 3, 2027"
        );
    }

    #[test]
    fn the_small_calendar_has_the_days_of_each_view() {
        for (date, first_weekday) in [(day(2027, 2, 28), 1), (day(2026, 8, 31), 7)] {
            let small = six_weeks(date, first_weekday);
            for mode in [Mode::Month, Mode::Week, Mode::Agenda] {
                let days = mode.days(date, first_weekday);
                assert!(days.iter().all(|day| small.contains(day)));
            }
        }
    }

    #[test]
    fn a_step_never_skips_a_month() {
        assert_eq!(Mode::Month.step(day(2026, 1, 31), 1, 1), day(2026, 2, 1));
        assert_eq!(Mode::Agenda.step(day(2026, 1, 31), -1, 1), day(2025, 12, 1));
        assert_eq!(Mode::Week.step(day(2026, 12, 31), 1, 1), day(2027, 1, 4));
        assert_eq!(Mode::Week.step(day(2027, 1, 3), 1, 7), day(2027, 1, 10));
    }

    #[test]
    fn clock_times_come_back_the_same() {
        for (year, hour) in [(1969, 23), (2026, 0), (2026, 12)] {
            let time = CivilDateTime {
                date: day(year, 12, 31),
                hour,
                minute: 59,
                second: 1,
            };
            assert_eq!(clock(seconds(time)), time);
        }
    }

    #[test]
    fn near_days_have_names() {
        let today = day(2026, 12, 31);
        assert_eq!(near_text(day(2026, 12, 30), today), "Yesterday");
        assert_eq!(near_text(today, today), "Today");
        assert_eq!(near_text(day(2027, 1, 1), today), "Tomorrow");
        assert!(near_text(day(2027, 1, 2), today).contains("2027"));
    }

    #[test]
    fn the_first_weekday_is_a_weekday() {
        assert!((1..=7).contains(&first_weekday()));
    }
}

//! Days and clock times. The core counts in wall clock times without a zone, so they are kept here
//! as if they were in UTC, which has no skipped or repeated hours.

use std::cell::RefCell;
use std::sync::OnceLock;

use gtk::prelude::*;
use gtk::{gio, glib};
use silentsuite_core::{device_zone, CivilDate, CivilDateTime, KeptSettings};

pub const DAY: i64 = 86_400;

thread_local! {
    static CHOSEN: RefCell<Chosen> = RefCell::default();
}

/// What the user chose for the account, on any device. The system decides the rest.
#[derive(Default, PartialEq)]
struct Chosen {
    twelve_hours: Option<bool>,
    first_weekday: Option<i32>,
    zone: Option<String>,
    date_format: Option<&'static str>,
    day_hours: Option<(i32, i32)>,
}

/// Without a choice, as in the web app.
const DAY_HOURS: (i32, i32) = (7, 23);

/// Says whether something is different now. Without an account the system decides everything.
pub fn follow(kept: Option<&KeptSettings>) -> bool {
    let chosen = kept.map(chosen).unwrap_or_default();
    CHOSEN.with(|old| old.replace(chosen) != *old.borrow())
}

fn chosen(kept: &KeptSettings) -> Chosen {
    let now = &kept.settings;
    let is_chosen = |key: &str| kept.chosen.iter().any(|other| other == key);
    let is_sunday = now.first_day_of_week == "sunday";
    let hours = Some((now.day_start_hour as i32, now.day_end_hour as i32));
    let zone = Some(&now.default_timezone).filter(|zone| *zone != "system");
    Chosen {
        twelve_hours: is_chosen("timeFormat").then(|| now.time_format == "12h"),
        first_weekday: is_chosen("firstDayOfWeek").then_some(if is_sunday { 7 } else { 1 }),
        zone: zone.cloned(),
        date_format: match now.date_format.as_str() {
            "DD/MM/YYYY" => Some("%d/%m/%Y"),
            "MM/DD/YYYY" => Some("%m/%d/%Y"),
            "DD.MM.YYYY" => Some("%d.%m.%Y"),
            "YYYY/MM/DD" => Some("%Y/%m/%d"),
            "YYYY-MM-DD" => Some("%F"),
            _ => None,
        },
        day_hours: hours.filter(|hours| *hours != DAY_HOURS),
    }
}

/// The hours of a day that are shown even without events.
pub fn day_hours() -> (i32, i32) {
    CHOSEN.with_borrow(|chosen| chosen.day_hours.unwrap_or(DAY_HOURS))
}

/// The one that times are shown in.
pub fn shown_zone() -> String {
    CHOSEN.with_borrow(|chosen| chosen.zone.clone().unwrap_or_else(device_zone))
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Mode {
    Month,
    Week,
}

impl Mode {
    pub fn name(self) -> &'static str {
        match self {
            Self::Month => "month",
            Self::Week => "week",
        }
    }

    pub fn from_name(name: &str) -> Self {
        match name {
            "month" => Self::Month,
            _ => Self::Week,
        }
    }

    /// The days the view covers when it shows `date`, in weeks that start on `first_weekday`.
    pub fn days(self, date: CivilDate, first_weekday: i32) -> Vec<CivilDate> {
        let week_start = |day| add_days(day, -(weekday(day) - first_weekday).rem_euclid(7));
        let month = first_of_month(date);
        let next_month = add_months(month, 1);
        let (first, count) = match self {
            Self::Week => (week_start(date), 7),
            Self::Month => {
                // The grid is made of whole weeks.
                let first = week_start(month);
                (first, (days_between(first, next_month) + 6) / 7 * 7)
            }
        };
        (0..count).map(|day| add_days(first, day)).collect()
    }

    /// The same day in the next or an earlier month or week.
    pub fn step(self, date: CivilDate, steps: i32) -> CivilDate {
        match self {
            Self::Week => add_days(date, 7 * steps),
            Self::Month => add_months(date, steps),
        }
    }

    pub fn title(self, date: CivilDate, first_weekday: i32) -> String {
        if self == Self::Month {
            return text(date, "%OB %Y");
        }
        let days = self.days(date, first_weekday);
        let (first, last) = (days[0], days[6]);
        if first.month == last.month {
            format!("{}–{}, {}", text(first, "%B %-d"), last.day, last.year)
        } else if first.year == last.year {
            format!("{} – {}", text(first, "%B %-d"), long_text(last))
        } else {
            format!("{} – {}", long_text(first), long_text(last))
        }
    }
}

/// The number of a week by ISO 8601, which starts its weeks on Monday. The fourth day decides which
/// year a week belongs to.
pub fn week_number(first_day: CivilDate) -> i32 {
    (utc(add_days(first_day, 3)).day_of_year() - 1) / 7 + 1
}

/// The clock that the demo stands at, so that pictures of it can be compared. Only with `--demo`,
/// see `main`.
static DEMO_NOW: OnceLock<CivilDateTime> = OnceLock::new();

/// Sets it from the environment: `SILENTSUITE_DEMO_NOW=2026-12-24T10:05`, seconds may follow, and
/// `SILENTSUITE_DEMO_ZONE=Europe/Berlin`. To be called before anything else.
pub fn stop_demo_clock() {
    if let Ok(zone) = std::env::var("SILENTSUITE_DEMO_ZONE") {
        std::env::set_var("TZ", zone);
    }
    let now = std::env::var("SILENTSUITE_DEMO_NOW").unwrap_or_default();
    let now = now.split_once('T').and_then(|(date, time)| {
        let midnight = utc(parse_date(date)?).to_unix();
        Some(clock(midnight + parse_time(time.get(..5)?, false)?))
    });
    if let Some(now) = now {
        let _ = DEMO_NOW.set(now);
    }
}

pub fn now() -> CivilDateTime {
    let chosen = CHOSEN.with_borrow(|chosen| chosen.zone.clone());
    let chosen = chosen.map(|zone| glib::TimeZone::new(Some(&zone)));
    if let (Some(now), None) = (DEMO_NOW.get(), &chosen) {
        return *now;
    }
    let mut now = match DEMO_NOW.get() {
        None => glib::DateTime::now_local().expect("the clock is set"),
        Some(now) => in_zone(&glib::TimeZone::local(), *now).expect("the time is in range"),
    };
    if let Some(zone) = chosen {
        now = now.to_timezone(&zone).expect("the time is in range");
    }
    CivilDateTime {
        date: civil(&now),
        hour: now.hour(),
        minute: now.minute(),
        second: now.second(),
    }
}

pub fn today() -> CivilDate {
    now().date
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

/// December 24, 2026
fn long_text(date: CivilDate) -> String {
    text(date, "%B %-d, %Y")
}

/// Dec 24, 2026
pub fn short_text(date: CivilDate) -> String {
    text(date, date_format().unwrap_or("%b %-d, %Y"))
}

/// Thu, Dec 24, 2026
pub fn day_text(date: CivilDate) -> String {
    match date_format() {
        Some(_) => format!("{}, {}", text(date, "%a"), short_text(date)),
        None => text(date, "%a, %b %-d, %Y"),
    }
}

fn date_format() -> Option<&'static str> {
    CHOSEN.with_borrow(|chosen| chosen.date_format)
}

/// 2026-12-24
pub fn iso_text(date: CivilDate) -> String {
    text(date, "%F")
}

pub fn parse_date(text: &str) -> Option<CivilDate> {
    let mut parts = text.trim().split('-');
    let mut next = |length: usize| {
        let part = parts.next().filter(|part| part.len() == length)?;
        part.bytes()
            .all(|byte| byte.is_ascii_digit())
            .then(|| part.parse::<i32>().ok())?
    };
    let (year, month, day) = (next(4)?, next(2)?, next(2)?);
    if parts.next().is_some() || year < 1 {
        return None;
    }
    let date = glib::DateTime::from_utc(year, month, day, 0, 0, 0.0).ok()?;
    Some(civil(&date))
}

/// The day by name if it is near.
pub fn near_text(date: CivilDate, today: CivilDate) -> String {
    match days_between(today, date) {
        -1 => "Yesterday".to_owned(),
        0 => "Today".to_owned(),
        1 => "Tomorrow".to_owned(),
        _ => text(date, date_format().unwrap_or("%-d %b %Y")),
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

/// Whether the user wants a clock with twelve hours.
pub fn twelve_hours() -> bool {
    let chosen = CHOSEN.with_borrow(|chosen| chosen.twelve_hours);
    chosen.unwrap_or_else(system_twelve_hours)
}

fn system_twelve_hours() -> bool {
    static TWELVE_HOURS: OnceLock<bool> = OnceLock::new();
    *TWELVE_HOURS.get_or_init(|| {
        const SCHEMA: &str = "org.gnome.desktop.interface";
        // Asking for settings that are not installed ends the app.
        let installed = gio::SettingsSchemaSource::default()
            .and_then(|source| source.lookup(SCHEMA, true))
            .is_some_and(|schema| schema.has_key("clock-format"));
        installed && gio::Settings::new(SCHEMA).string("clock-format") == "12h"
    })
}

/// The clock time in the format the user wants.
pub fn time_text(hour: i32, minute: i32) -> String {
    if twelve_hours() {
        // Not from the locale: many have no word for the halves of the day.
        let half = if hour < 12 { "AM" } else { "PM" };
        format!("{}:{minute:02} {half}", (hour + 11) % 12 + 1)
    } else {
        format!("{hour:02}:{minute:02}")
    }
}

/// Both times of an event on one day.
pub fn time_range(start: CivilDateTime, end: CivilDateTime) -> String {
    format!(
        "{} – {}",
        time_text(start.hour, start.minute),
        time_text(end.hour, end.minute)
    )
}

/// What the user typed as a time, in seconds from midnight. A bare hour up to twelve could mean
/// either half of the day on a clock with twelve hours.
pub fn parse_time(text: &str, twelve_hours: bool) -> Option<i64> {
    let text = text.trim().to_lowercase().replace('.', "");
    let (digits, half) = match text.find(['a', 'p']) {
        Some(at) => {
            let (digits, half) = text.split_at(at);
            let is_after = match half {
                "am" | "a" => false,
                "pm" | "p" => true,
                _ => return None,
            };
            (digits.trim_end(), Some(is_after))
        }
        None => (text.as_str(), None),
    };
    let number = |text: &str| -> Option<i64> {
        let is_number = (1..=2).contains(&text.len()) && text.bytes().all(|b| b.is_ascii_digit());
        is_number.then(|| text.parse().ok())?
    };
    let (hour, minute) = match digits.split_once(':') {
        Some((hour, minute)) if minute.len() == 2 => (number(hour)?, number(minute)?),
        Some(_) => return None,
        None => (number(digits)?, 0),
    };
    let hour = match half {
        Some(_) if !(1..=12).contains(&hour) => return None,
        Some(is_after) => hour % 12 + if is_after { 12 } else { 0 },
        None if twelve_hours && (1..=12).contains(&hour) => return None,
        None => hour,
    };
    (hour < 24 && minute < 60).then_some(hour * 3600 + minute * 60)
}

/// The time zones that the system knows and that a country uses, by name.
pub fn zones() -> Vec<String> {
    let table = std::fs::read_to_string("/usr/share/zoneinfo/zone.tab").unwrap_or_default();
    let mut zones: Vec<_> = table
        .lines()
        .filter(|line| !line.starts_with('#'))
        .filter_map(|line| line.split('\t').nth(2))
        .map(str::to_owned)
        .collect();
    zones.push("UTC".to_owned());
    zones.sort();
    zones.dedup();
    zones
}

/// Europe/Berlin (GMT+1)
pub fn zone_text(zone: &str, at: CivilDateTime) -> String {
    let name = zone.replace('_', " ");
    if matches!(zone, "UTC" | "Etc/UTC") {
        return "UTC".to_owned();
    }
    format!("{name} ({})", offset_text(zone, at))
}

fn in_zone(zone: &glib::TimeZone, at: CivilDateTime) -> Result<glib::DateTime, glib::BoolError> {
    glib::DateTime::new(
        zone,
        at.date.year,
        at.date.month,
        at.date.day,
        at.hour,
        at.minute,
        f64::from(at.second),
    )
}

/// GMT+1 or GMT+5:30, as it is in that zone at that time.
pub fn offset_text(zone: &str, at: CivilDateTime) -> String {
    let time = in_zone(&glib::TimeZone::new(Some(zone)), at);
    let minutes = time.map_or(0, |time| time.utc_offset().as_minutes());
    let sign = if minutes < 0 { '-' } else { '+' };
    let (hours, rest) = (minutes.abs() / 60, minutes.abs() % 60);
    match (hours, rest) {
        (0, 0) => "GMT".to_owned(),
        (_, 0) => format!("GMT{sign}{hours}"),
        _ => format!("GMT{sign}{hours}:{rest:02}"),
    }
}

/// 1 is Monday, 7 is Sunday.
pub fn first_weekday() -> i32 {
    let chosen = CHOSEN.with_borrow(|chosen| chosen.first_weekday);
    chosen.unwrap_or_else(region_weekday)
}

/// The first day of the week in the user's region: 1 is Monday, 7 is Sunday. GTK reads it the same
/// way for its own calendar but does not hand it out.
#[cfg(target_env = "gnu")]
fn region_weekday() -> i32 {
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
fn region_weekday() -> i32 {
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
    fn the_small_calendar_has_the_days_of_each_view() {
        for (date, first_weekday) in [(day(2027, 2, 28), 1), (day(2026, 8, 31), 7)] {
            let small = six_weeks(date, first_weekday);
            for mode in [Mode::Month, Mode::Week] {
                let days = mode.days(date, first_weekday);
                assert!(days.iter().all(|day| small.contains(day)));
            }
        }
    }

    #[test]
    fn a_step_never_skips_a_month() {
        assert_eq!(Mode::Month.step(day(2026, 1, 31), 1), day(2026, 2, 28));
        assert_eq!(Mode::Month.step(day(2026, 1, 31), -1), day(2025, 12, 31));
        assert_eq!(Mode::Week.step(day(2026, 12, 31), 1), day(2027, 1, 7));
    }

    #[test]
    fn a_week_is_named_by_its_days() {
        let title = |date| Mode::Week.title(date, 1);
        assert_eq!(title(day(2026, 12, 24)), "December 21–27, 2026");
        assert_eq!(title(day(2026, 12, 2)), "November 30 – December 6, 2026");
        assert_eq!(
            title(day(2027, 1, 1)),
            "December 28, 2026 – January 3, 2027"
        );
        assert_eq!(week_number(day(2026, 12, 21)), 52);
        assert_eq!(week_number(day(2026, 12, 28)), 53);
        assert_eq!(week_number(day(2027, 1, 4)), 1);
    }

    #[test]
    fn typed_times_are_understood() {
        for (typed, hour, minute) in [
            ("2:00 PM", 14, 0),
            ("2pm", 14, 0),
            ("12 am", 0, 0),
            ("12:30 p.m.", 12, 30),
            ("14:05", 14, 5),
        ] {
            let seconds = Some(hour * 3600 + minute * 60);
            assert_eq!(parse_time(typed, true), seconds, "{typed}");
        }
        assert_eq!(parse_time("9", false), Some(9 * 3600));
        // It could be the morning or the evening.
        assert_eq!(parse_time("9:00", true), None);
        for wrong in ["", "25:00", "12:60", "13pm", "1:2", "noon"] {
            assert_eq!(parse_time(wrong, false), None, "{wrong}");
        }
    }

    #[test]
    fn typed_dates_are_understood() {
        assert_eq!(parse_date(" 2026-12-24 "), Some(day(2026, 12, 24)));
        for wrong in ["", "2026-2-3", "2026-02-30", "24.12.2026", "2026-12-24-1"] {
            assert_eq!(parse_date(wrong), None, "{wrong}");
        }
    }

    #[test]
    fn a_zone_says_how_far_it_is_from_utc() {
        let noon = |month| CivilDateTime {
            date: day(2026, month, 1),
            hour: 12,
            minute: 0,
            second: 0,
        };
        assert_eq!(
            zone_text("Europe/Berlin", noon(12)),
            "Europe/Berlin (GMT+1)"
        );
        assert_eq!(offset_text("Europe/Berlin", noon(7)), "GMT+2");
        assert_eq!(offset_text("America/St_Johns", noon(12)), "GMT-3:30");
        assert_eq!(zone_text("UTC", noon(12)), "UTC");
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
    fn the_account_decides_what_the_user_chose() {
        let mut kept = KeptSettings {
            settings: silentsuite_core::DesktopSettings {
                time_format: "12h".to_owned(),
                first_day_of_week: "sunday".to_owned(),
                default_reminder: "15".to_owned(),
                default_timezone: "Asia/Tokyo".to_owned(),
                date_format: "DD.MM.YYYY".to_owned(),
                day_start_hour: 9,
                day_end_hour: 17,
                tasks_completed_expanded: false,
                tasks_cancelled_expanded: false,
                unsent: false,
                loaded: false,
            },
            chosen: vec!["timeFormat".to_owned(), "firstDayOfWeek".to_owned()],
        };
        assert!(follow(Some(&kept)));
        assert!(!follow(Some(&kept)));
        assert_eq!(time_text(19, 0), "7:00 PM");
        assert_eq!((first_weekday(), day_hours()), (7, (9, 17)));
        assert_eq!(shown_zone(), "Asia/Tokyo");
        assert_eq!(short_text(day(2026, 12, 24)), "24.12.2026");
        // The web app's defaults are not a choice.
        kept.chosen.clear();
        assert!(follow(Some(&kept)));
        assert_eq!(twelve_hours(), system_twelve_hours());
        assert_eq!(first_weekday(), region_weekday());
        assert!(follow(None));
        assert_eq!((shown_zone(), day_hours()), (device_zone(), (7, 23)));
    }

    #[test]
    fn the_first_weekday_is_a_weekday() {
        assert!((1..=7).contains(&first_weekday()));
    }
}

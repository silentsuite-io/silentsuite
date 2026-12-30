//! The alarms of events and tasks, following `packages/core/src/models/reminders.ts`.

use jiff::tz::TimeZone;

use super::{day_of, time_of, units, Duration, Event, Shown, When};
use crate::ical::{CalendarItem, Component};
use crate::reminders::Mark;
use crate::task::Task;
use crate::types::TaskDate;
use crate::zones::{
    civil_at, resolve_time_zone, wall_time_in_zone, wall_time_to_instant, DAY_MS, MAX_MS,
};

#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) enum Alarm {
    /// It rings once, also for a series.
    At(i64),
    /// Before or after each occurrence.
    From {
        is_end: bool,
        offset: i64,
        local_clock: bool,
    },
}

/// An alarm at the time it rings.
pub(crate) struct Ring<'a> {
    pub(crate) at: i64,
    /// Which of the alarms it is.
    pub(crate) index: usize,
    /// `None` for a task without a date, and for a series of which nothing is left.
    pub(crate) shown: Option<Shown<'a>>,
    /// False if it belongs to the whole series. Then `shown` is the occurrence nearest to it.
    pub(crate) is_of_shown: bool,
}

impl Alarm {
    /// Those that show something and whose time can be read.
    fn read_all(component: &Component, is_task: bool) -> Vec<Self> {
        let alarms = component.inner("VALARM").into_iter();
        // Each trigger requires a separate expansion. Keep the full stored
        // document but use the same scheduling bound as the web app.
        alarms
            .take(16)
            .filter_map(|alarm| Self::read(&alarm, is_task))
            .collect()
    }

    fn read(alarm: &Component, is_task: bool) -> Option<Self> {
        let mut is_shown = false;
        let mut trigger = None;
        // The last of two equal properties counts.
        for property in alarm.properties() {
            match property.name.as_str() {
                "ACTION" => is_shown = property.value.eq_ignore_ascii_case("DISPLAY"),
                "TRIGGER" => trigger = Some(property),
                _ => {}
            }
        }
        let trigger = trigger.filter(|_| is_shown)?;
        let parameter = |name: &str| {
            let value = trigger.parameter(name)?;
            Some(value.trim_matches('"').to_uppercase())
        };
        let (value, related) = (parameter("VALUE"), parameter("RELATED"));
        let is_one_of = |value: &Option<String>, known: [&str; 2]| {
            value.as_deref().is_none_or(|value| known.contains(&value))
        };
        if is_task
            && !(is_one_of(&value, ["DATE-TIME", "DURATION"])
                && is_one_of(&related, ["START", "END"]))
        {
            return None;
        }
        if value.as_deref() == Some("DATE-TIME") {
            return read_utc(trigger.value).map(Self::At);
        }
        Some(Self::From {
            is_end: related.as_deref() == Some("END"),
            offset: read_offset(trigger.value)?,
            local_clock: !is_task && parameter("X-SILENTSUITE-LOCAL").as_deref() == Some("TRUE"),
        })
    }
}

/// `None` for what is not a time in UTC that exists.
fn read_utc(text: &str) -> Option<i64> {
    let is_digits = |(at, byte): (usize, u8)| match at {
        8 => byte == b'T',
        15 => byte == b'Z',
        _ => byte.is_ascii_digit(),
    };
    if text.len() != 16 || !text.bytes().enumerate().all(is_digits) {
        return None;
    }
    let part = |from: usize, to: usize| text[from..to].parse::<i64>().ok();
    let (year, month, day) = (part(0, 4)?, part(4, 6)?, part(6, 8)?);
    let (hour, minute, second) = (part(9, 11)?, part(11, 13)?, part(13, 15)?);
    let midnight = civil_at(year, month - 1, day)?;
    let on = day_of(midnight);
    let exists = (i64::from(on.month), i64::from(on.day)) == (month, day)
        && hour < 24
        && minute < 60
        && second < 60;
    exists.then_some(midnight + ((hour * 60 + minute) * 60 + second) * 1000)
}

/// Of a duration with its sign, in milliseconds. A day has 24 hours here.
pub(crate) fn read_offset(text: &str) -> Option<i64> {
    let text = text.to_ascii_uppercase();
    let (sign, text) = match text.strip_prefix('-') {
        Some(text) => (-1, text),
        None => (1, text.strip_prefix('+').unwrap_or(&text)),
    };
    let text = text.strip_prefix('P')?;
    if text.is_empty() || text.ends_with('T') {
        return None;
    }
    let (days, time) = text.split_once('T').unwrap_or((text, ""));
    // Weeks stand alone.
    let days = if text.ends_with('W') {
        units(days, &[('W', 7)])?
    } else {
        units(days, &[('D', 1)])?
    };
    let seconds = units(time, &[('H', 3600), ('M', 60), ('S', 1)])?;
    Some(sign * (days * DAY_MS + seconds * 1000))
}

/// Without a known zone nobody can say when it is.
fn is_unknown(when: &When) -> bool {
    let zone = when.zone.as_deref();
    zone.is_some_and(|zone| resolve_time_zone(zone).is_none())
}

impl Event {
    pub(super) fn read_alarms(&mut self, main: &Component) {
        self.alarms = Alarm::read_all(main, false);
        if is_unknown(&self.start) {
            self.alarms.retain(|alarm| matches!(alarm, Alarm::At(_)));
        }
    }

    /// The alarms of a task that is still open, and the task as an event that ends when it is due.
    /// `None` if it has no date.
    pub(crate) fn of_task(item: &CalendarItem) -> (Vec<Alarm>, Option<Self>) {
        let mut alarms = Alarm::read_all(&item.main, true);
        if alarms.is_empty() || !Task::is_open(&item.main) {
            return (Vec::new(), None);
        }
        let as_event = |component: &Component| {
            let mut event = component.clone();
            event.remove("DTEND");
            event.rename("DUE", "DTEND");
            event
        };
        let mut main = as_event(&item.main);
        let has_start = main.property("DTSTART").is_some();
        if !has_start {
            // It does not repeat then.
            main.remove("RRULE");
            if let Some(end) = main.property("DTEND").map(|end| end.value.to_owned()) {
                main.set("DTSTART", format!("DTSTART:{end}"));
            }
        }
        let Some(mut event) = Self::read_component(&main) else {
            alarms.retain(|alarm| matches!(alarm, Alarm::At(_)));
            return (alarms, None);
        };
        if let Some(end) = event.end.clone().filter(|_| !has_start) {
            event.start = end;
        }
        // A zone next to a date or a time in UTC means nothing.
        let is_known = |when: &mut When| {
            let is_known = when.is_date() || when.is_utc() || !is_unknown(when);
            if when.is_date() || when.is_utc() || !is_known {
                when.zone = None;
            }
            is_known
        };
        let is_start_known = is_known(&mut event.start);
        let is_end_known = event.end.as_mut().is_none_or(is_known) && is_start_known;
        let has_length = event.duration.as_deref();
        let has_length =
            has_length.is_some_and(|text| Duration::read(text, event.all_day).is_some());
        let has_end = event.end.is_some() || has_length;
        alarms.retain(|alarm| match alarm {
            Alarm::At(_) => true,
            Alarm::From { is_end: true, .. } => is_end_known && has_end,
            Alarm::From { is_end: false, .. } => is_start_known && has_start,
        });
        if event.rule.is_some() {
            let changed = item.overrides.iter().filter_map(|component| {
                let mut changed = as_event(component);
                if !Task::is_open(component) {
                    changed.set("STATUS", "STATUS:CANCELLED".to_owned());
                }
                Self::read_component(&changed)
            });
            event.overrides = changed.collect();
        }
        (alarms, Some(event))
    }

    /// Whether it starts, or ends, by the clock of the device, whatever its zone.
    fn is_by_the_clock(&self, is_end: bool) -> bool {
        match self.end.as_ref().filter(|_| is_end && self.rule.is_none()) {
            Some(end) if end.is_date() => true,
            Some(end) => !end.is_utc() && end.zone.is_none() && self.zone().is_none(),
            // The end of an occurrence is so long after its start.
            None => self.repeat_zone().is_none(),
        }
    }
}

/// What rings after `after` and up to `until`. `event` has the dates. `host` is this device's zone.
pub(crate) fn rings<'a>(
    alarms: &[Alarm],
    event: Option<&'a Event>,
    after: Mark,
    until: i64,
    host: &TimeZone,
) -> Vec<Ring<'a>> {
    let mut rings = Vec::new();
    if event.is_some_and(|event| event.cancelled) {
        return rings;
    }
    let by_the_clock = after.by_the_clock(host);
    for (index, alarm) in alarms.iter().enumerate() {
        let (is_end, offset, local_clock) = match *alarm {
            Alarm::At(at) => {
                if after.at < at && at <= until {
                    let near = |event: &'a Event| {
                        let key = event.key(at, host);
                        event.shown_near(Some(key), host)
                    };
                    rings.push(Ring {
                        at,
                        index,
                        shown: event.and_then(near),
                        is_of_shown: event.is_some_and(|event| !event.repeats()),
                    });
                }
                continue;
            }
            Alarm::From {
                is_end,
                offset,
                local_clock,
            } => (is_end, offset, local_clock),
        };
        let Some(event) = event else {
            continue;
        };
        let local = local_clock && event.all_day && !is_end;
        // An elapsed offset alone could miss the date entirely when the
        // clocks change inside a narrow reminder window.
        let margin = if local { 2 * DAY_MS } else { 0 };
        let range = after.at.min(by_the_clock) - offset - margin..until - offset + margin + 1;
        if range.is_empty() || range.start < -MAX_MS || range.end > MAX_MS {
            continue;
        }
        let anchor = |start: i64, end: i64| if is_end { end } else { start };
        let is_wanted = |start: i64, end: i64| range.contains(&anchor(start, end));
        for occurrence in event.occurrences(&range, host, is_wanted) {
            let at = if local {
                let wall = wall_time_in_zone(host, occurrence.start);
                wall_time_to_instant(host, wall.div_euclid(DAY_MS) * DAY_MS + offset)
            } else {
                anchor(occurrence.start, occurrence.end) + offset
            };
            let after = if local || occurrence.event.is_by_the_clock(is_end) {
                by_the_clock
            } else {
                after.at
            };
            if after < at && at <= until {
                rings.push(Ring {
                    at,
                    index,
                    shown: Some(occurrence),
                    is_of_shown: true,
                });
            }
        }
    }
    rings
}

impl Shown<'_> {
    /// When a task is due. For an occurrence that does not say it itself, as the series does.
    fn due(&self) -> Option<&When> {
        self.event.end.as_ref().or(self.series.end.as_ref())
    }

    /// Whether it still goes on or is to come. A task that is due on a day has the whole day.
    pub(crate) fn is_ahead(&self, is_task: bool, now: i64, host: &TimeZone) -> bool {
        let is_day = is_task && self.due().is_some_and(When::is_date);
        let end = if is_day {
            wall_time_to_instant(host, wall_time_in_zone(host, self.end) + DAY_MS)
        } else {
            self.end
        };
        end > now
    }

    /// When it starts. For a task when it is due, if it says so.
    pub(crate) fn when(
        &self,
        is_task: bool,
        host: &TimeZone,
        zone: &TimeZone,
        zone_name: &str,
    ) -> TaskDate {
        let (at, is_day) = match self.due().filter(|_| is_task) {
            Some(due) => (self.end, due.is_date()),
            None => (self.start, self.event.all_day),
        };
        if is_day {
            return TaskDate::Day {
                on: day_of(wall_time_in_zone(host, at)),
            };
        }
        TaskDate::Timed {
            at: time_of(wall_time_in_zone(zone, at)),
            zone: Some(zone_name.to_owned()),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_the_first_sixteen_alarm_slots_are_scheduled() {
        let alarm = "BEGIN:VALARM\r\nACTION:DISPLAY\r\nTRIGGER:-PT15M\r\nEND:VALARM\r\n";
        let content = format!(
            "BEGIN:VCALENDAR\r\nVERSION:2.0\r\nBEGIN:VEVENT\r\nUID:1\r\nDTSTART:20260308T140000Z\r\n\
             {}END:VEVENT\r\nEND:VCALENDAR\r\n",
            alarm.repeat(20)
        );
        let event = Event::read(&content).unwrap();
        assert_eq!(event.alarms.len(), 16);
        let document = crate::ical::Document::read(&content, "VEVENT").unwrap();
        assert_eq!(document.main().inner("VALARM").len(), 20);
    }

    #[test]
    fn chosen_hours_follow_the_clock_but_imported_durations_stay_elapsed() {
        let host = TimeZone::get("America/New_York").unwrap();
        for (day, offset, expected) in [
            ("20260308", "PT9H", "20260308T130000Z"),
            ("20261101", "PT9H", "20261101T140000Z"),
            ("20260311", "-PT159H", "20260304T140000Z"),
            ("20261104", "-PT159H", "20261028T130000Z"),
        ] {
            for rule in ["", "RRULE:FREQ=DAILY;COUNT=3\r\n"] {
                let trigger = format!("TRIGGER;X-SILENTSUITE-LOCAL=TRUE:{offset}");
                check(&host, day, rule, &trigger, expected);
            }
        }
        check(&host, "20260308", "", "TRIGGER:PT9H", "20260308T140000Z");
    }

    fn check(host: &TimeZone, day: &str, rule: &str, trigger: &str, expected: &str) {
        let content = format!(
            "BEGIN:VCALENDAR\r\nVERSION:2.0\r\nBEGIN:VEVENT\r\nUID:1\r\nDTSTART;VALUE=DATE:{day}\r\n\
             {rule}BEGIN:VALARM\r\nACTION:DISPLAY\r\n{trigger}\r\nEND:VALARM\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n"
        );
        let event = Event::read(&content).unwrap();
        let at = read_utc(expected).unwrap();
        let after = Mark::new(at - 1000, host);
        let found = rings(&event.alarms, Some(&event), after, at + 1000, host);
        assert_eq!(found.len(), 1, "{day} {rule} {trigger}");
        assert_eq!(found[0].at, at);
    }
}

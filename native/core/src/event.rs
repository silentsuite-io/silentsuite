//! Stored events and the times they take place, following
//! `packages/core/src/models/calendar-event.ts` and `event-occurrences.ts`.
//!
//! All-day events and events without a time zone have no instant of their own. As in the web app
//! they are read in `host`, the zone the calendar is shown in.

pub(crate) mod alarms;
pub(crate) mod edit;
pub(crate) mod kept;
mod reminders;

use std::ops::Range;

use alarms::Alarm;
use jiff::tz::TimeZone;

use crate::ical::{CalendarItem, Component, Property};
use crate::recurrence::{expand, Series};
use crate::types::*;
use crate::zones::{
    civil_at, decode_time_zone, fields, resolve_time_zone, wall_time_in_zone, wall_time_to_instant,
    DAY_MS, MAX_MS,
};

/// A date or time as written.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct When {
    value: String,
    /// The TZID, which may be a name nobody knows.
    pub(crate) zone: Option<String>,
}

impl When {
    pub(crate) fn read(value: &str, property: &Property) -> Self {
        // Everything but digits and the two letters is left out, as the web app does.
        let value = value
            .chars()
            .filter(|c| c.is_ascii_digit() || "TZ".contains(*c));
        Self {
            value: value.collect(),
            zone: property
                .parameter("TZID")
                .map(|zone| decode_time_zone(zone).to_owned()),
        }
    }

    pub(crate) fn is_date(&self) -> bool {
        self.value.len() <= 8
    }

    pub(crate) fn is_utc(&self) -> bool {
        self.value.ends_with('Z')
    }

    pub(crate) fn civil(&self) -> Option<i64> {
        let part = |from: usize, to: usize| -> Option<i64> {
            let text = self.value.get(from..to.min(self.value.len()))?;
            let digits = text.trim_end_matches(|c: char| !c.is_ascii_digit());
            digits.parse().ok()
        };
        let day = civil_at(part(0, 4)?, part(4, 6)? - 1, part(6, 8)?)?;
        if self.is_date() {
            return Some(day);
        }
        let seconds = (part(9, 11)? * 60 + part(11, 13)?) * 60 + part(13, 15)?;
        Some(day + seconds * 1000)
    }

    /// `zone` is for a time that names none itself.
    pub(crate) fn instant(&self, zone: Option<&str>, host: &TimeZone) -> Option<i64> {
        let civil = self.civil()?;
        if self.is_date() {
            return Some(wall_time_to_instant(host, civil));
        }
        if self.is_utc() {
            return Some(civil);
        }
        let zone = self.zone.as_deref().or(zone).map(known_zone);
        Some(wall_time_to_instant(zone.as_ref().unwrap_or(host), civil))
    }
}

/// A name nobody knows counts as UTC, never as the zone of this device.
fn known_zone(name: &str) -> TimeZone {
    resolve_time_zone(name).unwrap_or(TimeZone::UTC)
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct Event {
    pub(crate) generated_uid: bool,
    pub(crate) title: Option<String>,
    location: Option<String>,
    pub(crate) labels: Vec<String>,
    has_guests: bool,
    chose_utc: bool,
    description: Option<String>,
    cancelled: bool,
    all_day: bool,
    start: When,
    end: Option<When>,
    duration: Option<String>,
    rule: Option<String>,
    /// `RDATE`, which is kept but not shown yet, as in the web app. Sorted, as written.
    more_dates: Vec<String>,
    /// The same for `EXRULE`.
    fewer_dates: Vec<String>,
    excluded: Vec<When>,
    pub(crate) alarms: Vec<Alarm>,
    stored_alarms: Vec<Component>,
    /// Only for a changed occurrence: the time the series had it at.
    replaces: Option<When>,
    overrides: Vec<Event>,
}

/// One appearance. `start` and `end` are instants.
pub(crate) struct Shown<'a> {
    /// Names the occurrence within its series. `None` for an event that does not repeat.
    pub(crate) key: Option<i64>,
    start: i64,
    end: i64,
    /// The event or its changed occurrence.
    event: &'a Event,
    series: &'a Event,
}

impl Event {
    /// `None` for content that is not an event with a readable start.
    pub(crate) fn read(content: &str) -> Option<Self> {
        let item = CalendarItem::read(content, "VEVENT")?;
        let mut event = Self::read_component(&item.main)?;
        event.read_alarms(&item.main);
        if event.rule.is_some() {
            event.overrides = item
                .overrides
                .iter()
                .filter_map(Self::read_component)
                .collect();
        }
        Some(event)
    }

    fn read_component(component: &Component) -> Option<Self> {
        // The last of two equal properties counts.
        let mut start = None;
        let mut event = Self {
            generated_uid: false,
            title: None,
            location: None,
            labels: Vec::new(),
            has_guests: false,
            chose_utc: false,
            description: None,
            cancelled: false,
            all_day: false,
            start: When {
                value: String::new(),
                zone: None,
            },
            end: None,
            duration: None,
            rule: None,
            more_dates: Vec::new(),
            fewer_dates: Vec::new(),
            excluded: Vec::new(),
            alarms: Vec::new(),
            stored_alarms: component.inner("VALARM"),
            replaces: None,
            overrides: Vec::new(),
        };
        let filled = |value: &str| (!value.is_empty()).then(|| value.to_owned());
        for property in component.properties() {
            let value = property.value;
            match property.name.as_str() {
                "UID" => event.generated_uid = crate::birthdays::generated(value),
                "ATTENDEE" => event.has_guests = true,
                "SUMMARY" => event.title = Some(property.text()),
                "LOCATION" => event.location = Some(property.text()),
                "CATEGORIES" => {
                    let labels = property.texts().map(|label| label.trim().to_owned());
                    event
                        .labels
                        .extend(labels.filter(|label| !label.is_empty()));
                }
                "X-SILENTSUITE-TZID" => {
                    let zone = value.to_ascii_uppercase();
                    let name = zone.strip_prefix("ETC/").unwrap_or(&zone);
                    event.chose_utc |= matches!(name, "UTC" | "UCT" | "UNIVERSAL" | "ZULU");
                }
                "DESCRIPTION" => event.description = Some(property.text()),
                "STATUS" => event.cancelled = value.eq_ignore_ascii_case("CANCELLED"),
                "DTSTART" => {
                    event.all_day = property.parameter("VALUE") == Some("DATE") || value.len() == 8;
                    start = Some(When::read(value, &property));
                }
                "DTEND" => event.end = filled(value).map(|end| When::read(&end, &property)),
                "DURATION" => event.duration = filled(value),
                "RRULE" => event.rule = filled(value),
                "RDATE" => {
                    let zone = property.parameter("TZID").unwrap_or_default();
                    let dates = value.split(',').map(|date| format!("{zone}:{date}"));
                    event.more_dates.extend(dates);
                }
                "EXRULE" => event.fewer_dates.push(value.to_uppercase()),
                "EXDATE" => event
                    .excluded
                    .extend(value.split(',').map(|date| When::read(date, &property))),
                "RECURRENCE-ID" => event.replaces = Some(When::read(value, &property)),
                _ => {}
            }
        }
        event.more_dates.sort();
        event.fewer_dates.sort();
        // A deleted occurrence may only say which one it is.
        let own = || event.replaces.clone().filter(|_| event.cancelled);
        event.start = start.or_else(own)?;
        event.start.civil()?;
        if let Some(end) = &event.end {
            end.civil()?;
        }
        Some(event)
    }

    pub(crate) fn repeats(&self) -> bool {
        self.rule.is_some()
    }

    pub(crate) fn has_hidden_dates(&self) -> bool {
        !self.more_dates.is_empty() && self.rule.is_none()
    }

    fn is_floating(&self) -> bool {
        !self.all_day && self.start.zone.is_none() && !self.start.is_utc()
    }

    /// The zone its times are in when they name none themselves.
    fn zone(&self) -> Option<&str> {
        self.start.zone.as_deref().filter(|_| !self.all_day)
    }

    /// The zone the start's wall clock repeats in. `None` is the host's.
    fn repeat_zone(&self) -> Option<&str> {
        if self.all_day || self.is_floating() {
            None
        } else {
            Some(self.zone().unwrap_or("UTC"))
        }
    }

    // A series can have every date excluded. Build the pending editor
    // draft from its master anyway. A missing draft denotes a deletion.
    pub(crate) fn import_draft(&self, list: &str, host: &TimeZone) -> EventDraft {
        let start = self.start_at(host);
        Shown {
            key: None,
            start,
            end: self.end_from(start, host),
            event: self,
            series: self,
        }
        .draft(list, host)
    }

    fn start_at(&self, host: &TimeZone) -> i64 {
        self.start
            .instant(self.zone(), host)
            .expect("checked when it was read")
    }

    /// The wall clock times of the first start and end.
    fn first_times(&self, host: &TimeZone) -> (i64, i64) {
        let zone = self.repeat_zone().map(known_zone);
        let start = self.start.civil().expect("checked when it was read");
        if let Some(end) = self.end.as_ref().filter(|e| self.all_day && e.is_date()) {
            let end = end.civil().expect("checked when it was read");
            return (start, end.max(start));
        }
        let end = self.end_from(self.start_at(host), host);
        let end = wall_time_in_zone(zone.as_ref().unwrap_or(host), end);
        (start, end.max(start))
    }

    /// The end of the event if it started at `start`. A length in days or weeks keeps the wall
    /// clock when the clocks change; an end that is written as a time gives a fixed length.
    fn end_from(&self, start: i64, host: &TimeZone) -> i64 {
        if let Some(end) = &self.end {
            // DATE ends are exclusive calendar boundaries, even across a clock change.
            if self.all_day && end.is_date() {
                let first = self.start.civil().expect("checked when it was read");
                let span = end.civil().expect("checked when it was read") - first;
                // Midnight can be skipped. Do not carry its replacement hour into the end.
                let date = wall_time_in_zone(host, start).div_euclid(DAY_MS) * DAY_MS;
                return wall_time_to_instant(host, date + span);
            }
            let first = self.start_at(host);
            let end = end.instant(self.zone(), host);
            return start + end.map_or(0, |end| end - first);
        }
        let zone = self.repeat_zone().map(known_zone);
        let zone = zone.as_ref().unwrap_or(host);
        let Some(length) = self.length() else {
            return start;
        };
        if self.all_day {
            // A skipped midnight can start at 01:00, but the next date still starts at midnight.
            let date = wall_time_in_zone(host, start).div_euclid(DAY_MS) * DAY_MS;
            return wall_time_to_instant(host, date + length.days * DAY_MS);
        }
        length.after(start, zone)
    }

    fn length(&self) -> Option<Duration> {
        match &self.duration {
            Some(duration) => Duration::read(duration, self.all_day),
            None if self.all_day => Some(Duration { days: 1, ms: 0 }),
            None => None,
        }
    }

    fn series<'a>(&'a self, host: &'a TimeZone) -> Option<Series<'a>> {
        Some(Series {
            rule: self.rule.as_deref()?,
            start: self.start_at(host),
            host,
            zone: self.repeat_zone(),
            start_wall_clock: self
                .zone()
                .filter(|_| !self.start.is_utc())
                .and_then(|_| self.start.value.get(..15)),
        })
    }

    /// Whether there is any occurrence. The start is always one, unless it was deleted. The next one
    /// can be many years later.
    fn takes_place(&self, host: &TimeZone) -> bool {
        let Some(series) = self.series(host) else {
            return true;
        };
        let replaced = self.replaced(host);
        if replaced.iter().any(|(_, changed)| !changed.cancelled) {
            return true;
        }
        let mut excluded = self.excluded(host);
        excluded.extend(replaced.iter().map(|(instance, _)| *instance));
        // Most are found in the first year.
        let ends = [series.start + 366 * DAY_MS, MAX_MS];
        ends.into_iter()
            .any(|end| !expand(&series, series.start, end, &excluded).is_empty())
    }

    fn excluded(&self, host: &TimeZone) -> Vec<i64> {
        self.excluded
            .iter()
            .filter_map(|date| date.instant(self.zone(), host))
            .collect()
    }

    /// The changed occurrences with the instant each one takes the place of.
    fn replaced(&self, host: &TimeZone) -> Vec<(i64, &Event)> {
        let zone = self.start.zone.as_deref();
        self.overrides
            .iter()
            .filter_map(|event| Some((event.replaces.as_ref()?.instant(zone, host)?, event)))
            .collect()
    }

    /// A changed occurrence ends as it says, or else lasts as long as the series' occurrences.
    /// One that became a whole day in a series of times lasts that day.
    fn end_of_override(&self, changed: &Event, start: i64, host: &TimeZone) -> i64 {
        if changed.end.is_some() || changed.duration.is_some() || (changed.all_day && !self.all_day)
        {
            changed.end_from(start, host)
        } else if self.all_day && !changed.all_day {
            // Days follow the override's clock. An explicit end gives an elapsed length.
            if self.end.is_none() {
                return self.length().map_or(start, |days| days.after(start, host));
            }
            let first = self.start_at(host);
            start + (self.end_from(first, host) - first)
        } else {
            self.end_from(start, host)
        }
    }

    /// Names an occurrence. Dates and times without a zone are named by what they say, which stays
    /// the same when the device's zone changes.
    fn key(&self, instance: i64, host: &TimeZone) -> i64 {
        if self.repeat_zone().is_none() {
            wall_time_in_zone(host, instance)
        } else {
            instance
        }
    }

    pub(crate) fn search_result(
        &self,
        query: &str,
        today: i64,
        host: &TimeZone,
    ) -> Option<Shown<'_>> {
        let categories = self.labels.join(" ");
        let text = [&self.title, &self.description, &self.location];
        let mut fields = text.into_iter().flatten().chain([&categories]);
        if !fields.any(|part| crate::lists::folded(part).contains(query)) {
            return None;
        }
        if self.rule.is_none() {
            if self.cancelled && self.replaces.is_some() {
                return None;
            }
            return self.occurrence(None, host);
        }
        // Like the web calendar, look further only for a sparse or finished series.
        for days in [366, 36_600] {
            let range = today..today + days * DAY_MS;
            let next = self
                .shown_in(&range, host)
                .into_iter()
                .min_by_key(|one| one.start);
            if let Some(one) = next {
                return Some(one);
            }
        }
        let first = self.start_at(host);
        if first >= today {
            return None;
        }
        self.shown_in(&(first..today), host)
            .into_iter()
            .max_by_key(|one| one.start)
    }

    /// Everything that touches `range`, which are instants.
    pub(crate) fn shown_in(&self, range: &Range<i64>, host: &TimeZone) -> Vec<Shown<'_>> {
        let touches = |start: i64, end: i64| {
            // Something without a length at the start of the range has no part of it, but shows.
            start < range.end && (end > range.start || start >= range.start)
        };
        let mut shown = self.occurrences(range, host, touches);
        let start = self.start_at(host);
        if self.rule.is_some() && self.end_from(start, host) < start {
            shown.retain(|one| !std::ptr::eq(one.event, self));
        }
        shown
    }

    /// Those with a start and an end that `is_wanted`. One of the two has to be in `range`, or the
    /// range between them. A task can be due before it starts.
    fn occurrences(
        &self,
        range: &Range<i64>,
        host: &TimeZone,
        is_wanted: impl Fn(i64, i64) -> bool,
    ) -> Vec<Shown<'_>> {
        let start = self.start_at(host);
        let Some(series) = self.series(host) else {
            let end = self.end_from(start, host);
            // A cancelled occurrence that is stored alone only hides something.
            let hides = self.cancelled && self.replaces.is_some();
            return (!hides && is_wanted(start, end))
                .then_some(Shown {
                    key: None,
                    start,
                    end,
                    event: self,
                    series: self,
                })
                .into_iter()
                .collect();
        };
        let mut shown = Vec::new();
        let mut hidden = Vec::new();
        for (instance, changed) in self.replaced(host) {
            hidden.push(instance);
            let start = changed.start_at(host);
            let end = self.end_of_override(changed, start, host);
            if !changed.cancelled && is_wanted(start, end) {
                shown.push(Shown {
                    key: Some(self.key(instance, host)),
                    start,
                    end,
                    event: changed,
                    series: self,
                });
            }
        }
        let length = self.end_from(start, host) - start;
        // An occurrence can be longer than the first one when the clocks change.
        let from = start.max(range.start - length.max(0) - DAY_MS);
        let to = range.end - length.min(0);
        for at in expand(&series, from, to, &self.excluded(host)) {
            let end = self.end_from(at, host);
            if !hidden.contains(&at) && is_wanted(at, end) {
                shown.push(Shown {
                    key: Some(self.key(at, host)),
                    start: at,
                    end,
                    event: self,
                    series: self,
                });
            }
        }
        shown
    }

    /// The occurrence with this key, wherever a change has moved it.
    pub(crate) fn occurrence(&self, key: Option<i64>, host: &TimeZone) -> Option<Shown<'_>> {
        let (Some(series), Some(key)) = (self.series(host), key) else {
            let start = self.start_at(host);
            return (key.is_none() && self.rule.is_none()).then(|| Shown {
                key: None,
                start,
                end: self.end_from(start, host),
                event: self,
                series: self,
            });
        };
        for (instance, changed) in self.replaced(host) {
            if self.key(instance, host) == key {
                let start = changed.start_at(host);
                return (!changed.cancelled).then(|| Shown {
                    key: Some(key),
                    start,
                    end: self.end_of_override(changed, start, host),
                    event: changed,
                    series: self,
                });
            }
        }
        let at = if self.repeat_zone().is_none() {
            wall_time_to_instant(host, key)
        } else {
            key
        };
        let found = expand(&series, at, at, &self.excluded(host));
        (found == [at]).then(|| Shown {
            key: Some(key),
            start: at,
            end: self.end_from(at, host),
            event: self,
            series: self,
        })
    }

    fn repeat_rule(&self, host: &TimeZone) -> RepeatRule {
        match &self.rule {
            None if !self.more_dates.is_empty() => RepeatRule::Custom,
            None => RepeatRule::Never,
            Some(_) if !self.more_dates.is_empty() => RepeatRule::Custom,
            Some(rule) => read_rule(rule, self, host)
                .or_else(|| read_pattern(rule, self, host))
                .unwrap_or(RepeatRule::Custom),
        }
    }
}

impl Shown<'_> {
    pub(crate) fn title(&self) -> &str {
        let title = self.event.title.as_deref().or(self.series.title.as_deref());
        // The web app's word for an event without a title.
        title
            .filter(|title| !title.is_empty())
            .unwrap_or("Untitled")
    }

    pub(crate) fn location(&self) -> &str {
        let location = &self.event.location;
        location
            .as_deref()
            .or(self.series.location.as_deref())
            .unwrap_or_default()
    }

    pub(crate) fn future_changes(&self, content: &str, host: &TimeZone) -> Option<u32> {
        let first = self.series.start_at(host);
        if !self.can_move()
            || self.key.is_none()
            || self.start <= first
            || self.event.replaces.is_some()
            || !self.series.fewer_dates.is_empty()
        {
            return None;
        }
        // Preview the exact cut only when opening a candidate in the editor.
        // Saving repeats this check against the current revision.
        let stamp = edit::Stamp {
            uid: "preview",
            now: self.start,
            host,
        };
        edit::truncate(content, self.key?, &stamp).ok()?;
        let count = self
            .series
            .replaced(host)
            .iter()
            .filter(|(at, _)| *at >= self.start)
            .count();
        u32::try_from(count).ok()
    }

    pub(crate) fn can_move(&self) -> bool {
        !self.series.has_hidden_dates()
            && !self.series.has_guests
            && !self.series.overrides.iter().any(|one| one.has_guests)
    }

    pub(crate) fn notes_start(&self) -> String {
        self.event
            .description
            .as_ref()
            .or(self.series.description.as_ref())
            .map(|text| text.chars().take(200).collect())
            .unwrap_or_default()
    }

    pub(crate) fn labels(&self) -> Vec<String> {
        if self.event.labels.is_empty() {
            self.series.labels.clone()
        } else {
            self.event.labels.clone()
        }
    }

    pub(crate) fn own_zone(&self) -> Option<String> {
        // A Z by itself means an instant, not a request for a UTC badge.
        if let Some(name) = self.event.zone() {
            return Some(name.to_owned());
        }
        let utc = self.event.chose_utc && self.event.start.is_utc() && !self.event.all_day;
        utc.then(|| "UTC".to_owned())
    }

    /// Seen in `host`, which is called `name`.
    pub(crate) fn span(&self, host: &TimeZone, name: &str) -> EventSpan {
        self.span_from(host, || Some(name.to_owned()))
    }

    fn span_from(&self, host: &TimeZone, zone: impl FnOnce() -> Option<String>) -> EventSpan {
        let start = wall_time_in_zone(host, self.start);
        if self.event.all_day {
            // Subtract before converting. An exclusive end at a skipped midnight reads as 01:00.
            let last = (self.end - 1).max(self.start);
            EventSpan::AllDay {
                first_day: day_of(start),
                last_day: day_of(wall_time_in_zone(host, last)),
            }
        } else {
            let end = wall_time_in_zone(host, self.end);
            EventSpan::Timed {
                start: time_of(start),
                end: time_of(end.max(start)),
                zone: zone(),
            }
        }
    }

    /// For the editor, in the event's own zone.
    pub(crate) fn draft(&self, calendar_id: &str, host: &TimeZone) -> EventDraft {
        // UTC is only a display fallback. Keep an unresolved name in the editor.
        let written = self.event.repeat_zone();
        let zone = written.and_then(resolve_time_zone);
        let fallback = TimeZone::UTC;
        let own = match written {
            None => host,
            Some(_) => zone.as_ref().unwrap_or(&fallback),
        };
        let span = self.span_from(own, || match &zone {
            Some(zone) => Some(zone_name(zone, self.event.zone())),
            None => written.map(str::to_owned),
        });
        let text = |own: &Option<String>, series: &Option<String>| {
            own.as_ref()
                .or(series.as_ref())
                .cloned()
                .unwrap_or_default()
        };
        let (event, series) = (self.event, self.series);
        EventDraft {
            reminders: reminders::rows(&event.stored_alarms, event.all_day),
            labels: (!event.labels.is_empty() || !series.labels.is_empty()).then(|| self.labels()),
            calendar_id: calendar_id.to_owned(),
            title: text(&event.title, &series.title),
            location: text(&event.location, &series.location),
            description: text(&event.description, &series.description),
            span,
            repeat: series.repeat_rule(host),
        }
    }
}

/// An offset has no name, so it is given as it was written. So is UTC, which has two.
pub(crate) fn zone_name(zone: &TimeZone, written: Option<&str>) -> String {
    let name = zone.iana_name().filter(|name| *name != "Etc/UTC");
    name.or(written).unwrap_or("UTC").to_owned()
}

pub(crate) fn day_of(civil: i64) -> CivilDate {
    let day = fields(civil);
    let small = |number: i64| i32::try_from(number).unwrap_or_default();
    CivilDate {
        year: small(day.year),
        month: small(day.month + 1),
        day: small(day.day),
    }
}

pub(crate) fn time_of(civil: i64) -> CivilDateTime {
    let seconds = i32::try_from(fields(civil).time / 1000).unwrap_or_default();
    CivilDateTime {
        date: day_of(civil),
        hour: seconds / 3600,
        minute: seconds / 60 % 60,
        second: seconds % 60,
    }
}

struct Duration {
    days: i64,
    ms: i64,
}

impl Duration {
    /// `None` for one that is empty, negative or not readable, or that has a time part on an
    /// all-day event.
    fn read(text: &str, all_day: bool) -> Option<Self> {
        let text = text.to_ascii_uppercase();
        let text = text.strip_prefix('+').unwrap_or(&text).strip_prefix('P')?;
        let (days, time) = match text.split_once('T') {
            Some((days, time)) => (days, Some(time)),
            None => (text, None),
        };
        let days = units(days, &[('W', 7), ('D', 1)])?;
        let seconds = units(
            time.unwrap_or_default(),
            &[('H', 3600), ('M', 60), ('S', 1)],
        )?;
        let usable = days + seconds > 0 && !(all_day && seconds > 0);
        usable.then_some(Self {
            days,
            ms: seconds * 1000,
        })
    }

    fn after(&self, start: i64, zone: &TimeZone) -> i64 {
        let day = if self.days == 0 {
            start
        } else {
            wall_time_to_instant(zone, wall_time_in_zone(zone, start) + self.days * DAY_MS)
        };
        day + self.ms
    }
}

/// Adds up numbers with units, which come in the order given and at most once.
fn units(mut text: &str, units: &[(char, i64)]) -> Option<i64> {
    /// Longer than any event, and small enough to calculate with.
    const MOST: i64 = 100_000_000;
    let mut total = 0;
    for (unit, size) in units {
        if let Some((number, rest)) = text.split_once(*unit) {
            if number.is_empty() || !number.bytes().all(|byte| byte.is_ascii_digit()) {
                return None;
            }
            total += number
                .parse::<i64>()
                .ok()
                .filter(|number| *number <= MOST)?
                * size;
            text = rest;
        }
    }
    text.is_empty().then_some(total)
}

/// Keep the day selectors of a stored rule. Unsupported clauses, additional
/// dates and ambiguous limits must stay opaque, including on an offline retry.
fn read_pattern(rule: &str, event: &Event, host: &TimeZone) -> Option<RepeatRule> {
    if !event.fewer_dates.is_empty()
        || event.has_guests
        || event.overrides.iter().any(|e| e.has_guests)
    {
        return None;
    }
    let mut simple = Vec::new();
    let mut seen = std::collections::BTreeSet::new();
    let mut ordinal = 0;
    let weekday = |d: &str| matches!(d, "MO" | "TU" | "WE" | "TH" | "FR" | "SA" | "SU");
    let valid = |v: &str, max: i32| {
        v.parse::<i32>()
            .is_ok_and(|n| n != 0 && (-max..=max).contains(&n))
    };
    for part in rule.split(';') {
        let (key, value) = part.split_once('=')?;
        let key = key.to_ascii_uppercase();
        if !seen.insert(key.clone()) || value.is_empty() {
            return None;
        }
        let value = value.to_ascii_uppercase();
        match key.as_str() {
            "FREQ" | "INTERVAL" | "COUNT" | "UNTIL" => simple.push(part),
            "WKST" if weekday(&value) => {}
            "BYMONTHDAY" if value.split(',').all(|day| valid(day, 31)) => {}
            "BYMONTH"
                if value
                    .split(',')
                    .all(|m| m.parse::<u8>().is_ok_and(|n| (1..=12).contains(&n))) => {}
            "BYSETPOS" if value.split(',').all(|pos| valid(pos, 366)) => {}
            "BYDAY" => {
                for day in value.split(',') {
                    if weekday(day) {
                        continue;
                    }
                    let (nth, day) = day.split_at_checked(day.len().checked_sub(2)?)?;
                    if !valid(nth, 53) || !weekday(day) {
                        return None;
                    }
                    ordinal = ordinal.max(nth.parse::<i32>().ok()?.abs());
                }
            }
            _ => return None,
        }
    }
    if (seen.contains("COUNT") && seen.contains("UNTIL"))
        || (seen.contains("BYSETPOS") && !seen.contains("BYDAY") && !seen.contains("BYMONTHDAY"))
    {
        return None;
    }
    let RepeatRule::Every {
        frequency,
        interval,
        ends,
        ..
    } = read_rule(&simple.join(";"), event, host)?
    else {
        return None;
    };
    match frequency {
        RepeatFrequency::Weekly if ordinal == 0 && !seen.contains("BYMONTHDAY") => {}
        RepeatFrequency::Monthly if ordinal <= 5 => {}
        RepeatFrequency::Yearly => {}
        _ => return None,
    }
    (interval <= 999).then_some(RepeatRule::Pattern {
        frequency,
        interval,
        ends,
    })
}

/// The rule as the editor can show it. `None` if it says more than that.
fn read_rule(rule: &str, event: &Event, host: &TimeZone) -> Option<RepeatRule> {
    let mut frequency = None;
    let mut interval = 1;
    let mut weekdays = Vec::new();
    let mut ends = RepeatEnd::Forever;
    let mut starts_on_monday = true;
    for part in rule.split(';').filter(|part| !part.is_empty()) {
        let (name, value) = part.split_once('=')?;
        match name.to_uppercase().as_str() {
            "FREQ" => {
                frequency = Some(match value.to_uppercase().as_str() {
                    "DAILY" => RepeatFrequency::Daily,
                    "WEEKLY" => RepeatFrequency::Weekly,
                    "MONTHLY" => RepeatFrequency::Monthly,
                    "YEARLY" => RepeatFrequency::Yearly,
                    _ => return None,
                });
            }
            "INTERVAL" => interval = value.parse::<i32>().ok().filter(|number| *number >= 1)?,
            "COUNT" => {
                let count = value.parse::<i32>().ok().filter(|number| *number >= 1)?;
                ends = RepeatEnd::AfterCount { count };
            }
            "UNTIL" => {
                let until = When {
                    value: value.to_owned(),
                    zone: None,
                };
                let zone = event.repeat_zone().map(known_zone);
                let mut limit = until.civil()?;
                if until.is_utc() {
                    limit = wall_time_in_zone(zone.as_ref().unwrap_or(host), limit);
                }
                // A series that was cut off ends just before an occurrence, so its last day is the
                // one before. A limit without a time is the start of its day.
                if limit.rem_euclid(DAY_MS) < event.start.civil()?.rem_euclid(DAY_MS) {
                    limit -= DAY_MS;
                }
                ends = RepeatEnd::OnDate {
                    last_day: day_of(limit),
                };
            }
            "BYDAY" => {
                for day in value.split(',') {
                    weekdays.push(match day.to_uppercase().as_str() {
                        "MO" => Weekday::Monday,
                        "TU" => Weekday::Tuesday,
                        "WE" => Weekday::Wednesday,
                        "TH" => Weekday::Thursday,
                        "FR" => Weekday::Friday,
                        "SA" => Weekday::Saturday,
                        "SU" => Weekday::Sunday,
                        _ => return None,
                    });
                }
            }
            "WKST" => starts_on_monday = value.eq_ignore_ascii_case("MO"),
            _ => return None,
        }
    }
    let frequency = frequency?;
    if !weekdays.is_empty() && frequency != RepeatFrequency::Weekly {
        return None;
    }
    // The week start matters only when weeks are skipped. Keep it when rewriting.
    if !starts_on_monday && frequency == RepeatFrequency::Weekly && interval > 1 {
        return None;
    }
    Some(RepeatRule::Every {
        frequency,
        interval,
        weekdays,
        ends,
    })
}

#[cfg(test)]
mod web_tests;

#[cfg(test)]
mod tests {
    use super::*;

    const BERLIN: &str = "Europe/Berlin";
    const WEEK: Range<i64> = 1_780_264_800_000..1_780_869_600_000; // From 1 June 2026 in Berlin.

    fn berlin() -> TimeZone {
        TimeZone::get(BERLIN).unwrap()
    }

    fn event(lines: &str) -> Event {
        let lines = lines.replace('\n', "\r\n");
        let text = format!(
            "BEGIN:VCALENDAR\r\nBEGIN:VEVENT\r\nUID:1\r\n{lines}\r\nEND:VEVENT\r\nEND:VCALENDAR"
        );
        Event::read(&text).unwrap()
    }

    fn series(first: &str, changed: &str) -> Event {
        let text = format!(
            "BEGIN:VCALENDAR\nBEGIN:VEVENT\nUID:1\n{first}\nEND:VEVENT\n\
             BEGIN:VEVENT\nUID:1\n{changed}\nEND:VEVENT\nEND:VCALENDAR"
        );
        Event::read(&text).unwrap()
    }

    fn day(day: i32) -> CivilDate {
        CivilDate {
            year: 2026,
            month: 6,
            day,
        }
    }

    fn time(on: i32, hour: i32, minute: i32) -> CivilDateTime {
        CivilDateTime {
            date: day(on),
            hour,
            minute,
            second: 0,
        }
    }

    /// The titles in the week of 1 June 2026 and when they start, as days and hours.
    fn week(event: &Event) -> Vec<(String, i32, i32)> {
        let host = berlin();
        let mut found: Vec<_> = event
            .shown_in(&WEEK, &host)
            .iter()
            .map(|shown| match shown.span(&host, BERLIN) {
                EventSpan::AllDay { first_day, .. } => (shown.title().to_owned(), first_day.day, 0),
                EventSpan::Timed { start, .. } => {
                    (shown.title().to_owned(), start.date.day, start.hour)
                }
            })
            .collect();
        found.sort_by_key(|(_, day, hour)| (*day, *hour));
        found
    }

    fn only(event: &Event) -> EventSpan {
        let host = berlin();
        let shown = event.shown_in(&WEEK, &host);
        assert_eq!(shown.len(), 1);
        shown[0].span(&host, BERLIN)
    }

    #[test]
    fn times_are_read_in_their_own_zone() {
        for (start, hour) in [
            ("DTSTART:20260602T100000Z", 12),
            ("DTSTART;TZID=America/New_York:20260602T100000", 16),
            ("DTSTART;TZID=\"Eastern Standard Time\":20260602T100000", 16),
            ("DTSTART;TZID=Nobody knows:20260602T100000", 12),
            ("DTSTART:20260602T100000", 10),
        ] {
            let span = only(&event(&format!("{start}\nDURATION:PT1H30M")));
            let expected = EventSpan::Timed {
                start: time(2, hour, 0),
                end: time(2, hour + 1, 30),
                zone: Some(BERLIN.to_owned()),
            };
            assert_eq!(span, expected, "{start}");
        }
    }

    #[test]
    fn the_end_of_an_all_day_event_is_not_part_of_it() {
        for (end, last) in [
            ("DTEND;VALUE=DATE:20260604", 3),
            ("DTEND;VALUE=DATE:20260602", 2),
            ("DURATION:P1W", 8),
            ("DURATION:PT5H", 2),
            ("SUMMARY:No end", 2),
        ] {
            let span = only(&event(&format!("DTSTART;VALUE=DATE:20260602\n{end}")));
            let expected = EventSpan::AllDay {
                first_day: day(2),
                last_day: day(last),
            };
            assert_eq!(span, expected, "{end}");
        }
    }

    #[test]
    fn an_occurrence_can_be_excluded_moved_or_cancelled() {
        let daily = "SUMMARY:Daily\nDTSTART;TZID=Europe/Berlin:20260101T090000\n\
                     DTEND;TZID=Europe/Berlin:20260101T100000\nRRULE:FREQ=DAILY";
        let excluded =
            format!("{daily}\nEXDATE;TZID=Europe/Berlin:20260602T090000,20260603T090000");
        let days = |event: &Event| {
            week(event)
                .iter()
                .map(|(_, day, _)| *day)
                .collect::<Vec<_>>()
        };
        assert_eq!(days(&event(&excluded)), [1, 4, 5, 6, 7]);

        let moved = "RECURRENCE-ID;TZID=Europe/Berlin:20260603T090000\n\
                     DTSTART;TZID=Europe/Berlin:20260604T150000";
        let moved = series(daily, moved);
        assert_eq!(days(&moved), [1, 2, 4, 4, 5, 6, 7]);
        // It keeps the title and the length of the series.
        assert_eq!(week(&moved)[3], ("Daily".to_owned(), 4, 15));
        let host = berlin();
        let shown = moved.shown_in(&WEEK, &host);
        let expected = EventSpan::Timed {
            start: time(4, 15, 0),
            end: time(4, 16, 0),
            zone: Some(BERLIN.to_owned()),
        };
        assert_eq!(shown[0].span(&host, BERLIN), expected);

        let cancelled =
            "RECURRENCE-ID:20260603T070000Z\nSTATUS:CANCELLED\nDTSTART:20260603T070000Z";
        assert_eq!(days(&series(daily, cancelled)), [1, 2, 4, 5, 6, 7]);
        let alone = event(&format!("SUMMARY:Gone\n{cancelled}"));
        assert!(week(&alone).is_empty());
    }

    #[test]
    fn an_occurrence_is_found_again_by_its_key() {
        let host = berlin();
        for lines in [
            "DTSTART;VALUE=DATE:20260101\nRRULE:FREQ=DAILY",
            "DTSTART:20260101T090000\nRRULE:FREQ=DAILY",
            "DTSTART;TZID=America/New_York:20260101T090000\nRRULE:FREQ=DAILY",
            "DTSTART;TZID=Europe/Berlin:20260602T090000",
        ] {
            let event = event(lines);
            for shown in event.shown_in(&WEEK, &host) {
                let found = event.occurrence(shown.key, &host).unwrap();
                assert_eq!(found.span(&host, BERLIN), shown.span(&host, BERLIN));
            }
            assert!(event.occurrence(Some(1), &host).is_none());
        }
        // An all-day occurrence has the same key on a device in another zone.
        let event = event("DTSTART;VALUE=DATE:20260101\nRRULE:FREQ=DAILY");
        let key = event.shown_in(&WEEK, &host)[0].key;
        let tokyo = TimeZone::get("Asia/Tokyo").unwrap();
        let found = event.occurrence(key, &tokyo).unwrap();
        assert_eq!(found.span(&tokyo, "Asia/Tokyo"), only_day(1));
    }

    fn only_day(on: i32) -> EventSpan {
        EventSpan::AllDay {
            first_day: day(on),
            last_day: day(on),
        }
    }

    #[test]
    fn the_editor_gets_the_events_own_zone_and_rule() {
        let host = berlin();
        let weekly = "SUMMARY:A\\, B\nDTSTART;TZID=Eastern Standard Time:20260601T090000\n\
                      DTEND;TZID=Eastern Standard Time:20260601T093000\n\
                      RRULE:FREQ=WEEKLY;INTERVAL=2;BYDAY=MO,WE;UNTIL=20260701T035959Z;WKST=MO";
        let event = event(weekly);
        let shown = event.shown_in(&WEEK, &host);
        let draft = shown[1].draft("home", &host);
        assert_eq!(draft.title, "A, B");
        assert_eq!(draft.calendar_id, "home");
        let expected = EventSpan::Timed {
            start: time(3, 9, 0),
            end: time(3, 9, 30),
            zone: Some("America/New_York".to_owned()),
        };
        assert_eq!(draft.span, expected);
        let expected = RepeatRule::Every {
            frequency: RepeatFrequency::Weekly,
            interval: 2,
            weekdays: vec![Weekday::Monday, Weekday::Wednesday],
            ends: RepeatEnd::OnDate { last_day: day(30) },
        };
        assert_eq!(draft.repeat, expected);
    }

    #[test]
    fn a_rule_the_editor_cannot_show_is_custom() {
        for rule in [
            "FREQ=MONTHLY;BYDAY=0TU",
            "FREQ=MONTHLY;BYMONTHDAY=-32",
            "FREQ=MONTHLY;BYDAY=2TU;COUNT=3;UNTIL=20270101",
            "FREQ=MONTHLY;BYDAY=2TU;X-EXTRA=1",
            "FREQ=WEEKLY;INTERVAL=2;WKST=XX",
            "FREQ=HOURLY",
            "FREQ=DAILY;COUNT=x",
        ] {
            let event = event(&format!("DTSTART;VALUE=DATE:20260601\nRRULE:{rule}"));
            assert_eq!(event.repeat_rule(&berlin()), RepeatRule::Custom, "{rule}");
        }
        let dates = event("DTSTART;VALUE=DATE:20260601\nRDATE;VALUE=DATE:20260603");
        assert_eq!(dates.repeat_rule(&berlin()), RepeatRule::Custom);
    }

    #[test]
    fn a_repeated_date_ends_at_the_next_local_midnight() {
        let host = berlin();
        for (first, end, month, day) in [
            ("20260322", "20260323", 3, 29),
            ("20261025", "20261026", 11, 1),
        ] {
            let event = event(&format!(
                "DTSTART;VALUE=DATE:{first}\nDTEND;VALUE=DATE:{end}\nRRULE:FREQ=WEEKLY"
            ));
            let date = civil_at(2026, month - 1, day).unwrap();
            let start = wall_time_to_instant(&host, date);
            let end = wall_time_to_instant(&host, date + DAY_MS);
            let shown = event.shown_in(&(start..end), &host);
            assert_eq!(shown.len(), 1);
            assert_eq!(shown[0].end, end);
        }
    }

    #[test]
    fn a_skipped_midnight_does_not_extend_an_all_day_event() {
        let host = TimeZone::get("America/Santiago").unwrap();
        let date = civil_at(2026, 8, 6).unwrap();
        let start = wall_time_to_instant(&host, date);
        let end = wall_time_to_instant(&host, date + DAY_MS);
        for lines in [
            "DTSTART;VALUE=DATE:20260906",
            "DTSTART;VALUE=DATE:20260906\nDURATION:P1D",
            "DTSTART;VALUE=DATE:20260906\nDTEND;VALUE=DATE:20260907",
            "DTSTART;VALUE=DATE:20260830\nDTEND;VALUE=DATE:20260831\nRRULE:FREQ=WEEKLY",
        ] {
            let event = event(lines);
            let shown = event.shown_in(&(start..end), &host);
            assert_eq!(shown.len(), 1);
            assert_eq!(shown[0].end, end);
        }
    }

    #[test]
    fn a_timed_override_keeps_its_hour_when_inheriting_days() {
        let host = TimeZone::get("America/Santiago").unwrap();
        let event = series(
            "DTSTART;VALUE=DATE:20260830\nDURATION:P1D\nRRULE:FREQ=WEEKLY",
            "RECURRENCE-ID;VALUE=DATE:20260906\nDTSTART:20260906T120000",
        );
        let noon = civil_at(2026, 8, 6).unwrap() + 12 * 3_600_000;
        let start = wall_time_to_instant(&host, noon);
        let end = wall_time_to_instant(&host, noon + DAY_MS);
        let shown = event.shown_in(&(start..end), &host);
        assert_eq!(shown.len(), 1);
        assert_eq!(shown[0].end, end);
    }

    #[test]
    fn a_skipped_midnight_still_excludes_the_end_date() {
        let host = TimeZone::get("America/Santiago").unwrap();
        let date = civil_at(2026, 8, 5).unwrap();
        let start = wall_time_to_instant(&host, date);
        let end = wall_time_to_instant(&host, date + DAY_MS);
        let expected = EventSpan::AllDay {
            first_day: day_of(date),
            last_day: day_of(date),
        };
        for lines in [
            "DTSTART;VALUE=DATE:20260905\nDTEND;VALUE=DATE:20260906",
            "DTSTART;VALUE=DATE:20260829\nDTEND;VALUE=DATE:20260830\nRRULE:FREQ=WEEKLY",
        ] {
            let event = event(lines);
            let shown = event.shown_in(&(start..end), &host);
            assert_eq!(shown.len(), 1);
            assert_eq!(shown[0].span(&host, "America/Santiago"), expected);
            assert_eq!(shown[0].draft("home", &host).span, expected);
        }
    }

    #[test]
    fn a_length_in_days_keeps_the_wall_clock() {
        // The clocks in Berlin go forward on 29 March 2026.
        let event = event("DTSTART;TZID=Europe/Berlin:20260328T120000\nDURATION:P1D");
        let host = berlin();
        let start = event.start_at(&host);
        assert_eq!(event.end_from(start, &host) - start, 23 * 3_600_000);
    }

    #[test]
    fn content_without_a_readable_start_is_no_event() {
        for lines in ["SUMMARY:x", "DTSTART:nonsense", "DTSTART:20260602T1000"] {
            let text = format!("BEGIN:VEVENT\n{lines}\nEND:VEVENT");
            assert_eq!(Event::read(&text), None, "{lines}");
        }
    }

    /// The offset the item-format corpus expects of its Vienna event.
    #[test]
    fn the_corpus_event_has_the_expected_offset() {
        let corpus = include_str!(
            "../../../packages/core/fixtures/item-format/ics/event-tzid-recurrence.ics"
        );
        let event = Event::read(corpus).unwrap();
        let start = event.start_at(&berlin());
        assert_eq!(event.start.civil().unwrap() - start, 120 * 60_000);
    }
}

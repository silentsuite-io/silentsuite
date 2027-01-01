//! Changes to stored events. A change writes anew only the lines it is about; everything else in
//! the item stays, known or not.

mod monthly;
mod split;

use jiff::tz::TimeZone;

use super::{Event, When};
use crate::days::{date, invalid, move_rule};
use crate::ical::{Component, Document};
use crate::types::*;
use crate::zones::{
    civil_at, fields, resolve_time_zone, wall_time_in_zone, wall_time_to_instant, DAY_MS,
};
use crate::Result;

const WEEKDAYS: [&str; 7] = ["MO", "TU", "WE", "TH", "FR", "SA", "SU"];
/// The length of an event that would otherwise not end after its start, as in the web app.
const SHORTEST_MS: i64 = 30 * 60 * 1000;
/// Says that the user chose UTC as the event's zone. Most apps write a plain instant in the same way,
/// so the web app shows a UTC time in the user's zone without this, see `calendar-event.ts`.
const CHOSEN_ZONE: &str = "X-SILENTSUITE-TZID";

/// What becomes of an item.
#[derive(Debug, PartialEq, Eq)]
pub(crate) enum Edited {
    /// Its new content and, when one occurrence leaves its series, that of a new item.
    Content(String, Option<String>),
    Refused(RefusalReason),
}

/// When and as what something is saved.
pub(crate) struct Stamp<'a> {
    /// For a new event.
    pub(crate) uid: &'a str,
    /// Now, as an instant.
    pub(crate) now: i64,
    /// The zone of this device.
    pub(crate) host: &'a TimeZone,
}

/// How an event's times are written.
#[derive(Clone, PartialEq, Eq)]
pub(crate) enum Form {
    Date,
    Utc,
    /// The same wall clock time everywhere.
    Floating,
    /// The TZID as written, and what it means.
    Zone(String, TimeZone),
}

impl Form {
    fn of(event: &Event) -> Self {
        if event.all_day {
            Self::Date
        } else {
            Self::of_time(&event.start)
        }
    }

    pub(crate) fn of_time(time: &When) -> Self {
        if time.is_utc() {
            return Self::Utc;
        }
        match &time.zone {
            None => Self::Floating,
            // A name nobody knows counts as UTC when it is read.
            Some(name) => Self::named(name).unwrap_or(Self::Utc),
        }
    }

    fn named(name: &str) -> Option<Self> {
        resolve_time_zone(name).map(|zone| Self::Zone(name.to_owned(), zone))
    }

    /// For a changed event. `before` is what the editor got; without a new zone the old one keeps
    /// its name.
    fn after(&self, before: &EventSpan, span: &EventSpan) -> Result<Self> {
        match (before, span) {
            (_, EventSpan::AllDay { .. }) => Ok(Self::Date),
            (EventSpan::Timed { zone: old, .. }, EventSpan::Timed { zone, .. }) if old == zone => {
                Ok(self.clone())
            }
            (_, EventSpan::Timed { zone, .. }) => Self::for_zone(zone.as_deref()),
        }
    }

    pub(crate) fn for_zone(zone: Option<&str>) -> Result<Self> {
        match zone {
            None => Ok(Self::Floating),
            Some("UTC") => Ok(Self::Utc),
            Some(name) => Self::named(name).ok_or_else(|| invalid("unknown time zone")),
        }
    }

    /// The wall clock of an occurrence, from the key that names it.
    fn civil(&self, key: i64) -> i64 {
        match self {
            Self::Zone(_, zone) => wall_time_in_zone(zone, key),
            _ => key,
        }
    }

    /// `values` are wall clock times in this form's zone.
    pub(crate) fn line(&self, name: &str, values: &[i64]) -> String {
        let values: Vec<String> = values.iter().map(|civil| self.value(*civil)).collect();
        let values = values.join(",");
        match self {
            Self::Date => format!("{name};VALUE=DATE:{values}"),
            Self::Utc | Self::Floating => format!("{name}:{values}"),
            Self::Zone(label, _) if label.contains([':', ';', ',']) => {
                format!("{name};TZID=\"{label}\":{values}")
            }
            Self::Zone(label, _) => format!("{name};TZID={label}:{values}"),
        }
    }

    fn value(&self, civil: i64) -> String {
        match self {
            Self::Date => date_text(civil),
            Self::Utc => format!("{}Z", time_text(civil)),
            Self::Floating | Self::Zone(..) => time_text(civil),
        }
    }

    /// Names an occurrence of an unchanged series.
    fn slot_line(&self, name: &str, key: i64) -> String {
        let civil = self.civil(key);
        match self {
            // In the hour that comes twice when the clocks go back, only UTC says which one.
            Self::Zone(_, zone) if wall_time_to_instant(zone, civil) != key => {
                Self::Utc.line(name, &[key])
            }
            _ => self.line(name, &[civil]),
        }
    }
}

fn date_text(civil: i64) -> String {
    let day = fields(civil);
    format!("{:04}{:02}{:02}", day.year, day.month + 1, day.day)
}

fn time_text(civil: i64) -> String {
    let seconds = fields(civil).time / 1000;
    let (hour, minute, second) = (seconds / 3600, seconds / 60 % 60, seconds % 60);
    format!("{}T{hour:02}{minute:02}{second:02}", date_text(civil))
}

pub(crate) fn midnight(day: CivilDate) -> Result<i64> {
    civil_at(day.year.into(), i64::from(day.month) - 1, day.day.into())
        .ok_or_else(|| invalid("the date is out of range"))
}

pub(crate) fn clock(time: &CivilDateTime) -> Result<i64> {
    let seconds = (time.hour * 60 + time.minute) * 60 + time.second;
    Ok(midnight(time.date)? + i64::from(seconds) * 1000)
}

/// The wall clock times of the start and the end. The end of all-day events is the next midnight.
fn times(span: &EventSpan) -> Result<(i64, i64)> {
    match span {
        EventSpan::AllDay {
            first_day,
            last_day,
        } => Ok((midnight(*first_day)?, midnight(*last_day)? + DAY_MS)),
        EventSpan::Timed { start, end, .. } => Ok((clock(start)?, clock(end)?)),
    }
}

/// Whether nobody has chosen UTC for this start. It does not say so with the zone `UTC` either, which
/// is not valid beside a `Z`, but some apps write it.
fn is_plain_instant(component: &Component) -> bool {
    let start = component.property("DTSTART");
    start.is_some_and(|start| {
        let start = When::read(start.value, &start);
        let names_utc = |zone: &str| ["UTC", "Etc/UTC"].contains(&zone);
        start.is_utc() && !start.zone.as_deref().is_some_and(names_utc)
    }) && component.property(CHOSEN_ZONE).is_none()
}

fn set_times(component: &mut Component, form: &Form, start: i64, end: i64) {
    if *form != Form::Utc {
        component.remove(CHOSEN_ZONE);
    } else if !is_plain_instant(component) {
        component.set(CHOSEN_ZONE, format!("{CHOSEN_ZONE}:UTC"));
    }
    component.set("DTSTART", form.line("DTSTART", &[start]));
    component.remove("DURATION");
    if end > start {
        component.set("DTEND", form.line("DTEND", &[end]));
    } else {
        component.remove("DTEND");
    }
}

/// `None` for a rule that the editor cannot show.
fn rule_line(rule: &RepeatRule, form: &Form) -> Result<Option<String>> {
    let RepeatRule::Every {
        frequency,
        interval,
        weekdays,
        ends,
    } = rule
    else {
        return Ok(None);
    };
    let frequency = match frequency {
        RepeatFrequency::Daily => "DAILY",
        RepeatFrequency::Weekly => "WEEKLY",
        RepeatFrequency::Monthly => "MONTHLY",
        RepeatFrequency::Yearly => "YEARLY",
    };
    let mut line = format!("RRULE:FREQ={frequency}");
    if *interval > 1 {
        line += &format!(";INTERVAL={interval}");
    }
    if !weekdays.is_empty() {
        let days: Vec<&str> = weekdays.iter().map(|day| WEEKDAYS[*day as usize]).collect();
        line += &format!(";BYDAY={}", days.join(","));
    }
    match ends {
        RepeatEnd::Forever => {}
        RepeatEnd::AfterCount { count } => line += &format!(";COUNT={count}"),
        RepeatEnd::OnDate { last_day } => {
            // The whole day counts. With a zone the limit must be in UTC.
            let last = midnight(*last_day)? + DAY_MS - 1000;
            let until = match form {
                Form::Zone(_, zone) => Form::Utc.value(wall_time_to_instant(zone, last)),
                form => form.value(last),
            };
            line += &format!(";UNTIL={until}");
        }
    }
    Ok(Some(line))
}

/// Keep selectors and an unchanged UNTIL exactly as the other client wrote them.
fn pattern_line(
    event: &Event,
    before: &RepeatRule,
    after: &RepeatRule,
    form: &Form,
    written: Option<&RepeatRule>,
) -> Result<String> {
    let (
        RepeatRule::Pattern { frequency: old, .. },
        RepeatRule::Pattern {
            frequency,
            interval,
            ends,
        },
    ) = (before, after)
    else {
        return Err(invalid("a pattern requires the original rule"));
    };
    if old != frequency || !(1..=999).contains(interval) {
        return Err(invalid("choose a new frequency to replace a pattern"));
    }
    let raw = event.rule.as_deref().ok_or_else(damaged)?;
    // A new clock time can put the last occurrence on the other side of UNTIL.
    let keep_limit =
        matches!(written, Some(RepeatRule::Pattern { ends: current, .. }) if current == ends);
    let mut parts = Vec::new();
    for part in raw.split(';') {
        let (key, _) = part.split_once('=').ok_or_else(damaged)?;
        match key.to_ascii_uppercase().as_str() {
            "INTERVAL" => {}
            "COUNT" | "UNTIL" if !keep_limit => {}
            _ => parts.push(part),
        }
    }
    let plain = RepeatRule::Every {
        frequency: *frequency,
        interval: *interval,
        weekdays: Vec::new(),
        ends: if keep_limit {
            RepeatEnd::Forever
        } else {
            *ends
        },
    };
    let written = rule_line(&plain, form)?.ok_or_else(damaged)?;
    parts.extend(written.split(';').skip(1));
    Ok(format!("RRULE:{}", parts.join(";")))
}

pub(crate) fn set_stamp(component: &mut Component, name: &str, now: i64) {
    component.set(name, Form::Utc.line(name, &[now]));
}

fn set_labels(component: &mut Component, labels: &[String]) {
    let labels: Vec<_> = labels
        .iter()
        .map(|s| crate::ical::escape(s.trim()))
        .filter(|s| !s.is_empty())
        .collect();
    if labels.is_empty() {
        component.remove("CATEGORIES");
    } else {
        component.set("CATEGORIES", format!("CATEGORIES:{}", labels.join(",")));
    }
}

fn new_event(draft: &EventDraft, form: &Form, stamp: &Stamp) -> Result<Component> {
    let mut event = Component::new("VEVENT");
    event.add(format!("UID:{}", stamp.uid));
    for name in ["DTSTAMP", "CREATED", "LAST-MODIFIED"] {
        set_stamp(&mut event, name, stamp.now);
    }
    let (start, end) = times(&draft.span)?;
    set_times(&mut event, form, start, end);
    event.set_text("SUMMARY", &draft.title);
    event.set_text("LOCATION", &draft.location);
    event.set_text("DESCRIPTION", &draft.description);
    if let Some(labels) = &draft.labels {
        set_labels(&mut event, labels);
    }
    Ok(event)
}

pub(crate) fn check_reminder(span: &EventSpan, minutes: i32) -> Result<()> {
    check_minutes(matches!(span, EventSpan::AllDay { .. }), minutes)
}

pub(super) fn check_minutes(all_day: bool, minutes: i32) -> Result<()> {
    let first = if all_day { -1439 } else { 0 };
    if !(first..=525_600).contains(&minutes) {
        return Err(invalid("the reminder is outside the allowed range"));
    }
    Ok(())
}

/// Switch a reminder to the other type of event, as in EventDialog.
/// The editor retains the old choice for a switch back before the next edit.
#[uniffi::export]
pub fn switch_reminder(minutes: i32, to_all_day: bool) -> Result<i32> {
    check_minutes(!to_all_day, minutes)?;
    Ok(if to_all_day {
        minutes / 1440 * 1440 - 540
    } else {
        (minutes + 1439) / 1440 * 1440
    })
}

// As in buildAlarmTrigger in packages/core/src/models/calendar-event.ts.
pub(crate) fn trigger(minutes: i32) -> String {
    let sign = if minutes < 0 { "" } else { "-" };
    let n = minutes.unsigned_abs();
    if n == 0 {
        "PT0S".to_owned()
    } else if n.is_multiple_of(1440) {
        format!("{sign}P{}D", n / 1440)
    } else if n.is_multiple_of(60) {
        format!("{sign}PT{}H", n / 60)
    } else {
        format!("{sign}PT{n}M")
    }
}

#[cfg(test)]
pub(crate) fn create(draft: &EventDraft, stamp: &Stamp) -> Result<String> {
    create_with_reminder(draft, stamp, None, None)
}

/// On retry use the kept document as the source, including alarms from older clients.
pub(crate) fn create_with_reminder(
    draft: &EventDraft,
    stamp: &Stamp,
    minutes: Option<i32>,
    kept: Option<&str>,
) -> Result<String> {
    if matches!(
        draft.repeat,
        RepeatRule::Custom | RepeatRule::Pattern { .. }
    ) {
        return Err(invalid("a new event cannot have a custom repeat rule"));
    }
    let form = match &draft.span {
        EventSpan::AllDay { .. } => Form::Date,
        EventSpan::Timed { zone, .. } => Form::for_zone(zone.as_deref())?,
    };
    let mut event = new_event(draft, &form, stamp)?;
    if let Some(rule) = rule_line(&draft.repeat, &form)? {
        event.add(rule);
    }
    let mut was_all_day = matches!(draft.span, EventSpan::AllDay { .. });
    if let Some(text) = kept {
        let source = Document::read(text, "VEVENT").ok_or_else(damaged)?;
        if minutes.is_some() && !source.main().inner("VALARM").is_empty() {
            return Err(invalid("the kept event already has reminders"));
        }
        was_all_day = source
            .main()
            .property("DTSTART")
            .is_some_and(|p| p.value.len() == 8);
        event.copy_from(source.main(), &[], "VALARM");
        if draft.labels.is_none() {
            event.copy_properties(source.main(), &["CATEGORIES"]);
        }
    }
    if let Some(minutes) = minutes {
        check_reminder(&draft.span, minutes)?;
        if draft.reminders.is_some() {
            return Err(invalid("choose either a default or explicit reminders"));
        }
        let all_day = matches!(draft.span, EventSpan::AllDay { .. });
        event.add_inner(super::reminders::display(&draft.title, all_day, minutes));
    } else {
        super::reminders::apply(&mut event, was_all_day, draft)?;
    }
    checked_series(Document::new(event), stamp.host)
}

fn has_unknown_zone(event: &Event) -> bool {
    let unknown = |when: &When| {
        when.zone
            .as_deref()
            .is_some_and(|name| resolve_time_zone(name).is_none())
    };
    std::iter::once(event).chain(&event.overrides).any(|part| {
        unknown(&part.start)
            || part.end.as_ref().is_some_and(unknown)
            || part.replaces.as_ref().is_some_and(unknown)
            || part.excluded.iter().any(unknown)
    })
}

/// `key` names the occurrence that was opened.
pub(crate) fn update(
    content: &str,
    key: Option<i64>,
    draft: &EventDraft,
    scope: EditScope,
    stamp: &Stamp,
) -> Result<Edited> {
    let (event, document) = open(content)?;
    let shown = event
        .occurrence(key, stamp.host)
        .ok_or(CoreError::NotFound)?;
    let before = shown.draft(&draft.calendar_id, stamp.host);
    // A custom TZID can have its own VTIMEZONE. Only allow edits that
    // leave the original clock fields, recurrence and alarms intact.
    if has_unknown_zone(&event) {
        if scope != EditScope::AllOccurrences
            || draft.span != before.span
            || draft.repeat != before.repeat
            || (draft.reminders.is_some() && draft.reminders != before.reminders)
        {
            return Err(invalid("unknown time zone"));
        }
    } else {
        crate::days::check_zone(&draft.span)?;
    }
    // A changed occurrence can be written in another way than its series.
    let form = Form::of(shown.event);
    match (key, scope) {
        (Some(key), EditScope::ThisOccurrence) => {
            // Older clients represented an unchanged stored pattern as Custom.
            let legacy = draft.repeat == RepeatRule::Custom
                && matches!(before.repeat, RepeatRule::Pattern { .. });
            if draft.repeat != before.repeat && !legacy {
                return Err(invalid("one occurrence cannot change its repeat rule"));
            }
            let form = form.after(&before.span, &draft.span)?;
            let mut one = draft.clone();
            if draft.labels == before.labels {
                one.labels = None;
            }
            separate(&event, document, key, &form, &one, stamp)
        }
        _ if draft.span != before.span && form != Form::of(&event) => Err(unsupported(
            "an occurrence with another time zone than its series cannot move the series",
        )),
        _ if shown.event.replaces.is_some()
            && draft.reminders.is_some()
            && draft.reminders != before.reminders =>
        {
            Err(invalid("edit the reminders on an unchanged occurrence"))
        }
        (Some(key), EditScope::ThisAndFuture) if shown.event.replaces.is_none() => {
            split::cut(&event, document, key, stamp)?.edit(&before, draft, stamp)
        }
        (_, EditScope::ThisAndFuture) => {
            Err(unsupported("choose an unchanged occurrence in the series"))
        }
        _ => update_all(
            &event,
            document,
            &before,
            draft,
            stamp,
            shown.event.replaces.is_some(),
        ),
    }
}

pub(crate) fn truncate(content: &str, key: i64, stamp: &Stamp) -> Result<String> {
    let (event, document) = open(content)?;
    Ok(split::cut(&event, document, key, stamp)?.earlier)
}

/// The content of a series without one occurrence.
pub(crate) fn exclude(content: &str, key: i64, stamp: &Stamp) -> Result<String> {
    let (event, mut document) = open(content)?;
    // A UTC EXDATE cannot identify a local slot in an unknown zone.
    if has_unknown_zone(&event) {
        return Err(invalid("unknown time zone"));
    }
    event
        .occurrence(Some(key), stamp.host)
        .ok_or(CoreError::NotFound)?;
    take_out(&event, &mut document, key, stamp);
    checked(document)
}

pub(crate) fn read_for_write(content: &str) -> Result<Event> {
    let event = Event::read(content).ok_or_else(damaged)?;
    // Without an RRULE only DTSTART is shown, with no key. Even a request for the
    // whole series can come from an editor that showed just this one date.
    if event.has_hidden_dates() {
        return Err(unsupported("some dates of this event are hidden"));
    }
    Ok(event)
}

/// The key of the opened occurrence after a change of the whole event. `None` if it does not repeat
/// then.
pub(crate) fn moved_key(
    before: &Event,
    after: &Event,
    key: Option<i64>,
    draft: &EventDraft,
    host: &TimeZone,
) -> Option<i64> {
    if !after.repeats() {
        return None;
    }
    let Some(key) = key else {
        return Some(after.key(after.start_at(host), host));
    };
    // With named days the anchor and the opened slot can shift by
    // different distances. Follow the date the user actually chose.
    let rule = before.repeat_rule(host);
    let moved_selector = match &rule {
        RepeatRule::Every { weekdays, .. } => weekdays.len() > 1 && after.repeat_rule(host) != rule,
        RepeatRule::Pattern { .. } => before.rule != after.rule,
        _ => false,
    };
    let kept_pattern =
        draft.repeat == RepeatRule::Custom && matches!(rule, RepeatRule::Pattern { .. });
    let civil = if moved_selector
        && (rule == draft.repeat || kept_pattern)
        && before.occurrence(Some(key), host)?.event.replaces.is_none()
    {
        times(&draft.span).ok()?.0
    } else {
        let moved_by = after.first_times(host).0 - before.first_times(host).0;
        Form::of(before).civil(key) + moved_by
    };
    Some(match Form::of(after) {
        Form::Zone(_, zone) => wall_time_to_instant(&zone, civil),
        _ => civil,
    })
}

fn open(content: &str) -> Result<(Event, Document)> {
    let event = read_for_write(content)?;
    let document = Document::read(content, "VEVENT").ok_or_else(damaged)?;
    Ok((event, document))
}

fn damaged() -> CoreError {
    unsupported("the stored event is damaged and cannot be changed safely")
}

pub(crate) fn unsupported(detail: &str) -> CoreError {
    CoreError::Unsupported {
        detail: detail.to_owned(),
    }
}

/// Nothing is saved that could not be read again.
fn checked(document: Document) -> Result<String> {
    let content = document.write();
    if Event::read(&content).is_none() {
        return Err(CoreError::Internal {
            detail: "the changed event cannot be read".to_owned(),
        });
    }
    Ok(content)
}

/// A series that never takes place could be neither seen nor deleted.
fn checked_series(document: Document, host: &TimeZone) -> Result<String> {
    let content = checked(document)?;
    if Event::read(&content).is_some_and(|event| event.takes_place(host)) {
        Ok(content)
    } else {
        Err(invalid("the event never takes place"))
    }
}

/// The key of the occurrence that a changed one takes the place of.
fn replaced_key(event: &Event, changed: &Component, host: &TimeZone) -> Option<i64> {
    let property = changed.property("RECURRENCE-ID")?;
    let when = When::read(property.value, &property);
    let at = when.instant(event.start.zone.as_deref(), host)?;
    Some(event.key(at, host))
}

fn take_out(event: &Event, document: &mut Document, key: i64, stamp: &Stamp) {
    document.retain_overrides(|changed| replaced_key(event, changed, stamp.host) != Some(key));
    let main = document.main_mut();
    main.add(Form::of(event).slot_line("EXDATE", key));
    set_stamp(main, "LAST-MODIFIED", stamp.now);
}

/// The occurrence becomes an event of its own, as in the web app.
fn separate(
    event: &Event,
    mut document: Document,
    key: i64,
    form: &Form,
    draft: &EventDraft,
    stamp: &Stamp,
) -> Result<Edited> {
    if document.main().property("ATTENDEE").is_some() {
        // The guests know the occurrence as a part of the series.
        return Err(unsupported(
            "one occurrence of an event with guests cannot be changed yet",
        ));
    }
    let mut source = document.main().clone();
    document.retain_overrides(|changed| {
        if replaced_key(event, changed, stamp.host) == Some(key) {
            source = changed.clone();
        }
        true
    });
    let mut own = new_event(draft, form, stamp)?;
    if is_plain_instant(&source) {
        // It was a plain instant, and the user did not choose UTC now.
        own.remove(CHOSEN_ZONE);
    }
    own.copy_from(&source, &["STATUS", "TRANSP", "CLASS"], "VALARM");
    if draft.labels.is_none() {
        let labels = if source.property("CATEGORIES").is_some() {
            &source
        } else {
            document.main()
        };
        own.copy_properties(labels, &["CATEGORIES"]);
    }
    let was_all_day = source
        .property("DTSTART")
        .is_some_and(|p| p.value.len() == 8);
    super::reminders::apply(&mut own, was_all_day, draft)?;
    let mut separated = Document::new(own);
    separated.copy_time_zones(&document);
    take_out(event, &mut document, key, stamp);
    Ok(Edited::Content(
        checked(document)?,
        Some(checked(separated)?),
    ))
}

fn update_all(
    event: &Event,
    mut document: Document,
    before: &EventDraft,
    draft: &EventDraft,
    stamp: &Stamp,
    changed_slot: bool,
) -> Result<Edited> {
    let host = stamp.host;
    // The editors show the rule but cannot show or replace individual extra dates.
    if !event.more_dates.is_empty() && draft.repeat != before.repeat {
        return Err(unsupported("a new repeat rule would remove extra dates"));
    }
    // Older queued drafts used Custom for the patterns we now recognize.
    let mut repeat = draft.repeat.clone();
    if repeat == RepeatRule::Custom {
        if !matches!(
            before.repeat,
            RepeatRule::Custom | RepeatRule::Pattern { .. }
        ) {
            return Err(invalid("only a stored rule can be custom"));
        }
        repeat = before.repeat.clone();
    }
    for (name, old, new) in [
        ("SUMMARY", &before.title, &draft.title),
        ("LOCATION", &before.location, &draft.location),
        ("DESCRIPTION", &before.description, &draft.description),
    ] {
        if old != new {
            document.main_mut().set_text(name, new);
        }
    }

    // A changed occurrence can have its own labels. Editing another field
    // must not copy those labels onto the series.
    if draft.labels != before.labels {
        if let Some(labels) = &draft.labels {
            set_labels(document.main_mut(), labels);
        }
    }
    if draft.reminders.is_some() && draft.reminders != before.reminders {
        super::reminders::apply(document.main_mut(), event.all_day, draft)?;
    }
    let old_form = Form::of(event);
    let mut form = old_form.clone();
    let is_moved = draft.span != before.span;
    if is_moved {
        let (opened, opened_end) = times(&before.span)?;
        let (start, end) = times(&draft.span)?;
        let (first, first_end) = event.first_times(host);
        form = old_form.after(&before.span, &draft.span)?;
        let same_kind = matches!(old_form, Form::Date) == matches!(form, Form::Date);
        let (moved_first, mut moved_end) = if same_kind {
            // By as much as the opened occurrence, which can have another time than the series.
            (first + start - opened, first_end + end - opened_end)
        } else {
            let day = |civil: i64| civil.div_euclid(DAY_MS) * DAY_MS;
            let moved = day(first) + start - day(opened);
            (moved, moved + end - start)
        };
        if moved_end < moved_first || (moved_end == moved_first && start < end) {
            // The opened occurrence was longer than the others and lost more than they have.
            let shortest = if form == Form::Date {
                DAY_MS
            } else {
                SHORTEST_MS
            };
            moved_end = moved_first + shortest;
        }
        let moved_by = moved_first - first;
        let days = moved_first.div_euclid(DAY_MS) - first.div_euclid(DAY_MS);
        let opened_day = date(super::day_of(opened))?;
        let first_day = date(super::day_of(first))?;
        let month = if days != 0
            && matches!(
                repeat,
                RepeatRule::Pattern {
                    frequency: RepeatFrequency::Monthly | RepeatFrequency::Yearly,
                    ends: RepeatEnd::AfterCount { .. } | RepeatEnd::Forever,
                    ..
                }
            )
            && repeat == before.repeat
            && !changed_slot
            && form == old_form
            && document.main().can_replace_value("RRULE")
        {
            let to = date(super::day_of(start))?;
            monthly::prepare(event.rule.as_deref().ok_or_else(damaged)?, opened_day, to)
        } else {
            None
        };
        // A changed monthly selector supplies its own per-month day shift.
        let delta = if month.is_some() { 0 } else { days };
        let Some((rule, shift)) = move_rule(&before.repeat, &repeat, delta, opened_day, first_day)?
        else {
            return Ok(Edited::Refused(RefusalReason::RepeatDaysFixed));
        };
        if let Some(movement) = &month {
            if movement.target(first_day).is_none() {
                return Ok(Edited::Refused(RefusalReason::RepeatDaysFixed));
            }
            document.main_mut().set("RRULE", movement.line.clone());
        }
        if shift.selective() || month.is_some() {
            if changed_slot || form != old_form {
                return Ok(Edited::Refused(RefusalReason::RepeatDaysFixed));
            }
            let changed = event
                .overrides
                .iter()
                .filter_map(|one| one.replaces.as_ref());
            for slot in event.excluded.iter().chain(changed) {
                let Some(at) = slot.instant(event.zone(), host) else {
                    return Ok(Edited::Refused(RefusalReason::RepeatDaysFixed));
                };
                let civil = old_form.civil(event.key(at, host));
                let day = date(super::day_of(civil))?;
                if shift.collides(day) || month.as_ref().is_some_and(|m| m.target(day).is_none()) {
                    return Ok(Edited::Refused(RefusalReason::RepeatDaysFixed));
                }
            }
        }
        let target = |civil: i64| -> Result<i64> {
            let day = date(super::day_of(civil))?;
            let distance = match &month {
                Some(movement) => {
                    let next = movement.target(day).ok_or_else(|| {
                        unsupported("an exception is outside the monthly pattern")
                    })?;
                    i64::from(next.day() - day.day())
                }
                None => shift.at(day),
            };
            Ok(civil + moved_by + (distance - days) * DAY_MS)
        };
        repeat = rule;
        let anchor = target(first)?;
        set_times(
            document.main_mut(),
            &form,
            anchor,
            anchor + moved_end - moved_first,
        );

        // A new clock applies to every slot, a weekday change only to that weekday.
        let excluded = event
            .excluded(host)
            .into_iter()
            .map(|at| target(old_form.civil(event.key(at, host))))
            .collect::<Result<Vec<_>>>()?;
        if !excluded.is_empty() {
            let line = form.line("EXDATE", &excluded);
            document.main_mut().set("EXDATE", line);
        }
        let mut bad_slot = false;
        document.retain_overrides(|changed| {
            let Some(key) = replaced_key(event, changed, host) else {
                return true;
            };
            let Ok(slot) = target(old_form.civil(key)) else {
                bad_slot = true;
                return true;
            };
            changed.set("RECURRENCE-ID", form.line("RECURRENCE-ID", &[slot]));
            // Between days and times there is no matching occurrence. The web app does the same.
            same_kind
        });
        if bad_slot {
            return Err(damaged());
        }
    }

    let ends_on_a_day = matches!(
        repeat,
        RepeatRule::Every {
            ends: RepeatEnd::OnDate { .. },
            ..
        } | RepeatRule::Pattern {
            ends: RepeatEnd::OnDate { .. },
            ..
        }
    );
    // As long as the rule says what it should, it stays as it was written.
    let written = Event::read_component(document.main()).map(|event| event.repeat_rule(host));
    let is_new_rule = written.as_ref() != Some(&repeat) || (ends_on_a_day && form != old_form);
    if is_new_rule {
        let main = document.main_mut();
        if !main.can_replace_value("RRULE") {
            return Err(unsupported(
                "multiple or parameterized rules cannot be edited",
            ));
        }
        let line = if matches!(repeat, RepeatRule::Pattern { .. }) {
            let written = written.as_ref().filter(|_| form == old_form);
            Some(pattern_line(
                event,
                &before.repeat,
                &repeat,
                &form,
                written,
            )?)
        } else {
            let mut line = rule_line(&repeat, &form)?;
            if let (RepeatRule::Pattern { .. } | RepeatRule::Every { .. }, Some(line), Some(raw)) =
                (&before.repeat, &mut line, &event.rule)
            {
                // A new frequency replaces day selectors, not the week start.
                for part in raw.split(';') {
                    if part
                        .split_once('=')
                        .is_some_and(|(key, _)| key.eq_ignore_ascii_case("WKST"))
                    {
                        line.push(';');
                        line.push_str(part);
                    }
                }
            }
            line
        };
        match line {
            Some(rule) => main.set("RRULE", rule),
            None => {
                for name in ["RRULE", "EXRULE", "EXDATE"] {
                    main.remove(name);
                }
                document.retain_overrides(|_| false);
            }
        }
    }
    set_stamp(document.main_mut(), "LAST-MODIFIED", stamp.now);
    let content = if is_moved || is_new_rule {
        checked_series(document, host)?
    } else {
        checked(document)?
    };
    Ok(Edited::Content(content, None))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reminder_times_match_the_web_editor() {
        let data = include_str!("../../../../packages/core/fixtures/event-reminders.json");
        type Example = (&'static str, i32, &'static str, Option<i32>);
        let cases: Vec<Example> = serde_json::from_str(data).unwrap();
        for (raw, minutes, canonical, all_day) in cases {
            let offset = super::super::alarms::read_offset(raw);
            assert_eq!(offset, Some(-i64::from(minutes) * 60_000));
            assert_eq!(trigger(minutes), canonical);
            assert_eq!(switch_reminder(minutes, true).ok(), all_day);
            let midnight = minutes.div_euclid(1440) * 1440;
            let timed = switch_reminder(all_day.unwrap_or(minutes), false).unwrap();
            assert_eq!(timed, midnight.max(0));
        }
        assert!(switch_reminder(-1440, false).is_err());
        assert!(switch_reminder(525601, true).is_err());
    }

    const BERLIN: &str = "Europe/Berlin";
    /// 1 June 2026, 12:00 in UTC. It is a Monday.
    const NOW: i64 = 1_780_315_200_000;
    const HOUR: i64 = 3_600_000;

    const DAILY: &str = "SUMMARY:Daily\nDTSTART;TZID=Europe/Berlin:20260601T100000\n\
                         DTEND;TZID=Europe/Berlin:20260601T110000\nRRULE:FREQ=DAILY;COUNT=5";
    /// Without the second occurrence, and with the fourth at another time.
    const CHANGED: &str = "EXDATE;TZID=Europe/Berlin:20260602T100000\n\
                           X-PRIVATE:kept\nBEGIN:VALARM\nACTION:DISPLAY\nEND:VALARM\nEND:VEVENT\n\
                           BEGIN:VEVENT\nUID:1\nRECURRENCE-ID;TZID=Europe/Berlin:20260604T100000\n\
                           SUMMARY:Later\nDTSTART;TZID=Europe/Berlin:20260604T150000";

    fn berlin() -> TimeZone {
        TimeZone::get(BERLIN).unwrap()
    }

    pub(super) fn stamped<T>(edit: impl FnOnce(&Stamp) -> T) -> T {
        edit(&Stamp {
            uid: "new",
            now: NOW,
            host: &berlin(),
        })
    }

    pub(super) fn item(lines: &str) -> String {
        format!(
            "BEGIN:VCALENDAR\nVERSION:2.0\nBEGIN:VEVENT\nUID:1\n{lines}\nEND:VEVENT\nEND:VCALENDAR\n"
        )
        .replace('\n', "\r\n")
    }

    pub(super) fn weekly(rule: &str) -> String {
        item(&DAILY.replace("FREQ=DAILY;COUNT=5", rule))
    }

    fn june(day: i32) -> CivilDate {
        CivilDate {
            year: 2026,
            month: 6,
            day,
        }
    }

    /// An hour long.
    fn timed(day: i32, hour: i32) -> EventSpan {
        let at = |hour| CivilDateTime {
            date: june(day),
            hour,
            minute: 0,
            second: 0,
        };
        EventSpan::Timed {
            start: at(hour),
            end: at(hour + 1),
            zone: Some(BERLIN.to_owned()),
        }
    }

    /// The occurrences in June with their day and hour, and what the editor gets.
    pub(super) fn shown(content: &str) -> Vec<((i32, i32), Option<i64>, EventDraft)> {
        let host = berlin();
        let june = NOW - 14 * HOUR..NOW + 29 * DAY_MS;
        let event = Event::read(content).unwrap();
        let mut shown: Vec<_> = event
            .shown_in(&june, &host)
            .iter()
            .map(|shown| {
                let at = match shown.span(&host, BERLIN) {
                    EventSpan::AllDay { first_day, .. } => (first_day.day, 0),
                    EventSpan::Timed { start, .. } => (start.date.day, start.hour),
                };
                (at, shown.key, shown.draft("home", &host))
            })
            .collect();
        shown.sort_by_key(|(at, ..)| *at);
        shown
    }

    #[test]
    fn month_moves_use_the_position_in_each_month() {
        for (old, new) in [
            ("BYMONTHDAY=1", "BYMONTHDAY=10"),
            ("BYDAY=1MO", "BYDAY=2WE"),
            ("BYDAY=MO;BYSETPOS=1", "BYDAY=WE;BYSETPOS=2"),
        ] {
            let original = weekly(&format!("FREQ=MONTHLY;{old};COUNT=4"));
            let moved = change_all(&original, 1, |d| d.span = timed(10, 10));
            assert!(moved.contains(&format!("RRULE:FREQ=MONTHLY;{new};COUNT=4")));
            assert!(moved.contains("DTSTART;TZID=Europe/Berlin:20260610T100000"));
        }
        let original = item(&format!(
            "{}\nEXDATE;TZID=Europe/Berlin:20260706T100000",
            DAILY.replace("FREQ=DAILY;COUNT=5", "FREQ=MONTHLY;BYDAY=1MO;COUNT=4")
        ));
        let moved = change_all(&original, 1, |d| d.span = timed(10, 10));
        assert!(moved.contains("EXDATE;TZID=Europe/Berlin:20260708T100000"));
        let last = change_all(&original, 1, |d| d.span = timed(30, 10));
        assert!(last.contains("BYDAY=-1TU"));
        assert!(last.contains("EXDATE;TZID=Europe/Berlin:20260728T100000"));
    }

    #[test]
    fn year_positions_do_not_jump_between_months() {
        let several = weekly("FREQ=YEARLY;BYMONTH=6,9;BYDAY=MO;BYSETPOS=1;COUNT=4");
        let all = EditScope::AllOccurrences;
        assert_eq!(
            change(&several, 1, all, |d| d.span = timed(30, 10)),
            Ok(Edited::Refused(RefusalReason::RepeatDaysFixed))
        );
        let single = several.replace("6,9", "6");
        let moved = change_all(&single, 1, |d| d.span = timed(30, 10));
        assert!(moved.contains("BYMONTH=6;BYDAY=TU;BYSETPOS=-1"));
        let last = weekly("FREQ=MONTHLY;BYMONTHDAY=-1").replace("20260601", "20260630");
        let moved = change_all(&last, 30, |d| d.span = timed(29, 10));
        assert!(moved.contains("BYMONTHDAY=-2"));
    }

    #[test]
    fn moving_from_july_tracks_the_selected_slot_and_changed_august_date() {
        let host = berlin();
        let rule = "FREQ=MONTHLY;BYDAY=1MO;COUNT=4";
        let original = item(&format!(
            "{}\nEND:VEVENT\nBEGIN:VEVENT\nUID:1\nRECURRENCE-ID;TZID=Europe/Berlin:20260803T100000\nDTSTART;TZID=Europe/Berlin:20260805T120000",
            DAILY.replace("FREQ=DAILY;COUNT=5", rule)
        ));
        let before = Event::read(&original).unwrap();
        let range = NOW - DAY_MS..NOW + 120 * DAY_MS;
        let july = before
            .shown_in(&range, &host)
            .into_iter()
            .find(|one| date_text(wall_time_in_zone(&host, one.start)) == "20260706")
            .unwrap();
        let mut draft = july.draft("home", &host);
        draft.repeat = RepeatRule::Custom;
        if let EventSpan::Timed { start, end, .. } = &mut draft.span {
            start.date.day = 8;
            end.date.day = 8;
        }
        let all = EditScope::AllOccurrences;
        let edited = stamped(|stamp| update(&original, july.key, &draft, all, stamp));
        let Ok(Edited::Content(text, None)) = edited else {
            panic!("{edited:?}");
        };
        assert!(text.contains("RECURRENCE-ID;TZID=Europe/Berlin:20260812T100000"));
        let after = Event::read(&text).unwrap();
        let mut dates: Vec<_> = after
            .shown_in(&range, &host)
            .iter()
            .map(|one| (date_text(wall_time_in_zone(&host, one.start)), one.key))
            .collect();
        dates.sort();
        assert_eq!(
            moved_key(&before, &after, july.key, &draft, &host),
            dates[1].1
        );
        let days: Vec<_> = dates.iter().map(|one| one.0.as_str()).collect();
        assert_eq!(days, ["20260610", "20260708", "20260805", "20260909"]);
    }

    #[test]
    fn stored_patterns_keep_their_days_and_unchanged_cutoff() {
        for days in [
            "MONTHLY;BYDAY=1MO",
            "MONTHLY;BYMONTHDAY=1",
            "WEEKLY;WKST=SU;BYDAY=MO;BYMONTH=6",
            "MONTHLY;BYDAY=MO,TU;BYSETPOS=1",
            "YEARLY;BYMONTH=6;BYMONTHDAY=1",
        ] {
            let rule = format!("FREQ={days};UNTIL=20261215T090000Z");
            let original = item(&DAILY.replace("FREQ=DAILY;COUNT=5", &rule));
            let changed = change_all(&original, 1, |draft| {
                let RepeatRule::Pattern { interval, .. } = &mut draft.repeat else {
                    panic!("expected a stored pattern");
                };
                *interval = 3;
            });
            let expected = format!("{rule};INTERVAL=3");
            assert_eq!(Event::read(&changed).unwrap().rule, Some(expected));
            let ended = change_all(&changed, 1, |draft| {
                let RepeatRule::Pattern { ends, .. } = &mut draft.repeat else {
                    panic!("lost pattern");
                };
                *ends = RepeatEnd::AfterCount { count: 4 };
            });
            assert!(ended.contains(&format!("RRULE:FREQ={days};INTERVAL=3;COUNT=4")));
            assert!(!ended.contains("UNTIL="));
            let legacy = change_all(&ended, 1, |draft| draft.repeat = RepeatRule::Custom);
            assert!(legacy.contains(&format!("RRULE:FREQ={days};INTERVAL=3;COUNT=4")));
        }
    }

    #[test]
    fn changing_the_clock_keeps_the_final_pattern_occurrence() {
        for (limit, days) in [
            ("20260615T075959Z", vec![1]),
            ("20260615T080000Z", vec![1, 15]),
        ] {
            let item = weekly(&format!(
                "FREQ=WEEKLY;WKST=SU;BYDAY=MO;INTERVAL=2;UNTIL={limit}"
            ));
            for hour in [6, 11, 22] {
                let edited = change_all(&item, 1, |draft| draft.span = timed(1, hour));
                assert_eq!(
                    times_of(&edited),
                    days.iter().map(|&day| (day, hour)).collect::<Vec<_>>()
                );
            }
        }
    }

    #[test]
    fn every_week_can_move_and_preserves_a_sunday_week_start() {
        let series = weekly("FREQ=WEEKLY;WKST=SU;BYDAY=MO;COUNT=3");
        for day in [2, 8] {
            let edited = change_all(&series, 1, |draft| draft.span = timed(day, 10));
            assert_eq!(
                times_of(&edited),
                [(day, 10), (day + 7, 10), (day + 14, 10)]
            );
            assert!(edited.contains("WKST=SU"));
            assert!(matches!(
                shown(&edited)[0].2.repeat,
                RepeatRule::Every { .. }
            ));
        }
        let edited = change_all(&series, 1, |draft| {
            if let RepeatRule::Every { interval, .. } = &mut draft.repeat {
                *interval = 2;
            }
        });
        assert!(edited.contains("WKST=SU"));
        assert_eq!(times_of(&edited), [(1, 10), (15, 10), (29, 10)]);
    }

    #[test]
    fn old_single_edits_keep_pattern_days_and_ambiguous_rules_cannot_be_replaced() {
        let series = DAILY.replace("FREQ=DAILY;COUNT=5", "FREQ=MONTHLY;BYDAY=1MO");
        let edited = change(&item(&series), 1, EditScope::ThisOccurrence, |draft| {
            draft.title = "Old draft".into();
            draft.repeat = RepeatRule::Custom;
        });
        let Ok(Edited::Content(content, Some(detached))) = edited else {
            panic!("legacy edit failed")
        };
        assert!(detached.contains("SUMMARY:Old draft"));
        assert!(!detached.contains("RRULE:"));
        assert!(content.contains("SUMMARY:Daily"));
        assert!(content.contains("RRULE:FREQ=MONTHLY;BYDAY=1MO"));
        for prefix in ["RRULE;X-KEEP=1:", "RRULE:FREQ=WEEKLY\nRRULE:"] {
            let original = item(&series.replace("RRULE:", prefix));
            let changed = change(&original, 1, EditScope::AllOccurrences, |draft| {
                draft.repeat = RepeatRule::Never;
            });
            assert!(matches!(changed, Err(CoreError::Unsupported { .. })));
        }
    }

    #[test]
    fn a_simple_event_cannot_acquire_a_pattern_without_the_original_days() {
        let edited = change(&item(DAILY), 1, EditScope::AllOccurrences, |draft| {
            draft.repeat = RepeatRule::Pattern {
                frequency: RepeatFrequency::Monthly,
                interval: 1,
                ends: RepeatEnd::Forever,
            };
        });
        assert!(matches!(edited, Err(CoreError::InvalidInput { .. })));
    }

    #[test]
    fn retry_cannot_overwrite_an_imported_alarm() {
        let alarm = "BEGIN:VALARM\nACTION:AUDIO\nTRIGGER:-PT15M\nX-ID:1\nEND:VALARM";
        let kept = item(&format!("{DAILY}\n{alarm}"));
        let draft = shown(&kept).remove(0).2;
        let retry =
            |minutes| stamped(|stamp| create_with_reminder(&draft, stamp, minutes, Some(&kept)));
        assert!(retry(Some(5)).is_err());
        assert!(retry(None).unwrap().contains(&alarm.replace('\n', "\r\n")));
    }

    #[test]
    fn new_display_alarms_match_the_web_editor() {
        let mut draft = shown(&item(DAILY)).remove(0).2;
        draft.title = " Lunch, tea;\ncoffee ".to_owned();
        let save = |draft: &EventDraft, minutes| {
            stamped(|stamp| create_with_reminder(draft, stamp, minutes, None))
        };
        assert!(!save(&draft, None).unwrap().contains("VALARM"));
        for bad in [i32::MIN, -1, 525_601] {
            assert!(matches!(
                save(&draft, Some(bad)),
                Err(CoreError::InvalidInput { .. })
            ));
        }
        for (minutes, expected) in [
            (0, "PT0S"),
            (15, "-PT15M"),
            (90, "-PT90M"),
            (120, "-PT2H"),
            (1440, "-P1D"),
            (525_600, "-P365D"),
        ] {
            let content = save(&draft, Some(minutes)).unwrap();
            let alarm = format!(
                "BEGIN:VALARM\r\nACTION:DISPLAY\r\nTRIGGER:{expected}\r\n\
                 DESCRIPTION:Lunch\\, tea\\;\\ncoffee\r\nEND:VALARM\r\n"
            );
            assert!(content.contains(&alarm));
            assert_eq!(Event::read(&content).unwrap().alarms.len(), 1);
        }
        draft.span = EventSpan::AllDay {
            first_day: june(1),
            last_day: june(1),
        };
        assert!(save(&draft, Some(-1440)).is_err());
        for (minutes, expected) in [(-540, "PT9H"), (-570, "PT570M"), (-1439, "PT1439M")] {
            let content = save(&draft, Some(minutes)).unwrap();
            assert!(content.contains(&format!("TRIGGER;X-SILENTSUITE-LOCAL=TRUE:{expected}\r\n")));
        }
    }

    pub(super) fn times_of(content: &str) -> Vec<(i32, i32)> {
        shown(content).into_iter().map(|(at, ..)| at).collect()
    }

    /// Opens the occurrence on a day in June and saves it again.
    pub(super) fn change(
        content: &str,
        day: i32,
        scope: EditScope,
        change: impl FnOnce(&mut EventDraft),
    ) -> Result<Edited> {
        let shown = shown(content);
        let (_, key, draft) = shown.iter().find(|(at, ..)| at.0 == day).unwrap();
        let mut draft = draft.clone();
        change(&mut draft);
        stamped(|stamp| update(content, *key, &draft, scope, stamp))
    }

    fn change_all(content: &str, day: i32, edit: impl FnOnce(&mut EventDraft)) -> String {
        match change(content, day, EditScope::AllOccurrences, edit) {
            Ok(Edited::Content(content, None)) => content,
            other => panic!("{other:?}"),
        }
    }

    #[test]
    fn custom_zone_can_be_kept_but_never_reinterpreted() {
        let definition = "BEGIN:VTIMEZONE\r\nTZID:Local/Studio\r\nEND:VTIMEZONE\r\n";
        let original = item(&DAILY.replace(BERLIN, "Local/Studio"))
            .replace("BEGIN:VEVENT", &format!("{definition}BEGIN:VEVENT"));
        let draft = shown(&original).remove(0).2;
        assert!(matches!(
            &draft.span,
            EventSpan::Timed { zone: Some(name), .. } if name == "Local/Studio"
        ));
        assert!(crate::days::check(&draft).is_err());
        assert!(stamped(|stamp| create(&draft, stamp)).is_err());
        let second = shown(&original)[1].1.unwrap();
        assert!(stamped(|stamp| exclude(&original, second, stamp)).is_err());
        assert!(stamped(|stamp| truncate(&original, second, stamp)).is_err());
        let renamed = change_all(&original, 1, |d| d.title = "Renamed".to_owned());
        assert!(renamed.contains(definition));
        assert!(renamed.contains("SUMMARY:Renamed"));
        assert!(renamed.contains("DTSTART;TZID=Local/Studio:20260601T100000"));
        assert!(renamed.contains("DTEND;TZID=Local/Studio:20260601T110000"));
        assert!(renamed.contains("RRULE:FREQ=DAILY;COUNT=5"));
        let all = EditScope::AllOccurrences;
        assert!(change(&original, 1, all, |d| d.span = timed(1, 10)).is_err());
        assert!(change(&original, 1, all, |d| d.reminders = Some(vec![])).is_err());
        for scope in [EditScope::ThisOccurrence, EditScope::ThisAndFuture] {
            assert!(change(&original, 2, scope, |_| {}).is_err());
        }
        assert!(change(&item(DAILY), 1, all, |d| d.span = draft.span).is_err());
    }

    #[test]
    fn known_series_with_an_unknown_exception_zone_cannot_be_cut() {
        let series = item(&format!(
            "{DAILY}\nEXDATE;TZID=Local/Studio:20260605T100000"
        ));
        let second = shown(&series)[1].1.unwrap();
        assert!(stamped(|stamp| truncate(&series, second, stamp)).is_err());
        assert!(stamped(|stamp| exclude(&series, second, stamp)).is_err());
    }

    fn separate_one(content: &str, day: i32) -> (String, String) {
        let edited = change(content, day, EditScope::ThisOccurrence, |draft| {
            draft.title = "Own".to_owned();
        });
        match edited {
            Ok(Edited::Content(series, Some(own))) => (series, own),
            other => panic!("{other:?}"),
        }
    }

    #[test]
    fn only_editable_reminders_can_be_removed_or_replaced() {
        let foreign = "BEGIN:VALARM\nACTION:AUDIO\nTRIGGER:-PT15M\nX-KEEP:one\nEND:VALARM";
        let local = "BEGIN:VALARM\nACTION:DISPLAY\nTRIGGER:-PT900S\nX-KEEP:two\nEND:VALARM";
        let original = item(&format!("{DAILY}\n{foreign}\n{local}"));
        let rows = shown(&original).remove(0).2.reminders.unwrap();
        assert_eq!(rows.len(), 2);
        assert_eq!(rows[0].minutes, None);
        assert_eq!(rows[1].minutes, Some(15));
        assert_eq!(rows[1].stored_row, Some(1));
        for legacy in [true, false] {
            let text = change_all(&original, 1, |draft| {
                draft.title = "Renamed".to_owned();
                if legacy {
                    draft.reminders = None;
                }
            });
            assert!(text.contains(&local.replace('\n', "\r\n")));
            assert!(text.contains(&foreign.replace('\n', "\r\n")));
        }
        let clear = change_all(&original, 1, |draft| draft.reminders = Some(vec![]));
        assert!(clear.contains(&foreign.replace('\n', "\r\n")));
        assert!(!clear.contains("X-KEEP:two"));
        let bad = change(&original, 1, EditScope::AllOccurrences, |draft| {
            draft.reminders.as_mut().unwrap()[0].minutes = Some(30);
        });
        assert!(bad.is_err());
        let separate = change(&original, 2, EditScope::ThisOccurrence, |draft| {
            draft.reminders.as_mut().unwrap()[1].minutes = Some(120);
        });
        let Edited::Content(series, Some(one)) = separate.unwrap() else {
            panic!("expected a separate event");
        };
        assert!(series.contains(&local.replace('\n', "\r\n")));
        assert!(one.contains(&foreign.replace('\n', "\r\n")));
        assert!(one.contains("TRIGGER:-PT2H"));
        assert!(!one.contains("X-KEEP:two"));
    }

    #[test]
    fn a_kept_reminder_follows_its_original_alarm_only_when_unambiguous() {
        let a = "BEGIN:VALARM\nACTION:DISPLAY\nTRIGGER:-PT15M\nEND:VALARM";
        let b = "BEGIN:VALARM\nACTION:DISPLAY\nTRIGGER:-PT60M\nEND:VALARM";
        let content = item(&format!("{DAILY}\n{a}"));
        let base = Event::read(&content).unwrap();
        let cleared = change_all(&content, 1, |d| d.reminders = Some(vec![]));
        let left = Event::read(&cleared).unwrap();
        let fit = |text: &str| {
            let now = Event::read(text).unwrap();
            let mut draft = shown(text).remove(0).2;
            super::super::reminders::rebase(&base, &left, &now, &mut draft)?;
            Some(draft)
        };
        let inserted = item(&format!("{DAILY}\n{b}\n{a}"));
        let fitted = fit(&inserted).unwrap();
        let saved = change_all(&inserted, 1, |draft| *draft = fitted);
        assert!(saved.contains("TRIGGER:-PT60M"));
        assert!(!saved.contains("TRIGGER:-PT15M"));
        assert!(fit(&item(&format!("{DAILY}\n{b}"))).is_some());
        assert!(fit(&item(&format!("{DAILY}\n{a}\n{a}"))).is_none());
    }

    #[test]
    fn older_drafts_without_labels_do_not_remove_categories() {
        let original = item(&format!("{DAILY}\nCATEGORIES:Work"));
        let mut stored = serde_json::to_value(&shown(&original)[0].2).unwrap();
        stored.as_object_mut().unwrap().remove("labels");
        let draft: EventDraft = serde_json::from_value(stored).unwrap();
        assert_eq!(draft.labels, None);
        let renamed = change_all(&original, 1, |now| {
            now.labels = draft.labels;
            now.title = "Renamed".to_owned();
        });
        assert!(renamed.contains("CATEGORIES:Work"));
    }

    #[test]
    fn event_labels_preserve_untouched_lines_and_stay_with_the_chosen_scope() {
        let categories = "CATEGORIES;LANGUAGE=en:Work,Side\\, project";
        let original = item(&format!("{DAILY}\n{categories}"));
        let renamed = change_all(&original, 1, |draft| {
            assert_eq!(draft.labels.as_ref().unwrap(), &["Work", "Side, project"]);
            draft.title = "Renamed".to_owned();
        });
        assert!(renamed.contains(categories));
        let (series, single) = separate_one(&renamed, 2);
        assert!(series.contains(categories) && single.contains(categories));
        let changed = change(&original, 3, EditScope::ThisOccurrence, |draft| {
            draft.labels = Some(vec!["A,B".into(), "C;D".into()]);
        });
        let Ok(Edited::Content(series, Some(one))) = changed else {
            panic!("expected a separate labeled occurrence");
        };
        assert!(series.contains(categories));
        assert!(one.contains("CATEGORIES:A\\,B,C\\;D"));
        assert!(!one.contains(categories));
        let cleared = change_all(&renamed, 1, |draft| draft.labels = Some(Vec::new()));
        assert!(!cleared.contains("CATEGORIES"));
    }

    #[test]
    fn renaming_one_date_keeps_its_end_when_midnight_is_skipped() {
        let host = TimeZone::get("America/Santiago").unwrap();
        let stamp = Stamp {
            host: &host,
            now: NOW,
            uid: "new",
        };
        let content =
            item("DTSTART;VALUE=DATE:20260829\nDTEND;VALUE=DATE:20260830\nRRULE:FREQ=WEEKLY");
        let key = civil_at(2026, 8, 5);
        let event = Event::read(&content).unwrap();
        let mut draft = event.occurrence(key, &host).unwrap().draft("home", &host);
        draft.title = "Renamed".to_owned();
        match update(&content, key, &draft, EditScope::ThisOccurrence, &stamp) {
            Ok(Edited::Content(_, Some(own))) => {
                assert!(own.contains("DTEND;VALUE=DATE:20260906"));
            }
            other => panic!("{other:?}"),
        }
    }

    #[test]
    fn a_new_event_is_read_as_it_was_drafted() {
        let host = berlin();
        let zoned = |name: Option<&str>| match timed(2, 9) {
            EventSpan::Timed { start, end, .. } => EventSpan::Timed {
                start,
                end,
                zone: name.map(str::to_owned),
            },
            all_day => all_day,
        };
        let all_day = EventSpan::AllDay {
            first_day: june(2),
            last_day: june(3),
        };
        let spans = [
            all_day,
            zoned(Some(BERLIN)),
            zoned(Some("America/New_York")),
            zoned(Some("UTC")),
            zoned(None),
        ];
        for span in spans {
            for repeat in [
                RepeatRule::Never,
                RepeatRule::Every {
                    frequency: RepeatFrequency::Weekly,
                    interval: 2,
                    weekdays: vec![Weekday::Tuesday, Weekday::Friday],
                    ends: RepeatEnd::OnDate { last_day: june(16) },
                },
            ] {
                let draft = EventDraft {
                    labels: None,
                    reminders: None,
                    calendar_id: "home".to_owned(),
                    title: "Müller; 日本, \\n".to_owned(),
                    location: String::new(),
                    description: "One\nTwo".to_owned(),
                    span: span.clone(),
                    repeat,
                };
                let content = stamped(|stamp| create(&draft, stamp)).unwrap();
                assert!(content.contains("\r\nUID:new\r\nDTSTAMP:20260601T120000Z\r\n"));
                let event = Event::read(&content).unwrap();
                let shown = shown(&content);
                assert_eq!(shown[0].2, draft);
                let expected = if event.repeats() { 3 } else { 1 };
                // Tuesday and Friday, and the last day itself.
                assert_eq!(shown.len(), expected);
                assert!(event.occurrence(shown[0].1, &host).is_some());
            }
        }
    }

    #[test]
    fn a_chosen_utc_is_told_from_a_plain_instant() {
        const MARK: &str = "\r\nX-SILENTSUITE-TZID:UTC\r\n";
        let in_zone = |name: &str, hour: i32| match timed(1, hour) {
            EventSpan::Timed { start, end, .. } => EventSpan::Timed {
                start,
                end,
                zone: Some(name.to_owned()),
            },
            all_day => all_day,
        };
        let chosen = change_all(&item(DAILY), 1, |draft| draft.span = in_zone("UTC", 8));
        assert!(chosen.contains(MARK) && chosen.contains("DTSTART:20260601T080000Z"));
        // It stays with the event and goes when another zone is chosen.
        let later = change_all(&chosen, 1, |draft| draft.span = in_zone("UTC", 9));
        assert!(later.contains(MARK));
        let zoned = change_all(&later, 1, |draft| draft.span = in_zone(BERLIN, 9));
        assert!(!zoned.contains("X-SILENTSUITE-TZID"));
        let whole_day = change_all(&chosen, 1, |draft| {
            draft.span = EventSpan::AllDay {
                first_day: june(1),
                last_day: june(1),
            };
        });
        assert!(!whole_day.contains("X-SILENTSUITE-TZID"));

        let plain = "SUMMARY:Call\nDTSTART:20260601T080000Z\nDTEND:20260601T090000Z\n\
                     RRULE:FREQ=DAILY;COUNT=5";
        let moved = change_all(&item(plain), 1, |draft| draft.span = in_zone("UTC", 9));
        assert!(moved.contains("DTSTART:20260601T090000Z"));
        assert!(!moved.contains("X-SILENTSUITE-TZID"));
        for (content, has_mark) in [(item(plain), false), (chosen, true)] {
            let (_, own) = separate_one(&content, 3);
            assert_eq!(own.contains(MARK), has_mark);
        }
    }

    #[test]
    fn what_the_user_did_not_change_stays_as_it_is() {
        let content = item(&format!(
            "LAST-MODIFIED:20260101T000000Z\nX-OTHER;X-A=\"1:2\":a\\,b\nGEO:1;2\n{DAILY}\n{CHANGED}"
        ));
        let edited = change_all(&content, 1, |draft| draft.title = "A, B".to_owned());
        let expected = content
            .replace("SUMMARY:Daily", "SUMMARY:A\\, B")
            .replace("20260101T000000Z", "20260601T120000Z");
        assert_eq!(edited, expected);
    }

    #[test]
    fn a_series_on_one_weekday_moves_to_another() {
        let to_wednesday = |draft: &mut EventDraft| draft.span = timed(10, 9);
        let edited = change_all(&weekly("FREQ=WEEKLY;BYDAY=MO;COUNT=3"), 8, to_wednesday);
        assert_eq!(times_of(&edited), [(3, 9), (10, 9), (17, 9)]);
        assert!(edited.contains("\r\nRRULE:FREQ=WEEKLY;BYDAY=WE;COUNT=3\r\n"));
        let edited = change_all(&weekly("FREQ=WEEKLY;COUNT=3"), 8, to_wednesday);
        assert_eq!(times_of(&edited), [(3, 9), (10, 9), (17, 9)]);
    }

    #[test]
    fn moves_do_not_cross_an_unnamed_start_or_reuse_an_old_exception() {
        let all = EditScope::AllOccurrences;
        let refused = Ok(Edited::Refused(RefusalReason::RepeatDaysFixed));
        for (start, days, opened, destination) in [(2, "WE,FR", 3, 1), (4, "MO,WE", 10, 12)] {
            let rule = format!("FREQ=WEEKLY;BYDAY={days};COUNT=5");
            let content = weekly(&rule).replace("0601T", &format!("060{start}T"));
            assert_eq!(
                change(&content, opened, all, |draft| {
                    draft.span = timed(destination, 10);
                }),
                refused
            );
        }
        let series = DAILY.replace("FREQ=DAILY;COUNT=5", "FREQ=WEEKLY;BYDAY=MO,WE;COUNT=6");
        let exclusion = "EXDATE;TZID=Europe/Berlin:20260611T100000";
        for changes in [exclusion, CHANGED] {
            let content = item(&format!("{series}\n{changes}"));
            assert_eq!(
                change(&content, 3, all, |draft| draft.span = timed(4, 10)),
                refused
            );
        }
    }

    #[test]
    fn only_the_moved_weekday_takes_its_exceptions_and_cutoff_along() {
        let end = "FREQ=WEEKLY;BYDAY=MO,WE;UNTIL=20260610T080000Z";
        let content = weekly(end);
        let edited = change_all(&content, 3, |draft| draft.span = timed(4, 10));
        assert_eq!(times_of(&edited), [(1, 10), (4, 10), (8, 10), (11, 10)]);
        let content = weekly(&end.replace("0610", "0609"));
        let edited = change_all(&content, 3, |draft| draft.span = timed(2, 10));
        assert_eq!(times_of(&edited), [(1, 10), (2, 10), (8, 10)]);
        let series = DAILY.replace("FREQ=DAILY;COUNT=5", "FREQ=WEEKLY;BYDAY=MO,WE;COUNT=6");
        let changes = CHANGED.replace("0602", "0610").replace("0604", "0608");
        let content = item(&format!("{series}\n{changes}"));
        let edited = change_all(&content, 3, |draft| draft.span = timed(4, 10));
        assert!(edited.contains("EXDATE;TZID=Europe/Berlin:20260611T100000"));
        assert!(edited.contains("RECURRENCE-ID;TZID=Europe/Berlin:20260608T100000"));
        assert_eq!(
            times_of(&edited),
            [(1, 10), (4, 10), (8, 15), (15, 10), (18, 10)]
        );
    }

    #[test]
    fn changing_one_weekday_keeps_the_other_days_and_the_count() {
        let all = EditScope::AllOccurrences;
        let refused = Ok(Edited::Refused(RefusalReason::RepeatDaysFixed));
        let content = weekly("FREQ=WEEKLY;BYDAY=MO,WE,FR;COUNT=4");
        let edited = change_all(&content, 3, |draft| draft.span = timed(4, 11));
        assert_eq!(times_of(&edited), [(1, 11), (4, 11), (5, 11), (8, 11)]);
        let (_, key, mut draft) = shown(&content).remove(1);
        draft.span = timed(4, 11);
        let at = moved_key(
            &Event::read(&content).unwrap(),
            &Event::read(&edited).unwrap(),
            key,
            &draft,
            &berlin(),
        );
        assert_eq!(at, shown(&edited)[1].1);
        let edited = change_all(&content, 1, |draft| draft.span = timed(2, 10));
        assert_eq!(times_of(&edited), [(2, 10), (3, 10), (5, 10), (9, 10)]);
        // Do not collapse two slots or silently reorder a bounded rule.
        for day in [5, 6, 9] {
            assert_eq!(
                change(&content, 3, all, |draft| draft.span = timed(day, 10)),
                refused
            );
        }
        let monthly = weekly("FREQ=MONTHLY;BYDAY=1MO");
        let edited = change_all(&monthly, 1, |draft| draft.span = timed(2, 10));
        assert!(edited.contains("RRULE:FREQ=MONTHLY;BYDAY=1TU"));
        assert_eq!(times_of(&edited), [(2, 10)]);
        for parts in [
            "BYDAY=1MO,2TU",
            "BYDAY=MO,TU;BYSETPOS=1",
            "BYDAY=1MO;UNTIL=20261201",
        ] {
            let rule = weekly(&format!("FREQ=MONTHLY;{parts}"));
            assert_eq!(
                change(&rule, 1, all, |draft| draft.span = timed(2, 10)),
                refused
            );
        }

        // Another time, a whole week, or other weekdays are all possible.
        let edited = change_all(&content, 3, |draft| draft.span = timed(3, 15));
        assert_eq!(times_of(&edited), [(1, 15), (3, 15), (5, 15), (8, 15)]);
        assert!(edited.contains("\r\nRRULE:FREQ=WEEKLY;BYDAY=MO,WE,FR;COUNT=4\r\n"));
        let edited = change_all(&monthly, 1, |draft| draft.span = timed(1, 15));
        assert_eq!(times_of(&edited), [(1, 15)]);
        let edited = change_all(&content, 3, |draft| draft.span = timed(10, 10));
        assert_eq!(times_of(&edited), [(8, 10), (10, 10), (12, 10), (15, 10)]);
        let edited = change_all(&content, 3, |draft| {
            draft.span = timed(4, 10);
            if let RepeatRule::Every { weekdays, .. } = &mut draft.repeat {
                *weekdays = vec![Weekday::Tuesday, Weekday::Thursday];
            }
        });
        assert_eq!(times_of(&edited), [(2, 10), (4, 10), (9, 10), (11, 10)]);
        // One occurrence can always move.
        let one = change(&content, 3, EditScope::ThisOccurrence, |draft| {
            draft.span = timed(4, 10);
        });
        let Ok(Edited::Content(series, Some(own))) = one else {
            panic!("{one:?}");
        };
        assert_eq!(times_of(&series), [(1, 10), (5, 10), (8, 10)]);
        assert_eq!(times_of(&own), [(4, 10)]);
    }

    #[test]
    fn what_belongs_to_the_series_moves_with_it() {
        let content = item(&format!("{DAILY}\n{CHANGED}"));
        assert_eq!(times_of(&content), [(1, 10), (3, 10), (4, 15), (5, 10)]);
        let edited = change_all(&content, 1, |draft| draft.span = timed(2, 11));
        assert_eq!(times_of(&edited), [(2, 11), (4, 11), (4, 15), (6, 11)]);

        let edited = change_all(&content, 1, |draft| {
            draft.span = EventSpan::AllDay {
                first_day: june(1),
                last_day: june(1),
            };
        });
        assert_eq!(times_of(&edited), [(1, 0), (3, 0), (4, 0), (5, 0)]);

        let until = weekly("FREQ=DAILY;UNTIL=20260603T080000Z");
        assert_eq!(times_of(&until), [(1, 10), (2, 10), (3, 10)]);
        let edited = change_all(&until, 2, |draft| draft.span = timed(3, 22));
        assert_eq!(times_of(&edited), [(2, 22), (3, 22), (4, 22)]);
        assert!(edited.contains("UNTIL=20260604T215959Z"));

        let edited = change_all(&content, 1, |draft| draft.repeat = RepeatRule::Never);
        assert_eq!(times_of(&edited), [(1, 10)]);
        assert!(!edited.contains("RECURRENCE-ID") && !edited.contains("EXDATE"));
    }

    #[test]
    fn a_series_takes_place_at_least_once() {
        let all = EditScope::AllOccurrences;
        let refused = invalid("the event never takes place");
        let until = |day: i32| RepeatRule::Every {
            frequency: RepeatFrequency::Daily,
            interval: 1,
            weekdays: Vec::new(),
            ends: RepeatEnd::OnDate {
                last_day: june(day),
            },
        };
        let new = |last_day: i32| {
            let draft = EventDraft {
                labels: None,
                reminders: None,
                calendar_id: "home".to_owned(),
                title: "New".to_owned(),
                location: String::new(),
                description: String::new(),
                span: timed(10, 9),
                repeat: until(last_day),
            };
            stamped(|stamp| create(&draft, stamp))
        };
        assert_eq!(new(9), Err(refused.clone()));
        assert_eq!(times_of(&new(10).unwrap()), [(10, 9)]);

        // What counts is the first day of the series after the move, not the opened occurrence.
        let content = weekly("FREQ=DAILY;UNTIL=20260603T080000Z");
        let edited = change_all(&content, 3, |draft| draft.repeat = until(1));
        assert_eq!(times_of(&edited), [(1, 10)]);
        let move_to_fifth = |last_day: i32| {
            change(&content, 1, all, |draft| {
                draft.span = timed(5, 10);
                draft.repeat = until(last_day);
            })
        };
        assert_eq!(move_to_fifth(4), Err(refused));
        assert!(move_to_fifth(5).is_ok());
        // The first occurrence was deleted, so the second has to stay.
        let content = weekly("FREQ=DAILY\nEXDATE;TZID=Europe/Berlin:20260601T100000");
        let end_on =
            |last_day: i32| change(&content, 2, all, |draft| draft.repeat = until(last_day));
        assert_eq!(end_on(1), Err(invalid("the event never takes place")));
        assert!(end_on(2).is_ok());
        let content = weekly("FREQ=DAILY;UNTIL=20260603T080000Z");
        // A last day that the user leaves alone moves along.
        let edited = change_all(&content, 1, |draft| draft.span = timed(5, 10));
        assert_eq!(times_of(&edited), [(5, 10), (6, 10), (7, 10)]);
        // One occurrence can move past the end of its series.
        let one = change(&content, 3, EditScope::ThisOccurrence, |draft| {
            draft.span = timed(20, 10);
        });
        assert!(one.is_ok());
    }

    /// The web app ends a series one second before the occurrence that is cut off.
    #[test]
    fn an_occurrence_that_was_cut_off_does_not_come_back() {
        let longer = |draft: &mut EventDraft| {
            if let EventSpan::Timed { end, .. } = &mut draft.span {
                end.minute = 30;
            }
        };
        for until in ["20260604T075959Z", "20260604"] {
            let rule = format!("FREQ=DAILY;UNTIL={until}");
            let content = weekly(&rule);
            assert_eq!(times_of(&content), [(1, 10), (2, 10), (3, 10)]);
            let RepeatRule::Every { ends, .. } = shown(&content)[0].2.repeat.clone() else {
                panic!("the rule is simple");
            };
            assert_eq!(ends, RepeatEnd::OnDate { last_day: june(3) });

            // A rule that still means the same is not written anew.
            let edited = change_all(&content, 1, longer);
            assert_eq!(times_of(&edited), [(1, 10), (2, 10), (3, 10)]);
            assert!(edited.contains(&format!("\r\nRRULE:{rule}\r\n")));
            for hour in [6, 11, 22] {
                let edited = change_all(&content, 1, |draft| draft.span = timed(1, hour));
                assert_eq!(times_of(&edited), [(1, hour), (2, hour), (3, hour)]);
            }
            let edited = change_all(&content, 1, |draft| draft.span = timed(2, 10));
            assert_eq!(times_of(&edited), [(2, 10), (3, 10), (4, 10)]);
            let edited = change_all(&content, 1, |draft| {
                if let RepeatRule::Every { interval, .. } = &mut draft.repeat {
                    *interval = 3;
                }
            });
            assert_eq!(times_of(&edited), [(1, 10)]);
        }
    }

    #[test]
    fn a_changed_occurrence_moves_its_series_by_the_same_amount() {
        let content = item(&format!("{DAILY}\n{CHANGED}"));
        // It takes place at 15:00 and the series at 10:00.
        let longer = change_all(&content, 4, |draft| {
            if let EventSpan::Timed { end, .. } = &mut draft.span {
                end.minute = 30;
            }
        });
        assert_eq!(times_of(&longer), times_of(&content));
        assert!(longer.contains("\r\nDTSTART;TZID=Europe/Berlin:20260601T100000\r\n"));
        assert!(longer.contains("\r\nDTEND;TZID=Europe/Berlin:20260601T113000\r\n"));
        let later = change_all(&content, 4, |draft| draft.span = timed(4, 16));
        assert_eq!(times_of(&later), [(1, 11), (3, 11), (4, 15), (5, 11)]);
        assert!(later.contains("\r\nDTEND;TZID=Europe/Berlin:20260601T120000\r\n"));
        let next_day = change_all(&content, 4, |draft| draft.span = timed(5, 15));
        assert_eq!(times_of(&next_day), [(2, 10), (4, 10), (4, 15), (6, 10)]);
        // Shorter by more than the series lasts.
        let content = content.replace("20260604T150000", "20260604T150000\r\nDURATION:PT3H");
        let shorter = change_all(&content, 4, |draft| draft.span = timed(4, 15));
        assert!(shorter.contains("\r\nDTEND;TZID=Europe/Berlin:20260601T103000\r\n"));
    }

    #[test]
    fn one_occurrence_becomes_an_event_of_its_own() {
        let content = item(&format!("{DAILY}\n{CHANGED}"));
        let (series, own) = separate_one(&content, 3);
        assert_eq!(times_of(&series), [(1, 10), (4, 15), (5, 10)]);
        assert!(series.contains("X-PRIVATE:kept"));
        assert_eq!(times_of(&own), [(3, 10)]);
        assert!(own.contains("SUMMARY:Own") && own.contains("UID:new"));
        assert!(own.contains("BEGIN:VALARM") && !own.contains("RRULE"));

        // One that was changed before keeps its own time.
        let (series, own) = separate_one(&content, 4);
        assert_eq!(times_of(&series), [(1, 10), (3, 10), (5, 10)]);
        assert!(!series.contains("RECURRENCE-ID"));
        assert_eq!(times_of(&own), [(4, 15)]);

        let guests = item(&format!("{DAILY}\nATTENDEE:mailto:guest@example.test"));
        let edited = change(&guests, 3, EditScope::ThisOccurrence, |_| {});
        assert!(matches!(edited, Err(CoreError::Unsupported { .. })));
    }

    #[test]
    fn dates_without_a_rule_cannot_be_edited_as_a_single_event() {
        let dates = "RDATE;TZID=Europe/Berlin:20260609T100000";
        let content = item(&DAILY.replace("RRULE:FREQ=DAILY;COUNT=5", dates));
        for scope in [EditScope::ThisOccurrence, EditScope::AllOccurrences] {
            let moved = change(&content, 1, scope, |draft| draft.span = timed(1, 11));
            assert!(matches!(moved, Err(CoreError::Unsupported { .. })));
        }

        let mixed = item(&format!("{DAILY}\n{dates}"));
        let renamed = change_all(&mixed, 1, |draft| draft.title = "Renamed".to_owned());
        assert!(renamed.contains(dates));
        let changed = change(&mixed, 1, EditScope::AllOccurrences, |draft| {
            draft.repeat = RepeatRule::Every {
                frequency: RepeatFrequency::Weekly,
                interval: 1,
                weekdays: vec![],
                ends: RepeatEnd::Forever,
            };
        });
        assert!(matches!(changed, Err(CoreError::Unsupported { .. })));

        let (series, _) = separate_one(&mixed, 1);
        assert!(series.contains(dates));
    }

    #[test]
    fn one_occurrence_can_be_deleted() {
        let content =
            item(&format!("{DAILY}\n{CHANGED}")).replace(BERLIN, "W. Europe Standard Time");
        for (day, left) in [
            (3, [(1, 10), (4, 15), (5, 10)]),
            (4, [(1, 10), (3, 10), (5, 10)]),
        ] {
            let shown = shown(&content);
            let (_, key, _) = shown.iter().find(|(at, ..)| at.0 == day).unwrap();
            let edited = stamped(|stamp| exclude(&content, key.unwrap(), stamp)).unwrap();
            assert_eq!(times_of(&edited), left);
            let line = format!("EXDATE;TZID=W. Europe Standard Time:2026060{day}T100000");
            assert!(edited.contains(&line));
        }
        let gone = stamped(|stamp| exclude(&content, NOW, stamp));
        assert_eq!(gone, Err(CoreError::NotFound));
    }

    #[test]
    fn an_hour_that_comes_twice_is_named_in_utc() {
        // The clocks in Berlin go back on 25 October 2026 at 01:00 in UTC.
        let half_past_midnight = civil_at(2026, 9, 25).unwrap() + HOUR / 2;
        let form = Form::for_zone(Some(BERLIN)).unwrap();
        assert_eq!(
            form.slot_line("EXDATE", half_past_midnight),
            "EXDATE;TZID=Europe/Berlin:20261025T023000"
        );
        assert_eq!(
            form.slot_line("EXDATE", half_past_midnight + HOUR),
            "EXDATE:20261025T013000Z"
        );
    }

    #[test]
    fn a_series_can_go_on_many_years_later() {
        let series = item(
            "DTSTART;TZID=Europe/Berlin:20260601T100000\n\
             RRULE:FREQ=YEARLY;INTERVAL=90\nEXDATE;TZID=Europe/Berlin:20260601T100000",
        );
        let event = Event::read(&series).unwrap();
        assert!(event.takes_place(&berlin()));
        let ended = Event::read(&series.replace("=90", "=90;COUNT=1")).unwrap();
        assert!(!ended.takes_place(&berlin()));
    }

    #[test]
    fn a_time_that_names_utc_twice_stays_in_utc() {
        let content = item("DTSTART;TZID=UTC:20260601T100000Z\nDTEND;TZID=UTC:20260601T110000Z");
        let event = Event::read(&content).unwrap();
        let mut draft = event
            .occurrence(None, &berlin())
            .unwrap()
            .draft("home", &berlin());
        if let EventSpan::Timed { start, end, .. } = &mut draft.span {
            (start.hour, end.hour) = (12, 13);
        }
        let all = EditScope::AllOccurrences;
        let edited = stamped(|stamp| update(&content, None, &draft, all, stamp));
        let Ok(Edited::Content(edited, None)) = edited else {
            panic!("{edited:?}");
        };
        assert!(edited.contains("DTSTART:20260601T120000Z"));
        assert!(edited.contains("X-SILENTSUITE-TZID:UTC"));
    }
}

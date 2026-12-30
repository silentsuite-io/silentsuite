//! Stored tasks and changes to them, following `packages/core/src/models/task.ts`. As with events,
//! a change writes anew only the lines it is about.

use jiff::tz::TimeZone;

use crate::days::{date, date_time, invalid};
use crate::event::alarms::Alarm;
use crate::event::edit::{clock, midnight, set_stamp, unsupported, Form, Stamp};
use crate::event::{day_of, time_of, zone_name, Event, When};
use crate::ical::{escape, CalendarItem, Component, Document, Property};
use crate::lists::keep_change;
use crate::types::*;
use crate::zones::{resolve_time_zone, wall_time_in_zone};
use crate::Result;

pub(crate) mod reminder;

const TODO: &str = "VTODO";

/// The editor has one clock, on the due date. Match DTSTART to its form
/// without erasing a real start time or changing a series' anchor.
pub(crate) fn editor_dates(
    draft: &mut TaskDraft,
    previous: Option<&TaskDraft>,
    repeats: bool,
) -> Result<()> {
    let start = previous.and_then(|old| old.start.as_ref());
    let due = previous.and_then(|old| old.due.as_ref());
    if start == draft.start.as_ref() && due == draft.due.as_ref() {
        return Ok(());
    }
    let timed = |date: Option<&TaskDate>| matches!(date, Some(TaskDate::Timed { .. }));
    if repeats {
        if start.is_none() && draft.start.is_some() && timed(due) {
            return Err(invalid("a start would change the repeating task's anchor"));
        }
        if draft.due.is_some()
            && timed(draft.due.as_ref()) != timed(due)
            && (due.is_some() || !timed(start))
        {
            return Err(invalid("keep the repeating task's due date format"));
        }
    }
    match (&draft.start, &draft.due) {
        (Some(TaskDate::Day { on }), Some(TaskDate::Timed { zone, .. })) if !repeats => {
            draft.start = Some(TaskDate::Timed {
                at: CivilDateTime {
                    date: *on,
                    hour: 0,
                    minute: 0,
                    second: 0,
                },
                zone: zone.clone(),
            });
        }
        (Some(TaskDate::Timed { at, .. }), Some(TaskDate::Day { .. })) => {
            if repeats || (at.hour, at.minute, at.second) != (0, 0, 0) {
                if draft.due.as_ref() != due {
                    return Err(invalid("this task needs a due time"));
                }
            } else {
                draft.start = Some(TaskDate::Day { on: at.date });
            }
        }
        _ => {}
    }
    Ok(())
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct Task {
    /// With the dates as they are written, and no list.
    pub(crate) draft: TaskDraft,
    due: Option<When>,
    start: Option<When>,
    pub(crate) repeats: bool,
    pub(crate) uid: String,
    pub(crate) related: Vec<String>,
    /// False if a change could lose something.
    pub(crate) can_change: bool,
    pub(crate) alarms: Vec<Alarm>,
    editable_alarm: Option<Component>,
    /// The task as an event, if it has alarms and a date.
    pub(crate) as_event: Option<Box<Event>>,
}

impl Task {
    /// `None` for content that is not a task.
    pub(crate) fn read(content: &str) -> Option<Self> {
        // A read-only child can still name a parent in a changed occurrence.
        // Inspect parsed sibling VTODOs even if the wrapper cannot be edited.
        let mut links = Vec::new();
        let item = CalendarItem::read_with_siblings(content, TODO, |others| {
            for other in others {
                for property in other.properties().filter(|p| p.name == "RELATED-TO") {
                    links.push(property.text().trim().to_owned());
                }
            }
        })?;
        let (alarms, as_event) = Event::of_task(&item);
        let mut task = Self::of(&item.main);
        task.repeats |= !item.overrides.is_empty();
        task.related.extend(links);
        Some(Self {
            can_change: Document::read(content, TODO).is_some(),
            alarms,
            as_event: as_event.map(Box::new),
            ..task
        })
    }

    fn of(component: &Component) -> Self {
        let (reminder, editable_alarm) = reminder::read(component);
        let mut draft = TaskDraft {
            list_id: String::new(),
            title: String::new(),
            notes: String::new(),
            place: String::new(),
            link: String::new(),
            start: None,
            due: None,
            priority: None,
            progress: TaskProgress::NeedsAction,
            percent: 0,
            labels: Vec::new(),
            reminder,
        };
        let (mut start, mut due) = (None, None);
        let mut status = None;
        let mut has_ended = false;
        let mut repeats = false;
        let mut uid = String::new();
        let mut related = Vec::new();
        // The last of two equal properties counts.
        for property in component.properties() {
            match property.name.as_str() {
                "UID" => uid = property.text().trim().to_owned(),
                "RELATED-TO" => related.push(property.text().trim().to_owned()),
                "SUMMARY" => draft.title = property.text(),
                "DESCRIPTION" => draft.notes = property.text(),
                "LOCATION" => draft.place = property.text(),
                "URL" => property.value.clone_into(&mut draft.link),
                "DTSTART" => start = read_when(&property),
                "DUE" => due = read_when(&property),
                "PRIORITY" => draft.priority = priority(number(property.value)),
                "PERCENT-COMPLETE" => draft.percent = number(property.value),
                "STATUS" => status = Some(property.value.trim().to_uppercase()),
                "COMPLETED" => has_ended = true,
                "CATEGORIES" => {
                    let labels = property.texts().map(|label| label.trim().to_owned());
                    draft
                        .labels
                        .extend(labels.filter(|label| !label.is_empty()));
                }
                "RRULE" | "RDATE" | "EXDATE" | "RECURRENCE-ID" => repeats = true,
                _ => {}
            }
        }
        // Some apps only say how much is done, or when it was.
        let is_done = status.as_deref() == Some("COMPLETED")
            || draft.percent == 100
            || (status.is_none() && has_ended);
        draft.progress = match status.as_deref() {
            _ if is_done => TaskProgress::Completed,
            Some("IN-PROCESS") => TaskProgress::InProgress,
            Some("CANCELLED") => TaskProgress::Cancelled,
            _ => TaskProgress::NeedsAction,
        };
        draft.percent = percent(draft.progress, draft.percent);
        draft.start = start.as_ref().map(shown);
        draft.due = due.as_ref().map(shown);
        Self {
            draft,
            due,
            start,
            repeats,
            uid,
            related,
            can_change: true,
            alarms: Vec::new(),
            editable_alarm,
            as_event: None,
        }
    }

    /// Whether there is still something to do.
    pub(crate) fn is_open(component: &Component) -> bool {
        let progress = Self::of(component).draft.progress;
        !matches!(progress, TaskProgress::Completed | TaskProgress::Cancelled)
    }

    /// For the editor, with the dates in their own zones.
    pub(crate) fn draft(&self, list_id: &str) -> TaskDraft {
        TaskDraft {
            list_id: list_id.to_owned(),
            ..self.draft.clone()
        }
    }

    pub(crate) fn title(&self) -> &str {
        if self.draft.title.is_empty() {
            "Untitled"
        } else {
            &self.draft.title
        }
    }

    /// For the list.
    pub(crate) fn due_in(&self, zone: &TimeZone, name: &str) -> Option<TaskDate> {
        let due = self.due.as_ref()?;
        if due.is_date() {
            return Some(shown(due));
        }
        let at = time_of(wall_time_in_zone(zone, due.instant(None, zone)?));
        // The last hours of the year 9999 can be in the next one.
        date(at.date).ok()?;
        Some(TaskDate::Timed {
            at,
            zone: Some(name.to_owned()),
        })
    }
}

/// `None` for what is not a date. A zone nobody knows is left out, so that the time is the one that
/// is written, as in the web app.
fn read_when(property: &Property) -> Option<When> {
    let mut when = When::read(property.value, property);
    date(day_of(when.civil()?)).ok()?;
    let is_known = |zone: &String| !when.is_utc() && resolve_time_zone(zone).is_some();
    if !when.zone.as_ref().is_some_and(is_known) {
        when.zone = None;
    }
    Some(when)
}

fn shown(when: &When) -> TaskDate {
    let civil = when.civil().expect("checked when it was read");
    if when.is_date() {
        return TaskDate::Day { on: day_of(civil) };
    }
    let zone = match &when.zone {
        _ if when.is_utc() => Some("UTC".to_owned()),
        Some(name) => resolve_time_zone(name).map(|zone| zone_name(&zone, Some(name))),
        None => None,
    };
    TaskDate::Timed {
        at: time_of(civil),
        zone,
    }
}

/// The number the value begins with, or 0.
fn number(value: &str) -> i32 {
    let value = value.trim_start();
    let digits = value.trim_start_matches(|c: char| c.is_ascii_digit());
    value[..value.len() - digits.len()].parse().unwrap_or(0)
}

fn priority(number: i32) -> Option<TaskPriority> {
    match number {
        0 => None,
        1 => Some(TaskPriority::Urgent),
        2..=4 => Some(TaskPriority::High),
        5 | 6 => Some(TaskPriority::Medium),
        _ => Some(TaskPriority::Low),
    }
}

fn percent(progress: TaskProgress, percent: i32) -> i32 {
    if progress == TaskProgress::Completed {
        100
    } else {
        percent.clamp(0, 99)
    }
}

/// What the user typed, if it can be saved.
pub(crate) fn checked(mut draft: TaskDraft) -> Result<TaskDraft> {
    for on in [&draft.start, &draft.due].into_iter().flatten() {
        match on {
            TaskDate::Day { on } => {
                date(*on)?;
            }
            TaskDate::Timed { at, zone } => {
                date_time(*at)?;
                if let Some(zone) = zone {
                    resolve_time_zone(zone).ok_or_else(|| invalid("unknown time zone"))?;
                }
            }
        }
    }
    reminder::check(draft.reminder)?;
    if !(0..=100).contains(&draft.percent) {
        return Err(invalid("the percentage must be 0 to 100"));
    }
    draft.percent = percent(draft.progress, draft.percent);
    let labels = draft.labels.iter().map(|label| label.trim().to_owned());
    draft.labels = labels.filter(|label| !label.is_empty()).collect();
    Ok(draft)
}

/// The content of a new task. `typed` is [`checked`].
pub(crate) fn create(typed: &TaskDraft, stamp: &Stamp) -> Result<String> {
    create_with_alarms(typed, stamp, None)
}

pub(crate) fn create_with_alarms(
    typed: &TaskDraft,
    stamp: &Stamp,
    kept: Option<&str>,
) -> Result<String> {
    let mut task = Component::new(TODO);
    task.add(format!("UID:{}", stamp.uid));
    for name in ["DTSTAMP", "CREATED"] {
        set_stamp(&mut task, name, stamp.now);
    }
    task.add("STATUS:NEEDS-ACTION".to_owned());
    if let Some(text) = kept {
        let original = Document::read(text, TODO)
            .ok_or_else(|| unsupported("cannot recover the kept task alarms"))?;
        // Copy the anchor with the alarms so removing a retained due time
        // has the same effect as editing the original task.
        if !original.main().inner("VALARM").is_empty() {
            task.copy_from(original.main(), &["DUE"], "VALARM");
        }
    }
    write(Document::new(task), typed, stamp)
}

/// `typed` is [`checked`].
pub(crate) fn update(content: &str, typed: &TaskDraft, stamp: &Stamp) -> Result<String> {
    let document = Document::read(content, TODO)
        .ok_or_else(|| unsupported("this task cannot be changed safely"))?;
    write(document, typed, stamp)
}

fn write(mut document: Document, typed: &TaskDraft, stamp: &Stamp) -> Result<String> {
    let before = Task::of(document.main());
    let (task, old) = (document.main_mut(), &before.draft);
    for (name, old, new) in [
        ("SUMMARY", &old.title, &typed.title),
        ("DESCRIPTION", &old.notes, &typed.notes),
        ("LOCATION", &old.place, &typed.place),
    ] {
        if old != new {
            task.set_text(name, new);
        }
    }
    if old.link != typed.link {
        // It is written as it is, but it stays one line.
        let link: String = typed.link.chars().filter(|c| !c.is_control()).collect();
        set_or_remove(task, "URL", (!link.is_empty()).then_some(link));
    }
    if old.priority != typed.priority {
        let number = typed.priority.map(|priority| match priority {
            TaskPriority::Urgent => 1,
            TaskPriority::High => 2,
            TaskPriority::Medium => 5,
            TaskPriority::Low => 9,
        });
        set_or_remove(task, "PRIORITY", number.map(|number| number.to_string()));
    }
    if old.labels != typed.labels {
        let labels: Vec<String> = typed.labels.iter().map(|label| escape(label)).collect();
        let labels = (!labels.is_empty()).then(|| labels.join(","));
        set_or_remove(task, "CATEGORIES", labels);
    }
    if old.progress != typed.progress {
        let status = match typed.progress {
            TaskProgress::NeedsAction => "NEEDS-ACTION",
            TaskProgress::InProgress => "IN-PROCESS",
            TaskProgress::Completed => "COMPLETED",
            TaskProgress::Cancelled => "CANCELLED",
        };
        task.set("STATUS", format!("STATUS:{status}"));
        if typed.progress == TaskProgress::Completed {
            set_stamp(task, "COMPLETED", stamp.now);
        } else {
            task.remove("COMPLETED");
        }
    }
    if old.percent != typed.percent {
        let percent = format!("PERCENT-COMPLETE:{}", typed.percent);
        task.set("PERCENT-COMPLETE", percent);
    }
    let new_start = set_date(task, "DTSTART", before.start.as_ref(), typed.start.as_ref())?;
    let new_due = set_date(task, "DUE", before.due.as_ref(), typed.due.as_ref())?;
    reminder::apply(task, &before, typed)?;
    set_stamp(task, "LAST-MODIFIED", stamp.now);
    if new_start || new_due {
        drop_what_does_not_fit(&mut document, new_start, new_due);
    }

    let content = document.write();
    // Nothing is saved that could not be read again.
    if !Task::read(&content).is_some_and(|task| task.can_change) {
        return Err(CoreError::Internal {
            detail: "the changed task cannot be read".to_owned(),
        });
    }
    Ok(content)
}

fn set_or_remove(task: &mut Component, name: &str, value: Option<String>) {
    match value {
        Some(value) => task.set(name, format!("{name}:{value}")),
        None => task.remove(name),
    }
}

/// Whether the user has changed it. Without a new zone the old one keeps its name.
fn set_date(
    task: &mut Component,
    name: &str,
    before: Option<&When>,
    typed: Option<&TaskDate>,
) -> Result<bool> {
    let old = before.map(shown);
    if old.as_ref() == typed {
        return Ok(false);
    }
    let line = match typed {
        None => None,
        Some(TaskDate::Day { on }) => Some(Form::Date.line(name, &[midnight(*on)?])),
        Some(TaskDate::Timed { at, zone }) => {
            let form = match (before, old) {
                (Some(before), Some(TaskDate::Timed { zone: old, .. })) if old == *zone => {
                    Form::of_time(before)
                }
                _ => Form::for_zone(zone.as_deref())?,
            };
            Some(form.line(name, &[clock(at)?]))
        }
    };
    match line {
        Some(line) => task.set(name, line),
        None => task.remove(name),
    }
    Ok(true)
}

/// The form of a date. Those of one series must have the same.
#[derive(Clone, Copy, PartialEq, Eq)]
enum DateForm {
    Date,
    Floating,
    Fixed,
}

impl DateForm {
    fn of(value: &str, property: &Property) -> Self {
        let names = |name, wanted: &str| {
            let value = property.parameter(name);
            value.is_some_and(|value| value.eq_ignore_ascii_case(wanted))
        };
        // A period counts by its start.
        let value = value.split('/').next().unwrap_or_default();
        if names("VALUE", "DATE") || (value.len() == 8 && !value.contains(['T', 't'])) {
            Self::Date
        } else if value.ends_with(['Z', 'z']) || property.parameter("TZID").is_some() {
            Self::Fixed
        } else {
            Self::Floating
        }
    }

    fn of_all(self, property: &Property) -> bool {
        let mut dates = property.value.split(',');
        dates.all(|date| Self::of(date, property) == self)
    }

    /// The last day of a rule is written like the start, or in UTC if that has a zone.
    fn fits_rule(self, rule: &str) -> bool {
        let mut parts = rule.split(';').filter_map(|part| part.split_once('='));
        let until = parts.find(|(name, _)| name.eq_ignore_ascii_case("UNTIL"));
        until.is_none_or(|(_, until)| {
            let form = match until.len() {
                8 => Self::Date,
                _ if until.ends_with(['Z', 'z']) => Self::Fixed,
                _ => Self::Floating,
            };
            form == self
        })
    }
}

/// Leaves out what the new dates do not allow any more, as the web app does. A rule is about the
/// start, so it stays when only the due date changes.
fn drop_what_does_not_fit(document: &mut Document, new_start: bool, new_due: bool) {
    let task = document.main_mut();
    let start = task.property("DTSTART");
    let start = start.map(|start| DateForm::of(start.value, &start));
    let has_due = task.property("DUE").is_some();
    task.retain(|property| match property.name.as_str() {
        // It is counted from the start, and takes the place of a due date.
        "DURATION" => {
            let has_time = property.value.contains(['T', 't']);
            !has_due && start.is_some_and(|start| start != DateForm::Date || !has_time)
        }
        "RRULE" if new_start => start.is_some_and(|start| start.fits_rule(property.value)),
        "RDATE" | "EXDATE" | "RECURRENCE-ID" if new_start => {
            start.is_some_and(|start| start.of_all(property))
        }
        _ => true,
    });
    let has_end = has_due || task.property("DURATION").is_some();
    task.retain_inner("VALARM", |alarm| {
        // Due edits already handled the one editable reminder. Keep foreign
        // alarms intact even when their due time was removed.
        if new_due {
            return true;
        }
        let Some(trigger) = alarm.property("TRIGGER") else {
            return true;
        };
        let names = |name, wanted: &str| {
            let value = trigger.parameter(name);
            value.is_some_and(|value| value.eq_ignore_ascii_case(wanted))
        };
        if names("VALUE", "DATE-TIME") {
            true
        } else if names("RELATED", "END") {
            has_end
        } else {
            // Without a start it never rang, but other apps may do so before the due date.
            !new_start || start.is_some()
        }
    });
    if new_start {
        let repeats = task.property("RRULE").or(task.property("RDATE")).is_some();
        document.retain_overrides(|changed| {
            let slot = changed.property("RECURRENCE-ID");
            let fits = |slot: Property| start.is_some_and(|start| start.of_all(&slot));
            repeats && slot.is_some_and(fits)
        });
    }
}

/// Another client may change just a description or a vendor field while
/// keeping the same alarm offset. Its entire alarm takes precedence.
pub(crate) fn fit_kept(typed: &mut TaskDraft, base: Option<&Task>, now: &Task) {
    if let Some(base) = base {
        fit(typed, &base.draft, &now.draft);
        if base.draft.reminder == now.draft.reminder && base.editable_alarm == now.editable_alarm {
            return;
        }
    }
    typed.reminder = match now.draft.reminder {
        TaskReminder::Before { .. } if !matches!(typed.due, Some(TaskDate::Timed { .. })) => {
            TaskReminder::Imported
        }
        reminder => reminder,
    };
}

/// Makes a kept draft fit the task as it is now. `base` is what the user had opened.
pub(crate) fn fit(typed: &mut TaskDraft, base: &TaskDraft, now: &TaskDraft) {
    keep_change(&mut typed.title, &base.title, &now.title);
    keep_change(&mut typed.notes, &base.notes, &now.notes);
    keep_change(&mut typed.place, &base.place, &now.place);
    keep_change(&mut typed.link, &base.link, &now.link);
    keep_change(&mut typed.start, &base.start, &now.start);
    keep_change(&mut typed.due, &base.due, &now.due);
    if base.reminder != now.reminder {
        typed.reminder = now.reminder;
    } else if matches!(base.due, Some(TaskDate::Timed { .. }))
        && !matches!(typed.due, Some(TaskDate::Timed { .. }))
        && typed.reminder != TaskReminder::Imported
    {
        typed.reminder = TaskReminder::Off;
    }
    keep_change(&mut typed.priority, &base.priority, &now.priority);
    keep_change(&mut typed.labels, &base.labels, &now.labels);
    // These two are one.
    let mut state = (typed.progress, typed.percent);
    let (base, now) = ((base.progress, base.percent), (now.progress, now.percent));
    keep_change(&mut state, &base, &now);
    (typed.progress, typed.percent) = state;
}

#[cfg(test)]
mod tests;

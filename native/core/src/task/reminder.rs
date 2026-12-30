//! A task has one editable reminder only when the entire alarm is a simple
//! display relative to its end. Never infer editability from scheduled rings.
use super::Task;
use crate::days::invalid;
use crate::event::alarms::read_offset;
use crate::event::edit::trigger;
use crate::ical::{Component, Property};
use crate::TaskReminder::{Before, Imported, Off};
use crate::{Result, TaskDate, TaskDraft, TaskReminder};

fn simple(alarm: &Component) -> Option<(i32, &str)> {
    let mut display = false;
    let mut when = None;
    for line in alarm.flat_lines()? {
        let property = Property::read(line);
        match property.name.as_str() {
            "ACTION" if !display && property.value.eq_ignore_ascii_case("DISPLAY") => {
                display = true
            }
            "TRIGGER" if when.is_none() => when = Some((line, property)),
            "ACTION" | "TRIGGER" | "REPEAT" | "DURATION" => return None,
            _ => {}
        }
    }
    let (line, property) = when.filter(|_| display)?;
    let end = property.single_parameter("RELATED")??;
    let kind = property.single_parameter("VALUE")?.unwrap_or("DURATION");
    if !end.trim_matches('"').eq_ignore_ascii_case("END")
        || !kind.trim_matches('"').eq_ignore_ascii_case("DURATION")
    {
        return None;
    }
    let offset = read_offset(property.value)?;
    if offset > 0 || offset % 60_000 != 0 {
        return None;
    }
    let minutes = i32::try_from(-offset / 60_000).ok()?;
    check(Before { minutes }).ok()?;
    Some((minutes, line.strip_suffix(property.value)?))
}

pub(super) fn read(task: &Component) -> (TaskReminder, Option<Component>) {
    let mut alarms = task.inner("VALARM").into_iter();
    let Some(alarm) = alarms.next() else {
        return (Off, None);
    };
    if alarms.next().is_some() {
        return (Imported, None);
    }
    match simple(&alarm) {
        Some((minutes, _)) => (Before { minutes }, Some(alarm)),
        None => (Imported, None),
    }
}

pub(super) fn check(reminder: TaskReminder) -> Result<()> {
    let Before { minutes } = reminder else {
        return Ok(());
    };
    if minutes < 0 || read_offset(&trigger(minutes)).is_none() {
        return Err(invalid("invalid task reminder offset"));
    }
    Ok(())
}

pub(crate) fn effective(old: Option<&TaskDraft>, typed: &TaskDraft) -> Result<TaskReminder> {
    let previous = old.map_or(Off, |task| task.reminder);
    if typed.reminder == Imported {
        if previous == Off {
            return Err(invalid("missing imported task reminder"));
        }
        return Ok(previous);
    }
    if previous == Imported {
        if typed.reminder == Off {
            return Ok(Imported);
        }
        return Err(invalid("cannot edit an imported task reminder"));
    }
    if !matches!(typed.due, Some(TaskDate::Timed { .. })) {
        if old.is_some_and(|task| matches!(task.due, Some(TaskDate::Timed { .. }))) {
            return Ok(Off);
        }
        // An existing date-only task may already have an alarm from another app.
        return Ok(previous);
    }
    Ok(typed.reminder)
}

pub(super) fn apply(task: &mut Component, old: &Task, typed: &TaskDraft) -> Result<()> {
    let next = effective(Some(&old.draft), typed)?;
    if next == old.draft.reminder {
        return Ok(());
    }
    match next {
        Off => task.retain_inner("VALARM", |_| false),
        Before { minutes } => {
            let value = trigger(minutes);
            if let Some(original) = &old.editable_alarm {
                let (_, prefix) =
                    simple(original).ok_or_else(|| invalid("invalid task reminder"))?;
                task.retain_inner("VALARM", |alarm| {
                    alarm.set("TRIGGER", format!("{prefix}{value}"));
                    true
                });
            } else {
                let mut alarm = Component::new("VALARM");
                alarm.add("ACTION:DISPLAY".to_owned());
                alarm.add(format!("TRIGGER;RELATED=END:{value}"));
                alarm.add("DESCRIPTION:Reminder".to_owned());
                task.add_inner(alarm);
            }
        }
        Imported => {}
    }
    Ok(())
}

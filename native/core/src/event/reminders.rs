//! An editor row refers to its position in the original event, including alarms
//! the editor cannot change. Never turn those into new DISPLAY alarms.
use super::alarms::read_offset;
use super::edit::{check_minutes, trigger};
use crate::days::invalid;
use crate::ical::Component;
use crate::{EventDraft, EventSpan, ReminderRow, Result};

fn minutes(alarm: &Component, all_day: bool) -> Option<i32> {
    let mut display = false;
    let mut trigger = None;
    for property in alarm.properties() {
        match property.name.as_str() {
            "ACTION" if !display && property.value.eq_ignore_ascii_case("DISPLAY") => {
                display = true
            }
            "TRIGGER" if trigger.is_none() => trigger = Some(property),
            "ACTION" | "TRIGGER" | "REPEAT" | "DURATION" => return None,
            _ => {}
        }
    }
    let trigger = trigger.filter(|_| display)?;
    for (name, expected) in [("RELATED", "START"), ("VALUE", "DURATION")] {
        if let Some(value) = trigger.parameter(name) {
            if !value.trim_matches('"').eq_ignore_ascii_case(expected) {
                return None;
            }
        }
    }
    let offset = read_offset(trigger.value)?;
    if offset % 60_000 != 0 {
        return None;
    }
    let value = i32::try_from(-offset / 60_000).ok()?;
    check_minutes(all_day, value).ok()?;
    Some(value)
}

pub(super) fn rows(alarms: &[Component], all_day: bool) -> Option<Vec<ReminderRow>> {
    if alarms.is_empty() {
        return None;
    }
    Some(
        alarms
            .iter()
            .enumerate()
            .map(|(index, alarm)| ReminderRow {
                stored_row: Some(index as i32),
                minutes: minutes(alarm, all_day),
            })
            .collect(),
    )
}

pub(super) fn display(title: &str, all_day: bool, minutes: i32) -> Component {
    let mut alarm = Component::new("VALARM");
    alarm.add("ACTION:DISPLAY".to_owned());
    let local = if all_day {
        ";X-SILENTSUITE-LOCAL=TRUE"
    } else {
        ""
    };
    alarm.add(format!("TRIGGER{local}:{}", trigger(minutes)));
    alarm.set_text("DESCRIPTION", title.trim());
    alarm
}

/// Keep the order and complete text of surviving alarms, even if an old
/// client omitted a read-only row from its submission.
pub(super) fn apply(event: &mut Component, was_all_day: bool, draft: &EventDraft) -> Result<()> {
    let Some(rows) = &draft.reminders else {
        return Ok(());
    };
    let alarms = event.inner("VALARM");
    let all_day = matches!(draft.span, EventSpan::AllDay { .. });
    let mut edits = vec![None; alarms.len()];
    let mut added = Vec::new();
    for row in rows {
        if let Some(index) = row.stored_row {
            let slot = edits
                .get_mut(index as usize)
                .ok_or_else(|| invalid("unknown reminder"))?;
            if slot.replace(row.minutes).is_some() {
                return Err(invalid("duplicate reminder row"));
            }
        } else {
            let value = row
                .minutes
                .ok_or_else(|| invalid("missing reminder time"))?;
            check_minutes(all_day, value)?;
            added.push(display(&draft.title, all_day, value));
        }
    }
    let mut result = Vec::new();
    for (old, edit) in alarms.iter().zip(edits) {
        match (minutes(old, was_all_day), edit) {
            (None, Some(Some(_))) => return Err(invalid("cannot edit an imported alarm")),
            (None, _) => result.push(old.clone()),
            (Some(_), None) => {}
            (Some(_), Some(None)) => return Err(invalid("missing reminder time")),
            (Some(before), Some(Some(value))) => {
                check_minutes(all_day, value)?;
                if before == value {
                    result.push(old.clone());
                } else {
                    result.push(display(&draft.title, all_day, value));
                }
            }
        }
    }
    if !added.is_empty() && result.len() + added.len() > 16 {
        return Err(invalid("too many event reminders"));
    }
    result.extend(added);
    if result != alarms {
        event.retain_inner("VALARM", |_| false);
        for alarm in result {
            event.add_inner(alarm);
        }
    }
    Ok(())
}

/// Reconstruct the local change from the original and the final calendar
/// document. This includes earlier queued edits, even after losing a predecessor.
/// Matching only by minute or position could delete a different client's alarm.
pub(super) fn rebase(
    base: &super::Event,
    left: &super::Event,
    now: &super::Event,
    draft: &mut EventDraft,
) -> Option<()> {
    let original = &base.stored_alarms;
    let desired = &left.stored_alarms;
    let current = &now.stored_alarms;
    if original == desired || current == desired {
        draft.reminders = rows(current, now.all_day);
        return Some(());
    }
    // A type change can also change the editability of a positive trigger.
    if base.all_day != now.all_day || original.len().max(desired.len()).max(current.len()) > 16 {
        return None;
    }
    let mut result = rows(current, now.all_day).unwrap_or_default();
    for alarm in original {
        if desired.contains(alarm) {
            if original.iter().filter(|a| *a == alarm).count()
                != desired.iter().filter(|a| *a == alarm).count()
            {
                return None;
            }
            continue;
        }
        let mut matches = current.iter().enumerate().filter(|(_, a)| *a == alarm);
        let Some((index, _)) = matches.next() else {
            // Both sides removed this alarm. A concurrent replacement on
            // each side is ambiguous, so let the editor show the server rows.
            if desired.iter().any(|a| !original.contains(a)) {
                return None;
            }
            continue;
        };
        if matches.next().is_some() || minutes(alarm, base.all_day).is_none() {
            return None;
        }
        result.retain(|row| row.stored_row != Some(index as i32));
    }
    for alarm in desired.iter().filter(|a| !original.contains(a)) {
        let value = minutes(alarm, left.all_day)?;
        check_minutes(matches!(draft.span, EventSpan::AllDay { .. }), value).ok()?;
        // A new local alarm must be one the editor can reproduce without loss.
        // A later rename may have left the earlier event title in DESCRIPTION.
        let title = alarm
            .property("DESCRIPTION")
            .map(|p| p.text())
            .unwrap_or_default();
        if *alarm != display(&title, left.all_day, value) || current.contains(alarm) {
            return None;
        }
        result.push(ReminderRow {
            stored_row: None,
            minutes: Some(value),
        });
    }
    if result.len() > 16 {
        return None;
    }
    draft.reminders = Some(result);
    Some(())
}

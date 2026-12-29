//! Two independent saves. Only a confirmed event permits a change to the original task.
use super::*;
use crate::days::{civil_time, date_time, time_zone};
use crate::Account;

const SCHEDULED: &str = "Scheduled";

fn event(task: &TaskDraft, slot: TaskPlacement) -> Result<EventDraft> {
    if !(5..=1440).contains(&slot.minutes) {
        return Err(invalid("choose between 5 and 1440 minutes"));
    }
    let zone = time_zone(&slot.zone)?;
    let bad_time = |_| invalid("choose an unambiguous time in the calendar zone");
    let start = zone
        .to_ambiguous_timestamp(date_time(slot.start)?)
        .unambiguous()
        .map_err(bad_time)?;
    let duration = Duration::from_secs(slot.minutes as u64 * 60);
    let end = zone.to_datetime(start.checked_add(duration).map_err(bad_time)?);
    // The calendar stores local clocks. A repeated hour could silently shorten the event.
    zone.to_ambiguous_timestamp(end)
        .unambiguous()
        .map_err(bad_time)?;
    let description = [task.notes.trim(), task.link.trim()]
        .into_iter()
        .filter(|s| !s.is_empty())
        .collect::<Vec<_>>()
        .join("\n\n");
    let mut labels = task.labels.clone();
    labels.retain(|name| !name.eq_ignore_ascii_case(SCHEDULED));
    Ok(EventDraft {
        calendar_id: slot.calendar_id,
        title: task.title.clone(),
        location: task.place.trim().to_owned(),
        description,
        span: EventSpan::Timed {
            start: slot.start,
            end: civil_time(end),
            zone: Some(slot.zone),
        },
        repeat: RepeatRule::Never,
        labels: Some(labels),
        reminders: None,
    })
}

impl Account {
    pub(crate) fn plan_task(
        &mut self,
        owner: &SessionState,
        id: &str,
        revision: &str,
        slot: TaskPlacement,
    ) -> Result<TaskPlacementResult> {
        let enabled = match self {
            Self::Fake(a) => a.device()?.get("calendar.planning").cloned(),
            Self::Real(a) => a.device_value("calendar.planning")?,
        };
        if enabled.as_deref() != Some("true") {
            return Err(edit::unsupported("enable planning first"));
        }
        let details = match self {
            Self::Fake(a) => {
                if &a.session != owner {
                    return Err(CoreError::SessionEnded);
                }
                if !a.waiting_changes()?.is_empty() {
                    return Err(CoreError::AccessUnconfirmed);
                }
                if !a
                    .calendars()?
                    .iter()
                    .any(|c| c.id == slot.calendar_id && c.can_write)
                {
                    return Err(CoreError::ReadOnly);
                }
                a.task_details(id)?
            }
            Self::Real(a) => {
                let view = lock(&a.view);
                if &view.session != owner || a.opened()?.import.is_some() {
                    return Err(CoreError::AccessUnconfirmed);
                }
                view.task_details(id)?
            }
        };
        let action = slot.action;
        let mut task = details.draft;
        if details.revision != revision {
            return Ok(TaskPlacementResult {
                event: SaveResult::Conflict,
                task: None,
            });
        }
        if !details.can_write {
            return Err(CoreError::ReadOnly);
        }
        if details.repeats
            || matches!(
                task.progress,
                TaskProgress::Completed | TaskProgress::Cancelled
            )
        {
            return Err(edit::unsupported("choose an open, non-repeating task"));
        }
        if action == PlannedTaskAction::Delete && details.has_relations {
            return Err(edit::unsupported("cannot remove a linked task"));
        }
        let draft = event(&task, slot)?;
        let saved = match self {
            Self::Fake(a) => a.create_event_with_reminder(draft, None, None)?,
            Self::Real(a) => {
                // Writing an event needs write access, not permission to rename the calendar.
                if !a.opened()?.kept.is_saved.get() {
                    return Err(edit::unsupported("planning requires a remembered account"));
                }
                a.check_planning_access(&task.list_id, &draft.calendar_id)?;
                for (kind, list) in [
                    (ListKind::Task, &task.list_id),
                    (ListKind::Event, &draft.calendar_id),
                ] {
                    // A stale cursor or interrupted check precedes any write.
                    // Refresh the snapshot, never replay the placement.
                    if let Err(error) = a.check_transfer(kind, list) {
                        if matches!(error, CoreError::ServerUnreachable { .. }) {
                            let _ = a.sync_now();
                            return Err(CoreError::AccessUnconfirmed);
                        }
                        return Err(error);
                    }
                }
                a.create_event_with_reminder(&draft, None, None)?
            }
        };
        let mut result = TaskPlacementResult {
            event: saved,
            task: None,
        };
        if result.event != SaveResult::Saved {
            return Ok(result);
        }
        // Keep the original revision for the conditional write, even after a slow event save.
        // Never turn a second-step error into an invitation to create another event.
        result.task = match action {
            PlannedTaskAction::Delete => match self {
                Self::Fake(a) => a.delete_task(id, revision, None),
                Self::Real(a) => a.delete_task(id, revision, None),
            },
            PlannedTaskAction::Complete => match self {
                Self::Fake(a) => a.set_task_done(id, revision, true),
                Self::Real(a) => a.set_task_done(id, revision, true),
            },
            PlannedTaskAction::Label => {
                if task
                    .labels
                    .iter()
                    .any(|s| s.eq_ignore_ascii_case(SCHEDULED))
                {
                    Ok(SaveResult::Saved)
                } else {
                    task.labels.push(SCHEDULED.to_owned());
                    match self {
                        Self::Fake(a) => a.update_task(id, revision, task, None),
                        Self::Real(a) => a.update_task(id, revision, task, None),
                    }
                }
            }
        }
        .ok();
        if let Self::Fake(account) = self {
            // Demo writes share one notification slot until this command returns.
            account.changed = &[CoreChange::Events, CoreChange::Tasks, CoreChange::Sync];
        }
        if action == PlannedTaskAction::Delete && result.task == Some(SaveResult::Saved) {
            if let Self::Real(account) = self {
                // Consume our own deletion before checking this list again.
                let _ = account.sync_now();
            }
        }
        Ok(result)
    }
}

//! Two made-up reminders, shortly after the app has asked for them.

use std::time::{Duration, Instant};

use super::{FakeAccount, Later};
use crate::days::{civil, time_zone};
use crate::types::*;
use crate::Result;

/// Long enough to hide the window before.
const RINGS_AFTER: Duration = Duration::from_secs(3);

impl FakeAccount {
    /// The next stand-up and the offer that is due today, once in each account.
    pub(crate) fn take_due_reminders(&mut self, display_zone: &str) -> Result<Vec<Reminder>> {
        time_zone(display_zone)?;
        let is_first = !std::mem::replace(&mut self.gives_reminders, true);
        self.require_account()?;
        if is_first {
            self.ring_later();
        }
        if self.is_locked() || !std::mem::take(&mut self.has_rung) {
            return Ok(Vec::new());
        }
        let today = civil(self.today);
        let mut events = self.days(today, 7, display_zone)?.into_iter();
        let event = events.find_map(|day| {
            let mut events = day.occurrences.into_iter();
            events.find(|event| event.title == "Stand-up")
        });
        let event = event.map(|event| Reminder {
            id: event.id.clone(),
            title: event.title,
            when: match event.span {
                EventSpan::AllDay { first_day, .. } => Some(TaskDate::Day { on: first_day }),
                EventSpan::Timed { start, zone, .. } => Some(TaskDate::Timed { at: start, zone }),
            },
            target: ReminderTarget::ForEvent {
                occurrence_id: event.id,
            },
        });
        let mut tasks = self.tasks("", today, display_zone)?.into_iter();
        let task = tasks.find(|task| task.title == "Send the offer");
        let task = task.map(|task| Reminder {
            id: task.id.clone(),
            title: task.title,
            when: task.due,
            target: ReminderTarget::ForTask { task_id: task.id },
        });
        Ok(event.into_iter().chain(task).collect())
    }

    pub(super) fn ring_later(&mut self) {
        let at = Instant::now() + RINGS_AFTER;
        self.later.push((at, Later::Rings));
    }
}

//! Looking for reminders in between, and giving them to the app.

use std::time::{Duration, Instant};

use jiff::tz::TimeZone;

use super::{now, RealAccount};
use crate::days::time_zone;
use crate::reminders::device_zone_now;
use crate::types::*;
use crate::{contained, lock, Result};

impl RealAccount {
    /// When [`Self::look`] is to be called next. `None` before the app has asked for reminders.
    pub(crate) fn next_look(&self) -> Option<Instant> {
        let open = self.open.as_ref().filter(|_| self.gives_reminders)?;
        let pause = u64::try_from(open.looks.pause(now())).unwrap_or_default();
        Some(Instant::now() + Duration::from_millis(pause))
    }

    /// Called before anything that can take long. It does nothing until the next full minute.
    pub(crate) fn look(&mut self) {
        let is_due = self.next_look().is_some_and(|at| at <= Instant::now());
        if is_due {
            contained(|| self.look_at(now(), &device_zone_now()));
        }
    }

    pub(super) fn look_at(&mut self, now: i64, host: &TimeZone) {
        match self.find(now, host, (host, "")) {
            Some(due) if due.is_empty() => self.end_look(now, host, false),
            // They stay due until the app takes them.
            Some(_) => self.tell(&[CoreChange::Reminders]),
            None => {}
        }
    }

    pub(crate) fn take_due_reminders(&mut self, display_zone: &str) -> Result<Vec<Reminder>> {
        let zone = time_zone(display_zone)?;
        self.gives_reminders = true;
        self.opened()?;
        Ok(self.take_at(now(), &device_zone_now(), (&zone, display_zone)))
    }

    pub(super) fn take_at(
        &mut self,
        now: i64,
        host: &TimeZone,
        display: (&TimeZone, &str),
    ) -> Vec<Reminder> {
        let due = self.find(now, host, display);
        if let Some(due) = &due {
            self.end_look(now, host, !due.is_empty());
        }
        due.unwrap_or_default()
    }

    /// `None` if the data cannot be seen now.
    fn find(
        &mut self,
        now: i64,
        host: &TimeZone,
        display: (&TimeZone, &str),
    ) -> Option<Vec<Reminder>> {
        let open = self.open.as_mut()?;
        if lock(&self.view).is_locked {
            open.looks.skip(now);
            return None;
        }
        let (mark, is_new) = open.looks.begin(now, host);
        if is_new {
            open.copy.set_looked(mark, true);
        }
        // After a new sign-in nothing is here yet. The mark stays, so what is due rings later.
        if !open.is_read {
            return None;
        }
        Some(lock(&self.view).due_reminders(mark, now, host, display))
    }

    fn end_look(&mut self, now: i64, host: &TimeZone, has_rung: bool) {
        if let Some(open) = &mut self.open {
            let (mark, is_back) = open.looks.end(now, host);
            open.copy.set_looked(mark, is_back || has_rung);
        }
    }
}

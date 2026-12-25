//! How far reminders were looked for, so that each rings once and none is forgotten while the app is
//! closed.

use jiff::tz::TimeZone;

use crate::zones::{wall_time_in_zone, wall_time_to_instant};

const MINUTE_MS: i64 = 60_000;
/// A reminder rings that late, as on Android. After that only if its event or task is still ahead.
pub(crate) const LATE_MS: i64 = 60 * MINUTE_MS;

/// Everything up to this moment has rung. The moment itself is a part of it.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct Mark {
    pub(crate) at: i64,
    /// What the clock of the device showed then. It tells later that the zone has changed.
    pub(crate) clock: i64,
}

impl Mark {
    pub(crate) fn new(at: i64, host: &TimeZone) -> Self {
        Self {
            at,
            clock: wall_time_in_zone(host, at),
        }
    }

    /// The same for what rings by the clock of the device. In another zone that goes on from what
    /// the clock showed, so nothing is skipped on the way to the east. On the way to the west the
    /// hours come again, and what rang in them can ring twice.
    pub(crate) fn by_the_clock(self, host: &TimeZone) -> i64 {
        if wall_time_in_zone(host, self.at) == self.clock {
            return self.at;
        }
        let at = wall_time_to_instant(host, self.clock);
        // The clock can have skipped that time. Then this is before the gap and not after it.
        at - (wall_time_in_zone(host, at) - self.clock).max(0)
    }
}

/// The looks of one account.
#[derive(Default)]
pub(crate) struct Looks {
    /// `None` before the first look, which finds nothing old.
    pub(crate) mark: Option<Mark>,
    /// The last look in this run.
    last: Option<i64>,
    /// Whether there was one that could see the data.
    has_begun: bool,
}

impl Looks {
    pub(crate) fn from(mark: Option<Mark>) -> Self {
        Self {
            mark,
            ..Self::default()
        }
    }

    /// How long until the next one, which comes with every full minute.
    pub(crate) fn pause(&self, now: i64) -> i64 {
        let minute = |at: i64| at.div_euclid(MINUTE_MS);
        if self.last.is_some_and(|last| minute(last) == minute(now)) {
            MINUTE_MS - now.rem_euclid(MINUTE_MS)
        } else {
            0
        }
    }

    /// Nothing can be seen now, so the mark stays.
    pub(crate) fn skip(&mut self, now: i64) {
        self.last = Some(now);
    }

    /// From where on to look, and whether that has to be stored.
    pub(crate) fn begin(&mut self, now: i64, host: &TimeZone) -> (Mark, bool) {
        self.last = Some(now);
        let is_first = !std::mem::replace(&mut self.has_begun, true);
        let new = match self.mark {
            Some(mark) if mark.at <= now + MINUTE_MS => return (mark, false),
            // The clock was wrong when the app was closed. Something may be due since then.
            Some(_) if is_first => Mark::new(now - LATE_MS, host),
            // The clock was set back.
            _ => Mark::new(now, host),
        };
        self.mark = Some(new);
        (new, true)
    }

    /// All that was found has rung. Says whether the clock shows less than before, which has to be
    /// stored.
    pub(crate) fn end(&mut self, now: i64, host: &TimeZone) -> (Mark, bool) {
        let new = Mark::new(now, host);
        match self.mark {
            Some(mark) if now < mark.at => (mark, false),
            before => {
                self.mark = Some(new);
                (new, before.is_some_and(|before| new.clock < before.clock))
            }
        }
    }
}

/// The zone of this device now. The library remembers it for some minutes.
pub(crate) fn device_zone_now() -> TimeZone {
    jiff::tz::reset_system_time_zone_cache();
    TimeZone::system()
}

#[cfg(test)]
mod fixture_tests;

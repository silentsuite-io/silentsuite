//! The editor's fields. A draft that goes in comes out unchanged unless the user changed it.

use silentsuite_core::{
    device_zone, switch_reminder, CivilDate, EventDraft, EventSpan, ReminderRow, RepeatEnd,
    RepeatFrequency, RepeatRule, Weekday,
};

use crate::dates::{clock, seconds, utc, DAY};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Repeat {
    Never,
    Every(RepeatFrequency),
    /// A rule the editor cannot show. It is kept as it is.
    Custom,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Ending {
    Never,
    AfterCount,
    OnDate,
}

type Reminders = Option<Vec<ReminderRow>>;

#[derive(Clone, Debug)]
pub struct EventForm {
    pub title: String,
    pub location: String,
    pub notes: String,
    pub calendar_id: String,
    pub all_day: bool,
    /// Clock times in the event's own zone, see `dates::seconds`.
    pub start: i64,
    pub end: i64,
    pub zone: Option<String>,
    pub repeat: Repeat,
    pub interval: i32,
    /// The web app shows no weekdays. Those of a rule stay until it gets another frequency.
    pub weekdays: Vec<Weekday>,
    pub ending: Ending,
    pub count: i32,
    pub last_day: i64,
    /// The editor does not show all of it. It goes back to the core as it came.
    kept_rule: RepeatRule,
    /// Nothing means that the core leaves alone what is stored, see `EventDraft`.
    labels: Option<Vec<String>>,
    had_labels: bool,
    reminders: Reminders,
    had_reminders: bool,
    /// What they were before the event began or ceased to last all day, until the user changes one.
    other_reminders: Option<Reminders>,
}

impl EventForm {
    pub fn new(calendar_id: String, span: EventSpan) -> Self {
        let draft = EventDraft {
            calendar_id,
            title: String::new(),
            location: String::new(),
            description: String::new(),
            span,
            repeat: RepeatRule::Never,
            labels: None,
            reminders: None,
        };
        Self::from_draft(&draft, device_zone())
    }

    /// `zone` is for an all-day event that gets times.
    pub fn from_draft(draft: &EventDraft, zone: String) -> Self {
        let (all_day, start, end, zone) = match &draft.span {
            // The hours the event gets if the user turns All Day off.
            EventSpan::AllDay {
                first_day,
                last_day,
            } => (
                true,
                midnight(*first_day) + 9 * 3600,
                midnight(*last_day) + 10 * 3600,
                Some(zone),
            ),
            EventSpan::Timed { start, end, zone } => {
                (false, seconds(*start), seconds(*end), zone.clone())
            }
        };
        let mut form = Self {
            title: draft.title.clone(),
            location: draft.location.clone(),
            notes: draft.description.clone(),
            calendar_id: draft.calendar_id.clone(),
            all_day,
            start,
            end,
            zone,
            repeat: Repeat::Never,
            interval: 1,
            weekdays: Vec::new(),
            ending: Ending::Never,
            count: 10,
            last_day: start,
            kept_rule: draft.repeat.clone(),
            labels: draft.labels.clone(),
            had_labels: draft.labels.is_some(),
            reminders: draft.reminders.clone(),
            had_reminders: draft.reminders.is_some(),
            other_reminders: None,
        };
        match &draft.repeat {
            RepeatRule::Never => {}
            RepeatRule::Pattern { .. } | RepeatRule::Custom => form.repeat = Repeat::Custom,
            RepeatRule::Every {
                frequency,
                interval,
                weekdays,
                ends,
            } => {
                form.repeat = Repeat::Every(*frequency);
                form.interval = *interval;
                form.weekdays.clone_from(weekdays);
                match ends {
                    RepeatEnd::Forever => {}
                    RepeatEnd::AfterCount { count } => {
                        form.ending = Ending::AfterCount;
                        form.count = *count;
                    }
                    RepeatEnd::OnDate { last_day } => {
                        form.ending = Ending::OnDate;
                        form.last_day = midnight(*last_day);
                    }
                }
            }
        }
        form
    }

    pub fn draft(&self) -> EventDraft {
        EventDraft {
            calendar_id: self.calendar_id.clone(),
            title: self.title.clone(),
            location: self.location.clone(),
            description: self.notes.clone(),
            span: if self.all_day {
                EventSpan::AllDay {
                    first_day: clock(self.start).date,
                    last_day: clock(self.end).date,
                }
            } else {
                EventSpan::Timed {
                    start: clock(self.start),
                    end: clock(self.end),
                    zone: self.zone.clone(),
                }
            },
            repeat: match self.repeat {
                Repeat::Never => RepeatRule::Never,
                Repeat::Custom => self.kept_rule.clone(),
                Repeat::Every(frequency) => RepeatRule::Every {
                    frequency,
                    interval: self.interval,
                    weekdays: self.weekdays.clone(),
                    ends: match self.ending {
                        Ending::Never => RepeatEnd::Forever,
                        Ending::AfterCount => RepeatEnd::AfterCount { count: self.count },
                        Ending::OnDate => RepeatEnd::OnDate {
                            last_day: clock(self.last_day).date,
                        },
                    },
                },
            },
            labels: self.labels.clone(),
            reminders: self.reminders.clone(),
        }
    }

    pub fn labels(&self) -> &[String] {
        self.labels.as_deref().unwrap_or_default()
    }

    pub fn set_labels(&mut self, labels: Vec<String>) {
        let is_kept = labels.is_empty() && !self.had_labels;
        self.labels = (!is_kept).then_some(labels);
    }

    pub fn reminders(&self) -> &[ReminderRow] {
        self.reminders.as_deref().unwrap_or_default()
    }

    pub fn set_reminders(&mut self, reminders: Vec<ReminderRow>) {
        if reminders != self.reminders() {
            self.other_reminders = None;
            let is_kept = reminders.is_empty() && !self.had_reminders;
            self.reminders = (!is_kept).then_some(reminders);
        }
    }

    /// The account can have one that new events get.
    pub fn set_default_reminder(&mut self, minutes: i32) {
        let minutes = if self.all_day {
            switch_reminder(minutes, true).ok()
        } else {
            Some(minutes)
        };
        let row = minutes.map(|minutes| ReminderRow {
            stored_row: None,
            minutes: Some(minutes),
        });
        self.reminders = row.map(|row| vec![row]);
        self.had_reminders = self.reminders.is_some();
        self.other_reminders = None;
    }

    /// The length stays when the start moves.
    pub fn move_start(&mut self, start: i64) {
        self.end += start - self.start;
        self.start = start;
    }

    /// Whether it ends too early for a change of its times.
    pub fn is_backwards(&self) -> bool {
        if self.all_day {
            self.end.div_euclid(DAY) < self.start.div_euclid(DAY)
        } else {
            self.end <= self.start
        }
    }

    pub fn turn_around(&mut self) {
        self.end = self.start + if self.all_day { 0 } else { 1800 };
    }

    /// An event that ends at midnight is not on the day that starts then. The second is given back
    /// when the event gets its times again.
    pub fn set_all_day(&mut self, all_day: bool) {
        if all_day == self.all_day {
            return;
        }
        let other = self.other_reminders.take();
        let Some(reminders) = other.or_else(|| switched(&self.reminders, all_day)) else {
            return;
        };
        self.other_reminders = Some(std::mem::replace(&mut self.reminders, reminders));
        let second = self.end.rem_euclid(DAY);
        if all_day && !self.all_day && second == 0 && self.end > self.start {
            self.end -= 1;
        } else if !all_day && self.all_day && second == DAY - 1 {
            self.end += 1;
        }
        self.all_day = all_day;
    }

    /// Whether the user chose a last day before the day it starts on. `old` is the rule it had. One
    /// that the user left alone is fine: it moves with the series, and an event that was moved on
    /// its own can be after it.
    pub fn ends_too_early(&self, old: Option<&RepeatRule>) -> bool {
        let RepeatRule::Every { ends, .. } = self.draft().repeat else {
            return false;
        };
        let is_old = matches!(old, Some(RepeatRule::Every { ends: old, .. }) if *old == ends);
        let is_early = self.last_day.div_euclid(DAY) < self.start.div_euclid(DAY);
        matches!(ends, RepeatEnd::OnDate { .. }) && is_early && !is_old
    }

    /// A rule for certain days of a week says nothing about a month.
    pub fn set_repeat(&mut self, repeat: Repeat) {
        if repeat != self.repeat {
            self.weekdays.clear();
        }
        self.repeat = repeat;
    }
}

/// An event that lasts all day has its reminders at a time of a day. Nothing if one cannot be both.
fn switched(reminders: &Reminders, all_day: bool) -> Option<Reminders> {
    let Some(rows) = reminders else {
        return Some(None);
    };
    let switch = |row: &ReminderRow| {
        let minutes = row.minutes.map(|minutes| switch_reminder(minutes, all_day));
        Some(ReminderRow {
            stored_row: row.stored_row,
            minutes: minutes.transpose().ok()?,
        })
    };
    let rows: Option<Vec<_>> = rows.iter().map(switch).collect();
    rows.map(Some)
}

fn midnight(day: CivilDate) -> i64 {
    utc(day).to_unix()
}

#[cfg(test)]
mod tests {
    use silentsuite_core::CivilDateTime;

    use super::*;

    const DAY_ONE: CivilDate = CivilDate {
        year: 2026,
        month: 12,
        day: 24,
    };

    fn draft(span: EventSpan, repeat: RepeatRule) -> EventDraft {
        EventDraft {
            calendar_id: "work".to_owned(),
            title: "Title".to_owned(),
            location: "Room 2".to_owned(),
            description: "One\nTwo".to_owned(),
            span,
            repeat,
            labels: Some(vec!["Travel".to_owned()]),
            reminders: Some(Vec::new()),
        }
    }

    fn timed(zone: Option<&str>) -> EventSpan {
        let start = CivilDateTime {
            date: DAY_ONE,
            hour: 23,
            minute: 30,
            second: 15,
        };
        EventSpan::Timed {
            start,
            end: clock(seconds(start) + 3600),
            zone: zone.map(str::to_owned),
        }
    }

    /// An event of an hour.
    fn at(hour: i32) -> EventForm {
        let start = midnight(DAY_ONE) + i64::from(hour) * 3600;
        let span = EventSpan::Timed {
            start: clock(start),
            end: clock(start + 3600),
            zone: Some("Etc/UTC".to_owned()),
        };
        EventForm::new("work".to_owned(), span)
    }

    fn weekly(ends: RepeatEnd) -> RepeatRule {
        RepeatRule::Every {
            frequency: RepeatFrequency::Weekly,
            interval: 2,
            weekdays: vec![Weekday::Monday, Weekday::Thursday],
            ends,
        }
    }

    #[test]
    fn an_unchanged_draft_comes_back_the_same() {
        let all_day = EventSpan::AllDay {
            first_day: DAY_ONE,
            last_day: DAY_ONE,
        };
        for draft in [
            draft(all_day, RepeatRule::Never),
            draft(timed(None), RepeatRule::Custom),
            draft(
                timed(None),
                RepeatRule::Pattern {
                    frequency: RepeatFrequency::Monthly,
                    interval: 2,
                    ends: RepeatEnd::AfterCount { count: 3 },
                },
            ),
            draft(timed(Some("Europe/Berlin")), weekly(RepeatEnd::Forever)),
            draft(timed(None), weekly(RepeatEnd::AfterCount { count: 3 })),
            draft(timed(None), weekly(RepeatEnd::OnDate { last_day: DAY_ONE })),
        ] {
            let form = EventForm::from_draft(&draft, "Etc/UTC".to_owned());
            assert_eq!(form.draft(), draft);
        }
    }

    #[test]
    fn the_end_follows_the_start() {
        let mut form = at(9);
        form.move_start(form.start + DAY);
        assert_eq!(form.end - form.start, 3600);
        assert!(!form.is_backwards());
        form.end = form.start;
        assert!(form.is_backwards());
        form.turn_around();
        assert_eq!(form.end - form.start, 1800);
        // Both on the same day.
        form.set_all_day(true);
        assert!(!form.is_backwards());
    }

    #[test]
    fn an_event_until_midnight_stays_on_its_day() {
        let mut form = at(23);
        let end = form.end;
        assert_eq!(end.rem_euclid(DAY), 0);
        form.set_all_day(true);
        let day = EventSpan::AllDay {
            first_day: DAY_ONE,
            last_day: DAY_ONE,
        };
        assert_eq!(form.draft().span, day);
        form.set_all_day(false);
        assert_eq!(form.end, end);
    }

    #[test]
    fn labels_and_reminders_that_are_changed_back_are_not_a_change() {
        let mut form = at(9);
        let before = form.draft();
        let row = |minutes| ReminderRow {
            stored_row: None,
            minutes: Some(minutes),
        };
        form.set_labels(vec!["Trip".to_owned()]);
        form.set_reminders(vec![row(15)]);
        assert_ne!(form.draft(), before);
        form.set_labels(Vec::new());
        form.set_reminders(Vec::new());
        assert_eq!(form.draft(), before);

        let mut stored = draft(timed(None), RepeatRule::Never);
        stored.reminders = Some(vec![row(15)]);
        let mut form = EventForm::from_draft(&stored, "Etc/UTC".to_owned());
        form.set_labels(Vec::new());
        form.set_reminders(Vec::new());
        assert_eq!(form.draft().labels, Some(Vec::new()));
        assert_eq!(form.draft().reminders, Some(Vec::new()));
    }

    #[test]
    fn a_reminder_follows_an_event_that_lasts_all_day() {
        let mut form = at(9);
        form.set_default_reminder(15);
        let before = form.draft();
        form.set_all_day(true);
        assert_eq!(form.reminders()[0].minutes, Some(-540));
        form.set_all_day(false);
        assert_eq!(form.draft(), before);
        // What the user chose meanwhile stays.
        form.set_all_day(true);
        let mut rows = form.reminders().to_vec();
        rows[0].minutes = Some(900);
        form.set_reminders(rows);
        form.set_all_day(false);
        assert_eq!(form.reminders()[0].minutes, Some(1440));
    }

    #[test]
    fn the_last_day_is_not_before_the_start() {
        let mut form = at(9);
        form.repeat = Repeat::Every(RepeatFrequency::Daily);
        form.ending = Ending::OnDate;
        form.last_day = midnight(DAY_ONE);
        assert!(!form.ends_too_early(None));
        let old = form.draft().repeat;
        form.move_start(form.start + DAY);
        assert!(form.ends_too_early(None));
        // Only the start and the interval are different, and the last day moves with the series.
        form.interval = 2;
        assert!(!form.ends_too_early(Some(&old)));
        form.last_day -= DAY;
        assert!(form.ends_too_early(Some(&old)));
        form.ending = Ending::Never;
        assert!(!form.ends_too_early(Some(&old)));
    }

    #[test]
    fn weekdays_stay_while_they_fit() {
        let rule = weekly(RepeatEnd::Forever);
        let mut form = EventForm::from_draft(&draft(timed(None), rule), String::new());
        form.move_start(form.start + DAY);
        assert_eq!(form.weekdays, [Weekday::Monday, Weekday::Thursday]);
        form.set_repeat(Repeat::Every(RepeatFrequency::Monthly));
        assert_eq!(form.weekdays, []);
    }
}

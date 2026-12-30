//! The editor's fields. A draft that goes in comes out unchanged unless the user changed it.

use silentsuite_core::{
    CivilDate, EventDraft, EventSpan, RepeatEnd, RepeatFrequency, RepeatRule, Weekday,
};

use crate::dates::{clock, seconds, utc, weekday, DAY};

pub const WEEKDAYS: [Weekday; 7] = [
    Weekday::Monday,
    Weekday::Tuesday,
    Weekday::Wednesday,
    Weekday::Thursday,
    Weekday::Friday,
    Weekday::Saturday,
    Weekday::Sunday,
];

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
    pub weekdays: Vec<Weekday>,
    pub ending: Ending,
    pub count: i32,
    pub last_day: i64,
}

impl EventForm {
    pub fn new(day: CivilDate, hour: i32, calendar_id: String, zone: String) -> Self {
        let start = midnight(day) + i64::from(hour) * 3600;
        Self {
            title: String::new(),
            location: String::new(),
            notes: String::new(),
            calendar_id,
            all_day: false,
            start,
            end: start + 3600,
            zone: Some(zone),
            repeat: Repeat::Never,
            interval: 1,
            weekdays: Vec::new(),
            ending: Ending::Never,
            count: 10,
            last_day: start,
        }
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
        };
        match &draft.repeat {
            RepeatRule::Never => {}
            RepeatRule::Custom => form.repeat = Repeat::Custom,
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
                Repeat::Custom => RepeatRule::Custom,
                Repeat::Every(frequency) => RepeatRule::Every {
                    frequency,
                    interval: self.interval,
                    weekdays: if frequency == RepeatFrequency::Weekly {
                        self.weekdays.clone()
                    } else {
                        Vec::new()
                    },
                    ends: match self.ending {
                        Ending::Never => RepeatEnd::Forever,
                        Ending::AfterCount => RepeatEnd::AfterCount { count: self.count },
                        Ending::OnDate => RepeatEnd::OnDate {
                            last_day: clock(self.last_day).date,
                        },
                    },
                },
            },
        }
    }

    /// The length stays when the start moves.
    pub fn move_start(&mut self, start: i64) {
        self.end += start - self.start;
        self.start = start;
    }

    pub fn move_end(&mut self, end: i64) {
        self.end = end.max(self.start);
    }

    /// An event that ends at midnight is not on the day that starts then. The second is given back
    /// when the event gets its times again.
    pub fn set_all_day(&mut self, all_day: bool) {
        let second = self.end.rem_euclid(DAY);
        if all_day && !self.all_day && second == 0 && self.end > self.start {
            self.end -= 1;
        } else if !all_day && self.all_day {
            if second == DAY - 1 {
                self.end += 1;
            } else if second == 0 && self.end > self.start {
                // A zero-length midnight event was extended to another inclusive day.
                self.end += DAY;
            }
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

    /// Without any weekday the event repeats on the one it starts on.
    pub fn is_on(&self, day: Weekday) -> bool {
        if self.weekdays.is_empty() {
            day == self.start_weekday()
        } else {
            self.weekdays.contains(&day)
        }
    }

    pub fn set_on(&mut self, day: Weekday, on: bool) {
        let chosen: Vec<_> = WEEKDAYS
            .into_iter()
            .filter(|other| {
                if *other == day {
                    on
                } else {
                    self.is_on(*other)
                }
            })
            .collect();
        self.weekdays = chosen;
    }

    fn start_weekday(&self) -> Weekday {
        WEEKDAYS[weekday(clock(self.start).date) as usize - 1]
    }
}

fn midnight(day: CivilDate) -> i64 {
    utc(day).to_unix()
}

pub fn series_note(before: &EventDraft, after: &EventDraft) -> &'static str {
    if after.repeat == RepeatRule::Never {
        "Ending the series deletes all repeats, including events changed individually."
    } else if std::mem::discriminant(&before.span) != std::mem::discriminant(&after.span) {
        "Choosing All Events resets individual changes to match the series."
    } else {
        "Events changed on their own stay as they are."
    }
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

    fn weekly(ends: RepeatEnd) -> RepeatRule {
        RepeatRule::Every {
            frequency: RepeatFrequency::Weekly,
            interval: 2,
            weekdays: vec![Weekday::Monday, Weekday::Thursday],
            ends,
        }
    }

    #[test]
    fn series_note_warns_when_individual_changes_are_lost() {
        let timed = draft(timed(None), weekly(RepeatEnd::Forever));
        let mut changed = timed.clone();
        changed.title = "Renamed".to_owned();
        assert!(series_note(&timed, &changed).contains("stay as they are"));

        changed.span = EventSpan::AllDay {
            first_day: DAY_ONE,
            last_day: DAY_ONE,
        };
        assert!(series_note(&timed, &changed).contains("resets"));
        assert!(series_note(&changed, &timed).contains("resets"));

        changed.repeat = RepeatRule::Never;
        assert!(series_note(&timed, &changed).contains("deletes"));
        changed.span = timed.span.clone();
        assert!(series_note(&timed, &changed).contains("deletes"));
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
            draft(timed(Some("Europe/Berlin")), weekly(RepeatEnd::Forever)),
            draft(timed(None), weekly(RepeatEnd::AfterCount { count: 3 })),
            draft(timed(None), weekly(RepeatEnd::OnDate { last_day: DAY_ONE })),
        ] {
            let form = EventForm::from_draft(&draft, "Etc/UTC".to_owned());
            assert_eq!(form.draft(), draft);
        }
    }

    #[test]
    fn the_end_follows_the_start_and_never_comes_before_it() {
        let mut form = EventForm::new(DAY_ONE, 9, "work".to_owned(), "Etc/UTC".to_owned());
        form.move_start(form.start + DAY);
        assert_eq!(form.end - form.start, 3600);
        form.move_end(form.start - 60);
        assert_eq!(form.end, form.start);
    }

    #[test]
    fn an_event_until_midnight_stays_on_its_day() {
        let mut form = EventForm::new(DAY_ONE, 23, "work".to_owned(), "Etc/UTC".to_owned());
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
    fn extending_a_midnight_point_keeps_the_last_day() {
        let mut form = EventForm::new(DAY_ONE, 0, "work".to_owned(), "Etc/UTC".to_owned());
        form.move_end(form.start);
        form.set_all_day(true);
        form.move_end(form.start + DAY);
        form.set_all_day(false);
        assert_eq!(form.end, form.start + 2 * DAY);
        form.set_all_day(true);
        assert_eq!(form.end.div_euclid(DAY), form.start.div_euclid(DAY) + 1);
    }

    #[test]
    fn the_last_day_is_not_before_the_start() {
        let mut form = EventForm::new(DAY_ONE, 9, "work".to_owned(), "Etc/UTC".to_owned());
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
    fn weekdays_start_with_the_day_of_the_event() {
        // 24 December 2026 is a Thursday.
        let mut form = EventForm::new(DAY_ONE, 9, "work".to_owned(), "Etc/UTC".to_owned());
        assert!(form.is_on(Weekday::Thursday));
        form.set_on(Weekday::Monday, true);
        assert_eq!(form.weekdays, [Weekday::Monday, Weekday::Thursday]);
        form.set_on(Weekday::Thursday, false);
        assert_eq!(form.weekdays, [Weekday::Monday]);
    }
}

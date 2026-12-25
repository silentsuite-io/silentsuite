//! Made-up calendars. An occurrence is named by its event and the day its rule puts it on.

use std::collections::BTreeMap;

use jiff::civil::Date;
use jiff::tz::TimeZone;
use jiff::Span;

use super::waiting::Edit;
use super::{Content, FakeAccount};
use crate::days::*;
use crate::types::*;
use crate::Result;

/// The rules on weekdays that the editor can make have the next occurrence within 999 weeks.
const MOST_DAYS: i64 = 7 * 1000;

#[derive(Clone)]
pub(super) struct FakeEvent {
    /// The first occurrence.
    pub(super) draft: EventDraft,
    /// Occurrences changed on their own, by the day the rule puts them on; `None` was deleted.
    pub(super) changed: BTreeMap<Date, Option<EventDraft>>,
}

impl FakeAccount {
    pub(crate) fn days(
        &self,
        first_day: CivilDate,
        day_count: i32,
        display_zone: &str,
    ) -> Result<Vec<DayEvents>> {
        let items = self.all()?;
        let zone = time_zone(display_zone)?;
        let (first, last) = range(first_day, day_count)?;

        let mut shown = Vec::new();
        for (id, item, waiting) in items {
            let Content::Event(event) = &item.content else {
                continue;
            };
            // A day of margin on both sides, because the event's zone can be a day off.
            for (day, draft) in event.occurrences(add_days(first, -1)?, add_days(last, 1)?)? {
                let span = in_zone(&draft.span, display_zone, &zone)?;
                shown.push(Occurrence {
                    id: occurrence_id(id, day),
                    revision: item.revision.to_string(),
                    calendar_id: draft.calendar_id,
                    title: draft.title,
                    location: draft.location,
                    span,
                    repeats: event.repeats(),
                    waiting,
                });
            }
        }
        arrange(first, day_count, shown)
    }

    pub(crate) fn event_details(&self, occurrence_id: &str) -> Result<EventDetails> {
        let (id, day) = read_id(occurrence_id)?;
        let (event, revision) = self.event(id)?;
        let draft = event.occurrence(day)?.ok_or(CoreError::NotFound)?;
        Ok(EventDetails {
            occurrence_id: occurrence_id.to_owned(),
            revision,
            repeats: event.repeats(),
            can_write: self.can_write(&draft.calendar_id),
            draft,
        })
    }

    /// With its revision.
    fn event(&self, id: u32) -> Result<(&FakeEvent, String)> {
        let item = self.opened(id)?;
        match &item.content {
            Content::Event(event) => Ok((event, item.revision.to_string())),
            _ => Err(CoreError::NotFound),
        }
    }

    pub(crate) fn create_event(
        &mut self,
        draft: EventDraft,
        replaces: Option<&str>,
    ) -> Result<SaveResult> {
        self.require_writable(&draft.calendar_id)?;
        let replaces = self.replaced(replaces)?;
        check(&draft)?;
        if draft.repeat == RepeatRule::Custom {
            return Err(invalid("a new event cannot have a custom repeat rule"));
        }
        let kept = self
            .changes
            .iter()
            .find(|change| replaces.as_ref() == Some(&change.shown.change_id));
        if let Some(WaitingContent::ForEvent {
            occurrence_id: Some(id),
            scope: EditScope::AllOccurrences,
            ..
        }) = kept.map(|kept| &kept.shown.content)
        {
            // The whole event is still there. Another one would be a second series.
            let now = self.event(read_id(id)?.0);
            if now.is_ok_and(|(event, _)| self.can_write(&event.draft.calendar_id)) {
                return Ok(SaveResult::Conflict);
            }
        }
        let event = FakeEvent {
            draft: draft.clone(),
            changed: BTreeMap::new(),
        };
        event.check_takes_place()?;
        let edit = Edit {
            item: self.number(),
            after: Some(Content::Event(event)),
            title: draft.title.clone(),
            content: WaitingContent::ForEvent {
                occurrence_id: None,
                scope: EditScope::AllOccurrences,
                draft: Some(draft),
            },
        };
        self.write(edit, replaces)
    }

    pub(crate) fn update_event(
        &mut self,
        occurrence_id: &str,
        revision: &str,
        mut draft: EventDraft,
        scope: EditScope,
        replaces: Option<&str>,
    ) -> Result<SaveResult> {
        self.require_access()?;
        let (id, day) = read_id(occurrence_id)?;
        let (event, current) = self.event(id)?;
        self.require_writable(&event.draft.calendar_id)?;
        self.require_writable(&draft.calendar_id)?;
        let replaces = self.replaced(replaces)?;
        check(&draft)?;
        if current != revision {
            return Ok(SaveResult::Conflict);
        }
        let mut event = event.clone();
        let opened = event.occurrence(day)?.ok_or(CoreError::NotFound)?;
        let scope = event.scope(scope);
        if scope == EditScope::ThisOccurrence && replaces.is_some() {
            // The rule can have changed after the app read the kept draft.
            draft.repeat = opened.repeat.clone();
        }
        let typed = draft.clone();
        if scope == EditScope::ThisOccurrence {
            if draft.repeat != opened.repeat || draft.calendar_id != opened.calendar_id {
                return Err(invalid(
                    "one occurrence cannot change its calendar or repeat rule",
                ));
            }
            event.changed.insert(day, Some(draft));
        } else {
            // The draft has the opened occurrence's dates, so the series moves by the difference.
            let moved = days_between(start_day(&opened.span)?, start_day(&draft.span)?);
            let Some(repeat) = move_rule(&opened.repeat, &draft.repeat, moved)? else {
                return Ok(SaveResult::Refused {
                    reason: RefusalReason::RepeatDaysFixed,
                    detail: String::new(),
                });
            };
            let first = add_days(event.first_day()?, moved)?;
            let offset = days_between(start_day(&draft.span)?, first);
            event.draft = EventDraft {
                span: move_span(&draft.span, offset)?,
                repeat,
                ..draft
            };
            event.changed = event
                .changed
                .into_iter()
                .map(|(day, draft)| Ok((add_days(day, moved)?, draft)))
                .collect::<Result<_>>()?;
            event.check_takes_place()?;
        }
        let edit = Edit {
            item: id,
            after: Some(Content::Event(event)),
            title: typed.title.clone(),
            content: WaitingContent::ForEvent {
                occurrence_id: Some(occurrence_id.to_owned()),
                scope,
                draft: Some(typed),
            },
        };
        self.write(edit, replaces)
    }

    pub(crate) fn delete_event(
        &mut self,
        occurrence_id: &str,
        revision: &str,
        scope: EditScope,
        replaces: Option<&str>,
    ) -> Result<SaveResult> {
        self.require_access()?;
        let (id, day) = read_id(occurrence_id)?;
        let (event, current) = self.event(id)?;
        self.require_writable(&event.draft.calendar_id)?;
        let replaces = self.replaced(replaces)?;
        if current != revision {
            return Ok(SaveResult::Conflict);
        }
        let mut event = event.clone();
        let opened = event.occurrence(day)?.ok_or(CoreError::NotFound)?;
        let scope = event.scope(scope);
        let after = if scope == EditScope::ThisOccurrence {
            event.changed.insert(day, None);
            Some(Content::Event(event))
        } else {
            None
        };
        let edit = Edit {
            item: id,
            after,
            title: opened.title,
            content: WaitingContent::ForEvent {
                occurrence_id: Some(occurrence_id.to_owned()),
                scope,
                draft: None,
            },
        };
        self.write(edit, replaces)
    }
}

impl FakeEvent {
    /// An event that does not repeat is always meant as a whole.
    fn scope(&self, asked: EditScope) -> EditScope {
        if self.repeats() {
            asked
        } else {
            EditScope::AllOccurrences
        }
    }

    fn repeats(&self) -> bool {
        self.draft.repeat != RepeatRule::Never
    }

    pub(super) fn first_day(&self) -> Result<Date> {
        start_day(&self.draft.span)
    }

    /// The occurrence that a user once opened on `day`, after the series has moved by `since` days.
    /// If it is gone it is the nearest one, with the days from its place to that one. A draft that
    /// takes that step moves the series as far as the user did, wherever it begins now.
    pub(super) fn find_again(&self, day: Date, since: i64) -> Result<Option<(Date, i64)>> {
        let place = add_days(day, since)?;
        if self.occurrence(place)?.is_some() {
            return Ok(Some((place, 0)));
        }
        let mut nearest: Option<(Date, i64)> = None;
        for day in self.rule_days(add_days(place, MOST_DAYS)?)? {
            let step = days_between(place, day);
            let is_nearer = nearest.is_none_or(|(_, best)| step.abs() < best.abs());
            if is_nearer && !matches!(self.changed.get(&day), Some(None)) {
                nearest = Some((day, step));
            }
        }
        Ok(nearest)
    }

    /// The occurrence the rule puts on `day`, with its own changes.
    pub(super) fn occurrence(&self, day: Date) -> Result<Option<EventDraft>> {
        if let Some(changed) = self.changed.get(&day) {
            return Ok(changed.clone());
        }
        if !self.rule_days(day)?.contains(&day) {
            return Ok(None);
        }
        self.unchanged(day).map(Some)
    }

    fn unchanged(&self, day: Date) -> Result<EventDraft> {
        let offset = days_between(start_day(&self.draft.span)?, day);
        Ok(EventDraft {
            span: move_span(&self.draft.span, offset)?,
            ..self.draft.clone()
        })
    }

    /// Every occurrence that touches `first` to `last`, with the day its rule puts it on.
    fn occurrences(&self, first: Date, last: Date) -> Result<Vec<(Date, EventDraft)>> {
        let mut found = Vec::new();
        for day in self.rule_days(last)? {
            if !self.changed.contains_key(&day) {
                found.push((day, self.unchanged(day)?));
            }
        }
        for (day, changed) in &self.changed {
            if let Some(draft) = changed {
                found.push((*day, draft.clone()));
            }
        }
        let mut touching = Vec::new();
        for (day, draft) in found {
            if start_day(&draft.span)? <= last && end_day(&draft.span)? >= first {
                touching.push((day, draft));
            }
        }
        Ok(touching)
    }

    /// A series that never takes place could be neither seen nor deleted.
    fn check_takes_place(&self) -> Result<()> {
        let end = add_days(self.first_day()?, MOST_DAYS)?;
        let deleted = |day: &Date| matches!(self.changed.get(day), Some(None));
        if self.rule_days(end)?.iter().all(deleted) {
            return Err(invalid("the event never takes place"));
        }
        Ok(())
    }

    /// The days the rule puts an occurrence on, up to `until`.
    fn rule_days(&self, until: Date) -> Result<Vec<Date>> {
        let start = start_day(&self.draft.span)?;
        let RepeatRule::Every {
            frequency,
            interval,
            weekdays,
            ends,
        } = &self.draft.repeat
        else {
            return Ok(vec![start]);
        };
        let (last, count) = match ends {
            RepeatEnd::Forever => (until, usize::MAX),
            RepeatEnd::AfterCount { count } => (until, usize::try_from(*count).unwrap_or(0)),
            RepeatEnd::OnDate { last_day } => (until.min(date(*last_day)?), usize::MAX),
        };
        if last < start {
            return Ok(Vec::new());
        }
        // The start always counts, as in the real core, even if the rule does not match it.
        let mut days = vec![start];
        for step in (0_i64..).map(|step| step * i64::from(*interval)) {
            // The first day of this step's day, week or month. Months a day is missing from,
            // such as the 31st, are left out.
            let (begin, candidates) = match frequency {
                RepeatFrequency::Daily => {
                    let day = add_days(start, step)?;
                    (day, vec![day])
                }
                RepeatFrequency::Weekly => {
                    let offset = i64::from(start.weekday().to_monday_zero_offset());
                    let monday = add_days(start, step * 7 - offset)?;
                    let mut offsets: Vec<i64> =
                        weekdays.iter().map(|weekday| *weekday as i64).collect();
                    if offsets.is_empty() {
                        offsets.push(offset);
                    }
                    offsets.sort_unstable();
                    offsets.dedup();
                    let days = offsets
                        .into_iter()
                        .map(|offset| add_days(monday, offset))
                        .collect::<Result<_>>()?;
                    (monday, days)
                }
                RepeatFrequency::Monthly | RepeatFrequency::Yearly => {
                    let months = if *frequency == RepeatFrequency::Yearly {
                        step * 12
                    } else {
                        step
                    };
                    let month = Span::new()
                        .try_months(months)
                        .and_then(|span| start.first_of_month().checked_add(span))
                        .map_err(|_| invalid("the date is out of range"))?;
                    let day = Date::new(month.year(), month.month(), start.day());
                    (month, day.into_iter().collect())
                }
            };
            if begin > last {
                break;
            }
            for day in candidates {
                if day > last || days.len() >= count {
                    return Ok(days);
                }
                if day > start {
                    days.push(day);
                }
            }
        }
        Ok(days)
    }
}

pub(super) fn occurrence_id(event: u32, day: Date) -> String {
    format!("{event}/{day}")
}

pub(super) fn read_id(occurrence_id: &str) -> Result<(u32, Date)> {
    let read = || {
        let (id, day) = occurrence_id.split_once('/')?;
        Some((id.parse().ok()?, day.parse().ok()?))
    };
    read().ok_or(CoreError::NotFound)
}

fn in_zone(span: &EventSpan, name: &str, display: &TimeZone) -> Result<EventSpan> {
    let EventSpan::Timed { start, end, zone } = span else {
        return Ok(span.clone());
    };
    Ok(EventSpan::Timed {
        start: shown_at(*start, zone.as_deref(), display)?,
        end: shown_at(*end, zone.as_deref(), display)?,
        zone: Some(name.to_owned()),
    })
}

/// A wall clock time without a zone is the same everywhere.
pub(super) fn shown_at(
    clock: CivilDateTime,
    zone: Option<&str>,
    display: &TimeZone,
) -> Result<CivilDateTime> {
    let Some(zone) = zone else {
        return Ok(clock);
    };
    let instant = time_zone(zone)?
        .to_zoned_datetime(date_time(clock)?)
        .map_err(|_| invalid("the date is out of range"))?;
    Ok(civil_time(
        instant.with_time_zone(display.clone()).datetime(),
    ))
}

pub(super) fn start_day(span: &EventSpan) -> Result<Date> {
    match span {
        EventSpan::AllDay { first_day, .. } => date(*first_day),
        EventSpan::Timed { start, .. } => date(start.date),
    }
}

fn end_day(span: &EventSpan) -> Result<Date> {
    match span {
        EventSpan::AllDay { last_day, .. } => date(*last_day),
        EventSpan::Timed { end, .. } => date(end.date),
    }
}

pub(super) fn move_span(span: &EventSpan, days: i64) -> Result<EventSpan> {
    let moved = |day: CivilDate| -> Result<CivilDate> { Ok(civil(add_days(date(day)?, days)?)) };
    Ok(match span {
        EventSpan::AllDay {
            first_day,
            last_day,
        } => EventSpan::AllDay {
            first_day: moved(*first_day)?,
            last_day: moved(*last_day)?,
        },
        EventSpan::Timed { start, end, zone } => EventSpan::Timed {
            start: CivilDateTime {
                date: moved(start.date)?,
                ..*start
            },
            end: CivilDateTime {
                date: moved(end.date)?,
                ..*end
            },
            zone: zone.clone(),
        },
    })
}

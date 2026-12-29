//! Made-up calendars. An occurrence is named by its event and the day its rule puts it on.

use std::collections::BTreeMap;

use jiff::civil::Date;
use jiff::tz::TimeZone;
use jiff::Span;

use super::waiting::{Change, Edit};
use super::{Content, FakeAccount};
use crate::days::*;
use crate::event::kept::{merged_span, with_texts};
use crate::types::*;
use crate::Result;

/// Most occurrences are found within that many days.
const MANY_DAYS: i64 = 800;
/// A rule can have its next occurrence many years later. No rule steps from here over the last year.
const LAST_DAY: Date = Date::constant(9000, 1, 1);

#[derive(Clone)]
pub(super) struct FakeEvent {
    /// The first occurrence.
    pub(super) draft: EventDraft,
    /// Occurrences changed on their own, by the day the rule puts them on; `None` was deleted.
    pub(super) changed: BTreeMap<Date, Option<EventDraft>>,
}

impl FakeAccount {
    fn shown_event(
        &self,
        id: u32,
        revision: u32,
        waiting: bool,
        day: Date,
        draft: EventDraft,
        span: EventSpan,
    ) -> Occurrence {
        Occurrence {
            id: occurrence_id(id, day),
            revision: revision.to_string(),
            birthday_of: None,
            can_move: !waiting && single_day_block(&span) && self.can_write(&draft.calendar_id),
            own_zone: match draft.span {
                EventSpan::Timed { zone, .. } => zone,
                EventSpan::AllDay { .. } => None,
            },
            notes_start: draft.description.chars().take(200).collect(),
            labels: draft.labels.unwrap_or_default(),
            calendar_id: draft.calendar_id,
            title: draft.title,
            location: draft.location,
            span,
            repeats: draft.repeat != RepeatRule::Never,
            waiting,
        }
    }

    pub(crate) fn search_events(
        &self,
        search: &str,
        today: CivilDate,
        display_zone: &str,
    ) -> Result<Vec<Occurrence>> {
        let items = self.all()?;
        let zone = time_zone(display_zone)?;
        let first = date(today)?;
        let query = crate::lists::folded(search.trim());
        let mut found = Vec::new();
        if query.is_empty() {
            return Ok(found);
        }
        for (id, item, waiting) in items {
            let Content::Event(event) = &item.content else {
                continue;
            };
            let draft = &event.draft;
            let labels = draft.labels.as_deref().unwrap_or_default().join(" ");
            let fields = [&draft.title, &draft.description, &draft.location, &labels];
            if !fields
                .iter()
                .any(|text| crate::lists::folded(text).contains(&query))
            {
                continue;
            }
            let mut next = None;
            let mut past = None;
            for days in [366, 36_600] {
                let last = if event.repeats() {
                    add_days(first, days).unwrap_or(Date::MAX)
                } else {
                    event.first_day()?
                };
                for (day, draft) in event.occurrences(event.first_day()?, last)? {
                    let span = in_zone(&draft.span, display_zone, &zone)?;
                    let at = sort_key(&span).1;
                    let current = at.date >= today || covers(&span, today);
                    let result = self.shown_event(id, item.revision, waiting, day, draft, span);
                    if current {
                        if next.as_ref().is_none_or(|(time, _)| at < *time) {
                            next = Some((at, result));
                        }
                    } else if past.as_ref().is_none_or(|(time, _)| at > *time) {
                        past = Some((at, result));
                    }
                }
                if next.is_some() || !event.repeats() {
                    break;
                }
            }
            if let Some((_, result)) = next.or(past) {
                found.push(result);
            }
        }
        found.sort_by_key(|one| sort_key(&one.span).1);
        Ok(found)
    }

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
                shown.push(self.shown_event(id, item.revision, waiting, day, draft, span));
            }
        }
        arrange(first, day_count, shown)
    }

    pub(crate) fn event_details(&self, occurrence_id: &str) -> Result<EventDetails> {
        let (id, day) = read_id(occurrence_id)?;
        let (event, revision) = self.event(id)?;
        let draft = event.occurrence(day)?.ok_or(CoreError::NotFound)?;
        Ok(EventDetails {
            future_changes: None,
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

    pub(crate) fn create_event_with_reminder(
        &mut self,
        mut draft: EventDraft,
        replaces: Option<&str>,
        minutes: Option<i32>,
    ) -> Result<SaveResult> {
        self.require_writable(&draft.calendar_id)?;
        let replaces = self.replaced(replaces)?;
        check(&draft)?;
        if let Some(minutes) = minutes {
            crate::event::edit::check_reminder(&draft.span, minutes)?;
        }
        if matches!(
            draft.repeat,
            RepeatRule::Custom | RepeatRule::Pattern { .. }
        ) {
            return Err(invalid("a new event cannot have a custom repeat rule"));
        }
        if self.is_still_there(replaces.as_deref())? {
            return Ok(SaveResult::Conflict);
        }
        let kept = replaces.as_deref().and_then(|id| {
            let change = self.changes.iter().find(|c| c.shown.change_id == id)?;
            event_in(&change.after.as_ref()?.content)?
                .draft
                .reminders
                .clone()
        });
        if let Some(minutes) = minutes {
            if kept.is_some() || draft.reminders.is_some() {
                return Err(invalid("the event already has reminders"));
            }
            draft.reminders = Some(vec![ReminderRow {
                stored_row: None,
                minutes: Some(minutes),
            }]);
        }
        normalize_reminders(&mut draft, kept)?;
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
                revision: None,
                scope: EditScope::AllOccurrences,
                draft: Some(draft),
                schedule_replaced: false,
            },
        };
        self.write(edit, replaces)
    }

    pub(crate) fn move_event(
        &mut self,
        id: &str,
        revision: &str,
        draft: EventDraft,
    ) -> Result<MoveResult> {
        self.require_access()?;
        let (item, _) = read_id(id)?;
        if !self.is_online || self.last_waiting(item).is_some() {
            return Err(invalid("sync before moving"));
        }
        let current = self.event_details(id)?;
        if current.draft.calendar_id == draft.calendar_id {
            return Err(invalid("choose another calendar"));
        }
        let day = start_day(&draft.span)?;
        let item_id = occurrence_id(item, day);
        let all = EditScope::AllOccurrences;
        Ok(match self.update_event(id, revision, draft, all, None)? {
            SaveResult::Saved => MoveResult::Saved { item_id },
            SaveResult::Waiting { .. } => MoveResult::CopyPending { item_id },
            SaveResult::Conflict => MoveResult::Conflict,
            SaveResult::Refused { reason, .. } => MoveResult::Refused { reason },
        })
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
        if matches!(draft.repeat, RepeatRule::Pattern { .. }) {
            return Err(invalid("a pattern requires an existing rule"));
        }
        let mut event = event.clone();
        let opened = event.occurrence(day)?.ok_or(CoreError::NotFound)?;
        if scope == EditScope::ThisAndFuture {
            return Err(CoreError::Unsupported {
                detail: "the demo cannot split a series".to_owned(),
            });
        }
        let scope = event.scope(scope);
        if draft.labels.is_none() {
            draft.labels.clone_from(&opened.labels);
        }
        if scope == EditScope::ThisOccurrence && replaces.is_some() {
            // The rule can have changed after the app read the kept draft.
            draft.repeat = opened.repeat.clone();
        }
        normalize_reminders(&mut draft, opened.reminders.clone())?;
        let typed = draft.clone();
        if scope == EditScope::ThisOccurrence {
            if draft.repeat != opened.repeat || draft.calendar_id != opened.calendar_id {
                return Err(invalid(
                    "one occurrence cannot change its calendar or repeat rule",
                ));
            }
            event.changed.insert(day, Some(draft));
        } else {
            let Some(moved) = event.with(&opened, draft)? else {
                return Ok(SaveResult::Refused {
                    reason: RefusalReason::RepeatDaysFixed,
                    detail: String::new(),
                });
            };
            event = moved;
            for changed in event.changed.values_mut().flatten() {
                changed.calendar_id.clone_from(&typed.calendar_id);
            }
        }
        let edit = Edit {
            item: id,
            after: Some(Content::Event(event)),
            title: typed.title.clone(),
            content: WaitingContent::ForEvent {
                occurrence_id: Some(occurrence_id.to_owned()),
                revision: None,
                scope,
                draft: Some(typed),
                schedule_replaced: false,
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
        if scope == EditScope::ThisAndFuture {
            return Err(CoreError::Unsupported {
                detail: "the demo cannot split a series".to_owned(),
            });
        }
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
                revision: None,
                scope,
                draft: None,
                schedule_replaced: false,
            },
        };
        self.write(edit, replaces)
    }
}

/// Makes what the user typed fit the event as it is shown now, by the rules of the real core, see
/// `event/kept.rs`.
impl FakeAccount {
    pub(super) fn fit_event(&self, change: &Change, kept: &mut WaitingContent) -> Result<()> {
        let WaitingContent::ForEvent {
            occurrence_id: id,
            revision,
            scope,
            draft,
            schedule_replaced,
        } = kept
        else {
            return Ok(());
        };
        let left = change
            .after
            .as_ref()
            .and_then(|item| event_in(&item.content));
        let is_waiting = change.shown.state == WaitingState::Waiting;
        let Some(name) = id else {
            if !is_waiting {
                make_new(left, draft, schedule_replaced);
            }
            return Ok(());
        };
        let (item, opened) = read_id(name)?;
        let is_whole = *scope == EditScope::AllOccurrences;
        let now = self.current(item).map(|(item, _)| item);
        let now = now.and_then(|item| Some((event_in(&item.content)?, item.revision)));
        let Some((now, current)) = now else {
            if is_whole && !is_waiting {
                make_new(left, draft, schedule_replaced);
            }
            return Ok(());
        };
        let can_write = self.can_write(&now.draft.calendar_id);
        let base = change.base.as_ref().and_then(event_in);
        if !is_whole {
            let Some(shown) = now.occurrence(opened)? else {
                return Ok(());
            };
            *revision = can_write.then(|| current.to_string());
            let before = base.map(|base| base.occurrence(opened)).transpose()?;
            if let Some(typed) = draft {
                *typed = match before.flatten().filter(|_| !is_waiting) {
                    Some(before) => EventDraft {
                        span: merged_span(&before.span, &typed.span, &shown.span),
                        repeat: now.draft.repeat.clone(),
                        ..with_texts(&before, typed, shown)
                    },
                    None => EventDraft {
                        repeat: now.draft.repeat.clone(),
                        ..typed.clone()
                    },
                };
            }
            return Ok(());
        }
        // Where a change that waits has moved it to.
        let place = match draft.as_ref().filter(|_| is_waiting) {
            Some(draft) => start_day(&draft.span)?,
            None => opened,
        };
        let near = now.nearest(place)?;
        if let Some(day) = near {
            *name = occurrence_id(item, day);
        }
        let Some(near) = near.filter(|_| can_write) else {
            make_new(left, draft, schedule_replaced);
            return Ok(());
        };
        *revision = Some(current.to_string());
        let (false, Some(typed), Some(left), Some(base)) = (is_waiting, draft, left, base) else {
            return Ok(());
        };
        let before = match base.occurrence(opened)? {
            Some(before) => before,
            None => base.draft.clone(),
        };
        if base.has_same_schedule(now) {
            if let Some(shown) = now.occurrence(opened)? {
                let fitted = EventDraft {
                    calendar_id: typed.calendar_id.clone(),
                    span: typed.span.clone(),
                    repeat: typed.repeat.clone(),
                    ..with_texts(&before, typed, shown.clone())
                };
                let tried = now.with(&shown, fitted.clone());
                if matches!(tried, Ok(Some(tried)) if tried.has_same_schedule(left)) {
                    *name = occurrence_id(item, opened);
                    *typed = fitted;
                    return Ok(());
                }
            }
        }
        let edited = change.edited.as_ref().and_then(event_in).unwrap_or(base);
        *schedule_replaced = !left.has_same_times(now)
            && !(left.has_same_times(base) && left.has_same_times(edited));
        let shown = now.occurrence(near)?.ok_or(CoreError::NotFound)?;
        *typed = EventDraft {
            calendar_id: typed.calendar_id.clone(),
            repeat: now.draft.repeat.clone(),
            ..with_texts(&before, typed, shown)
        };
        Ok(())
    }
}

/// Then it can only become a new event, with the series the user left.
fn make_new(left: Option<&FakeEvent>, draft: &mut Option<EventDraft>, is_replaced: &mut bool) {
    let (Some(left), Some(draft)) = (left, draft) else {
        return;
    };
    let is_custom = left.draft.repeat == RepeatRule::Custom;
    draft.span = left.draft.span.clone();
    draft.repeat = if is_custom {
        RepeatRule::Never
    } else {
        left.draft.repeat.clone()
    };
    *is_replaced = is_custom || !left.changed.is_empty();
}

// The demo has only locally created display reminders.
fn normalize_reminders(draft: &mut EventDraft, previous: Option<Vec<ReminderRow>>) -> Result<()> {
    let mut rows = draft.reminders.take().or(previous).unwrap_or_default();
    if rows.len() > 16 {
        return Err(invalid("too many event reminders"));
    }
    for (index, row) in rows.iter_mut().enumerate() {
        let value = row
            .minutes
            .ok_or_else(|| invalid("missing reminder time"))?;
        crate::event::edit::check_reminder(&draft.span, value)?;
        row.stored_row = Some(index as i32);
    }
    draft.reminders = (!rows.is_empty()).then_some(rows);
    Ok(())
}

fn event_in(content: &Content) -> Option<&FakeEvent> {
    match content {
        Content::Event(event) => Some(event),
        _ => None,
    }
}

impl FakeEvent {
    /// With the draft of the occurrence `opened` for all of them, which has the dates of that one. So
    /// the series moves by the difference. `None` if the rule names the days.
    fn with(&self, opened: &EventDraft, draft: EventDraft) -> Result<Option<Self>> {
        let moved = days_between(start_day(&opened.span)?, start_day(&draft.span)?);
        let anchor = self.first_day()?;
        let Some((repeat, shift)) = move_rule(
            &opened.repeat,
            &draft.repeat,
            moved,
            start_day(&opened.span)?,
            anchor,
        )?
        else {
            return Ok(None);
        };
        if self.changed.keys().any(|day| shift.collides(*day)) {
            return Ok(None);
        }
        let first = add_days(anchor, shift.at(anchor))?;
        let offset = days_between(start_day(&draft.span)?, first);
        let changed = self.changed.iter();
        let event = Self {
            draft: EventDraft {
                span: move_span(&draft.span, offset)?,
                repeat,
                ..draft
            },
            changed: changed
                .map(|(day, draft)| Ok((add_days(*day, shift.at(*day))?, draft.clone())))
                .collect::<Result<_>>()?,
        };
        event.check_takes_place()?;
        Ok(Some(event))
    }

    fn has_same_times(&self, other: &Self) -> bool {
        (&self.draft.span, &self.draft.repeat) == (&other.draft.span, &other.draft.repeat)
    }

    fn has_same_schedule(&self, other: &Self) -> bool {
        let changed = |event: &Self| -> Vec<(Date, Option<EventSpan>)> {
            let changed = event.changed.iter();
            let span = |draft: &EventDraft| draft.span.clone();
            changed
                .map(|(day, draft)| (*day, draft.as_ref().map(span)))
                .collect()
        };
        self.has_same_times(other) && changed(self) == changed(other)
    }

    /// The occurrence nearest to `day` that was not changed on its own. If all were, the nearest of
    /// those.
    fn nearest(&self, day: Date) -> Result<Option<Date>> {
        let distance = |found: &Date| (days_between(day, *found).abs(), *found);
        for end in [add_days(day, MANY_DAYS)?, LAST_DAY] {
            let days = self.rule_days(end)?.into_iter();
            let unchanged = days.filter(|day| !self.changed.contains_key(day));
            if let Some(day) = unchanged.min_by_key(distance) {
                return Ok(Some(day));
            }
        }
        let changed = self.changed.iter().filter(|(_, draft)| draft.is_some());
        Ok(changed.map(|(day, _)| *day).min_by_key(distance))
    }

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
        let deleted = |day: &Date| matches!(self.changed.get(day), Some(None));
        for end in [add_days(self.first_day()?, MANY_DAYS)?, LAST_DAY] {
            if !self.rule_days(end)?.iter().all(deleted) {
                return Ok(());
            }
        }
        Err(invalid("the event never takes place"))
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

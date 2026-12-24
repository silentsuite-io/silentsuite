//! Made-up data for building and testing the apps. Nothing here is part of the real core: its
//! repeat rules cover only what `RepeatRule::Every` can say.

use std::collections::BTreeMap;
use std::time::SystemTime;

use jiff::civil::{Date, DateTime};
use jiff::tz::TimeZone;
use jiff::Span;

use crate::types::*;
use crate::Result;

/// The most days one call can ask for: a year and the days around it in a grid.
const MAX_DAYS: i32 = 400;
const ZONE: &str = "Europe/Berlin";

pub(crate) struct FakeAccount {
    pub(crate) session: SessionState,
    pub(crate) sync: SyncStatus,
    today: Date,
    signing_in: Option<SessionState>,
    calendars: Vec<Calendar>,
    events: BTreeMap<u32, FakeEvent>,
    unconfirmed: BTreeMap<String, Pending>,
    next_id: u32,
}

#[derive(Clone)]
struct FakeEvent {
    revision: u32,
    /// The first occurrence.
    draft: EventDraft,
    /// Occurrences changed on their own, by the day the rule puts them on; `None` was deleted.
    changed: BTreeMap<Date, Option<EventDraft>>,
}

/// The event as it will be once the write is confirmed; `None` deletes it.
type Pending = (u32, Option<FakeEvent>);

impl FakeAccount {
    pub(crate) fn new(today: CivilDate) -> Result<Self> {
        let mut account = Self {
            session: signed_in("demo@example.com", "https://sync.example.com", false),
            sync: SyncStatus {
                phase: SyncPhase::Idle,
                last_synced: None,
                waiting_changes: 0,
            },
            today: date(today)?,
            signing_in: None,
            calendars: Vec::new(),
            events: BTreeMap::new(),
            unconfirmed: BTreeMap::new(),
            next_id: 1,
        };
        account.fill()?;
        Ok(account)
    }

    pub(crate) fn sign_in(
        &mut self,
        server: ServerChoice,
        username: String,
        password: &str,
    ) -> Result<SignInStep> {
        self.signing_in = None;
        if matches!(self.session, SessionState::SignedIn { .. }) {
            return Err(invalid("sign out first"));
        }
        let session = match server {
            ServerChoice::Hosted => signed_in(&username, "https://sync.example.com", true),
            ServerChoice::SelfHosted { url } => {
                let host = url.strip_prefix("https://").unwrap_or_default();
                if host.is_empty() {
                    return Err(CoreError::InvalidServer {
                        detail: "the address must start with https://".to_owned(),
                    });
                }
                signed_in(&username, url.trim_end_matches('/'), false)
            }
        };
        if username.is_empty() || password.is_empty() || password == "wrong" {
            return Err(CoreError::WrongCredentials);
        }
        if username == "two-factor" {
            self.signing_in = Some(session);
            return Ok(SignInStep::TwoFactorNeeded);
        }
        self.open(session)?;
        Ok(SignInStep::Done)
    }

    pub(crate) fn confirm_two_factor(&mut self, _: TwoFactorMethod, code: &str) -> Result<()> {
        let session = self.signing_in.clone().ok_or(CoreError::NoSignInWaiting)?;
        if code != "123456" {
            return Err(CoreError::WrongTwoFactorCode);
        }
        self.signing_in = None;
        self.open(session)
    }

    pub(crate) fn sign_out(&mut self, discard_waiting_changes: bool) -> Result<()> {
        if self.sync.waiting_changes > 0 && !discard_waiting_changes {
            return Err(CoreError::WaitingChanges {
                count: self.sync.waiting_changes,
            });
        }
        self.session = SessionState::SignedOut;
        self.signing_in = None;
        self.calendars.clear();
        self.events.clear();
        self.unconfirmed.clear();
        self.sync = SyncStatus {
            phase: SyncPhase::Idle,
            last_synced: None,
            waiting_changes: 0,
        };
        Ok(())
    }

    pub(crate) fn require_session(&self) -> Result<()> {
        match self.session {
            SessionState::SignedIn { .. } => Ok(()),
            SessionState::Ended { .. } => Err(CoreError::SessionEnded),
            SessionState::SignedOut => Err(CoreError::NotSignedIn),
        }
    }

    pub(crate) fn calendars(&self) -> Result<Vec<Calendar>> {
        self.require_session()?;
        Ok(self.calendars.clone())
    }

    pub(crate) fn days(
        &self,
        first_day: CivilDate,
        day_count: i32,
        display_zone: &str,
    ) -> Result<Vec<DayEvents>> {
        self.require_session()?;
        if !(1..=MAX_DAYS).contains(&day_count) {
            return Err(invalid("day_count is out of range"));
        }
        let zone = time_zone(display_zone)?;
        let first = date(first_day)?;
        let last = add_days(first, i64::from(day_count) - 1)?;

        let mut shown = Vec::new();
        for (id, event) in &self.events {
            // A day of margin on both sides, because the event's zone can be a day off.
            for (day, draft) in event.occurrences(add_days(first, -1)?, add_days(last, 1)?)? {
                let span = in_zone(&draft.span, display_zone, &zone)?;
                shown.push(Occurrence {
                    id: occurrence_id(*id, day),
                    revision: event.revision.to_string(),
                    calendar_id: draft.calendar_id,
                    title: draft.title,
                    location: draft.location,
                    span,
                    repeats: event.draft.repeat != RepeatRule::Never,
                });
            }
        }
        shown.sort_by_key(|occurrence| (sort_key(&occurrence.span), occurrence.title.clone()));

        (0..i64::from(day_count))
            .map(|offset| {
                let day = civil(add_days(first, offset)?);
                Ok(DayEvents {
                    date: day,
                    occurrences: shown
                        .iter()
                        .filter(|occurrence| covers(&occurrence.span, day))
                        .cloned()
                        .collect(),
                })
            })
            .collect()
    }

    pub(crate) fn event_details(&self, occurrence_id: &str) -> Result<EventDetails> {
        self.require_session()?;
        let (id, day) = self.find(occurrence_id)?;
        let event = &self.events[&id];
        let draft = event.occurrence(day)?.ok_or(CoreError::NotFound)?;
        Ok(EventDetails {
            occurrence_id: occurrence_id.to_owned(),
            revision: event.revision.to_string(),
            repeats: event.draft.repeat != RepeatRule::Never,
            can_write: self.calendar(&draft.calendar_id)?.can_write,
            draft,
        })
    }

    pub(crate) fn create_event(&mut self, draft: EventDraft) -> Result<SaveResult> {
        self.check_writable(&draft.calendar_id)?;
        check(&draft)?;
        if draft.repeat == RepeatRule::Custom {
            return Err(invalid("a new event cannot have a custom repeat rule"));
        }
        let id = self.next_id;
        self.next_id += 1;
        let title = draft.title.clone();
        let event = FakeEvent {
            revision: 1,
            draft,
            changed: BTreeMap::new(),
        };
        Ok(self.write(&title, (id, Some(event))))
    }

    pub(crate) fn update_event(
        &mut self,
        occurrence_id: &str,
        revision: &str,
        draft: EventDraft,
        scope: EditScope,
    ) -> Result<SaveResult> {
        let (id, day) = self.find_writable(occurrence_id)?;
        self.check_writable(&draft.calendar_id)?;
        check(&draft)?;
        let mut event = self.events[&id].clone();
        if event.revision.to_string() != revision {
            return Ok(SaveResult::Conflict);
        }
        let opened = event.occurrence(day)?.ok_or(CoreError::NotFound)?;
        let title = draft.title.clone();
        let repeats = event.draft.repeat != RepeatRule::Never;
        if repeats && scope == EditScope::ThisOccurrence {
            if draft.repeat != opened.repeat || draft.calendar_id != opened.calendar_id {
                return Err(invalid(
                    "one occurrence cannot change its calendar or repeat rule",
                ));
            }
            event.changed.insert(day, Some(draft));
        } else {
            // The draft has the opened occurrence's dates, so the series moves by the difference.
            let moved = days_between(start_day(&opened.span)?, start_day(&draft.span)?);
            let first = add_days(start_day(&event.draft.span)?, moved)?;
            let offset = days_between(start_day(&draft.span)?, first);
            event.draft = EventDraft {
                span: move_span(&draft.span, offset)?,
                ..draft
            };
            event.changed = event
                .changed
                .into_iter()
                .map(|(day, draft)| Ok((add_days(day, moved)?, draft)))
                .collect::<Result<_>>()?;
        }
        event.revision += 1;
        Ok(self.write(&title, (id, Some(event))))
    }

    pub(crate) fn delete_event(
        &mut self,
        occurrence_id: &str,
        revision: &str,
        scope: EditScope,
    ) -> Result<SaveResult> {
        let (id, day) = self.find_writable(occurrence_id)?;
        let mut event = self.events[&id].clone();
        if event.revision.to_string() != revision {
            return Ok(SaveResult::Conflict);
        }
        let repeats = event.draft.repeat != RepeatRule::Never;
        let left = if repeats && scope == EditScope::ThisOccurrence {
            event.changed.insert(day, None);
            event.revision += 1;
            Some(event)
        } else {
            None
        };
        Ok(self.write("", (id, left)))
    }

    pub(crate) fn retry_save(&mut self, save_id: &str) -> Result<SaveResult> {
        self.require_session()?;
        let pending = self
            .unconfirmed
            .remove(save_id)
            .ok_or(CoreError::NotFound)?;
        self.sync.waiting_changes -= 1;
        self.store(pending);
        Ok(SaveResult::Saved)
    }

    pub(crate) fn unconfirmed_saves(&self) -> Vec<UnconfirmedSave> {
        let title = |(id, event): &Pending| {
            let event = event.as_ref().or_else(|| self.events.get(id));
            event.map_or_else(String::new, |event| event.draft.title.clone())
        };
        self.unconfirmed
            .iter()
            .map(|(save_id, pending)| UnconfirmedSave {
                save_id: save_id.clone(),
                title: title(pending),
            })
            .collect()
    }

    fn open(&mut self, session: SessionState) -> Result<()> {
        self.session = session;
        self.fill()
    }

    fn write(&mut self, title: &str, pending: Pending) -> SaveResult {
        match title {
            "conflict" => SaveResult::Conflict,
            "refused" => SaveResult::Refused {
                detail: "refused by the fake".to_owned(),
            },
            "unconfirmed" => {
                let save_id = format!("save-{}", self.next_id);
                self.next_id += 1;
                self.unconfirmed.insert(save_id.clone(), pending);
                self.sync.waiting_changes += 1;
                SaveResult::Unconfirmed { save_id }
            }
            _ => {
                self.store(pending);
                SaveResult::Saved
            }
        }
    }

    fn store(&mut self, (id, event): Pending) {
        match event {
            Some(event) => self.events.insert(id, event),
            None => self.events.remove(&id),
        };
    }

    fn calendar(&self, id: &str) -> Result<&Calendar> {
        self.calendars
            .iter()
            .find(|calendar| calendar.id == id)
            .ok_or(CoreError::NotFound)
    }

    fn check_writable(&self, calendar_id: &str) -> Result<()> {
        self.require_session()?;
        if self.calendar(calendar_id)?.can_write {
            Ok(())
        } else {
            Err(CoreError::ReadOnly)
        }
    }

    fn find(&self, occurrence_id: &str) -> Result<(u32, Date)> {
        let (id, day) = occurrence_id.split_once('/').ok_or(CoreError::NotFound)?;
        let id = id.parse().map_err(|_| CoreError::NotFound)?;
        let day = day.parse().map_err(|_| CoreError::NotFound)?;
        if self.events.contains_key(&id) {
            Ok((id, day))
        } else {
            Err(CoreError::NotFound)
        }
    }

    fn find_writable(&self, occurrence_id: &str) -> Result<(u32, Date)> {
        self.require_session()?;
        let (id, day) = self.find(occurrence_id)?;
        self.check_writable(&self.events[&id].draft.calendar_id)?;
        Ok((id, day))
    }

    fn fill(&mut self) -> Result<()> {
        self.calendars = [
            ("personal", "Personal", "#10B981", true),
            ("work", "Work", "#3B82F6", true),
            ("family", "Familie", "#F59E0B", true),
            ("holidays", "Team holidays", "#8B5CF6", false),
        ]
        .map(|(id, name, color, can_write)| Calendar {
            id: id.to_owned(),
            name: name.to_owned(),
            color: color.to_owned(),
            can_write,
        })
        .to_vec();
        self.events.clear();
        self.sync.last_synced = Some(SystemTime::now());

        let month = self.today.first_of_month();
        let monday = add_days(month, -i64::from(month.weekday().to_monday_zero_offset()))?;
        let every = |frequency, interval, weekdays: &[Weekday], ends| RepeatRule::Every {
            frequency,
            interval,
            weekdays: weekdays.to_vec(),
            ends,
        };
        let forever = RepeatEnd::Forever;
        let once = RepeatRule::Never;

        let samples = [
            sample(
                "work",
                "Stand-up",
                "",
                timed(monday, (9, 30), (9, 45)),
                every(
                    RepeatFrequency::Weekly,
                    1,
                    &[Weekday::Monday, Weekday::Wednesday, Weekday::Friday],
                    forever,
                ),
            ),
            sample(
                "work",
                "Planning",
                "Room 2",
                timed(add_days(monday, 8)?, (14, 0), (15, 30)),
                every(RepeatFrequency::Weekly, 2, &[], forever),
            ),
            sample(
                "personal",
                "Zahnarzt Müller",
                "Hauptstraße 12",
                timed(add_days(monday, 10)?, (11, 15), (12, 0)),
                once.clone(),
            ),
            sample(
                "personal",
                "日本語レッスン",
                "",
                timed(add_days(monday, 3)?, (18, 0), (19, 0)),
                every(
                    RepeatFrequency::Weekly,
                    1,
                    &[],
                    RepeatEnd::AfterCount { count: 6 },
                ),
            ),
            sample(
                "personal",
                "Late train",
                "",
                EventSpan::Timed {
                    start: clock(add_days(monday, 18)?, (22, 40)),
                    end: clock(add_days(monday, 19)?, (1, 10)),
                    zone: Some(ZONE.to_owned()),
                },
                once.clone(),
            ),
            sample(
                "family",
                "🎂 Zoë",
                "",
                all_day(add_days(monday, 16)?, 1)?,
                every(RepeatFrequency::Yearly, 1, &[], forever),
            ),
            sample(
                "family",
                "Lisbon",
                "",
                all_day(add_days(monday, 18)?, 5)?,
                once.clone(),
            ),
            sample(
                "holidays",
                "Office closed",
                "",
                all_day(add_days(monday, 25)?, 2)?,
                once,
            ),
        ];
        for draft in samples {
            self.events.insert(
                self.next_id,
                FakeEvent {
                    revision: 1,
                    draft,
                    changed: BTreeMap::new(),
                },
            );
            self.next_id += 1;
        }
        Ok(())
    }
}

impl FakeEvent {
    /// The occurrence the rule puts on `day`, with its own changes.
    fn occurrence(&self, day: Date) -> Result<Option<EventDraft>> {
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
        let mut days = Vec::new();
        if last < start {
            return Ok(days);
        }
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
                if day >= start {
                    days.push(day);
                }
            }
        }
        Ok(days)
    }
}

fn signed_in(username: &str, server_url: &str, hosted: bool) -> SessionState {
    SessionState::SignedIn {
        username: username.to_owned(),
        server_url: server_url.to_owned(),
        hosted,
        access: AccountAccess::ReadWrite,
    }
}

fn sample(
    calendar_id: &str,
    title: &str,
    location: &str,
    span: EventSpan,
    repeat: RepeatRule,
) -> EventDraft {
    EventDraft {
        calendar_id: calendar_id.to_owned(),
        title: title.to_owned(),
        location: location.to_owned(),
        description: String::new(),
        span,
        repeat,
    }
}

fn timed(day: Date, start: (i32, i32), end: (i32, i32)) -> EventSpan {
    EventSpan::Timed {
        start: clock(day, start),
        end: clock(day, end),
        zone: Some(ZONE.to_owned()),
    }
}

fn clock(day: Date, (hour, minute): (i32, i32)) -> CivilDateTime {
    CivilDateTime {
        date: civil(day),
        hour,
        minute,
        second: 0,
    }
}

fn all_day(first: Date, days: i64) -> Result<EventSpan> {
    Ok(EventSpan::AllDay {
        first_day: civil(first),
        last_day: civil(add_days(first, days - 1)?),
    })
}

fn occurrence_id(event: u32, day: Date) -> String {
    format!("{event}/{day}")
}

fn check(draft: &EventDraft) -> Result<()> {
    match &draft.span {
        EventSpan::AllDay {
            first_day,
            last_day,
        } => {
            if date(*last_day)? < date(*first_day)? {
                return Err(invalid("the event ends before it starts"));
            }
        }
        EventSpan::Timed { start, end, zone } => {
            let (start, end) = (date_time(*start)?, date_time(*end)?);
            if let Some(zone) = zone {
                time_zone(zone)?;
            }
            if end < start {
                return Err(invalid("the event ends before it starts"));
            }
        }
    }
    if let RepeatRule::Every { interval, ends, .. } = &draft.repeat {
        if !(1..=999).contains(interval) {
            return Err(invalid("the repeat interval must be 1 to 999"));
        }
        match ends {
            RepeatEnd::AfterCount { count } if *count < 1 => {
                return Err(invalid("the repeat count must be at least 1"));
            }
            RepeatEnd::OnDate { last_day } => {
                date(*last_day)?;
            }
            _ => {}
        }
    }
    Ok(())
}

fn in_zone(span: &EventSpan, name: &str, display: &TimeZone) -> Result<EventSpan> {
    let EventSpan::Timed { start, end, zone } = span else {
        return Ok(span.clone());
    };
    let shown = |clock: CivilDateTime| -> Result<CivilDateTime> {
        let Some(zone) = zone else {
            return Ok(clock);
        };
        let instant = time_zone(zone)?
            .to_zoned_datetime(date_time(clock)?)
            .map_err(|_| invalid("the date is out of range"))?;
        Ok(civil_time(
            instant.with_time_zone(display.clone()).datetime(),
        ))
    };
    Ok(EventSpan::Timed {
        start: shown(*start)?,
        end: shown(*end)?,
        zone: Some(name.to_owned()),
    })
}

fn covers(span: &EventSpan, day: CivilDate) -> bool {
    match span {
        EventSpan::AllDay {
            first_day,
            last_day,
        } => (*first_day..=*last_day).contains(&day),
        EventSpan::Timed { start, end, .. } => {
            let midnight = CivilDateTime {
                date: day,
                hour: 0,
                minute: 0,
                second: 0,
            };
            start.date == day || (start.date < day && *end > midnight)
        }
    }
}

fn sort_key(span: &EventSpan) -> (bool, CivilDateTime) {
    match span {
        EventSpan::AllDay { first_day, .. } => (
            false,
            CivilDateTime {
                date: *first_day,
                hour: 0,
                minute: 0,
                second: 0,
            },
        ),
        EventSpan::Timed { start, .. } => (true, *start),
    }
}

fn start_day(span: &EventSpan) -> Result<Date> {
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

fn move_span(span: &EventSpan, days: i64) -> Result<EventSpan> {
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

fn days_between(from: Date, to: Date) -> i64 {
    to.duration_since(from).as_hours() / 24
}

fn add_days(day: Date, days: i64) -> Result<Date> {
    Span::new()
        .try_days(days)
        .and_then(|span| day.checked_add(span))
        .map_err(|_| invalid("the date is out of range"))
}

fn date(value: CivilDate) -> Result<Date> {
    let day = || {
        Date::new(
            value.year.try_into().ok()?,
            value.month.try_into().ok()?,
            value.day.try_into().ok()?,
        )
        .ok()
    };
    day().ok_or_else(|| invalid("not a date"))
}

fn date_time(value: CivilDateTime) -> Result<DateTime> {
    let part = |number: i32| i8::try_from(number).map_err(|_| invalid("not a time"));
    let day = date(value.date)?;
    DateTime::new(
        day.year(),
        day.month(),
        day.day(),
        part(value.hour)?,
        part(value.minute)?,
        part(value.second)?,
        0,
    )
    .map_err(|_| invalid("not a time"))
}

fn civil(day: Date) -> CivilDate {
    CivilDate {
        year: day.year().into(),
        month: day.month().into(),
        day: day.day().into(),
    }
}

fn civil_time(time: DateTime) -> CivilDateTime {
    CivilDateTime {
        date: civil(time.date()),
        hour: time.hour().into(),
        minute: time.minute().into(),
        second: time.second().into(),
    }
}

fn time_zone(name: &str) -> Result<TimeZone> {
    TimeZone::get(name).map_err(|_| invalid("unknown time zone"))
}

fn invalid(detail: &str) -> CoreError {
    CoreError::InvalidInput {
        detail: detail.to_owned(),
    }
}

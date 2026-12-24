//! Made-up data for building and testing the apps. Nothing here is part of the real core: its
//! repeat rules cover only what `RepeatRule::Every` can say.

use std::collections::BTreeMap;
use std::time::{Duration, Instant, SystemTime};

use jiff::civil::Date;
use jiff::tz::TimeZone;
use jiff::Span;

use crate::days::*;
use crate::types::*;
use crate::Result;

const ZONE: &str = "Europe/Berlin";
/// Long enough to see the app before and after.
const FOUND_AFTER: Duration = Duration::from_secs(5);
const CHANGED_AFTER: Duration = Duration::from_secs(2);

pub(crate) struct FakeAccount {
    pub(crate) session: SessionState,
    pub(crate) sync: SyncStatus,
    today: Date,
    signing_in: Option<SessionState>,
    calendars: Vec<Calendar>,
    events: BTreeMap<u32, FakeEvent>,
    unconfirmed: BTreeMap<String, (Pending, WaitingChange)>,
    later: Vec<(Instant, Later)>,
    next_id: u32,
}

/// What a sync brings some time after a save.
#[derive(PartialEq, Eq)]
enum Later {
    /// The change without an answer was saved after all.
    Found(String),
    /// Someone else has changed the event.
    Changed(u32),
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
                copy_state: OfflineCopy::Kept,
            },
            today: date(today)?,
            signing_in: None,
            calendars: Vec::new(),
            events: BTreeMap::new(),
            unconfirmed: BTreeMap::new(),
            later: Vec::new(),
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
        self.later.clear();
        self.sync = SyncStatus {
            phase: SyncPhase::Idle,
            last_synced: None,
            waiting_changes: 0,
            copy_state: OfflineCopy::Kept,
        };
        Ok(())
    }

    /// When a sync brings something. None does before the user is signed in again.
    pub(crate) fn due(&self) -> Option<Instant> {
        self.require_session().ok()?;
        self.later.iter().map(|(at, _)| *at).min()
    }

    pub(crate) fn step(&mut self) -> &'static [CoreChange] {
        let now = Instant::now();
        let Some(index) = self.later.iter().position(|(at, _)| *at <= now) else {
            return &[];
        };
        match self.later.swap_remove(index).1 {
            Later::Found(change_id) => {
                let Some((pending, _)) = self.unconfirmed.remove(&change_id) else {
                    return &[];
                };
                self.store(pending);
                self.sync.waiting_changes -= 1;
                self.sync.last_synced = Some(SystemTime::now());
                crate::EVENT_CHANGES
            }
            Later::Changed(id) => {
                let Some(event) = self.events.get_mut(&id) else {
                    return &[];
                };
                event.revision += 1;
                let changed = event.changed.values_mut().flatten();
                for draft in changed.chain([&mut event.draft]) {
                    draft.location = "Changed elsewhere".to_owned();
                }
                &[CoreChange::Events]
            }
        }
    }

    /// What is on this device can still be read after the session has ended.
    fn require_account(&self) -> Result<()> {
        match self.session {
            SessionState::Opening | SessionState::SignedOut => Err(CoreError::NotSignedIn),
            _ => Ok(()),
        }
    }

    pub(crate) fn require_session(&self) -> Result<()> {
        match self.session {
            SessionState::SignedIn { .. } => Ok(()),
            SessionState::Ended { .. } => Err(CoreError::SessionEnded),
            _ => Err(CoreError::NotSignedIn),
        }
    }

    pub(crate) fn calendars(&self) -> Result<Vec<Calendar>> {
        self.require_account()?;
        let mut calendars = self.calendars.clone();
        for calendar in &mut calendars {
            calendar.can_write = self.can_write(calendar);
        }
        Ok(calendars)
    }

    pub(crate) fn days(
        &self,
        first_day: CivilDate,
        day_count: i32,
        display_zone: &str,
    ) -> Result<Vec<DayEvents>> {
        self.require_account()?;
        let zone = time_zone(display_zone)?;
        let (first, last) = range(first_day, day_count)?;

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
                    waiting: false,
                });
            }
        }
        arrange(first, day_count, shown)
    }

    pub(crate) fn event_details(&self, occurrence_id: &str) -> Result<EventDetails> {
        self.require_account()?;
        let (id, day) = self.find(occurrence_id)?;
        let event = &self.events[&id];
        let draft = event.occurrence(day)?.ok_or(CoreError::NotFound)?;
        Ok(EventDetails {
            occurrence_id: occurrence_id.to_owned(),
            revision: event.revision.to_string(),
            repeats: event.draft.repeat != RepeatRule::Never,
            can_write: self.can_write(self.calendar(&draft.calendar_id)?),
            draft,
        })
    }

    pub(crate) fn create_event(
        &mut self,
        draft: EventDraft,
        _: Option<&str>,
    ) -> Result<SaveResult> {
        self.check_writable(&draft.calendar_id)?;
        check(&draft)?;
        if draft.repeat == RepeatRule::Custom {
            return Err(invalid("a new event cannot have a custom repeat rule"));
        }
        let id = self.next_id;
        self.next_id += 1;
        let change = shown(None, EditScope::AllOccurrences, Some(draft.clone()), "");
        let event = FakeEvent {
            revision: 1,
            draft,
            changed: BTreeMap::new(),
        };
        event.check_takes_place()?;
        self.write(change, (id, Some(event)))
    }

    pub(crate) fn update_event(
        &mut self,
        occurrence_id: &str,
        revision: &str,
        draft: EventDraft,
        scope: EditScope,
        _: Option<&str>,
    ) -> Result<SaveResult> {
        let (id, day) = self.find_writable(occurrence_id)?;
        self.check_writable(&draft.calendar_id)?;
        check(&draft)?;
        let mut event = self.events[&id].clone();
        if event.revision.to_string() != revision {
            return Ok(SaveResult::Conflict);
        }
        let opened = event.occurrence(day)?.ok_or(CoreError::NotFound)?;
        let change = shown(Some(occurrence_id), scope, Some(draft.clone()), "");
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
            let Some(repeat) = move_rule(&opened.repeat, &draft.repeat, moved)? else {
                return Ok(SaveResult::Refused {
                    reason: RefusalReason::RepeatDaysFixed,
                    detail: String::new(),
                });
            };
            let first = add_days(start_day(&event.draft.span)?, moved)?;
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
        event.revision += 1;
        self.write(change, (id, Some(event)))
    }

    pub(crate) fn delete_event(
        &mut self,
        occurrence_id: &str,
        revision: &str,
        scope: EditScope,
        _: Option<&str>,
    ) -> Result<SaveResult> {
        let (id, day) = self.find_writable(occurrence_id)?;
        let mut event = self.events[&id].clone();
        if event.revision.to_string() != revision {
            return Ok(SaveResult::Conflict);
        }
        let change = shown(Some(occurrence_id), scope, None, &event.draft.title);
        let repeats = event.draft.repeat != RepeatRule::Never;
        let left = if repeats && scope == EditScope::ThisOccurrence {
            event.changed.insert(day, None);
            event.revision += 1;
            Some(event)
        } else {
            None
        };
        self.write(change, (id, left))
    }

    pub(crate) fn retry_change(&mut self, change_id: &str) -> Result<SaveResult> {
        self.require_account()?;
        let (pending, change) = self.unconfirmed.get(change_id).ok_or(CoreError::NotFound)?;
        self.require_access()?;
        if change.title == "unconfirmed conflict" {
            return Ok(SaveResult::Conflict);
        }
        let pending = pending.clone();
        self.discard_change(change_id)?;
        self.store(pending);
        Ok(SaveResult::Saved)
    }

    pub(crate) fn discard_change(&mut self, change_id: &str) -> Result<()> {
        self.unconfirmed
            .remove(change_id)
            .ok_or(CoreError::NotFound)?;
        self.sync.waiting_changes -= 1;
        Ok(())
    }

    pub(crate) fn waiting_changes(&self) -> Result<Vec<WaitingChange>> {
        let shown = self.unconfirmed.values().map(|(_, shown)| shown.clone());
        Ok(shown.collect())
    }

    /// In the order of the real core. The state stays as it was if this fails.
    fn open(&mut self, mut session: SessionState) -> Result<()> {
        // After the session ended, the same user signs in again and goes on.
        let goes_on = owner(&self.session) == owner(&session);
        if !goes_on && self.sync.waiting_changes > 0 {
            return Err(CoreError::WaitingChanges {
                count: self.sync.waiting_changes,
            });
        }
        if let SessionState::SignedIn {
            username,
            hosted: true,
            access,
            ..
        } = &mut session
        {
            match username.as_str() {
                "no-access" => return Err(CoreError::NoHostedAccess),
                "read-only" => *access = AccountAccess::ReadOnly,
                "unconfirmed" => *access = AccountAccess::Unconfirmed,
                _ => {}
            }
        }
        self.session = session;
        self.sync.phase = SyncPhase::Idle;
        self.sync.last_synced = Some(SystemTime::now());
        if goes_on {
            return Ok(());
        }
        self.later.clear();
        self.fill()
    }

    fn end_session(&mut self) {
        if let SessionState::SignedIn {
            username,
            server_url,
            hosted,
            ..
        } = self.session.clone()
        {
            self.session = SessionState::Ended {
                username,
                server_url,
                hosted,
            };
            self.sync.phase = SyncPhase::Failed;
        }
    }

    fn write(&mut self, mut change: WaitingChange, pending: Pending) -> Result<SaveResult> {
        let WaitingContent::ForEvent {
            occurrence_id,
            draft,
            ..
        } = &change.content
        else {
            return Err(invalid("not an event"));
        };
        let is_known_event = occurrence_id.is_some();
        // Deleting always works.
        let title = draft.as_ref().map(|draft| draft.title.clone());
        let title = title.unwrap_or_default();
        Ok(match title.as_str() {
            "ended" => {
                self.end_session();
                return Err(CoreError::SessionEnded);
            }
            "conflict" => {
                let changed = Later::Changed(pending.0);
                let is_known = self.later.iter().any(|(_, later)| *later == changed);
                if is_known_event && !is_known {
                    self.later.push((Instant::now() + CHANGED_AFTER, changed));
                }
                SaveResult::Conflict
            }
            "refused" => SaveResult::Refused {
                reason: RefusalReason::Server,
                detail: "refused by the fake".to_owned(),
            },
            "unconfirmed" | "unconfirmed conflict" | "unconfirmed found" => {
                let change_id = format!("change-{}", self.next_id);
                self.next_id += 1;
                change.change_id.clone_from(&change_id);
                self.unconfirmed
                    .insert(change_id.clone(), (pending, change));
                self.sync.waiting_changes += 1;
                if title == "unconfirmed found" {
                    let found = Later::Found(change_id.clone());
                    self.later.push((Instant::now() + FOUND_AFTER, found));
                }
                SaveResult::Waiting { change_id }
            }
            _ => {
                self.store(pending);
                SaveResult::Saved
            }
        })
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

    fn require_access(&self) -> Result<()> {
        self.require_session()?;
        if self.has_access(AccountAccess::Unconfirmed) {
            return Err(CoreError::AccessUnconfirmed);
        }
        if self.has_access(AccountAccess::ReadOnly) {
            return Err(CoreError::ReadOnly);
        }
        Ok(())
    }

    fn can_write(&self, calendar: &Calendar) -> bool {
        self.require_access().is_ok() && calendar.can_write
    }

    fn check_writable(&self, calendar_id: &str) -> Result<()> {
        self.require_access()?;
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

    fn has_access(&self, kind: AccountAccess) -> bool {
        matches!(self.session, SessionState::SignedIn { access, .. } if access == kind)
    }

    fn find_writable(&self, occurrence_id: &str) -> Result<(u32, Date)> {
        self.require_access()?;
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

/// Tasks and contacts, for the names only.
impl FakeAccount {
    pub(crate) fn task_lists(&self) -> Result<Vec<ItemList>> {
        Err(crate::not_yet())
    }

    pub(crate) fn tasks(&self, _: CivilDate, _: &str) -> Result<Vec<TaskEntry>> {
        Err(crate::not_yet())
    }

    pub(crate) fn task_details(&self, _: &str) -> Result<TaskDetails> {
        Err(crate::not_yet())
    }

    pub(crate) fn address_books(&self) -> Result<Vec<ItemList>> {
        Err(crate::not_yet())
    }

    pub(crate) fn contacts(&self, _: &str) -> Result<Vec<ContactEntry>> {
        Err(crate::not_yet())
    }

    pub(crate) fn contact_details(&self, _: &str) -> Result<ContactDetails> {
        Err(crate::not_yet())
    }

    pub(crate) fn contact_photo(&self, _: &str) -> Result<Option<Vec<u8>>> {
        Err(crate::not_yet())
    }

    pub(crate) fn create_task(&mut self, _: TaskDraft, _: Option<&str>) -> Result<SaveResult> {
        Err(crate::not_yet())
    }

    pub(crate) fn update_task(&mut self, _: &str, _: &str, _: TaskDraft, _: Option<&str>) -> Result<SaveResult> {
        Err(crate::not_yet())
    }

    pub(crate) fn set_task_done(&mut self, _: &str, _: &str, _: bool) -> Result<SaveResult> {
        Err(crate::not_yet())
    }

    pub(crate) fn delete_task(&mut self, _: &str, _: &str, _: Option<&str>) -> Result<SaveResult> {
        Err(crate::not_yet())
    }

    pub(crate) fn create_contact(&mut self, _: ContactDraft, _: PhotoEdit, _: Option<&str>) -> Result<SaveResult> {
        Err(crate::not_yet())
    }

    pub(crate) fn update_contact(&mut self, _: &str, _: &str, _: ContactDraft, _: PhotoEdit, _: Option<&str>) -> Result<SaveResult> {
        Err(crate::not_yet())
    }

    pub(crate) fn set_contact_favorite(&mut self, _: &str, _: &str, _: bool) -> Result<SaveResult> {
        Err(crate::not_yet())
    }

    pub(crate) fn delete_contact(&mut self, _: &str, _: &str, _: Option<&str>) -> Result<SaveResult> {
        Err(crate::not_yet())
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

    /// A series that never takes place could be neither seen nor deleted.
    fn check_takes_place(&self) -> Result<()> {
        // With weekdays the first one can be 999 weeks away.
        let end = add_days(start_day(&self.draft.span)?, 7 * 1000)?;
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

/// Without a draft it is a deletion of `title`.
fn shown(
    occurrence_id: Option<&str>,
    scope: EditScope,
    draft: Option<EventDraft>,
    title: &str,
) -> WaitingChange {
    WaitingChange {
        change_id: String::new(),
        state: WaitingState::Waiting,
        stored: true,
        title: draft
            .as_ref()
            .map_or(title, |draft| draft.title.as_str())
            .to_owned(),
        content: WaitingContent::ForEvent {
            occurrence_id: occurrence_id.map(str::to_owned),
            scope,
            draft,
        },
    }
}

fn owner(session: &SessionState) -> Option<(&str, &str)> {
    match session {
        SessionState::SignedIn {
            username,
            server_url,
            ..
        }
        | SessionState::Ended {
            username,
            server_url,
            ..
        } => Some((username.as_str(), server_url.as_str())),
        _ => None,
    }
}

fn signed_in(username: &str, server_url: &str, hosted: bool) -> SessionState {
    SessionState::SignedIn {
        username: username.to_owned(),
        server_url: server_url.to_owned(),
        hosted,
        access: AccountAccess::ReadWrite,
        remembered: true,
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

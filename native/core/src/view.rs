//! What the apps read: plain values, kept apart from the Etebase objects. Reading therefore never
//! waits for the network.

use std::collections::{BTreeMap, BTreeSet};
use std::sync::{Arc, Mutex};

use jiff::tz::TimeZone;

use crate::days::{arrange, invalid, range, time_zone};
use crate::event::edit::Stamp;
use crate::event::kept::{self, Versions};
use crate::event::Event;
use crate::queue::Change;
use crate::types::*;
use crate::zones::{civil_at, wall_time_to_instant, DAY_MS};
use crate::Result;

pub(crate) type SharedView = Arc<Mutex<View>>;

/// Whether changes can be made after a start without a connection. They wait on this device. The web
/// app only shows its offline copy until the server has answered.
const EDIT_BEFORE_THE_SERVER_ANSWERS: bool = true;

/// For calendars without a color, as in the web app.
const COLORS: [&str; 8] = [
    "#10B981", "#3B82F6", "#F59E0B", "#EF4444", "#8B5CF6", "#EC4899", "#06B6D4", "#F97316",
];

pub(crate) struct View {
    pub(crate) session: SessionState,
    pub(crate) sync: SyncStatus,
    /// The changes the server does not have, oldest first. See [`View::set_waiting`].
    waiting: Vec<Change>,
    /// What those that still wait make of events, by the UIDs of the calendar and the event. `None`
    /// was deleted.
    changed: BTreeMap<(String, String), Option<StoredEvent>>,
    /// As the server has them, by their Etebase UID.
    pub(crate) calendars: BTreeMap<String, CalendarView>,
    /// Calendars with changes that are not here yet. `None` before the first list of calendars.
    pub(crate) behind: Option<BTreeSet<String>>,
    /// Too much time has passed since the hosted service has confirmed the account. Nothing of it is
    /// shown until it does.
    pub(crate) is_locked: bool,
    /// The app was started, and the server has not answered yet. All this is from the disk.
    pub(crate) is_from_disk: bool,
}

#[derive(Default)]
pub(crate) struct CalendarView {
    pub(crate) name: String,
    /// As stored, which can be anything.
    pub(crate) color: String,
    /// What this user may do in it, whatever the account may do.
    pub(crate) can_write: bool,
    /// By their Etebase UID.
    pub(crate) events: BTreeMap<String, StoredEvent>,
}

pub(crate) struct StoredEvent {
    revision: String,
    content: String,
    event: Event,
}

impl StoredEvent {
    /// `None` for content that is not an event.
    pub(crate) fn read(revision: String, content: String) -> Option<Self> {
        Some(Self {
            event: Event::read(&content)?,
            revision,
            content,
        })
    }
}

impl Default for View {
    fn default() -> Self {
        Self {
            session: SessionState::SignedOut,
            sync: SyncStatus {
                phase: SyncPhase::Idle,
                last_synced: None,
                waiting_changes: 0,
                copy_state: OfflineCopy::NotKept,
            },
            waiting: Vec::new(),
            changed: BTreeMap::new(),
            calendars: BTreeMap::new(),
            behind: None,
            is_locked: false,
            is_from_disk: false,
        }
    }
}

impl View {
    /// Before anything of the account is read.
    pub(crate) fn of(session: SessionState) -> Self {
        Self {
            session,
            ..Self::default()
        }
    }

    /// What is on this device can still be read after the session has ended.
    fn require_account(&self) -> Result<()> {
        match self.session {
            SessionState::Opening | SessionState::SignedOut => Err(CoreError::NotSignedIn),
            _ => Ok(()),
        }
    }

    fn can_write(&self, calendar: &CalendarView) -> bool {
        self.require_access().is_ok() && calendar.can_write
    }

    pub(crate) fn require_access(&self) -> Result<()> {
        match self.session {
            SessionState::Opening | SessionState::SignedOut => Err(CoreError::NotSignedIn),
            SessionState::Ended { .. } => Err(CoreError::SessionEnded),
            SessionState::SignedIn { access, .. } => match access {
                _ if self.is_locked || (self.is_from_disk && !EDIT_BEFORE_THE_SERVER_ANSWERS) => {
                    Err(CoreError::AccessUnconfirmed)
                }
                AccountAccess::ReadWrite => Ok(()),
                AccountAccess::ReadOnly => Err(CoreError::ReadOnly),
                AccountAccess::Unconfirmed => Err(CoreError::AccessUnconfirmed),
            },
        }
    }

    /// Every change of an event asks this first. What the buttons show is not relied on.
    pub(crate) fn require_writable(&self, calendar_id: &str) -> Result<()> {
        self.require_access()?;
        match self.calendars.get(calendar_id) {
            Some(calendar) if calendar.can_write => Ok(()),
            Some(_) => Err(CoreError::ReadOnly),
            None => Err(self.absent(calendar_id)),
        }
    }

    /// The error for a calendar or an event that is not here. Apps take `NotFound` as deleted, so
    /// they must not get it for something that was only not read yet.
    pub(crate) fn absent(&self, calendar_id: &str) -> CoreError {
        match &self.behind {
            Some(behind) if !behind.contains(calendar_id) => CoreError::NotFound,
            _ => CoreError::ServerUnreachable {
                detail: "the calendars were not read yet".to_owned(),
            },
        }
    }

    /// By name.
    pub(crate) fn calendars(&self) -> Result<Vec<Calendar>> {
        self.require_account()?;
        if self.is_locked {
            return Ok(Vec::new());
        }
        let colors: BTreeMap<&String, Option<String>> = self
            .calendars
            .iter()
            .map(|(id, calendar)| (id, read_color(&calendar.color)))
            .collect();
        let used: BTreeSet<&str> = colors.values().flatten().map(String::as_str).collect();
        let unused = COLORS.iter().filter(|color| !used.contains(**color));
        let mut next = unused.chain(COLORS.iter().cycle());
        let mut calendars: Vec<Calendar> = self
            .calendars
            .iter()
            .map(|(id, calendar)| Calendar {
                id: id.clone(),
                name: if calendar.name.is_empty() {
                    "Calendar".to_owned()
                } else {
                    calendar.name.clone()
                },
                color: colors[id].clone().unwrap_or_else(|| {
                    let color = next.next().expect("it goes on forever");
                    (*color).to_owned()
                }),
                can_write: self.can_write(calendar),
            })
            .collect();
        calendars.sort_by_key(|calendar| calendar.name.to_lowercase());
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
        let (first, _) = range(first_day, day_count)?;
        let from = civil_at(
            first_day.year.into(),
            i64::from(first_day.month) - 1,
            first_day.day.into(),
        )
        .ok_or_else(|| invalid("the date is out of range"))?;
        let to = from + i64::from(day_count) * DAY_MS;
        let range = wall_time_to_instant(&zone, from)..wall_time_to_instant(&zone, to);

        let mut shown = Vec::new();
        for (calendar_id, calendar) in self.calendars.iter().filter(|_| !self.is_locked) {
            for (item, stored, waiting) in self.events_of(calendar_id, calendar) {
                for occurrence in stored.event.shown_in(&range, &zone) {
                    shown.push(Occurrence {
                        id: occurrence_id(calendar_id, item, occurrence.key),
                        revision: stored.revision.clone(),
                        calendar_id: calendar_id.clone(),
                        title: occurrence.title().to_owned(),
                        location: occurrence.location().to_owned(),
                        span: occurrence.span(&zone, display_zone),
                        repeats: stored.event.repeats(),
                        waiting,
                    });
                }
            }
        }
        arrange(first, day_count, shown)
    }

    /// In one step with what they make of the events.
    pub(crate) fn set_waiting(&mut self, changes: Vec<Change>) {
        self.changed.clear();
        for change in changes.iter().filter(|change| change.is_waiting()) {
            for item in &change.items {
                let content = item.text.clone();
                let made = content.and_then(|text| StoredEvent::read(change.revision(), text));
                let name = (change.calendar.clone(), item.uid.clone());
                self.changed.insert(name, made);
            }
        }
        self.waiting = changes;
    }

    /// As the user sees them, and whether a change of them still waits.
    fn events_of<'a>(
        &'a self,
        calendar_id: &'a str,
        calendar: &'a CalendarView,
    ) -> impl Iterator<Item = (&'a String, &'a StoredEvent, bool)> {
        let changed = self.changed.iter();
        let changed = changed.filter(move |((calendar, _), _)| calendar == calendar_id);
        let changed: BTreeMap<_, _> = changed.map(|((_, uid), event)| (uid, event)).collect();
        let hidden: BTreeSet<_> = changed.keys().copied().collect();
        let stored = calendar.events.iter();
        let stored = stored.filter(move |(uid, _)| !hidden.contains(uid));
        let changed = changed.into_iter();
        let changed = changed.filter_map(|(uid, event)| Some((uid, event.as_ref()?, true)));
        stored
            .map(|(uid, event)| (uid, event, false))
            .chain(changed)
    }

    /// As the user sees it.
    fn event(&self, calendar_id: &str, uid: &str) -> Result<(&CalendarView, &StoredEvent)> {
        let calendar = self.calendars.get(calendar_id);
        let calendar = calendar.ok_or_else(|| self.absent(calendar_id))?;
        let name = (calendar_id.to_owned(), uid.to_owned());
        let event = match self.changed.get(&name) {
            Some(changed) => changed.as_ref().ok_or(CoreError::NotFound)?,
            None => {
                let stored = calendar.events.get(uid);
                stored.ok_or_else(|| self.absent(calendar_id))?
            }
        };
        Ok((calendar, event))
    }

    pub(crate) fn waiting_changes(&self) -> Vec<WaitingChange> {
        let host = TimeZone::system();
        let shown = |change: &Change| WaitingChange {
            change_id: change.name(),
            state: change.state,
            stored: change.is_stored,
            title: if self.is_locked {
                String::new()
            } else {
                change.title.clone()
            },
            content: self.content_of(change, &host),
        };
        self.waiting.iter().map(shown).collect()
    }

    /// Whether the whole event that a kept change is about can still be changed. Then it must not be
    /// made a second time.
    pub(crate) fn is_still_there(&self, change_id: &str) -> Result<bool> {
        let mut changes = self.waiting.iter();
        let change = changes.find(|change| change.name() == change_id);
        let host = TimeZone::system();
        match change.map(|change| self.content_of(change, &host)) {
            Some(WaitingContent::ForEvent {
                occurrence_id: Some(id),
                scope: EditScope::AllOccurrences,
                ..
            }) => match self.event_details(&id, &host) {
                Ok(now) => Ok(now.can_write),
                Err(CoreError::NotFound) => Ok(false),
                Err(error) => Err(error),
            },
            _ => Ok(false),
        }
    }

    /// What the user typed, made to fit the event as it is shown now.
    fn content_of(&self, change: &Change, host: &TimeZone) -> WaitingContent {
        if self.is_locked || change.state == WaitingState::Unreadable {
            return WaitingContent::Unknown;
        }
        let as_typed = |id: Option<String>| WaitingContent::ForEvent {
            occurrence_id: id,
            revision: None,
            scope: change.scope,
            draft: change.draft.clone(),
            schedule_replaced: false,
        };
        let left = change.left();
        // The user has nothing to choose from any more but to make it a new event.
        let as_new = |id: Option<String>| {
            let left = left.and_then(Event::read);
            let Some((left, typed)) = left.zip(change.draft.as_ref()) else {
                return as_typed(id);
            };
            let (draft, schedule_replaced) = kept::as_new(&left, typed, host);
            WaitingContent::ForEvent {
                occurrence_id: id,
                revision: None,
                scope: change.scope,
                draft: Some(draft),
                schedule_replaced,
            }
        };
        let Some((calendar, uid, key)) = change.opened.as_deref().and_then(read_id) else {
            return if change.is_waiting() || change.edits == 0 {
                as_typed(None)
            } else {
                // It took in a later edit.
                as_new(None)
            };
        };
        let is_whole = change.scope == EditScope::AllOccurrences;
        let (shown_calendar, now) = match self.event(calendar, uid) {
            Ok(event) => event,
            Err(CoreError::NotFound) if is_whole && !change.is_waiting() => {
                return as_new(change.opened.clone());
            }
            Err(_) => return as_typed(change.opened.clone()),
        };
        let revision = Some(now.revision.clone());
        if change.is_waiting() {
            // Its ID leads to what is shown of it.
            let made = change.made_id();
            let id = made
                .as_deref()
                .and_then(read_id)
                .and_then(|(calendar, uid, key)| {
                    let (_, now) = self.event(calendar, uid).ok()?;
                    let shown = now.event.shown_near(key, host)?;
                    Some((occurrence_id(calendar, uid, shown.key), now))
                });
            return WaitingContent::ForEvent {
                revision: id.as_ref().map(|(_, now)| now.revision.clone()),
                occurrence_id: id.map(|(id, _)| id).or(change.opened.clone()),
                scope: change.scope,
                draft: change.draft.clone(),
                schedule_replaced: false,
            };
        }

        let can_write = self.can_write(shown_calendar);
        let base = change.base().and_then(Event::read);
        if !is_whole {
            let exists = now.event.occurrence(key, host).is_some();
            let draft = change.draft.as_ref().map(|typed| {
                let fitted = kept::fit_one(base.as_ref(), &now.event, key, typed, host);
                fitted.unwrap_or_else(|| typed.clone())
            });
            return WaitingContent::ForEvent {
                occurrence_id: change.opened.clone(),
                revision: revision.filter(|_| exists && can_write),
                scope: change.scope,
                draft,
                schedule_replaced: false,
            };
        }
        let near = now.event.shown_near(key, host).map(|shown| shown.key);
        let near = near.map(|key| occurrence_id(calendar, uid, key));
        if near.is_none() || !can_write {
            return as_new(near.or(change.opened.clone()));
        }
        let Some(typed) = &change.draft else {
            // A deletion only needs an occurrence that is there.
            let exists = now.event.occurrence(key, host).is_some();
            return WaitingContent::ForEvent {
                occurrence_id: change.opened.clone().filter(|_| exists).or(near),
                revision,
                scope: change.scope,
                draft: None,
                schedule_replaced: false,
            };
        };
        let stamp = Stamp {
            uid: "trial",
            now: 0,
            host,
        };
        let edited = change.edited.as_deref().and_then(Event::read);
        let fitted = base
            .zip(left.and_then(Event::read))
            .and_then(|(base, left)| {
                let versions = Versions {
                    base: &base,
                    edited: edited.as_ref().unwrap_or(&base),
                    left: &left,
                    now: &now.event,
                    content: &now.content,
                };
                kept::fit(&versions, key, typed, &stamp)
            });
        let Some(fitted) = fitted else {
            return as_new(near);
        };
        WaitingContent::ForEvent {
            occurrence_id: Some(occurrence_id(calendar, uid, fitted.key)),
            revision,
            scope: change.scope,
            draft: Some(fitted.draft),
            schedule_replaced: fitted.is_replaced,
        }
    }

    /// `device` is only for reckoning; an all-day event has the same days in every zone.
    pub(crate) fn event_details(
        &self,
        occurrence_id: &str,
        device: &TimeZone,
    ) -> Result<EventDetails> {
        self.require_account()?;
        if self.is_locked {
            return Err(CoreError::ServerUnreachable {
                detail: "the account was not confirmed for too long".to_owned(),
            });
        }
        let (calendar_id, item, key) = read_id(occurrence_id).ok_or(CoreError::NotFound)?;
        let (calendar, stored) = self.event(calendar_id, item)?;
        let occurrence = stored.event.occurrence(key, device);
        let occurrence = occurrence.ok_or_else(|| self.absent(calendar_id))?;
        Ok(EventDetails {
            occurrence_id: occurrence_id.to_owned(),
            revision: stored.revision.clone(),
            repeats: stored.event.repeats(),
            can_write: self.can_write(calendar),
            draft: occurrence.draft(calendar_id, device),
        })
    }
}

/// `#RRGGBB`. Some clients add the opacity, which is left out.
fn read_color(color: &str) -> Option<String> {
    let digits = color.strip_prefix('#')?;
    let is_color =
        matches!(digits.len(), 6 | 8) && digits.bytes().all(|digit| digit.is_ascii_hexdigit());
    is_color.then(|| format!("#{}", digits[..6].to_uppercase()))
}

/// Etebase UIDs have no slash in them.
pub(crate) fn occurrence_id(calendar: &str, item: &str, key: Option<i64>) -> String {
    match key {
        Some(key) => format!("{calendar}/{item}/{key}"),
        None => format!("{calendar}/{item}"),
    }
}

pub(crate) fn read_id(id: &str) -> Option<(&str, &str, Option<i64>)> {
    let mut parts = id.split('/');
    let (calendar, item) = (parts.next()?, parts.next()?);
    let key = match parts.next() {
        Some(key) => Some(key.parse().ok()?),
        None => None,
    };
    parts.next().is_none().then_some((calendar, item, key))
}

#[cfg(test)]
mod tests {
    use super::*;

    const BERLIN: &str = "Europe/Berlin";

    fn calendar(name: &str, color: &str, events: &[&str]) -> CalendarView {
        let stored = |lines: &&str| {
            let content = format!("BEGIN:VEVENT\nUID:1\n{lines}\nEND:VEVENT");
            StoredEvent::read("r1".to_owned(), content).unwrap()
        };
        CalendarView {
            name: name.to_owned(),
            color: color.to_owned(),
            can_write: true,
            events: events
                .iter()
                .enumerate()
                .map(|(index, lines)| (format!("item{index}"), stored(lines)))
                .collect(),
        }
    }

    fn view(access: AccountAccess, calendars: Vec<CalendarView>) -> View {
        View {
            session: SessionState::SignedIn {
                username: "ada".to_owned(),
                server_url: "https://sync.example.com".to_owned(),
                hosted: false,
                access,
                remembered: false,
            },
            calendars: calendars
                .into_iter()
                .enumerate()
                .map(|(index, calendar)| (format!("calendar{index}"), calendar))
                .collect(),
            behind: Some(BTreeSet::new()),
            ..View::default()
        }
    }

    fn june(day: i32) -> CivilDate {
        CivilDate {
            year: 2026,
            month: 6,
            day,
        }
    }

    #[test]
    fn a_calendar_without_a_color_gets_one_nobody_else_has() {
        let calendars = [
            ("Work", "#10b981ff"),
            ("home", "red"),
            ("", ""),
            ("Club", "#123456"),
        ]
        .map(|(name, color)| calendar(name, color, &[]));
        let view = view(AccountAccess::ReadWrite, calendars.into());
        let shown: Vec<_> = view
            .calendars()
            .unwrap()
            .into_iter()
            .map(|calendar| (calendar.name, calendar.color))
            .collect();
        let expected = [
            ("Calendar", "#F59E0B"),
            ("Club", "#123456"),
            ("home", "#3B82F6"),
            ("Work", "#10B981"),
        ];
        assert_eq!(shown, expected.map(|(a, b)| (a.to_owned(), b.to_owned())));
    }

    #[test]
    fn days_hold_their_events_and_the_editor_finds_them() {
        let events = [
            "SUMMARY:Lunch\nDTSTART:20260602T100000Z\nDTEND:20260602T110000Z",
            "SUMMARY:Trip\nDTSTART;VALUE=DATE:20260601\nDTEND;VALUE=DATE:20260603",
            "SUMMARY:Night\nDTSTART;TZID=Europe/Berlin:20260601T230000\n\
             DTEND;TZID=Europe/Berlin:20260602T010000\nRRULE:FREQ=WEEKLY",
        ];
        let view = view(
            AccountAccess::ReadWrite,
            vec![calendar("Home", "", &events)],
        );
        let days = view.days(june(1), 9, BERLIN).unwrap();
        let titles: Vec<Vec<&str>> = days
            .iter()
            .map(|day| day.occurrences.iter().map(|o| o.title.as_str()).collect())
            .collect();
        let empty: Vec<&str> = Vec::new();
        assert_eq!(titles[0], ["Trip", "Night"]);
        assert_eq!(titles[1], ["Trip", "Night", "Lunch"]);
        assert_eq!(titles[2], empty);
        assert_eq!(titles[7], ["Night"]);

        let second = &days[7].occurrences[0];
        let details = view.event_details(&second.id, &TimeZone::UTC).unwrap();
        assert!(details.repeats && details.can_write);
        assert_eq!(details.draft.span, second.span);
        for unknown in [
            "",
            "calendar0",
            "calendar0/item9",
            "calendar0/item2/7",
            "a/b/c/d",
        ] {
            let details = view.event_details(unknown, &TimeZone::UTC);
            assert_eq!(details, Err(CoreError::NotFound), "{unknown}");
        }
    }

    #[test]
    fn an_event_is_only_missing_once_its_calendar_was_read() {
        let lunch = ["SUMMARY:Lunch\nDTSTART:20260602T100000Z\nDTEND:20260602T110000Z"];
        let calendars = vec![calendar("Home", "", &lunch), calendar("Work", "", &[])];
        let mut view = view(AccountAccess::ReadWrite, calendars);
        let unknown = ["calendar0/item9", "calendar1/item0", "calendar9/item0"];
        let is_missing = |view: &View, id: &str| match view.event_details(id, &TimeZone::UTC) {
            Err(CoreError::NotFound) => true,
            Err(CoreError::ServerUnreachable { .. }) => false,
            other => panic!("{other:?}"),
        };
        let missing = |view: &View| unknown.map(|id| is_missing(view, id));

        view.behind = None;
        assert_eq!(missing(&view), [false; 3]);
        // What is here already can be opened.
        view.behind = Some(["calendar0".to_owned()].into());
        let known = view.event_details("calendar0/item0", &TimeZone::UTC);
        assert!(known.is_ok());
        assert_eq!(missing(&view), [false, true, true]);
        view.behind = Some(BTreeSet::new());
        assert_eq!(missing(&view), [true; 3]);
    }

    #[test]
    fn an_account_that_cannot_write_has_no_calendar_that_can() {
        let writable = |view: &View| view.calendars().unwrap()[0].can_write;
        let home = || vec![calendar("Home", "", &[])];
        assert!(writable(&view(AccountAccess::ReadWrite, home())));
        assert!(!writable(&view(AccountAccess::ReadOnly, home())));
        assert!(!writable(&view(AccountAccess::Unconfirmed, home())));
        let mut shared = home();
        shared[0].can_write = false;
        let shared = view(AccountAccess::ReadWrite, shared);
        assert!(!writable(&shared));

        // The core itself refuses, each time for its own reason.
        let refusal = |view: &View| view.require_writable("calendar0");
        assert_eq!(refusal(&view(AccountAccess::ReadWrite, home())), Ok(()));
        assert_eq!(refusal(&shared), Err(CoreError::ReadOnly));
        let read_only = view(AccountAccess::ReadOnly, home());
        assert_eq!(refusal(&read_only), Err(CoreError::ReadOnly));
        let unconfirmed = view(AccountAccess::Unconfirmed, home());
        assert_eq!(refusal(&unconfirmed), Err(CoreError::AccessUnconfirmed));

        let mut ended = view(AccountAccess::ReadWrite, home());
        ended.session = SessionState::Ended {
            username: "ada".to_owned(),
            server_url: "https://sync.example.com".to_owned(),
            hosted: false,
        };
        assert!(!writable(&ended));
        assert_eq!(refusal(&ended), Err(CoreError::SessionEnded));
        assert_eq!(refusal(&View::default()), Err(CoreError::NotSignedIn));
        assert_eq!(View::default().calendars(), Err(CoreError::NotSignedIn));
    }
}

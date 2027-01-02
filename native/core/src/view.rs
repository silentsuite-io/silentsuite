//! What the apps read: plain values, kept apart from the Etebase objects. Reading therefore never
//! waits for the network.

use std::collections::{BTreeMap, BTreeSet};
use std::sync::{Arc, Mutex};

use jiff::tz::TimeZone;

use crate::account::connections::Connected;
use crate::days::{arrange, invalid, range, time_zone};
use crate::event::alarms::rings;
use crate::event::edit::Stamp;
use crate::event::kept::{self, Versions};
use crate::event::Event;
use crate::kind::{Kind, Parsed};
use crate::queue::Change;
use crate::reminders::{Mark, LATE_MS};
use crate::types::*;
use crate::zones::{civil_at, wall_time_to_instant, DAY_MS};
use crate::{KeptSettings, Result};

pub(crate) mod items;

pub(crate) type SharedView = Arc<Mutex<View>>;

/// Whether changes can be made after a start without a connection. They wait on this device. The web
/// app only shows its offline copy until the server has answered.
const EDIT_BEFORE_THE_SERVER_ANSWERS: bool = true;

/// For collections without a color, as in the web app.
const COLORS: [&str; 8] = [
    "#10B981", "#3B82F6", "#F59E0B", "#EF4444", "#8B5CF6", "#EC4899", "#06B6D4", "#F97316",
];

pub(crate) struct View {
    pub(crate) label_index: crate::labels::index::Index,
    pub(crate) session: SessionState,
    pub(crate) premium: bool,
    pub(crate) trial: Option<(i64, u32)>,
    pub(crate) ended: Option<EndedNotice>,
    pub(crate) sync: SyncStatus,
    /// Those on this device, as soon as they were read.
    pub(crate) settings: Option<KeptSettings>,
    /// The choices on this device, as they were last read or saved.
    pub(crate) device: Option<BTreeMap<String, String>>,
    /// The changes the server does not have, oldest first. See [`View::set_waiting`].
    waiting: Vec<Change>,
    /// What those that still wait make of items, by the UIDs of the collection and the item. `None`
    /// was deleted.
    changed: BTreeMap<(String, String), Option<StoredItem>>,
    /// As the server has them, by their Etebase UID.
    pub(crate) collections: BTreeMap<String, CollectionView>,
    /// Display only. Never an encrypted collection, export, alarm or write destination.
    pub(crate) connected: BTreeMap<String, Connected>,
    /// Private SDK mirrors must never enter the editable or persisted inventory.
    pub(crate) replicas: BTreeMap<String, Connected>,
    /// Collections with changes that are not here yet. `None` before the first list of them.
    pub(crate) behind: Option<BTreeSet<String>>,
    /// Too much time has passed since the hosted service has confirmed the account. Nothing of it is
    /// shown until it does.
    pub(crate) is_locked: bool,
    /// The app was started, and the server has not answered yet. All this is from the disk.
    pub(crate) is_from_disk: bool,
}

/// A calendar, a task list or an address book.
#[derive(Default)]
pub(crate) struct CollectionView {
    pub(crate) kind: Kind,
    pub(crate) name: String,
    /// As stored, which can be anything.
    pub(crate) color: String,
    /// What this user may do in it, whatever the account may do.
    pub(crate) can_write: bool,
    pub(crate) birthdays: bool,
    /// By their Etebase UID.
    pub(crate) items: BTreeMap<String, StoredItem>,
}

pub(crate) struct StoredItem {
    revision: String,
    content: String,
    parsed: Parsed,
    /// Some of its bytes are not text. A change would lose them.
    pub(crate) is_damaged: bool,
}

impl StoredItem {
    pub(crate) fn event_title(&self) -> Option<&str> {
        match &self.parsed {
            Parsed::Event(event) => event.title.as_deref().filter(|s| !s.is_empty()),
            _ => None,
        }
    }

    pub(crate) fn bytes(&self) -> usize {
        self.content.len()
    }

    /// `None` for content that is not of this kind.
    pub(crate) fn read(kind: Kind, revision: String, content: String) -> Option<Self> {
        if kind == Kind::Note {
            let note = crate::note::Pending::read(&content)?;
            return Some(Self {
                revision,
                content: note.text,
                parsed: Parsed::Note(crate::note::Metadata {
                    title: note.title,
                    edited_ms: note.edited_ms,
                }),
                is_damaged: false,
            });
        }
        Some(Self {
            parsed: Parsed::read(kind, &content)?,
            revision,
            content,
            is_damaged: false,
        })
    }
}

/// An item as the user sees it.
struct Shown<'a> {
    collection_id: &'a str,
    collection: &'a CollectionView,
    uid: &'a str,
    item: &'a StoredItem,
    /// Whether a change of it still waits.
    is_waiting: bool,
}

impl Shown<'_> {
    fn occurrence(
        &self,
        view: &View,
        occurrence: &crate::event::Shown<'_>,
        zone: &TimeZone,
        display_zone: &str,
    ) -> Occurrence {
        let span = occurrence.span(zone, display_zone);
        let can_move = !self.is_waiting
            && crate::days::single_day_block(&span)
            && occurrence.can_move()
            && view.can_change(self.collection, self.item);
        Occurrence {
            id: occurrence_id(self.collection_id, self.uid, occurrence.key),
            revision: self.item.revision.clone(),
            calendar_id: self.collection_id.to_owned(),
            title: occurrence.title().to_owned(),
            location: occurrence.location().to_owned(),
            notes_start: occurrence.notes_start(),
            labels: occurrence.labels(),
            own_zone: occurrence.own_zone(),
            birthday_of: None,
            can_move,
            span,
            repeats: occurrence.key.is_some(),
            waiting: self.is_waiting,
        }
    }
}

fn civil_midnight(day: CivilDate) -> Result<i64> {
    let month = i64::from(day.month) - 1;
    civil_at(day.year.into(), month, day.day.into())
        .ok_or_else(|| invalid("the date is out of range"))
}

impl Default for View {
    fn default() -> Self {
        Self {
            label_index: Default::default(),
            session: SessionState::SignedOut,
            premium: false,
            trial: None,
            ended: None,
            sync: SyncStatus {
                phase: SyncPhase::Idle,
                last_synced: None,
                waiting_changes: 0,
                copy_state: OfflineCopy::NotKept,
            },
            settings: None,
            device: None,
            waiting: Vec::new(),
            changed: BTreeMap::new(),
            collections: BTreeMap::new(),
            connected: BTreeMap::new(),
            replicas: BTreeMap::new(),
            behind: None,
            is_locked: false,
            is_from_disk: false,
        }
    }
}

impl View {
    pub(crate) fn kept_settings(&self) -> Result<KeptSettings> {
        if self.is_locked {
            return Err(CoreError::AccessUnconfirmed);
        }
        self.settings.clone().ok_or(CoreError::NotSignedIn)
    }

    /// The outer `None` if only the account can tell, or say why not.
    pub(crate) fn device_value(&self, name: &str) -> Option<Option<String>> {
        if self.is_locked || !matches!(self.session, SessionState::SignedIn { .. }) {
            return None;
        }
        Some(self.device.as_ref()?.get(name).cloned())
    }

    /// Before anything of the account is read.
    pub(crate) fn of(session: SessionState) -> Self {
        Self {
            session,
            ..Self::default()
        }
    }

    pub(crate) fn label_suggestions(&self, query: &str, chosen: &[String]) -> Result<Vec<String>> {
        self.require_shown()?;
        // Seed from accepted items, never the optimistic queue overlay.
        // Do not upload labels just because this account can read them.
        let mut visible = crate::labels::index::Index::default();
        for list in self.collections.values() {
            for item in list.items.values() {
                visible.record(list.kind, item.parsed.labels(), 0);
            }
        }
        let mut index = self.label_index.clone();
        index.seed(visible);
        Ok(index.suggest(query, chosen))
    }

    /// What is on this device can still be read after the session has ended.
    fn require_account(&self) -> Result<()> {
        match self.session {
            SessionState::Opening | SessionState::SignedOut => Err(CoreError::NotSignedIn),
            _ => Ok(()),
        }
    }

    /// The same for a single item.
    fn require_shown(&self) -> Result<()> {
        self.require_account()?;
        if self.is_locked {
            return Err(CoreError::ServerUnreachable {
                detail: "the account was not confirmed for too long".to_owned(),
            });
        }
        Ok(())
    }

    fn can_write(&self, collection: &CollectionView) -> bool {
        self.require_access().is_ok() && self.list_writable(collection)
    }

    pub(crate) fn list_writable(&self, collection: &CollectionView) -> bool {
        // Hosted note selection must be checked before enabling edits there.
        let hosted = matches!(self.session, SessionState::SignedIn { hosted: true, .. });
        collection.can_write && !(hosted && collection.kind == Kind::Note)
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

    fn can_change(&self, collection: &CollectionView, item: &StoredItem) -> bool {
        self.can_write(collection) && !item.is_damaged
    }

    /// All of the collection was read.
    pub(crate) fn was_read(&mut self, collection_id: &str) {
        if let Some(behind) = &mut self.behind {
            behind.remove(collection_id);
        }
    }

    /// Every change of an item asks this first. What the buttons show is not relied on.
    pub(crate) fn require_writable(&self, kind: Kind, collection_id: &str) -> Result<()> {
        self.require_access()?;
        let collection = self.collections.get(collection_id);
        match collection.filter(|collection| collection.kind == kind) {
            Some(collection) if self.list_writable(collection) => Ok(()),
            Some(_) => Err(CoreError::ReadOnly),
            None => Err(self.absent(collection_id)),
        }
    }

    /// The error for a collection or an item that is not here. Apps take `NotFound` as deleted, so
    /// they must not get it for something that was only not read yet.
    pub(crate) fn absent(&self, collection_id: &str) -> CoreError {
        match &self.behind {
            Some(behind) if !behind.contains(collection_id) => CoreError::NotFound,
            _ => CoreError::ServerUnreachable {
                detail: "this was not read yet".to_owned(),
            },
        }
    }

    /// By name.
    pub(crate) fn calendars(&self) -> Result<Vec<Calendar>> {
        let lists = self.lists(Kind::Event, "Calendar")?.into_iter();
        let calendars = lists.map(|list| Calendar {
            provider: None,
            id: list.id,
            name: list.name,
            color: list.color,
            can_write: list.can_write,
        });
        let connected = self.connected_calendars().map(|(id, connected)| Calendar {
            id: id.clone(),
            name: connected.name(),
            provider: Some(connected.status()),
            color: connected.list.color.clone(),
            can_write: false,
        });
        Ok(calendars.chain(connected).collect())
    }

    /// The collections of one kind, by name.
    pub(crate) fn lists(&self, kind: Kind, unnamed: &str) -> Result<Vec<ItemList>> {
        self.require_account()?;
        if self.is_locked {
            return Ok(Vec::new());
        }
        let collections = self.collections.iter();
        let collections = collections.filter(|(_, collection)| {
            collection.kind == kind && (!collection.birthdays || self.show_birthdays())
        });
        let colors = collections
            .clone()
            .map(|(id, collection)| (id, read_color(&collection.color)));
        let colors: BTreeMap<&String, Option<String>> = colors.collect();
        let used: BTreeSet<&str> = colors.values().flatten().map(String::as_str).collect();
        let unused = COLORS.iter().filter(|color| !used.contains(**color));
        let mut next = unused.chain(COLORS.iter().cycle());
        let mut lists: Vec<ItemList> = collections
            .map(|(id, collection)| ItemList {
                id: id.clone(),
                name: if collection.name.is_empty() {
                    unnamed.to_owned()
                } else {
                    collection.name.clone()
                },
                color: colors[id].clone().unwrap_or_else(|| {
                    let color = next.next().expect("it goes on forever");
                    (*color).to_owned()
                }),
                can_write: self.can_write(collection),
            })
            .collect();
        lists.sort_by_key(|list| list.name.to_lowercase());
        Ok(lists)
    }

    pub(crate) fn search_events(
        &self,
        search: &str,
        today: CivilDate,
        display_zone: &str,
    ) -> Result<Vec<Occurrence>> {
        self.require_account()?;
        let zone = time_zone(display_zone)?;
        crate::days::date(today)?;
        let midnight = wall_time_to_instant(&zone, civil_midnight(today)?);
        let query = crate::lists::folded(search.trim());
        let mut found = Vec::new();
        if query.is_empty() {
            return Ok(found);
        }
        for one in self.display_events() {
            let Parsed::Event(event) = &one.item.parsed else {
                continue;
            };
            if let Some(occurrence) = event.search_result(&query, midnight, &zone) {
                found.push(one.occurrence(self, &occurrence, &zone, display_zone));
            }
        }
        self.link_birthdays(&mut found);
        found.sort_by_key(|one| crate::days::sort_key(&one.span).1);
        Ok(found)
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
        let from = civil_midnight(first_day)?;
        let to = from + i64::from(day_count) * DAY_MS;
        let range = wall_time_to_instant(&zone, from)..wall_time_to_instant(&zone, to);

        let mut shown = Vec::new();
        for one in self.display_events() {
            let Parsed::Event(event) = &one.item.parsed else {
                continue;
            };
            for occurrence in event.shown_in(&range, &zone) {
                shown.push(one.occurrence(self, &occurrence, &zone, display_zone));
            }
        }
        self.link_birthdays(&mut shown);
        arrange(first, day_count, shown)
    }

    fn show_birthdays(&self) -> bool {
        matches!(self.session, SessionState::SignedIn { hosted, .. } if !hosted || self.premium)
    }

    fn show_item(&self, list: &CollectionView, item: &StoredItem) -> bool {
        !list.birthdays
            || (self.show_birthdays()
                && matches!(&item.parsed, Parsed::Event(event) if event.generated_uid))
    }

    fn link_birthdays(&self, shown: &mut [Occurrence]) {
        if !self.show_birthdays() {
            return;
        }
        // Build the index only if this window actually contains a generated event.
        let contacts = std::cell::LazyCell::new(|| {
            self.all(Kind::Contact)
                .filter(|c| !c.item.is_damaged)
                .map(|c| (crate::birthdays::uid(c.collection_id, c.uid), c))
                .collect::<BTreeMap<_, _>>()
        });
        let link = |row: &Occurrence| {
            let calendar = self
                .collections
                .get(&row.calendar_id)
                .filter(|c| c.birthdays)?;
            let (_, id, _) = read_id(&row.id)?;
            let item = calendar.items.get(id).filter(|item| !item.is_damaged)?;
            let event = crate::ical::CalendarItem::read(&item.content, "VEVENT")?;
            if !event.overrides.is_empty() {
                return None;
            }
            let uid = event.main.property("UID")?.value;
            let contact = contacts.get(uid)?;
            let card = crate::vcard::Card::read(&contact.item.content)?;
            let entry = crate::birthdays::Entry::from_card(&card)?;
            entry
                .matches(uid, &event)
                .then(|| items::item_id(contact.collection_id, contact.uid))
        };
        for row in shown {
            row.birthday_of = link(row);
        }
    }

    /// What has rung after `after`, but nothing that is late and over. `host` is this device's zone.
    pub(crate) fn due_reminders(
        &self,
        after: Mark,
        now: i64,
        host: &TimeZone,
        (zone, zone_name): (&TimeZone, &str),
    ) -> Vec<Reminder> {
        let mut due = Vec::new();
        for one in self.all(Kind::Event).chain(self.all(Kind::Task)) {
            if !self.show_item(one.collection, one.item) {
                continue;
            }
            let (alarms, event, task) = match &one.item.parsed {
                Parsed::Event(event) => (&event.alarms, Some(&**event), None),
                Parsed::Task(task) => (&task.alarms, task.as_event.as_deref(), Some(task)),
                Parsed::Contact(_) | Parsed::Note(_) => continue,
            };
            for ring in rings(alarms, event, after, now, host) {
                let shown = ring.shown.as_ref();
                let own = shown.filter(|_| ring.is_of_shown);
                let is_task = task.is_some();
                let is_ahead = own.is_some_and(|own| own.is_ahead(is_task, now, host));
                if now - ring.at > LATE_MS && !is_ahead {
                    continue;
                }
                let title = match (shown, task) {
                    (Some(shown), _) => shown.title(),
                    (None, Some(task)) => task.title(),
                    (None, None) => continue,
                };
                // Two occurrences can have been moved to the same time.
                let key = own.and_then(|own| own.key).unwrap_or_default();
                let reminder = Reminder {
                    id: format!("{}/{}/{key}/{}", one.uid, ring.index, ring.at),
                    title: title.to_owned(),
                    when: own.map(|own| own.when(is_task, host, zone, zone_name)),
                    target: if is_task {
                        ReminderTarget::ForTask {
                            task_id: items::item_id(one.collection_id, one.uid),
                        }
                    } else {
                        let key = shown.and_then(|shown| shown.key);
                        ReminderTarget::ForEvent {
                            occurrence_id: occurrence_id(one.collection_id, one.uid, key),
                        }
                    },
                };
                due.push((ring.at, reminder));
            }
        }
        due.sort_by_key(|(at, _)| *at);
        due.into_iter().map(|(_, reminder)| reminder).collect()
    }

    /// In one step with what they make of the items.
    pub(crate) fn set_waiting(&mut self, changes: Vec<Change>) {
        self.changed.clear();
        for change in changes.iter().filter(|change| change.is_waiting()) {
            for item in &change.items {
                let content = item.text.clone();
                let read = |text| StoredItem::read(change.kind, change.revision(), text);
                let made = content.and_then(read);
                let name = (change.calendar.clone(), item.uid.clone());
                self.changed.insert(name, made);
            }
        }
        self.waiting = changes;
    }

    fn connected_calendars(&self) -> impl Iterator<Item = (&String, &Connected)> {
        let active = !self.is_locked && matches!(self.session, SessionState::SignedIn { .. });
        self.connected
            .iter()
            .chain(&self.replicas)
            .filter(move |(_, c)| active && c.valid())
    }

    fn display_events(&self) -> impl Iterator<Item = Shown<'_>> {
        let providers = self.connected_calendars().flat_map(|(id, calendar)| {
            calendar.list.items.iter().map(move |(uid, item)| Shown {
                collection_id: id,
                collection: &calendar.list,
                uid,
                item,
                is_waiting: false,
            })
        });
        self.all(Kind::Event)
            .filter(|one| self.show_item(one.collection, one.item))
            .chain(providers)
    }

    /// The items of one kind, as the user sees them.
    fn all(&self, kind: Kind) -> impl Iterator<Item = Shown<'_>> {
        let collections = self.collections.iter();
        let collections = collections.filter(move |_| !self.is_locked);
        let collections = collections.filter(move |(_, collection)| collection.kind == kind);
        collections.flat_map(move |(collection_id, collection)| {
            let changed = self.changed.iter();
            let changed = changed.filter(move |((id, _), _)| id == collection_id);
            let changed: BTreeMap<_, _> = changed.map(|((_, uid), item)| (uid, item)).collect();
            let hidden: BTreeSet<_> = changed.keys().copied().collect();
            let stored = collection.items.iter();
            let stored = stored.filter(move |(uid, _)| !hidden.contains(uid));
            let changed = changed.into_iter();
            let changed = changed.filter_map(|(uid, item)| Some((uid, item.as_ref()?, true)));
            let all = stored.map(|(uid, item)| (uid, item, false)).chain(changed);
            all.map(move |(uid, item, is_waiting)| Shown {
                collection_id,
                collection,
                uid,
                item,
                is_waiting,
            })
        })
    }

    /// As the user sees it.
    fn item(&self, collection_id: &str, uid: &str) -> Result<(&CollectionView, &StoredItem)> {
        let collection = self.collections.get(collection_id);
        let collection = collection.ok_or_else(|| self.absent(collection_id))?;
        let name = (collection_id.to_owned(), uid.to_owned());
        let item = match self.changed.get(&name) {
            Some(changed) => changed.as_ref().ok_or(CoreError::NotFound)?,
            None => {
                let stored = collection.items.get(uid);
                stored.ok_or_else(|| self.absent(collection_id))?
            }
        };
        Ok((collection, item))
    }

    fn event(
        &self,
        calendar_id: &str,
        uid: &str,
    ) -> Result<(&CollectionView, &StoredItem, &Event)> {
        let (calendar, item) = self.item(calendar_id, uid)?;
        match &item.parsed {
            Parsed::Event(event) => Ok((calendar, item, event)),
            _ => Err(CoreError::NotFound),
        }
    }

    pub(crate) fn report_details(&self, owner: &SessionState) -> Result<String> {
        if &self.session != owner || self.is_locked {
            return Err(CoreError::AccessUnconfirmed);
        }
        let queue = self.waiting.iter().map(|c| (c.state, c.waiting_reason));
        Ok(crate::report::details(&self.sync, queue))
    }

    pub(crate) fn waiting_changes(&self) -> Vec<WaitingChange> {
        let host = TimeZone::system();
        let shown = |change: &Change| WaitingChange {
            change_id: change.name(),
            state: change.state,
            waiting_reason: if change.is_waiting() && !self.is_locked {
                change.waiting_reason
            } else {
                None
            },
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

    /// Whether the whole event, the task or the contact that a kept change is about can still be
    /// changed. Then it must not be made a second time.
    pub(crate) fn is_still_there(&self, change: u32) -> Result<bool> {
        let mut changes = self.waiting.iter();
        let change = changes.find(|one| one.id == change);
        let host = TimeZone::system();
        let can_write = match change.map(|change| self.content_of(change, &host)) {
            Some(WaitingContent::ForEvent {
                occurrence_id: Some(id),
                scope: EditScope::AllOccurrences,
                ..
            }) => self.event_details(&id, &host).map(|now| now.can_write),
            Some(WaitingContent::ForTask {
                task_id: Some(id), ..
            }) => self.task_details(&id).map(|now| now.can_write),
            Some(WaitingContent::ForNote {
                note_id: Some(id), ..
            }) => self.note_details(&id).map(|now| now.can_write),
            Some(WaitingContent::ForContact {
                contact_id: Some(id),
                ..
            }) => self.contact_details(&id).map(|now| now.can_write),
            _ => Ok(false),
        };
        match can_write {
            Err(CoreError::NotFound) => Ok(false),
            can_write => can_write,
        }
    }

    /// What the user typed, made to fit the item as it is shown now.
    fn content_of(&self, change: &Change, host: &TimeZone) -> WaitingContent {
        if self.is_locked || change.state == WaitingState::Unreadable {
            return WaitingContent::Unknown;
        }
        match change.kind {
            Kind::Event => self.kept_event(change, host),
            Kind::Task => self.kept_task(change),
            Kind::Contact => self.kept_contact(change),
            Kind::Note => self.kept_note(change),
        }
    }

    fn kept_event(&self, change: &Change, host: &TimeZone) -> WaitingContent {
        // A refused split must never apply a new cutoff to a changed series.
        // Recover the later half as a copy. A deletion needs a fresh review.
        if change.scope == EditScope::ThisAndFuture && !change.is_waiting() {
            let later = change
                .items
                .get(1)
                .and_then(|item| item.text.as_deref())
                .and_then(Event::read);
            let draft = later
                .as_ref()
                .zip(change.draft.as_ref())
                .map(|(event, typed)| kept::as_new(event, typed, host).0);
            return WaitingContent::ForEvent {
                occurrence_id: None,
                revision: None,
                scope: change.scope,
                draft,
                schedule_replaced: true,
            };
        }
        let as_typed = |id: Option<String>| {
            let mut draft = change.draft.clone();
            // The occurrence can disappear before an offline edit is accepted.
            // Its detached copy still has the unchanged labels and alarm rows.
            if let (Some(draft), Some(item)) = (&mut draft, change.items.get(1)) {
                if let Some(event) = item.text.as_deref().and_then(Event::read) {
                    let stored = event.import_draft(&draft.calendar_id, host);
                    draft.labels = draft.labels.take().or(stored.labels);
                    draft.reminders = stored.reminders;
                }
            }
            WaitingContent::ForEvent {
                occurrence_id: id,
                revision: None,
                scope: change.scope,
                draft,
                schedule_replaced: false,
            }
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
        let (shown_calendar, stored, now) = match self.event(calendar, uid) {
            Ok(event) => event,
            Err(CoreError::NotFound) if is_whole && !change.is_waiting() => {
                return as_new(change.opened.clone());
            }
            Err(_) => return as_typed(change.opened.clone()),
        };
        let revision = Some(stored.revision.clone());
        if change.is_waiting() {
            // Its ID leads to what is shown of it.
            let mut draft = change.draft.clone();
            let made = change.made_id();
            let id = made
                .as_deref()
                .and_then(read_id)
                .and_then(|(calendar, uid, key)| {
                    let (_, stored, now) = self.event(calendar, uid).ok()?;
                    let shown = now.shown_near(key, host)?;
                    // Even entries written by earlier versions must address the
                    // rows of the revision we return, not the pre-edit alarm list.
                    if let Some(draft) = &mut draft {
                        let current = shown.draft(calendar, host);
                        if change.scope == EditScope::ThisAndFuture {
                            draft.repeat = current.repeat;
                        }
                        draft.reminders = current.reminders;
                    }
                    Some((occurrence_id(calendar, uid, shown.key), stored))
                });
            return WaitingContent::ForEvent {
                revision: id.as_ref().map(|(_, stored)| stored.revision.clone()),
                occurrence_id: id.map(|(id, _)| id).or(change.opened.clone()),
                scope: change.scope,
                draft,
                schedule_replaced: false,
            };
        }

        let can_write = !now.has_hidden_dates() && self.can_change(shown_calendar, stored);
        let base = change.base().and_then(Event::read);
        if !is_whole {
            // A read-only original, like a missing one, can only be saved
            // as a copy. Its row numbers belong to the detached document.
            let Some(shown) = now.occurrence(key, host).filter(|_| can_write) else {
                return as_typed(change.opened.clone());
            };
            let mut schedule_replaced = false;
            let mut draft = change.draft.as_ref().map(|typed| {
                kept::fit_one(base.as_ref(), now, key, typed, host).unwrap_or_else(|| typed.clone())
            });
            if let Some(draft) = &mut draft {
                if let Some(text) = change.items.get(1).and_then(|item| item.text.as_deref()) {
                    let fitted = Event::read(text).and_then(|detached| {
                        kept::fit_one_reminders(base.as_ref(), &detached, now, key, host, draft)
                    });
                    if fitted.is_none() {
                        draft.reminders = shown.draft(calendar, host).reminders;
                        schedule_replaced = true;
                    }
                }
            }
            return WaitingContent::ForEvent {
                occurrence_id: change.opened.clone(),
                revision,
                scope: change.scope,
                draft,
                schedule_replaced,
            };
        }
        let near = now.shown_near(key, host).map(|shown| shown.key);
        let near = near.map(|key| occurrence_id(calendar, uid, key));
        if near.is_none() || !can_write {
            return as_new(near.or(change.opened.clone()));
        }
        let Some(typed) = &change.draft else {
            // A deletion only needs an occurrence that is there.
            let exists = now.occurrence(key, host).is_some();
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
                    now,
                    content: &stored.content,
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
        self.require_shown()?;
        let (calendar_id, item, key) = read_id(occurrence_id).ok_or(CoreError::NotFound)?;
        let (calendar, stored, event) = if calendar_id.starts_with("caldav:") {
            let connected = self
                .connected_calendars()
                .find(|(id, _)| *id == calendar_id);
            let list = &connected.ok_or(CoreError::NotFound)?.1.list;
            let stored = list.items.get(item).ok_or(CoreError::NotFound)?;
            let Parsed::Event(event) = &stored.parsed else {
                return Err(CoreError::NotFound);
            };
            (list, stored, event.as_ref())
        } else {
            self.event(calendar_id, item)?
        };
        if !self.show_item(calendar, stored) {
            return Err(CoreError::NotFound);
        }
        let occurrence = event.occurrence(key, device);
        let occurrence = occurrence.ok_or_else(|| self.absent(calendar_id))?;
        Ok(EventDetails {
            future_changes: occurrence.future_changes(&stored.content, device),
            occurrence_id: occurrence_id.to_owned(),
            revision: stored.revision.clone(),
            repeats: event.repeats(),
            can_write: !event.has_hidden_dates() && self.can_change(calendar, stored),
            draft: occurrence.draft(calendar_id, device),
        })
    }
}

/// `#RRGGBB`. Some clients add the opacity, which is left out.
pub(crate) fn read_color(color: &str) -> Option<String> {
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

    fn calendar(name: &str, color: &str, events: &[&str]) -> CollectionView {
        let stored = |lines: &&str| {
            let content = format!("BEGIN:VEVENT\nUID:1\n{lines}\nEND:VEVENT");
            StoredItem::read(Kind::Event, "r1".to_owned(), content).unwrap()
        };
        CollectionView {
            kind: Kind::Event,
            name: name.to_owned(),
            color: color.to_owned(),
            can_write: true,
            birthdays: false,
            items: events
                .iter()
                .enumerate()
                .map(|(index, lines)| (format!("item{index}"), stored(lines)))
                .collect(),
        }
    }

    fn view(access: AccountAccess, calendars: Vec<CollectionView>) -> View {
        View {
            session: SessionState::SignedIn {
                username: "ada".to_owned(),
                server_url: "https://sync.example.com".to_owned(),
                hosted: false,
                access,
                remembered: false,
            },
            collections: calendars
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
    fn only_writable_single_day_blocks_without_guests_can_move() {
        let block = "DTSTART:20260601T090000Z\nDTEND:20260601T100000Z";
        let events = [
            format!("SUMMARY:Free\n{block}\nCATEGORIES:Work, , Trip,\nDESCRIPTION:New"),
            format!("SUMMARY:Guests\n{block}\nX-SILENTSUITE-TZID:UTC\nATTENDEE:mailto:a@b.test"),
            format!("SUMMARY:Extra\n{block}\nRDATE:20260602T090000Z"),
        ];
        let lines: Vec<_> = events.iter().map(String::as_str).collect();
        let mut shared = calendar("Shared", "", &[block]);
        shared.can_write = false;
        let view = view(
            AccountAccess::ReadWrite,
            vec![calendar("Home", "", &lines), shared],
        );
        let days = view.days(june(1), 1, BERLIN).unwrap();
        let shown = &days[0].occurrences;
        assert_eq!(shown.len(), 4);
        let movable: Vec<_> = shown.iter().filter(|one| one.can_move).collect();
        assert_eq!(movable.len(), 1);
        assert_eq!(movable[0].title, "Free");
        assert_eq!(movable[0].notes_start, "New");
        assert_eq!(movable[0].labels, ["Work", "Trip"]);
        assert_eq!(movable[0].own_zone, None);
        let guests = shown.iter().find(|one| one.title == "Guests").unwrap();
        assert_eq!(guests.own_zone.as_deref(), Some("UTC"));
    }

    #[test]
    fn only_a_matching_generated_birthday_links_to_a_contact() {
        let mut book = CollectionView {
            kind: Kind::Contact,
            ..Default::default()
        };
        let text = "BEGIN:VCARD\nVERSION:3.0\nUID:other\nFN:Alex\nBDAY:19990607\nEND:VCARD";
        let contact = StoredItem::read(Kind::Contact, "r1".to_owned(), text.to_owned()).unwrap();
        book.items.insert("person".to_owned(), contact);
        let id = crate::birthdays::uid("calendar1", "person");
        let entry =
            crate::birthdays::Entry::from_card(&crate::vcard::Card::read(text).unwrap()).unwrap();
        let event = StoredItem::read(Kind::Event, "r2".to_owned(), entry.content(&id)).unwrap();
        let mut dates = calendar(
            "Birthdays",
            "",
            &["SUMMARY:Unrelated\nDTSTART:20260607T100000Z"],
        );
        dates.items.insert("event".to_owned(), event);
        let mut view = view(AccountAccess::ReadWrite, vec![dates, book]);
        let find = |view: &View| {
            view.search_events("Alex", june(7), BERLIN).unwrap()[0]
                .birthday_of
                .clone()
        };
        assert_eq!(find(&view), None);
        view.collections.get_mut("calendar0").unwrap().birthdays = true;
        assert_eq!(find(&view).as_deref(), Some("calendar1/person"));
        let days = view.days(june(7), 1, BERLIN).unwrap();
        assert_eq!(
            days[0].occurrences[0].birthday_of.as_deref(),
            Some("calendar1/person")
        );
        if let SessionState::SignedIn { hosted, .. } = &mut view.session {
            *hosted = true;
        }
        assert!(view.calendars().unwrap().is_empty());
        assert!(view
            .search_events("Alex", june(7), BERLIN)
            .unwrap()
            .is_empty());
        assert!(view.days(june(7), 1, BERLIN).unwrap()[0]
            .occurrences
            .is_empty());
        assert!(matches!(
            view.event_details(&days[0].occurrences[0].id, &TimeZone::UTC),
            Err(CoreError::NotFound)
        ));
        view.premium = true;
        assert_eq!(view.calendars().unwrap().len(), 1);
        assert!(view
            .search_events("Unrelated", june(7), BERLIN)
            .unwrap()
            .is_empty());
        assert!(find(&view).is_some());
        view.collections.get_mut("calendar1").unwrap().items.clear();
        assert_eq!(find(&view), None);
    }

    #[test]
    fn search_finds_one_openable_date_per_matching_event() {
        let events = [
            "SUMMARY:Zoë\nDTSTART:20260601T090000Z\nRRULE:FREQ=WEEKLY\nEXDATE:20260608T090000Z",
            "LOCATION:Zoë\nDTSTART:20260601T100000Z\nRRULE:FREQ=DAILY;COUNT=2",
            "SUMMARY:Trip\nDESCRIPTION:Zoë\nDTSTART;VALUE=DATE:20200101",
            "SUMMARY:Party\nCATEGORIES:Work,Zoë\nDTSTART:20260610T120000Z\n\
             RDATE:20260612T120000Z",
            "SUMMARY:Other\nDTSTART:20260610T120000Z",
        ];
        let mut view = view(
            AccountAccess::ReadWrite,
            vec![calendar("Home", "", &events)],
        );
        let find = |view: &View| view.search_events(" zoE ", june(7), BERLIN).unwrap();
        let found = find(&view);
        let dates: Vec<_> = found
            .iter()
            .map(|one| crate::days::sort_key(&one.span).1.date.day)
            .collect();
        assert_eq!(dates, [1, 2, 10, 15]);
        for one in found {
            let opened = view.event_details(&one.id, &TimeZone::UTC).unwrap();
            assert_eq!(opened.revision, one.revision);
            assert_eq!(opened.can_write, one.title != "Party");
        }
        assert!(view
            .search_events("trip zoe", june(7), BERLIN)
            .unwrap()
            .is_empty());
        view.is_locked = true;
        assert!(find(&view).is_empty());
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
        let refusal = |view: &View| view.require_writable(Kind::Event, "calendar0");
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

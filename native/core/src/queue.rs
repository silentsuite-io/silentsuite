//! The changes that the server has not confirmed or not taken, and what they are based on. Nothing
//! here uses the network or the disk.
//!
//! A change has the text of each item it writes. The encrypted item is only made when it is sent:
//! the server compares the version an item was made from, and one made from a change that waits
//! would never fit.

use std::collections::{BTreeMap, BTreeSet};

use jiff::tz::TimeZone;
use serde::de::Error as _;
use serde::{Deserialize, Deserializer, Serialize, Serializer};

use crate::contact::rows::Origins;
use crate::event::{kept, Event};
use crate::kind::Kind;
use crate::types::*;

const CHANGE_ID: &str = "change-";

/// The number in an ID that an app gives back.
pub(crate) fn read_name(name: &str) -> Option<u32> {
    name.strip_prefix(CHANGE_ID)?.parse().ok()
}

/// A record of the SDK, encrypted.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct Record(pub(crate) Vec<u8>);

impl Serialize for Record {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        let text = etebase::utils::to_base64(&self.0);
        let text = text.map_err(|_| serde::ser::Error::custom("not a record"))?;
        serializer.serialize_str(&text)
    }
}

impl<'de> Deserialize<'de> for Record {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        let text = String::deserialize(deserializer)?;
        let bytes = etebase::utils::from_base64(&text);
        bytes
            .map(Self)
            .map_err(|_| D::Error::custom("not a record"))
    }
}

/// What the text of a change goes on.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub(crate) struct Version {
    pub(crate) record: Record,
    /// On the server. `None` for a new item, which was made only so that its ID is known.
    pub(crate) revision: Option<String>,
    pub(crate) text: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub(crate) struct ItemChange {
    pub(crate) uid: String,
    /// `None` while the change that this one is based on waits as well.
    pub(crate) base: Option<Version>,
    /// `None` deletes it.
    pub(crate) text: Option<String>,
    /// As it was sent. The server may have it.
    pub(crate) sent: Option<Record>,
}

impl ItemChange {
    pub(crate) fn is_new(&self) -> bool {
        let base = self.base.as_ref();
        base.is_some_and(|base| base.revision.is_none())
    }
}

/// A source deletion is conditional on this exact copy still being visible.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub(crate) struct MovedCopy {
    /// A newly linked child in the original task list must also stop a delayed deletion.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) source_token: Option<String>,
    pub(crate) list: String,
    pub(crate) uid: String,
    pub(crate) revision: String,
}

/// One thing the user did. It is stored like this, sealed with the account's key, so a later version
/// must be able to read it. See the test with the stored text.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub(crate) struct Change {
    /// The ID of the app's entry is made of it. In the order they were made.
    pub(crate) id: u32,
    #[serde(default)]
    pub(crate) kind: Kind,
    /// Or the task list or the address book.
    pub(crate) calendar: String,
    pub(crate) title: String,
    /// The occurrence, the task or the contact the user opened. `None` for something new.
    pub(crate) opened: Option<String>,
    /// Where that occurrence is after a change of all of them.
    pub(crate) moved_to: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) moved_copy: Option<MovedCopy>,
    pub(crate) scope: EditScope,
    /// What the user typed. `None` for a deletion, and for tasks and contacts, where the text has
    /// all of it.
    pub(crate) draft: Option<EventDraft>,
    /// Where the rows of a contact came from: places in the version the user has edited.
    #[serde(default)]
    pub(crate) origins: Origins,
    /// The version the user has edited, if an older change was in it.
    pub(crate) edited: Option<String>,
    /// The event, and the occurrence that leaves its series and becomes an event of its own.
    pub(crate) items: Vec<ItemChange>,
    /// The change to the same item that has to be saved first.
    pub(crate) after: Option<u32>,
    pub(crate) state: WaitingState,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) waiting_reason: Option<RefusalReason>,
    /// The entry whose kept draft this is. It goes when this one is stored or saved.
    pub(crate) replaces: Option<u32>,
    /// Goes up when the change takes in another one.
    pub(crate) edits: u32,
    /// How often the server's answer could not be used.
    pub(crate) tries: u32,
    #[serde(skip)]
    pub(crate) is_stored: bool,
}

impl Change {
    /// Stands for something in the file that cannot be read.
    pub(crate) fn unreadable(id: u32) -> Self {
        Self {
            id,
            kind: Kind::Event,
            calendar: String::new(),
            title: String::new(),
            opened: None,
            moved_to: None,
            moved_copy: None,
            scope: EditScope::AllOccurrences,
            draft: None,
            origins: Origins::default(),
            edited: None,
            items: Vec::new(),
            after: None,
            state: WaitingState::Unreadable,
            waiting_reason: None,
            replaces: None,
            edits: 0,
            tries: 0,
            // Closing the app loses nothing.
            is_stored: true,
        }
    }

    /// For the app.
    pub(crate) fn name(&self) -> String {
        format!("{CHANGE_ID}{}", self.id)
    }

    /// The item as the user left it. `None` for a deletion.
    pub(crate) fn left(&self) -> Option<&str> {
        self.items.first()?.text.as_deref()
    }

    /// The server's version of the item that the user's edits go back to. If the change before this
    /// one cannot be read, it is only known what that one had made of it.
    pub(crate) fn base(&self) -> Option<&str> {
        let base = self.items.first()?.base.as_ref();
        base.map(|base| base.text.as_str())
            .or(self.edited.as_deref())
    }

    /// Where the opened occurrence is in the version that this change makes.
    pub(crate) fn made_id(&self) -> Option<String> {
        match self.items.get(1) {
            Some(own) => Some(format!("{}/{}", self.calendar, own.uid)),
            None => self.moved_to.clone().or(self.opened.clone()),
        }
    }

    /// Names the version of the item that this change makes, until the server has it.
    pub(crate) fn revision(&self) -> String {
        format!("waiting-{}-{}", self.id, self.edits)
    }

    pub(crate) fn is_waiting(&self) -> bool {
        self.state == WaitingState::Waiting
    }

    pub(crate) fn was_sent(&self) -> bool {
        self.items.iter().any(|item| item.sent.is_some())
    }

    fn item(&self, uid: &str) -> Option<&ItemChange> {
        self.items.iter().find(|item| item.uid == uid)
    }

    fn unsend(&mut self) {
        self.items.iter_mut().for_each(|item| item.sent = None);
    }
}

/// Two changes as one.
enum Folded {
    Into(Box<Change>),
    /// Nothing is left of both.
    Nothing,
}

/// `None` if they stay two. `newer` is about an item in `older`, and nothing of `older` is on the
/// server.
fn fold(older: &Change, newer: &Change, host: &TimeZone) -> Option<Folded> {
    if older.moved_copy.is_some() || newer.moved_copy.is_some() {
        return None;
    }
    // A split has two independent masters. Folding a later deletion into
    // either one would make it look like a detached single occurrence.
    if older.scope == EditScope::ThisAndFuture {
        // On a failed transaction, keep the latest edit of the unsaved
        // later series as one copy. Never replace the earlier master.
        if !older.is_waiting()
            && newer.scope == EditScope::AllOccurrences
            && newer.items.len() == 1
            && older.items.get(1)?.uid == newer.items[0].uid
        {
            let text = newer.items[0].text.as_ref()?;
            let mut both = older.clone();
            both.items[1].text = Some(text.clone());
            both.draft = Some(Event::read(text)?.import_draft(&older.calendar, host));
            both.title.clone_from(&newer.title);
            both.is_stored = false;
            both.edits += 1;
            return Some(Folded::Into(Box::new(both)));
        }
        return None;
    }
    if newer.scope == EditScope::ThisAndFuture {
        return None;
    }
    let edit = newer.items.first()?;
    let at = older.items.iter().position(|item| item.uid == edit.uid)?;
    let mut both = older.clone();
    both.title.clone_from(&newer.title);
    both.edits += 1;
    // The file has only the older one so far.
    both.is_stored = false;
    let is_separate = at == 1;
    let Some(text) = &edit.text else {
        // The item is deleted.
        if is_separate {
            // The occurrence was changed first and then deleted.
            both.items.remove(at);
        } else if older.items.len() > 1 {
            return None;
        } else if older.items[at].is_new() {
            return Some(Folded::Nothing);
        } else {
            both.items[at].text = None;
            both.scope = EditScope::AllOccurrences;
        }
        both.draft = None;
        both.origins = Origins::default();
        return Some(Folded::Into(Box::new(both)));
    };
    if newer.kind != Kind::Event {
        both.origins.clone_from(&newer.origins);
        both.origins.go_back(&older.origins);
        both.items[at].text = Some(text.clone());
        return Some(Folded::Into(Box::new(both)));
    }
    let mut draft = newer.draft.clone()?;
    if draft.reminders.is_none() {
        draft.reminders = older.draft.as_ref().and_then(|d| d.reminders.clone());
    }
    if draft.labels.is_none() {
        draft.labels = older.draft.as_ref().and_then(|d| d.labels.clone());
    }
    if newer.scope != EditScope::AllOccurrences || newer.items.len() > 1 {
        return None;
    }
    if is_separate {
        if draft.repeat != RepeatRule::Never {
            return None;
        }
        // The app compares the rule of the series.
        draft.repeat = older.draft.as_ref()?.repeat.clone();
    } else if older.opened.is_none() {
        // The user may have opened a later occurrence.
        draft = kept::as_new(&Event::read(text)?, &draft, host).0;
    } else {
        let is_same = newer.opened == older.opened || newer.opened == older.moved_to;
        if !is_same || older.scope != EditScope::AllOccurrences || older.draft.is_none() {
            return None;
        }
        both.moved_to.clone_from(&newer.moved_to);
    }
    both.draft = Some(draft);
    both.items[at].text = Some(text.clone());
    Some(Folded::Into(Box::new(both)))
}

#[derive(Clone, Default)]
pub(crate) struct Queue {
    changes: BTreeMap<u32, Change>,
    last: u32,
    /// What is not in the file as it is here, also of those that are gone.
    unwritten: BTreeSet<u32>,
}

impl Queue {
    /// `None` is one that cannot be read.
    pub(crate) fn restore(stored: impl IntoIterator<Item = (u32, Option<Change>)>) -> Self {
        let mut queue = Self::default();
        for (id, change) in stored {
            let is_whole = |change: &Change| change.id == id && !change.items.is_empty();
            let change = change.filter(is_whole);
            let change = change.map(|change| Change {
                is_stored: true,
                ..change
            });
            queue.last = queue.last.max(id);
            let mut change = change.unwrap_or_else(|| Change::unreadable(id));
            if change.kind == Kind::Contact {
                let mut origins = std::mem::take(&mut change.origins);
                // A follower's positions refer to the version the user edited,
                // even if its predecessor subsequently failed.
                let base = if change.after.is_some() {
                    change.edited.as_deref().or_else(|| change.base())
                } else {
                    change.base()
                };
                if let (Some(before), Some(after)) = (base, change.left()) {
                    origins.upgrade(before, after);
                }
                change.origins = origins;
            }
            queue.changes.insert(id, change);
        }
        let ids: Vec<u32> = queue.changes.keys().copied().collect();
        for id in ids {
            // It was stored so that it could be sent. If the server did not get it, it is sent again.
            queue.drop_replaced(id);
            let after = queue.get(id).and_then(|change| change.after);
            let is_lost = |older| queue.get(older).is_none_or(|older| older.items.is_empty());
            if after.is_some_and(is_lost) {
                let followers = queue.followers(id);
                [id].iter()
                    .chain(&followers)
                    .for_each(|id| queue.lose_base(*id));
            }
        }
        queue
    }

    /// After the session has ended and the same account is back: writes everything again, as it is
    /// here. `stored` are the IDs in the file.
    pub(crate) fn write_all(&mut self, stored: impl Iterator<Item = u32>) {
        self.unwritten.extend(stored);
        self.unwritten.extend(self.changes.keys());
    }

    pub(crate) fn known_ids(&self) -> impl Iterator<Item = u32> + '_ {
        self.changes.keys().chain(&self.unwritten).copied()
    }

    pub(crate) fn clear(&mut self) {
        // Keep the high-water mark so reopening this account cannot reuse a draft ID.
        self.changes.clear();
        self.unwritten.clear();
    }

    pub(crate) fn has_unreadable(&self) -> bool {
        let mut changes = self.changes.values();
        changes.any(|change| change.state == WaitingState::Unreadable)
    }

    /// Nothing of it was sent.
    pub(crate) fn unsend(&mut self, id: u32) {
        if let Some(change) = self.edit(id) {
            change.unsend();
        }
    }

    /// One the user sees.
    pub(crate) fn find(&self, id: u32) -> Option<&Change> {
        self.shown().find(|change| change.id == id)
    }

    pub(crate) fn get(&self, id: u32) -> Option<&Change> {
        self.changes.get(&id)
    }

    /// For any change of it. It has to be written after that.
    pub(crate) fn edit(&mut self, id: u32) -> Option<&mut Change> {
        self.unwritten.insert(id);
        self.changes.get_mut(&id)
    }

    /// Those the user sees. One that is being replaced is hidden, so that nobody saves it twice.
    pub(crate) fn shown(&self) -> impl Iterator<Item = &Change> {
        let changes = self.changes.values();
        let hidden: BTreeSet<u32> = changes.filter_map(|change| change.replaces).collect();
        let changes = self.changes.values();
        changes.filter(move |change| !hidden.contains(&change.id))
    }

    pub(crate) fn count(&self) -> usize {
        self.shown().count()
    }

    /// Only a definite refusal of every outstanding edit on one list
    /// allows switching the Free slot while there is still queued work.
    pub(crate) fn plan_destination(&self) -> Option<&str> {
        let id = self.changes.values().next()?.calendar.as_str();
        let same_target = self.changes.values().all(|change| {
            // Followers cannot be sent before their parent. Require an
            // earlier parent in this same queue so every chain has a root.
            let blocked = match change.after {
                Some(parent) => parent < change.id && self.changes.contains_key(&parent),
                None => change.waiting_reason == Some(RefusalReason::PlanLimit),
            };
            change.calendar == id && change.is_waiting() && !change.was_sent() && blocked
        });
        same_target.then_some(id)
    }

    pub(crate) fn is_empty(&self) -> bool {
        self.changes.is_empty()
    }

    /// Oldest first.
    pub(crate) fn waiting(&self) -> impl DoubleEndedIterator<Item = &Change> {
        self.changes.values().filter(|change| change.is_waiting())
    }

    /// The change that decides what the user sees of an item.
    pub(crate) fn last_waiting(&self, calendar: &str, uid: &str) -> Option<&Change> {
        let is_it = |change: &&Change| change.calendar == calendar && change.item(uid).is_some();
        self.waiting().rfind(is_it)
    }

    /// Those that are based on this one, also through others, oldest first.
    pub(crate) fn followers(&self, id: u32) -> Vec<u32> {
        let mut ids = vec![id];
        for change in self.changes.values() {
            if change.after.is_some_and(|after| ids.contains(&after)) {
                ids.push(change.id);
            }
        }
        ids.remove(0);
        ids
    }

    /// The number of what comes next.
    pub(crate) fn next_id(&mut self) -> u32 {
        self.last += 1;
        self.last
    }

    pub(crate) fn add(&mut self, change: Change) -> u32 {
        let id = self.next_id();
        self.changes.insert(id, Change { id, ..change });
        self.unwritten.insert(id);
        id
    }

    /// Says that changes may wait in a file that cannot be opened.
    pub(crate) fn add_unreadable(&mut self) {
        let id = self.next_id();
        self.changes.insert(id, Change::unreadable(id));
    }

    /// Lets the older change to the same item take this one in, if nothing of that was ever sent. The
    /// ID of the older one, if it did. The older one may be gone after that.
    pub(crate) fn fold_in(&mut self, change: &Change, host: &TimeZone) -> Option<u32> {
        let id = change.after?;
        let older = self.get(id).filter(|older| !older.was_sent())?;
        match fold(older, change, host)? {
            Folded::Nothing => self.remove_all(id),
            Folded::Into(both) => {
                self.changes.insert(id, *both);
                self.unwritten.insert(id);
            }
        }
        if let Some(old) = change.replaces {
            self.remove_all(old);
        }
        Some(id)
    }

    /// The change is stored or saved, so the entry whose draft it had is not needed any more.
    pub(crate) fn drop_replaced(&mut self, id: u32) {
        let old = self
            .changes
            .get_mut(&id)
            .and_then(|new| new.replaces.take());
        if let Some(old) = old {
            self.unwritten.insert(id);
            self.remove_all(old);
        }
    }

    /// With the entry it was to replace. On a full disk that one is still there, and nobody needs it
    /// any more.
    pub(crate) fn remove_all(&mut self, id: u32) {
        self.drop_replaced(id);
        self.remove(id);
    }

    /// The entry it was to replace stays.
    pub(crate) fn remove(&mut self, id: u32) {
        for follower in self.followers(id) {
            self.lose_base(follower);
        }
        self.changes.remove(&id);
        self.unwritten.insert(id);
    }

    /// What it is based on is gone or cannot be read.
    fn lose_base(&mut self, id: u32) {
        let older = self.get(id).and_then(|change| self.get(change.after?));
        let reminders = older.and_then(|c| c.draft.as_ref()?.reminders.clone());
        let labels = older.and_then(|c| c.draft.as_ref()?.labels.clone());
        let older = older.map(|older| older.origins.clone());
        if let Some(change) = self.edit(id) {
            if let Some(draft) = &mut change.draft {
                if draft.reminders.is_none() {
                    draft.reminders = reminders;
                }
                if draft.labels.is_none() {
                    draft.labels = labels;
                }
            }
            if change.items.first().is_some_and(|item| item.base.is_some()) {
                // It failed with the older one, so this is the base of that. One step is enough: only
                // contacts have origins, and their edits go into one that was not sent, so that at
                // most two follow each other.
                change.origins.go_back(&older.unwrap_or_default());
            }
            change.after = None;
            change.state = WaitingState::Conflict;
        }
    }

    /// The server has it. `saved` are the items as they are there; the next change goes on that.
    pub(crate) fn accept(&mut self, id: u32, saved: &[(String, Version)]) {
        self.drop_replaced(id);
        let next: Vec<u32> = self
            .changes
            .values()
            .filter(|change| change.after == Some(id))
            .map(|change| change.id)
            .collect();
        for next in next {
            let Some(change) = self.edit(next) else {
                continue;
            };
            let uid = change.items.first().map(|item| item.uid.as_str());
            let base = saved.iter().find(|(saved, _)| Some(saved.as_str()) == uid);
            change.after = None;
            match (change.items.first_mut(), base) {
                (Some(item), Some((_, base))) => item.base = Some(base.clone()),
                (item, _) => {
                    // Only the version the user has edited is known.
                    if let Some(item) = item {
                        item.base = None;
                    }
                    change.state = WaitingState::Conflict;
                }
            }
        }
        self.changes.remove(&id);
        self.unwritten.insert(id);
    }

    /// The server did not take it. What is based on it fails with it, and goes back to the version
    /// that this one goes back to. `is_unsaved` says that nothing of it can be on the server.
    ///
    /// If the item itself was never there, an edit of it is taken in. Otherwise the user would have
    /// two entries for one new item.
    pub(crate) fn fail(&mut self, id: u32, state: WaitingState, is_unsaved: bool, host: &TimeZone) {
        let followers = self.followers(id);
        let Some(change) = self.edit(id) else {
            return;
        };
        change.state = state;
        change.tries = 0;
        if is_unsaved {
            change.unsend();
        }
        for next in &followers {
            let Some(mut change) = self.changes.remove(next) else {
                continue;
            };
            self.unwritten.insert(*next);
            change.state = state;
            let uid = change.items[0].uid.clone();
            // The first one with this item made it, if it is new.
            let mut chain = std::iter::once(&id).chain(&followers);
            let maker = chain.find_map(|id| self.get(*id).filter(|one| one.item(&uid).is_some()));
            let Some(maker) = maker else {
                self.changes.insert(*next, change);
                self.lose_base(*next);
                continue;
            };
            change.items[0].base = maker.item(&uid).and_then(|item| item.base.clone());
            let is_new = change.items[0].is_new() && is_unsaved;
            let both = is_new.then(|| fold(maker, &change, host)).flatten();
            let maker = maker.id;
            match both {
                None => {
                    self.changes.insert(*next, change);
                    continue;
                }
                Some(Folded::Nothing) => {
                    self.changes.remove(&maker);
                }
                Some(Folded::Into(both)) => {
                    self.changes.insert(maker, *both);
                }
            }
            self.unwritten.insert(maker);
            for other in &followers {
                let Some(other) = self.changes.get_mut(other) else {
                    continue;
                };
                if other.after == Some(*next) {
                    other.after = Some(maker);
                }
            }
        }
        for next in followers {
            let after = self.get(next).and_then(|change| change.after);
            if after.is_some_and(|after| self.get(after).is_none()) {
                if let Some(change) = self.edit(next) {
                    change.after = None;
                }
            }
        }
    }

    /// Those that are not in the file. `None` is one to delete.
    pub(crate) fn unwritten(&self) -> impl Iterator<Item = (u32, Option<&Change>)> {
        self.unwritten.iter().map(|id| (*id, self.get(*id)))
    }

    pub(crate) fn set_written(&mut self) {
        for id in std::mem::take(&mut self.unwritten) {
            if let Some(change) = self.changes.get_mut(&id) {
                change.is_stored = true;
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::event::edit::{self, Edited, Stamp};

    static UTC: TimeZone = TimeZone::UTC;
    const ALL: EditScope = EditScope::AllOccurrences;
    const ONE: EditScope = EditScope::ThisOccurrence;
    const SERIES: &str = "SUMMARY:Series\r\nDTSTART:20260601T100000Z\r\nDTEND:20260601T110000Z\r\n\
                          RRULE:FREQ=WEEKLY\r\n";
    /// The first occurrence and the one a week later.
    const FIRST: i64 = 1_780_308_000_000;
    const SECOND: i64 = FIRST + 7 * 24 * 60 * 60 * 1000;
    const CONFLICT: WaitingState = WaitingState::Conflict;

    /// The app, without a server and a disk.
    struct App {
        queue: Queue,
        stored: BTreeMap<String, String>,
        items: u32,
    }

    impl App {
        /// With a series named `series` on the server.
        fn new() -> Self {
            let series = format!(
                "BEGIN:VCALENDAR\r\nBEGIN:VEVENT\r\nUID:1\r\n{SERIES}END:VEVENT\r\nEND:VCALENDAR\r\n"
            );
            Self {
                queue: Queue::default(),
                stored: [("series".to_owned(), series)].into(),
                items: 0,
            }
        }

        fn text(&self, uid: &str) -> String {
            let change = self.queue.last_waiting("home", uid);
            match change.and_then(|change| change.item(uid)) {
                Some(item) => item.text.clone().unwrap(),
                None => self.stored[uid].clone(),
            }
        }

        fn new_item(&mut self, text: String) -> ItemChange {
            self.items += 1;
            ItemChange {
                uid: format!("new{}", self.items),
                base: Some(version(None, "")),
                text: Some(text),
                sent: None,
            }
        }

        fn keep(&mut self, change: Change) -> u32 {
            let change = Change {
                is_stored: false,
                ..change
            };
            match self.queue.fold_in(&change, &UTC) {
                Some(id) => id,
                None => self.queue.add(change),
            }
        }

        fn create(&mut self, title: &str, edit: impl FnOnce(&mut EventDraft)) -> u32 {
            let mut draft = self.draft("series", Some(FIRST));
            draft.title = title.to_owned();
            draft.repeat = RepeatRule::Never;
            edit(&mut draft);
            let text = edit::create(&draft, &stamp()).unwrap();
            let items = vec![self.new_item(text)];
            self.keep(Change {
                calendar: "home".to_owned(),
                title: title.to_owned(),
                draft: Some(draft),
                items,
                state: WaitingState::Waiting,
                ..Change::unreadable(0)
            })
        }

        fn draft(&self, uid: &str, key: Option<i64>) -> EventDraft {
            let event = Event::read(&self.text(uid)).unwrap();
            let shown = event.occurrence(key, &UTC).unwrap();
            shown.draft("home", &UTC)
        }

        /// `None` deletes it.
        fn change(
            &mut self,
            uid: &str,
            key: Option<i64>,
            scope: EditScope,
            edit: Option<&dyn Fn(&mut EventDraft)>,
        ) -> u32 {
            let older = self.queue.last_waiting("home", uid).map(|change| change.id);
            let before = self.text(uid);
            let mut draft = self.draft(uid, key);
            let (mut text, mut own) = (None, None);
            if let Some(edit) = edit {
                edit(&mut draft);
                let edited = edit::update(&before, key, &draft, scope, &stamp()).unwrap();
                let Edited::Content(content, separate) = edited else {
                    panic!("refused");
                };
                (text, own) = (Some(content), separate);
            } else if scope == ONE {
                text = Some(edit::exclude(&before, key.unwrap(), &stamp()).unwrap());
            }
            let moved = text.as_deref().filter(|_| scope == ALL).map(|text| {
                let [before, after] =
                    [before.as_str(), text].map(|text| Event::read(text).unwrap());
                name(uid, edit::moved_key(&before, &after, key, &draft, &UTC))
            });
            let mut items = vec![ItemChange {
                uid: uid.to_owned(),
                base: older.is_none().then(|| version(Some("r1"), &before)),
                text,
                sent: None,
            }];
            items.extend(own.map(|own| self.new_item(own)));
            self.keep(Change {
                calendar: "home".to_owned(),
                title: draft.title.clone(),
                opened: Some(name(uid, key)),
                moved_to: moved,
                scope,
                draft: edit.map(|_| draft),
                edited: older.map(|_| before),
                items,
                after: older,
                state: WaitingState::Waiting,
                ..Change::unreadable(0)
            })
        }

        fn rename(&mut self, uid: &str, key: Option<i64>, scope: EditScope, title: &str) -> u32 {
            let edit = |draft: &mut EventDraft| draft.title = title.to_owned();
            self.change(uid, key, scope, Some(&edit))
        }

        fn send(&mut self, id: u32) {
            for item in &mut self.queue.edit(id).unwrap().items {
                item.sent = Some(Record(vec![7]));
            }
        }

        fn fail(&mut self, id: u32, is_unsaved: bool) {
            self.queue.fail(id, CONFLICT, is_unsaved, &UTC);
        }

        /// ID, title and state of each entry.
        fn entries(&self) -> Vec<(u32, String, WaitingState)> {
            let shown = self.queue.shown();
            shown
                .map(|change| (change.id, change.title.clone(), change.state))
                .collect()
        }

        fn change_of(&self, id: u32) -> &Change {
            self.queue.get(id).unwrap()
        }
    }

    fn stamp() -> Stamp<'static> {
        Stamp {
            uid: "new",
            now: FIRST,
            host: &UTC,
        }
    }

    fn version(revision: Option<&str>, text: &str) -> Version {
        Version {
            record: Record(vec![1, 2, 3]),
            revision: revision.map(str::to_owned),
            text: text.to_owned(),
        }
    }

    fn name(uid: &str, key: Option<i64>) -> String {
        crate::view::occurrence_id("home", uid, key)
    }

    fn later(draft: &mut EventDraft) {
        if let EventSpan::Timed { start, end, .. } = &mut draft.span {
            start.hour += 1;
            end.hour += 1;
        }
    }

    fn waiting(id: u32, title: &str) -> (u32, String, WaitingState) {
        (id, title.to_owned(), WaitingState::Waiting)
    }

    #[test]
    fn edits_of_the_same_thing_are_one_entry() {
        let mut app = App::new();
        assert_eq!(app.rename("series", Some(FIRST), ALL, "A"), 1);
        assert_eq!(app.rename("series", Some(FIRST), ALL, "B"), 1);
        assert_eq!(app.entries(), [waiting(1, "B")]);
        // The version an editor was opened with is another one after each edit.
        assert_eq!(app.change_of(1).revision(), "waiting-1-1");
        // The occurrence has another name after the series was moved.
        assert_eq!(app.change("series", Some(FIRST), ALL, Some(&later)), 1);
        let moved = Some(FIRST + 3_600_000);
        assert_eq!(app.change("series", moved, ALL, Some(&later)), 1);
        let change = app.change_of(1);
        assert_eq!(change.opened, Some(name("series", Some(FIRST))));
        assert_eq!(
            change.moved_to,
            Some(name("series", Some(FIRST + 7_200_000)))
        );
        assert_eq!(change.base(), Some(app.stored["series"].as_str()));
        assert!(change.left().unwrap().contains("DTSTART:20260601T120000Z"));
        // Another occurrence has other days in its draft.
        assert_eq!(app.rename("series", Some(SECOND + 7_200_000), ALL, "C"), 2);
        assert_eq!(app.change_of(2).after, Some(1));
        assert_eq!(app.change_of(2).items[0].base, None);
    }

    #[test]
    fn an_entry_with_a_new_edit_is_not_stored_yet() {
        let mut app = App::new();
        app.rename("series", Some(FIRST), ALL, "A");
        assert!(!app.change_of(1).is_stored);
        app.queue.set_written();
        assert!(app.change_of(1).is_stored);
        app.rename("series", Some(FIRST), ALL, "B");
        assert!(!app.change_of(1).is_stored);
        app.queue.set_written();
        assert!(app.change_of(1).is_stored);
    }

    #[test]
    fn two_occurrences_are_two_entries() {
        let mut app = App::new();
        assert_eq!(app.rename("series", Some(FIRST), ONE, "A"), 1);
        assert_eq!(app.rename("series", Some(SECOND), ONE, "B"), 2);
        // Each is an event of its own now.
        assert_eq!(app.rename("new1", None, ALL, "C"), 1);
        assert_eq!(app.rename("new2", None, ALL, "D"), 2);
        assert_eq!(app.entries(), [waiting(1, "C"), waiting(2, "D")]);
        // The app compares the rule of the series with this one.
        let draft = app.change_of(1).draft.clone().unwrap();
        assert_eq!(
            draft.repeat,
            app.draft("series", Some(SECOND + SECOND - FIRST)).repeat
        );
        assert_eq!(
            (app.change_of(1).scope, app.change_of(1).items.len()),
            (ONE, 2)
        );

        app.fail(1, true);
        let titles = [(1, "C".to_owned(), CONFLICT), (2, "D".to_owned(), CONFLICT)];
        assert_eq!(app.entries(), titles);
        assert_eq!(app.change_of(2).base(), Some(app.stored["series"].as_str()));
    }

    #[test]
    fn a_single_occurrence_that_becomes_a_series_is_another_entry() {
        let mut app = App::new();
        app.rename("series", Some(FIRST), ONE, "A");
        let weekly = app.draft("series", Some(SECOND)).repeat;
        let repeat = |draft: &mut EventDraft| draft.repeat = weekly.clone();
        assert_eq!(app.change("new1", None, ALL, Some(&repeat)), 2);
        assert_eq!(app.change_of(2).after, Some(1));
        // It fails with the first one, and both are one again only if that is possible.
        app.fail(1, true);
        assert_eq!(app.queue.count(), 2);
    }

    #[test]
    fn a_new_event_takes_its_edits_in() {
        let mut app = App::new();
        app.create("A", |_| {});
        assert_eq!(app.change("new1", None, ALL, Some(&later)), 1);
        let change = app.change_of(1);
        assert_eq!((change.opened.clone(), change.after), (None, None));
        assert_eq!(change.draft, Some(app.draft("new1", None)));
        // Nothing is left of it.
        assert_eq!(app.change("new1", None, ALL, None), 1);
        assert!(app.queue.is_empty());
    }

    #[test]
    fn an_edit_at_a_later_day_keeps_the_start_of_a_new_series() {
        let mut app = App::new();
        let weekly = app.draft("series", Some(FIRST)).repeat;
        app.create("A", |draft| draft.repeat = weekly);
        assert_eq!(app.change("new1", Some(SECOND), ALL, Some(&later)), 1);
        let draft = app.change_of(1).draft.clone();
        assert_eq!(draft, Some(app.draft("new1", Some(FIRST + 3_600_000))));
    }

    #[test]
    fn deleting_takes_the_edit_before_it_in() {
        let mut app = App::new();
        app.rename("series", Some(FIRST), ALL, "A");
        assert_eq!(app.change("series", Some(FIRST), ALL, None), 1);
        let change = app.change_of(1);
        assert_eq!((&change.draft, change.left()), (&None, None));
        assert!(change.base().is_some());

        // An occurrence that was edited first is only deleted, and the series stays.
        let mut app = App::new();
        app.rename("series", Some(FIRST), ONE, "A");
        assert_eq!(app.change("new1", None, ALL, None), 1);
        let change = app.change_of(1);
        assert_eq!((change.scope, change.items.len()), (ONE, 1));
        assert!(change.draft.is_none() && change.left().unwrap().contains("EXDATE"));

        // But the event that an occurrence has become is not deleted with its series.
        let mut app = App::new();
        app.rename("series", Some(FIRST), ONE, "A");
        assert_eq!(app.change("series", Some(SECOND), ALL, None), 2);
        assert!(app.text("new1").contains("SUMMARY:A"));
    }

    #[test]
    fn nothing_goes_into_a_change_that_was_sent() {
        let mut app = App::new();
        app.create("A", |_| {});
        app.send(1);
        assert_eq!(app.rename("new1", None, ALL, "B"), 2);
        assert_eq!(app.rename("new1", None, ALL, "C"), 2);
        assert_eq!(app.queue.followers(1), [2]);

        // The server has the first one. The second goes on that.
        let mut saved = app.queue.clone();
        saved.accept(1, &[("new1".to_owned(), version(Some("r2"), "A"))]);
        let next = saved.get(2).unwrap();
        assert_eq!(next.after, None);
        assert_eq!(next.items[0].base, Some(version(Some("r2"), "A")));
        assert_eq!(saved.count(), 1);

        // It has nothing of it, so both are one new event.
        app.fail(1, true);
        assert_eq!(app.entries(), [(1, "C".to_owned(), CONFLICT)]);
        assert!(app.change_of(1).left().unwrap().contains("SUMMARY:C"));
        assert!(!app.change_of(1).was_sent());
    }

    #[test]
    fn a_change_that_may_be_saved_takes_nothing_in() {
        let mut app = App::new();
        app.create("A", |_| {});
        app.send(1);
        app.rename("new1", None, ALL, "B");
        app.fail(1, false);
        assert_eq!(app.queue.count(), 2);
        assert!(app.change_of(1).was_sent());
        assert_eq!(app.change_of(2).after, Some(1));
    }

    #[test]
    fn a_new_event_that_was_deleted_before_it_failed_is_gone() {
        let mut app = App::new();
        app.create("A", |_| {});
        app.send(1);
        assert_eq!(app.change("new1", None, ALL, None), 2);
        app.fail(1, true);
        assert!(app.queue.is_empty());
    }

    #[test]
    fn what_is_based_on_a_failed_change_fails_with_it() {
        let mut app = App::new();
        app.rename("series", Some(FIRST), ALL, "A");
        app.send(1);
        app.rename("series", Some(FIRST), ALL, "B");
        app.send(2);
        app.rename("series", Some(FIRST), ALL, "C");
        app.fail(1, true);
        assert!(app.entries().iter().all(|(_, _, state)| *state == CONFLICT));
        assert_eq!(app.queue.count(), 3);
        for id in 1..=3 {
            assert_eq!(
                app.change_of(id).base(),
                Some(app.stored["series"].as_str())
            );
        }
        // Each still has its text.
        assert!(app.change_of(3).left().unwrap().contains("SUMMARY:C"));
        // The first one goes.
        app.queue.remove(1);
        assert_eq!(
            (app.change_of(2).after, app.change_of(3).after),
            (None, None)
        );
    }

    #[test]
    fn an_entry_that_is_being_replaced_is_hidden() {
        let mut app = App::new();
        app.rename("series", Some(FIRST), ALL, "A");
        app.fail(1, true);
        let id = app.rename("series", Some(FIRST), ALL, "B");
        app.queue.edit(id).unwrap().replaces = Some(1);
        assert_eq!(app.entries(), [waiting(2, "B")]);
        assert!(app.queue.find(1).is_none());
        let mut other = app.queue.clone();
        // Without the new one it is there again, but not if the user discards both.
        other.remove(2);
        assert_eq!(other.count(), 1);
        let mut other = app.queue.clone();
        other.remove_all(2);
        assert!(other.is_empty());
        // Nor if a third one takes the place of the second.
        let mut other = app.queue.clone();
        let id = other.add(Change {
            replaces: Some(2),
            ..Change::unreadable(0)
        });
        assert_eq!(other.count(), 1);
        other.drop_replaced(id);
        assert_eq!(other.changes.keys().copied().collect::<Vec<_>>(), [id]);
        app.queue.drop_replaced(2);
        app.queue.remove(2);
        assert!(app.queue.is_empty());
    }

    #[test]
    fn what_cannot_be_read_is_an_entry_too() {
        let mut app = App::new();
        app.rename("series", Some(FIRST), ALL, "A");
        app.send(1);
        app.rename("series", Some(FIRST), ALL, "B");
        app.send(2);
        app.rename("series", Some(FIRST), ALL, "C");
        let stored = |lost: u32| {
            let changes = app.queue.changes.clone().into_iter();
            Queue::restore(changes.map(|(id, change)| (id, (id != lost).then_some(change))))
        };
        let states = |queue: &Queue| -> Vec<WaitingState> {
            queue.shown().map(|change| change.state).collect()
        };
        assert_eq!(states(&stored(0)), [WaitingState::Waiting; 3]);
        let lost = stored(1);
        assert_eq!(
            states(&lost),
            [WaitingState::Unreadable, CONFLICT, CONFLICT]
        );
        // It is known at least what the lost one had made of the event.
        assert!(lost.get(2).unwrap().base().unwrap().contains("SUMMARY:A"));
        let lost = stored(2);
        let expected = [WaitingState::Waiting, WaitingState::Unreadable, CONFLICT];
        assert_eq!(states(&lost), expected);
        // A record from another place in the file is not this one.
        let moved = app.queue.changes[&2].clone();
        assert_eq!(
            states(&Queue::restore([(9, Some(moved))])),
            [WaitingState::Unreadable]
        );
    }

    /// A later version of the app must still read what this one has stored.
    #[test]
    fn the_stored_form_stays() {
        let stored = r#"{"id":3,"calendar":"home","title":"Lunch","opened":"home/item/5","moved_to":null,"scope":"AllOccurrences","draft":{"calendar_id":"home","title":"Lunch","location":"","description":"","span":{"Timed":{"start":{"date":{"year":2026,"month":6,"day":1},"hour":10,"minute":0,"second":0},"end":{"date":{"year":2026,"month":6,"day":1},"hour":11,"minute":0,"second":0},"zone":"Europe/Berlin"}},"repeat":{"Every":{"frequency":"Weekly","interval":1,"weekdays":["Monday"],"ends":{"AfterCount":{"count":3}}}}},"edited":null,"items":[{"uid":"item","base":{"record":"AQID","revision":"r1","text":"old"},"text":"new","sent":"BwgJ"}],"after":2,"state":{"Refused":{"reason":"PlanLimit"}},"replaces":1,"edits":4,"tries":2}"#;
        // The first version knew only events.
        let change: Change = serde_json::from_str(stored).unwrap();
        let origins = r#""origins":{"phones":[null,1],"emails":[],"addresses":[]},"edited""#;
        let stored = stored.replace(r#""id":3,"#, r#""id":3,"kind":"Contact","#);
        let stored = stored.replace(r#""edited""#, origins);
        assert_eq!(change.kind, Kind::Event);
        let change = Change {
            kind: Kind::Contact,
            origins: serde_json::from_str(r#"{"phones":[null,1],"emails":[],"addresses":[]}"#)
                .unwrap(),
            ..change
        };
        assert_eq!(serde_json::from_str::<Change>(&stored).unwrap(), change);
        assert_eq!(change.items[0].sent, Some(Record(vec![7, 8, 9])));
        assert_eq!(
            (change.after, change.replaces, change.is_stored),
            (Some(2), Some(1), false)
        );
        assert_eq!(serde_json::to_string(&change).unwrap(), stored);
    }
}

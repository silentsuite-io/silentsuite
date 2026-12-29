//! Changes the made-up server has not confirmed or not taken. The title decides what becomes of one,
//! see `CoreClient::fake`.

use std::time::{Instant, SystemTime};

use super::contacts::trace;
use super::{Content, FakeAccount, Item, Later};
use super::{CHANGED_AFTER, CLOSED_AFTER, ENDED_AFTER_LOCK, FOUND_AFTER, ONLINE_AFTER};
use crate::contact::rows::forget;
use crate::days::invalid;
use crate::types::*;
use crate::Result;

/// What a call wants to save.
pub(super) struct Edit {
    pub(super) item: u32,
    /// `None` deletes it.
    pub(super) after: Option<Content>,
    pub(super) title: String,
    pub(super) content: WaitingContent,
}

pub(super) struct Change {
    pub(super) item: u32,
    pub(super) after: Option<Item>,
    /// The version on the server that the user's edit goes back to. `None` for something new.
    pub(super) base: Option<Content>,
    /// The version the user has edited, if an older change was in it.
    pub(super) edited: Option<Content>,
    /// An answer to it is missing. It cannot take in more.
    pub(super) was_sent: bool,
    /// The change to the same item that has to be saved first.
    pub(super) based_on: Option<String>,
    /// With what the user typed. [`FakeAccount::waiting_changes`] fits it to what is there now.
    pub(super) shown: WaitingChange,
}

enum Answer {
    Saved,
    Conflict,
    Refused(RefusalReason),
    Missing,
}

impl Answer {
    /// `before` is the state of a change that was sent already.
    fn of(title: &str, before: Option<WaitingState>) -> Self {
        match title {
            "conflict" => Self::Conflict,
            "refused" => Self::Refused(RefusalReason::Server),
            "read only" => Self::Refused(RefusalReason::NotWritable),
            "plan limit" => Self::Refused(RefusalReason::PlanLimit),
            "waiting for plan" => Self::Missing,
            "not stored" => Self::Refused(RefusalReason::NotStored),
            "unconfirmed"
            | "unconfirmed found"
            | "unconfirmed conflict"
            | "unconfirmed conflict late"
            | "unconfirmed refused"
                if before.is_none() =>
            {
                Self::Missing
            }
            "unconfirmed conflict" | "unconfirmed conflict late" => Self::Conflict,
            "unconfirmed refused" if before == Some(WaitingState::Waiting) => {
                Self::Refused(RefusalReason::Server)
            }
            _ => Self::Saved,
        }
    }
}

impl Change {
    fn id(&self) -> &str {
        &self.shown.change_id
    }

    fn is_waiting(&self) -> bool {
        self.shown.state == WaitingState::Waiting
    }

    fn answer(&self) -> Answer {
        let before = self.was_sent.then_some(self.shown.state);
        // Deleting always works.
        let title = match self.after {
            Some(_) if !is_deletion(&self.shown.content) => self.shown.title.as_str(),
            _ => "",
        };
        Answer::of(title, before)
    }
}

impl FakeAccount {
    pub(super) fn count(&self) -> i32 {
        i32::try_from(self.changes.len()).unwrap_or(i32::MAX)
    }

    fn position(&self, change_id: &str) -> Option<usize> {
        let mut changes = self.changes.iter();
        changes.position(|change| change.id() == change_id)
    }

    /// The change that decides what the user sees of an item.
    pub(super) fn last_waiting(&self, item: u32) -> Option<usize> {
        let is_it = |change: &Change| change.item == item && change.is_waiting();
        self.changes.iter().rposition(is_it)
    }

    /// The changes that are based on this one, also through others, oldest first.
    fn followers(&self, change_id: &str) -> Vec<String> {
        let mut ids = vec![change_id.to_owned()];
        for change in &self.changes {
            let based_on = change.based_on.as_ref();
            if based_on.is_some_and(|id| ids.contains(id)) {
                ids.push(change.id().to_owned());
            }
        }
        ids.remove(0);
        ids
    }

    /// Whether the answer to this one is to take a few seconds.
    pub(crate) fn answers_late(&self, change_id: &str) -> bool {
        let change = self.position(change_id).map(|index| &self.changes[index]);
        change.is_some_and(|change| {
            change.is_waiting() && change.shown.title == "unconfirmed conflict late"
        })
    }

    /// The entry whose kept draft is being saved.
    pub(super) fn replaced(&self, change_id: Option<&str>) -> Result<Option<String>> {
        let Some(id) = change_id else {
            return Ok(None);
        };
        let index = self.position(id).ok_or(CoreError::NotFound)?;
        if self.changes[index].is_waiting() {
            return Err(invalid("this change is still waiting"));
        }
        Ok(Some(id.to_owned()))
    }

    /// Whether the whole event, the task or the contact that this entry is about can still be
    /// changed. Then it must not be made a second time.
    pub(super) fn is_still_there(&self, change_id: Option<&str>) -> Result<bool> {
        let mut kept = self.waiting_changes()?.into_iter();
        let kept = kept.find(|change| Some(change.change_id.as_str()) == change_id);
        let can_write = match kept.map(|kept| kept.content) {
            Some(WaitingContent::ForEvent {
                occurrence_id: Some(id),
                scope: EditScope::AllOccurrences,
                ..
            }) => self.event_details(&id).map(|now| now.can_write),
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

    pub(super) fn write(&mut self, edit: Edit, replaces: Option<String>) -> Result<SaveResult> {
        if self.remembered() && self.copy_state == OfflineCopy::Failed {
            return Ok(refused(RefusalReason::NotStored));
        }
        self.changed = changes_of(&edit.content);
        // Deleting always works.
        let title = if is_deletion(&edit.content) {
            ""
        } else {
            edit.title.as_str()
        };
        if title == "ended" && self.is_online {
            self.end_session();
            return Err(CoreError::SessionEnded);
        }
        if title == "locked" {
            self.lock();
            return Err(CoreError::AccessUnconfirmed);
        }
        if !self.is_online || self.last_waiting(edit.item).is_some() {
            return Ok(self.keep(edit, false, replaces));
        }
        Ok(match Answer::of(title, None) {
            Answer::Saved => {
                let closed = Instant::now() + CLOSED_AFTER;
                match title {
                    "ended later" => self.later.push((closed, Later::Ends)),
                    "locked later" => self.later.push((closed, Later::Locks)),
                    "locked and ended later" => {
                        self.later.push((closed, Later::Locks));
                        self.later.push((closed + ENDED_AFTER_LOCK, Later::Ends));
                    }
                    _ => {}
                }
                let after = self.numbered(edit.after);
                self.store(edit.item, after);
                self.replace(replaces);
                SaveResult::Saved
            }
            Answer::Conflict => {
                self.change_elsewhere(edit.item);
                SaveResult::Conflict
            }
            Answer::Refused(reason) => refused(reason),
            Answer::Missing => self.keep(edit, true, replaces),
        })
    }

    fn numbered(&mut self, after: Option<Content>) -> Option<Item> {
        after.map(|content| Item {
            revision: self.number(),
            content,
        })
    }

    fn store(&mut self, id: u32, after: Option<Item>) {
        match after {
            Some(item) => self.items.insert(id, item),
            None => self.items.remove(&id),
        };
    }

    fn change_elsewhere(&mut self, id: u32) {
        let changed = Later::Changed(id);
        let is_known = self.later.iter().any(|(_, later)| *later == changed);
        if self.items.contains_key(&id) && !is_known {
            self.later.push((Instant::now() + CHANGED_AFTER, changed));
        }
    }

    /// Lets the older change to the same item take it in if that was never sent, or adds an entry.
    fn keep(&mut self, edit: Edit, was_sent: bool, replaces: Option<String>) -> SaveResult {
        let Edit {
            item,
            after,
            title,
            mut content,
        } = edit;
        let after = self.numbered(after);
        let goes_online = !self.is_online && title == "online";
        let older = self.last_waiting(item);
        let mut kept = None;
        if let Some(index) = older.filter(|index| !self.changes[*index].was_sent) {
            let is_new = !self.items.contains_key(&item);
            let change = &mut self.changes[index];
            if after.is_none() && is_new && change.based_on.is_none() {
                // It never reached the server.
                self.changes.remove(index);
                self.replace(replaces);
                return SaveResult::Saved;
            }
            if let Some(both) = folded(&change.shown.content, &content, after.as_ref()) {
                change.shown.content = both;
                change.shown.title.clone_from(&title);
                change.after.clone_from(&after);
                kept = Some(change.id().to_owned());
            }
        }
        let change_id = if let Some(id) = kept {
            id
        } else {
            let id = format!("change-{}", self.number());
            let on_server = self.items.get(&item).map(|item| item.content.clone());
            let (based_on, base) = match older.map(|index| &self.changes[index]) {
                // Until that one fails, it is what the user's edit goes back to.
                Some(older) => (
                    Some(older.id().to_owned()),
                    older.after.as_ref().map(|item| item.content.clone()),
                ),
                None => (None, on_server),
            };
            if based_on.is_none() && base.is_none() {
                forget_places(&mut content);
            }
            self.changes.push(Change {
                item,
                after,
                edited: base.clone().filter(|_| based_on.is_some()),
                base,
                was_sent: false,
                based_on,
                shown: WaitingChange {
                    change_id: id.clone(),
                    state: WaitingState::Waiting,
                    waiting_reason: None,
                    stored: self.remembered() && self.copy_state != OfflineCopy::Failed,
                    title,
                    content,
                },
            });
            id
        };
        if was_sent {
            self.unanswered(&change_id);
        }
        if goes_online {
            self.later
                .push((Instant::now() + ONLINE_AFTER, Later::Online));
        }
        self.replace(replaces);
        SaveResult::Waiting { change_id }
    }

    fn unanswered(&mut self, change_id: &str) {
        let Some(index) = self.position(change_id) else {
            return;
        };
        self.changes[index].was_sent = true;
        if self.changes[index].shown.title == "unconfirmed found" {
            let found = Later::Found(change_id.to_owned());
            self.later.push((Instant::now() + FOUND_AFTER, found));
        }
    }

    fn replace(&mut self, change_id: Option<String>) {
        if let Some(id) = change_id {
            self.remove(&id);
        }
    }

    /// What was based on a failed change has nothing to go back to.
    fn remove(&mut self, change_id: &str) {
        for id in self.followers(change_id) {
            if let Some(index) = self.position(&id) {
                self.changes[index].shown.state = WaitingState::Conflict;
            }
        }
        self.changes.retain(|change| change.id() != change_id);
    }

    /// Does what the server has answered.
    fn settle(&mut self, change_id: &str, answer: &Answer) {
        let Some(index) = self.position(change_id) else {
            return;
        };
        match answer {
            Answer::Missing => self.unanswered(change_id),
            Answer::Conflict => {
                self.change_elsewhere(self.changes[index].item);
                self.fail(change_id, WaitingState::Conflict);
            }
            Answer::Refused(reason) => {
                self.fail(change_id, WaitingState::Refused { reason: *reason });
            }
            Answer::Saved => {
                let change = self.changes.remove(index);
                self.store(change.item, change.after);
                let mut next = None;
                for follower in &mut self.changes {
                    if follower.based_on.as_deref() == Some(change_id) {
                        follower.based_on = None;
                        if follower.is_waiting() {
                            next = Some((follower.id().to_owned(), follower.answer()));
                        }
                    }
                }
                if let Some((id, answer)) = next {
                    self.settle(&id, &answer);
                }
            }
        }
    }

    /// What is based on a change fails with it.
    pub(super) fn fail(&mut self, change_id: &str, state: WaitingState) {
        if let Some(index) = self.position(change_id) {
            self.changes[index].shown.state = state;
        }
        for id in self.followers(change_id) {
            let Some(index) = self.position(&id) else {
                continue;
            };
            let based_on = self.changes[index].based_on.as_deref();
            let Some(older) = based_on.and_then(|id| self.position(id)) else {
                continue;
            };
            let older = &self.changes[older];
            let (older_id, older_content) = (older.id().to_owned(), older.shown.content.clone());
            let base = older.base.clone();
            let is_new = base.is_none();

            let mut change = self.changes.remove(index);
            change.shown.state = state;
            change.base = base;
            // If nothing of it is on the server, both together are one new thing.
            if is_new && change.after.is_none() {
                self.changes.retain(|other| other.item != change.item);
                return;
            }
            let both = folded(&older_content, &change.shown.content, change.after.as_ref());
            let older = self.position(&older_id);
            let Some((both, older)) = both.zip(older).filter(|_| is_new) else {
                trace(&older_content, &mut change.shown.content);
                self.changes.insert(index, change);
                continue;
            };
            let older = &mut self.changes[older];
            older.after = change.after;
            older.shown.title = change.shown.title;
            older.shown.content = both;
            for other in &mut self.changes {
                if other.based_on.as_ref() == Some(&id) {
                    other.based_on = Some(older_id.clone());
                }
            }
        }
    }

    pub(super) fn found(&mut self, change_id: &str) {
        if let Some(index) = self.position(change_id) {
            self.changed = changes_of(&self.changes[index].shown.content);
            self.settle(change_id, &Answer::Saved);
        }
    }

    /// The offline account gets a connection, and what waits is sent.
    pub(super) fn connect(&mut self) {
        self.is_online = true;
        self.phase = SyncPhase::Idle;
        self.last_synced = Some(SystemTime::now());
        self.changed = crate::ACCOUNT_CHANGES;
        let first = |change: &&Change| change.is_waiting() && change.based_on.is_none();
        let waiting = self.changes.iter().filter(first);
        let ids: Vec<String> = waiting.map(|change| change.id().to_owned()).collect();
        for id in ids {
            if let Some(index) = self.position(&id) {
                let answer = self.changes[index].answer();
                self.settle(&id, &answer);
            }
        }
    }

    pub(crate) fn retry_change(&mut self, change_id: &str) -> Result<SaveResult> {
        self.require_account()?;
        let index = self.position(change_id).ok_or(CoreError::NotFound)?;
        self.require_access()?;
        let change = &mut self.changes[index];
        self.changed = changes_of(&change.shown.content);
        match change.shown.state {
            WaitingState::Conflict => return Ok(SaveResult::Conflict),
            WaitingState::Unreadable => return Err(invalid("this change cannot be read")),
            WaitingState::Waiting | WaitingState::Refused { .. } => {}
        }
        if !self.is_online {
            change.shown.state = WaitingState::Waiting;
            return Ok(self.result(change_id));
        }
        if let Some(older) = change.based_on.clone() {
            match self.retry_change(&older)? {
                SaveResult::Saved => {}
                SaveResult::Waiting { .. } => return Ok(self.result(change_id)),
                failed => return Ok(failed),
            }
        }
        if let Some(index) = self.position(change_id) {
            let answer = self.changes[index].answer();
            self.settle(change_id, &answer);
        }
        Ok(self.result(change_id))
    }

    fn result(&self, change_id: &str) -> SaveResult {
        let Some(index) = self.position(change_id) else {
            return SaveResult::Saved;
        };
        match self.changes[index].shown.state {
            WaitingState::Refused { reason } => refused(reason),
            WaitingState::Conflict | WaitingState::Unreadable => SaveResult::Conflict,
            WaitingState::Waiting => SaveResult::Waiting {
                change_id: change_id.to_owned(),
            },
        }
    }

    pub(crate) fn discard_change(&mut self, change_id: &str) -> Result<()> {
        self.require_account()?;
        let index = self.position(change_id).ok_or(CoreError::NotFound)?;
        if self.is_locked() {
            return Err(CoreError::AccessUnconfirmed);
        }
        let followers = self.followers(change_id).len();
        if self.changes[index].is_waiting() && followers > 0 {
            return Err(CoreError::WaitingChanges {
                count: i32::try_from(followers).unwrap_or(i32::MAX),
            });
        }
        self.changed = changes_of(&self.changes[index].shown.content);
        self.remove(change_id);
        Ok(())
    }

    pub(crate) fn waiting_changes(&self) -> Result<Vec<WaitingChange>> {
        let mut shown = Vec::new();
        for change in &self.changes {
            let mut entry = change.shown.clone();
            if self.is_locked() {
                entry.title.clear();
                entry.content = WaitingContent::Unknown;
            } else {
                if change.is_waiting() && entry.title == "waiting for plan" {
                    entry.waiting_reason = Some(RefusalReason::PlanLimit);
                }
                self.fit(change, &mut entry.content)?;
            }
            shown.push(entry);
        }
        Ok(shown)
    }

    /// Makes what the user typed fit what is there now, so that the app can open and save it.
    fn fit(&self, change: &Change, typed: &mut WaitingContent) -> Result<()> {
        let now = self.current(change.item).map(|(item, _)| item);
        match typed {
            WaitingContent::ForEvent { .. } => self.fit_event(change, typed)?,
            WaitingContent::ForNote { revision, .. } => {
                *revision = change
                    .after
                    .as_ref()
                    .filter(|_| change.is_waiting())
                    .map(|item| item.revision.to_string());
            }
            WaitingContent::ForTask {
                task_id: Some(_),
                revision,
                draft,
            } => {
                let version = change
                    .after
                    .as_ref()
                    .filter(|_| change.is_waiting())
                    .or(now);
                let Some(Content::Task(task)) = version.map(|item| &item.content) else {
                    return Ok(());
                };
                *revision = version.map(|item| item.revision.to_string());
                if let (Some(typed), Some(Content::Task(base))) = (draft, &change.base) {
                    if !change.is_waiting() {
                        crate::task::fit(typed, &base.draft, &task.draft);
                    }
                }
            }
            WaitingContent::ForContact {
                contact_id: Some(_),
                revision,
                draft,
                photo,
                ..
            } => {
                *revision = None;
                let left = change.after.as_ref();
                let version = if change.is_waiting() { left } else { now };
                let contact = match version.map(|item| &item.content) {
                    Some(Content::Contact(contact))
                        if change.is_waiting() || self.can_change(contact) =>
                    {
                        contact
                    }
                    _ => {
                        // It can only become a new one, with the photo it had.
                        let left = left.map(|item| &item.content);
                        if let (Some(Content::Contact(left)), Some(draft)) = (left, draft) {
                            forget(draft);
                            *photo = match left.photo.clone() {
                                Some(jpeg) => PhotoEdit::Replace { jpeg },
                                None => PhotoEdit::Keep,
                            };
                        }
                        return Ok(());
                    }
                };
                *revision = version.map(|item| item.revision.to_string());
                let Some(draft) = draft else {
                    return Ok(());
                };
                if change.is_waiting() {
                    *draft = contact.draft.clone();
                } else if let Some(Content::Contact(base)) = &change.base {
                    crate::contact::fit(draft, &base.draft, &contact.draft);
                }
            }
            _ => {}
        }
        Ok(())
    }
}

/// What the app has to read again.
fn changes_of(content: &WaitingContent) -> &'static [CoreChange] {
    match content {
        WaitingContent::ForEvent { .. } => crate::EVENT_CHANGES,
        WaitingContent::ForTask { .. } => &[CoreChange::Tasks, CoreChange::Sync],
        WaitingContent::ForContact { .. } => &[CoreChange::Contacts, CoreChange::Sync],
        WaitingContent::ForNote { .. } => &[CoreChange::Notes, CoreChange::Sync],
        WaitingContent::Unknown => &[CoreChange::Sync],
    }
}

fn is_deletion(content: &WaitingContent) -> bool {
    match content {
        WaitingContent::ForEvent { draft, .. } => draft.is_none(),
        WaitingContent::ForTask { draft, .. } => draft.is_none(),
        WaitingContent::ForContact { draft, .. } => draft.is_none(),
        WaitingContent::ForNote { draft, .. } => draft.is_none(),
        WaitingContent::Unknown => false,
    }
}

/// One entry for two edits, if they are about the same thing. `after` is the item with both.
fn folded(
    older: &WaitingContent,
    newer: &WaitingContent,
    after: Option<&Item>,
) -> Option<WaitingContent> {
    let Some(after) = after else {
        return Some(newer.clone());
    };
    match (older, newer) {
        (
            WaitingContent::ForEvent {
                occurrence_id: None,
                ..
            },
            WaitingContent::ForEvent {
                scope: EditScope::AllOccurrences,
                ..
            },
        ) => {
            let Content::Event(event) = &after.content else {
                return None;
            };
            Some(WaitingContent::ForEvent {
                occurrence_id: None,
                revision: None,
                scope: EditScope::AllOccurrences,
                draft: Some(event.draft.clone()),
                schedule_replaced: false,
            })
        }
        (
            WaitingContent::ForEvent {
                occurrence_id: id,
                scope,
                ..
            },
            WaitingContent::ForEvent {
                occurrence_id: same_id,
                scope: same_scope,
                ..
            },
        ) if id == same_id && scope == same_scope => Some(newer.clone()),
        (WaitingContent::ForNote { note_id, .. }, WaitingContent::ForNote { draft, .. }) => {
            Some(WaitingContent::ForNote {
                note_id: note_id.clone(),
                revision: None,
                draft: draft.clone(),
            })
        }
        (WaitingContent::ForTask { task_id, .. }, WaitingContent::ForTask { draft, .. }) => {
            Some(WaitingContent::ForTask {
                task_id: task_id.clone(),
                revision: None,
                draft: draft.clone(),
            })
        }
        (
            WaitingContent::ForContact {
                contact_id,
                photo: old_photo,
                ..
            },
            WaitingContent::ForContact {
                revision, photo, ..
            },
        ) => {
            let mut newer = newer.clone();
            trace(older, &mut newer);
            let WaitingContent::ForContact { draft, .. } = newer else {
                return None;
            };
            Some(WaitingContent::ForContact {
                contact_id: contact_id.clone(),
                revision: revision.clone(),
                draft,
                photo: if *photo == PhotoEdit::Keep {
                    old_photo.clone()
                } else {
                    photo.clone()
                },
                photo_lost: false,
            })
        }
        _ => None,
    }
}

/// Something new has no rows on the server.
fn forget_places(content: &mut WaitingContent) {
    if let WaitingContent::ForContact {
        draft: Some(draft), ..
    } = content
    {
        forget(draft);
    }
}

fn refused(reason: RefusalReason) -> SaveResult {
    SaveResult::Refused {
        reason,
        detail: "refused by the fake".to_owned(),
    }
}

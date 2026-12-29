//! What the user does to events, tasks and contacts: from the call of the app to the answer of the
//! server.
//!
//! A change is stored before it is sent, and as sent before the server can have it. So a crash
//! leaves either nothing or a change that looks for itself on the server before it is sent again.

use super::*;
use crate::queue::{read_name, ItemChange, Record, Version};

mod clearing;
mod importing;
mod items;
mod moving;

/// The type of the local collection that seals a waiting change. It is never uploaded.
const SEALED_CHANGE: &str = "silentsuite.native-change.v1";
// Older apps must treat a guarded deletion as unreadable. Ignoring the
// guard on downgrade would turn it into an unconditional deletion.
const SEALED_MOVE: &str = "silentsuite.native-move.v1";
// Older move readers would ignore the source list cursor and detach new children.
const SEALED_TASK_MOVE: &str = "silentsuite.native-task-move.v1";
/// After that many answers that cannot be used the user is told, as in the web app.
const MOST_TRIES: u32 = 3;
const MOST_REVISION_PAGES: usize = 1000;

/// What the server made of a change.
enum Sent {
    Saved,
    Conflict,
    Refused(RefusalReason),
    PlanLimited,
    /// It may have been saved.
    Unanswered,
    Unsent,
}

/// What became of a change that was sent before.
enum Found {
    /// The items as they were saved.
    Saved(Vec<Item>),
    NotSaved,
    /// Someone else has changed the item since.
    Overtaken,
}

/// The items of a change as the server has them now.
#[derive(Default)]
struct Now {
    items: Vec<Item>,
    /// The UIDs of those it has had and does not know any more.
    gone: Vec<String>,
}

/// An item as the user has opened it.
struct Opened {
    text: String,
    /// `None` if a waiting change made this version.
    base: Option<Version>,
    after: Option<u32>,
}

fn accepted_labels(change: &Change, saved: &[Item]) -> Option<Vec<String>> {
    if change.kind == Kind::Note || (change.kind == Kind::Event && change.draft.is_none()) {
        return None;
    }
    let item = change.items.last()?;
    if !saved.iter().any(|i| i.uid() == item.uid) {
        return None;
    }
    let parsed = crate::kind::Parsed::read(change.kind, item.text.as_deref()?)?;
    let labels = parsed.labels();
    (!labels.is_empty()).then(|| labels.to_vec())
}

impl RealAccount {
    #[cfg(test)]
    pub(crate) fn create_event(
        &mut self,
        draft: &EventDraft,
        change_id: Option<&str>,
    ) -> Result<SaveResult> {
        self.create_event_with_reminder(draft, change_id, None)
    }

    pub(crate) fn create_event_with_reminder(
        &mut self,
        draft: &EventDraft,
        change_id: Option<&str>,
        minutes: Option<i32>,
    ) -> Result<SaveResult> {
        check(draft)?;
        lock(&self.view).require_writable(Kind::Event, &draft.calendar_id)?;
        let replaces = self.replaced(change_id)?;
        if !self.may_create(replaces)? {
            return Ok(self.conflict());
        }
        let open = self.opened()?;
        // A detached occurrence is the second item. The first is its former series.
        let kept = replaces
            .and_then(|id| open.queue.get(id))
            .filter(|change| change.kind == Kind::Event)
            .and_then(|change| change.items.last())
            .and_then(|item| item.text.as_deref());
        let content = with_stamp(|stamp| edit::create_with_reminder(draft, stamp, minutes, kept))?;
        let mut stored = draft.clone();
        // Keep retry indexes relative to this queued document. Otherwise an
        // unsent new alarm would be appended again when saving a copy.
        if minutes.is_some() || stored.reminders.is_some() {
            stored.reminders = Event::read(&content)
                .ok_or(CoreError::NotFound)?
                .import_draft(&draft.calendar_id, &TimeZone::system())
                .reminders;
        }
        let item = open.new_item(&draft.calendar_id, content)?;
        self.save(Change {
            calendar: draft.calendar_id.clone(),
            title: draft.title.clone(),
            draft: Some(stored),
            items: vec![item],
            replaces,
            ..new_change()
        })
    }

    pub(crate) fn update_event(
        &mut self,
        occurrence_id: &str,
        revision: &str,
        draft: &EventDraft,
        scope: EditScope,
        replaces: Option<&str>,
    ) -> Result<SaveResult> {
        // The original revision determines whether a custom zone can be preserved.
        crate::days::check_fields(draft)?;
        let (calendar, uid, key) = read_id(occurrence_id).ok_or(CoreError::NotFound)?;
        lock(&self.view).require_writable(Kind::Event, calendar)?;
        let replaces = self.replaced(replaces)?;
        if scope == EditScope::ThisAndFuture && key.is_none() {
            return Err(edit::unsupported("a series occurrence is required"));
        }
        let scope = scope_of(key, scope);
        let mut draft = draft.clone();
        if replaces.is_some() && scope == EditScope::ThisOccurrence {
            // The rule can have changed after the app read the kept draft.
            let now = lock(&self.view).event_details(occurrence_id, &TimeZone::system())?;
            draft.repeat = now.draft.repeat;
        }
        if draft.calendar_id != calendar {
            lock(&self.view).require_writable(Kind::Event, &draft.calendar_id)?;
            return Err(CoreError::Unsupported {
                detail: "an event cannot move to another calendar yet".to_owned(),
            });
        }
        let open = self.opened()?;
        let Some(opened) = open.version_at(&self.view, calendar, uid, revision)? else {
            return Ok(self.conflict());
        };
        let edited = with_stamp(|stamp| edit::update(&opened.text, key, &draft, scope, stamp))?;
        let (content, separate) = match edited {
            Edited::Content(content, separate) => (content, separate),
            Edited::Refused(reason) => {
                return Ok(SaveResult::Refused {
                    reason,
                    detail: "the repeat rule names the days".to_owned(),
                })
            }
        };
        let moved_to = match (Event::read(&opened.text), Event::read(&content)) {
            (Some(before), Some(after)) if scope == EditScope::AllOccurrences => {
                let key = edit::moved_key(&before, &after, key, &draft, &TimeZone::system());
                Some(crate::view::occurrence_id(calendar, uid, key))
            }
            _ => None,
        };
        let separate = separate.map(|content| open.new_item(calendar, content));
        let separate = separate.transpose()?;
        let mut items = vec![change_of(uid, &opened, Some(content))];
        items.extend(separate);
        self.save(Change {
            calendar: calendar.to_owned(),
            title: draft.title.clone(),
            opened: Some(occurrence_id.to_owned()),
            moved_to,
            scope,
            draft: Some(draft),
            edited: opened.after.map(|_| opened.text),
            items,
            after: opened.after,
            replaces,
            ..new_change()
        })
    }

    pub(crate) fn delete_event(
        &mut self,
        occurrence_id: &str,
        revision: &str,
        scope: EditScope,
        replaces: Option<&str>,
    ) -> Result<SaveResult> {
        let (calendar, uid, key) = read_id(occurrence_id).ok_or(CoreError::NotFound)?;
        lock(&self.view).require_writable(Kind::Event, calendar)?;
        let replaces = self.replaced(replaces)?;
        if scope == EditScope::ThisAndFuture && key.is_none() {
            return Err(edit::unsupported("a series occurrence is required"));
        }
        let scope = scope_of(key, scope);
        let title = lock(&self.view)
            .event_details(occurrence_id, &TimeZone::system())
            .map(|details| details.draft.title);
        let open = self.opened()?;
        let Some(opened) = open.version_at(&self.view, calendar, uid, revision)? else {
            return Ok(self.conflict());
        };
        let content = match (scope, key) {
            (EditScope::ThisAndFuture, Some(key)) => Some(with_stamp(|stamp| {
                edit::truncate(&opened.text, key, stamp)
            })?),
            (EditScope::ThisOccurrence, Some(key)) => {
                Some(with_stamp(|stamp| edit::exclude(&opened.text, key, stamp))?)
            }
            _ => {
                edit::read_for_write(&opened.text)?;
                None
            }
        };
        self.save(Change {
            calendar: calendar.to_owned(),
            title: title?,
            opened: Some(occurrence_id.to_owned()),
            scope,
            items: vec![change_of(uid, &opened, content)],
            edited: opened.after.map(|_| opened.text),
            after: opened.after,
            replaces,
            ..new_change()
        })
    }

    pub(crate) fn retry_change(&mut self, change_id: &str) -> Result<SaveResult> {
        let id = read_change_id(change_id)?;
        let change = self.opened()?.queue.find(id).ok_or(CoreError::NotFound)?;
        if change.state == WaitingState::Unreadable {
            return Err(invalid("this change cannot be read"));
        }
        let kind = change.kind;
        lock(&self.view).require_access()?;
        let open = self.open.as_mut().ok_or(CoreError::NotSignedIn)?;
        let result = open.retry(id, &self.view);
        self.settled(kind, result)
    }

    pub(crate) fn discard_change(&mut self, change_id: &str) -> Result<()> {
        let id = read_change_id(change_id)?;
        let open = self.open.as_mut().ok_or(CoreError::NotSignedIn)?;
        let change = open.queue.find(id).ok_or(CoreError::NotFound)?;
        if lock(&self.view).is_locked {
            return Err(CoreError::AccessUnconfirmed);
        }
        let (kind, followers) = (change.kind, open.queue.followers(id).len());
        if change.is_waiting() && followers > 0 {
            return Err(CoreError::WaitingChanges {
                count: i32::try_from(followers).unwrap_or(i32::MAX),
            });
        }
        open.queue.remove_all(id);
        open.store_queue("", &[]);
        self.show_waiting();
        self.tell(kind.changes());
        Ok(())
    }

    /// Whether the draft of this entry can become something new. If the server still has the whole
    /// event, the task or the contact, there would be two of them.
    fn may_create(&mut self, replaces: Option<u32>) -> Result<bool> {
        let Some(id) = replaces else {
            return Ok(true);
        };
        Ok(self.is_unsaved(id)? && !lock(&self.view).is_still_there(id)?)
    }

    /// The server may have an entry whose answers could not be used. Before its draft becomes a new
    /// item this finds out, because nothing else would keep that from being a second one. False if
    /// it was saved; then the entry is gone.
    fn is_unsaved(&mut self, id: u32) -> Result<bool> {
        let open = self.open.as_mut().ok_or(CoreError::NotSignedIn)?;
        // Those based on another one were never sent, but the first one may have made the item.
        let mut first = id;
        while let Some(older) = open.queue.get(first).and_then(|change| change.after) {
            first = older;
        }
        let sent = open.queue.get(first).filter(|change| change.was_sent());
        // Without its collection nobody sees the old one.
        if !sent.is_some_and(|change| open.collections.contains_key(&change.calendar)) {
            return Ok(true);
        }
        let settled = if open.is_listed {
            open.settle(first, &self.view)
        } else {
            Err(Failure::Offline)
        };
        let is_left = open.queue.get(id).is_some();
        self.show_waiting();
        self.tell(ACCOUNT_CHANGES);
        match settled {
            Ok(()) => Ok(is_left),
            // The server has answered, but nobody knows what it has.
            Err(Failure::Other) => Err(self.report(&Failure::Offline)),
            Err(failure) => Err(self.report(&failure)),
        }
    }

    /// The entry whose kept draft is being saved.
    fn replaced(&self, change_id: Option<&str>) -> Result<Option<u32>> {
        let Some(id) = change_id.map(read_change_id).transpose()? else {
            return Ok(None);
        };
        let change = self.opened()?.queue.find(id).ok_or(CoreError::NotFound)?;
        if change.moved_copy.is_some() {
            return Err(invalid("review the source and copy before moving again"));
        }
        if change.is_waiting() {
            return Err(invalid("this change is still waiting"));
        }
        Ok(Some(id))
    }

    fn save(&mut self, change: Change) -> Result<SaveResult> {
        let open = self.open.as_mut().ok_or(CoreError::NotSignedIn)?;
        let kind = change.kind;
        let result = open.save(change, &self.view);
        self.settled(kind, result)
    }

    /// What the app hears, and what is to be done next.
    fn settled(&mut self, kind: Kind, result: Attempt<SaveResult>) -> Result<SaveResult> {
        if let Some(open) = &mut self.open {
            // Either a change waits, or the next sync brings what is on the server now.
            if !matches!(result, Ok(SaveResult::Saved)) {
                open.hurry();
            }
        }
        let result = result.map_err(|failure| self.report(&failure));
        self.show_waiting();
        self.tell(kind.changes());
        result
    }

    /// The editor's version is out of date, so the next sync comes right away.
    fn conflict(&mut self) -> SaveResult {
        if let Some(open) = &mut self.open {
            open.hurry();
        }
        SaveResult::Conflict
    }

    /// The error for a change that was not made.
    pub(super) fn report(&mut self, failure: &Failure) -> CoreError {
        match failure {
            Failure::SessionEnded => {
                self.stop(failure);
                CoreError::SessionEnded
            }
            Failure::Offline => CoreError::ServerUnreachable {
                detail: "the server cannot be reached".to_owned(),
            },
            Failure::Other => internal("the change cannot be encrypted"),
        }
    }
}

impl Open {
    /// The next sync comes right away, or right after the one that goes on.
    pub(super) fn hurry(&mut self) {
        if self.due.is_some() {
            self.due = Some(Instant::now());
            self.has_new = true;
        }
    }

    // A remembered session must survive a restart, even if opening its file failed.
    // An older queue still on disk needs the same protection after signing in again.
    fn must_store(&self) -> bool {
        self.kept.is_saved.get() || self.copy.has_store() || self.copy.is_unread()
    }

    fn save(&mut self, change: Change, view: &SharedView) -> Attempt<SaveResult> {
        let host = TimeZone::system();
        let before = self.queue.clone();
        // It has to wait for the one it is based on, so it may as well become a part of that.
        if let Some(id) = self.queue.fold_in(&change, &host) {
            if !self.store_queue("", &[]) && self.must_store() {
                return Ok(self.not_stored(before));
            }
            return Ok(self.result(id));
        }
        let (calendar, has_older) = (change.calendar.clone(), change.after.is_some());
        let id = self.queue.add(change);
        if has_older || !self.is_connected {
            // The next sync sends it.
            self.queue.drop_replaced(id);
            if !self.store_queue("", &[]) && self.must_store() {
                return Ok(self.not_stored(before));
            }
            return Ok(self.result(id));
        }

        let Some(items) = self.make(id) else {
            self.queue.remove(id);
            return Err(Failure::Other);
        };
        if !self.store_queue("", &[]) && self.must_store() {
            return Ok(self.not_stored(before));
        }
        let sent = match self.send(id, &calendar, &items) {
            // A definite conflict followed by an offline refresh. No retry went out.
            Err(Failure::Offline) => {
                self.is_connected = false;
                Ok(Sent::Unsent)
            }
            result => result,
        };
        if matches!(&sent, Ok(Sent::Conflict | Sent::Refused(_)) | Err(_)) {
            // The editor still has what the user typed. The entry this was to replace stays.
            self.queue.remove(id);
            self.store_queue("", &[]);
        }
        match sent? {
            Sent::Saved => {
                self.accept_as_sent(id, items, view);
                return Ok(SaveResult::Saved);
            }
            Sent::Conflict => return Ok(SaveResult::Conflict),
            Sent::Refused(reason) => return Ok(refused(reason)),
            Sent::PlanLimited => self.wait_for_plan(id, false),
            Sent::Unsent => self.queue.unsend(id),
            Sent::Unanswered => {}
        }
        self.queue.drop_replaced(id);
        self.store_queue("", &[]);
        Ok(self.result(id))
    }

    /// Nothing has changed.
    fn not_stored(&mut self, before: Queue) -> SaveResult {
        self.queue = before;
        refused(RefusalReason::NotStored)
    }

    /// What the app hears of a change that was in the queue.
    fn result(&self, id: u32) -> SaveResult {
        let Some(change) = self.queue.get(id) else {
            return SaveResult::Saved;
        };
        match change.state {
            WaitingState::Waiting => SaveResult::Waiting {
                change_id: change.name(),
            },
            WaitingState::Refused { reason } => refused(reason),
            WaitingState::Conflict | WaitingState::Unreadable => SaveResult::Conflict,
        }
    }

    /// Sends it again, first what it is based on.
    fn retry(&mut self, id: u32, view: &SharedView) -> Attempt<SaveResult> {
        let Some(change) = self.queue.get(id) else {
            return Ok(SaveResult::Saved);
        };
        let state = change.state;
        // A refused split needs fresh consent even when retrying a later
        // change that depends on it. Do not silently truncate the original.
        if (change.scope == EditScope::ThisAndFuture || change.moved_copy.is_some())
            && !change.is_waiting()
        {
            return Ok(SaveResult::Conflict);
        }
        if matches!(state, WaitingState::Conflict | WaitingState::Unreadable) {
            return Ok(SaveResult::Conflict);
        }
        if let Some(older) = change.after {
            let result = self.retry(older, view)?;
            match result {
                SaveResult::Saved => {}
                SaveResult::Waiting { .. } => {
                    self.wait_again(id);
                    return Ok(self.result(id));
                }
                failed => return Ok(failed),
            }
        }
        self.wait_again(id);
        if self.is_listed {
            match self.attempt(id, view) {
                Err(Failure::Offline) => self.is_connected = false,
                attempted => attempted?,
            }
        }
        Ok(self.result(id))
    }

    fn wait_again(&mut self, id: u32) {
        if self
            .queue
            .get(id)
            .is_some_and(|change| !change.is_waiting())
        {
            if let Some(change) = self.queue.edit(id) {
                change.state = WaitingState::Waiting;
                change.waiting_reason = None;
            }
            self.store_queue("", &[]);
        }
    }

    /// Sends one that waits, if that can be done now. What becomes of it is in the queue then. An
    /// error is only about the connection or the session.
    pub(super) fn attempt(&mut self, id: u32, view: &SharedView) -> Attempt<()> {
        let Some(change) = self.queue.get(id) else {
            return Ok(());
        };
        if !change.is_waiting() || change.after.is_some() {
            return Ok(());
        }
        let calendar = change.calendar.clone();
        let was_sent = change.was_sent();
        let not_writable = WaitingState::Refused {
            reason: RefusalReason::NotWritable,
        };
        if !self.collections.contains_key(&calendar) {
            self.fail(id, not_writable, !was_sent);
            return Ok(());
        }
        if was_sent && !self.look_for(id, view)? {
            return Ok(());
        }
        let can_write = {
            let view = lock(view);
            if view.require_access().is_err() {
                return Ok(());
            }
            let calendar = view.collections.get(&calendar);
            calendar.is_some_and(|calendar| view.list_writable(calendar))
        };
        if !can_write {
            self.fail(id, not_writable, true);
            return Ok(());
        }
        let Some(items) = self.make(id) else {
            self.count_try(id);
            return Ok(());
        };
        let is_in_file = self.queue.get(id).is_some_and(|change| change.is_stored);
        if !was_sent && !self.store_queue("", &[]) && (is_in_file || self.must_store()) {
            // After a crash nobody would know that the server may have it.
            self.queue.unsend(id);
            return Ok(());
        }
        let conflict = WaitingState::Conflict;
        let sent = self.send(id, &calendar, &items)?;
        // Only answers in a row count.
        if self.queue.get(id).is_some_and(|change| change.tries > 0) {
            if let Some(change) = self.queue.edit(id) {
                change.tries = 0;
            }
        }
        match sent {
            Sent::Saved => self.accept_as_sent(id, items, view),
            Sent::Conflict if was_sent => {
                // The first request may have arrived after all.
                if self.look_for(id, view)? {
                    self.fail(id, conflict, true);
                }
            }
            Sent::Conflict => self.fail(id, conflict, true),
            Sent::Refused(reason) => self.fail(id, WaitingState::Refused { reason }, true),
            Sent::PlanLimited => {
                self.wait_for_plan(id, was_sent);
                self.store_queue("", &[]);
            }
            Sent::Unanswered => {
                let change = self.queue.edit(id);
                if change.and_then(|c| c.waiting_reason.take()).is_some() {
                    self.store_queue("", &[]);
                }
                if !self.is_connected {
                    return Err(Failure::Offline);
                }
            }
            Sent::Unsent => {
                if !was_sent {
                    self.queue.unsend(id);
                    self.store_queue("", &[]);
                }
                return Err(Failure::Offline);
            }
        }
        Ok(())
    }

    /// Finds out what became of a change that was sent. True if it was not saved and can be sent
    /// again. Otherwise it is settled, or there was no answer that says so.
    fn look_for(&mut self, id: u32, view: &SharedView) -> Attempt<bool> {
        let mut now = Now::default();
        let found = match self.find(id, &mut now) {
            Err(Failure::Other) => {
                self.count_try(id);
                return Ok(false);
            }
            found => found?,
        };
        match found {
            Found::Saved(saved) => self.accept(id, &saved, &now, view),
            Found::NotSaved => return Ok(true),
            Found::Overtaken => {
                self.fail(id, WaitingState::Conflict, true);
                let calendar = self.queue.get(id).map(|change| change.calendar.clone());
                self.show_items(&calendar.unwrap_or_default(), &now, view);
            }
        }
        Ok(false)
    }

    /// Finds out what became of a change that was sent. If the item alone cannot be read, all of its
    /// collection is read again.
    fn settle(&mut self, id: u32, view: &SharedView) -> Attempt<()> {
        if self.look_for(id, view)? {
            return Ok(());
        }
        let Some(change) = self.queue.get(id).filter(|change| change.was_sent()) else {
            return Ok(());
        };
        let (collection, item) = (change.calendar.clone(), &change.items[0]);
        let (uid, is_new) = (item.uid.clone(), item.is_new());
        self.list_collections(view)?;
        while !self.next_page(&collection, view)?.done {}
        lock(view).was_read(&collection);
        let synced = self.collections.get(&collection);
        if is_new && synced.is_some_and(|synced| synced.items.contains_key(&uid)) {
            // Someone may have changed it since, so nothing goes on from what was sent.
            self.accept(id, &[], &Now::default(), view);
        }
        Ok(())
    }

    fn wait_for_plan(&mut self, id: u32, was_sent: bool) {
        // A refusal of this attempt says nothing about an earlier lost reply.
        if !was_sent {
            self.queue.unsend(id);
        }
        if let Some(change) = self.queue.edit(id) {
            change.waiting_reason = Some(RefusalReason::PlanLimit);
        }
    }

    /// An answer that cannot be used. It may be right the next time, but not forever.
    pub(super) fn count_try(&mut self, id: u32) {
        let Some(change) = self.queue.edit(id) else {
            return;
        };
        change.tries += 1;
        if change.tries >= MOST_TRIES {
            let reason = RefusalReason::Server;
            self.fail(id, WaitingState::Refused { reason }, false);
        } else {
            self.store_queue("", &[]);
        }
    }

    fn fail(&mut self, id: u32, state: WaitingState, is_unsaved: bool) {
        self.queue.fail(id, state, is_unsaved, &TimeZone::system());
        self.store_queue("", &[]);
    }

    /// Nobody can have changed the items since.
    fn accept_as_sent(&mut self, id: u32, items: Vec<Item>, view: &SharedView) {
        let now = Now {
            items,
            gone: Vec::new(),
        };
        self.accept(id, &now.items, &now, view);
    }

    /// The server has the change. `saved` are its items as they were saved.
    fn accept(&mut self, id: u32, saved: &[Item], now: &Now, view: &SharedView) {
        let Some(change) = self.queue.get(id) else {
            return;
        };
        let calendar = change.calendar.clone();
        let mut versions = Vec::new();
        for item in saved {
            let text = change.items.iter().find(|one| one.uid == item.uid());
            let text = text.and_then(|one| one.text.clone());
            let name = (item.uid().to_owned(), change.revision());
            self.accepted.insert(name, item.etag().to_owned());
            let record = self
                .items_of(&calendar)
                .ok()
                .and_then(|items| items.cache_save_with_content(item).ok());
            if let (Some(text), Some(record)) = (text, record) {
                let version = Version {
                    record: Record(record),
                    revision: Some(item.etag().to_owned()),
                    text,
                };
                versions.push((item.uid().to_owned(), version));
            }
        }
        // A save and delivery after restart both end here. Never count an
        // unconfirmed outcome or the series left after deleting a day.
        if self.next_check.is_none() {
            if let Some(labels) = accepted_labels(change, saved) {
                self.label_uses.push((change.kind, labels, super::now()));
            }
        }
        self.queue.accept(id, &versions);
        self.show_items(&calendar, now, view);
    }

    /// Takes over what the server has now. What the queue says of it is stored in the same step.
    fn show_items(&mut self, calendar: &str, now: &Now, view: &SharedView) {
        let mut view = lock(view);
        let synced = self.collections.get_mut(calendar);
        if let Some((synced, shown)) = synced.zip(view.collections.get_mut(calendar)) {
            for item in &now.items {
                take_in(item, synced, shown);
            }
            for uid in &now.gone {
                synced.items.remove(uid);
                shown.items.remove(uid);
            }
        }
        drop(view);
        let items = now.items.iter().map(Item::uid);
        let uids: Vec<&str> = items.chain(now.gone.iter().map(String::as_str)).collect();
        self.store_queue(calendar, &uids);
    }

    /// Makes the items to send, or takes those that were sent before.
    fn make(&mut self, id: u32) -> Option<Vec<Item>> {
        let change = self.queue.get(id)?;
        let manager = self.items_of(&change.calendar).ok()?;
        let is_note = change.kind == Kind::Note;
        let make = |change: &ItemChange| {
            if let Some(sent) = &change.sent {
                return manager.cache_load(&sent.0).ok();
            }
            let base = change.base.as_ref()?;
            let mut item = manager.cache_load(&base.record.0).ok()?;
            match &change.text {
                // A moved note starts with its exact source metadata. Reuse
                // it even after an unsent attempt, unless a later edit folded in.
                Some(text) if is_note && change.is_new() && text == &base.text => {}
                Some(text) if is_note => crate::note::Pending::read(text)?.apply(&mut item)?,
                Some(text) => item.set_content(text.as_bytes()).ok()?,
                None => item.delete().ok()?,
            }
            Some(item)
        };
        let items: Option<Vec<Item>> = change.items.iter().map(make).collect();
        let items = items?;
        let records = items.iter().map(|item| {
            let record = manager.cache_save_with_content(item).ok()?;
            Some(Record(record))
        });
        let records: Vec<Record> = records.collect::<Option<_>>()?;
        if let Some(change) = self.queue.edit(id) {
            for (item, record) in change.items.iter_mut().zip(records) {
                item.sent = Some(record);
            }
        }
        Some(items)
    }

    /// The server takes all items or none, and only if each is still at the revision it is based
    /// on. An error is only the end of the session.
    fn send(&mut self, id: u32, calendar: &str, items: &[Item]) -> Attempt<Sent> {
        let sent = self.send_checked(id, calendar, items)?;
        // A plan limit can clear after an upgrade or deletion. A refused
        // split or move, however, always requires a fresh decision.
        if matches!(sent, Sent::Refused(RefusalReason::PlanLimit))
            && self.kept.signed_in.borrow().server.hosted
            && self.queue.get(id).is_some_and(|change| {
                change.scope != EditScope::ThisAndFuture && change.moved_copy.is_none()
            })
        {
            return Ok(Sent::PlanLimited);
        }
        Ok(sent)
    }

    fn send_checked(&mut self, id: u32, calendar: &str, items: &[Item]) -> Attempt<Sent> {
        // A server can accept an item in a deleted list. Bind the transaction to
        // the list revision we actually read, even for an offline creation.
        let known = self.collections.get(calendar).ok_or(Failure::Other)?;
        let root = known.collection.item().map_err(|_| Failure::Other)?;
        if self.queue.get(id).is_some_and(|c| c.moved_copy.is_some()) {
            // Never use the generic list-rename retry for a move: that
            // would send another deletion without rechecking the copy.
            if !self.copy_is_live(id)? {
                return Ok(Sent::Conflict);
            }
            let change = self.queue.get(id).ok_or(Failure::Other)?;
            if change.kind == Kind::Task {
                let token = change
                    .moved_copy
                    .as_ref()
                    .and_then(|copy| copy.source_token.clone());
                let Some(token) = token.filter(|value| !value.is_empty()) else {
                    return Ok(Sent::Conflict);
                };
                let options = FetchOptions::new().stoken(Some(&token));
                return self.transaction_with(calendar, items, &root, Some(&options));
            }
            return self.transaction(calendar, items, &root);
        }
        let sent = self.transaction(calendar, items, &root)?;
        if !matches!(sent, Sent::Conflict) {
            return Ok(sent);
        }

        // A rename alone need not lose an edit. Refresh the list and item,
        // keeping the original item revisions on the single retry.
        self.hurry();
        let manager = self
            .account
            .collection_manager()
            .map_err(|_| Failure::Other)?;
        let fresh = match manager.fetch(calendar, None) {
            Err(SdkError::NotFound(_)) => return Ok(Sent::Refused(RefusalReason::NotWritable)),
            result => result.map_err(|error| self.failure(&error))?,
        };
        let verified = contained(|| fresh.verify().unwrap_or(false));
        if fresh.uid() != calendar || verified != Some(true) {
            return Err(Failure::Other);
        }
        self.admit(std::slice::from_ref(&fresh))?;
        let kind = self.queue.get(id).ok_or(Failure::Other)?.kind;
        if fresh.is_deleted()
            || kind_of(&fresh) != Some(kind)
            || fresh.access_level() == CollectionAccessLevel::ReadOnly
            || (kind == Kind::Event && birthdays(&fresh).is_some())
        {
            return Ok(Sent::Refused(RefusalReason::NotWritable));
        }
        if fresh.etag() == root.etag() {
            return Ok(Sent::Conflict);
        }
        if !matches!(self.find(id, &mut Now::default())?, Found::NotSaved) {
            return Ok(Sent::Conflict);
        }
        let root = fresh.item().map_err(|_| Failure::Other)?;
        self.transaction(calendar, items, &root)
    }

    fn transaction(&mut self, calendar: &str, items: &[Item], root: &Item) -> Attempt<Sent> {
        self.transaction_with(calendar, items, root, None)
    }

    fn transaction_with(
        &mut self,
        calendar: &str,
        items: &[Item],
        root: &Item,
        options: Option<&FetchOptions>,
    ) -> Attempt<Sent> {
        let manager = self.items_of(calendar).map_err(|_| Failure::Other)?;
        let deps = std::iter::once(root);
        let Err(error) = manager.transaction_deps(items.iter(), deps, options) else {
            return Ok(Sent::Saved);
        };
        let failure = self.failure(&error);
        if matches!(failure, Failure::SessionEnded) {
            return Err(failure);
        }
        if matches!(failure, Failure::Offline) {
            self.is_connected = false;
        }
        if self.session.last_was_unanswered() {
            return Ok(Sent::Unanswered);
        }
        Ok(match (failure, error) {
            (Failure::Offline, _) => Sent::Unsent,
            (_, SdkError::Conflict(_)) => Sent::Conflict,
            (_, SdkError::NotFound(_)) => Sent::Refused(RefusalReason::NotWritable),
            _ => Sent::Refused(match self.session.refusal().as_deref() {
                Some("hosted_limit") => RefusalReason::PlanLimit,
                Some("no_write_access") => RefusalReason::NotWritable,
                _ => RefusalReason::Server,
            }),
        })
    }

    /// Looks for what was sent.
    fn find(&self, id: u32, server: &mut Now) -> Attempt<Found> {
        let change = self.queue.get(id).ok_or(Failure::Other)?;
        let manager = self.items_of(&change.calendar);
        let manager = manager.map_err(|_| Failure::Other)?;
        let (mut saved, mut is_overtaken) = (Vec::new(), false);
        for item in &change.items {
            let sent = item.sent.as_ref().ok_or(Failure::Other)?;
            let sent = manager.cache_load(&sent.0).map_err(|_| Failure::Other)?;
            let base = item.base.as_ref().and_then(|base| base.revision.as_deref());
            let now = match manager.fetch(&item.uid, None) {
                Err(SdkError::NotFound(_)) if base.is_none() => continue,
                Err(SdkError::NotFound(_)) => {
                    // Someone has deleted it for good.
                    is_overtaken |= item.text.is_some();
                    server.gone.push(item.uid.clone());
                    continue;
                }
                now => now.map_err(|error| self.failure(&error))?,
            };
            let is_deleted = item.text.is_none() && now.is_deleted();
            if now.etag() == sent.etag() || is_deleted {
                saved.push(now.clone());
            } else if Some(now.etag()) != base {
                // It may have been saved and then changed again.
                match self.older(&manager, &now, sent.etag(), base)? {
                    Some(old) => saved.push(old),
                    None => is_overtaken = true,
                }
            }
            server.items.push(now);
        }
        let is_gone = server.items.is_empty() && change.items[0].text.is_none();
        Ok(if !saved.is_empty() || is_gone {
            Found::Saved(saved)
        } else if is_overtaken {
            Found::Overtaken
        } else {
            Found::NotSaved
        })
    }

    /// The revision of an item that was sent, looked for from the newest one back to its base.
    fn older(
        &self,
        manager: &ItemManager,
        item: &Item,
        sent: &str,
        base: Option<&str>,
    ) -> Attempt<Option<Item>> {
        let mut last: Option<String> = None;
        for _ in 0..MOST_REVISION_PAGES {
            let options = FetchOptions::new().iterator(last.as_deref());
            let page = manager.item_revisions(item, Some(&options));
            let page = page.map_err(|error| self.failure(&error))?;
            for old in page.data() {
                if old.etag() == sent {
                    return Ok(Some(old.clone()));
                }
                if Some(old.etag()) == base {
                    return Ok(None);
                }
            }
            if page.done() {
                return Ok(None);
            }
            let next = page.iterator().map(str::to_owned);
            if next.is_none() || next == last {
                break;
            }
            last = next;
        }
        Err(Failure::Other)
    }

    /// What the editor read. `None` if it has changed since. The change is made to this version and
    /// never to a fresh copy from the server, which would hide a conflict.
    fn version_at(
        &self,
        view: &SharedView,
        calendar: &str,
        uid: &str,
        revision: &str,
    ) -> Result<Option<Opened>> {
        if let Some(change) = self.queue.last_waiting(calendar, uid) {
            let mut items = change.items.iter();
            let text = items
                .find(|item| item.uid == uid)
                .and_then(|item| item.text.clone());
            let text = text.ok_or(CoreError::NotFound)?;
            return Ok((change.revision() == revision).then_some(Opened {
                text,
                base: None,
                after: Some(change.id),
            }));
        }
        let synced = self.collections.get(calendar);
        let item = synced.and_then(|synced| synced.items.get(uid));
        let item = item.ok_or_else(|| lock(view).absent(calendar))?;
        let name = (uid.to_owned(), revision.to_owned());
        // The editor was opened while the change that made this version was still waiting.
        let accepted = self.accepted.get(&name).map(String::as_str);
        if item.etag() != revision && Some(item.etag()) != accepted {
            return Ok(None);
        }
        let text = content_of(item)
            .and_then(|content| String::from_utf8(content).ok())
            .ok_or_else(|| internal("this cannot be read"))?;
        let text = if synced.is_some_and(|one| kind_of(&one.collection) == Some(Kind::Note)) {
            let meta = contained(|| item.meta_raw().ok()).flatten();
            let note = meta.as_deref().and_then(crate::note::Metadata::read);
            let note = note.ok_or(CoreError::NotFound)?;
            let draft = NoteDraft {
                notebook_id: calendar.to_owned(),
                title: note.title,
                text,
            };
            crate::note::Pending::encode(&draft, note.edited_ms)?
        } else {
            text
        };
        let record = self.items_of(calendar)?.cache_save_with_content(item);
        let record = record.map_err(|_| internal("this cannot be stored"))?;
        Ok(Some(Opened {
            text: text.clone(),
            base: Some(Version {
                record: Record(record),
                revision: Some(item.etag().to_owned()),
                text,
            }),
            after: None,
        }))
    }

    fn new_item(&self, calendar: &str, content: String) -> Result<ItemChange> {
        let cannot = |_| internal("this cannot be encrypted");
        let items = self.items_of(calendar)?;
        let mut meta = ItemMetadata::new();
        let mut item = items.create(&meta, content.as_bytes()).map_err(cannot)?;
        // As the web app does. Other clients expect a name.
        meta.set_name(Some(item.uid()));
        meta.set_mtime(Some(now()));
        item.set_meta(&meta).map_err(cannot)?;
        let record = items.cache_save_with_content(&item).map_err(cannot)?;
        Ok(ItemChange {
            uid: item.uid().to_owned(),
            base: Some(Version {
                record: Record(record),
                revision: None,
                text: String::new(),
            }),
            text: Some(content),
            sent: None,
        })
    }

    /// Writes what is new in the queue, and in the same step what is here now of the items with these
    /// UIDs. False if the queue could not be stored.
    pub(super) fn store_queue(&mut self, calendar: &str, uids: &[&str]) -> bool {
        let sealed = self.queue.unwritten().map(|(id, change)| match change {
            Some(change) => Some((id, Some(seal(&self.account, change)?))),
            None => Some((id, None)),
        });
        let sealed: Option<Vec<(u32, Option<Vec<u8>>)>> = sealed.collect();
        let changes = |copy: &Writer| -> rusqlite::Result<()> {
            for (id, sealed) in sealed.iter().flatten() {
                match sealed {
                    Some(sealed) => copy.put_change(*id, sealed)?,
                    None => copy.remove_change(*id)?,
                }
            }
            Ok(())
        };
        let synced = self
            .collections
            .get(calendar)
            .zip(self.items_of(calendar).ok());
        let copied = |copy: &Writer| -> rusqlite::Result<()> {
            match &synced {
                Some((synced, manager)) => write_items(copy, manager, synced, uids.iter().copied()),
                None => Ok(()),
            }
        };
        let is_stored = self.copy.write_both(changes, copied) && sealed.is_some();
        if is_stored {
            self.queue.set_written();
        }
        if self.queue.is_empty() {
            self.copy.close_if_unused();
        }
        is_stored
    }
}

fn sealed_kind(change: &Change) -> &'static str {
    match (change.moved_copy.is_some(), change.kind) {
        (false, _) => SEALED_CHANGE,
        (true, Kind::Task) => SEALED_TASK_MOVE,
        (true, _) => SEALED_MOVE,
    }
}

/// `None` if it cannot be encrypted.
fn seal(account: &etebase::Account, change: &Change) -> Option<Vec<u8>> {
    let content = serde_json::to_vec(change).ok()?;
    let manager = account.collection_manager().ok()?;
    let kind = sealed_kind(change);
    let sealed = manager.create_raw(kind, &[], &content).ok()?;
    manager.cache_save_with_content(&sealed).ok()
}

/// `None` if this account has not sealed it.
pub(super) fn unseal(account: &etebase::Account, sealed: &[u8]) -> Option<Change> {
    let open = || {
        let manager = account.collection_manager().ok()?;
        let sealed = manager.cache_load(sealed).ok()?;
        let is_whole = matches!(sealed.verify(), Ok(true));
        let kind = sealed.collection_type().ok()?;
        if !is_whole
            || !matches!(
                kind.as_str(),
                SEALED_CHANGE | SEALED_MOVE | SEALED_TASK_MOVE
            )
        {
            return None;
        }
        let change: Change = serde_json::from_slice(&sealed.content().ok()?).ok()?;
        (kind == sealed_kind(&change)).then_some(change)
    };
    contained(open).flatten()
}

fn new_change() -> Change {
    Change {
        state: WaitingState::Waiting,
        is_stored: false,
        ..Change::unreadable(0)
    }
}

fn change_of(uid: &str, opened: &Opened, text: Option<String>) -> ItemChange {
    ItemChange {
        uid: uid.to_owned(),
        base: opened.base.clone(),
        text,
        sent: None,
    }
}

/// An event that does not repeat is always meant as a whole.
fn scope_of(key: Option<i64>, scope: EditScope) -> EditScope {
    if key.is_some() {
        scope
    } else {
        EditScope::AllOccurrences
    }
}

fn refused(reason: RefusalReason) -> SaveResult {
    SaveResult::Refused {
        reason,
        detail: "the change was not saved".to_owned(),
    }
}

fn read_change_id(id: &str) -> Result<u32> {
    read_name(id).ok_or(CoreError::NotFound)
}

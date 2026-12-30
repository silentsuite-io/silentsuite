//! An item cannot be transacted across two collection keys. Confirm the
//! destination first, then delete at the original revision only while the
//! same destination item and list still exist.
use super::*;
use crate::queue::MovedCopy;

impl Open {
    fn live_revision(&self, kind: Kind, proof: &MovedCopy) -> Attempt<bool> {
        let collections = self
            .account
            .collection_manager()
            .map_err(|e| self.failure(&e))?;
        let root = match collections.fetch(&proof.list, None) {
            Err(SdkError::NotFound(_)) => return Ok(false),
            reply => reply.map_err(|e| self.failure(&e))?,
        };
        if root.uid() != proof.list
            || root.is_deleted()
            || !matches!(root.verify(), Ok(true))
            || kind_of(&root) != Some(kind)
            || root.access_level() != CollectionAccessLevel::Admin
            || (kind == Kind::Event && birthdays(&root).is_some())
        {
            return Ok(false);
        }
        let manager = collections
            .item_manager(&root)
            .map_err(|e| self.failure(&e))?;
        let item = match manager.fetch(&proof.uid, None) {
            Err(SdkError::NotFound(_)) => return Ok(false),
            reply => reply.map_err(|e| self.failure(&e))?,
        };
        Ok(item.uid() == proof.uid
            && item.etag() == proof.revision
            && !item.is_deleted()
            && content_of(&item).is_some())
    }

    // Only the immediate, definite refusal path may take back an untouched
    // copy. Never enqueue compensation: a later retry could delete the
    // last remaining version after the user has left the editor.
    fn retract(
        &mut self,
        kind: Kind,
        original: &MovedCopy,
        copy: &MovedCopy,
        view: &SharedView,
    ) -> Attempt<bool> {
        let target = self.collections.get(&copy.list).ok_or(Failure::Other)?;
        let Some(mut item) = target.items.get(&copy.uid).cloned() else {
            return Ok(false);
        };
        if item.etag() != copy.revision || !self.live_revision(kind, original)? {
            return Ok(false);
        }
        let root = target.collection.item().map_err(|_| Failure::Other)?;
        item.delete().map_err(|_| Failure::Other)?;
        let items = std::slice::from_ref(&item);
        if !matches!(self.transaction(&copy.list, items, &root)?, Sent::Saved) {
            return Ok(false);
        }
        let now = Now {
            items: vec![item],
            gone: Vec::new(),
        };
        self.show_items(&copy.list, &now, view);
        Ok(true)
    }

    pub(super) fn copy_is_live(&self, id: u32) -> Attempt<bool> {
        let change = self.queue.get(id).ok_or(Failure::Other)?;
        let proof = change.moved_copy.as_ref().ok_or(Failure::Other)?;
        if change.items.len() != 1
            || change.left().is_some()
            || change.calendar == proof.list
            || self.kept.signed_in.borrow().server.hosted
            || self.queue.has_unreadable()
            || self.queue.shown().any(|other| other.calendar == proof.list)
        {
            return Ok(false);
        }
        self.live_revision(change.kind, proof)
    }
}

impl RealAccount {
    pub(crate) fn move_event(
        &mut self,
        id: &str,
        revision: &str,
        draft: EventDraft,
    ) -> Result<MoveResult> {
        let (source, uid, key) = read_id(id).ok_or(CoreError::NotFound)?;
        let target = &draft.calendar_id;
        self.check_move(ListKind::Event, source, target)?;
        crate::days::check_fields(&draft)?;
        let open = self.opened()?;
        let Some(opened) = open.version_at(&self.view, source, uid, revision)? else {
            return Ok(MoveResult::Conflict);
        };
        let event = edit::read_for_write(&opened.text)?;
        let host = TimeZone::system();
        let shown = event.occurrence(key, &host).ok_or(CoreError::NotFound)?;
        if !shown.can_move() || opened.after.is_some() {
            return Err(edit::unsupported("cannot move this series"));
        }
        let scope = EditScope::AllOccurrences;
        let edited = with_stamp(|stamp| edit::update(&opened.text, key, &draft, scope, stamp))?;
        let Edited::Content(content, None) = edited else {
            return Err(edit::unsupported("review the repeat days before moving"));
        };
        let after = Event::read(&content).ok_or(CoreError::NotFound)?;
        let moved = edit::moved_key(&event, &after, key, &draft, &host);
        let file_id = crate::import::key(ListKind::Event, &content)
            .ok_or_else(|| edit::unsupported("missing event identity"))?;
        let index = self.import_index(ListKind::Event, target)?;
        if index.contains_key(&file_id) {
            return Ok(MoveResult::Conflict);
        }
        let item = open.new_item(target, content)?;
        let to = item.uid.clone();
        let item_id = crate::view::occurrence_id(target, &to, moved);
        let copy = Change {
            calendar: target.clone(),
            title: draft.title.clone(),
            draft: Some(draft),
            items: vec![item],
            ..new_change()
        };
        self.move_copy((source, uid), id, &opened, copy, item_id, None)
    }

    pub(crate) fn move_task(
        &mut self,
        id: &str,
        revision: &str,
        draft: TaskDraft,
    ) -> Result<MoveResult> {
        let (source, uid) = crate::view::items::read_item_id(id).ok_or(CoreError::NotFound)?;
        let target = &draft.list_id;
        let token = self.check_move(ListKind::Task, source, target)?;
        if token.as_deref().is_none_or(str::is_empty) {
            return Err(CoreError::AccessUnconfirmed);
        }
        let open = self.opened()?;
        let Some(opened) = open.version_at(&self.view, source, uid, revision)? else {
            return Ok(MoveResult::Conflict);
        };
        let details = lock(&self.view).task_details(id)?;
        if details.has_relations || !details.can_write || opened.after.is_some() {
            return Err(edit::unsupported("cannot move a linked or read-only task"));
        }
        let key = crate::import::key(ListKind::Task, &opened.text)
            .ok_or_else(|| edit::unsupported("missing task identity"))?;
        if self
            .import_index(ListKind::Task, target)?
            .contains_key(&key)
        {
            return Ok(MoveResult::Conflict);
        }
        let mut before = details.draft;
        before.list_id.clone_from(target);
        let content = if before == draft {
            opened.text.clone()
        } else {
            let mut typed = crate::task::checked(draft.clone())?;
            crate::task::editor_dates(&mut typed, Some(&before), details.repeats)?;
            with_stamp(|stamp| crate::task::update(&opened.text, &typed, stamp))?
        };
        let item = open.new_item(target, content)?;
        let item_id = crate::view::items::item_id(target, &item.uid);
        let copy = Change {
            kind: Kind::Task,
            calendar: draft.list_id,
            title: draft.title,
            items: vec![item],
            ..new_change()
        };
        let result = self.move_copy((source, uid), id, &opened, copy, item_id, token)?;
        if matches!(result, MoveResult::Saved { .. }) {
            // The local source no longer contains the deleted task, but the next
            // cursor check would still see its deletion. Refresh before another
            // move. A refresh failure cannot undo the confirmed move.
            let _ = self.sync_now();
        }
        Ok(result)
    }

    pub(crate) fn move_note(
        &mut self,
        id: &str,
        revision: &str,
        target: &str,
    ) -> Result<MoveResult> {
        let (source, uid) = crate::view::items::read_item_id(id).ok_or(CoreError::NotFound)?;
        self.check_move(ListKind::Note, source, target)?;
        let open = self.opened()?;
        let Some(opened) = open.version_at(&self.view, source, uid, revision)? else {
            return Ok(MoveResult::Conflict);
        };
        let note = crate::note::Pending::read(&opened.text).ok_or(CoreError::NotFound)?;
        // Moving is not editing. Copy every metadata field from the same
        // revision, including the original edit time and unknown extensions.
        let current = open
            .collections
            .get(source)
            .and_then(|list| list.items.get(uid));
        let meta = current
            .ok_or(CoreError::NotFound)?
            .meta_raw()
            .map_err(|_| invalid("unreadable note"))?;
        let manager = open.items_of(target)?;
        let mut item = open.new_item(target, note.text)?;
        let base = item.base.as_mut().ok_or(CoreError::NotFound)?;
        let cannot = |_| internal("this note cannot be copied");
        let mut raw = manager.cache_load(&base.record.0).map_err(cannot)?;
        raw.set_meta_raw(&meta).map_err(cannot)?;
        base.record = Record(manager.cache_save_with_content(&raw).map_err(cannot)?);
        base.text.clone_from(&opened.text);
        item.text = Some(opened.text.clone());
        let item_id = crate::view::items::item_id(target, &item.uid);
        let copy = Change {
            kind: Kind::Note,
            calendar: target.to_owned(),
            title: note.title,
            items: vec![item],
            ..new_change()
        };
        self.move_copy((source, uid), id, &opened, copy, item_id, None)
    }

    fn check_move(&mut self, kind: ListKind, source: &str, target: &str) -> Result<Option<String>> {
        if source == target || self.opened()?.kept.signed_in.borrow().server.hosted {
            return Err(edit::unsupported("choose another list on your own server"));
        }
        for list in [source, target] {
            if !self.list_controls(list)?.can_edit {
                return Err(CoreError::ReadOnly);
            }
        }
        if self.opened()?.import.is_some() {
            return Err(CoreError::AccessUnconfirmed);
        }
        let token = self.check_transfer(kind, source)?;
        self.check_transfer(kind, target)?;
        Ok(token)
    }

    fn move_copy(
        &mut self,
        (source, uid): (&str, &str),
        id: &str,
        opened: &Opened,
        copy: Change,
        item_id: String,
        source_token: Option<String>,
    ) -> Result<MoveResult> {
        let kind = copy.kind;
        let target = copy.calendar.clone();
        let title = copy.title.clone();
        let to = copy.items.first().ok_or(CoreError::NotFound)?.uid.clone();
        let revision = opened
            .base
            .as_ref()
            .and_then(|base| base.revision.clone())
            .ok_or(CoreError::AccessUnconfirmed)?;
        match self.save(copy)? {
            SaveResult::Saved => {}
            SaveResult::Waiting { .. } => return Ok(MoveResult::CopyPending { item_id }),
            SaveResult::Conflict => return Ok(MoveResult::Conflict),
            SaveResult::Refused { reason, .. } => return Ok(MoveResult::Refused { reason }),
        }
        // A crash before this point can leave both copies. Never infer a deletion.
        let Some(saved) = self
            .opened()?
            .collections
            .get(&target)
            .and_then(|list| list.items.get(&to))
        else {
            return Ok(MoveResult::CheckBoth { item_id });
        };
        let proof = MovedCopy {
            source_token,
            list: target,
            uid: to,
            revision: saved.etag().to_owned(),
        };
        let original = MovedCopy {
            source_token: None,
            list: source.to_owned(),
            uid: uid.to_owned(),
            revision,
        };
        let remove = Change {
            kind,
            calendar: source.to_owned(),
            title,
            opened: Some(id.to_owned()),
            items: vec![change_of(uid, opened, None)],
            moved_copy: Some(proof.clone()),
            ..new_change()
        };
        Ok(match self.save(remove) {
            Ok(SaveResult::Saved) => MoveResult::Saved { item_id },
            Ok(SaveResult::Waiting { .. }) => MoveResult::RemovalPending { item_id },
            // The new task might already have acquired a child in the target list.
            Ok(SaveResult::Refused { .. }) if kind == Kind::Task => {
                MoveResult::CheckBoth { item_id }
            }
            Ok(SaveResult::Refused { reason, .. }) => {
                let Some(open) = self.open.as_mut() else {
                    return Ok(MoveResult::CheckBoth { item_id });
                };
                match open.retract(kind, &original, &proof, &self.view) {
                    Ok(true) => {
                        self.tell(kind.changes());
                        MoveResult::Refused { reason }
                    }
                    Err(error) => {
                        self.report(&error);
                        MoveResult::CheckBoth { item_id }
                    }
                    Ok(false) => MoveResult::CheckBoth { item_id },
                }
            }
            _ => MoveResult::CheckBoth { item_id },
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::account::offline_tests::{event, Device};
    use crate::account::queue_tests::{details, entries, on_server, shown, started};
    use crate::test_server::Loses;

    fn move_lunch(account: &mut RealAccount, target: &str) -> Result<MoveResult> {
        let row = shown(account, "Lunch");
        let mut draft = details(account, &row.id)?.draft;
        draft.calendar_id = target.to_owned();
        draft.title = "Work lunch".to_owned();
        account.move_event(&row.id, &row.revision, draft)
    }

    #[test]
    fn move_an_event_without_recreating_its_calendar_identity() {
        let device = Device::new(false);
        device.other.add(&device.calendar, &event("Lunch"));
        let work = device.other.add_calendar("Work");
        let mut account = started(&device);
        let result = move_lunch(&mut account, &work).unwrap();
        let MoveResult::Saved { item_id } = result else {
            panic!("{result:?}");
        };
        assert_eq!(shown(&account, "Work lunch").id, item_id);
        assert!(on_server(&device).is_empty());
        let target = device.other.contents(&work);
        assert_eq!(target.len(), 1);
        assert!(target.values().next().unwrap().contains("UID:Lunch"));
        assert!(entries(&account).is_empty());
    }

    #[test]
    fn unanswered_copy_keeps_the_original_and_never_queues_a_deletion() {
        let device = Device::new(false);
        device.other.add(&device.calendar, &event("Lunch"));
        let work = device.other.add_calendar("Work");
        let mut account = started(&device);
        device.line.loses.set(Loses::Answers);
        assert!(matches!(
            move_lunch(&mut account, &work),
            Ok(MoveResult::CopyPending { .. })
        ));
        drop(account);
        let mut account = started(&device);
        assert_eq!(on_server(&device), ["Lunch"]);
        assert_eq!(device.other.contents(&work).len(), 1);
        assert_eq!(move_lunch(&mut account, &work), Ok(MoveResult::Conflict));
        assert_eq!(device.other.contents(&work).len(), 1);
    }

    #[test]
    fn definite_refusal_takes_back_only_the_untouched_copy() {
        let device = Device::new(false);
        device.other.add(&device.calendar, &event("Lunch"));
        let work = device.other.add_calendar("Work");
        let mut account = started(&device);
        let line = device.line.clone();
        let server = device.server.clone();
        *device.line.before_save.borrow_mut() = Some(Box::new(move || {
            let next = line.clone();
            *line.before_save.borrow_mut() = Some(Box::new(move || {
                server.refuses.set(Some((403, "no_write_access")));
                *next.before_save.borrow_mut() = Some(Box::new(move || server.refuses.set(None)));
            }));
        }));
        assert!(matches!(
            move_lunch(&mut account, &work),
            Ok(MoveResult::Refused { .. })
        ));
        assert_eq!(on_server(&device), ["Lunch"]);
        assert!(device.other.contents(&work).is_empty());
        assert!(entries(&account).is_empty());
    }

    #[test]
    fn lost_source_access_after_copy_does_not_remove_either_version() {
        let device = Device::new(false);
        device.other.add(&device.calendar, &event("Lunch"));
        let work = device.other.add_calendar("Work");
        let mut account = started(&device);
        let source = device.calendar.clone();
        let server = device.server.clone();
        *device.line.before_save.borrow_mut() = Some(Box::new(move || {
            server.set_access(&source, 0);
        }));
        assert!(matches!(
            move_lunch(&mut account, &work),
            Ok(MoveResult::CheckBoth { .. })
        ));
        assert_eq!(on_server(&device), ["Lunch"]);
        assert_eq!(device.other.contents(&work).len(), 1);
        assert!(entries(&account).is_empty());
    }

    #[test]
    fn restart_rechecks_a_copy_before_retrying_the_original_deletion() {
        for scenario in ["same", "deleted", "edited", "lost list", "source edit"] {
            let device = Device::new(false);
            let uid = device.other.add(&device.calendar, &event("Lunch"));
            let work = device.other.add_calendar("Work");
            let mut account = started(&device);
            let line = device.line.clone();
            *device.line.before_save.borrow_mut() = Some(Box::new(move || {
                *line.before_save.borrow_mut() = Some(Box::new({
                    let next = line.clone();
                    move || next.loses.set(Loses::Requests)
                }));
            }));
            assert!(matches!(
                move_lunch(&mut account, &work),
                Ok(MoveResult::RemovalPending { .. })
            ));
            assert_eq!(entries(&account).len(), 1);
            drop(account);
            let target = device.other.contents(&work);
            let copy = target.keys().next().unwrap();
            match scenario {
                "deleted" => device.other.delete(&work, copy),
                "edited" => device.other.edit(&work, copy, &event("New contents")),
                "lost list" => device.server.remove(&work),
                "source edit" => device.other.edit(&device.calendar, &uid, &event("Changed")),
                _ => {}
            }
            let account = started(&device);
            match scenario {
                "same" => {
                    assert!(on_server(&device).is_empty());
                    assert!(entries(&account).is_empty());
                }
                "source edit" => assert_eq!(on_server(&device), ["Changed"]),
                _ => assert_eq!(on_server(&device), ["Lunch"]),
            }
        }
    }
}

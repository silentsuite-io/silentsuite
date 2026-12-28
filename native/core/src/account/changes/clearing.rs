//! Clear the confirmed contents, never the list itself. Like deleting a list,
//! this is online only. An unknown result must not replay after reconnection.
use super::*;

fn stopped(status: ListStatus) -> ClearBatch {
    ClearBatch {
        status,
        deleted: 0,
        next_revision: None,
    }
}

impl RealAccount {
    pub(crate) fn clear_list(&mut self, id: &str, revision: &str) -> Result<ClearBatch> {
        let controls = self.list_controls(id)?;
        if controls.revision != revision {
            return Ok(stopped(ListStatus::Conflict));
        }
        let open = self.opened()?;
        // A scheduled sync may be reading our last batch. Let it advance
        // without changing what the user confirmed, then recheck the revision.
        if lock(&self.view).sync.phase == SyncPhase::Syncing && open.due.is_some() {
            self.step();
            return Ok(ClearBatch {
                status: ListStatus::Done,
                deleted: 0,
                next_revision: Some(revision.to_owned()),
            });
        }
        let known = open.collections.get(id).ok_or(CoreError::NotFound)?;
        let kind = kind_of(&known.collection).ok_or(CoreError::ReadOnly)?;
        {
            let view = lock(&self.view);
            view.require_writable(kind, id)?;
            // Clearing the last writable list is safe because the list survives.
            if kind == Kind::Note
                || !controls.can_edit
                || !matches!(controls.delete_block, None | Some(ListBlock::LastOne))
                || open.kept.signed_in.borrow().server.hosted
                || open.import.is_some()
                || open.copy.is_unread()
                || !open.is_connected
                || view.sync.phase != SyncPhase::Idle
                || !known.unreadable.is_empty()
                || !known.unseen.is_empty()
            {
                return Ok(stopped(ListStatus::Refused));
            }
        }
        if controls.count == 0 {
            return Ok(stopped(ListStatus::Done));
        }
        let result = open.clear_batch(id, known);
        let (status, gone) = match result {
            Ok(answer) => answer,
            Err(error) => {
                if let Some(open) = &mut self.open {
                    if matches!(error, Failure::Offline) {
                        open.is_connected = false;
                    }
                    open.hurry();
                }
                return Err(self.report(&error));
            }
        };
        let open = self.open.as_mut().ok_or(CoreError::NotSignedIn)?;
        if status != ListStatus::Done {
            open.hurry();
            self.set_phase(SyncPhase::Syncing);
            return Ok(stopped(status));
        }
        let deleted = gone.len() as u32;
        let now = Now {
            items: Vec::new(),
            gone,
        };
        open.show_items(id, &now, &self.view);
        let next_revision = if deleted < controls.count {
            Some(self.list_controls(id)?.revision)
        } else {
            open.hurry();
            None
        };
        self.tell(kind.changes());
        Ok(ClearBatch {
            status,
            deleted,
            next_revision,
        })
    }
}

impl Open {
    fn clear_batch(&self, id: &str, known: &Synced) -> Attempt<(ListStatus, Vec<String>)> {
        let manager = self
            .account
            .collection_manager()
            .map_err(|e| self.failure(&e))?;
        let root = manager.fetch(id, None).map_err(|e| self.failure(&e))?;
        self.admit(std::slice::from_ref(&root))?;
        let conflict = || (ListStatus::Conflict, Vec::new());
        if root.uid() != id
            || root.etag() != known.collection.etag()
            || root.is_deleted()
            || root.access_level() != CollectionAccessLevel::Admin
            || !matches!(root.verify(), Ok(true))
            || (kind_of(&root) == Some(Kind::Event) && birthdays(&root).is_some())
        {
            return Ok(conflict());
        }
        let Some(token) = root.stoken() else {
            return Ok(conflict());
        };
        let items = manager.item_manager(&root).map_err(|e| self.failure(&e))?;
        if !self.checked_contents(&items, known)? {
            return Ok(conflict());
        }
        let mut batch = Vec::new();
        let mut gone = Vec::new();
        for original in known.items.values().take(20) {
            if original.uid() == id {
                return Ok(conflict());
            }
            let mut item = original.clone();
            item.delete().map_err(|_| Failure::Other)?;
            gone.push(item.uid().to_owned());
            batch.push(item);
        }
        // The server compares the token under the collection lock. An edit
        // made even during the scan above invalidates the entire batch.
        let options = FetchOptions::new().stoken(Some(token));
        let result = items.transaction(batch.iter(), Some(&options));
        let status = self.outcome(&root, result)?.status;
        Ok((status, gone))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::account::offline_tests::{event, Device};
    use crate::account::queue_tests::{on_server, started};

    #[test]
    fn clearing_yields_to_sync_without_broadening_the_confirmation() {
        let device = Device::new(false);
        let id = &device.calendar;
        device.other.add(id, &event("Original"));
        let mut account = started(&device);
        let before = account.list_controls(id).unwrap();
        device.other.add(id, &event("New"));
        account.sync_now().unwrap();
        for _ in 0..10 {
            let result = account.clear_list(id, &before.revision).unwrap();
            assert_eq!(result.deleted, 0);
            if result.status == ListStatus::Conflict {
                assert!(result.next_revision.is_none());
                assert_eq!(on_server(&device), ["New", "Original"]);
                return;
            }
            assert_eq!(result.status, ListStatus::Done);
            assert_eq!(result.next_revision.as_ref(), Some(&before.revision));
        }
        panic!("sync did not return to the confirmed clear");
    }
}

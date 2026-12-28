//! Collection edits are online transactions, never replayed by the item queue.
use super::*;
use crate::lists::ListEdit;

impl RealAccount {
    pub(crate) fn list_controls(&self, id: &str) -> Result<ListControls> {
        let open = self.opened()?;
        let view = lock(&self.view);
        if view.is_locked {
            return Err(CoreError::AccessUnconfirmed);
        }
        let synced = open.collections.get(id).ok_or(CoreError::NotFound)?;
        let root = &synced.collection;
        let row = view.collections.get(id).ok_or(CoreError::NotFound)?;
        let blocked = if open.next_check.is_some() || view.require_access().is_err() {
            Some(ListBlock::ReadOnly)
        } else if !open.is_listed || view.behind.as_ref().is_none_or(|set| set.contains(id)) {
            Some(ListBlock::NotLoaded)
        } else if row.kind == Kind::Event && birthdays(root).is_some() {
            Some(ListBlock::Generated)
        } else if root.access_level() != CollectionAccessLevel::Admin {
            Some(ListBlock::NotAdmin)
        } else if !matches!(root.verify(), Ok(true)) || root.content().is_err() {
            Some(ListBlock::Unreadable)
        } else {
            None
        };
        let delete_block = blocked.or_else(|| {
            if !open.queue.is_empty() {
                Some(ListBlock::WaitingChanges)
            } else if row.items.len() != synced.items.len()
                || row.items.values().any(|item| item.is_damaged)
            {
                Some(ListBlock::Unreadable)
            } else if !view
                .collections
                .iter()
                .any(|(key, other)| key != id && row.kind == other.kind && other.can_write)
            {
                Some(ListBlock::LastOne)
            } else {
                None
            }
        });
        // A local save can change the visible item set before the next sync token arrives.
        let mut revision = root.etag().to_owned();
        for item in synced.items.values() {
            revision.push('/');
            revision.push_str(item.etag());
        }
        Ok(ListControls {
            revision,
            count: row.items.len() as u32,
            can_edit: blocked.is_none(),
            delete_block,
        })
    }

    pub(crate) fn edit_list(&mut self, edit: ListEdit) -> Result<ListOutcome> {
        lock(&self.view).require_access()?;
        let open = self.opened()?;
        if open.next_check.is_some() {
            return Err(CoreError::ReadOnly);
        }
        if !open.is_listed || !open.is_connected {
            return Err(CoreError::ServerUnreachable {
                detail: "sync before changing lists".to_owned(),
            });
        }
        let result = match edit {
            ListEdit::FirstNotebook(session, name) => {
                if lock(&self.view).session != session {
                    return Err(CoreError::SessionEnded);
                }
                if !open.queue.is_empty() || open.copy.is_unread() {
                    return Err(CoreError::WaitingChanges {
                        count: open.queue.count().max(1) as i32,
                    });
                }
                open.first_notebook(&name)
            }
            ListEdit::Create(kind, name, color) => open.create_list(kind, &name, &color),
            ListEdit::Change(id, revision, name, color) => {
                self.change_list(id, &revision, name.as_deref(), color.as_deref())?
            }
            ListEdit::Delete(id, revision) => self.change_list(id, &revision, None, None)?,
        };
        if let Some(open) = &mut self.open {
            if matches!(result, Err(Failure::Offline)) {
                open.is_connected = false;
            }
            open.hurry();
        }
        result.map_err(|failure| self.report(&failure))
    }

    fn change_list(
        &self,
        id: String,
        revision: &str,
        name: Option<&str>,
        color: Option<&str>,
    ) -> Result<Attempt<ListOutcome>> {
        let controls = self.list_controls(&id)?;
        let deleting = name.is_none() && color.is_none();
        let status = if controls.revision != revision {
            ListStatus::Conflict
        } else if !controls.can_edit || (deleting && controls.delete_block.is_some()) {
            ListStatus::Refused
        } else {
            return Ok(self.opened()?.write_list(&id, name, color));
        };
        Ok(Ok(ListOutcome { id, status }))
    }
}

impl Open {
    fn first_notebook(&self, name: &str) -> Attempt<ListOutcome> {
        // A previous create may have reached the server without an answer.
        // Never infer absence from the device cache or an incomplete page.
        let manager = self
            .account
            .collection_manager()
            .map_err(|e| self.failure(&e))?;
        let mut token: Option<String> = None;
        for _ in 0..MOST_COLLECTION_PAGES {
            let options = FetchOptions::new().stoken(token.as_deref());
            let page = manager
                .list_multi([Kind::Note.collection_type()].into_iter(), Some(&options))
                .map_err(|e| self.failure(&e))?;
            self.admit(page.data())?;
            for root in page.data() {
                if !matches!(root.verify(), Ok(true)) || kind_of(root) != Some(Kind::Note) {
                    return Err(Failure::Other);
                }
                if !root.is_deleted() {
                    return Ok(ListOutcome {
                        id: root.uid().to_owned(),
                        status: ListStatus::Done,
                    });
                }
            }
            if page.done() {
                return self.create_list(ListKind::Note, name, crate::lists::NOTEBOOK_COLOR);
            }
            let next = page.stoken().map(str::to_owned);
            if next.is_none() || next == token {
                return Err(Failure::Other);
            }
            token = next;
        }
        Err(Failure::Other)
    }

    fn create_list(&self, kind: ListKind, name: &str, color: &str) -> Attempt<ListOutcome> {
        let kind = match kind {
            ListKind::Event => Kind::Event,
            ListKind::Task => Kind::Task,
            ListKind::Contact => Kind::Contact,
            ListKind::Note => Kind::Note,
        };
        let mut meta = ItemMetadata::new();
        meta.set_name(Some(name));
        meta.set_color(Some(color));
        meta.set_mtime(Some(now()));
        let manager = self
            .account
            .collection_manager()
            .map_err(|e| self.failure(&e))?;
        let new = manager
            .create(kind.collection_type(), &meta, b"")
            .map_err(|e| self.failure(&e))?;
        self.admit(std::slice::from_ref(&new))?;
        self.outcome(&new, manager.transaction(&new, None))
    }

    fn write_list(
        &self,
        id: &str,
        name: Option<&str>,
        color: Option<&str>,
    ) -> Attempt<ListOutcome> {
        let known = &self.collections[id];
        let manager = self
            .account
            .collection_manager()
            .map_err(|e| self.failure(&e))?;
        let mut root = manager.fetch(id, None).map_err(|e| self.failure(&e))?;
        self.admit(std::slice::from_ref(&root))?;
        let conflict = || ListOutcome {
            id: id.to_owned(),
            status: ListStatus::Conflict,
        };
        if root.etag() != known.collection.etag()
            || root.is_deleted()
            || root.access_level() != CollectionAccessLevel::Admin
            || !matches!(root.verify(), Ok(true))
        {
            return Ok(conflict());
        }
        if name.is_some() || color.is_some() {
            let before = root.meta_raw().map_err(|_| Failure::Other)?;
            let after =
                crate::note::edit_metadata(&before, name, color, now()).ok_or(Failure::Other)?;
            root.set_meta_raw(&after).map_err(|_| Failure::Other)?;
            return self.outcome(&root, manager.transaction(&root, None));
        }

        // Recheck the other list too. A generated calendar cannot replace a user's own.
        let kind = kind_of(&root).ok_or(Failure::Other)?;
        let lists = manager
            .list(kind.collection_type(), None)
            .map_err(|e| self.failure(&e))?;
        if !lists.data().iter().any(|other| {
            other.uid() != id
                && !other.is_deleted()
                && other.access_level() != CollectionAccessLevel::ReadOnly
                && kind_of(other) == Some(kind)
                && matches!(other.verify(), Ok(true))
                && (kind != Kind::Event || birthdays(other).is_none())
        }) {
            return Ok(conflict());
        }
        let items = manager.item_manager(&root).map_err(|e| self.failure(&e))?;
        // Use the collection token from before the scan. The last item page can
        // predate a rename or membership change, or have no token on an empty list.
        let Some(token) = root.stoken().map(str::to_owned) else {
            return Ok(conflict());
        };
        if !self.checked_contents(&items, known)? {
            return Ok(conflict());
        }
        root.delete().map_err(|_| Failure::Other)?;
        let options = FetchOptions::new().stoken(Some(&token));
        self.outcome(&root, manager.transaction(&root, Some(&options)))
    }

    // The local view can omit unreadable items. Check every live server item and use
    // the root token so even a write during this scan stops the deletion.
    pub(super) fn checked_contents(&self, manager: &ItemManager, known: &Synced) -> Attempt<bool> {
        let mut token: Option<String> = None;
        let mut unseen: HashSet<_> = known.items.keys().map(String::as_str).collect();
        for _ in 0..MOST_COLLECTION_PAGES {
            let options = FetchOptions::new()
                .stoken(token.as_deref())
                .limit(ITEMS_IN_A_PAGE);
            let page = manager.list(Some(&options)).map_err(|e| self.failure(&e))?;
            for item in page.data() {
                if !matches!(item.verify(), Ok(true)) {
                    return Ok(false);
                }
                if !item.is_deleted()
                    && (!unseen.remove(item.uid()) || known.items[item.uid()].etag() != item.etag())
                {
                    return Ok(false);
                }
            }
            let next = page.stoken().map(str::to_owned);
            if page.done() {
                return Ok(unseen.is_empty());
            }
            if next.is_none() || next == token {
                return Ok(false);
            }
            token = next;
        }
        Ok(false)
    }

    pub(super) fn outcome(
        &self,
        root: &Collection,
        result: std::result::Result<(), SdkError>,
    ) -> Attempt<ListOutcome> {
        let status = match result {
            Ok(()) => ListStatus::Done,
            Err(error) => {
                let failure = self.failure(&error);
                if matches!(failure, Failure::SessionEnded) {
                    return Err(failure);
                }
                if self.session.last_was_unanswered() {
                    ListStatus::Unconfirmed
                } else if matches!(failure, Failure::Offline) {
                    return Err(failure);
                } else if matches!(error, SdkError::Conflict(_)) {
                    ListStatus::Conflict
                } else {
                    ListStatus::Refused
                }
            }
        };
        Ok(ListOutcome {
            id: root.uid().to_owned(),
            status,
        })
    }
}

//! An import preview belongs to the open session. Nothing is written here.
use super::*;
use crate::import::{key, Index, Plan, Selection, Target};

fn incomplete() -> CoreError {
    CoreError::ServerUnreachable {
        detail: "sync the destination before importing".to_owned(),
    }
}

impl RealAccount {
    pub(crate) fn cancel_import(&mut self, id: &str) -> Result<()> {
        let open = self.open.as_mut().ok_or(CoreError::NotSignedIn)?;
        if open.import.as_ref().is_some_and(|plan| plan.id == id) {
            open.import = None;
        }
        Ok(())
    }

    pub(crate) fn preview_import(
        &mut self,
        kind: ListKind,
        list: String,
        files: Vec<ImportFile>,
        restore: bool,
    ) -> Result<ImportPreview> {
        self.open.as_mut().ok_or(CoreError::NotSignedIn)?.import = None;
        let selection = Selection::read(kind, files, restore)?;
        self.check_import(kind, &list)?;
        let index = self.import_index(kind, &list)?;
        let mut plan = Plan {
            revision: self.list_controls(&list)?.revision,
            choice: None,
            progress: ImportProgress {
                skipped: selection.skipped,
                ..ImportProgress::default()
            },
            id: with_stamp(|stamp| stamp.uid.to_owned()),
            kind,
            list,
            selection,
            index,
        };
        let preview = plan.preview();
        // Pop the entries in the order shown, without shifting the remaining ones.
        plan.selection.entries.reverse();
        self.open.as_mut().ok_or(CoreError::NotSignedIn)?.import = Some(plan);
        Ok(preview)
    }

    pub(super) fn check_import(&mut self, kind: ListKind, id: &str) -> Result<()> {
        if kind == ListKind::Note
            && self.device_value("import.markdown")?.as_deref() != Some("true")
        {
            return Err(invalid("enable markdown import first"));
        }
        self.check_transfer(kind, id).map(|_| ())
    }

    pub(super) fn check_transfer(&mut self, kind: ListKind, id: &str) -> Result<Option<String>> {
        let open = self.opened()?;
        let domain = match kind {
            ListKind::Note => Kind::Note,
            ListKind::Event => Kind::Event,
            ListKind::Contact => Kind::Contact,
            ListKind::Task => Kind::Task,
        };
        {
            let view = lock(&self.view);
            view.require_writable(domain, id)?;
            if view.is_locked {
                return Err(CoreError::AccessUnconfirmed);
            }
            if view.sync.phase != SyncPhase::Idle
                || view
                    .behind
                    .as_ref()
                    .is_none_or(|behind| behind.contains(id))
                || !open.is_connected
                || !open.is_read
            {
                return Err(incomplete());
            }
        }
        if !open.kept.is_saved.get() {
            return Err(CoreError::Unsupported {
                detail: "import requires a remembered account".to_owned(),
            });
        }
        if open.queue.has_unreadable()
            || open.copy.is_unread()
            || open.queue.shown().any(|change| change.calendar == id)
        {
            return Err(CoreError::WaitingChanges {
                count: open.queue.count().max(1) as i32,
            });
        }
        let synced = open.collections.get(id).ok_or(CoreError::NotFound)?;
        let damaged = {
            let view = lock(&self.view);
            let row = view.collections.get(id).ok_or(CoreError::NotFound)?;
            row.items.len() != synced.items.len() || row.items.values().any(|item| item.is_damaged)
        };
        if damaged || !synced.unreadable.is_empty() || !synced.unseen.is_empty() {
            return Err(incomplete());
        }
        let hosted = open.kept.signed_in.borrow().server.hosted;
        if hosted && !self.import_destinations()?.iter().any(|uid| uid == id) {
            return Err(CoreError::ReadOnly);
        }
        let open = self.opened()?;
        if !open.kept.is_saved.get() {
            return Err(CoreError::AccessUnconfirmed);
        }
        let synced = open.collections.get(id).ok_or(CoreError::NotFound)?;
        // A stale local match table could turn an update into a second creation.
        // Confirm both collection rights and the latest item cursor before consent.
        match open.check_destination(synced) {
            Ok(Some(root)) => Ok(root.stoken().map(str::to_owned)),
            Ok(None) => Err(incomplete()),
            Err(error) => Err(self.report(&error)),
        }
    }

    pub(super) fn import_index(&self, kind: ListKind, id: &str) -> Result<Index> {
        let open = self.opened()?;
        let synced = open.collections.get(id).ok_or(CoreError::NotFound)?;
        let mut index = Index::new();
        for (uid, item) in &synced.items {
            let value = if kind == ListKind::Note {
                let meta = item.meta_raw().map_err(|_| incomplete())?;
                crate::note::Metadata::read(&meta)
                    .ok_or_else(incomplete)?
                    .title
            } else {
                String::from_utf8(content_of(item).ok_or_else(incomplete)?)
                    .map_err(|_| incomplete())?
            };
            let Some(name) = key(kind, &value) else {
                return Err(incomplete());
            };
            index
                .entry(name)
                .and_modify(|target| *target = None)
                .or_insert_with(|| {
                    Some(Target {
                        uid: uid.clone(),
                        revision: item.etag().to_owned(),
                    })
                });
        }
        Ok(index)
    }
}

impl Open {
    fn check_destination(&self, synced: &Synced) -> Attempt<Option<Collection>> {
        let root = &synced.collection;
        let manager = self
            .account
            .collection_manager()
            .map_err(|e| self.failure(&e))?;
        let fresh = manager
            .fetch(root.uid(), None)
            .map_err(|e| self.failure(&e))?;
        if fresh.uid() != root.uid()
            || fresh.etag() != root.etag()
            || fresh.is_deleted()
            || fresh.access_level() == CollectionAccessLevel::ReadOnly
            || fresh.access_level() != root.access_level()
            || !matches!(fresh.verify(), Ok(true))
        {
            return Ok(None);
        }
        let items = manager.item_manager(root).map_err(|e| self.failure(&e))?;
        let mut token = synced.stoken.clone();
        let mut seen = HashSet::new();
        for _ in 0..MOST_COLLECTION_PAGES {
            let options = FetchOptions::new()
                .stoken(token.as_deref())
                .limit(ITEMS_IN_A_PAGE);
            let page = items.list(Some(&options)).map_err(|e| self.failure(&e))?;
            // Earlier batches can exceed a page, even though all their changes
            // have already been acknowledged and reflected in the local view.
            for item in page.data() {
                let Some(old) = synced.items.get(item.uid()) else {
                    return Ok(None);
                };
                if item.is_deleted()
                    || old.etag() != item.etag()
                    || !matches!(item.verify(), Ok(true))
                {
                    return Ok(None);
                }
            }
            if page.done() {
                return Ok(Some(fresh));
            }
            let next = page.stoken().map(str::to_owned);
            if next.is_none() || next == token || !seen.insert(next.clone()) {
                return Ok(None);
            }
            token = next;
        }
        Ok(None)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::account::offline_tests::{event, Device};
    use crate::account::queue_tests::{entries, on_server, started};
    use crate::test_server::Loses;

    fn preview(account: &mut RealAccount, device: &Device, name: &str) -> ImportPreview {
        let file = ImportFile {
            name: "events.ics".to_owned(),
            bytes: event(name).into_bytes(),
            modified_ms: None,
        };
        account
            .preview_import(ListKind::Event, device.calendar.clone(), vec![file], false)
            .unwrap()
    }

    #[test]
    fn stop_between_batches_and_reimport_only_the_remaining_entries() {
        let device = Device::new(false);
        let mut account = started(&device);
        let files = || {
            (1..=21)
                .map(|n| ImportFile {
                    name: format!("{n}.ics"),
                    bytes: event(&format!("Event {n}")).into_bytes(),
                    modified_ms: None,
                })
                .collect()
        };
        let list = device.calendar.clone();
        let kind = ListKind::Event;
        let skip = Some(DuplicateChoice::Skip);
        let first = account
            .preview_import(kind, list.clone(), files(), false)
            .unwrap();
        let batch = account.import_step(&first.id, skip).unwrap();
        assert_eq!((batch.saved, batch.done), (20, false));
        account.cancel_import(&first.id).unwrap();
        assert!(account.import_step(&first.id, None).is_err());
        assert_eq!(on_server(&device).len(), 20);
        drop(account);
        let mut account = started(&device);
        let next = account.preview_import(kind, list, files(), false).unwrap();
        assert_eq!(next.matches, 20);
        let batch = account.import_step(&next.id, skip).unwrap();
        assert_eq!((batch.skipped, batch.done), (20, false));
        account.sync_now().unwrap();
        account.step();
        for _ in 0..10 {
            let done = account.import_step(&next.id, None).unwrap();
            if done.done {
                assert_eq!((done.saved, done.skipped, done.done), (1, 20, true));
                assert_eq!(on_server(&device).len(), 21);
                return;
            }
        }
        panic!("sync did not yield back to import");
    }

    #[test]
    fn background_sync_and_many_acknowledged_pages_preserve_the_choice() {
        let device = Device::new(false);
        let mut account = started(&device);
        let files = (0..221)
            .map(|n| ImportFile {
                name: format!("{n}.ics"),
                bytes: event(&format!("Event {n}")).into_bytes(),
                modified_ms: None,
            })
            .collect();
        let list = device.calendar.clone();
        let plan = account
            .preview_import(ListKind::Event, list, files, false)
            .unwrap();
        device.server.page.set(100);
        let copies = Some(DuplicateChoice::AddCopies);
        let batch = account.import_step(&plan.id, copies).unwrap();
        assert_eq!(batch.saved, 20);
        for _ in 0..10 {
            assert!(!account.import_step(&plan.id, None).unwrap().done);
        }
        // 220 writes after the cursor, before a background sync can catch up.
        account
            .check_import(ListKind::Event, &device.calendar)
            .unwrap();
        account.sync_now().unwrap();
        account.step();
        for _ in 0..12 {
            let batch = account.import_step(&plan.id, None).unwrap();
            if batch.done {
                assert_eq!(batch.saved, 221);
                device.server.page.set(usize::MAX);
                assert_eq!(on_server(&device).len(), 221);
                return;
            }
        }
        panic!("the import lost its place during sync");
    }

    #[test]
    fn a_fully_excluded_series_does_not_block_the_next_event() {
        let device = Device::new(false);
        let mut account = started(&device);
        let hidden = event("Hidden").replace(
            "END:VEVENT",
            "RRULE:FREQ=DAILY;COUNT=1\r\nEXDATE;TZID=Europe/Berlin:20260602T100000\r\nEND:VEVENT",
        );
        let files = [hidden, event("Visible")]
            .into_iter()
            .map(|text| ImportFile {
                name: "test.ics".into(),
                bytes: text.into_bytes(),
                modified_ms: None,
            })
            .collect();
        let list = device.calendar.clone();
        let plan = account
            .preview_import(ListKind::Event, list, files, false)
            .unwrap();
        let saved = account
            .import_step(&plan.id, Some(DuplicateChoice::Skip))
            .unwrap();
        assert_eq!((saved.saved, saved.refused), (2, 0));
        assert_eq!(on_server(&device), ["Hidden", "Visible"]);
    }

    #[test]
    fn lost_import_reply_survives_restart_without_a_second_creation() {
        let device = Device::new(false);
        let mut account = started(&device);
        let first = preview(&mut account, &device, "Picnic");
        device.line.loses.set(Loses::Answers);
        let progress = account
            .import_step(&first.id, Some(DuplicateChoice::Skip))
            .unwrap();
        assert_eq!((progress.pending, progress.saved), (1, 0));
        assert!(progress.done);
        assert!(account.import_step(&first.id, None).is_err());
        assert_eq!(entries(&account).len(), 1);
        drop(account);
        let mut account = started(&device);
        assert!(entries(&account).is_empty());
        assert_eq!(on_server(&device), ["Picnic"]);
        let next = preview(&mut account, &device, "Picnic");
        assert_eq!(next.matches, 1);
        assert_ne!(next.id, first.id);
        let progress = account
            .import_step(&next.id, Some(DuplicateChoice::Skip))
            .unwrap();
        assert_eq!(progress.skipped, 1);
        assert_eq!(on_server(&device), ["Picnic"]);
    }

    #[test]
    fn replacing_the_preview_or_changing_the_destination_invalidates_consent() {
        let device = Device::new(false);
        let mut account = started(&device);
        let old = preview(&mut account, &device, "Old");
        let new = preview(&mut account, &device, "New");
        let update = Some(DuplicateChoice::Update);
        assert!(account.import_step(&old.id, update).is_err());
        device.other.add(&device.calendar, &event("New"));
        assert!(account.import_step(&new.id, update).is_err());
        assert!(account.import_step(&new.id, update).is_err());
        assert_eq!(on_server(&device), ["New"]);
        assert!(entries(&account).is_empty());
    }
}

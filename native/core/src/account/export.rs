//! The worker serializes export with saves, sign-out and sync steps.

use super::*;
use crate::export::{incomplete, Export};

impl RealAccount {
    pub(crate) fn export_data(&mut self, kind: ListKind, id: Option<&str>) -> Result<ExportData> {
        let open = self.opened()?;
        let domain = match kind {
            ListKind::Event => Kind::Event,
            ListKind::Task => Kind::Task,
            ListKind::Contact => Kind::Contact,
            ListKind::Note => Kind::Note,
        };
        let view = lock(&self.view);
        match view.require_access() {
            Ok(()) | Err(CoreError::ReadOnly) => {}
            Err(error) => return Err(error),
        }
        // The global list may be complete even while a different kind is still paging.
        let behind = view.behind.as_ref().ok_or_else(incomplete)?;
        if view.sync.phase == SyncPhase::Failed && behind.is_empty() {
            return Err(incomplete());
        }
        let mut selected = BTreeMap::new();
        for (uid, list) in &view.collections {
            if list.kind != domain {
                continue;
            }
            if behind.contains(uid) {
                return Err(incomplete());
            }
            if id.is_none_or(|id| id == uid) {
                selected.insert(uid.clone(), list.name.clone());
            }
        }
        drop(view);
        if id.is_some() && selected.is_empty() {
            return Err(CoreError::NotFound);
        }
        let pending = open
            .queue
            .shown()
            .any(|change| change.kind == domain && id.is_none_or(|id| change.calendar == id));
        if pending || open.queue.has_unreadable() || open.copy.is_unread() {
            return Err(CoreError::WaitingChanges {
                count: open.queue.count().max(1) as i32,
            });
        }
        let name = id.and_then(|id| selected.get(id)).map(String::as_str);
        let mut export = Export::new(kind, name);
        if domain == Kind::Note {
            // Network reads never hold the view lock. A failed page discards the whole result.
            if let Err(failure) = open.export_notes(id, &mut export) {
                return Err(match failure {
                    Failure::Other => incomplete(),
                    _ => self.report(&failure),
                });
            }
        } else {
            for uid in selected.keys() {
                let list = open.collections.get(uid).ok_or_else(incomplete)?;
                export.skipped += list.unreadable.len() as u32;
                let generated = domain == Kind::Event && birthdays(&list.collection).is_some();
                for item in list.items.values() {
                    let bytes = content_of(item);
                    let text = bytes.as_deref().and_then(|b| std::str::from_utf8(b).ok());
                    let Some(text) = text else {
                        export.skipped += 1;
                        continue;
                    };
                    if !generated || is_birthday(text) {
                        export.add(text);
                    }
                }
            }
        }
        Ok(export.finish())
    }
}

// Managed birthday calendars may contain unrelated items the web app never shows.
fn is_birthday(text: &str) -> bool {
    let Some(document) = crate::ical::Document::read(text, "VEVENT") else {
        return false;
    };
    let Some(uid) = document.main().property("UID") else {
        return false;
    };
    let lower_hex = |b: u8| b.is_ascii_hexdigit() && !b.is_ascii_uppercase();
    let id = uid.value.strip_prefix("ss-bday1-");
    id.is_some_and(|id| id.len() == 32 && id.bytes().all(lower_hex))
}

// An incomplete or cycling listing must never look like the last page.
pub(super) fn advance(
    token: &mut Option<String>,
    next: Option<&str>,
    seen: &mut HashSet<String>,
) -> Attempt<()> {
    let next = next.filter(|s| !s.is_empty()).ok_or(Failure::Other)?;
    if !seen.insert(next.to_owned()) {
        return Err(Failure::Other);
    }
    *token = Some(next.to_owned());
    Ok(())
}

impl Open {
    fn export_notes(&self, id: Option<&str>, export: &mut Export) -> Attempt<()> {
        let manager = self
            .account
            .collection_manager()
            .map_err(|e| self.failure(&e))?;
        let mut books = BTreeMap::new();
        let mut token: Option<String> = None;
        let mut seen = HashSet::new();
        for page_number in 1.. {
            let options = FetchOptions::new().stoken(token.as_deref());
            let page = manager
                .list(Kind::Note.collection_type(), Some(&options))
                .map_err(|e| self.failure(&e))?;
            for root in page.data() {
                if id.is_some_and(|id| root.uid() != id) {
                    continue;
                }
                if !matches!(root.verify(), Ok(true)) || kind_of(root) != Some(Kind::Note) {
                    return Err(Failure::Other);
                }
                if root.is_deleted() {
                    books.remove(root.uid());
                } else {
                    books.insert(root.uid().to_owned(), root.clone());
                }
            }
            if page.done() {
                break;
            }
            if page_number >= MOST_COLLECTION_PAGES {
                return Err(Failure::Other);
            }
            advance(&mut token, page.stoken(), &mut seen)?;
        }
        // Only use keys already admitted by sync. Export must not create new pins.
        for (uid, book) in &books {
            let known = self.collections.get(uid).ok_or(Failure::Other)?;
            let before = fingerprint(&known.collection).ok_or(Failure::Other)?;
            if fingerprint(book).as_ref() != Some(&before) {
                return Err(Failure::Other);
            }
            let meta = book.meta().map_err(|_| Failure::Other)?;
            let name = meta.name().unwrap_or_default();
            let items = manager.item_manager(book).map_err(|e| self.failure(&e))?;
            export.notebook(uid, name);
            self.export_notebook(&items, uid, export)?;
        }
        if id.is_some() && books.is_empty() {
            return Err(Failure::Other);
        }
        Ok(())
    }

    fn export_notebook(&self, items: &ItemManager, book: &str, export: &mut Export) -> Attempt<()> {
        let mut token: Option<String> = None;
        let mut seen = HashSet::new();
        let mut listed = BTreeMap::new();
        for _ in 0..20_000 {
            let options = FetchOptions::new()
                .stoken(token.as_deref())
                .limit(ITEMS_IN_A_PAGE);
            let page = items.list(Some(&options)).map_err(|e| self.failure(&e))?;
            for item in page.data() {
                listed.insert(item.uid().to_owned(), item.clone());
            }
            if page.done() {
                for item in listed.into_values() {
                    if item.is_deleted() {
                        continue;
                    }
                    let added = contained(|| add_note(&item, book, export));
                    if added.flatten().is_none() {
                        export.skipped += 1;
                    }
                }
                return Ok(());
            }
            advance(&mut token, page.stoken(), &mut seen)?;
        }
        Err(Failure::Other)
    }
}

fn add_note(item: &Item, book: &str, export: &mut Export) -> Option<()> {
    let fields = crate::note::Fields::read(&item.meta_raw().ok()?)?;
    if fields.kind.is_some_and(|kind| !kind.is_empty()) {
        return Some(());
    }
    let body = content_of(item)?;
    let title = fields.name.as_ref().and_then(|value| value.as_str());
    let time = fields.mtime.and_then(|value| value.as_f64());
    let time = time.map(|n| n as i64);
    export.note(book, item.uid(), title, time, &body);
    Some(())
}

#[cfg(test)]
mod tests {
    use super::super::offline_tests::{event, Device};
    use super::super::queue_tests::{create, started, waits};
    use super::*;
    use crate::test_server::Loses;

    #[test]
    fn local_export_needs_complete_unlocked_lists_and_accounts_for_bad_items() {
        let device = Device::new(false);
        device.other.add(&device.calendar, &event("One"));
        device.other.add(&device.calendar, "broken");
        let other = device.other.add_calendar("Other");
        device.other.add(&other, &event("Two"));
        let mut account = device.start();
        assert!(account.export_data(ListKind::Event, None).is_err());
        drop(account);
        device.sync_once();
        let mut account = device.start_offline();
        let id = Some(device.calendar.as_str());
        let data = account.export_data(ListKind::Event, id).unwrap();
        assert_eq!((data.count, data.skipped), (1, 1));
        assert_eq!(data.files[0].name, "silentsuite-calendar-home.ics");
        assert_eq!(account.export_data(ListKind::Event, None).unwrap().count, 2);
        assert!(account.export_data(ListKind::Task, id).is_err());
        waits(create(&mut account, &other, "New"));
        assert!(matches!(
            account.export_data(ListKind::Event, None),
            Err(CoreError::WaitingChanges { .. })
        ));
        assert!(account.export_data(ListKind::Event, id).is_ok());
        lock(&account.view).is_locked = true;
        assert!(account.export_data(ListKind::Event, id).is_err());
    }

    #[test]
    fn a_repeated_cursor_cannot_finish_an_export() {
        let mut token = None;
        let mut seen = HashSet::new();
        assert!(advance(&mut token, Some("A"), &mut seen).is_ok());
        assert!(advance(&mut token, Some("B"), &mut seen).is_ok());
        assert!(advance(&mut token, Some("A"), &mut seen).is_err());
        assert!(advance(&mut token, None, &mut seen).is_err());
    }

    #[test]
    fn notes_list_every_page_again_and_fail_offline() {
        let device = Device::new(false);
        let book = device.other.add_collection(Kind::Note, "Ideas");
        let mut account = started(&device);
        device.server.page.set(1);
        for body in ["One", "Two"] {
            device.other.add(&book, body);
        }
        let data = account.export_data(ListKind::Note, Some(&book)).unwrap();
        assert_eq!((data.count, data.skipped), (2, 0));
        assert_eq!(data.files.len(), 2);
        assert_ne!(data.files[0].name, data.files[1].name);
        device.line.loses.set(Loses::Everything);
        assert!(account.export_data(ListKind::Note, None).is_err());
    }
}

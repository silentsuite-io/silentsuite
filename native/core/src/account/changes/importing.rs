//! Import the exact content the user approved. Use the same encrypted queue
//! and revision-bound transactions as ordinary edits, including lost replies.
use super::*;
use crate::import::{Plan, Target};

impl RealAccount {
    pub(crate) fn import_step(
        &mut self,
        id: &str,
        choice: Option<DuplicateChoice>,
    ) -> Result<ImportProgress> {
        let open = self.open.as_mut().ok_or(CoreError::NotSignedIn)?;
        if open.import.as_ref().is_none_or(|plan| plan.id != id) {
            return Err(CoreError::NotFound);
        }
        // A failure consumes the preview. Continuing requires a new comparison.
        let mut plan = open.import.take().ok_or(CoreError::NotFound)?;
        let decision = match (plan.choice, choice) {
            (None, Some(value)) | (Some(value), None) => value,
            _ => return Err(invalid("choose how to handle duplicates once")),
        };
        plan.choice = Some(decision);
        // A periodic sync may be reading our own last batch. Let it finish,
        // yielding between pages, then recheck before saving another item.
        if lock(&self.view).sync.phase == SyncPhase::Syncing && open.due.is_some() {
            let progress = plan.progress.clone();
            open.import = Some(plan);
            self.step();
            return Ok(progress);
        }
        // Recheck the exact collection and item revisions without decrypting
        // the entire address book or calendar again for every batch.
        self.check_import(plan.kind, &plan.list)?;
        if self.list_controls(&plan.list)?.revision != plan.revision {
            return Err(invalid("the destination changed, check the file again"));
        }
        for _ in 0..20 {
            let Some(mut entry) = plan.selection.entries.pop() else {
                break;
            };
            let target = match (plan.index.get(&entry.key), decision) {
                (None, _) => None,
                (Some(_), DuplicateChoice::AddCopies) => {
                    if plan.kind != ListKind::Note {
                        let uid = with_stamp(|stamp| stamp.uid.to_owned());
                        entry.set_uid(plan.kind, &uid)?;
                    }
                    None
                }
                (Some(Some(target)), DuplicateChoice::Update) => Some(target),
                _ => {
                    plan.progress.skipped += 1;
                    continue;
                }
            };
            match self.import_item(&plan, entry, target) {
                Ok(SaveResult::Saved) => plan.progress.saved += 1,
                Ok(SaveResult::Waiting { .. }) => {
                    plan.progress.pending += 1;
                    plan.progress.done = true;
                    break;
                }
                Ok(SaveResult::Refused { .. } | SaveResult::Conflict) | Err(_) => {
                    plan.progress.refused += 1;
                    plan.progress.done = true;
                    break;
                }
            }
        }
        plan.progress.done |= plan.selection.entries.is_empty();
        let result = plan.progress.clone();
        if !result.done {
            plan.revision = self.list_controls(&plan.list)?.revision;
            self.open.as_mut().ok_or(CoreError::NotSignedIn)?.import = Some(plan);
        }
        Ok(result)
    }

    fn import_item(
        &mut self,
        plan: &Plan,
        entry: crate::import::Entry,
        target: Option<&Target>,
    ) -> Result<SaveResult> {
        let list = &plan.list;
        let mut content = entry.content;
        let mut draft = None;
        let kind = match plan.kind {
            ListKind::Note => {
                let note = NoteDraft {
                    notebook_id: list.clone(),
                    title: entry.title.clone(),
                    text: content,
                };
                let modified = entry.modified_ms.unwrap_or_else(now);
                content = crate::note::Pending::encode(&note, modified)?;
                Kind::Note
            }
            ListKind::Event => {
                let event = Event::read(&content).ok_or_else(|| invalid("invalid event"))?;
                let host = TimeZone::system();
                draft = Some(event.import_draft(list, &host));
                Kind::Event
            }
            ListKind::Contact => Kind::Contact,
            ListKind::Task => {
                // In particular, Todoist CSV has no export timestamp. Add one
                // after assigning the stable UID so reimports still match.
                let mut document = crate::ical::import::family(&content, "VTODO")
                    .ok_or_else(|| invalid("invalid task"))?;
                if document.main().property("DTSTAMP").is_none() {
                    edit::set_stamp(document.main_mut(), "DTSTAMP", now());
                    content = document.write();
                }
                Kind::Task
            }
        };
        lock(&self.view).require_writable(kind, list)?;
        if StoredItem::read(kind, String::new(), content.clone()).is_none() {
            return Err(invalid("unreadable item"));
        }
        let open = self.opened()?;
        let mut change = Change {
            kind,
            calendar: list.clone(),
            title: entry.title,
            draft,
            ..new_change()
        };
        let item = if let Some(target) = target {
            let uid = &target.uid;
            let Some(base) = open.version_at(&self.view, list, uid, &target.revision)? else {
                return Ok(self.conflict());
            };
            change.opened = Some(crate::view::items::item_id(list, uid));
            change_of(uid, &base, Some(content))
        } else {
            open.new_item(list, content)?
        };
        change.items.push(item);
        self.save(change)
    }
}

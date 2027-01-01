//! Tasks and contacts, as the apps read them.

use super::{Parsed, Shown, View};
use crate::contact::rows::Origins;
use crate::contact::{self, Contact};
use crate::days::{date, time_zone};
use crate::kind::Kind;
use crate::lists::{contact_key, sort_tasks, task_group, Search};
use crate::queue::Change;
use crate::task::{self, Task};
use crate::types::*;
use crate::Result;

/// Etebase UIDs have no slash in them.
pub(crate) fn item_id(collection: &str, uid: &str) -> String {
    format!("{collection}/{uid}")
}

pub(crate) fn read_item_id(id: &str) -> Option<(&str, &str)> {
    id.split_once('/').filter(|(_, uid)| !uid.contains('/'))
}

impl Shown<'_> {
    fn id(&self) -> String {
        item_id(self.collection_id, self.uid)
    }
}

impl View {
    pub(crate) fn tasks(
        &self,
        search: &str,
        today: CivilDate,
        display_zone: &str,
    ) -> Result<Vec<TaskEntry>> {
        self.require_account()?;
        let search = Search::new(search);
        let today = date(today)?;
        let zone = time_zone(display_zone)?;
        let mut tasks = Vec::new();
        for one in self.all(Kind::Task) {
            let Parsed::Task(task) = &one.item.parsed else {
                continue;
            };
            let draft = &task.draft;
            if !search.finds_task(draft) {
                continue;
            }
            let due = task.due_in(&zone, display_zone);
            tasks.push(TaskEntry {
                id: one.id(),
                revision: one.item.revision.clone(),
                list_id: one.collection_id.to_owned(),
                title: task.title().to_owned(),
                group: task_group(draft.progress, due.as_ref(), today)?,
                due,
                priority: draft.priority,
                progress: draft.progress,
                labels: draft.labels.clone(),
                repeats: task.repeats,
                can_write: task.can_change && self.can_change(one.collection, one.item),
                waiting: one.is_waiting,
            });
        }
        sort_tasks(&mut tasks);
        Ok(tasks)
    }

    /// With its revision, and whether it can be changed.
    fn task(&self, task_id: &str) -> Result<(&Task, &str, bool)> {
        let (list, uid) = read_item_id(task_id).ok_or(CoreError::NotFound)?;
        let (list, item) = self.item(list, uid)?;
        match &item.parsed {
            Parsed::Task(task) => {
                let can_write = task.can_change && self.can_change(list, item);
                Ok((task, &item.revision, can_write))
            }
            _ => Err(CoreError::NotFound),
        }
    }

    pub(crate) fn task_details(&self, task_id: &str) -> Result<TaskDetails> {
        self.require_shown()?;
        let (task, revision, can_write) = self.task(task_id)?;
        let (list, _) = read_item_id(task_id).ok_or(CoreError::NotFound)?;
        Ok(TaskDetails {
            task_id: task_id.to_owned(),
            revision: revision.to_owned(),
            can_write,
            repeats: task.repeats,
            has_relations: !task.related.is_empty()
                || self.all(Kind::Task).any(|other| {
                    matches!(&other.item.parsed, Parsed::Task(child) if child.related.contains(&task.uid))
                }),
            draft: task.draft(list),
        })
    }

    pub(crate) fn contacts(&self, search: &str) -> Result<Vec<ContactEntry>> {
        self.require_account()?;
        let search = Search::new(search);
        let mut found = Vec::new();
        for one in self.all(Kind::Contact) {
            let Parsed::Contact(contact) = &one.item.parsed else {
                continue;
            };
            let draft = &contact.draft;
            if !search.finds_contact(draft) {
                continue;
            }
            let first = |rows: &[ContactRow]| rows.first().map(|row| row.value.clone());
            let entry = ContactEntry {
                id: one.id(),
                revision: one.item.revision.clone(),
                book_id: one.collection_id.to_owned(),
                name: contact.name().to_owned(),
                given: draft.given.clone(),
                family: draft.family.clone(),
                company: draft.company.clone(),
                email: first(&draft.emails).unwrap_or_default(),
                phone: first(&draft.phones).unwrap_or_default(),
                labels: draft.labels.clone(),
                favorite: draft.favorite,
                has_photo: contact.has_photo,
                is_group: contact.is_group,
                can_write: contact.can_change && self.can_change(one.collection, one.item),
                waiting: one.is_waiting,
            };
            found.push((contact_key(draft), entry));
        }
        found.sort_by(|a, b| (&a.0, &a.1.id).cmp(&(&b.0, &b.1.id)));
        Ok(found.into_iter().map(|(_, entry)| entry).collect())
    }

    /// With its revision, and whether it can be changed.
    fn contact(&self, contact_id: &str) -> Result<(&Contact, &str, bool)> {
        let (book, uid) = read_item_id(contact_id).ok_or(CoreError::NotFound)?;
        let (book, item) = self.item(book, uid)?;
        match &item.parsed {
            Parsed::Contact(contact) => {
                let can_write = contact.can_change && self.can_change(book, item);
                Ok((contact, &item.revision, can_write))
            }
            _ => Err(CoreError::NotFound),
        }
    }

    pub(crate) fn contact_details(&self, contact_id: &str) -> Result<ContactDetails> {
        self.require_shown()?;
        let (contact, revision, can_write) = self.contact(contact_id)?;
        let (book, uid) = read_item_id(contact_id).ok_or(CoreError::NotFound)?;
        let (_, item) = self.item(book, uid)?;
        Ok(ContactDetails {
            contact_id: contact_id.to_owned(),
            revision: revision.to_owned(),
            can_write,
            draft: contact.draft(book),
            other_fields: crate::vcard::fields::other(&item.content),
        })
    }

    pub(crate) fn contact_photo(&self, contact_id: &str) -> Result<Option<Vec<u8>>> {
        self.require_shown()?;
        self.contact(contact_id)?;
        let (book, uid) = read_item_id(contact_id).ok_or(CoreError::NotFound)?;
        let (_, item) = self.item(book, uid)?;
        Ok(contact::photo(&item.content))
    }

    pub(super) fn kept_task(&self, change: &Change) -> WaitingContent {
        let list = &change.calendar;
        let read = |content: &str| Some(Task::read(content)?.draft(list));
        let mut draft = change.left().and_then(read);
        let task_id = change.opened.clone();
        let now = task_id.as_deref().map(|id| self.task(id));
        let revision = match now {
            None => None,
            Some(_) if change.is_waiting() => draft.as_ref().map(|_| change.revision()),
            Some(Ok((now, revision, true))) => {
                if let Some(typed) = draft.as_mut() {
                    let base = change.base().and_then(Task::read);
                    task::fit_kept(typed, base.as_ref(), now);
                }
                Some(revision.to_owned())
            }
            Some(_) => None,
        };
        WaitingContent::ForTask {
            task_id,
            revision,
            draft,
        }
    }

    /// For each row of the contact, its place in [`Change::base`].
    fn origins_of(&self, change: &Change) -> Origins {
        let mut origins = change.origins.clone();
        let mut after = change.after;
        while let Some(id) = after {
            let older = self.waiting.iter().find(|older| older.id == id);
            origins.go_back(&older.map(|older| older.origins.clone()).unwrap_or_default());
            after = older.and_then(|older| older.after);
        }
        origins
    }

    pub(super) fn kept_contact(&self, change: &Change) -> WaitingContent {
        let book = &change.calendar;
        let read = |content: &str| Some(Contact::read(content)?.draft(book));
        let left = change.left();
        let mut draft = left.and_then(read);
        let contact_id = change.opened.clone();
        let now = contact_id.as_deref().map(|id| self.contact(id));
        let is_unread = matches!(&now, Some(Err(error)) if *error != CoreError::NotFound);
        let mut base = change.base();
        let revision = match now {
            Some(_) if change.is_waiting() => draft.as_ref().map(|_| change.revision()),
            Some(Ok((now, revision, true))) => {
                if let Some(typed) = &mut draft {
                    let now = now.draft(book);
                    // Without the version the rows came from, all of them are new.
                    let before = base.and_then(read);
                    let origins = before.as_ref().map(|_| self.origins_of(change));
                    origins.unwrap_or_default().apply(typed);
                    contact::fit(typed, before.as_ref().unwrap_or(&now), &now);
                }
                Some(revision.to_owned())
            }
            // It becomes a new contact.
            _ => {
                if let Some(typed) = &mut draft {
                    contact::rows::forget(typed);
                }
                base = None;
                None
            }
        };
        let photo = left.map_or(PhotoEdit::Keep, |left| contact::photo_edit(base, left));
        let is_new = revision.is_none() && !is_unread;
        WaitingContent::ForContact {
            contact_id,
            revision,
            draft,
            photo_lost: is_new
                && photo == PhotoEdit::Keep
                && left.is_some_and(contact::has_picture),
            photo,
        }
    }
}

impl super::StoredItem {
    pub(crate) fn note(revision: String, content: String, meta: &[u8]) -> Option<Self> {
        Some(Self {
            parsed: Parsed::Note(crate::note::Metadata::read(meta)?),
            revision,
            content,
            is_damaged: false,
        })
    }
}

impl View {
    pub(crate) fn notes(&self, query: &str, ids: &[String]) -> Result<Vec<NoteEntry>> {
        self.require_account()?;
        let mut notes = Vec::new();
        for one in self.all(Kind::Note) {
            let Parsed::Note(note) = &one.item.parsed else {
                continue;
            };
            let text = &one.item.content;
            if !ids.iter().any(|id| id == one.collection_id)
                || !crate::note::matches(query, &note.title, text)
            {
                continue;
            }
            notes.push(NoteEntry {
                id: one.id(),
                revision: one.item.revision.clone(),
                notebook_id: one.collection_id.to_owned(),
                title: note.title.clone(),
                excerpt: text.trim().chars().take(200).collect(),
                edited_ms: note.edited_ms,
                can_write: self.can_change(one.collection, one.item),
                waiting: one.is_waiting,
            });
        }
        crate::note::sort(&mut notes);
        Ok(notes)
    }

    pub(crate) fn note_details(&self, note_id: &str) -> Result<NoteDetails> {
        self.require_shown()?;
        let (book, uid) = read_item_id(note_id).ok_or(CoreError::NotFound)?;
        let (collection, item) = self.item(book, uid)?;
        let Parsed::Note(note) = &item.parsed else {
            return Err(CoreError::NotFound);
        };
        Ok(NoteDetails {
            note_id: note_id.to_owned(),
            revision: item.revision.clone(),
            can_write: self.can_change(collection, item),
            draft: NoteDraft {
                notebook_id: book.to_owned(),
                title: note.title.clone(),
                text: item.content.clone(),
            },
        })
    }

    pub(super) fn kept_note(&self, change: &Change) -> WaitingContent {
        let draft = change.left().and_then(crate::note::Pending::read);
        let note_id = change.opened.clone();
        // Never pair an older draft with the revision of somebody else's edit.
        let revision = change.is_waiting().then(|| change.revision());
        WaitingContent::ForNote {
            note_id,
            revision,
            draft: draft.map(|note| note.draft(&change.calendar)),
        }
    }
}

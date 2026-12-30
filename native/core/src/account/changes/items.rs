//! What the user does to tasks and contacts. An item is always changed as a whole, and the text of a
//! change has all that the user typed.

use super::*;
use crate::contact::rows::Origins;
use crate::contact::{self, Contact};
use crate::task::{self, Task};
use crate::view::items::read_item_id;

/// An item that is to be changed.
struct Target<'a> {
    kind: Kind,
    id: &'a str,
    collection: &'a str,
    uid: &'a str,
    opened: Opened,
    replaces: Option<u32>,
}

impl RealAccount {
    pub(crate) fn create_task(
        &mut self,
        draft: TaskDraft,
        change_id: Option<&str>,
    ) -> Result<SaveResult> {
        let mut typed = task::checked(draft)?;
        task::editor_dates(&mut typed, None, false)?;
        lock(&self.view).require_writable(Kind::Task, &typed.list_id)?;
        let replaces = self.replaced(change_id)?;
        if !self.may_create(replaces)? {
            return Ok(self.conflict());
        }
        let open = self.opened()?;
        let kept = replaces
            .and_then(|id| open.queue.get(id))
            .filter(|change| change.kind == Kind::Task)
            .and_then(Change::left);
        let content = with_stamp(|stamp| task::create_with_alarms(&typed, stamp, kept))?;
        self.save_new(Kind::Task, &typed.list_id, &typed.title, content, replaces)
    }

    pub(crate) fn update_task(
        &mut self,
        task_id: &str,
        revision: &str,
        draft: TaskDraft,
        change_id: Option<&str>,
    ) -> Result<SaveResult> {
        let mut typed = task::checked(draft)?;
        let Some(target) = self.target(Kind::Task, task_id, revision, change_id)? else {
            return Ok(self.conflict());
        };
        self.require_same(&target, &typed.list_id)?;
        let old = Task::read(&target.opened.text).ok_or(CoreError::NotFound)?;
        task::editor_dates(&mut typed, Some(&old.draft), old.repeats)?;
        self.save_task(target, &typed)
    }

    pub(crate) fn set_task_done(
        &mut self,
        task_id: &str,
        revision: &str,
        done: bool,
    ) -> Result<SaveResult> {
        let Some(target) = self.target(Kind::Task, task_id, revision, None)? else {
            return Ok(self.conflict());
        };
        let task = Task::read(&target.opened.text).ok_or(CoreError::NotFound)?;
        let mut typed = task.draft(target.collection);
        (typed.progress, typed.percent) = if done {
            (TaskProgress::Completed, 100)
        } else {
            (TaskProgress::NeedsAction, 0)
        };
        self.save_task(target, &typed)
    }

    fn save_task(&mut self, target: Target, typed: &TaskDraft) -> Result<SaveResult> {
        let content = with_stamp(|stamp| task::update(&target.opened.text, typed, stamp))?;
        self.save_changed(target, &typed.title, Some(content), Origins::default())
    }

    pub(crate) fn delete_task(
        &mut self,
        task_id: &str,
        revision: &str,
        change_id: Option<&str>,
    ) -> Result<SaveResult> {
        let Some(target) = self.target(Kind::Task, task_id, revision, change_id)? else {
            return Ok(self.conflict());
        };
        let task = Task::read(&target.opened.text).ok_or(CoreError::NotFound)?;
        self.delete(target, &task.draft.title, task.can_change)
    }

    pub(crate) fn create_contact(
        &mut self,
        mut draft: ContactDraft,
        photo: &PhotoEdit,
        change_id: Option<&str>,
    ) -> Result<SaveResult> {
        contact::check_photo(photo)?;
        lock(&self.view).require_writable(Kind::Contact, &draft.book_id)?;
        let replaces = self.replaced(change_id)?;
        contact::rows::forget(&mut draft);
        let kept = self.kept_contact(replaces);
        let typed = contact::checked(draft, None, kept.as_ref())?;
        if !self.may_create(replaces)? {
            return Ok(self.conflict());
        }
        let content = with_stamp(|stamp| contact::create(&typed, photo, stamp))?;
        let (book, name) = (&typed.book_id, &typed.shown_name);
        self.save_new(Kind::Contact, book, name, content, replaces)
    }

    pub(crate) fn update_contact(
        &mut self,
        contact_id: &str,
        revision: &str,
        draft: ContactDraft,
        photo: &PhotoEdit,
        change_id: Option<&str>,
    ) -> Result<SaveResult> {
        contact::check_photo(photo)?;
        let Some(target) = self.target(Kind::Contact, contact_id, revision, change_id)? else {
            return Ok(self.conflict());
        };
        self.require_same(&target, &draft.book_id)?;
        let before = Contact::read(&target.opened.text).ok_or(CoreError::NotFound)?;
        let kept = self.kept_contact(target.replaces);
        let typed = contact::checked(draft, Some(&before.draft), kept.as_ref())?;
        self.save_contact(target, &typed, photo)
    }

    pub(crate) fn set_contact_favorite(
        &mut self,
        contact_id: &str,
        revision: &str,
        favorite: bool,
    ) -> Result<SaveResult> {
        let Some(target) = self.target(Kind::Contact, contact_id, revision, None)? else {
            return Ok(self.conflict());
        };
        let before = Contact::read(&target.opened.text).ok_or(CoreError::NotFound)?;
        let mut typed = before.draft(target.collection);
        typed.favorite = favorite;
        self.save_contact(target, &typed, &PhotoEdit::Keep)
    }

    fn kept_contact(&self, change: Option<u32>) -> Option<ContactDraft> {
        let change = self.open.as_ref()?.queue.get(change?)?;
        Contact::read(change.left()?).map(|kept| kept.draft)
    }

    fn save_contact(
        &mut self,
        target: Target,
        typed: &ContactDraft,
        photo: &PhotoEdit,
    ) -> Result<SaveResult> {
        let text = &target.opened.text;
        let content = with_stamp(|stamp| contact::update(text, typed, photo, stamp))?;
        self.save_changed(target, &typed.shown_name, Some(content), Origins::of(typed))
    }

    pub(crate) fn delete_contact(
        &mut self,
        contact_id: &str,
        revision: &str,
        change_id: Option<&str>,
    ) -> Result<SaveResult> {
        let Some(target) = self.target(Kind::Contact, contact_id, revision, change_id)? else {
            return Ok(self.conflict());
        };
        let contact = Contact::read(&target.opened.text).ok_or(CoreError::NotFound)?;
        self.delete(target, contact.name(), contact.can_change)
    }

    /// `None` if it is not the version the user saw.
    fn target<'a>(
        &self,
        kind: Kind,
        id: &'a str,
        revision: &str,
        change_id: Option<&str>,
    ) -> Result<Option<Target<'a>>> {
        let (collection, uid) = read_item_id(id).ok_or(CoreError::NotFound)?;
        lock(&self.view).require_writable(kind, collection)?;
        let replaces = self.replaced(change_id)?;
        let opened = self
            .opened()?
            .version_at(&self.view, collection, uid, revision)?;
        Ok(opened.map(|opened| Target {
            kind,
            id,
            collection,
            uid,
            opened,
            replaces,
        }))
    }

    fn require_same(&self, target: &Target, collection: &str) -> Result<()> {
        if collection == target.collection {
            return Ok(());
        }
        lock(&self.view).require_writable(target.kind, collection)?;
        Err(CoreError::Unsupported {
            detail: "this cannot move to another list yet".to_owned(),
        })
    }

    fn delete(&mut self, target: Target, title: &str, can_change: bool) -> Result<SaveResult> {
        if !can_change {
            return Err(CoreError::Unsupported {
                detail: "this cannot be changed safely".to_owned(),
            });
        }
        self.save_changed(target, title, None, Origins::default())
    }

    /// `text` without a value deletes it.
    fn save_changed(
        &mut self,
        target: Target,
        title: &str,
        text: Option<String>,
        origins: Origins,
    ) -> Result<SaveResult> {
        let opened = target.opened;
        self.save(Change {
            kind: target.kind,
            calendar: target.collection.to_owned(),
            title: title.to_owned(),
            opened: Some(target.id.to_owned()),
            origins,
            items: vec![change_of(target.uid, &opened, text)],
            edited: opened.after.map(|_| opened.text),
            after: opened.after,
            replaces: target.replaces,
            ..new_change()
        })
    }

    fn save_new(
        &mut self,
        kind: Kind,
        collection: &str,
        title: &str,
        content: String,
        replaces: Option<u32>,
    ) -> Result<SaveResult> {
        let item = self.opened()?.new_item(collection, content)?;
        self.save(Change {
            kind,
            calendar: collection.to_owned(),
            title: title.to_owned(),
            items: vec![item],
            replaces,
            ..new_change()
        })
    }
}

impl RealAccount {
    pub(crate) fn create_note(
        &mut self,
        draft: NoteDraft,
        change_id: Option<&str>,
    ) -> Result<NoteSave> {
        let book = &draft.notebook_id;
        lock(&self.view).require_writable(Kind::Note, book)?;
        let replaces = self.replaced(change_id)?;
        if let Some(id) = replaces {
            let change = self.opened()?.queue.find(id).ok_or(CoreError::NotFound)?;
            if change.kind != Kind::Note || change.left().is_none() {
                return Err(invalid("only a kept note can be copied"));
            }
            if !self.is_unsaved(id)? {
                self.conflict();
                return Ok(NoteSave::conflict());
            }
        }
        let mut item = self.opened()?.new_item(book, String::new())?;
        item.text = Some(crate::note::Pending::encode(&draft, now())?);
        let id = crate::view::items::item_id(book, &item.uid);
        let result = self.save(Change {
            kind: Kind::Note,
            calendar: book.clone(),
            title: draft.title,
            items: vec![item],
            replaces,
            ..new_change()
        })?;
        Ok(NoteSave::new(result, || lock(&self.view).note_details(&id)))
    }

    pub(crate) fn update_note(
        &mut self,
        id: &str,
        revision: &str,
        draft: NoteDraft,
        change_id: Option<&str>,
    ) -> Result<NoteSave> {
        if change_id.is_some() {
            self.conflict();
            return Ok(NoteSave::conflict());
        }
        let Some(target) = self.target(Kind::Note, id, revision, None)? else {
            self.conflict();
            return Ok(NoteSave::conflict());
        };
        self.require_same(&target, &draft.notebook_id)?;
        let text = crate::note::Pending::encode(&draft, now())?;
        let result = self.save_changed(target, &draft.title, Some(text), Origins::default())?;
        Ok(NoteSave::new(result, || lock(&self.view).note_details(id)))
    }

    pub(crate) fn delete_note(
        &mut self,
        id: &str,
        revision: &str,
        change_id: Option<&str>,
    ) -> Result<SaveResult> {
        if change_id.is_some() {
            return Ok(self.conflict());
        }
        let Some(target) = self.target(Kind::Note, id, revision, None)? else {
            return Ok(self.conflict());
        };
        let note = crate::note::Pending::read(&target.opened.text).ok_or(CoreError::NotFound)?;
        self.delete(target, &note.title, true)
    }
}

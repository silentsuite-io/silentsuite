//! Made-up contacts. The rows of a stored one are numbered by their place.

use super::waiting::Edit;
use super::{Content, FakeAccount};
use crate::contact::rows::{numbered, Row};
use crate::contact::{check_photo, checked};
use crate::lists::{contact_key, Search};
use crate::types::*;
use crate::Result;

#[derive(Clone)]
pub(super) struct FakeContact {
    pub(super) draft: ContactDraft,
    pub(super) photo: Option<Vec<u8>>,
    pub(super) is_group: bool,
    /// False for one that cannot be changed safely.
    pub(super) can_change: bool,
}

impl FakeAccount {
    pub(crate) fn address_books(&self) -> Result<Vec<ItemList>> {
        self.lists(&self.address_books)
    }

    pub(crate) fn contacts(&self, search: &str) -> Result<Vec<ContactEntry>> {
        let search = Search::new(search);
        let mut found = Vec::new();
        for (id, item, waiting) in self.all()? {
            let Content::Contact(contact) = &item.content else {
                continue;
            };
            let draft = &contact.draft;
            if !search.finds_contact(draft) {
                continue;
            }
            let first = |rows: &[ContactRow]| rows.first().map(|row| row.value.clone());
            let entry = ContactEntry {
                id: id.to_string(),
                revision: item.revision.to_string(),
                book_id: draft.book_id.clone(),
                name: draft.shown_name.clone(),
                given: draft.given.clone(),
                family: draft.family.clone(),
                company: draft.company.clone(),
                email: first(&draft.emails).unwrap_or_default(),
                phone: first(&draft.phones).unwrap_or_default(),
                labels: draft.labels.clone(),
                favorite: draft.favorite,
                has_photo: contact.photo.is_some(),
                is_group: contact.is_group,
                can_write: self.can_change(contact),
                waiting,
            };
            found.push((contact_key(draft), id, entry));
        }
        found.sort_by(|a, b| (&a.0, a.1).cmp(&(&b.0, b.1)));
        Ok(found.into_iter().map(|(_, _, entry)| entry).collect())
    }

    pub(crate) fn contact_details(&self, contact_id: &str) -> Result<ContactDetails> {
        let (_, contact, revision) = self.contact(contact_id)?;
        Ok(ContactDetails {
            contact_id: contact_id.to_owned(),
            revision,
            can_write: self.can_change(contact),
            draft: contact.draft.clone(),
            other_fields: Vec::new(),
        })
    }

    pub(crate) fn contact_photo(&self, contact_id: &str) -> Result<Option<Vec<u8>>> {
        let (_, contact, _) = self.contact(contact_id)?;
        Ok(contact.photo.clone())
    }

    fn kept_contact(&self, change_id: Option<&str>) -> Option<&ContactDraft> {
        let mut changes = self.changes.iter().map(|change| &change.shown);
        let kept = changes.find(|kept| Some(kept.change_id.as_str()) == change_id)?;
        match &kept.content {
            WaitingContent::ForContact { draft, .. } => draft.as_ref(),
            _ => None,
        }
    }

    pub(super) fn can_change(&self, contact: &FakeContact) -> bool {
        contact.can_change && self.can_write(&contact.draft.book_id)
    }

    /// With its number and revision.
    fn contact(&self, contact_id: &str) -> Result<(u32, &FakeContact, String)> {
        let id = contact_id.parse().map_err(|_| CoreError::NotFound)?;
        let item = self.opened(id)?;
        match &item.content {
            Content::Contact(contact) => Ok((id, contact, item.revision.to_string())),
            _ => Err(CoreError::NotFound),
        }
    }

    /// A contact that is to be changed, or `None` if it is not the version the user saw.
    fn writable_contact(
        &self,
        contact_id: &str,
        revision: &str,
    ) -> Result<Option<(u32, FakeContact)>> {
        self.require_access()?;
        let (id, contact, current) = self.contact(contact_id)?;
        self.require_writable(&contact.draft.book_id)?;
        if !self.can_change(contact) {
            return Err(CoreError::Unsupported {
                detail: "this contact cannot be changed safely".to_owned(),
            });
        }
        Ok((current == revision).then(|| (id, contact.clone())))
    }

    pub(crate) fn create_contact(
        &mut self,
        draft: ContactDraft,
        photo: PhotoEdit,
        replaces: Option<&str>,
    ) -> Result<SaveResult> {
        self.require_writable(&draft.book_id)?;
        let replaces = self.replaced(replaces)?;
        let kept = self.kept_contact(replaces.as_deref());
        let typed = checked(draft, None, kept)?;
        if self.is_still_there(replaces.as_deref())? {
            return Ok(SaveResult::Conflict);
        }
        let contact = FakeContact {
            photo: new_photo(&photo, None)?,
            draft: numbered(&typed),
            is_group: typed.is_group(),
            can_change: true,
        };
        let id = self.number();
        self.write(edit(id, None, contact, typed, photo), replaces)
    }

    pub(crate) fn update_contact(
        &mut self,
        contact_id: &str,
        revision: &str,
        draft: ContactDraft,
        photo: PhotoEdit,
        replaces: Option<&str>,
    ) -> Result<SaveResult> {
        let found = self.writable_contact(contact_id, revision)?;
        let replaces = self.replaced(replaces)?;
        // First: the rows of an old draft need not fit.
        let Some((id, mut contact)) = found else {
            return Ok(SaveResult::Conflict);
        };
        let kept = self.kept_contact(replaces.as_deref());
        let typed = checked(draft, Some(&contact.draft), kept)?;
        if typed.book_id != contact.draft.book_id {
            return Err(CoreError::Unsupported {
                detail: "a contact cannot move to another address book yet".to_owned(),
            });
        }
        contact.photo = new_photo(&photo, contact.photo)?;
        contact.is_group = typed.is_group();
        contact.draft = numbered(&typed);
        self.write(edit(id, Some(contact_id), contact, typed, photo), replaces)
    }

    pub(crate) fn set_contact_favorite(
        &mut self,
        contact_id: &str,
        revision: &str,
        favorite: bool,
    ) -> Result<SaveResult> {
        let Some((id, mut contact)) = self.writable_contact(contact_id, revision)? else {
            return Ok(SaveResult::Conflict);
        };
        contact.draft.favorite = favorite;
        let typed = contact.draft.clone();
        let edit = edit(id, Some(contact_id), contact, typed, PhotoEdit::Keep);
        self.write(edit, None)
    }

    pub(crate) fn delete_contact(
        &mut self,
        contact_id: &str,
        revision: &str,
        replaces: Option<&str>,
    ) -> Result<SaveResult> {
        let found = self.writable_contact(contact_id, revision)?;
        let replaces = self.replaced(replaces)?;
        let Some((id, contact)) = found else {
            return Ok(SaveResult::Conflict);
        };
        let edit = Edit {
            item: id,
            after: None,
            title: contact.draft.shown_name,
            content: WaitingContent::ForContact {
                contact_id: Some(contact_id.to_owned()),
                revision: None,
                draft: None,
                photo: PhotoEdit::Keep,
                photo_lost: false,
            },
        };
        self.write(edit, replaces)
    }
}

/// `typed` has the places its rows came from. `contact` is what it becomes.
pub(super) fn edit(
    item: u32,
    contact_id: Option<&str>,
    contact: FakeContact,
    typed: ContactDraft,
    photo: PhotoEdit,
) -> Edit {
    Edit {
        item,
        title: typed.shown_name.clone(),
        content: WaitingContent::ForContact {
            contact_id: contact_id.map(str::to_owned),
            revision: None,
            draft: Some(typed),
            photo,
            photo_lost: false,
        },
        after: Some(Content::Contact(contact)),
    }
}

fn new_photo(photo: &PhotoEdit, before: Option<Vec<u8>>) -> Result<Option<Vec<u8>>> {
    check_photo(photo)?;
    Ok(match photo {
        PhotoEdit::Keep => before,
        PhotoEdit::Remove => None,
        PhotoEdit::Replace { jpeg } => Some(jpeg.clone()),
    })
}

/// The rows of `newer` name places in `older`. Afterwards they name the places those came from.
pub(super) fn trace(older: &WaitingContent, newer: &mut WaitingContent) {
    fn rows<R: Row>(older: &[R], newer: &mut [R]) {
        for row in newer {
            let origin = row.place().and_then(|place| older.get(place));
            row.set_place(origin.and_then(R::place));
        }
    }
    if let (
        WaitingContent::ForContact {
            draft: Some(older), ..
        },
        WaitingContent::ForContact {
            draft: Some(newer), ..
        },
    ) = (older, newer)
    {
        rows(&older.phones, &mut newer.phones);
        rows(&older.emails, &mut newer.emails);
        rows(&older.addresses, &mut newer.addresses);
        rows(&older.more, &mut newer.more);
    }
}

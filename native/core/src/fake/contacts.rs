//! Made-up contacts. The rows of a stored one are numbered by their place.

use super::waiting::Edit;
use super::{Content, FakeAccount};
use crate::days::{date, invalid};
use crate::lists::{contact_key, is_found};
use crate::types::*;
use crate::Result;

const PHONES: &[&str] = &[
    "cell",
    "home",
    "work",
    "voice",
    "fax",
    "home,fax",
    "work,fax",
    "pager",
    "text",
    "video",
    "textphone",
    "callback",
    "main",
    "car",
    "msg",
    "bbs",
    "modem",
    "isdn",
    "pcs",
    "other",
];
const PLACES: &[&str] = &["home", "work", "other"];
const LARGEST_PHOTO: usize = 750_000;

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
        let mut found = Vec::new();
        for (id, item, waiting) in self.all()? {
            let Content::Contact(contact) = &item.content else {
                continue;
            };
            let draft = &contact.draft;
            if !is_found(draft, search) {
                continue;
            }
            let first = |rows: &[ContactRow]| rows.first().map(|row| row.value.clone());
            let entry = ContactEntry {
                id: id.to_string(),
                revision: item.revision.to_string(),
                book_id: draft.book_id.clone(),
                name: draft.shown_name.clone(),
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
        })
    }

    pub(crate) fn contact_photo(&self, contact_id: &str) -> Result<Option<Vec<u8>>> {
        let (_, contact, _) = self.contact(contact_id)?;
        Ok(contact.photo.clone())
    }

    fn can_change(&self, contact: &FakeContact) -> bool {
        !contact.is_group && contact.can_change && self.can_write(&contact.draft.book_id)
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
        let typed = checked(draft, None)?;
        let contact = FakeContact {
            photo: new_photo(&photo, None)?,
            draft: numbered(&typed),
            is_group: false,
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
        let typed = checked(draft, Some(&contact.draft))?;
        if typed.book_id != contact.draft.book_id {
            return Err(CoreError::Unsupported {
                detail: "a contact cannot move to another address book yet".to_owned(),
            });
        }
        contact.photo = new_photo(&photo, contact.photo)?;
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
        },
        after: Some(Content::Contact(contact)),
    }
}

fn new_photo(photo: &PhotoEdit, before: Option<Vec<u8>>) -> Result<Option<Vec<u8>>> {
    match photo {
        PhotoEdit::Keep => Ok(before),
        PhotoEdit::Remove => Ok(None),
        PhotoEdit::Replace { jpeg } => {
            if !jpeg.starts_with(&[0xff, 0xd8, 0xff]) {
                return Err(invalid("the photo is not a JPEG"));
            }
            if jpeg.len() > LARGEST_PHOTO {
                return Err(invalid("the photo is too large"));
            }
            Ok(Some(jpeg.clone()))
        }
    }
}

/// `before` is the contact that is changed.
fn checked(mut draft: ContactDraft, before: Option<&ContactDraft>) -> Result<ContactDraft> {
    if draft.shown_name.trim().is_empty() {
        let names = [draft.given.trim(), draft.family.trim()];
        let name = names.join(" ").trim().to_owned();
        draft.shown_name = if name.is_empty() {
            draft.company.trim().to_owned()
        } else {
            name
        };
        if draft.shown_name.is_empty() {
            return Err(invalid("a contact needs a name"));
        }
    }
    if let Some(Birthday::Date { year, month, day }) = draft.born {
        // Without a year it can be the 29th of February.
        let year = year.unwrap_or(2000);
        date(CivilDate { year, month, day })?;
    }
    let (phones, emails, addresses) = match before {
        Some(before) => (
            before.phones.as_slice(),
            before.emails.as_slice(),
            before.addresses.as_slice(),
        ),
        None => (&[][..], &[][..], &[][..]),
    };
    check_rows(&mut draft.phones, phones, PHONES)?;
    check_rows(&mut draft.emails, emails, PLACES)?;
    check_rows(&mut draft.addresses, addresses, PLACES)?;
    Ok(draft)
}

/// Leaves out empty rows.
fn check_rows<R: Row>(rows: &mut Vec<R>, before: &[R], kinds: &[&str]) -> Result<()> {
    rows.retain(|row| !row.is_empty());
    for row in rows {
        let stored = match row.place() {
            Some(place) => Some(
                before
                    .get(place)
                    .ok_or_else(|| invalid("no such stored row"))?,
            ),
            None => None,
        };
        let is_kept = stored.is_some_and(|stored| stored.kind() == row.kind());
        if !is_kept && !kinds.contains(&row.kind()) {
            return Err(invalid("unknown kind of row"));
        }
    }
    Ok(())
}

pub(super) fn numbered(draft: &ContactDraft) -> ContactDraft {
    fn number<R: Row>(rows: &mut [R]) {
        for (place, row) in rows.iter_mut().enumerate() {
            row.set_place(Some(place));
        }
    }
    let mut draft = draft.clone();
    number(&mut draft.phones);
    number(&mut draft.emails);
    number(&mut draft.addresses);
    draft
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
    }
}

/// The rows of `draft` name places in `base`. Afterwards they name the places of the same rows in
/// `now`. A row that only `now` has is added, so that nobody takes it for a deleted one. One that the
/// user did not touch goes if it is not in `now`, because another client changed or deleted it.
pub(super) fn fit(draft: &mut ContactDraft, base: &ContactDraft, now: &ContactDraft) {
    fn rows<R: Row>(rows: &mut Vec<R>, base: &[R], now: &[R]) {
        let mut left: Vec<usize> = (0..now.len()).collect();
        let places: Vec<Option<usize>> = base
            .iter()
            .map(|old| {
                let found = left.iter().position(|place| now[*place].is_same(old))?;
                Some(left.remove(found))
            })
            .collect();
        rows.retain(|row| {
            let is_gone = |old: usize| places[old].is_none() && base[old].is_same(row);
            !row.place().is_some_and(is_gone)
        });
        for row in rows.iter_mut() {
            let place = row.place().and_then(|old| *places.get(old)?);
            row.set_place(place);
        }
        rows.extend(left.into_iter().map(|place| now[place].clone()));
    }
    rows(&mut draft.phones, &base.phones, &now.phones);
    rows(&mut draft.emails, &base.emails, &now.emails);
    rows(&mut draft.addresses, &base.addresses, &now.addresses);
}

trait Row: Clone + PartialEq {
    fn stored_row(&self) -> Option<i32>;
    fn stored_row_mut(&mut self) -> &mut Option<i32>;
    fn kind(&self) -> &str;
    fn is_empty(&self) -> bool;

    /// A negative number is a place nobody has.
    fn place(&self) -> Option<usize> {
        self.stored_row()
            .map(|place| usize::try_from(place).unwrap_or(usize::MAX))
    }

    fn set_place(&mut self, place: Option<usize>) {
        *self.stored_row_mut() = place.and_then(|place| i32::try_from(place).ok());
    }

    /// Wherever they are.
    fn is_same(&self, other: &Self) -> bool {
        let mut moved = other.clone();
        *moved.stored_row_mut() = self.stored_row();
        *self == moved
    }
}

impl Row for ContactRow {
    fn stored_row(&self) -> Option<i32> {
        self.stored_row
    }

    fn stored_row_mut(&mut self) -> &mut Option<i32> {
        &mut self.stored_row
    }

    fn kind(&self) -> &str {
        &self.kind
    }

    fn is_empty(&self) -> bool {
        self.value.trim().is_empty()
    }
}

impl Row for AddressRow {
    fn stored_row(&self) -> Option<i32> {
        self.stored_row
    }

    fn stored_row_mut(&mut self) -> &mut Option<i32> {
        &mut self.stored_row
    }

    fn kind(&self) -> &str {
        &self.kind
    }

    fn is_empty(&self) -> bool {
        let parts = [
            &self.street,
            &self.city,
            &self.region,
            &self.postal_code,
            &self.country,
        ];
        parts.iter().all(|part| part.trim().is_empty())
    }
}

//! Phone numbers, email and postal addresses. A row the user edits names its place among those of
//! the contact that was opened, so that what is not shown of it can stay.

use serde::{Deserialize, Serialize};

use crate::days::invalid;
use crate::ical::escape;
use crate::types::{AddressRow, ContactDraft, ContactRow};
use crate::vcard::Card;
use crate::Result;

/// Leaves out empty rows. Those that were there before come first, in their order.
pub(super) fn check<R: Row>(
    rows: &mut Vec<R>,
    before: &[R],
    kept: &[R],
    kinds: &[&str],
) -> Result<()> {
    rows.retain(|row| !row.is_empty());
    let mut used = vec![false; before.len()];
    for row in rows.iter() {
        let place = row.place();
        let stored = place.map(|place| before.get(place));
        if stored.is_some_and(|stored| stored.is_none()) {
            return Err(invalid("no such stored row"));
        }
        if place.is_some_and(|place| std::mem::replace(&mut used[place], true)) {
            return Err(invalid("two rows came from the same one"));
        }
        let mut known = stored.flatten().into_iter().chain(kept);
        let is_known = known.any(|known| known.kind() == row.kind());
        if !is_known && !kinds.contains(&row.kind()) {
            return Err(invalid("unknown kind of row"));
        }
    }
    rows.sort_by_key(|row| row.place().unwrap_or(usize::MAX));
    Ok(())
}

/// As the rows of the contact that was saved like this.
pub(crate) fn numbered(draft: &ContactDraft) -> ContactDraft {
    fn number<R: Row>(rows: &mut [R]) {
        for (place, row) in rows.iter_mut().enumerate() {
            row.set_place(Some(place));
        }
    }
    let mut draft = draft.clone();
    number(&mut draft.phones);
    number(&mut draft.emails);
    number(&mut draft.addresses);
    number(&mut draft.more);
    draft
}

/// For each row of a changed contact, its place in the version the user had opened.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub(crate) struct Origins {
    phones: Vec<Option<usize>>,
    emails: Vec<Option<usize>>,
    addresses: Vec<Option<usize>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    more: Option<Vec<Option<usize>>>,
}

impl Origins {
    pub(crate) fn of(typed: &ContactDraft) -> Self {
        fn places<R: Row>(rows: &[R]) -> Vec<Option<usize>> {
            rows.iter().map(R::place).collect()
        }
        Self {
            phones: places(&typed.phones),
            emails: places(&typed.emails),
            addresses: places(&typed.addresses),
            more: Some(places(&typed.more)),
        }
    }

    /// Older queues counted neither box-only addresses nor extended fields.
    /// Translate the original positions before composing any pending edits.
    pub(crate) fn upgrade(&mut self, before: &str, after: &str) {
        if self.more.is_some() {
            return;
        }
        let Some(old) = super::Contact::read(before) else {
            return;
        };
        let Some(new) = super::Contact::read(after) else {
            return;
        };
        let mut visible = Vec::new();
        let mut hidden = Vec::new();
        for (index, row) in old.draft.addresses.iter().enumerate() {
            if row.was_hidden() {
                hidden.push(index);
            } else {
                visible.push(index);
            }
        }
        let mut hidden = hidden.into_iter();
        let mut places = self.addresses.iter();
        self.addresses = new
            .draft
            .addresses
            .iter()
            .map(|row| {
                if row.was_hidden() {
                    hidden.next()
                } else {
                    visible.get((*places.next()?)?).copied()
                }
            })
            .collect();
        // These properties could not be edited in the older app.
        self.more = Some((0..old.draft.more.len()).map(Some).collect());
    }

    /// The version these are places in was made by a change with `older`. Afterwards they are places in
    /// the version before that change.
    pub(crate) fn go_back(&mut self, older: &Self) {
        fn trace(places: &mut [Option<usize>], older: &[Option<usize>]) {
            for place in places {
                *place = place.and_then(|place| *older.get(place)?);
            }
        }
        trace(&mut self.phones, &older.phones);
        trace(&mut self.emails, &older.emails);
        trace(&mut self.addresses, &older.addresses);
        if let Some(more) = &mut self.more {
            trace(more, older.more.as_deref().unwrap_or_default());
        }
    }

    pub(crate) fn apply(&self, draft: &mut ContactDraft) {
        fn set<R: Row>(rows: &mut [R], places: &[Option<usize>]) {
            for (index, row) in rows.iter_mut().enumerate() {
                row.set_place(places.get(index).copied().flatten());
            }
        }
        set(&mut draft.phones, &self.phones);
        set(&mut draft.emails, &self.emails);
        set(&mut draft.addresses, &self.addresses);
        set(&mut draft.more, self.more.as_deref().unwrap_or_default());
    }
}

/// Something new has no rows yet.
pub(crate) fn forget(draft: &mut ContactDraft) {
    fn rows<R: Row>(rows: &mut [R]) {
        rows.iter_mut().for_each(|row| row.set_place(None));
    }
    rows(&mut draft.phones);
    rows(&mut draft.emails);
    rows(&mut draft.addresses);
    rows(&mut draft.more);
}

/// The rows of `draft` name places in `base`. Afterwards they name the places of the same rows in
/// `now`. A row that only `now` has is added, so that nobody takes it for a deleted one. One that the
/// user did not touch goes if it is not in `now`, because another client changed or deleted it.
pub(super) fn fit<R: Row>(rows: &mut Vec<R>, base: &[R], now: &[R]) {
    let mut left: Vec<usize> = (0..now.len()).collect();
    let places: Vec<Option<usize>> = base
        .iter()
        .map(|old| {
            let found = left.iter().position(|place| now[*place].is_same(old))?;
            Some(left.remove(found))
        })
        .collect();
    rows.retain(|row| {
        let is_gone = |old: usize| places.get(old) == Some(&None) && base[old].is_same(row);
        !row.place().is_some_and(is_gone)
    });
    for row in rows.iter_mut() {
        let place = row.place().and_then(|old| *places.get(old)?);
        row.set_place(place);
    }
    rows.extend(left.into_iter().map(|place| now[place].clone()));
}

pub(crate) trait Row: Clone + PartialEq {
    fn stored_row(&self) -> Option<i32>;
    fn stored_row_mut(&mut self) -> &mut Option<i32>;
    fn kind(&self) -> &str;
    fn is_empty(&self) -> bool;
    /// The value of a line for a new row.
    fn new_value(&self) -> String;
    /// Writes what is not as in `old`.
    fn write_value(&self, old: &Self, card: &mut Card, at: usize);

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

    fn new_value(&self) -> String {
        escape(&self.value)
    }

    fn write_value(&self, old: &Self, card: &mut Card, at: usize) {
        if self.value != old.value {
            card.set_text_at(at, &self.value);
        }
    }
}

impl AddressRow {
    fn was_hidden(&self) -> bool {
        self.parts()[2..].iter().all(|part| part.trim().is_empty())
    }

    fn parts(&self) -> [&String; 7] {
        [
            &self.po_box,
            &self.second_line,
            &self.street,
            &self.city,
            &self.region,
            &self.postal_code,
            &self.country,
        ]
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
        self.parts().iter().all(|part| part.trim().is_empty())
    }

    fn new_value(&self) -> String {
        let parts = self.parts().map(|part| escape(part));
        parts.join(";")
    }

    fn write_value(&self, old: &Self, card: &mut Card, at: usize) {
        let parts = self.parts().into_iter().zip(old.parts()).enumerate();
        let changed = parts.filter(|(_, (new, old))| new != old);
        let changed: Vec<(usize, &str)> = changed
            .map(|(place, (new, _))| (place, new.as_str()))
            .collect();
        if !changed.is_empty() {
            card.set_components(at, &changed);
        }
    }
}

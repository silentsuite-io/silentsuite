//! Phone numbers, email and postal addresses. A row the user edits names its place among those of
//! the contact that was opened, so that what is not shown of it can stay.

use crate::days::invalid;
use crate::ical::escape;
use crate::types::{AddressRow, ContactDraft, ContactRow};
use crate::vcard::Card;
use crate::Result;

/// Leaves out empty rows. Those that were there before come first, in their order.
pub(super) fn check<R: Row>(rows: &mut Vec<R>, before: &[R], kinds: &[&str]) -> Result<()> {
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
        let is_kept = stored
            .flatten()
            .is_some_and(|stored| stored.kind() == row.kind());
        if !is_kept && !kinds.contains(&row.kind()) {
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
    draft
}

/// Something new has no rows yet.
pub(crate) fn forget(draft: &mut ContactDraft) {
    fn rows<R: Row>(rows: &mut [R]) {
        rows.iter_mut().for_each(|row| row.set_place(None));
    }
    rows(&mut draft.phones);
    rows(&mut draft.emails);
    rows(&mut draft.addresses);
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
        let is_gone = |old: usize| {
            places.get(old) == Some(&None) && base[old].is_same(row)
        };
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
    fn parts(&self) -> [&String; 5] {
        [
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
        format!(";;{}", parts.join(";"))
    }

    fn write_value(&self, old: &Self, card: &mut Card, at: usize) {
        let parts = self.parts().into_iter().zip(old.parts()).enumerate();
        let changed = parts.filter(|(_, (new, old))| new != old);
        let changed: Vec<(usize, &str)> = changed
            .map(|(place, (new, _))| (place + 2, new.as_str()))
            .collect();
        if !changed.is_empty() {
            card.set_components(at, &changed);
        }
    }
}

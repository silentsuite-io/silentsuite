use super::*;
use crate::lists::ListEdit;

impl Content {
    pub(super) fn parent_list(&self) -> &str {
        match self {
            Self::Event(event) => &event.draft.calendar_id,
            Self::Task(task) => &task.draft.list_id,
            Self::Contact(contact) => &contact.draft.book_id,
            Self::Note(note, _) => &note.notebook_id,
        }
    }
}

impl FakeAccount {
    pub(crate) fn list_controls(&self, id: &str) -> Result<ListControls> {
        self.require_session()?;
        if self.is_locked() {
            return Err(CoreError::AccessUnconfirmed);
        }
        let (name, color, size) = if let Some(row) = self.calendars.iter().find(|row| row.id == id)
        {
            (&row.name, &row.color, self.calendars.len())
        } else {
            [&self.task_lists, &self.address_books, &self.notebooks]
                .into_iter()
                .find_map(|rows| {
                    let row = rows.iter().find(|row| row.id == id)?;
                    Some((&row.name, &row.color, rows.len()))
                })
                .ok_or(CoreError::NotFound)?
        };
        let items: Vec<_> = self
            .items
            .iter()
            .filter(|(_, item)| item.content.parent_list() == id)
            .map(|(key, item)| (key, item.revision))
            .collect();
        let can_edit = self.can_write(id);
        let delete_block = if self.require_access().is_err() {
            Some(ListBlock::ReadOnly)
        } else if !can_edit {
            Some(ListBlock::NotAdmin)
        } else if size < 2 {
            Some(ListBlock::LastOne)
        } else if !self.changes.is_empty() {
            Some(ListBlock::WaitingChanges)
        } else {
            None
        };
        Ok(ListControls {
            revision: format!("{id}:{name:?}:{color}:{items:?}"),
            count: items.len() as u32,
            can_edit,
            delete_block,
        })
    }

    pub(crate) fn edit_list(&mut self, edit: ListEdit) -> Result<ListOutcome> {
        self.require_access()?;
        if !self.is_online {
            return Err(CoreError::ServerUnreachable {
                detail: "the server cannot be reached".to_owned(),
            });
        }
        let (id, revision, name, color) = match edit {
            ListEdit::FirstNotebook(session, name) => {
                if self.session != session {
                    return Err(CoreError::SessionEnded);
                }
                if let Some(book) = self.notebooks.first() {
                    return Ok(ListOutcome {
                        id: book.id.clone(),
                        status: ListStatus::Done,
                    });
                }
                return self.edit_list(ListEdit::Create(
                    ListKind::Note,
                    name,
                    crate::lists::NOTEBOOK_COLOR.to_owned(),
                ));
            }
            ListEdit::Create(kind, name, color) => {
                let id = format!("list-{}", self.number());
                let list = ItemList {
                    id: id.clone(),
                    name,
                    color,
                    can_write: true,
                };
                match kind {
                    ListKind::Event => self.calendars.push(Calendar {
                        provider: None,
                        id: list.id,
                        name: list.name,
                        color: list.color,
                        can_write: true,
                    }),
                    ListKind::Task => self.task_lists.push(list),
                    ListKind::Contact => self.address_books.push(list),
                    ListKind::Note => self.notebooks.push(list),
                }
                self.changed = crate::ACCOUNT_CHANGES;
                return Ok(ListOutcome {
                    id,
                    status: ListStatus::Done,
                });
            }
            ListEdit::Change(id, revision, name, color) => (id, revision, name, color),
            ListEdit::Delete(id, revision) => (id, revision, None, None),
        };
        let controls = self.list_controls(&id)?;
        let deleting = name.is_none() && color.is_none();
        let status = if controls.revision != revision {
            ListStatus::Conflict
        } else if !controls.can_edit || (deleting && controls.delete_block.is_some()) {
            ListStatus::Refused
        } else {
            let update = |title: &mut String, tint: &mut String| {
                if let Some(value) = &name {
                    title.clone_from(value);
                }
                if let Some(value) = &color {
                    tint.clone_from(value);
                }
                !deleting
            };
            self.calendars
                .retain_mut(|row| row.id != id || update(&mut row.name, &mut row.color));
            for rows in [
                &mut self.task_lists,
                &mut self.address_books,
                &mut self.notebooks,
            ] {
                rows.retain_mut(|row| row.id != id || update(&mut row.name, &mut row.color));
            }
            if deleting {
                self.items
                    .retain(|_, item| item.content.parent_list() != id);
            }
            self.changed = crate::ACCOUNT_CHANGES;
            ListStatus::Done
        };
        Ok(ListOutcome { id, status })
    }
}

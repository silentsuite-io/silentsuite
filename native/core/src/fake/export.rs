use super::*;
use crate::event::edit::{create_with_reminder, Stamp};
use crate::export::{incomplete, Export};

impl FakeAccount {
    pub(crate) fn export_data(&self, kind: ListKind, id: Option<&str>) -> Result<ExportData> {
        match self.require_access() {
            Ok(()) | Err(CoreError::ReadOnly) if !self.is_locked() => {}
            Err(error) => return Err(error),
            _ => return Err(CoreError::AccessUnconfirmed),
        }
        let lists: BTreeMap<_, _> = match kind {
            ListKind::Event => self
                .calendars
                .iter()
                .map(|row| (row.id.as_str(), row.name.as_str()))
                .collect(),
            _ => {
                let rows = match kind {
                    ListKind::Task => &self.task_lists,
                    ListKind::Contact => &self.address_books,
                    _ => &self.notebooks,
                };
                rows.iter()
                    .map(|row| (row.id.as_str(), row.name.as_str()))
                    .collect()
            }
        };
        let name = id.map(|id| lists.get(id).copied().ok_or(CoreError::NotFound));
        let mut export = Export::new(kind, name.transpose()?);
        let selected = |content: &Content| {
            let list = content.parent_list();
            lists.contains_key(list) && id.is_none_or(|id| id == list)
        };
        for change in &self.changes {
            let after = change.after.as_ref().map(|item| &item.content);
            let before = self.items.get(&change.item).map(|item| &item.content);
            if after.is_some_and(selected) || before.is_some_and(selected) {
                return Err(CoreError::WaitingChanges {
                    count: self.count(),
                });
            }
        }
        if kind == ListKind::Note && !self.is_online {
            return Err(incomplete());
        }
        if kind == ListKind::Note {
            for (&uid, &name) in &lists {
                if id.is_none_or(|id| id == uid) {
                    export.notebook(uid, name);
                }
            }
        }
        let host = jiff::tz::TimeZone::system();
        let now = jiff::Timestamp::now().as_millisecond();
        for (number, item) in &self.items {
            if !selected(&item.content) {
                continue;
            }
            let uid = format!("demo-{number}");
            let stamp = Stamp {
                uid: &uid,
                now,
                host: &host,
            };
            let text = match &item.content {
                Content::Note(note, time) => {
                    export.note(
                        &note.notebook_id,
                        &uid,
                        Some(&note.title),
                        Some(*time),
                        note.text.as_bytes(),
                    );
                    continue;
                }
                Content::Event(event) if event.changed.is_empty() => {
                    let mut draft = event.draft.clone();
                    for row in draft.reminders.iter_mut().flatten() {
                        row.stored_row = None;
                    }
                    create_with_reminder(&draft, &stamp, None, None)
                }
                Content::Task(task) if !task.repeats => crate::task::create(&task.draft, &stamp),
                Content::Contact(contact) if !contact.is_group => {
                    let mut draft = contact.draft.clone();
                    crate::contact::rows::forget(&mut draft);
                    let photo = match &contact.photo {
                        Some(jpeg) => PhotoEdit::Replace { jpeg: jpeg.clone() },
                        None => PhotoEdit::Keep,
                    };
                    crate::contact::create(&draft, &photo, &stamp)
                }
                // Demo items have no underlying file to recover missing details from.
                _ => {
                    export.skipped += 1;
                    continue;
                }
            };
            match text {
                Ok(text) => export.add(&text),
                Err(_) => export.skipped += 1,
            }
        }
        Ok(export.finish())
    }
}

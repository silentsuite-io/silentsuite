//! Notebooks in the demo account.

use super::{Content, FakeAccount};
use crate::types::*;
use crate::Result;

impl FakeAccount {
    pub(crate) fn notebooks(&self) -> Result<Vec<ItemList>> {
        self.lists(&self.notebooks)
    }

    pub(crate) fn notes(&self, query: &str, ids: &[String]) -> Result<Vec<NoteEntry>> {
        let mut notes = Vec::new();
        for (id, item, waiting) in self.all()? {
            let Content::Note(draft, edited_ms) = &item.content else {
                continue;
            };
            if !ids.contains(&draft.notebook_id)
                || !crate::note::matches(query, &draft.title, &draft.text)
            {
                continue;
            }
            notes.push(NoteEntry {
                id: id.to_string(),
                revision: item.revision.to_string(),
                notebook_id: draft.notebook_id.clone(),
                title: draft.title.clone(),
                excerpt: draft.text.trim().chars().take(200).collect(),
                edited_ms: *edited_ms,
                can_write: false,
                waiting,
            });
        }
        crate::note::sort(&mut notes);
        Ok(notes)
    }

    pub(crate) fn note_details(&self, note_id: &str) -> Result<NoteDetails> {
        let id = note_id.parse().map_err(|_| CoreError::NotFound)?;
        let item = self.opened(id)?;
        let Content::Note(draft, _) = &item.content else {
            return Err(CoreError::NotFound);
        };
        Ok(NoteDetails {
            note_id: note_id.to_owned(),
            revision: item.revision.to_string(),
            can_write: false,
            draft: draft.clone(),
        })
    }
}

//! Notebooks in the demo account.

use super::waiting::Edit;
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
                can_write: self.can_write(&draft.notebook_id),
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
            can_write: self.can_write(&draft.notebook_id),
            draft: draft.clone(),
        })
    }
}

impl FakeAccount {
    pub(crate) fn create_note(
        &mut self,
        draft: NoteDraft,
        replaces: Option<&str>,
    ) -> Result<NoteSave> {
        if !self
            .notebooks
            .iter()
            .any(|book| book.id == draft.notebook_id)
        {
            return Err(CoreError::NotFound);
        }
        self.require_writable(&draft.notebook_id)?;
        let replaces = self.replaced(replaces)?;
        if let Some(id) = &replaces {
            let kept = self.waiting_changes()?;
            let entry = kept.iter().find(|one| one.change_id == *id);
            let content = entry.map(|one| &one.content);
            if !matches!(
                content,
                Some(WaitingContent::ForNote { draft: Some(_), .. })
            ) {
                return Err(crate::days::invalid("only a kept note can be copied"));
            }
        }
        let item = self.number();
        self.save_note(item, None, draft, replaces)
    }

    pub(crate) fn move_note(
        &mut self,
        id: &str,
        revision: &str,
        target: &str,
    ) -> Result<MoveResult> {
        let current = self.note_details(id)?;
        self.require_writable(&current.draft.notebook_id)?;
        if !self.notebooks.iter().any(|book| book.id == target) {
            return Err(CoreError::NotFound);
        }
        self.require_writable(target)?;
        if current.draft.notebook_id == target {
            return Err(crate::days::invalid("choose another notebook"));
        }
        let item = id.parse().map_err(|_| CoreError::NotFound)?;
        if !self.is_online || self.last_waiting(item).is_some() {
            return Err(crate::days::invalid("sync before moving"));
        }
        if current.revision != revision {
            return Ok(MoveResult::Conflict);
        }
        let next = self.number();
        let stored = self.items.get_mut(&item).ok_or(CoreError::NotFound)?;
        let Content::Note(draft, _) = &mut stored.content else {
            return Err(CoreError::NotFound);
        };
        draft.notebook_id = target.to_owned();
        stored.revision = next;
        self.changed = crate::kind::Kind::Note.changes();
        Ok(MoveResult::Saved {
            item_id: id.to_owned(),
        })
    }

    pub(crate) fn update_note(
        &mut self,
        id: &str,
        revision: &str,
        draft: NoteDraft,
        replaces: Option<&str>,
    ) -> Result<NoteSave> {
        let current = self.note_details(id)?;
        self.require_writable(&current.draft.notebook_id)?;
        if current.draft.notebook_id != draft.notebook_id {
            return Err(CoreError::Unsupported {
                detail: "this cannot move to another list yet".to_owned(),
            });
        }
        if replaces.is_some() || current.revision != revision {
            return Ok(NoteSave::conflict());
        }
        let item = id.parse().map_err(|_| CoreError::NotFound)?;
        let replaces = self.replaced(replaces)?;
        self.save_note(item, Some(id.to_owned()), draft, replaces)
    }

    fn save_note(
        &mut self,
        item: u32,
        note_id: Option<String>,
        draft: NoteDraft,
        replaces: Option<String>,
    ) -> Result<NoteSave> {
        let now = jiff::Timestamp::now().as_millisecond();
        let edit = Edit {
            item,
            title: draft.title.clone(),
            after: Some(Content::Note(draft.clone(), now)),
            content: WaitingContent::ForNote {
                note_id,
                revision: None,
                draft: Some(draft),
            },
        };
        let result = self.write(edit, replaces)?;
        Ok(NoteSave::new(result, || {
            self.note_details(&item.to_string())
        }))
    }

    pub(crate) fn delete_note(
        &mut self,
        id: &str,
        revision: &str,
        replaces: Option<&str>,
    ) -> Result<SaveResult> {
        let current = self.note_details(id)?;
        self.require_writable(&current.draft.notebook_id)?;
        if replaces.is_some() || current.revision != revision {
            return Ok(SaveResult::Conflict);
        }
        let replaces = self.replaced(replaces)?;
        let edit = Edit {
            item: id.parse().map_err(|_| CoreError::NotFound)?,
            title: current.draft.title,
            after: None,
            content: WaitingContent::ForNote {
                note_id: Some(id.to_owned()),
                revision: None,
                draft: None,
            },
        };
        self.write(edit, replaces)
    }
}

impl FakeAccount {
    pub(crate) fn free_notes(&self, session: &SessionState) -> Result<FreeNotes> {
        let revision = self.free_lists(session)?.revision;
        let choice = self.note_choice.as_ref();
        let mut notes: Vec<_> = self
            .notes("", &["personal-notes".to_owned()])?
            .into_iter()
            .map(|note| PlanNote {
                selected: choice.is_some_and(|(_, ids)| ids.contains(&note.id)),
                id: note.id,
                title: note.title,
            })
            .collect();
        if notes.len() <= 10 {
            notes.clear();
        }
        Ok(FreeNotes {
            revision,
            note_revision: choice.map(|(revision, _)| revision.clone()),
            notes,
        })
    }

    pub(crate) fn choose_free_notes(
        &mut self,
        session: &SessionState,
        revision: u64,
        previous: Option<String>,
        ids: Vec<String>,
    ) -> Result<ListStatus> {
        let current = self.free_notes(session)?;
        if !current.accepts(revision, previous.as_deref(), &ids) {
            return Ok(ListStatus::Conflict);
        }
        let number = previous.and_then(|s| s.parse::<u64>().ok()).unwrap_or(0);
        self.note_choice = Some(((number + 1).to_string(), ids));
        Ok(ListStatus::Done)
    }
}

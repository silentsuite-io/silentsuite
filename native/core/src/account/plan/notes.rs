//! Free note choices live in a separate encrypted preferences item.
//! Only item UIDs (not desktop composite IDs) belong in its web-compatible body.
use super::*;

const LIMIT: usize = 10;

#[derive(serde::Serialize, serde::Deserialize)]
struct Choice {
    notes: Vec<String>,
    revision: String,
}

fn valid(ids: &[String]) -> bool {
    ids.len() <= LIMIT
        && ids
            .iter()
            .enumerate()
            .all(|(i, id)| !id.is_empty() && !ids[..i].contains(id))
}

impl Choice {
    fn read(text: &str) -> Option<Self> {
        let json = text.strip_prefix(settings::CHOICE)?;
        let value: Self = serde_json::from_str(json).ok()?;
        (!value.revision.is_empty() && valid(&value.notes)).then_some(value)
    }

    fn encode(&self) -> Attempt<Vec<u8>> {
        let mut bytes = settings::CHOICE.as_bytes().to_vec();
        serde_json::to_writer(&mut bytes, self).map_err(|_| Failure::Other)?;
        Ok(bytes)
    }
}

struct Target {
    root: Collection,
    item: Option<Item>,
}

impl RealAccount {
    // Rebuild both the visible set and the destination from the signed-in
    // account. Never trust a client-supplied title, notebook or preferences ID.
    fn note_selection(&mut self, session: &SessionState) -> Result<(FreeNotes, Option<Target>)> {
        let selection = self.free_selection(session)?;
        let allowed = selection.owned_destinations(true)?;
        let open = self.opened()?;
        if open.copy.is_unread() || open.import.is_some() {
            return Err(CoreError::AccessUnconfirmed);
        }
        if !open.queue.is_empty() {
            return Err(CoreError::WaitingChanges {
                count: open.queue.count().max(1) as i32,
            });
        }
        let mut result = FreeNotes {
            revision: selection.revision,
            note_revision: None,
            notes: Vec::new(),
        };
        let mut books = open.collections.iter().filter(|(id, known)| {
            allowed.contains(*id) && kind_of(&known.collection) == Some(Kind::Note)
        });
        let Some((id, known)) = books.next() else {
            return Ok((result, None));
        };
        if books.next().is_some() || !known.unseen.is_empty() {
            return Err(CoreError::AccessUnconfirmed);
        }
        // Sync can omit unreadable notes. Verify the complete inventory before
        // counting, without holding the view lock during the network read.
        let id = id.clone();
        let items = open.items_of(&id)?;
        let notes = lock(&self.view).notes("", std::slice::from_ref(&id))?;
        if notes.len() != known.items.len() {
            // Typed items (such as attachments) are not notes. A malformed
            // metadata record, however, may hide a note that counts.
            let typed = known.items.values().filter(|item| {
                contained(|| item.meta_raw().ok())
                    .flatten()
                    .and_then(|bytes| crate::note::Fields::read(&bytes))
                    .and_then(|fields| fields.kind)
                    .is_some_and(|kind| !kind.is_empty())
            });
            if notes.len() + typed.count() != known.items.len() {
                return Err(CoreError::AccessUnconfirmed);
            }
        }
        let checked = open.checked_contents(&items, known);
        if !checked.map_err(|e| self.report(&e))? {
            return Err(CoreError::AccessUnconfirmed);
        }
        if notes.len() <= LIMIT {
            return Ok((result, None));
        }
        for note in notes {
            let (_, uid) =
                crate::view::items::read_item_id(&note.id).ok_or(CoreError::AccessUnconfirmed)?;
            result.notes.push(PlanNote {
                id: uid.to_owned(),
                title: note.title,
                selected: false,
            });
        }
        let remote = self
            .opened()?
            .read_records(settings::KIND)
            .map_err(|e| self.report(&e))?;
        // Reading Subscription never creates a collection. Only an explicit
        // choice can create the first root after a complete empty listing.
        if remote.roots.is_empty() {
            return Ok((result, None));
        }
        let root = remote
            .roots
            .into_iter()
            .find(|(id, _)| selection.owned_collections.contains(id))
            .map(|(_, root)| root)
            .ok_or(CoreError::AccessUnconfirmed)?;
        if !allowed.contains(root.uid()) || root.access_level() != CollectionAccessLevel::Admin {
            return Err(CoreError::AccessUnconfirmed);
        }
        let item = match remote.choices.as_slice() {
            [] => None,
            [(id, item)] if id == root.uid() => {
                let bytes = content_of(item).ok_or(CoreError::AccessUnconfirmed)?;
                let choice = std::str::from_utf8(&bytes)
                    .ok()
                    .and_then(Choice::read)
                    .ok_or(CoreError::AccessUnconfirmed)?;
                for note in &mut result.notes {
                    note.selected = choice.notes.contains(&note.id);
                }
                result.note_revision = Some(choice.revision);
                Some(item.clone())
            }
            _ => return Err(CoreError::AccessUnconfirmed),
        };
        Ok((result, Some(Target { root, item })))
    }

    pub(crate) fn free_notes(&mut self, session: &SessionState) -> Result<FreeNotes> {
        self.note_selection(session).map(|(notes, _)| notes)
    }

    pub(crate) fn choose_free_notes(
        &mut self,
        session: &SessionState,
        revision: u64,
        previous: Option<String>,
        ids: Vec<String>,
    ) -> Result<ListStatus> {
        let (current, target) = self.note_selection(session)?;
        if !current.accepts(revision, previous.as_deref(), &ids) {
            return Ok(ListStatus::Conflict);
        }
        let target = if let Some(target) = target {
            target
        } else {
            let created = self.opened()?.create_record_root(settings::KIND);
            let created = created.map_err(|e| self.report(&e))?;
            if created.status != ListStatus::Done {
                return Ok(created.status);
            }
            // Recheck the plan, selected notebook and permission on the new
            // server-confirmed root. Never retry a create or adopt a racing root.
            let (fresh, target) = self.note_selection(session)?;
            let Some(target) = target else {
                return Ok(ListStatus::Conflict);
            };
            // The hosted server advances the selection revision once when
            // this root becomes live. Any further change needs a new review.
            if target.root.uid() != created.id
                || !fresh.accepts(revision + 1, previous.as_deref(), &ids)
            {
                return Ok(ListStatus::Conflict);
            }
            target
        };
        let choice = Choice {
            notes: ids,
            revision: with_stamp(|stamp| stamp.uid.to_owned()),
        };
        let write = self.opened()?.write_note_choice(target, &choice);
        let status = write.map_err(|e| self.report(&e))?;
        if status != ListStatus::Done {
            return Ok(status);
        }
        // A lost readback is not a reason to repeat a completed transaction.
        match self.free_notes(session) {
            Ok(fresh) if fresh.note_revision.as_ref() == Some(&choice.revision) => {
                Ok(ListStatus::Done)
            }
            _ => Ok(ListStatus::Unconfirmed),
        }
    }
}

impl FreeNotes {
    pub(crate) fn accepts(&self, revision: u64, previous: Option<&str>, ids: &[String]) -> bool {
        valid(ids)
            && revision == self.revision
            && previous == self.note_revision.as_deref()
            && self.notes.len() > LIMIT
            && ids
                .iter()
                .all(|id| self.notes.iter().any(|note| &note.id == id))
    }
}

impl Open {
    fn write_note_choice(&self, target: Target, choice: &Choice) -> Attempt<ListStatus> {
        let Target { root, item } = target;
        let token = root
            .stoken()
            .filter(|s| !s.is_empty())
            .ok_or(Failure::Other)?;
        let manager = self
            .account
            .collection_manager()
            .map_err(|e| self.failure(&e))?;
        let members = manager
            .member_manager(&root)
            .map_err(|e| self.failure(&e))?;
        let options = FetchOptions::new().limit(2);
        let page = members.list(Some(&options)).map_err(|e| self.failure(&e))?;
        if !page.done()
            || page.data().len() != 1
            || page.data()[0].username() != self.kept.signed_in.borrow().username
        {
            return Ok(ListStatus::Refused);
        }
        let items = manager.item_manager(&root).map_err(|e| self.failure(&e))?;
        let bytes = choice.encode()?;
        let change = if let Some(mut item) = item {
            item.set_content(&bytes).map_err(|_| Failure::Other)?;
            item
        } else {
            items
                .create(&ItemMetadata::new(), &bytes)
                .map_err(|_| Failure::Other)?
        };
        let dependency = root.item().map_err(|_| Failure::Other)?;
        let options = FetchOptions::new().stoken(Some(token));
        let result = items.transaction_deps(
            std::iter::once(&change),
            std::iter::once(&dependency),
            Some(&options),
        );
        Ok(self.outcome(&root, result)?.status)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn web_choices_are_distinct_from_settings_and_must_have_a_revision() {
        let web = "silentsuite-note-choice-v1\n{\"notes\":[\"n1\",\"n2\"],\"revision\":\"old\"}";
        let choice = Choice::read(web).unwrap();
        assert_eq!(choice.notes, ["n1", "n2"]);
        assert_eq!(choice.revision, "old");
        assert_eq!(choice.encode().ok().unwrap(), web.as_bytes());
        assert!(crate::preferences::parse(web).is_none());
        for malformed in [
            "{}",
            "silentsuite-note-choice-v1\n{",
            "silentsuite-note-choice-v1\n{\"notes\":[3],\"revision\":\"old\"}",
            "silentsuite-note-choice-v1\n{\"notes\":[],\"revision\":\"\"}",
            "silentsuite-note-choice-v1\n{\"notes\":[\"n\",\"n\"],\"revision\":\"old\"}",
        ] {
            assert!(Choice::read(malformed).is_none());
        }
    }

    #[test]
    fn none_or_up_to_ten_notes() {
        let mut ids = Vec::new();
        assert!(valid(&ids));
        assert!(!valid(&[String::new()]));
        ids.extend((0..10).map(|i| i.to_string()));
        assert!(valid(&ids));
        ids.push("10".into());
        assert!(!valid(&ids));
    }
}

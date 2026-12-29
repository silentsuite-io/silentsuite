use super::*;

impl FakeAccount {
    fn sharing_owner(&self, session: &SessionState) -> Result<()> {
        if &self.session != session || self.is_locked() {
            return Err(CoreError::AccessUnconfirmed);
        }
        match self.require_access() {
            Ok(()) | Err(CoreError::ReadOnly) => Ok(()),
            Err(error) => Err(error),
        }
    }

    pub(crate) fn sharing_lists(&self, session: &SessionState) -> Result<Vec<SharingList>> {
        self.sharing_owner(session)?;
        let mut rows = Vec::new();
        let mut add = |kind, id: &str, name: &str, writable| {
            rows.push(SharingList {
                list_id: id.to_owned(),
                name: name.to_owned(),
                kind,
                role: if writable {
                    SharingRole::Admin
                } else {
                    SharingRole::Reader
                },
                managed: false,
            });
        };
        for row in &self.calendars {
            add(ListKind::Event, &row.id, &row.name, row.can_write);
        }
        for (kind, lists) in [
            (ListKind::Task, &self.task_lists),
            (ListKind::Contact, &self.address_books),
            (ListKind::Note, &self.notebooks),
        ] {
            for row in lists {
                add(kind, &row.id, &row.name, row.can_write);
            }
        }
        Ok(rows)
    }

    fn sharing_online(&self, session: &SessionState) -> Result<()> {
        self.sharing_owner(session)?;
        if !self.is_online {
            return Err(CoreError::ServerUnreachable {
                detail: "sharing details could not be loaded".into(),
            });
        }
        Ok(())
    }

    pub(crate) fn sharing_members(
        &self,
        session: &SessionState,
        id: &str,
    ) -> Result<Vec<SharingMember>> {
        self.sharing_online(session)?;
        if !self.is_writable(id)? {
            return Err(CoreError::ReadOnly);
        }
        Ok(Vec::new())
    }

    pub(crate) fn sent_invitations(&self, session: &SessionState) -> Result<Vec<SentInvitation>> {
        self.sharing_online(session)?;
        Ok(Vec::new())
    }
}

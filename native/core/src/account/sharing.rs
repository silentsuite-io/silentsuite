//! Sharing status is read on demand. A partial member or invitation list must
//! never be presented as evidence that nobody else can see a collection.
use super::*;

fn role(level: CollectionAccessLevel) -> SharingRole {
    match level {
        CollectionAccessLevel::Admin => SharingRole::Admin,
        CollectionAccessLevel::ReadWrite => SharingRole::Editor,
        CollectionAccessLevel::ReadOnly => SharingRole::Reader,
    }
}

impl RealAccount {
    fn sharing_owner(&self, session: &SessionState) -> Result<&Open> {
        let open = self.opened()?;
        let view = lock(&self.view);
        if &view.session != session || open.is_locked() || !open.is_listed {
            return Err(CoreError::AccessUnconfirmed);
        }
        match view.require_access() {
            Ok(()) | Err(CoreError::ReadOnly) => Ok(open),
            Err(error) => Err(error),
        }
    }

    pub(crate) fn sharing_lists(&self, session: &SessionState) -> Result<Vec<SharingList>> {
        let open = self.sharing_owner(session)?;
        let view = lock(&self.view);
        open.collections
            .iter()
            .map(|(id, synced)| {
                let collection = &synced.collection;
                let row = view
                    .collections
                    .get(id)
                    .ok_or(CoreError::AccessUnconfirmed)?;
                let kind = match row.kind {
                    Kind::Event => ListKind::Event,
                    Kind::Task => ListKind::Task,
                    Kind::Contact => ListKind::Contact,
                    Kind::Note => ListKind::Note,
                };
                Ok(SharingList {
                    list_id: id.clone(),
                    kind,
                    name: row.name.clone(),
                    role: role(collection.access_level()),
                    managed: birthdays(collection).is_some(),
                })
            })
            .collect()
    }

    fn sharing_read<T>(
        &mut self,
        session: &SessionState,
        read: impl FnOnce(&Open) -> Attempt<T>,
    ) -> Result<T> {
        let open = self.sharing_owner(session)?;
        if open.due.is_none() {
            return Err(CoreError::SessionEnded);
        }
        let result = read(open);
        if open.session.has_ended() {
            return Err(self.report(&Failure::SessionEnded));
        }
        self.sharing_owner(session)?;
        match result {
            Ok(data) => Ok(data),
            Err(Failure::Other) => Err(CoreError::ServerUnreachable {
                detail: "sharing details could not be loaded".into(),
            }),
            Err(failure) => Err(self.report(&failure)),
        }
    }

    pub(crate) fn sharing_members(
        &mut self,
        session: &SessionState,
        id: &str,
    ) -> Result<Vec<SharingMember>> {
        let open = self.sharing_owner(session)?;
        let root = &open
            .collections
            .get(id)
            .ok_or(CoreError::NotFound)?
            .collection;
        if root.access_level() != CollectionAccessLevel::Admin || birthdays(root).is_some() {
            return Err(CoreError::ReadOnly);
        }
        let SessionState::SignedIn { username: me, .. } = session else {
            return Err(CoreError::NotSignedIn);
        };
        self.sharing_read(session, |open| {
            let root = &open.collections.get(id).ok_or(Failure::Other)?.collection;
            let manager = open
                .account
                .collection_manager()
                .and_then(|collections| collections.member_manager(root))
                .map_err(|e| open.failure(&e))?;
            let mut rows = Vec::new();
            let mut own_role = None;
            open.sharing_pages(|options| {
                let page = manager.list(Some(options))?;
                for member in page.data() {
                    let username = member.username();
                    if me == username {
                        own_role = Some(member.access_level());
                    } else {
                        rows.push(SharingMember {
                            username: username.to_owned(),
                            role: role(member.access_level()),
                        });
                    }
                }
                Ok((page.done(), page.iterator().map(str::to_owned)))
            })?;
            // The signed-in admin must be present even on an otherwise private list.
            if own_role != Some(CollectionAccessLevel::Admin) {
                return Err(Failure::Other);
            }
            Ok(rows)
        })
    }

    pub(crate) fn sent_invitations(
        &mut self,
        session: &SessionState,
    ) -> Result<Vec<SentInvitation>> {
        self.sharing_read(session, |open| {
            let manager = open
                .account
                .invitation_manager()
                .map_err(|e| open.failure(&e))?;
            let mut rows = Vec::new();
            open.sharing_pages(|options| {
                let page = manager.list_outgoing(Some(options))?;
                for invite in page.data() {
                    let Some(list) = open.collections.get(invite.collection()) else {
                        continue;
                    };
                    if list.collection.access_level() == CollectionAccessLevel::Admin {
                        rows.push(SentInvitation {
                            invitation_id: invite.uid().to_owned(),
                            list_id: invite.collection().to_owned(),
                            username: invite.username().to_owned(),
                            role: role(invite.access_level()),
                        });
                    }
                }
                Ok((page.done(), page.iterator().map(str::to_owned)))
            })?;
            Ok(rows)
        })
    }
}

type PageResult = std::result::Result<(bool, Option<String>), SdkError>;

impl Open {
    fn sharing_pages(
        &self,
        mut load: impl FnMut(&FetchOptions<'_>) -> PageResult,
    ) -> Attempt<()> {
        let mut token: Option<String> = None;
        let mut seen = HashSet::new();
        for _ in 0..100 {
            let options = FetchOptions::new().iterator(token.as_deref()).limit(100);
            let (done, next) = load(&options).map_err(|e| self.failure(&e))?;
            if done {
                return Ok(());
            }
            export::advance(&mut token, next.as_deref(), &mut seen)?;
        }
        Err(Failure::Other)
    }
}

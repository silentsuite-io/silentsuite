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
        open.admin_root(id)?;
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
    fn sharing_pages(&self, mut load: impl FnMut(&FetchOptions<'_>) -> PageResult) -> Attempt<()> {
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

// Never persist confirmations or reconstruct them from form fields after sign-in.
pub(super) struct PendingInvite {
    check: InviteCheck,
    owner: SessionState,
    username: String,
    key: [u8; 32],
    role: SharingRole,
    targets: Vec<(String, String)>,
}

impl RealAccount {
    fn invite_owner(&self, owner: &SessionState) -> Result<&Open> {
        let open = self.sharing_owner(owner)?;
        let view = lock(&self.view);
        view.require_access()?;
        if !open.is_connected
            || open.due.is_none()
            || view.sync.phase != SyncPhase::Idle
            || open.import.is_some()
        {
            return Err(CoreError::AccessUnconfirmed);
        }
        let signed_in = open.kept.signed_in.borrow();
        if signed_in.server.hosted
            && (!open.is_proven
                || !matches!(
                    signed_in.admission.map(|a| a.plan),
                    Some(admission::Plan::Premium | admission::Plan::Legacy)
                ))
        {
            return Err(CoreError::ReadOnly);
        }
        Ok(open)
    }

    pub(crate) fn prepare_invite(
        &mut self,
        owner: SessionState,
        ids: Vec<String>,
        username: String,
        role: SharingRole,
    ) -> Result<InviteCheck> {
        self.open
            .as_mut()
            .ok_or(CoreError::NotSignedIn)?
            .pending_invite = None;
        let username = username.trim().to_owned();
        if username.is_empty()
            || username.chars().any(char::is_control)
            || ids.is_empty()
            || ids.iter().collect::<HashSet<_>>().len() != ids.len()
            || matches!(&owner, SessionState::SignedIn { username: me, .. } if me.eq_ignore_ascii_case(&username))
        {
            return Err(invalid("choose a recipient and distinct collections"));
        }
        self.invite_owner(&owner)?;
        let sent = self.sent_invitations(&owner)?;
        let mut targets = Vec::new();
        let mut key: Option<[u8; 32]> = None;
        for id in ids {
            let open = self.invite_owner(&owner)?;
            let root = open.admin_root(&id)?;
            if sent
                .iter()
                .any(|i| i.list_id == id && i.username.eq_ignore_ascii_case(&username))
            {
                return Err(invalid("already invited"));
            }
            targets.push((id.clone(), root.etag().to_owned()));
            if self
                .sharing_members(&owner, &id)?
                .iter()
                .any(|m| m.username.eq_ignore_ascii_case(&username))
            {
                return Err(invalid("already shared"));
            }
            let next: [u8; 32] = self.sharing_read(&owner, |open| {
                let profile = open
                    .account
                    .invitation_manager()
                    .and_then(|manager| manager.fetch_user_profile(&username))
                    .map_err(|e| open.failure(&e))?;
                profile.pubkey().try_into().map_err(|_| Failure::Other)
            })?;
            if key.is_some_and(|prior| prior != next)
                || next.as_slice() == self.invite_owner(&owner)?.owner.1.as_slice()
            {
                return Err(invalid("recipient identity could not be confirmed"));
            }
            key = Some(next);
        }
        let key = key.ok_or(CoreError::AccessUnconfirmed)?;
        let check = InviteCheck {
            check_id: with_stamp(|stamp| stamp.uid.to_owned()),
            fingerprint: etebase::pretty_fingerprint(&key),
        };
        self.open
            .as_mut()
            .ok_or(CoreError::NotSignedIn)?
            .pending_invite = Some(PendingInvite {
            check: check.clone(),
            owner,
            username,
            key,
            role,
            targets,
        });
        Ok(check)
    }

    pub(crate) fn discard_invite(&mut self, check_id: &str) {
        if let Some(open) = &mut self.open {
            open.pending_invite
                .take_if(|p| p.check.check_id == check_id);
        }
    }

    pub(crate) fn send_invite(
        &mut self,
        owner: SessionState,
        check_id: String,
    ) -> Result<Vec<ListOutcome>> {
        let pending = self
            .open
            .as_mut()
            .and_then(|open| {
                open.pending_invite
                    .take_if(|p| p.check.check_id == check_id && p.owner == owner)
            })
            .ok_or(CoreError::AccessUnconfirmed)?;
        // Preflight every target before the first send. Never fetch the recipient key again.
        self.invite_owner(&owner)?;
        self.sharing_read(&owner, |open| {
            let manager = open
                .account
                .collection_manager()
                .map_err(|e| open.failure(&e))?;
            for (id, etag) in &pending.targets {
                let known = open.admin_root(id).map_err(|_| Failure::Other)?;
                let fresh = manager.fetch(id, None).map_err(|e| open.failure(&e))?;
                let expected = fingerprint(known).ok_or(Failure::Other)?;
                if known.etag() != etag
                    || fresh.uid() != id
                    || fresh.etag() != etag
                    || fresh.is_deleted()
                    || fresh.access_level() != CollectionAccessLevel::Admin
                    || !matches!(fresh.verify(), Ok(true))
                    || fingerprint(&fresh) != Some(expected)
                {
                    return Err(Failure::Other);
                }
            }
            Ok(())
        })?;
        let open = self.invite_owner(&owner)?;
        let invitations = open
            .account
            .invitation_manager()
            .map_err(|_| CoreError::AccessUnconfirmed)?;
        let level = match pending.role {
            SharingRole::Admin => CollectionAccessLevel::Admin,
            SharingRole::Editor => CollectionAccessLevel::ReadWrite,
            SharingRole::Reader => CollectionAccessLevel::ReadOnly,
        };
        let mut results = Vec::new();
        for (id, _) in pending.targets {
            let status = if open.session.has_ended() || open.is_locked() {
                ListStatus::Refused
            } else {
                let root = &open.collections[&id].collection;
                match invitations.invite(root, &pending.username, &pending.key, level) {
                    Ok(()) => ListStatus::Done,
                    Err(_) if open.session.last_was_unanswered() => ListStatus::Unconfirmed,
                    Err(_) => ListStatus::Refused,
                }
            };
            results.push(ListOutcome { id, status });
        }
        if open.session.has_ended() {
            self.report(&Failure::SessionEnded);
        }
        Ok(results)
    }
}

impl Open {
    fn admin_root(&self, id: &str) -> Result<&Collection> {
        let root = &self
            .collections
            .get(id)
            .ok_or(CoreError::NotFound)?
            .collection;
        if root.access_level() != CollectionAccessLevel::Admin || birthdays(root).is_some() {
            return Err(CoreError::ReadOnly);
        }
        Ok(root)
    }
}

pub(super) struct ReviewedInvitation {
    owner: SessionState,
    original: etebase::SignedInvitation,
    supported: bool,
}

impl RealAccount {
    fn inbox_rows(&mut self, owner: &SessionState) -> Result<Vec<etebase::SignedInvitation>> {
        self.sharing_read(owner, |open| {
            let manager = open
                .account
                .invitation_manager()
                .map_err(|e| open.failure(&e))?;
            let mut rows = Vec::new();
            open.sharing_pages(|options| {
                let page = manager.list_incoming(Some(options))?;
                rows.extend_from_slice(page.data());
                Ok((page.done(), page.iterator().map(str::to_owned)))
            })?;
            let mut seen = HashSet::new();
            for row in &rows {
                if !seen.insert(row.uid()) || !invitation_id(row.uid()) {
                    return Err(Failure::Other);
                }
            }
            Ok(rows)
        })
    }

    pub(crate) fn received_invitations(
        &mut self,
        owner: SessionState,
    ) -> Result<Vec<ReceivedInvitation>> {
        self.open
            .as_mut()
            .ok_or(CoreError::NotSignedIn)?
            .inbox
            .clear();
        let rows = self.inbox_rows(&owner)?;
        let open = self.sharing_owner(&owner)?;
        let manager = open
            .account
            .invitation_manager()
            .map_err(|_| CoreError::AccessUnconfirmed)?;
        let mut reviewed = BTreeMap::new();
        let mut result = Vec::new();
        for row in rows {
            let key = row
                .sender_key()
                .filter(|key| key.len() == 32)
                .ok_or(CoreError::AccessUnconfirmed)?;
            let sender = row
                .from_username()
                .filter(|s| !s.trim().is_empty() && !s.chars().any(char::is_control))
                .ok_or(CoreError::AccessUnconfirmed)?;
            let name = manager
                .invitation_collection_type(&row)
                .map_err(|_| CoreError::AccessUnconfirmed)?;
            let kind = Kind::of_type(&name).map(|k| match k {
                Kind::Event => ListKind::Event,
                Kind::Contact => ListKind::Contact,
                Kind::Task => ListKind::Task,
                Kind::Note => ListKind::Note,
            });
            let check_id = with_stamp(|stamp| stamp.uid.to_owned());
            result.push(ReceivedInvitation {
                check_id: check_id.clone(),
                sender: sender.to_owned(),
                fingerprint: etebase::pretty_fingerprint(key),
                role: role(row.access_level()),
                kind,
            });
            reviewed.insert(
                check_id,
                ReviewedInvitation {
                    owner: owner.clone(),
                    original: row,
                    supported: kind.is_some(),
                },
            );
        }
        self.open.as_mut().ok_or(CoreError::NotSignedIn)?.inbox = reviewed;
        Ok(result)
    }

    pub(crate) fn answer_invitation(
        &mut self,
        owner: SessionState,
        check_id: String,
        accept: bool,
    ) -> Result<ListStatus> {
        let reviewed = self
            .open
            .as_mut()
            .and_then(|open| open.inbox.remove(&check_id))
            .filter(|item| item.owner == owner && (!accept || item.supported))
            .ok_or(CoreError::AccessUnconfirmed)?;
        self.invite_owner(&owner)?;
        // Compare the entire SDK object, including the sender key, role and sealed contents.
        if !self.inbox_rows(&owner)?.contains(&reviewed.original) {
            return Ok(ListStatus::Conflict);
        }
        let open = self.invite_owner(&owner)?;
        let manager = open
            .account
            .invitation_manager()
            .map_err(|_| CoreError::AccessUnconfirmed)?;
        let result = if accept {
            manager.accept(&reviewed.original)
        } else {
            manager.reject(&reviewed.original)
        };
        let status = match result {
            Ok(()) => ListStatus::Done,
            Err(_) if open.session.last_was_unanswered() => ListStatus::Unconfirmed,
            Err(_) => ListStatus::Refused,
        };
        if open.session.has_ended() {
            self.report(&Failure::SessionEnded);
        } else if accept && matches!(status, ListStatus::Done | ListStatus::Unconfirmed) {
            let _ = self.sync_now();
        }
        Ok(status)
    }
}

// The SDK inserts this unpadded base64url identifier in the invitation address.
fn invitation_id(id: &str) -> bool {
    !id.is_empty()
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-'))
}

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

    pub(super) fn sharing_read<T>(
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
            open.other_members(root, me)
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
    pub(super) fn other_members(&self, root: &Collection, me: &str) -> Attempt<Vec<SharingMember>> {
        let manager = self
            .account
            .collection_manager()
            .and_then(|collections| collections.member_manager(root))
            .map_err(|e| self.failure(&e))?;
        let mut rows = Vec::new();
        let mut own_role = None;
        self.sharing_pages(|options| {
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
    }

    pub(super) fn sharing_pages(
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
        self.sharing_write(owner, true)
    }

    pub(super) fn sharing_write(&self, owner: &SessionState, premium: bool) -> Result<&Open> {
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
        // The server checks the incoming share allowance. Sending and changing
        // roles require Premium, declining or withdrawing access does not.
        if signed_in.server.hosted {
            use admission::Plan;
            match signed_in.admission.map(|a| a.plan) {
                _ if !open.is_proven => return Err(CoreError::AccessUnconfirmed),
                Some(Plan::Premium | Plan::Legacy) => {}
                Some(Plan::Free) if !premium => {}
                _ => return Err(CoreError::ReadOnly),
            }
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
            let next: [u8; 32] = self
                .sharing_read(&owner, |open| {
                    let manager = open
                        .account
                        .invitation_manager()
                        .map_err(|e| open.failure(&e))?;
                    let profile = match manager.fetch_user_profile(&username) {
                        Ok(profile) => profile,
                        Err(SdkError::NotFound(_)) => return Ok(None),
                        Err(error) => return Err(open.failure(&error)),
                    };
                    let key = profile.pubkey().try_into().map_err(|_| Failure::Other)?;
                    Ok(Some(key))
                })?
                .ok_or(CoreError::NotFound)?;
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
        let level = access_level(pending.role);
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
        let mut counts = BTreeMap::new();
        for row in &rows {
            *counts.entry(row.uid().to_owned()).or_insert(0usize) += 1;
        }
        for row in rows {
            let key = row.sender_key().filter(|key| key.len() == 32);
            let sender = row
                .from_username()
                .filter(|s| !s.trim().is_empty() && !s.chars().any(char::is_control));
            let (kind, problem) = if !invitation_id(row.uid()) || counts[row.uid()] != 1 {
                (None, Some(InvitationProblem::Ambiguous))
            } else if key.is_none() || sender.is_none() {
                (None, Some(InvitationProblem::MissingIdentity))
            } else {
                match manager.invitation_collection_type(&row) {
                    Err(_) => (None, Some(InvitationProblem::Unreadable)),
                    Ok(name) => (
                        Kind::of_type(&name).map(|k| match k {
                            Kind::Event => ListKind::Event,
                            Kind::Contact => ListKind::Contact,
                            Kind::Task => ListKind::Task,
                            Kind::Note => ListKind::Note,
                        }),
                        None,
                    ),
                }
            };
            let check_id = with_stamp(|stamp| stamp.uid.to_owned());
            result.push(ReceivedInvitation {
                check_id: check_id.clone(),
                sender: sender.unwrap_or_default().to_owned(),
                fingerprint: key.map(etebase::pretty_fingerprint).unwrap_or_default(),
                problem,
                role: role(row.access_level()),
                kind,
            });
            if problem == Some(InvitationProblem::Ambiguous) {
                continue;
            }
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
        self.sharing_write(&owner, false)?;
        // Compare the entire SDK object, including the sender key, role and sealed contents.
        let fresh = self.inbox_rows(&owner)?;
        let mut matching = fresh
            .iter()
            .filter(|row| row.uid() == reviewed.original.uid());
        if matching.next() != Some(&reviewed.original) || matching.next().is_some() {
            return Ok(ListStatus::Conflict);
        }
        let open = self.sharing_write(&owner, false)?;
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

impl RealAccount {
    // Membership changes are direct server operations. Never replay a missing response.
    fn leave_owner(&self, owner: &SessionState) -> Result<&Open> {
        let open = self.sharing_write(owner, false)?;
        if !open.queue.is_empty() || open.copy.is_unread() {
            return Err(CoreError::WaitingChanges {
                count: open.queue.count().max(1) as i32,
            });
        }
        Ok(open)
    }

    pub(crate) fn cancel_invitation(
        &mut self,
        owner: SessionState,
        sent: SentInvitation,
    ) -> Result<ListStatus> {
        self.sharing_write(&owner, false)?
            .admin_root(&sent.list_id)?;
        if !invitation_id(&sent.invitation_id) {
            return Err(invalid("invalid invitation"));
        }
        let current = self.sharing_read(&owner, |open| {
            let manager = open
                .account
                .invitation_manager()
                .map_err(|e| open.failure(&e))?;
            let mut matching = Vec::new();
            open.sharing_pages(|options| {
                let page = manager.list_outgoing(Some(options))?;
                for row in page.data() {
                    if row.uid() == sent.invitation_id {
                        matching.push(row.clone());
                    }
                }
                Ok((page.done(), page.iterator().map(str::to_owned)))
            })?;
            Ok(matching)
        })?;
        let [row] = current.as_slice() else {
            return Ok(ListStatus::Conflict);
        };
        if row.username() != sent.username
            || row.collection() != sent.list_id
            || role(row.access_level()) != sent.role
        {
            return Ok(ListStatus::Conflict);
        }
        let open = self.sharing_write(&owner, false)?;
        let manager = open
            .account
            .invitation_manager()
            .map_err(|_| CoreError::AccessUnconfirmed)?;
        let result = manager.disinvite(row);
        self.sharing_result(result)
    }

    pub(crate) fn change_member(
        &mut self,
        owner: SessionState,
        id: String,
        member: SharingMember,
        new_role: Option<SharingRole>,
    ) -> Result<ListStatus> {
        self.sharing_write(&owner, new_role.is_some())?
            .admin_root(&id)?;
        let members = self.sharing_members(&owner, &id)?;
        let mut rows = members.iter().filter(|row| row.username == member.username);
        if rows.next() != Some(&member) || rows.next().is_some() {
            return Ok(ListStatus::Conflict);
        }
        let open = self.sharing_write(&owner, new_role.is_some())?;
        let root = open.admin_root(&id)?;
        let manager = open
            .account
            .collection_manager()
            .and_then(|collections| collections.member_manager(root))
            .map_err(|_| CoreError::AccessUnconfirmed)?;
        let result = match new_role {
            Some(level) => manager.modify_access_level(&member.username, access_level(level)),
            None => manager.remove(&member.username),
        };
        self.sharing_result(result)
    }

    pub(crate) fn leave_list(
        &mut self,
        owner: SessionState,
        list: SharingList,
    ) -> Result<ListStatus> {
        if list.role == SharingRole::Admin || list.managed {
            return Err(CoreError::ReadOnly);
        }
        self.leave_owner(&owner)?;
        if !self.sharing_lists(&owner)?.contains(&list) {
            return Ok(ListStatus::Conflict);
        }
        let id = list.list_id;
        let fresh = self.sharing_read(&owner, |open| {
            let manager = open
                .account
                .collection_manager()
                .map_err(|e| open.failure(&e))?;
            manager.fetch(&id, None).map_err(|e| open.failure(&e))
        })?;
        let open = self.leave_owner(&owner)?;
        let root = &open
            .collections
            .get(&id)
            .ok_or(CoreError::NotFound)?
            .collection;
        if fresh.uid() != id
            || fresh.etag() != root.etag()
            || role(fresh.access_level()) != list.role
            || fresh.is_deleted()
            || !matches!(fresh.verify(), Ok(true))
            || fingerprint(root).is_none()
            || fingerprint(root) != fingerprint(&fresh)
        {
            return Ok(ListStatus::Conflict);
        }
        let manager = open
            .account
            .collection_manager()
            .and_then(|collections| collections.member_manager(&fresh))
            .map_err(|_| CoreError::AccessUnconfirmed)?;
        let status = self.sharing_result(manager.leave())?;
        if status == ListStatus::Done {
            // Drop this local copy even if the follow-up sync cannot connect.
            let open = self.open.as_mut().ok_or(CoreError::NotSignedIn)?;
            open.collections.remove(&id);
            open.copy.write(|copy| copy.remove_collection(&id));
            let mut view = lock(&self.view);
            view.collections.remove(&id);
            if let Some(behind) = &mut view.behind {
                behind.remove(&id);
            }
            drop(view);
            self.tell(&[
                CoreChange::Calendars,
                CoreChange::Events,
                CoreChange::Tasks,
                CoreChange::Contacts,
                CoreChange::Notes,
            ]);
        }
        if status != ListStatus::Refused {
            let _ = self.sync_now();
        }
        Ok(status)
    }

    fn sharing_result(&mut self, result: std::result::Result<(), SdkError>) -> Result<ListStatus> {
        let open = self.opened()?;
        if open.session.has_ended() {
            self.report(&Failure::SessionEnded);
        } else if result.is_ok() {
            return Ok(ListStatus::Done);
        } else if open.session.last_was_unanswered() {
            return Ok(ListStatus::Unconfirmed);
        }
        Ok(ListStatus::Refused)
    }
}

fn access_level(role: SharingRole) -> CollectionAccessLevel {
    match role {
        SharingRole::Admin => CollectionAccessLevel::Admin,
        SharingRole::Editor => CollectionAccessLevel::ReadWrite,
        SharingRole::Reader => CollectionAccessLevel::ReadOnly,
    }
}

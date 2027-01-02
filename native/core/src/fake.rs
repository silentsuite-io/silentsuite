//! Made-up data for building and testing the apps. Nothing here is part of the real core: its
//! repeat rules cover only what `RepeatRule::Every` can say.

mod contacts;
mod events;
mod export;
mod list_edit;
mod notes;
mod reminders;
mod samples;
mod sharing;
mod tasks;
mod waiting;

use std::collections::{BTreeMap, BTreeSet};
use std::time::{Duration, Instant, SystemTime};

use jiff::civil::Date;

use crate::days::*;
use crate::types::*;
use crate::Result;
use contacts::FakeContact;
use events::FakeEvent;
use tasks::FakeTask;
use waiting::Change;

/// Long enough to see the app before and after.
const FOUND_AFTER: Duration = Duration::from_secs(5);
const CHANGED_AFTER: Duration = Duration::from_secs(2);
const ONLINE_AFTER: Duration = Duration::from_secs(1);
/// Long enough to hide the window first.
const CLOSED_AFTER: Duration = Duration::from_secs(3);
/// Long enough to hide the window again in between.
const ENDED_AFTER_LOCK: Duration = Duration::from_secs(8);

pub(crate) struct FakeAccount {
    pub(crate) session: SessionState,
    ended_at_ms: i64,
    /// What the last call or step changed. Whoever tells the listener takes it.
    pub(crate) changed: &'static [CoreChange],
    phase: SyncPhase,
    last_synced: Option<SystemTime>,
    copy_state: OfflineCopy,
    keep_copy: bool,
    is_online: bool,
    today: Date,
    signing_in: Option<SessionState>,
    device: BTreeMap<String, String>,
    free_revision: u64,
    note_choice: Option<(String, Vec<String>)>,
    workshop: Option<ReplicaProposal>,
    calendars: Vec<Calendar>,
    task_lists: Vec<ItemList>,
    address_books: Vec<ItemList>,
    notebooks: Vec<ItemList>,
    /// What is on the made-up server.
    items: BTreeMap<u32, Item>,
    /// Oldest first.
    changes: Vec<Change>,
    later: Vec<(Instant, Later)>,
    /// Whether the app has asked for reminders in this run.
    gives_reminders: bool,
    /// The made-up reminders are due.
    has_rung: bool,
    next_number: u32,
}

/// What a sync brings some time after a save.
#[derive(PartialEq, Eq)]
enum Later {
    /// The change without an answer was saved after all.
    Found(String),
    /// Someone else has changed it.
    Changed(u32),
    Online,
    Rings,
    Ends,
    Locks,
}

#[derive(Clone)]
struct Item {
    revision: u32,
    content: Content,
}

#[derive(Clone)]
enum Content {
    Event(FakeEvent),
    Task(FakeTask),
    Contact(FakeContact),
    Note(NoteDraft, i64),
}

impl FakeAccount {
    pub(crate) fn new(today: CivilDate) -> Result<Self> {
        let mut account = Self {
            session: signed_in("demo@example.com", "https://sync.example.com", false, true),
            ended_at_ms: 0,
            changed: &[],
            phase: SyncPhase::Idle,
            last_synced: None,
            copy_state: OfflineCopy::NotKept,
            keep_copy: false,
            is_online: true,
            today: date(today)?,
            signing_in: None,
            device: BTreeMap::new(),
            free_revision: 0,
            note_choice: None,
            workshop: None,
            calendars: Vec::new(),
            task_lists: Vec::new(),
            address_books: Vec::new(),
            notebooks: Vec::new(),
            items: BTreeMap::new(),
            changes: Vec::new(),
            later: Vec::new(),
            gives_reminders: false,
            has_rung: false,
            next_number: 1,
        };
        account.fill()?;
        Ok(account)
    }

    pub(crate) fn sign_in(
        &mut self,
        server: ServerChoice,
        username: String,
        password: &str,
        remember: bool,
    ) -> Result<SignInStep> {
        self.signing_in = None;
        if matches!(self.session, SessionState::SignedIn { .. }) {
            return Err(invalid("sign out first"));
        }
        let session = match server {
            ServerChoice::Hosted => {
                signed_in(&username, "https://sync.example.com", true, remember)
            }
            ServerChoice::SelfHosted { url } => {
                let host = url.strip_prefix("https://").unwrap_or_default();
                if host.is_empty() {
                    return Err(CoreError::InvalidServer {
                        detail: "the address must start with https://".to_owned(),
                    });
                }
                signed_in(&username, url.trim_end_matches('/'), false, remember)
            }
        };
        if username.is_empty() || password.is_empty() || password == "wrong" {
            return Err(CoreError::WrongCredentials);
        }
        if username == "two-factor" {
            self.signing_in = Some(session);
            return Ok(SignInStep::TwoFactorNeeded);
        }
        self.open(session)?;
        Ok(SignInStep::Done)
    }

    pub(crate) fn confirm_two_factor(&mut self, _: TwoFactorMethod, code: &str) -> Result<()> {
        let session = self.signing_in.clone().ok_or(CoreError::NoSignInWaiting)?;
        if code != "123456" {
            return Err(CoreError::WrongTwoFactorCode);
        }
        self.signing_in = None;
        self.open(session)
    }

    pub(crate) fn sign_out(&mut self, discard_waiting_changes: bool) -> Result<()> {
        if !self.changes.is_empty() && !discard_waiting_changes {
            return Err(CoreError::WaitingChanges {
                count: self.count(),
            });
        }
        self.session = SessionState::SignedOut;
        self.signing_in = None;
        self.forget();
        self.last_synced = None;
        self.changed = crate::ACCOUNT_CHANGES;
        Ok(())
    }

    pub(crate) fn calendar_connections(&self) -> Result<Option<CalendarConnections>> {
        match self.require_access() {
            Ok(()) | Err(CoreError::ReadOnly) => {}
            Err(error) => return Err(error),
        }
        if !self.is_online {
            return Err(CoreError::ServerUnreachable {
                detail: "could not load connected calendars".into(),
            });
        }
        let mut sources = Vec::new();
        let connected = matches!(
            &self.session,
            SessionState::SignedIn { hosted: true, username, .. } if username == "connected"
        );
        if connected {
            sources.push(CalendarConnection {
                source_id: "00000000-0000-4000-8000-000000000001".into(),
                epoch: 1,
                revision: 3,
                state: "active".into(),
                label: Some("Studio".into()),
                stale: true,
                pending: 2,
                at_capacity: false,
                last_success: Some("2026-06-02T10:00:00Z".into()),
                valid_until: None,
                next_poll: None,
                capabilities: vec!["read".into()],
                rights: vec!["read".into()],
                progress: None,
                sync_issue: None,
                overflow: None,
            });
        }
        Ok(Some(CalendarConnections {
            enabled: true,
            premium_required: false,
            sources,
        }))
    }

    pub(crate) fn two_factor_status(
        &self,
        owner: &SessionState,
    ) -> Result<Option<TwoFactorStatus>> {
        if owner != &self.session || self.is_locked() {
            return Err(CoreError::AccessUnconfirmed);
        }
        match self.require_access() {
            Ok(()) | Err(CoreError::ReadOnly) => {}
            Err(error) => return Err(error),
        }
        if !self.is_online {
            return Err(CoreError::ServerUnreachable {
                detail: "could not check two-factor settings".into(),
            });
        }
        let enabled =
            matches!(owner, SessionState::SignedIn { username, .. } if username == "two-factor");
        Ok(Some(TwoFactorStatus {
            enabled,
            recovery_codes_remaining: if enabled { 10 } else { 0 },
            enrollment_available: !enabled,
        }))
    }

    pub(crate) fn check_server(&self) -> Result<bool> {
        self.require_session()?;
        Ok(self.is_online)
    }

    pub(crate) fn kept_device(&self) -> Result<&BTreeMap<String, String>> {
        self.require_session()?;
        if self.is_locked() {
            return Err(CoreError::AccessUnconfirmed);
        }
        Ok(&self.device)
    }

    pub(crate) fn device(&mut self) -> Result<&mut BTreeMap<String, String>> {
        self.kept_device()?;
        Ok(&mut self.device)
    }

    pub(crate) fn set_offline_copy(&mut self, keep: bool) -> Result<()> {
        self.require_session()?;
        if self.is_locked() {
            return Err(CoreError::AccessUnconfirmed);
        }
        if self.copy_state == OfflineCopy::Failed {
            return Err(crate::days::invalid("the offline copy cannot be written"));
        }
        if !self.remembered() {
            return Err(crate::days::invalid("remember the account first"));
        }
        self.keep_copy = keep;
        self.copy_state = self.unlocked_copy();
        self.changed = &[CoreChange::Sync];
        Ok(())
    }

    fn remembered(&self) -> bool {
        matches!(
            self.session,
            SessionState::SignedIn {
                remembered: true,
                ..
            }
        )
    }

    fn unlocked_copy(&self) -> OfflineCopy {
        if self.keep_copy && self.remembered() {
            OfflineCopy::Kept
        } else {
            OfflineCopy::NotKept
        }
    }

    fn forget(&mut self) {
        self.workshop = None;
        self.note_choice = None;
        self.keep_copy = false;
        self.device.clear();
        self.calendars.clear();
        self.task_lists.clear();
        self.address_books.clear();
        self.notebooks.clear();
        self.items.clear();
        self.changes.clear();
        self.later.clear();
        self.has_rung = false;
        self.is_online = true;
        self.phase = SyncPhase::Idle;
        self.copy_state = OfflineCopy::NotKept;
    }

    pub(crate) fn ended_notice(&self) -> Option<EndedNotice> {
        if self.is_locked() {
            return None;
        }
        let SessionState::SignedIn { username, .. } = &self.session else {
            return None;
        };
        match username.as_str() {
            "trial-ended" => Some(EndedNotice::Trial),
            "access-ended" => Some(EndedNotice::Access),
            _ => None,
        }
    }

    pub(crate) fn trial_countdown(&self) -> Option<TrialCountdown> {
        let trial = matches!(&self.session, SessionState::SignedIn { hosted: true, username, .. }
            if username == "trial");
        (trial && !self.is_locked() && self.require_access().is_ok()).then_some(TrialCountdown {
            days_left: 3,
            refresh_after_ms: 86_400_000,
        })
    }

    pub(crate) fn free_sample(&self) -> bool {
        matches!(&self.session, SessionState::SignedIn { hosted: true, username, .. } if username == "free")
    }

    pub(crate) fn free_lists(&self, session: &SessionState) -> Result<FreeLists> {
        self.require_access()?;
        if session != &self.session || !self.free_sample() || self.is_locked() {
            return Err(CoreError::AccessUnconfirmed);
        }
        let lists = self
            .calendars
            .iter()
            .filter(|c| c.id != "holidays")
            .map(|c| PlanList {
                id: c.id.clone(),
                name: c.name.clone(),
                owned_kind: Some(ListKind::Event),
                selected: c.can_write,
            })
            .collect();
        Ok(FreeLists {
            revision: self.free_revision,
            lists,
            limited_to: None,
        })
    }

    pub(crate) fn choose_free_list(
        &mut self,
        session: &SessionState,
        revision: u64,
        id: &str,
    ) -> Result<ListStatus> {
        let choices = self.free_lists(session)?;
        if revision != choices.revision {
            return Ok(ListStatus::Conflict);
        }
        if !choices.lists.iter().any(|c| c.id == id) {
            return Err(CoreError::NotFound);
        }
        if !self.changes.is_empty() {
            return Err(CoreError::WaitingChanges {
                count: self.count(),
            });
        }
        for calendar in &mut self.calendars {
            calendar.can_write = calendar.id == id;
        }
        self.free_revision += 1;
        self.changed = crate::ACCOUNT_CHANGES;
        Ok(ListStatus::Done)
    }

    pub(crate) fn first_import(&self) -> bool {
        self.items.is_empty()
            && self.changes.is_empty()
            && !self.device.contains_key("import.welcome")
            && !self.import_destinations().is_empty()
    }

    pub(crate) fn import_destinations(&self) -> Vec<String> {
        if !matches!(
            self.session,
            SessionState::SignedIn {
                remembered: true,
                hosted: false,
                ..
            }
        ) || self.phase != SyncPhase::Idle
            || self.is_locked()
            || self.require_access().is_err()
        {
            return Vec::new();
        }
        self.calendars
            .iter()
            .filter(|row| row.can_write)
            .map(|row| row.id.clone())
            .chain(
                self.task_lists
                    .iter()
                    .chain(&self.address_books)
                    .filter(|row| row.can_write)
                    .map(|row| row.id.clone()),
            )
            .collect()
    }

    pub(crate) fn sync_status(&self) -> SyncStatus {
        SyncStatus {
            phase: self.phase,
            last_synced: self.last_synced,
            waiting_changes: self.count(),
            copy_state: self.copy_state,
        }
    }

    /// Whether a sync has begun. [`Self::end_sync`] ends it.
    pub(crate) fn begin_sync(&mut self) -> Result<bool> {
        self.require_session()?;
        if self.phase == SyncPhase::Syncing {
            return Ok(false);
        }
        self.phase = SyncPhase::Syncing;
        self.changed = &[CoreChange::Sync];
        Ok(true)
    }

    pub(crate) fn end_sync(&mut self) {
        // The user may have signed out meanwhile.
        if self.phase != SyncPhase::Syncing {
            return;
        }
        self.changed = &[CoreChange::Sync];
        if !self.is_online {
            self.phase = SyncPhase::Offline;
            return;
        }
        self.phase = SyncPhase::Idle;
        self.last_synced = Some(SystemTime::now());
        if self.is_locked() {
            self.copy_state = self.unlocked_copy();
            self.set_access(AccountAccess::ReadWrite);
            self.changed = crate::ACCOUNT_CHANGES;
        }
    }

    /// When a sync brings something. None does before the user is signed in again.
    pub(crate) fn due(&self) -> Option<Instant> {
        self.require_session().ok()?;
        self.later.iter().map(|(at, _)| *at).min()
    }

    pub(crate) fn step(&mut self) {
        let now = Instant::now();
        let Some(index) = self.later.iter().position(|(at, _)| *at <= now) else {
            return;
        };
        match self.later.swap_remove(index).1 {
            Later::Found(change_id) => self.found(&change_id),
            Later::Changed(id) => {
                let revision = self.number();
                if let Some(item) = self.items.get_mut(&id) {
                    item.revision = revision;
                    self.changed = item.content.change_elsewhere();
                }
            }
            Later::Online => self.connect(),
            Later::Ends => self.end_session(),
            Later::Locks => self.lock(),
            Later::Rings => {
                self.has_rung = true;
                self.changed = &[CoreChange::Reminders];
            }
        }
    }

    /// What is on this device can still be read after the session has ended.
    fn require_account(&self) -> Result<()> {
        match self.session {
            SessionState::Opening | SessionState::SignedOut => Err(CoreError::NotSignedIn),
            _ => Ok(()),
        }
    }

    fn require_session(&self) -> Result<()> {
        match self.session {
            SessionState::SignedIn { .. } => Ok(()),
            SessionState::Ended { .. } => Err(CoreError::SessionEnded),
            _ => Err(CoreError::NotSignedIn),
        }
    }

    pub(crate) fn require_access(&self) -> Result<()> {
        self.require_session()?;
        if self.has_access(AccountAccess::Unconfirmed) {
            return Err(CoreError::AccessUnconfirmed);
        }
        if self.has_access(AccountAccess::ReadOnly) {
            return Err(CoreError::ReadOnly);
        }
        Ok(())
    }

    fn has_access(&self, kind: AccountAccess) -> bool {
        matches!(self.session, SessionState::SignedIn { access, .. } if access == kind)
    }

    fn set_access(&mut self, now: AccountAccess) {
        if let SessionState::SignedIn { access, .. } = &mut self.session {
            *access = now;
        }
    }

    fn is_locked(&self) -> bool {
        self.copy_state == OfflineCopy::Locked
    }

    /// As if the last account check were more than seven days ago.
    fn lock(&mut self) {
        self.copy_state = OfflineCopy::Locked;
        self.set_access(AccountAccess::Unconfirmed);
        self.changed = crate::ACCOUNT_CHANGES;
    }

    pub(crate) fn label_suggestions(&self, query: &str, chosen: &[String]) -> Result<Vec<String>> {
        use crate::kind::Kind;
        self.require_account()?;
        if self.is_locked() {
            return Err(CoreError::AccessUnconfirmed);
        }
        let mut index = crate::labels::index::Index::default();
        for item in self.items.values() {
            let (kind, labels) = match &item.content {
                Content::Event(e) => (Kind::Event, e.draft.labels.as_deref().unwrap_or_default()),
                Content::Task(t) => (Kind::Task, t.draft.labels.as_slice()),
                Content::Contact(c) => (Kind::Contact, c.draft.labels.as_slice()),
                Content::Note(..) => continue,
            };
            index.record(kind, labels, 0);
        }
        Ok(index.suggest(query, chosen))
    }

    fn proposal(review_id: Option<String>) -> ReplicaProposal {
        let paused = review_id.is_none();
        ReplicaProposal {
            review_id,
            can_apply: !paused,
            title: "Design review".into(),
            action: "update".into(),
            state: "conflict".into(),
            paused,
            occurrence: None,
            changes: vec![ReplicaField {
                field: "LOCATION".into(),
                proposed: Some("Room 2".into()),
                provider: (!paused).then(|| ReplicaValue {
                    value: Some("Room 1".into()),
                }),
            }],
        }
    }

    pub(crate) fn resolve_replica(
        &mut self,
        owner: &SessionState,
        id: &str,
        apply: bool,
    ) -> Result<ListStatus> {
        self.require_access()?;
        if owner != &self.session
            || self.is_locked()
            || !self.is_online
            || self.phase != SyncPhase::Idle
            || !self.changes.is_empty()
        {
            return Err(CoreError::AccessUnconfirmed);
        }
        let proposal = self
            .workshop
            .as_mut()
            .filter(|p| p.review_id.as_deref() == Some(id))
            .ok_or(CoreError::AccessUnconfirmed)?;
        if apply {
            proposal.review_id = None;
            proposal.can_apply = false;
            proposal.state = "queued".into();
            proposal.changes[0].provider = None;
        } else {
            self.workshop = None;
        }
        self.changed = &[CoreChange::Calendars];
        Ok(ListStatus::Done)
    }

    pub(crate) fn calendars(&self) -> Result<Vec<Calendar>> {
        self.require_account()?;
        if self.is_locked() {
            return Ok(Vec::new());
        }
        let mut calendars = self.calendars.clone();
        if let Ok(Some(list)) = self.calendar_connections() {
            for source in list.sources {
                calendars.push(Calendar {
                    id: format!("caldav:hosted:{}:{}", source.source_id, source.epoch),
                    name: source.label.unwrap_or_default(),
                    color: "#047857".to_owned(),
                    can_write: false,
                    provider: Some(ProviderStatus {
                        replica: None,
                        stale: source.stale,
                        pending: source.pending,
                    }),
                });
            }
        }
        if matches!(&self.session, SessionState::SignedIn { hosted: false, username, .. } if username == "replica")
        {
            for (name, state, exchange) in [
                ("Workshop", "active", Some("2026-03-24T15:00:00Z")),
                ("Archive", "paused", None),
            ] {
                calendars.push(Calendar {
                    id: format!("caldav:replica:demo:{name}:1"),
                    name: name.into(),
                    color: "#047857".into(),
                    can_write: false,
                    provider: Some(ProviderStatus {
                        replica: Some(ReplicaStatus {
                            state: state.into(),
                            last_confirmed_exchange: exchange.map(str::to_owned),
                            proposals: if state == "active" {
                                self.workshop.clone().into_iter().collect()
                            } else {
                                vec![Self::proposal(None)]
                            },
                        }),
                        stale: false,
                        pending: 0,
                    }),
                });
            }
        }
        for calendar in &mut calendars {
            calendar.can_write &= self.require_access().is_ok();
        }
        Ok(calendars)
    }

    fn lists(&self, lists: &[ItemList]) -> Result<Vec<ItemList>> {
        self.require_account()?;
        if self.is_locked() {
            return Ok(Vec::new());
        }
        let mut lists = lists.to_vec();
        for list in &mut lists {
            list.can_write &= self.require_access().is_ok();
        }
        Ok(lists)
    }

    /// Whether changes in the calendar or list are possible at all.
    fn is_writable(&self, list_id: &str) -> Result<bool> {
        let calendars = self.calendars.iter();
        let lists = self
            .task_lists
            .iter()
            .chain(&self.address_books)
            .chain(&self.notebooks);
        calendars
            .map(|calendar| (&calendar.id, calendar.can_write))
            .chain(lists.map(|list| (&list.id, list.can_write)))
            .find(|(id, _)| *id == list_id)
            .map(|(_, can_write)| can_write)
            .ok_or(CoreError::NotFound)
    }

    fn can_write(&self, list_id: &str) -> bool {
        self.require_access().is_ok() && self.is_writable(list_id) == Ok(true)
    }

    fn require_writable(&self, list_id: &str) -> Result<()> {
        self.require_access()?;
        if self.is_writable(list_id)? {
            Ok(())
        } else {
            Err(CoreError::ReadOnly)
        }
    }

    /// The version the user sees, and whether it still waits for the server.
    fn current(&self, id: u32) -> Option<(&Item, bool)> {
        match self.last_waiting(id) {
            Some(index) => self.changes[index].after.as_ref().map(|item| (item, true)),
            None => self.items.get(&id).map(|item| (item, false)),
        }
    }

    /// Everything the user sees.
    fn all(&self) -> Result<Vec<(u32, &Item, bool)>> {
        self.require_account()?;
        if self.is_locked() {
            return Ok(Vec::new());
        }
        let changed = self.changes.iter().map(|change| change.item);
        let ids: BTreeSet<u32> = self.items.keys().copied().chain(changed).collect();
        let found = ids.into_iter().filter_map(|id| {
            let (item, is_waiting) = self.current(id)?;
            Some((id, item, is_waiting))
        });
        Ok(found.collect())
    }

    /// For one the user opens.
    fn opened(&self, id: u32) -> Result<&Item> {
        self.require_account()?;
        if self.is_locked() {
            return Err(CoreError::ServerUnreachable {
                detail: "the account must be confirmed first".to_owned(),
            });
        }
        let (item, _) = self.current(id).ok_or(CoreError::NotFound)?;
        Ok(item)
    }

    fn number(&mut self) -> u32 {
        let number = self.next_number;
        self.next_number += 1;
        number
    }

    /// In the order of the real core. The state stays as it was if this fails.
    fn open(&mut self, mut session: SessionState) -> Result<()> {
        // After the session ended, the same user signs in again and goes on.
        let goes_on = owner(&self.session) == owner(&session);
        if !goes_on && !self.changes.is_empty() {
            return Err(CoreError::WaitingChanges {
                count: self.count(),
            });
        }
        let mut kind = String::new();
        if let SessionState::SignedIn {
            username,
            hosted,
            access,
            ..
        } = &mut session
        {
            if *hosted || username == "offline" {
                kind.clone_from(username);
            }
            match kind.as_str() {
                "no-access" => return Err(CoreError::NoHostedAccess),
                "read-only" | "trial-ended" | "access-ended" => *access = AccountAccess::ReadOnly,
                "unconfirmed" => *access = AccountAccess::Unconfirmed,
                _ => {}
            }
        }
        self.session = session;
        self.phase = SyncPhase::Idle;
        self.last_synced = Some(SystemTime::now());
        if goes_on {
            if self.is_locked() {
                self.copy_state = self.unlocked_copy();
            }
            self.changed = crate::ACCOUNT_CHANGES;
            return Ok(());
        }
        self.forget();
        self.fill()?;
        if matches!(&self.session, SessionState::SignedIn { hosted: false, username, .. } if username == "replica")
        {
            self.workshop = Some(Self::proposal(Some(self.number().to_string())));
        }
        if kind == "free" {
            self.free_revision = 1;
            for calendar in &mut self.calendars {
                calendar.can_write = calendar.id == "personal";
            }
        }
        if matches!(&self.session, SessionState::SignedIn { hosted: false, username, .. } if username == "welcome")
        {
            self.items.clear();
            self.calendars.truncate(1);
            self.task_lists.truncate(1);
            self.address_books.truncate(1);
            self.notebooks.clear();
        } else if self.gives_reminders {
            self.ring_later();
        }
        match kind.as_str() {
            "offline" => {
                self.is_online = false;
                self.phase = SyncPhase::Offline;
            }
            "locked" => {
                self.keep_new_event()?;
                self.lock();
            }
            "kept" => self.keep_samples()?,
            "full-disk" => {
                self.copy_state = OfflineCopy::Failed;
                self.keep_unreadable();
            }
            _ => {}
        }
        self.changed = crate::ACCOUNT_CHANGES;
        Ok(())
    }

    pub(crate) fn kept_changes(&self, session: &SessionState) -> Result<Option<KeptChanges>> {
        if self.is_locked()
            || !matches!(session, SessionState::Ended { .. })
            || self.session != *session
        {
            return Err(CoreError::AccessUnconfirmed);
        }
        let stored = self.changes.iter().filter(|change| change.shown.stored);
        Ok((!self.changes.is_empty()).then(|| KeptChanges {
            count: self.count(),
            stored_count: i32::try_from(stored.count()).unwrap_or(i32::MAX),
            ended_at_ms: self.ended_at_ms,
        }))
    }

    pub(crate) fn delete_kept_changes(
        &mut self,
        session: &SessionState,
        review: &KeptChanges,
    ) -> Result<()> {
        if self.kept_changes(session)?.as_ref() != Some(review) {
            return Err(CoreError::AccessUnconfirmed);
        }
        self.changes.clear();
        self.changed = crate::ACCOUNT_CHANGES;
        Ok(())
    }

    fn end_session(&mut self) {
        if let SessionState::SignedIn {
            username,
            server_url,
            hosted,
            ..
        } = self.session.clone()
        {
            self.ended_at_ms = crate::account::now();
            self.session = SessionState::Ended {
                username,
                server_url,
                hosted,
            };
            self.phase = SyncPhase::Failed;
            self.changed = crate::ACCOUNT_CHANGES;
        }
    }
}

impl Content {
    fn title(&self) -> &str {
        match self {
            Self::Event(event) => &event.draft.title,
            Self::Task(task) => &task.draft.title,
            Self::Contact(contact) => &contact.draft.shown_name,
            Self::Note(note, _) => &note.title,
        }
    }

    /// What someone else does to it. Returns what the app has to read again.
    fn change_elsewhere(&mut self) -> &'static [CoreChange] {
        const ELSEWHERE: &str = "Changed elsewhere";
        match self {
            Self::Event(event) => {
                let changed = event.changed.values_mut().flatten();
                for draft in changed.chain([&mut event.draft]) {
                    draft.location = ELSEWHERE.to_owned();
                }
                &[CoreChange::Events]
            }
            Self::Task(task) => {
                task.draft.place = ELSEWHERE.to_owned();
                &[CoreChange::Tasks]
            }
            Self::Note(note, _) => {
                note.title = ELSEWHERE.to_owned();
                &[CoreChange::Notes]
            }
            Self::Contact(contact) => {
                contact.draft.company = ELSEWHERE.to_owned();
                &[CoreChange::Contacts]
            }
        }
    }
}

fn owner(session: &SessionState) -> Option<(&str, &str)> {
    match session {
        SessionState::SignedIn {
            username,
            server_url,
            ..
        }
        | SessionState::Ended {
            username,
            server_url,
            ..
        } => Some((username.as_str(), server_url.as_str())),
        _ => None,
    }
}

fn signed_in(username: &str, server_url: &str, hosted: bool, remembered: bool) -> SessionState {
    SessionState::SignedIn {
        username: username.to_owned(),
        server_url: server_url.to_owned(),
        hosted,
        access: AccountAccess::ReadWrite,
        remembered,
    }
}

#[cfg(test)]
mod tests;

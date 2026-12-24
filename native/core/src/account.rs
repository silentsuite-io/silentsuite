//! The signed-in account: its session, and what the core reads from the server and changes there.
//!
//! It works in small steps on the core's thread, so that something the user does waits for one
//! answer from the server at most, not for a whole sync.

use std::cell::{Cell, RefCell};
use std::collections::btree_map::Entry;
use std::collections::{BTreeMap, BTreeSet, HashSet};
use std::path::PathBuf;
use std::rc::Rc;
use std::sync::mpsc::Sender;
use std::sync::Arc;
use std::time::{Duration, Instant, SystemTime};

use etebase::error::Error as SdkError;
use etebase::managers::ItemManager;
use etebase::{Collection, CollectionAccessLevel, FetchOptions, Item, ItemMetadata};
use jiff::tz::TimeZone;
use url::Url;

use crate::admission::{self, Admission, Verdict};
use crate::days::{check, invalid};
use crate::event::edit::{self, Edited, Stamp};
use crate::event::Event;
use crate::pins::{self, Pins};
use crate::server::{Hosted, Server};
use crate::sign_in::{SignIn, SignedIn};
use crate::transport::{Http, Session, Tokens};
use crate::types::*;
use crate::view::{read_id, CalendarView, SharedView, StoredEvent, View};
use crate::{contained, lock, Result, SecretStore, ACCOUNT_CHANGES};

const CALENDAR: &str = "etebase.vevent";
/// In the content of a calendar that the web app fills with the birthdays of the contacts.
const BIRTHDAYS: &str = "\"silentsuite.birthdays\"";
/// How often the server is asked for changes, as in the web app.
const PAUSE: Duration = Duration::from_secs(30);
/// How often Billing is asked about an account it has admitted, as in the web app.
const CHECK_PAUSE: Duration = Duration::from_secs(6 * 60 * 60);
/// And how soon again after no answer.
const SHORT_CHECK_PAUSE: Duration = Duration::from_secs(60);
const ITEMS_IN_A_PAGE: usize = 200;
const MOST_COLLECTION_PAGES: usize = 1000;

pub(crate) struct RealAccount {
    http: Rc<dyn Http>,
    data_folder: PathBuf,
    hosted: Hosted,
    secrets: Arc<dyn SecretStore>,
    /// Whether something may be in `secrets`.
    stored: bool,
    view: SharedView,
    changes: Sender<CoreChange>,
    signing_in: SignIn,
    /// What the user chose for the sign-in under way.
    remember: bool,
    open: Option<Open>,
}

struct Open {
    account: etebase::Account,
    /// The server and the public key of the account's identity.
    owner: (String, Vec<u8>),
    session: Rc<Session>,
    kept: Rc<Kept>,
    /// When to ask the hosted service again. `None` for a self-hosted server.
    next_check: Option<NextCheck>,
    pins: Pins,
    /// How far the list of calendars was read.
    stoken: Option<String>,
    calendars: BTreeMap<String, Synced>,
    /// Calendars with changes that are not here yet.
    behind: BTreeSet<String>,
    round: Option<Round>,
    /// Changes that got no answer at first, by save ID.
    unconfirmed: BTreeMap<String, Change>,
    next_save: u32,
    /// When to go on. `None` after the session has ended.
    due: Option<Instant>,
}

/// What the secret store gets of the session, as it is now.
struct Kept {
    signed_in: RefCell<SignedIn>,
    secrets: Arc<dyn SecretStore>,
    /// Whether the user wants that, and the sign-in is done.
    is_stored: Cell<bool>,
}

impl Kept {
    /// False if it should be stored and was not.
    fn save(&self) -> bool {
        !self.is_stored.get()
            || self
                .secrets
                .save(self.signed_in.borrow().to_secret())
                .is_ok()
    }

    fn set_admission(&self, admission: Option<Admission>) {
        let before = std::mem::replace(&mut self.signed_in.borrow_mut().admission, admission);
        // An account that lost its access must not get in with the old answer.
        if before != admission && !self.save() && admission.is_none() {
            let _ = self.secrets.delete();
        }
    }
}

/// By the clock, which goes on while the device sleeps.
struct NextCheck {
    since: SystemTime,
    pause: Duration,
    /// The server asked for the pause, so the user cannot cut it short.
    is_fixed: bool,
}

impl NextCheck {
    fn now() -> Self {
        Self::after(Duration::ZERO)
    }

    fn after(pause: Duration) -> Self {
        Self {
            since: SystemTime::now(),
            pause,
            is_fixed: false,
        }
    }

    /// Nothing is left when the clock was set back, because the pause could then be any length.
    fn left(&self) -> Duration {
        let passed = self.since.elapsed().unwrap_or(self.pause);
        self.pause.saturating_sub(passed)
    }
}

struct Synced {
    collection: Collection,
    /// How far its items were read.
    stoken: Option<String>,
    items: BTreeMap<String, Item>,
    /// While everything is read again: what was here before and has not come again.
    unseen: HashSet<String>,
}

/// Items that are saved together or not at all.
struct Change {
    calendar: String,
    items: Vec<Item>,
    /// The revision each item is based on. `None` for a new one.
    bases: Vec<Option<String>>,
    /// For the app. It gets its `save_id` when no answer came.
    shown: UnconfirmedSave,
}

/// What the server made of a change.
enum Sent {
    Saved,
    Conflict,
    Refused,
    Unanswered,
}

/// What is known of a change that got no answer.
enum Found {
    Saved,
    NotSaved,
    /// Someone else has changed the event since.
    Overtaken,
}

/// One sync, after the list of calendars was read.
struct Round {
    left: Vec<String>,
    /// A calendar could not be read. The others go on.
    failed: bool,
}

enum Failure {
    /// The server cannot be reached.
    Offline,
    SessionEnded,
    Other,
}

struct Page {
    changed: bool,
    /// A change without an answer turned out to be saved.
    settled: bool,
    done: bool,
}

impl RealAccount {
    pub(crate) fn new(
        http: Rc<dyn Http>,
        data_folder: PathBuf,
        hosted: Hosted,
        secrets: Arc<dyn SecretStore>,
        view: SharedView,
        changes: Sender<CoreChange>,
    ) -> Result<Self> {
        etebase::init().map_err(|_| internal("the encryption library cannot start"))?;
        Ok(Self {
            signing_in: SignIn::new(http.clone()),
            http,
            data_folder,
            hosted,
            secrets,
            stored: false,
            view,
            changes,
            remember: false,
            open: None,
        })
    }

    /// Goes on with the session from the last time, if there is one.
    pub(crate) fn load(&mut self) {
        let secret = self.secrets.load();
        self.stored = secret != Ok(None);
        let signed_in = secret.ok().flatten();
        let signed_in = signed_in.and_then(|secret| SignedIn::from_secret(&secret, &self.hosted));
        let open = signed_in.and_then(|signed_in| contained(|| self.prepare(signed_in))?.ok());
        if let Some(open) = open {
            open.kept.is_stored.set(true);
            self.remember = true;
            // The first step asks about a hosted account, so that the app opens without waiting.
            let access = if open.next_check.is_some() {
                AccountAccess::Unconfirmed
            } else {
                AccountAccess::ReadWrite
            };
            self.enter(open, access);
        } else {
            lock(&self.view).session = SessionState::SignedOut;
        }
        self.tell(ACCOUNT_CHANGES);
    }

    pub(crate) fn sign_in(
        &mut self,
        server: &ServerChoice,
        username: &str,
        password: String,
        remember: bool,
    ) -> Result<SignInStep> {
        self.signing_in.cancel();
        if matches!(lock(&self.view).session, SessionState::SignedIn { .. }) {
            return Err(invalid("sign out first"));
        }
        let server = Server::choose(server, &self.hosted)?;
        let username = username.trim();
        if username.is_empty() || password.is_empty() {
            return Err(CoreError::WrongCredentials);
        }
        self.remember = remember;
        let step = self
            .signing_in
            .start(server, username.to_owned(), password)?;
        if step == SignInStep::Done {
            self.open()?;
        }
        Ok(step)
    }

    pub(crate) fn confirm_two_factor(&mut self, method: TwoFactorMethod, code: &str) -> Result<()> {
        self.signing_in.confirm(method, code)?;
        self.open()
    }

    fn open(&mut self) -> Result<()> {
        let signed_in = self.signing_in.take().ok_or(CoreError::NoSignInWaiting)?;
        let hosted = signed_in.server.hosted;
        let mut open = self.prepare(signed_in)?;
        if let Some(count) = self.changes_of_another(&open) {
            open.session.log_out();
            return Err(CoreError::WaitingChanges { count });
        }
        let access = if hosted {
            let checked = open.check_access(&*self.http, &self.hosted.billing);
            if checked.is_err() {
                open.session.log_out();
            }
            checked?.unwrap_or(AccountAccess::Unconfirmed)
        } else {
            AccountAccess::ReadWrite
        };
        let kept = open.kept.clone();
        self.enter(open, access);
        self.stored = if self.remember {
            kept.is_stored.set(true);
            if !kept.save() {
                if let SessionState::SignedIn { remembered, .. } = &mut lock(&self.view).session {
                    *remembered = false;
                }
            }
            true
        } else {
            self.secrets.delete().is_err()
        };
        self.tell(ACCOUNT_CHANGES);
        Ok(())
    }

    fn prepare(&self, signed_in: SignedIn) -> Result<Open> {
        let kept = Rc::new(Kept {
            signed_in: RefCell::new(signed_in),
            secrets: self.secrets.clone(),
            is_stored: Cell::new(false),
        });
        let renewed = kept.clone();
        let store = Box::new(move |tokens: &Tokens| {
            renewed.signed_in.borrow_mut().tokens = tokens.clone();
            // The server takes the old tokens no more, so this session goes on in any case. If the
            // new ones are not stored, the user signs in again at the next start.
            renewed.save();
        });
        let (account, session) = kept.signed_in.borrow().open(self.http.clone(), store)?;
        let identity = account
            .invitation_manager()
            .map_err(|_| internal("the account has no usable identity"))?;
        let signed_in = kept.signed_in.borrow();
        let server = &signed_in.server;
        let pins = Pins::new(&self.data_folder, &server.url, identity.pubkey());
        let owner = (server.url.to_string(), identity.pubkey().to_vec());
        let hosted = server.hosted;
        Ok(Open {
            account,
            owner,
            session,
            kept: kept.clone(),
            next_check: hosted.then(NextCheck::now),
            pins,
            stoken: None,
            calendars: BTreeMap::new(),
            behind: BTreeSet::new(),
            round: None,
            unconfirmed: BTreeMap::new(),
            next_save: 1,
            due: Some(Instant::now()),
        })
    }

    /// How many changes without an answer another account has left here.
    fn changes_of_another(&self, open: &Open) -> Option<i32> {
        let before = self.open.as_ref()?;
        let is_another = before.owner != open.owner && !before.unconfirmed.is_empty();
        is_another.then(|| count(&before.unconfirmed))
    }

    fn enter(&mut self, mut open: Open, access: AccountAccess) {
        // After the session ended, the user signs in again and goes on.
        if let Some(before) = self.open.take().filter(|old| old.owner == open.owner) {
            open.unconfirmed = before.unconfirmed;
            open.next_save = before.next_save;
        }
        let signed_in = open.kept.signed_in.borrow();
        let server = &signed_in.server;
        *lock(&self.view) = View {
            session: SessionState::SignedIn {
                username: signed_in.username.clone(),
                server_url: server.url.as_str().trim_end_matches('/').to_owned(),
                hosted: server.hosted,
                access,
                remembered: self.remember,
            },
            ..View::default()
        };
        drop(signed_in);
        self.open = Some(open);
        self.show_unconfirmed();
        lock(&self.view).sync.phase = SyncPhase::Syncing;
    }

    /// Asks the hosted service again. The user can go on reading if the account may no longer be
    /// used, and learns why at the next sign-in.
    fn check_access(&mut self) {
        let Some(open) = &mut self.open else {
            return;
        };
        match open.check_access(&*self.http, &self.hosted.billing) {
            Ok(Some(now)) => {
                let mut view = lock(&self.view);
                let SessionState::SignedIn { access, .. } = &mut view.session else {
                    return;
                };
                let before = std::mem::replace(access, now);
                drop(view);
                if before != now {
                    self.tell(&[CoreChange::Session, CoreChange::Calendars]);
                }
            }
            Ok(None) => {}
            Err(_) => self.stop(&Failure::SessionEnded),
        }
    }

    /// Only the key pins stay on this device. The user must not believe to be signed out while a
    /// session that still works is stored.
    pub(crate) fn sign_out(&mut self, discard_waiting_changes: bool) -> Result<()> {
        if let Some(open) = &self.open {
            if !open.unconfirmed.is_empty() && !discard_waiting_changes {
                return Err(CoreError::WaitingChanges {
                    count: count(&open.unconfirmed),
                });
            }
        }
        self.signing_in.cancel();
        let Some(open) = &self.open else {
            return Ok(());
        };
        let mut logged_out = false;
        if self.stored {
            self.stored = self.secrets.delete().is_err();
            if self.stored {
                logged_out = open.session.log_out();
                if !logged_out {
                    return Err(CoreError::SessionStillStored);
                }
            }
        }
        let open = self.open.take();
        *lock(&self.view) = View::default();
        self.tell(ACCOUNT_CHANGES);
        // Last, because the server may take long to answer or not be there.
        if let Some(open) = open.filter(|_| !logged_out) {
            open.session.log_out();
        }
        Ok(())
    }

    pub(crate) fn create_event(&mut self, draft: &EventDraft) -> Result<SaveResult> {
        check(draft)?;
        self.require_writable(&draft.calendar_id)?;
        let content = with_stamp(|stamp| edit::create(draft, stamp))?;
        let item = self.opened()?.new_item(&draft.calendar_id, &content)?;
        self.save(Change {
            calendar: draft.calendar_id.clone(),
            items: vec![item],
            bases: vec![None],
            shown: UnconfirmedSave {
                save_id: String::new(),
                title: draft.title.clone(),
                draft: Some(draft.clone()),
                occurrence_id: None,
                scope: EditScope::AllOccurrences,
            },
        })
    }

    pub(crate) fn update_event(
        &mut self,
        occurrence_id: &str,
        revision: &str,
        draft: &EventDraft,
        scope: EditScope,
    ) -> Result<SaveResult> {
        check(draft)?;
        let (calendar, uid, key) = read_id(occurrence_id).ok_or(CoreError::NotFound)?;
        self.require_writable(calendar)?;
        if draft.calendar_id != calendar {
            self.require_writable(&draft.calendar_id)?;
            return Err(CoreError::Unsupported {
                detail: "an event cannot move to another calendar yet".to_owned(),
            });
        }
        let Some((mut item, content)) = self.opened()?.item_at(calendar, uid, revision)? else {
            return Ok(self.conflict());
        };
        let edited = with_stamp(|stamp| edit::update(&content, key, draft, scope, stamp))?;
        let (content, separate) = match edited {
            Edited::Content(content, separate) => (content, separate),
            Edited::Refused(reason) => {
                return Ok(SaveResult::Refused {
                    reason,
                    detail: "the repeat rule names the days".to_owned(),
                })
            }
        };
        set_content(&mut item, &content)?;
        let mut change = Change {
            calendar: calendar.to_owned(),
            items: vec![item],
            bases: vec![Some(revision.to_owned())],
            shown: UnconfirmedSave {
                save_id: String::new(),
                title: draft.title.clone(),
                draft: Some(draft.clone()),
                occurrence_id: Some(occurrence_id.to_owned()),
                scope,
            },
        };
        if let Some(separate) = separate {
            let own = self.opened()?.new_item(calendar, &separate)?;
            change.items.push(own);
            change.bases.push(None);
        }
        self.save(change)
    }

    pub(crate) fn delete_event(
        &mut self,
        occurrence_id: &str,
        revision: &str,
        scope: EditScope,
    ) -> Result<SaveResult> {
        let (calendar, uid, key) = read_id(occurrence_id).ok_or(CoreError::NotFound)?;
        self.require_writable(calendar)?;
        let title = lock(&self.view)
            .event_details(occurrence_id, &TimeZone::system())
            .map(|details| details.draft.title);
        let Some((mut item, content)) = self.opened()?.item_at(calendar, uid, revision)? else {
            return Ok(self.conflict());
        };
        match (key, scope) {
            (Some(key), EditScope::ThisOccurrence) => {
                let content = with_stamp(|stamp| edit::exclude(&content, key, stamp))?;
                set_content(&mut item, &content)?;
            }
            _ => item
                .delete()
                .map_err(|_| internal("the event cannot be marked as deleted"))?,
        }
        self.save(Change {
            calendar: calendar.to_owned(),
            items: vec![item],
            bases: vec![Some(revision.to_owned())],
            shown: UnconfirmedSave {
                save_id: String::new(),
                title: title?,
                draft: None,
                occurrence_id: Some(occurrence_id.to_owned()),
                scope,
            },
        })
    }

    pub(crate) fn retry_save(&mut self, save_id: &str) -> Result<SaveResult> {
        let open = self.opened()?;
        let change = open.unconfirmed.get(save_id).ok_or(CoreError::NotFound)?;
        lock(&self.view).require_access()?;
        let writable = lock(&self.view).require_writable(&change.calendar).is_ok();
        let sent = if open.calendars.contains_key(&change.calendar) {
            open.find(change).and_then(|found| match found {
                Found::Saved => Ok(Sent::Saved),
                Found::Overtaken => Ok(Sent::Conflict),
                Found::NotSaved if writable => open.send(change),
                Found::NotSaved => Ok(Sent::Refused),
            })
        } else if open.stoken.is_none() {
            // After signing in again the calendars are not here yet.
            Err(Failure::Offline)
        } else {
            Ok(Sent::Refused)
        };
        let sent = sent.map_err(|failure| self.report(&failure))?;
        if matches!(sent, Sent::Unanswered) {
            return Ok(SaveResult::Unconfirmed {
                save_id: save_id.to_owned(),
            });
        }
        let open = self.open.as_mut().ok_or(CoreError::NotSignedIn)?;
        // The editor may be closed. Then this is the only place that still has what the user typed.
        if matches!(sent, Sent::Saved) {
            open.unconfirmed.remove(save_id);
        }
        // The next sync brings what is on the server now.
        open.due = Some(Instant::now());
        self.show_unconfirmed();
        Ok(match sent {
            Sent::Saved => SaveResult::Saved,
            Sent::Refused => refused_by_server(),
            _ => SaveResult::Conflict,
        })
    }

    pub(crate) fn dismiss_save(&mut self, save_id: &str) -> Result<()> {
        let open = self.open.as_mut().ok_or(CoreError::NotSignedIn)?;
        open.unconfirmed
            .remove(save_id)
            .ok_or(CoreError::NotFound)?;
        self.show_unconfirmed();
        Ok(())
    }

    fn require_writable(&self, calendar: &str) -> Result<()> {
        let writable = lock(&self.view).require_writable(calendar);
        match (writable, &self.open) {
            (Err(CoreError::NotFound), Some(open)) => Err(open.absent(calendar)),
            (writable, _) => writable,
        }
    }

    fn opened(&self) -> Result<&Open> {
        self.open.as_ref().ok_or(CoreError::NotSignedIn)
    }

    fn save(&mut self, mut change: Change) -> Result<SaveResult> {
        let sent = self.opened()?.send(&change);
        let sent = sent.map_err(|failure| self.report(&failure))?;
        let open = self.open.as_mut().ok_or(CoreError::NotSignedIn)?;
        Ok(match sent {
            Sent::Saved => {
                let mut view = lock(&self.view);
                let synced = open.calendars.get_mut(&change.calendar);
                if let Some((synced, shown)) = synced.zip(view.calendars.get_mut(&change.calendar))
                {
                    for item in &change.items {
                        take_in(item, synced, shown);
                    }
                }
                SaveResult::Saved
            }
            Sent::Conflict => self.conflict(),
            Sent::Refused => refused_by_server(),
            Sent::Unanswered => {
                let save_id = format!("save-{}", open.next_save);
                open.next_save += 1;
                change.shown.save_id.clone_from(&save_id);
                open.unconfirmed.insert(save_id.clone(), change);
                // The next sync may find it.
                open.due = Some(Instant::now());
                self.show_unconfirmed();
                SaveResult::Unconfirmed { save_id }
            }
        })
    }

    /// The editor's version is out of date, so the next sync comes right away.
    fn conflict(&mut self) -> SaveResult {
        if let Some(open) = &mut self.open {
            open.due = Some(Instant::now());
        }
        SaveResult::Conflict
    }

    /// The error for a change that was not made.
    fn report(&mut self, failure: &Failure) -> CoreError {
        match failure {
            Failure::SessionEnded => {
                self.stop(failure);
                CoreError::SessionEnded
            }
            Failure::Offline => CoreError::ServerUnreachable {
                detail: "the server cannot be reached".to_owned(),
            },
            Failure::Other => internal("the server's answer cannot be used"),
        }
    }

    fn show_unconfirmed(&self) {
        let Some(open) = &self.open else {
            return;
        };
        let mut view = lock(&self.view);
        view.sync.waiting_changes = count(&open.unconfirmed);
        view.unconfirmed = open
            .unconfirmed
            .values()
            .map(|change| change.shown.clone())
            .collect();
    }

    pub(crate) fn sync_now(&mut self) -> Result<()> {
        let open = self.open.as_mut().ok_or(CoreError::NotSignedIn)?;
        if open.due.is_none() {
            return Err(CoreError::SessionEnded);
        }
        open.due = Some(Instant::now());
        // The user may just have paid.
        if lock(&self.view).require_access().is_err() {
            if let Some(check) = open.next_check.as_mut().filter(|check| !check.is_fixed) {
                *check = NextCheck::now();
            }
        }
        self.set_phase(SyncPhase::Syncing);
        Ok(())
    }

    /// When [`Self::step`] is to be called next.
    pub(crate) fn due(&self) -> Option<Instant> {
        let open = self.open.as_ref()?;
        let check = open.next_check.as_ref().map(NextCheck::left);
        let check = check.map(|left| Instant::now() + left);
        open.due
            .map(|due| check.map_or(due, |check| due.min(check)))
    }

    /// Goes on with the sync, or starts one.
    pub(crate) fn step(&mut self) {
        let check = self.open.as_ref().and_then(|open| open.next_check.as_ref());
        if check.is_some_and(|check| check.left().is_zero()) {
            self.check_access();
            return;
        }
        let Some(open) = self.open.as_mut() else {
            return;
        };
        let Some(mut round) = open.round.take() else {
            let listed = contained(|| open.list_calendars(&self.view));
            match listed.unwrap_or(Err(Failure::Other)) {
                Ok(changed) => {
                    let left: Vec<String> = open.behind.iter().cloned().collect();
                    let quiet = left.is_empty();
                    open.round = Some(Round {
                        left,
                        failed: false,
                    });
                    if changed {
                        self.tell(&[CoreChange::Calendars, CoreChange::Events]);
                    }
                    // A look for changes that finds none is not worth showing.
                    if !quiet {
                        self.set_phase(SyncPhase::Syncing);
                    }
                }
                Err(failure) => self.stop(&failure),
            }
            return;
        };
        let Some(uid) = round.left.last() else {
            self.finish(&round);
            return;
        };
        let page = contained(|| open.next_page(uid, &self.view)).unwrap_or(Err(Failure::Other));
        let changed = matches!(page, Ok(Page { changed: true, .. }));
        let settled = matches!(page, Ok(Page { settled: true, .. }));
        match page {
            Ok(Page { done: false, .. }) => {}
            Ok(_) => {
                open.behind.remove(uid);
                round.left.pop();
            }
            Err(Failure::Other) => {
                round.failed = true;
                round.left.pop();
            }
            Err(failure) => {
                self.stop(&failure);
                return;
            }
        }
        open.round = Some(round);
        if changed {
            self.tell(&[CoreChange::Events]);
        }
        if settled {
            self.show_unconfirmed();
            self.tell(&[CoreChange::Sync]);
        }
    }

    fn finish(&mut self, round: &Round) {
        if round.failed {
            self.stop(&Failure::Other);
            return;
        }
        self.pause();
        let sync = SyncStatus {
            phase: SyncPhase::Idle,
            last_synced: Some(SystemTime::now()),
            ..lock(&self.view).sync.clone()
        };
        lock(&self.view).sync = sync;
        self.tell(&[CoreChange::Sync]);
    }

    fn stop(&mut self, failure: &Failure) {
        self.pause();
        match failure {
            Failure::Offline => self.set_phase(SyncPhase::Offline),
            Failure::Other => self.set_phase(SyncPhase::Failed),
            Failure::SessionEnded => {
                if let Some(open) = &mut self.open {
                    open.due = None;
                }
                let mut view = lock(&self.view);
                if let SessionState::SignedIn {
                    username,
                    server_url,
                    hosted,
                    ..
                } = view.session.clone()
                {
                    view.session = SessionState::Ended {
                        username,
                        server_url,
                        hosted,
                    };
                }
                drop(view);
                self.set_phase(SyncPhase::Failed);
                self.tell(&[CoreChange::Session, CoreChange::Calendars]);
            }
        }
    }

    fn pause(&mut self) {
        if let Some(open) = &mut self.open {
            open.due = Some(Instant::now() + PAUSE);
        }
    }

    fn set_phase(&self, phase: SyncPhase) {
        let before = std::mem::replace(&mut lock(&self.view).sync.phase, phase);
        if before != phase {
            self.tell(&[CoreChange::Sync]);
        }
    }

    fn tell(&self, changes: &[CoreChange]) {
        for change in changes {
            let _ = self.changes.send(*change);
        }
    }
}

type Attempt<T> = std::result::Result<T, Failure>;

impl Open {
    /// What Billing says the account may do. `None` if that is not known now, so what was known
    /// before stays. An error if it may not be used.
    fn check_access(&mut self, http: &dyn Http, billing: &Url) -> Result<Option<AccountAccess>> {
        let before = self.kept.signed_in.borrow().admission;
        let verdict = admission::check(http, billing, &self.session, before);
        if self.session.has_ended() {
            return Err(CoreError::SessionEnded);
        }
        let (admission, next) = match verdict {
            Verdict::Admitted(admission) => {
                self.kept.set_admission(Some(admission));
                (Some(admission), NextCheck::after(CHECK_PAUSE))
            }
            Verdict::Refused => {
                self.kept.set_admission(None);
                return Err(CoreError::NoHostedAccess);
            }
            Verdict::Unavailable { wait } => {
                let pause = before.map_or(SHORT_CHECK_PAUSE, |_| CHECK_PAUSE);
                let next = NextCheck {
                    is_fixed: wait.is_some(),
                    ..NextCheck::after(wait.unwrap_or(pause))
                };
                (before, next)
            }
            Verdict::Unproven => (None, NextCheck::after(SHORT_CHECK_PAUSE)),
        };
        self.next_check = Some(next);
        Ok(admission.map(|admission| {
            if admission.read_only {
                AccountAccess::ReadOnly
            } else {
                AccountAccess::ReadWrite
            }
        }))
    }

    /// Reads which calendars are new, changed or gone since the last time. Nothing of the answer
    /// is used before the key of every collection in it was checked. Says whether the calendars
    /// themselves changed.
    fn list_calendars(&mut self, view: &SharedView) -> Attempt<bool> {
        let manager = self
            .account
            .collection_manager()
            .map_err(|e| self.failure(&e))?;
        let complete = self.stoken.is_none();
        let mut stoken = self.stoken.clone();
        let mut seen: Vec<Collection> = Vec::new();
        // Later pages count. `None` is a calendar this user is no longer a member of.
        let mut latest: BTreeMap<String, Option<Collection>> = BTreeMap::new();
        for page in 1.. {
            let options = FetchOptions::new().stoken(stoken.as_deref());
            let list = match manager.list(CALENDAR, Some(&options)) {
                Err(error) if !complete && is_stale(&error) => {
                    self.stoken = None;
                    return self.list_calendars(view);
                }
                list => list.map_err(|error| self.failure(&error))?,
            };
            for collection in list.data() {
                seen.push(collection.clone());
                latest.insert(collection.uid().to_owned(), Some(collection.clone()));
            }
            for removed in list.removed_memberships().into_iter().flatten() {
                latest.insert(removed.uid().to_owned(), None);
            }
            let next = list.stoken().map(str::to_owned);
            if list.done() {
                stoken = next.or(stoken);
                break;
            }
            if next.is_none() || next == stoken || page >= MOST_COLLECTION_PAGES {
                return Err(Failure::Other);
            }
            stoken = next;
        }
        self.admit(&seen)?;

        let mut view = lock(view);
        let mut changed = false;
        if complete {
            for uid in self.calendars.keys() {
                latest.entry(uid.clone()).or_insert(None);
            }
        }
        for (uid, collection) in latest {
            // A server can list a collection without its type, which is then in the collection.
            let live = collection.filter(|collection| {
                !collection.is_deleted()
                    && contained(|| collection.collection_type())
                        .is_some_and(|kind| kind.is_ok_and(|kind| kind == CALENDAR))
            });
            let Some(collection) = live else {
                self.behind.remove(&uid);
                changed |= self.calendars.remove(&uid).is_some();
                view.calendars.remove(&uid);
                continue;
            };
            let shown = view.calendars.entry(uid.clone()).or_default();
            changed |= describe(&collection, shown) || !self.calendars.contains_key(&uid);
            self.behind.insert(uid.clone());
            match self.calendars.entry(uid) {
                Entry::Occupied(mut known) => known.get_mut().collection = collection,
                Entry::Vacant(new) => {
                    new.insert(Synced {
                        collection,
                        stoken: None,
                        items: BTreeMap::new(),
                        unseen: HashSet::new(),
                    });
                }
            }
        }
        self.stoken = stoken;
        Ok(changed)
    }

    /// Deleted collections count too: their keys are still theirs.
    fn admit(&self, collections: &[Collection]) -> Attempt<()> {
        let mut batch = Vec::new();
        for collection in collections {
            let fingerprint = collection
                .calculate_mac(pins::LABEL)
                .and_then(|mac| etebase::utils::to_base64(&mac))
                .map_err(|_| Failure::Other)?;
            batch.push((collection.uid().to_owned(), fingerprint));
        }
        self.pins.admit(&batch).map_err(|_| Failure::Other)
    }

    /// Reads the next changed events of a calendar.
    fn next_page(&mut self, uid: &str, view: &SharedView) -> Attempt<Page> {
        let Some(synced) = self.calendars.get(uid) else {
            return Ok(Page {
                changed: false,
                settled: false,
                done: true,
            });
        };
        let options = FetchOptions::new()
            .stoken(synced.stoken.as_deref())
            .limit(ITEMS_IN_A_PAGE);
        let list = self
            .account
            .collection_manager()
            .and_then(|manager| manager.item_manager(&synced.collection))
            .and_then(|manager| manager.list(Some(&options)));
        let list = match list {
            Err(error) if synced.stoken.is_some() && is_stale(&error) => None,
            list => Some(list.map_err(|error| self.failure(&error))?),
        };
        let mut view = lock(view);
        let (Some(synced), Some(shown)) =
            (self.calendars.get_mut(uid), view.calendars.get_mut(uid))
        else {
            return Err(Failure::Other);
        };
        let Some(list) = list else {
            // The server has forgotten that point, so everything is read again.
            synced.stoken = None;
            synced.unseen = synced.items.keys().cloned().collect();
            return Ok(Page {
                changed: false,
                settled: false,
                done: false,
            });
        };
        let next = list.stoken().map(str::to_owned);
        if !list.done() && (next.is_none() || next == synced.stoken) {
            return Err(Failure::Other);
        }
        let mut changed = false;
        let waiting = self.unconfirmed.len();
        for item in list.data() {
            synced.unseen.remove(item.uid());
            changed |= take_in(item, synced, shown);
            // The items of a change are saved together, so finding one is enough.
            self.unconfirmed.retain(|_, change| {
                let is_it = |sent: &Item| sent.uid() == item.uid() && sent.etag() == item.etag();
                !change.items.iter().any(is_it)
            });
        }
        if list.done() {
            for gone in std::mem::take(&mut synced.unseen) {
                synced.items.remove(&gone);
                changed |= shown.events.remove(&gone).is_some();
            }
        }
        if next.is_some() {
            synced.stoken = next;
        }
        Ok(Page {
            changed,
            settled: self.unconfirmed.len() < waiting,
            done: list.done(),
        })
    }

    /// The error for a calendar or an event that is not here. Right after signing in it may only
    /// not have been read yet.
    fn absent(&self, calendar: &str) -> CoreError {
        if self.stoken.is_none() || self.behind.contains(calendar) {
            CoreError::ServerUnreachable {
                detail: "the calendars were not read yet".to_owned(),
            }
        } else {
            CoreError::NotFound
        }
    }

    fn items_of(&self, calendar: &str) -> Result<ItemManager> {
        let synced = self.calendars.get(calendar).ok_or(CoreError::NotFound)?;
        self.account
            .collection_manager()
            .and_then(|manager| manager.item_manager(&synced.collection))
            .map_err(|_| internal("the calendar cannot be opened"))
    }

    fn new_item(&self, calendar: &str, content: &str) -> Result<Item> {
        let cannot = |_| internal("the event cannot be encrypted");
        let mut meta = ItemMetadata::new();
        let mut item = self
            .items_of(calendar)?
            .create(&meta, content.as_bytes())
            .map_err(cannot)?;
        // As the web app does. Other clients expect a name.
        meta.set_name(Some(item.uid()));
        meta.set_mtime(Some(now()));
        item.set_meta(&meta).map_err(cannot)?;
        Ok(item)
    }

    /// The item the editor read, with its content. `None` if it has changed since. The change is
    /// made to this one and never to a fresh copy from the server, which would hide a conflict.
    fn item_at(&self, calendar: &str, uid: &str, revision: &str) -> Result<Option<(Item, String)>> {
        let synced = self.calendars.get(calendar);
        let item = synced.and_then(|synced| synced.items.get(uid));
        let item = item.ok_or_else(|| self.absent(calendar))?;
        if item.etag() != revision {
            return Ok(None);
        }
        let content = contained(|| item.content().ok())
            .flatten()
            .and_then(|content| String::from_utf8(content).ok())
            .ok_or_else(|| internal("the event cannot be read"))?;
        Ok(Some((item.clone(), content)))
    }

    /// The server takes all items or none, and only if each is still at the revision it is based
    /// on. An error means that nothing was sent or taken.
    fn send(&self, change: &Change) -> Attempt<Sent> {
        let manager = self
            .items_of(&change.calendar)
            .map_err(|_| Failure::Other)?;
        let Err(error) = manager.transaction(change.items.iter(), None) else {
            return Ok(Sent::Saved);
        };
        if self.session.last_was_unanswered() {
            return Ok(Sent::Unanswered);
        }
        match (self.failure(&error), error) {
            (Failure::SessionEnded, _) => Err(Failure::SessionEnded),
            (_, SdkError::Conflict(_)) => Ok(Sent::Conflict),
            (Failure::Offline, _) => Err(Failure::Offline),
            (Failure::Other, _) => Ok(Sent::Refused),
        }
    }

    /// Finds out what became of a change without an answer.
    fn find(&self, change: &Change) -> Attempt<Found> {
        let manager = self
            .items_of(&change.calendar)
            .map_err(|_| Failure::Other)?;
        let mut untouched = true;
        for (item, base) in change.items.iter().zip(&change.bases) {
            let current = match manager.fetch(item.uid(), None) {
                Err(SdkError::NotFound(_)) if base.is_none() => continue,
                current => current.map_err(|error| self.failure(&error))?,
            };
            if current.etag() == item.etag() {
                return Ok(Found::Saved);
            }
            if Some(current.etag()) == base.as_deref() {
                continue;
            }
            untouched = false;
            // It may have been saved and then changed again.
            let revisions = manager
                .item_revisions(&current, None)
                .map_err(|error| self.failure(&error))?;
            if revisions.data().iter().any(|old| old.etag() == item.etag()) {
                return Ok(Found::Saved);
            }
        }
        Ok(if untouched {
            Found::NotSaved
        } else {
            Found::Overtaken
        })
    }

    fn failure(&self, error: &SdkError) -> Failure {
        if self.session.has_ended() {
            return Failure::SessionEnded;
        }
        match error {
            SdkError::Connection(_) | SdkError::TemporaryServerError(_) => Failure::Offline,
            _ => Failure::Other,
        }
    }
}

/// Keeps an item as the server has it. Says whether that changes what is shown.
fn take_in(item: &Item, synced: &mut Synced, shown: &mut CalendarView) -> bool {
    let uid = item.uid();
    if item.is_deleted() {
        synced.items.remove(uid);
        return shown.events.remove(uid).is_some();
    }
    synced.items.insert(uid.to_owned(), item.clone());
    // An item that cannot be read must not hide the others.
    let content = contained(|| item.content().ok()).flatten();
    let event = content.and_then(|content| Event::read(&String::from_utf8_lossy(&content)));
    let Some(event) = event else {
        return shown.events.remove(uid).is_some();
    };
    let stored = StoredEvent {
        revision: item.etag().to_owned(),
        event,
    };
    shown.events.insert(uid.to_owned(), stored);
    true
}

fn set_content(item: &mut Item, content: &str) -> Result<()> {
    item.set_content(content.as_bytes())
        .map_err(|_| internal("the event cannot be encrypted"))
}

fn count(unconfirmed: &BTreeMap<String, Change>) -> i32 {
    i32::try_from(unconfirmed.len()).unwrap_or(i32::MAX)
}

fn refused_by_server() -> SaveResult {
    SaveResult::Refused {
        reason: RefusalReason::Server,
        detail: "the server refused the change".to_owned(),
    }
}

/// Runs an edit with the time, this device's zone and an ID for a new event.
fn with_stamp<T>(edit: impl FnOnce(&Stamp) -> T) -> T {
    let mut bytes = etebase::utils::randombytes(16);
    // A random UUID has these bits fixed.
    bytes[6] = (bytes[6] & 0x0f) | 0x40;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    let hex: String = bytes.iter().map(|byte| format!("{byte:02x}")).collect();
    let uid = [
        &hex[..8],
        &hex[8..12],
        &hex[12..16],
        &hex[16..20],
        &hex[20..],
    ]
    .join("-");
    edit(&Stamp {
        uid: &uid,
        now: now(),
        host: &TimeZone::system(),
    })
}

/// As an instant.
fn now() -> i64 {
    let now = SystemTime::now().duration_since(SystemTime::UNIX_EPOCH);
    now.map_or(0, |now| i64::try_from(now.as_millis()).unwrap_or(0))
}

/// The SDK passes the server's code on only as part of a text.
fn is_stale(error: &SdkError) -> bool {
    matches!(error, SdkError::Http(text) if text.contains("Code: 'bad_stoken'"))
}

/// Says whether something in the calendar list changed.
fn describe(collection: &Collection, shown: &mut CalendarView) -> bool {
    let meta = contained(|| collection.meta().ok()).flatten();
    let text = |value: Option<&str>| value.unwrap_or_default().to_owned();
    let name = text(meta.as_ref().and_then(|meta| meta.name()));
    let color = text(meta.as_ref().and_then(|meta| meta.color()));
    // The web app writes the birthdays anew and would overwrite a change.
    let can_write = collection.access_level() != CollectionAccessLevel::ReadOnly
        && !holds_birthdays(collection);
    let same = shown.name == name && shown.color == color && shown.can_write == can_write;
    shown.name = name;
    shown.color = color;
    shown.can_write = can_write;
    !same
}

fn holds_birthdays(collection: &Collection) -> bool {
    let content = contained(|| collection.content().ok()).flatten();
    content.is_some_and(|content| String::from_utf8_lossy(&content).contains(BIRTHDAYS))
}

fn internal(detail: &str) -> CoreError {
    CoreError::Internal {
        detail: detail.to_owned(),
    }
}

#[cfg(test)]
mod tests {
    use std::sync::{mpsc, Mutex};

    use serde::Serialize;
    use serde_bytes::ByteBuf;

    use super::*;
    use crate::admission::tests::{json, proof, summary, whoami};
    use crate::sign_in::tests::{challenge, encoded, login, Reply, PASSWORD, SALT};
    use crate::transport::script::Script;

    #[derive(Serialize)]
    #[serde(rename_all = "camelCase")]
    struct Listed {
        data: Vec<ListedCollection>,
        done: bool,
        stoken: &'static str,
        removed_memberships: Option<Vec<()>>,
    }

    #[derive(Serialize)]
    #[serde(rename_all = "camelCase")]
    struct ListedCollection {
        item: ListedItem,
        access_level: u32,
        collection_key: ByteBuf,
        collection_type: ByteBuf,
        stoken: &'static str,
    }

    #[derive(Serialize)]
    #[serde(rename_all = "camelCase")]
    struct ListedItem {
        uid: &'static str,
        version: u8,
        encryption_key: Option<ByteBuf>,
        content: Revision,
        etag: &'static str,
    }

    #[derive(Serialize)]
    struct Revision {
        uid: &'static str,
        meta: ByteBuf,
        deleted: bool,
        chunks: Vec<()>,
    }

    fn list(data: Vec<ListedCollection>) -> Reply {
        encoded(
            200,
            &Listed {
                data,
                done: true,
                stoken: "listed",
                removed_memberships: None,
            },
        )
    }

    /// Everything that is encrypted is too short, on which the SDK panics.
    fn cut_short() -> ListedCollection {
        let short = || ByteBuf::from([1; 5]);
        ListedCollection {
            item: ListedItem {
                uid: "AAAAAAAAAAAAAAAAAAAAAAAA",
                version: 1,
                encryption_key: None,
                content: Revision {
                    uid: "BBBBBBBBBBBBBBBBBBBBBBBB",
                    meta: short(),
                    deleted: false,
                    chunks: Vec::new(),
                },
                etag: "BBBBBBBBBBBBBBBBBBBBBBBB",
            },
            access_level: 1,
            collection_key: short(),
            collection_type: short(),
            stoken: "one",
        }
    }

    #[derive(Default)]
    struct Store(Mutex<Option<Vec<u8>>>);

    impl Store {
        fn admission(&self) -> Option<Admission> {
            let secret = lock(&self.0).clone().unwrap();
            let signed_in = SignedIn::from_secret(&secret, &Hosted::default());
            signed_in.unwrap().admission
        }
    }

    impl SecretStore for Store {
        fn load(&self) -> std::result::Result<Option<Vec<u8>>, SecretStoreError> {
            Ok(lock(&self.0).clone())
        }

        fn save(&self, secret: Vec<u8>) -> std::result::Result<(), SecretStoreError> {
            *lock(&self.0) = Some(secret);
            Ok(())
        }

        fn delete(&self) -> std::result::Result<(), SecretStoreError> {
            *lock(&self.0) = None;
            Ok(())
        }
    }

    fn account(http: &Rc<Script>, store: &Arc<Store>) -> RealAccount {
        // Nothing is written there, because no list has a key to keep.
        let folder = std::env::temp_dir().join("silentsuite-core-account");
        let (changes, _) = mpsc::channel();
        let (hosted, view) = (Hosted::default(), SharedView::default());
        RealAccount::new(http.clone(), folder, hosted, store.clone(), view, changes).unwrap()
    }

    fn signed_in(lists: impl IntoIterator<Item = Reply>) -> RealAccount {
        let http = Script::new([challenge(&SALT), login()].into_iter().chain(lists));
        let mut account = account(&http, &Arc::default());
        let server = ServerChoice::SelfHosted {
            url: "https://sync.example.com".to_owned(),
        };
        let step = account.sign_in(&server, "ada", PASSWORD.clone(), false);
        assert_eq!(step, Ok(SignInStep::Done));
        account
    }

    fn phase(account: &RealAccount) -> SyncPhase {
        lock(&account.view).sync.phase
    }

    /// An event that waits for an answer.
    fn add_waiting(account: &mut RealAccount) {
        let waiting = Change {
            calendar: "calendar".to_owned(),
            items: Vec::new(),
            bases: Vec::new(),
            shown: UnconfirmedSave {
                save_id: "save-1".to_owned(),
                title: "Waiting".to_owned(),
                draft: None,
                occurrence_id: None,
                scope: EditScope::AllOccurrences,
            },
        };
        let open = account.open.as_mut().unwrap();
        open.unconfirmed.insert("save-1".to_owned(), waiting);
    }

    #[test]
    fn a_damaged_list_of_calendars_fails_only_this_sync() {
        let mut account = signed_in([list(vec![cut_short()]), list(Vec::new())]);
        add_waiting(&mut account);
        account.step();
        assert_eq!(phase(&account), SyncPhase::Failed);
        let session = lock(&account.view).session.clone();
        assert!(matches!(session, SessionState::SignedIn { .. }));
        assert!(account.due().unwrap() > Instant::now());

        account.step();
        account.step();
        assert_eq!(phase(&account), SyncPhase::Idle);
        assert_eq!(account.open.as_ref().unwrap().unconfirmed.len(), 1);
    }

    #[test]
    fn what_was_not_read_yet_is_not_called_missing() {
        let mut account = signed_in([list(Vec::new())]);
        let delete = |account: &mut RealAccount| {
            account.delete_event("calendar/event", "revision", EditScope::AllOccurrences)
        };
        assert!(matches!(
            delete(&mut account),
            Err(CoreError::ServerUnreachable { .. })
        ));
        account.step();
        assert_eq!(delete(&mut account), Err(CoreError::NotFound));
    }

    /// Signs in on the hosted service, whose last answers are `answers`.
    fn hosted(
        answers: impl IntoIterator<Item = Reply>,
        store: &Arc<Store>,
    ) -> (RealAccount, Result<SignInStep>, Rc<Script>) {
        let http = Script::new([challenge(&SALT), login()].into_iter().chain(answers));
        let mut account = account(&http, store);
        let step = account.sign_in(&ServerChoice::Hosted, "ada", PASSWORD.clone(), true);
        (account, step, http)
    }

    /// `None` without a session.
    fn access(account: &RealAccount) -> Option<AccountAccess> {
        match lock(&account.view).session {
            SessionState::SignedIn { access, .. } => Some(access),
            _ => None,
        }
    }

    fn six_hours_later(account: &mut RealAccount) {
        let open = account.open.as_mut().unwrap();
        open.next_check.as_mut().unwrap().since -= CHECK_PAUSE;
        assert!(account.due().unwrap() <= Instant::now());
        account.step();
    }

    #[test]
    fn a_hosted_account_changes_nothing_before_it_is_confirmed() {
        let store = Arc::default();
        let answers = [
            [whoami(), proof(), json(503, "")],
            [whoami(), proof(), summary(false)],
        ];
        let (mut account, step, http) = hosted(answers.into_iter().flatten(), &store);
        assert_eq!(step, Ok(SignInStep::Done));
        assert_eq!(access(&account), Some(AccountAccess::Unconfirmed));
        let deleted = account.delete_event("a/b", "revision", EditScope::AllOccurrences);
        assert_eq!(deleted, Err(CoreError::AccessUnconfirmed));
        assert_eq!(store.admission(), None);

        account.sync_now().unwrap();
        account.step();
        assert_eq!(access(&account), Some(AccountAccess::ReadWrite));
        assert!(store.admission().is_some());
        assert_eq!(http.paths().len(), 8);
        // Now that it is confirmed, the next one is only a sync.
        account.sync_now().unwrap();
        let check = account.open.as_ref().unwrap().next_check.as_ref();
        assert!(check.unwrap().left() > CHECK_PAUSE / 2);
    }

    #[test]
    fn a_hosted_account_is_checked_every_six_hours() {
        let store = Arc::default();
        let answers = [
            [whoami(), proof(), summary(false)],
            [whoami(), proof(), summary(true)],
            [whoami(), proof(), json(503, "")],
            [whoami(), proof(), json(404, "")],
        ];
        let (mut account, _, _) = hosted(answers.into_iter().flatten(), &store);
        assert_eq!(access(&account), Some(AccountAccess::ReadWrite));
        six_hours_later(&mut account);
        assert_eq!(access(&account), Some(AccountAccess::ReadOnly));
        six_hours_later(&mut account);
        assert_eq!(access(&account), Some(AccountAccess::ReadOnly));

        add_waiting(&mut account);
        six_hours_later(&mut account);
        let session = lock(&account.view).session.clone();
        assert!(matches!(session, SessionState::Ended { hosted: true, .. }));
        assert_eq!(account.due(), None);
        assert_eq!(account.open.as_ref().unwrap().unconfirmed.len(), 1);
        // The old answer does not count any more at the next start.
        assert_eq!(store.admission(), None);
    }

    #[test]
    fn a_hosted_account_without_access_is_not_signed_in() {
        let store = Arc::default();
        let answers = [whoami(), proof(), json(404, ""), json(200, "")];
        let (account, step, http) = hosted(answers, &store);
        assert_eq!(step, Err(CoreError::NoHostedAccess));
        assert_eq!(lock(&account.view).session, SessionState::SignedOut);
        assert_eq!(*lock(&store.0), None);
        let last = http.paths().pop();
        assert_eq!(last.unwrap(), "/api/v1/authentication/logout/");
    }

    #[test]
    fn only_an_account_that_was_admitted_goes_on_without_billing() {
        let store = Arc::default();
        let start = |answers: [Reply; 3]| {
            let mut account = account(&Script::new(answers), &store);
            account.load();
            assert_eq!(access(&account), Some(AccountAccess::Unconfirmed));
            account.step();
            access(&account)
        };
        let _ = hosted([whoami(), proof(), summary(false)], &store);
        let without_billing = || [whoami(), proof(), json(503, "")];
        assert_eq!(start(without_billing()), Some(AccountAccess::ReadWrite));
        assert_eq!(start([whoami(), proof(), json(404, "")]), None);
        assert_eq!(start(without_billing()), Some(AccountAccess::Unconfirmed));
    }
}

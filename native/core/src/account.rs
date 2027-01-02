//! The signed-in account: its session, and what the core reads from the server and changes there.
//!
//! It works in small steps on the core's thread, so that something the user does does not wait for a
//! whole sync. A step is one answer from the server, or one check of a hosted account, which takes a
//! few short requests.

use std::borrow::Cow;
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
use crate::copy::LocalCopy;
use crate::days::{check, invalid};
use crate::event::edit::{self, Edited, Stamp};
use crate::event::Event;
use crate::files;
use crate::kind::Kind;
use crate::pins::{self, Pins};
use crate::queue::{Change, Queue};
use crate::reminders::Looks;
use crate::server::{Hosted, Server};
use crate::sign_in::{SignIn, SignedIn};
use crate::store::{self, Contents, StoredCollection, Writer};
use crate::transport::{Http, Session, Tokens};
use crate::types::*;
use crate::view::{read_id, CollectionView, SharedView, StoredItem, View};
use crate::wipe::Wipes;
use crate::{contained, lock, Result, SecretStore, ACCOUNT_CHANGES};

mod birthday_calendar;
mod changes;
pub(crate) mod connections;
mod details;
mod device;
mod export;
mod importing;
mod list_edit;
mod note_links;
mod plan;
mod planning;
mod reminders;
mod replica;
mod security;
mod settings;
mod sharing;
mod welcome;

use changes::unseal;

/// The type in the content of a calendar that the web app fills with the birthdays of the contacts.
const BIRTHDAYS: &str = "silentsuite.birthdays";
/// How often the server is asked for changes, as in the web app.
const PAUSE: Duration = Duration::from_secs(30);
/// How often Billing is asked about an account it has admitted, as in the web app.
const CHECK_PAUSE: Duration = Duration::from_secs(6 * 60 * 60);
/// And how soon again after no answer.
const SHORT_CHECK_PAUSE: Duration = Duration::from_secs(60);
/// How long the last answer of Billing counts, as in the web app. After that nothing is shown until
/// the sync server has said again who is signed in.
const CONFIRMED_FOR_MS: i64 = 7 * 24 * 60 * 60 * 1000;
const ITEMS_IN_A_PAGE: usize = 200;
const MOST_COLLECTION_PAGES: usize = 1000;

pub(crate) struct RealAccount {
    http: Rc<dyn Http>,
    data_folder: PathBuf,
    wipes: Wipes,
    hosted: Hosted,
    secrets: Arc<dyn SecretStore>,
    /// Whether something may be in `secrets`.
    stored: bool,
    view: SharedView,
    changes: Sender<CoreChange>,
    signing_in: SignIn,
    billing_wait: Rc<Cell<Option<NextCheck>>>,
    /// What the user chose for the sign-in under way.
    remember: bool,
    /// Whether the app has asked for reminders in this run. Nobody looks for them before.
    gives_reminders: bool,
    open: Option<Open>,
}

struct Open {
    ended_at_ms: Option<i64>,
    birthday_watch: birthday_calendar::Watch,
    enrollment: Option<security::Enrollment>,
    pending_invite: Option<sharing::PendingInvite>,
    inbox: BTreeMap<String, sharing::ReviewedInvitation>,
    // Best effort, scoped to this session. A history failure must never
    // change the result of an already accepted item save.
    label_uses: Vec<(Kind, Vec<String>, i64)>,
    import: Option<crate::import::Plan>,
    account: etebase::Account,
    /// The server and the public key of the account's identity.
    owner: (String, Vec<u8>),
    session: Rc<Session>,
    kept: Rc<Kept>,
    /// What the account may do, as far as known.
    access: AccountAccess,
    /// Whether the sync server has said in this run, and the last time it was asked, who is signed in.
    is_proven: bool,
    /// When to ask the hosted service again. `None` for a self-hosted server.
    next_check: Option<NextCheck>,
    /// The last pause a server asked for. It also holds for the next sign-in.
    billing_wait: Rc<Cell<Option<NextCheck>>>,
    device: BTreeMap<String, String>,
    pins: Pins,
    copy: LocalCopy,
    looks: Looks,
    /// Whether there is something to look through for reminders: from this device, or because the
    /// first round is over.
    is_read: bool,
    /// How far the list of collections was read.
    stoken: Option<String>,
    /// Calendars, task lists and address books.
    collections: BTreeMap<String, Synced>,
    round: Option<Round>,
    downloads: Vec<connections::Download>,
    replicas: replica::Watch,
    next_connections: Option<Instant>,
    /// Changes the server has not confirmed or not taken.
    queue: Queue,
    /// By the item and the revision a waiting change had made of it: the revision the server gave it.
    /// An editor that was open meanwhile can still save.
    accepted: BTreeMap<(String, String), String>,
    /// Whether the server answered the last time. Without it nobody waits for a request.
    is_connected: bool,
    /// Whether the server has listed the collections in this run. Nothing is sent before.
    is_listed: bool,
    /// Something was changed during the round, so the next one comes right after it.
    has_new: bool,
    /// When to go on. `None` after the session has ended.
    due: Option<Instant>,
}

/// What the secret store gets of the session, as it is now.
struct Kept {
    signed_in: RefCell<SignedIn>,
    secrets: Arc<dyn SecretStore>,
    /// Whether the user wants that, and the sign-in is done.
    is_wanted: Cell<bool>,
    /// Whether the last save worked.
    is_saved: Cell<bool>,
    /// Whether what is stored is this session, maybe before it was renewed, and not an older one.
    is_this: Cell<bool>,
    wipes: Wipes,
}

impl Kept {
    fn save(&self) {
        if self.is_wanted.get() {
            let saved = self.secrets.save(self.signed_in.borrow().to_secret());
            self.is_saved.set(saved.is_ok());
            self.is_this.set(self.is_this.get() || saved.is_ok());
            if saved.is_ok() {
                // The session of an earlier sign-out is gone now, if it was still there.
                self.wipes.go_on(true);
            }
        }
    }

    /// Stored each time, because the answer only counts for some days.
    fn set_admission(&self, admission: Option<Admission>) {
        let mut signed_in = self.signed_in.borrow_mut();
        let before = std::mem::replace(&mut signed_in.admission, admission);
        signed_in.admitted_at = admission.map(|_| now());
        drop(signed_in);
        let was_saved = self.is_saved.get();
        self.save();
        if before == admission && was_saved {
            // What is stored still opens. Only its date is older.
            self.is_saved.set(true);
        }
        // An account that lost its access must not get in with the old answer.
        if admission.is_none() && self.is_wanted.get() && !self.is_saved.get() {
            let _ = self.secrets.delete();
        }
    }
}

/// A store whose panics count as failures, so that they end neither the core's thread nor what it
/// was doing.
struct Contained(Arc<dyn SecretStore>);

impl SecretStore for Contained {
    fn load(&self) -> std::result::Result<Option<Vec<u8>>, SecretStoreError> {
        contained(|| self.0.load()).unwrap_or(Err(SecretStoreError::Failed))
    }

    fn save(&self, secret: Vec<u8>) -> std::result::Result<(), SecretStoreError> {
        contained(|| self.0.save(secret)).unwrap_or(Err(SecretStoreError::Failed))
    }

    fn delete(&self) -> std::result::Result<(), SecretStoreError> {
        contained(|| self.0.delete()).unwrap_or(Err(SecretStoreError::Failed))
    }
}

/// By the clock, which goes on while the device sleeps.
#[derive(Clone, Copy)]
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

/// A collection as the server has it.
struct Synced {
    collection: Collection,
    /// How far its items were read.
    stoken: Option<String>,
    items: BTreeMap<String, Item>,
    /// An unreadable item disappears from the view but must still count in exports.
    unreadable: HashSet<String>,
    /// While everything is read again: what was here before and has not come again.
    unseen: HashSet<String>,
}

/// One sync, after the list of collections was read.
struct Round {
    /// The changes to send, the oldest last.
    changes: Vec<u32>,
    /// The collections to read.
    left: Vec<String>,
    /// A collection could not be read. The others go on.
    failed: bool,
}

enum Failure {
    /// The server cannot be reached.
    Offline,
    SessionEnded,
    Other,
}

struct Page {
    /// Of which kind something has changed.
    changed: Option<Kind>,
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
            wipes: Wipes::new(data_folder.join("offline")),
            data_folder,
            hosted,
            secrets: Arc::new(Contained(secrets)),
            stored: false,
            view,
            changes,
            billing_wait: Rc::default(),
            remember: false,
            gives_reminders: false,
            open: None,
        })
    }

    /// Goes on with the session from the last time, if there is one. The app opens with what is on
    /// this device and does not wait for the server.
    pub(crate) fn load(&mut self) {
        let is_signed_out = self.wipes.wants_secret_deleted();
        let secret = if is_signed_out {
            self.secrets.delete().map(|()| None)
        } else {
            self.secrets.load()
        };
        self.wipes.go_on(is_signed_out && secret.is_ok());
        self.stored = secret != Ok(None);
        let signed_in = secret.ok().flatten();
        let signed_in = signed_in.and_then(|secret| {
            contained(|| SignedIn::from_secret(&secret, &self.hosted)).flatten()
        });
        let open = signed_in.and_then(|signed_in| contained(|| self.prepare(signed_in))?.ok());
        if let Some(open) = open {
            open.kept.is_wanted.set(true);
            open.kept.is_saved.set(true);
            open.kept.is_this.set(true);
            self.enter(open, true);
        } else {
            lock(&self.view).session = SessionState::SignedOut;
        }
        self.tell(ACCOUNT_CHANGES);
    }

    pub(crate) fn create_account(
        &mut self,
        url: String,
        email: &str,
        password: &str,
        remember: bool,
    ) -> Result<Registration> {
        if lock(&self.view).session != SessionState::SignedOut || self.stored {
            return Err(CoreError::AccessUnconfirmed);
        }
        let server = Server::choose(&ServerChoice::SelfHosted { url }, &self.hosted)?;
        let host = server
            .url
            .host_str()
            .unwrap_or_default()
            .trim_end_matches('.');
        if server.hosted || host == "silentsuite.io" || host.ends_with(".silentsuite.io") {
            return Err(invalid("use the web app for hosted registration"));
        }
        // Match the web form and the server's canonical username in the reply.
        let email = email.trim().to_ascii_lowercase();
        let valid = email.split_once('@').is_some_and(|(local, domain)| {
            !local.is_empty()
                && !domain.contains('@')
                && domain.contains('.')
                && !domain.split('.').any(str::is_empty)
        });
        if !valid || !email.bytes().all(|b| b.is_ascii_graphic()) {
            return Err(invalid("check the email address"));
        }
        if password.encode_utf16().count() < 8
            || !password.bytes().any(|b| b.is_ascii_uppercase())
            || !password.bytes().any(|b| b.is_ascii_lowercase())
            || !password.bytes().any(|b| b.is_ascii_digit())
        {
            return Err(invalid("check the password requirements"));
        }
        // Creating another account must not strand an older account's drafts.
        for file in self.wipes.store_files() {
            let count = store::count_changes(&file).unwrap_or(1);
            if count > 0 {
                return Err(CoreError::WaitingChanges {
                    count: i32::try_from(count).unwrap_or(i32::MAX),
                });
            }
        }
        self.remember = remember;
        let result = self.signing_in.register(server, &email, password);
        if result == Registration::SignedIn && self.open().is_err() {
            return Ok(Registration::SignInRequired);
        }
        Ok(result)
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
        let mut open = self.prepare(signed_in)?;
        if let Some(count) = self.changes_of_another(&open) {
            open.session.log_out();
            return Err(CoreError::WaitingChanges { count });
        }
        if open.next_check.is_some() {
            let checked = open.check_access(&*self.http, &self.hosted.billing);
            if checked.is_err() {
                open.session.log_out();
            }
            checked?;
        }
        // It has just answered the sign-in.
        open.is_proven = true;
        if self.remember {
            // First the session that an earlier sign-out left, and then the new one. A crash in
            // between costs one more sign-in. The other order could bring back the old account.
            let is_gone = self.wipes.wants_secret_deleted() && self.secrets.delete().is_ok();
            self.wipes.go_on(is_gone);
            self.stored = true;
            open.kept.is_wanted.set(true);
            open.kept.save();
        } else {
            self.stored = self.secrets.delete().is_err();
            self.wipes.go_on(!self.stored);
        }
        let before = self.enter(open, false);
        let own = self.open.as_ref().map(|open| open.copy.file());
        let others = self.wipes.store_files().into_iter();
        // No changes wait in them, and nothing here opens them any more.
        others
            .filter(|file| Some(file.as_path()) != own)
            .for_each(|file| Wipes::delete(&file));
        self.tell(ACCOUNT_CHANGES);
        // The server still accepts the old session of an account that lost its access.
        if let Some(before) = before.filter(|session| !session.has_ended()) {
            before.log_out();
        }
        Ok(())
    }

    fn prepare(&self, signed_in: SignedIn) -> Result<Open> {
        let kept = Rc::new(Kept {
            signed_in: RefCell::new(signed_in),
            secrets: self.secrets.clone(),
            is_wanted: Cell::new(false),
            is_saved: Cell::new(false),
            is_this: Cell::new(false),
            wipes: self.wipes.clone(),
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
        let folder = self.data_folder.join("offline");
        let file = files::account_file(&folder, &server.url, identity.pubkey());
        let hosted = server.hosted;
        Ok(Open {
            ended_at_ms: None,
            birthday_watch: Default::default(),
            enrollment: None,
            pending_invite: None,
            inbox: BTreeMap::new(),
            label_uses: Vec::new(),
            import: None,
            account,
            owner,
            session,
            kept: kept.clone(),
            access: match signed_in.admission {
                Some(admission) => access_of(admission),
                None if hosted => AccountAccess::Unconfirmed,
                None => AccountAccess::ReadWrite,
            },
            is_proven: false,
            next_check: hosted.then(NextCheck::now),
            billing_wait: self.billing_wait.clone(),
            device: BTreeMap::new(),
            pins,
            copy: LocalCopy::none(file.with_extension(store::EXTENSION)),
            looks: Looks::default(),
            is_read: false,
            stoken: None,
            collections: BTreeMap::new(),
            round: None,
            downloads: Vec::new(),
            replicas: Default::default(),
            next_connections: None,
            queue: Queue::default(),
            accepted: BTreeMap::new(),
            is_connected: false,
            is_listed: false,
            has_new: false,
            due: Some(Instant::now()),
        })
    }

    /// How many changes another account has left here.
    fn changes_of_another(&self, open: &Open) -> Option<i32> {
        let before = self.open.as_ref();
        let mut left = before
            .filter(|before| before.owner != open.owner)
            .map_or(0, Open::count_changes);
        for file in self.wipes.store_files() {
            let is_open = before.is_some_and(|before| before.copy.file() == file);
            if !is_open && open.copy.file() != file {
                // If that cannot be said, some may be in there.
                left += store::count_changes(&file).unwrap_or(1);
            }
        }
        (left > 0).then(|| i32::try_from(left).unwrap_or(i32::MAX))
    }

    /// Shows what is on this device of the account. Returns the session it replaces.
    fn enter(&mut self, mut open: Open, is_start: bool) -> Option<Rc<Session>> {
        let before = self.open.take();
        let replaced = before.as_ref().map(|before| before.session.clone());
        // After the session ended, the user signs in again and goes on. The file is closed here.
        let (mut queue, mut looks) = (None, None);
        if let Some(before) = before.filter(|before| before.owner == open.owner) {
            queue = Some(before.queue);
            open.accepted = before.accepted;
            open.device = before.device;
            looks = Some(before.looks);
            open.copy.take_over(&before.copy);
        }
        let signed_in = open.kept.signed_in.borrow();
        let server = &signed_in.server;
        let mut view = View::of(SessionState::SignedIn {
            username: signed_in.username.clone(),
            server_url: server.url.as_str().trim_end_matches('/').to_owned(),
            hosted: server.hosted,
            access: open.access,
            remembered: false,
        });
        drop(signed_in);
        view.is_from_disk = is_start;
        view.sync.phase = SyncPhase::Syncing;
        let contents = open.copy.open(open.kept.is_saved.get());
        // The end of the session has deleted what was stored.
        open.looks = looks.unwrap_or_else(|| Looks::from(contents.looked));
        open.restore_changes(queue, &contents.changes);
        open.restore(contents, &mut view);
        open.show_state(&mut view);
        // In one step with the rest: an entry that is missing for a moment counts as saved.
        show(&open.queue, &mut view);
        *lock(&self.view) = view;
        self.open = Some(open);
        self.open_settings();
        replaced
    }

    /// A renewal can be the first time the key store accepts the session.
    /// Persist earlier edits before the worker advertises the saved session.
    pub(crate) fn remember_queue(&mut self) {
        let Some(open) = self.open.as_mut() else {
            return;
        };
        if open.due.is_some() && open.kept.is_saved.get() && open.copy.remember_queue() {
            open.store_queue("", &[]);
            self.show_waiting();
        }
    }

    /// Of what can change in the middle of anything.
    pub(crate) fn show_state(&self) {
        let Some(open) = &self.open else {
            return;
        };
        let mut view = lock(&self.view);
        let notices = (view.trial, view.ended);
        let before = (view.session.clone(), view.sync.copy_state, view.is_locked);
        open.show_state(&mut view);
        let (session, copy_state, is_locked) = &before;
        if *is_locked != view.is_locked || *session != view.session {
            // What can be changed is shown with each task and contact.
            self.tell(ACCOUNT_CHANGES);
        }
        if *copy_state != view.sync.copy_state || notices != (view.trial, view.ended) {
            self.tell(&[CoreChange::Sync]);
        }
    }

    /// Asks the hosted service again. The user can go on reading if the account may no longer be
    /// used, and learns why at the next sign-in.
    fn check_access(&mut self) {
        let Some(open) = &mut self.open else {
            return;
        };
        let checked = contained(|| open.check_access(&*self.http, &self.hosted.billing));
        let checked = checked.unwrap_or_else(|| {
            open.next_check = Some(NextCheck::after(SHORT_CHECK_PAUSE));
            Ok(())
        });
        if checked.is_err() {
            self.stop(&Failure::SessionEnded);
        }
        self.show_state();
    }

    /// Only the key pins stay on this device. The user must not believe to be signed out while a
    /// session that still works is stored.
    ///
    /// The markers of [`Wipes`] make the next start go on with what a crash leaves.
    pub(crate) fn sign_out(&mut self, discard_waiting_changes: bool) -> Result<()> {
        if let Some(open) = &self.open {
            let left = open.count_changes();
            if left > 0 && !discard_waiting_changes {
                return Err(CoreError::WaitingChanges {
                    count: i32::try_from(left).unwrap_or(i32::MAX),
                });
            }
        }
        self.signing_in.cancel();
        let Some(open) = &self.open else {
            if discard_waiting_changes {
                let files = self.wipes.store_files();
                files.iter().for_each(|file| Wipes::delete(file));
            }
            return Ok(());
        };
        let mut logged_out = false;
        Wipes::begin(open.copy.file());
        if self.stored {
            self.stored = self.secrets.delete().is_err();
            if self.stored {
                // The server can end this session, but not an older one that may be stored.
                logged_out = open.kept.is_this.get() && open.session.log_out();
                if !logged_out {
                    Wipes::cancel(open.copy.file());
                    return Err(CoreError::SessionStillStored);
                }
            }
        }
        // This closes the file.
        let session = self.open.take().map(|open| open.session);
        *lock(&self.view) = View::default();
        self.wipes.go_on(!self.stored);
        self.tell(ACCOUNT_CHANGES);
        // Last, because the server may take long to answer or not be there.
        if let Some(session) = session.filter(|_| !logged_out) {
            session.log_out();
        }
        Ok(())
    }

    fn opened(&self) -> Result<&Open> {
        self.open.as_ref().ok_or(CoreError::NotSignedIn)
    }

    pub(crate) fn kept_changes(&self, session: &SessionState) -> Result<Option<KeptChanges>> {
        let view = lock(&self.view);
        if view.is_locked
            || !matches!(session, SessionState::Ended { .. })
            || view.session != *session
        {
            return Err(CoreError::AccessUnconfirmed);
        }
        let open = self.opened()?;
        if open.copy.is_unread() || open.queue.has_unreadable() {
            return Err(CoreError::AccessUnconfirmed);
        }
        let ended_at_ms = open.ended_at_ms.ok_or(CoreError::NotSignedIn)?;
        let stored = open.queue.shown().filter(|change| change.is_stored);
        Ok((!open.queue.is_empty()).then(|| KeptChanges {
            count: i32::try_from(open.queue.count()).unwrap_or(i32::MAX),
            stored_count: i32::try_from(stored.count()).unwrap_or(i32::MAX),
            ended_at_ms,
        }))
    }

    pub(crate) fn delete_kept_changes(
        &mut self,
        session: &SessionState,
        review: &KeptChanges,
    ) -> Result<()> {
        // An ended session accepts no new edits. A discard reduces the count.
        if self.kept_changes(session)?.as_ref() != Some(review) {
            return Err(CoreError::AccessUnconfirmed);
        }
        let open = self.open.as_mut().ok_or(CoreError::NotSignedIn)?;
        // Commit first so a failed deletion leaves the in-memory drafts available.
        if open.copy.has_store() {
            let remove = |db: &Writer| {
                for id in open.queue.known_ids() {
                    db.remove_change(id)?;
                }
                // Refuse to close and unlink a file containing an unknown entry.
                db.require_empty_queue()
            };
            if !open.copy.write_both(remove, |_| Ok(())) {
                return Err(CoreError::Internal {
                    detail: "could not delete local changes".to_owned(),
                });
            }
            open.copy.close_if_unused();
        } else if review.stored_count != 0 {
            return Err(CoreError::AccessUnconfirmed);
        }
        open.queue.clear();
        self.show_waiting();
        self.tell(ACCOUNT_CHANGES);
        Ok(())
    }

    fn show_waiting(&self) {
        if let Some(open) = &self.open {
            show(&open.queue, &mut lock(&self.view));
        }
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
        if open.due.is_some()
            && (!open.downloads.is_empty() || !open.label_uses.is_empty() || open.replicas.ready())
        {
            return Some(Instant::now());
        }
        let check = open.next_check.as_ref().map(NextCheck::left);
        let check = check.map(|left| Instant::now() + left);
        let ordinary = open.due?;
        let next = check.map_or(ordinary, |time| ordinary.min(time));
        let next = open.birthday_watch.due.map_or(next, |t| t.min(next));
        Some(self.connection_deadline(open).map_or(next, |t| t.min(next)))
    }

    /// Goes on with the sync, or starts one.
    pub(crate) fn step(&mut self) {
        let check = self.open.as_ref().and_then(|open| open.next_check.as_ref());
        if check.is_some_and(|check| check.left().is_zero()) {
            self.check_access();
            return;
        }
        if self.expire_connections() {
            return;
        }
        let Some(open) = self.open.as_mut() else {
            return;
        };
        // Ordinary sync and queued writes get priority over provider reads.
        if open.due.is_some_and(|due| due > Instant::now()) {
            if !open.label_uses.is_empty() {
                self.send_label_uses();
                return;
            }
            if !open.downloads.is_empty() {
                self.connected_page();
                return;
            }
            if open
                .birthday_watch
                .due
                .is_some_and(|at| at <= Instant::now())
            {
                self.refresh_birthdays();
                return;
            }
            if open.next_connections.is_some_and(|at| at <= Instant::now()) {
                let _ = self.calendar_connections();
                return;
            }
            if open.replicas.ready() {
                self.replica_page();
                return;
            }
        }
        let Some(mut round) = open.round.take() else {
            let listed = contained(|| open.list_collections(&self.view));
            match listed.unwrap_or(Err(Failure::Other)) {
                Ok(changed) => {
                    let mut view = lock(&self.view);
                    let is_first = std::mem::replace(&mut view.is_from_disk, false);
                    let behind = view.behind.clone();
                    drop(view);
                    let left: Vec<String> = behind.into_iter().flatten().collect();
                    open.is_connected = true;
                    open.is_listed = true;
                    open.has_new = false;
                    let changes = open.queue.waiting().map(|change| change.id);
                    let changes: Vec<u32> = changes.rev().collect();
                    let quiet = left.is_empty() && changes.is_empty();
                    open.round = Some(Round {
                        changes,
                        left,
                        failed: false,
                    });
                    if changed || is_first {
                        self.tell(&[
                            CoreChange::Calendars,
                            CoreChange::Events,
                            CoreChange::Tasks,
                            CoreChange::Contacts,
                            CoreChange::Notes,
                        ]);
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
        if let Some(id) = round.changes.pop() {
            let kind = open.queue.get(id).map(|change| change.kind);
            let sent = contained(|| open.attempt(id, &self.view));
            let sent = sent.unwrap_or(Err(Failure::Other));
            if matches!(sent, Err(Failure::Other)) {
                open.count_try(id);
            }
            let is_settled = !open.queue.get(id).is_some_and(Change::is_waiting);
            let failure = sent
                .err()
                .filter(|failure| !matches!(failure, Failure::Other));
            if failure.is_none() {
                open.round = Some(round);
            }
            self.show_waiting();
            if let Some(kind) = kind.filter(|_| is_settled) {
                self.tell(kind.changes());
            }
            if let Some(failure) = failure {
                self.stop(&failure);
            }
            return;
        }
        let Some(uid) = round.left.last() else {
            self.finish(&round);
            return;
        };
        let page = contained(|| open.next_page(uid, &self.view)).unwrap_or(Err(Failure::Other));
        let changed = page.as_ref().ok().and_then(|page| page.changed);
        match page {
            Ok(Page { done: false, .. }) => {}
            Ok(_) => {
                lock(&self.view).was_read(uid);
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
        if let Some(kind) = changed {
            self.tell(kind.changes());
        }
    }

    fn finish(&mut self, round: &Round) {
        // An offline interruption never reaches here. Once each list has
        // been tried, a broken list must not silence reminders in healthy ones.
        if let Some(open) = &mut self.open {
            open.is_read |= open.is_listed;
        }
        if round.failed {
            self.stop(&Failure::Other);
            return;
        }
        self.pause();
        if let Some(open) = &mut self.open {
            open.copy.set_last_synced(now());
            open.schedule_birthdays(&lock(&self.view));
            open.replicas.after_sync();
            if open.has_new {
                open.due = Some(Instant::now());
            }
        }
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
        if let Some(open) = &mut self.open {
            open.replicas.stop();
        }
        let removed = std::mem::take(&mut lock(&self.view).replicas);
        if !removed.is_empty() {
            self.tell(&[CoreChange::Calendars, CoreChange::Events]);
        }
        match failure {
            Failure::Offline => {
                if let Some(open) = &mut self.open {
                    open.is_connected = false;
                }
                self.set_phase(SyncPhase::Offline);
            }
            Failure::Other => self.set_phase(SyncPhase::Failed),
            Failure::SessionEnded => {
                if let Some(open) = &mut self.open {
                    open.due = None;
                    open.ended_at_ms.get_or_insert_with(now);
                    open.enrollment = None;
                    open.downloads.clear();
                    open.copy.erase();
                }
                let mut view = lock(&self.view);
                if let SessionState::SignedIn {
                    username,
                    server_url,
                    hosted,
                    ..
                } = view.session.clone()
                {
                    view.connected.clear();
                    view.session = SessionState::Ended {
                        username,
                        server_url,
                        hosted,
                    };
                }
                drop(view);
                self.set_phase(SyncPhase::Failed);
                self.tell(ACCOUNT_CHANGES);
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
    /// Takes over what is stored. What is not as it was written is left out and read again from the
    /// server.
    fn restore(&mut self, contents: Contents, view: &mut View) {
        self.stoken = contents.stoken;
        let since_1970 = contents
            .last_synced
            .and_then(|at| Some(Duration::from_millis(u64::try_from(at).ok()?)));
        view.sync.last_synced = since_1970.map(|passed| SystemTime::UNIX_EPOCH + passed);
        let mut behind = BTreeSet::new();
        let (mut lost, mut unread) = (Vec::new(), Vec::new());
        // A completed empty list may have no cursor. It still supports
        // reminders for new events created offline.
        let complete = contents.collections.values().all(|list| !list.behind);
        for (uid, stored) in contents.collections {
            let loaded = contained(|| self.load_collection(&uid, &stored)).flatten();
            let Some((mut synced, mut shown)) = loaded else {
                lost.push(uid);
                continue;
            };
            let items = contained(|| self.load_items(&mut synced, &mut shown, &stored.items));
            let damaged = items.flatten().is_none();
            if damaged {
                synced.items.clear();
                synced.unreadable.clear();
                synced.stoken = None;
                shown.items.clear();
                unread.push(uid.clone());
            }
            // Preserve a completed empty page when the copy is toggled offline.
            // A later server change puts the collection back in the read queue.
            if stored.behind || damaged || (synced.stoken.is_none() && !stored.items.is_empty()) {
                behind.insert(uid.clone());
            }
            self.collections.insert(uid.clone(), synced);
            view.collections.insert(uid, shown);
        }
        // A restart between the collection listing and the first item page
        // must not advance the reminder clock past events still to arrive.
        let complete = complete && unread.is_empty() && lost.is_empty();
        self.is_read = (!view.collections.is_empty() && complete)
            || self.collections.values().any(|list| !list.items.is_empty());
        if !lost.is_empty() {
            // Only a full list has them again.
            self.stoken = None;
        }
        // Without a list it is not known what else there is.
        view.behind = self.stoken.is_some().then_some(behind);
        if !lost.is_empty() || !unread.is_empty() {
            self.copy.write(|copy| {
                for uid in &lost {
                    copy.remove_collection(uid)?;
                }
                if !lost.is_empty() {
                    copy.set_list_stoken(None)?;
                }
                for uid in &unread {
                    copy.remove_items(uid)?;
                    copy.set_read(uid, None, false)?;
                }
                Ok(())
            });
        }
    }

    /// Goes on with the changes of the last time: those from before the session ended, or what the
    /// file has.
    fn restore_changes(&mut self, before: Option<Queue>, stored: &BTreeMap<u32, Vec<u8>>) {
        self.queue = if let Some(mut queue) = before {
            queue.write_all(stored.keys().copied());
            queue
        } else {
            let account = &self.account;
            let opened = stored.iter();
            Queue::restore(opened.map(|(id, sealed)| (*id, unseal(account, sealed))))
        };
        if self.copy.is_unread() && !self.queue.has_unreadable() {
            self.queue.add_unreadable();
        }
        self.store_queue("", &[]);
    }

    /// What the user would lose by signing out.
    fn count_changes(&self) -> usize {
        // The user may have discarded the entry that says so, but the file is still there.
        let is_hidden = self.copy.is_unread() && !self.queue.has_unreadable();
        self.queue.count() + usize::from(is_hidden)
    }

    /// `None` if it is not what was stored, or its key is not the one that is known.
    fn load_collection(
        &self,
        uid: &str,
        stored: &StoredCollection,
    ) -> Option<(Synced, CollectionView)> {
        let manager = self.account.collection_manager().ok()?;
        let collection = manager.cache_load(&stored.record).ok()?;
        let key = (uid.to_owned(), fingerprint(&collection)?);
        let is_it = collection.uid() == uid
            && self.pins.know(&[key])
            && matches!(collection.verify(), Ok(true))
            && collection.content().is_ok();
        if !is_it {
            return None;
        }
        let mut shown = CollectionView {
            kind: kind_of(&collection)?,
            ..CollectionView::default()
        };
        describe(&collection, &mut shown);
        let synced = Synced {
            collection,
            unreadable: HashSet::new(),
            stoken: stored.stoken.clone(),
            items: BTreeMap::new(),
            unseen: HashSet::new(),
        };
        Some((synced, shown))
    }

    /// `None` if one of them is not what was stored.
    fn load_items(
        &self,
        synced: &mut Synced,
        shown: &mut CollectionView,
        stored: &[(String, Vec<u8>)],
    ) -> Option<()> {
        let manager = self.account.collection_manager().ok()?;
        let manager = manager.item_manager(&synced.collection).ok()?;
        for (uid, record) in stored {
            let item = manager.cache_load(record).ok()?;
            take_in(&item, synced, shown);
            if item.uid() != uid || !synced.items.contains_key(uid) {
                return None;
            }
        }
        Some(())
    }

    /// Whether the last answer about the account is too old. A date in the future does not count, so
    /// that nothing is gained by setting the clock back.
    fn is_locked(&self) -> bool {
        let signed_in = self.kept.signed_in.borrow();
        let passed = signed_in.admitted_at.map(|at| now() - at);
        let counts = passed.is_some_and(|passed| (0..CONFIRMED_FOR_MS).contains(&passed));
        signed_in.server.hosted && !self.is_proven && !counts
    }

    fn show_state(&self, view: &mut View) {
        // When the session has ended, it stays as it was.
        if self.due.is_some() {
            view.is_locked = self.is_locked();
            if view.is_locked {
                view.replicas.clear();
                view.connected.clear();
            }
        }
        if let SessionState::SignedIn {
            access, remembered, ..
        } = &mut view.session
        {
            *remembered = self.kept.is_saved.get();
            *access = if view.is_locked {
                AccountAccess::Unconfirmed
            } else {
                self.access
            };
        }
        let summary = if self.is_proven && !view.is_locked && self.due.is_some() {
            self.kept.signed_in.borrow().admission
        } else {
            None
        };
        view.premium = summary
            .is_some_and(|a| matches!(a.plan, admission::Plan::Premium | admission::Plan::Legacy));
        view.trial = summary.and_then(|a| a.trial);
        view.ended = summary.and_then(|a| a.ended);
        view.sync.copy_state = if view.is_locked {
            OfflineCopy::Locked
        } else {
            self.copy.state()
        };
    }

    /// Asks Billing what the account may do. If that is not known now, what was known before stays.
    /// An error if it may not be used.
    fn check_access(&mut self, http: &dyn Http, billing: &Url) -> Result<()> {
        let before = self.kept.signed_in.borrow().admission;
        let wait = self.billing_wait.get().map(|wait| wait.left());
        let wait = wait.filter(|left| !left.is_zero());
        let verdict = match wait {
            Some(left) => Verdict::Unavailable { wait: Some(left) },
            None => admission::check(http, billing, &self.session, before),
        };
        if self.session.has_ended() {
            return Err(CoreError::SessionEnded);
        }
        // Billing is only asked after the sync server has said who is signed in. An account that
        // Billing has never admitted has no answer that could be too old.
        let is_proven = wait.is_none() && !matches!(verdict, Verdict::Unproven);
        self.is_proven = is_proven || (self.is_proven && before.is_none());
        let next = match verdict {
            Verdict::Admitted(admission) => {
                self.kept.set_admission(Some(admission));
                self.access = access_of(admission);
                NextCheck::after(CHECK_PAUSE)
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
                if next.is_fixed {
                    self.billing_wait.set(Some(next));
                }
                next
            }
            Verdict::Unproven => NextCheck::after(SHORT_CHECK_PAUSE),
        };
        self.next_check = Some(next);
        Ok(())
    }

    /// Reads which collections are new, changed or gone since the last time. Nothing of the answer
    /// is used before the key of every collection in it was checked. Says whether the collections
    /// themselves changed.
    fn list_collections(&mut self, view: &SharedView) -> Attempt<bool> {
        let manager = self
            .account
            .collection_manager()
            .map_err(|e| self.failure(&e))?;
        let complete = self.stoken.is_none();
        let mut stoken = self.stoken.clone();
        let mut seen: Vec<Collection> = Vec::new();
        // Later pages count. `None` is a collection this user is no longer a member of.
        let mut latest: BTreeMap<String, Option<Collection>> = BTreeMap::new();
        for page in 1.. {
            let options = FetchOptions::new().stoken(stoken.as_deref());
            let types = Kind::ALL.map(Kind::collection_type).into_iter();
            let list = match manager.list_multi(types, Some(&options)) {
                Err(error) if !complete && is_stale(&error) => {
                    self.stoken = None;
                    return self.list_collections(view);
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

        let mut shared = lock(view);
        let view = &mut *shared;
        let behind = view.behind.get_or_insert_default();
        let mut changed = false;
        let (mut listed, mut gone) = (Vec::new(), Vec::new());
        if complete {
            for uid in self.collections.keys() {
                latest.entry(uid.clone()).or_insert(None);
            }
        }
        for (uid, collection) in latest {
            let live = collection.filter(|collection| !collection.is_deleted());
            let live = live.and_then(|collection| Some((kind_of(&collection)?, collection)));
            let Some((kind, collection)) = live else {
                behind.remove(&uid);
                changed |= self.collections.remove(&uid).is_some();
                view.collections.remove(&uid);
                gone.push(uid);
                continue;
            };
            let shown = view.collections.entry(uid.clone()).or_default();
            shown.kind = kind;
            changed |= describe(&collection, shown) || !self.collections.contains_key(&uid);
            behind.insert(uid.clone());
            listed.push(uid.clone());
            match self.collections.entry(uid) {
                Entry::Occupied(mut known) => known.get_mut().collection = collection,
                Entry::Vacant(new) => {
                    new.insert(Synced {
                        collection,
                        unreadable: HashSet::new(),
                        stoken: None,
                        items: BTreeMap::new(),
                        unseen: HashSet::new(),
                    });
                }
            }
        }
        drop(shared);
        if stoken != self.stoken || !listed.is_empty() || !gone.is_empty() {
            // In one step: the server does not list them again for this `stoken`.
            let collections = &self.collections;
            self.copy.write(|copy| {
                for uid in &gone {
                    copy.remove_collection(uid)?;
                }
                for uid in &listed {
                    let record = manager.cache_save_with_content(&collections[uid].collection);
                    copy.put_collection(uid, &record.map_err(not_encoded)?)?;
                }
                copy.set_list_stoken(stoken.as_deref())
            });
        }
        self.stoken = stoken;
        Ok(changed)
    }

    /// Deleted collections count too: their keys are still theirs.
    fn admit(&self, collections: &[Collection]) -> Attempt<()> {
        let mut batch = Vec::new();
        for collection in collections {
            let fingerprint = fingerprint(collection).ok_or(Failure::Other)?;
            batch.push((collection.uid().to_owned(), fingerprint));
        }
        self.pins.admit(&batch).map_err(|_| Failure::Other)
    }

    /// Reads the next changed items of a collection.
    fn next_page(&mut self, uid: &str, view: &SharedView) -> Attempt<Page> {
        let Some(synced) = self.collections.get(uid) else {
            return Ok(Page {
                changed: None,
                done: true,
            });
        };
        let options = FetchOptions::new()
            .stoken(synced.stoken.as_deref())
            .limit(ITEMS_IN_A_PAGE);
        let manager = self
            .account
            .collection_manager()
            .and_then(|manager| manager.item_manager(&synced.collection))
            .map_err(|error| self.failure(&error))?;
        let list = match manager.list(Some(&options)) {
            Err(error) if synced.stoken.is_some() && is_stale(&error) => None,
            list => Some(list.map_err(|error| self.failure(&error))?),
        };
        let mut view = lock(view);
        let (Some(synced), Some(shown)) =
            (self.collections.get_mut(uid), view.collections.get_mut(uid))
        else {
            return Err(Failure::Other);
        };
        let Some(list) = list else {
            // The server has forgotten that point, so everything is read again.
            synced.stoken = None;
            synced.unreadable.clear();
            synced.unseen = synced.items.keys().cloned().collect();
            drop(view);
            self.copy.write(|copy| {
                copy.remove_items(uid)?;
                copy.set_read(uid, None, false)
            });
            return Ok(Page {
                changed: None,
                done: false,
            });
        };
        let next = list.stoken().map(str::to_owned);
        if !list.done() && (next.is_none() || next == synced.stoken) {
            return Err(Failure::Other);
        }
        let mut changed = false;
        for item in list.data() {
            synced.unseen.remove(item.uid());
            changed |= take_in(item, synced, shown);
        }
        if list.done() {
            for gone in std::mem::take(&mut synced.unseen) {
                synced.items.remove(&gone);
                changed |= shown.items.remove(&gone).is_some();
            }
        }
        let changed = changed.then_some(shown.kind);
        if next.is_some() {
            synced.stoken = next;
        }
        drop(view);
        let synced = &*synced;
        self.copy.write(|copy| {
            write_items(copy, &manager, synced, list.data().iter().map(Item::uid))?;
            // Keep the cache behind at its previous cursor until every unreadable
            // item is resolved. Otherwise restarting could silently omit those items.
            if !synced.unreadable.is_empty() {
                return Ok(());
            }
            copy.set_read(uid, synced.stoken.as_deref(), list.done())
        });
        Ok(Page {
            changed,
            done: list.done(),
        })
    }

    fn items_of(&self, calendar: &str) -> Result<ItemManager> {
        let synced = self.collections.get(calendar).ok_or(CoreError::NotFound)?;
        self.account
            .collection_manager()
            .and_then(|manager| manager.item_manager(&synced.collection))
            .map_err(|_| internal("the collection cannot be opened"))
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
fn take_in(item: &Item, synced: &mut Synced, shown: &mut CollectionView) -> bool {
    let uid = item.uid();
    // An item that cannot be read must not hide the others.
    let content = content_of(item);
    if content.is_none() && !item.is_deleted() && shown.kind != Kind::Note {
        synced.unreadable.insert(uid.to_owned());
    } else {
        synced.unreadable.remove(uid);
    }
    let content = content.filter(|_| !item.is_deleted());
    let Some(content) = content else {
        synced.items.remove(uid);
        return shown.items.remove(uid).is_some();
    };
    synced.items.insert(uid.to_owned(), item.clone());
    let content = String::from_utf8_lossy(&content);
    let is_damaged = matches!(content, Cow::Owned(_));
    let revision = item.etag().to_owned();
    let stored = if shown.kind == Kind::Note {
        contained(|| item.meta_raw().ok())
            .flatten()
            .and_then(|meta| StoredItem::note(revision, content.into_owned(), &meta))
    } else {
        StoredItem::read(shown.kind, revision, content.into_owned())
    };
    let Some(mut stored) = stored else {
        return shown.items.remove(uid).is_some();
    };
    stored.is_damaged = is_damaged;
    shown.items.insert(uid.to_owned(), stored);
    true
}

/// `None` if it cannot be read or is not what its author wrote. The SDK looks for that, but does not
/// say so when it is only asked for the content.
fn content_of(item: &Item) -> Option<Vec<u8>> {
    let content = || matches!(item.verify(), Ok(true)).then(|| item.content().ok());
    contained(content).flatten().flatten()
}

/// Stores these items as they are here now. One that is not here is removed.
fn write_items<'a>(
    copy: &Writer,
    manager: &ItemManager,
    synced: &Synced,
    uids: impl Iterator<Item = &'a str>,
) -> rusqlite::Result<()> {
    let calendar = synced.collection.uid();
    for uid in uids {
        match synced.items.get(uid) {
            Some(item) => {
                let record = manager.cache_save_with_content(item);
                copy.put_item(calendar, uid, &record.map_err(not_encoded)?)?;
            }
            None => copy.remove_item(calendar, uid)?,
        }
    }
    Ok(())
}

/// Then nothing of the transaction may be stored.
fn not_encoded(_: SdkError) -> rusqlite::Error {
    rusqlite::Error::ToSqlConversionFailure("a record cannot be encoded".into())
}

/// What the key pins know a collection by.
fn fingerprint(collection: &Collection) -> Option<String> {
    let mac = collection.calculate_mac(pins::LABEL).ok()?;
    etebase::utils::to_base64(&mac).ok()
}

fn access_of(admission: Admission) -> AccountAccess {
    if admission.read_only {
        AccountAccess::ReadOnly
    } else {
        AccountAccess::ReadWrite
    }
}

fn show(queue: &Queue, view: &mut View) {
    view.sync.waiting_changes = i32::try_from(queue.count()).unwrap_or(i32::MAX);
    let mut pending: Vec<_> = queue.shown().cloned().collect();
    if queue.plan_destination().is_some() {
        // Followers share the block only until their parent is delivered.
        // Show that reason to the apps without storing it on unsent edits.
        for change in &mut pending {
            change.waiting_reason = Some(RefusalReason::PlanLimit);
        }
    }
    view.set_waiting(pending);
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
pub(crate) fn now() -> i64 {
    let now = SystemTime::now().duration_since(SystemTime::UNIX_EPOCH);
    now.map_or(0, |now| i64::try_from(now.as_millis()).unwrap_or(0))
}

/// The SDK passes the server's code on only as part of a text.
fn is_stale(error: &SdkError) -> bool {
    matches!(error, SdkError::Http(text) if text.contains("Code: 'bad_stoken'"))
}

/// `None` for a collection that is not shown. A server can list one without its type, which is then in
/// the collection.
fn kind_of(collection: &Collection) -> Option<Kind> {
    let name = contained(|| collection.collection_type().ok()).flatten()?;
    let kind = Kind::of_type(&name)?;
    let is_hidden = kind == Kind::Event && birthdays(collection) == Some(Birthdays::Retired);
    (!is_hidden).then_some(kind)
}

/// Says whether something in the list of collections changed. `shown` has the kind already.
fn describe(collection: &Collection, shown: &mut CollectionView) -> bool {
    let meta = contained(|| collection.meta().ok()).flatten();
    let text = |value: Option<&str>| value.unwrap_or_default().to_owned();
    let name = text(meta.as_ref().and_then(|meta| meta.name()));
    let color = text(meta.as_ref().and_then(|meta| meta.color()));
    // The web app writes the birthdays anew and would overwrite a change.
    let marker = if shown.kind == Kind::Event {
        birthdays(collection)
    } else {
        None
    };
    let can_write =
        collection.access_level() != CollectionAccessLevel::ReadOnly && marker.is_none();
    let generated = marker == Some(Birthdays::Active);
    let same = shown.name == name
        && shown.color == color
        && shown.can_write == can_write
        && shown.birthdays == generated;
    shown.birthdays = generated;
    shown.name = name;
    shown.color = color;
    shown.can_write = can_write;
    !same
}

#[derive(Debug, PartialEq, Eq)]
enum Birthdays {
    Active,
    /// Protect future formats against edits without inferring contact links.
    Unknown,
    /// Turned off. Its events stay on the server, and the web app hides it.
    Retired,
}

/// `None` for any other calendar, and if the content cannot be read.
fn birthdays(collection: &Collection) -> Option<Birthdays> {
    let content = contained(|| collection.content().ok()).flatten()?;
    read_marker(&content)
}

fn read_marker(content: &[u8]) -> Option<Birthdays> {
    let marker: serde_json::Value = serde_json::from_slice(content).ok()?;
    let is_retired = marker["v"] == 1 && marker["state"] == "retired";
    (marker["type"] == BIRTHDAYS).then_some(if is_retired {
        Birthdays::Retired
    } else if marker["v"] == 1 && marker["state"] == "active" {
        Birthdays::Active
    } else {
        Birthdays::Unknown
    })
}

fn internal(detail: &str) -> CoreError {
    CoreError::Internal {
        detail: detail.to_owned(),
    }
}

#[cfg(test)]
mod item_tests;
#[cfg(test)]
mod kill_tests;
#[cfg(test)]
mod offline_tests;
#[cfg(test)]
mod queue_tests;
#[cfg(test)]
mod reminder_tests;

#[cfg(test)]
mod tests {
    use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};
    use std::sync::{mpsc, Mutex};

    use serde::Serialize;
    use serde_bytes::ByteBuf;

    use super::*;
    use crate::admission::tests::{json, problem, proof, summary, whoami};
    use crate::files::tests::Folder;
    use crate::sign_in::tests::{challenge, encoded, login, Reply, PASSWORD, SALT};
    use crate::transport::script::{answer, refused, Script};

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

    /// The device: the system's secret store and the app's folder.
    pub(super) struct Store {
        pub(super) secret: Mutex<Option<Vec<u8>>>,
        pub(super) fails: AtomicBool,
        panics: AtomicBool,
        pub(super) folder: Folder,
    }

    impl Default for Store {
        fn default() -> Self {
            static NEXT: AtomicU32 = AtomicU32::new(0);
            let number = NEXT.fetch_add(1, Ordering::Relaxed);
            Self {
                secret: Mutex::default(),
                fails: AtomicBool::default(),
                panics: AtomicBool::default(),
                folder: Folder::new(&format!("account-{number}")),
            }
        }
    }

    impl Store {
        fn answer(&self) -> std::result::Result<(), SecretStoreError> {
            assert!(!self.panics.load(Ordering::Relaxed), "on purpose");
            if self.fails.load(Ordering::Relaxed) {
                return Err(SecretStoreError::Failed);
            }
            Ok(())
        }

        fn admission(&self) -> Option<Admission> {
            let secret = lock(&self.secret).clone().unwrap();
            let signed_in = SignedIn::from_secret(&secret, &Hosted::default());
            signed_in.unwrap().admission
        }
    }

    impl SecretStore for Store {
        fn load(&self) -> std::result::Result<Option<Vec<u8>>, SecretStoreError> {
            self.answer()?;
            Ok(lock(&self.secret).clone())
        }

        fn save(&self, secret: Vec<u8>) -> std::result::Result<(), SecretStoreError> {
            self.answer()?;
            *lock(&self.secret) = Some(secret);
            Ok(())
        }

        fn delete(&self) -> std::result::Result<(), SecretStoreError> {
            self.answer()?;
            *lock(&self.secret) = None;
            Ok(())
        }
    }

    fn account(http: &Rc<Script>, store: &Arc<Store>) -> RealAccount {
        let folder = store.folder.0.clone();
        let (changes, _) = mpsc::channel();
        let (hosted, view) = (Hosted::default(), SharedView::default());
        RealAccount::new(http.clone(), folder, hosted, store.clone(), view, changes).unwrap()
    }

    fn sign_in(account: &mut RealAccount, remember: bool) {
        let server = ServerChoice::SelfHosted {
            url: "https://sync.example.com".to_owned(),
        };
        let step = account.sign_in(&server, "ada", PASSWORD.clone(), remember);
        assert_eq!(step, Ok(SignInStep::Done));
    }

    #[test]
    fn registration_checks_the_server_and_form_before_contacting_anyone() {
        let http = Script::new([]);
        let store = Arc::default();
        let mut account = account(&http, &store);
        account.load();
        let own = "https://sync.example.com/";
        let email = "ada@example.test";
        let password = format!("Aa1{}", *PASSWORD);
        for (url, name, pass) in [
            ("https://server.silentsuite.io./", email, password.as_str()),
            ("https://app.silentsuite.io/", email, &password),
            ("http://sync.example.com/", email, &password),
            (own, "not an address", &password),
            (own, email, "short"),
        ] {
            assert!(account
                .create_account(url.into(), name, pass, false)
                .is_err());
        }
        let other = store.folder.0.join("offline").join("server");
        std::fs::create_dir_all(&other).unwrap();
        std::fs::write(other.join("other.db"), b"unreadable").unwrap();
        assert_eq!(account.wipes.store_files(), [other.join("other.db")]);
        assert_eq!(
            account.create_account(own.into(), email, &password, false),
            Err(CoreError::WaitingChanges { count: 1 })
        );
        assert!(http.asked.borrow().is_empty());
    }

    #[test]
    fn checking_the_sync_endpoint_sends_no_session() {
        let http = Script::new([challenge(&SALT), login(), json(200, "null")]);
        let store = Arc::default();
        let mut account = account(&http, &store);
        let server = ServerChoice::SelfHosted {
            url: "https://sync.example.com/base".to_owned(),
        };
        let step = account.sign_in(&server, "ada", PASSWORD.clone(), false);
        assert_eq!(step, Ok(SignInStep::Done));
        assert_eq!(account.check_server(), Ok(true));
        let requests = http.asked.borrow();
        assert_eq!(requests[2].1, "/base/api/v1/authentication/is_etebase/");
        assert!(requests[2].2.is_empty());
        drop(requests);
        assert!(account.calendar_connections().unwrap().is_none());
        assert_eq!(http.paths().len(), 3);
    }

    #[test]
    fn connected_pages_publish_together_and_stay_out_of_encrypted_lists() {
        let pages = include_str!("../../../packages/core/fixtures/connected-calendar-pages.json");
        let pages: Vec<serde_json::Value> = serde_json::from_str(pages).unwrap();
        let list = |revision| {
            let listing = serde_json::json!({"enabled": true, "sources": [{
                "sourceId": "00000000-0000-4000-8000-000000000003",
                "state": "active", "epoch": 1, "revision": revision, "label": "Studio",
                "lastSuccess": jiff::Timestamp::now().to_string(),
                "stale": false, "pending": 0, "atCapacity": false,
                "rights": ["read", "update"], "capabilities": ["read", "update"]
            }]});
            json(200, &listing.to_string())
        };
        let mut partial = pages[2].clone();
        partial["nextCursor"] = "more".into();
        let mut reset = pages[1].clone();
        reset["targetRevision"] = 3.into();
        let http = Script::new([
            challenge(&SALT),
            login(),
            list(1),
            json(200, &pages[0].to_string()),
            json(200, &pages[1].to_string()),
            list(1),
            list(2),
            json(200, &partial.to_string()),
            json(503, "{}"),
            list(2),
            json(200, &pages[2].to_string()),
            list(3),
            json(409, r#"{"code":"conflict"}"#),
            json(200, &reset.to_string()),
            list(4),
            json(403, "{}"),
        ]);
        let store = Arc::default();
        let mut account = account(&http, &store);
        sign_in(&mut account, false);
        let view = account.view.clone();
        let day = CivilDate {
            year: 2026,
            month: 12,
            day: 15,
        };
        let events = || {
            lock(&view)
                .days(day, 1, "UTC")
                .unwrap()
                .remove(0)
                .occurrences
        };
        account.calendar_connections().unwrap().unwrap();
        account.connected_page();
        assert!(events().is_empty());
        account.connected_page();
        let shown = events();
        assert_eq!(shown.len(), 2);
        assert!(shown.iter().all(|event| !event.can_move));
        let id = &shown[0].id;
        let details = lock(&view).event_details(id, &TimeZone::UTC).unwrap();
        assert!(!details.can_write);
        assert!(lock(&view).collections.is_empty());
        let calendar = lock(&view).calendars().unwrap().remove(0);
        assert_eq!(calendar.name, "Studio");
        assert!(!calendar.can_write);
        let mut unchanged = account.calendar_connections().unwrap().unwrap();
        let open = account.open.as_mut().unwrap();
        assert!(open.downloads.is_empty());
        unchanged.sources[0].pending = 2;
        assert!(open.schedule(&unchanged, &mut lock(&view)));
        assert!(!open.schedule(&unchanged, &mut lock(&view)));
        let studio = lock(&view).calendars().unwrap().remove(0);
        let status = studio.provider.unwrap();
        assert_eq!(status.pending, 2);
        assert!(!status.stale);
        unchanged.sources[0].last_success = None;
        assert!(open.schedule(&unchanged, &mut lock(&view)));
        assert!(open.downloads.is_empty());
        assert!(!open.schedule(&unchanged, &mut lock(&view)));
        unchanged.sources[0].last_success = Some(jiff::Timestamp::now().to_string());
        assert!(open.schedule(&unchanged, &mut lock(&view)));
        // An automatic refresh fails on page two. The deletion is still private.
        account.pause();
        account.open.as_mut().unwrap().next_connections = Some(Instant::now());
        account.step();
        account.step();
        assert_eq!(lock(&view).calendars().unwrap()[0].name, "Studio");
        account.step();
        assert_eq!(events().len(), 2);
        let old = lock(&view).calendars().unwrap().remove(0);
        assert!(old.name.contains("out of date"));
        assert!(old.provider.unwrap().stale);
        account.calendar_connections().unwrap().unwrap();
        assert_eq!(events().len(), 2);
        account.connected_page();
        let remaining = events();
        assert_eq!(remaining.len(), 1);
        assert_eq!(remaining[0].title, "Café");
        account.calendar_connections().unwrap().unwrap();
        account.connected_page();
        account.connected_page();
        assert_eq!(events().len(), 1);
        let request: serde_json::Value =
            serde_json::from_slice(http.bodies.borrow().last().unwrap()).unwrap();
        assert_eq!(request["sinceRevision"], 0);
        account.calendar_connections().unwrap().unwrap();
        account.connected_page();
        assert!(events().is_empty());
        assert!(lock(&view).calendars().unwrap().is_empty());
    }

    #[test]
    fn hosted_discovery_observes_backoff_and_stops_on_denial() {
        let answers = [
            whoami(),
            proof(),
            summary(false),
            json(429, r#"{"retryAfter":120}"#),
            json(403, "{}"),
        ];
        let store = Arc::default();
        let (mut account, step, _) = hosted(answers, &store);
        assert_eq!(step, Ok(SignInStep::Done));
        let before = Instant::now();
        assert!(account.calendar_connections().is_err());
        let next = account.open.as_ref().unwrap().next_connections.unwrap();
        assert!(next >= before + Duration::from_secs(120));
        assert!(account.calendar_connections().is_err());
        assert!(account.open.as_ref().unwrap().next_connections.is_none());
    }

    #[test]
    fn only_a_confirmed_connection_service_is_shown_on_an_own_server() {
        let response = json(200, r#"{"enabled":true,"sources":[]}"#);
        let missing = json(404, r#"{"code":"not_found"}"#);
        let http = Script::new([challenge(&SALT), login(), response, missing]);
        let mut account = account(&http, &Arc::default());
        assert!(account.calendar_connections().is_err());
        sign_in(&mut account, false);
        let list = account.calendar_connections().unwrap().unwrap();
        assert!(list.enabled && list.sources.is_empty());
        assert_eq!(http.paths()[2], "/api/v1/hosted-caldav/sources");
        assert_eq!(http.asked.borrow()[2].0, crate::transport::Method::Post);
        assert_eq!(http.bodies.borrow()[2], b"{}");
        assert!(account.calendar_connections().unwrap().is_none());
    }

    fn signed_in(lists: impl IntoIterator<Item = Reply>) -> RealAccount {
        let http = Script::new([challenge(&SALT), login()].into_iter().chain(lists));
        let mut account = account(&http, &Arc::default());
        sign_in(&mut account, false);
        account
    }

    /// `None` without a session.
    fn remembered(account: &RealAccount) -> Option<bool> {
        account.show_state();
        match lock(&account.view).session {
            SessionState::SignedIn { remembered, .. } => Some(remembered),
            _ => None,
        }
    }

    #[test]
    fn an_older_stored_session_is_not_ended_with_this_one() {
        let store = Arc::<Store>::default();
        let http = Script::new([challenge(&SALT), login()]);
        sign_in(&mut account(&http, &store), true);
        let older = lock(&store.secret).clone();
        assert!(older.is_some());

        // The store is locked at the start and stays so.
        store.fails.store(true, Ordering::Relaxed);
        let http = Script::new([challenge(&SALT), login(), json(200, "")]);
        let mut account = account(&http, &store);
        account.load();
        assert_eq!(remembered(&account), None);
        sign_in(&mut account, true);
        assert_eq!(remembered(&account), Some(false));
        // To end this session on the server would not help against the older one.
        assert_eq!(account.sign_out(false), Err(CoreError::SessionStillStored));
        assert_eq!(remembered(&account), Some(false));
        assert_eq!(http.paths().len(), 2);
        assert_eq!(*lock(&store.secret), older);

        store.fails.store(false, Ordering::Relaxed);
        assert_eq!(account.sign_out(false), Ok(()));
        assert_eq!(*lock(&store.secret), None);
        assert_eq!(http.paths().len(), 3);
    }

    #[test]
    fn the_app_hears_when_a_renewed_session_is_not_stored() {
        let store = Arc::<Store>::default();
        let renewed = || {
            let grant = "grant-bbbbbbbbbbbbbbbbbbbb";
            answer(200, &[("token", "next"), ("refreshToken", grant)])
        };
        let expired = || [refused(), renewed(), list(Vec::new())];
        let answers = [challenge(&SALT), login()].into_iter().chain(expired());
        let http = Script::new(answers.chain(expired()));
        let mut account = account(&http, &store);
        sign_in(&mut account, true);
        assert_eq!(remembered(&account), Some(true));
        store.fails.store(true, Ordering::Relaxed);
        account.step();
        assert_eq!(remembered(&account), Some(false));
        // The end of this sync, and the next one.
        account.step();
        store.fails.store(false, Ordering::Relaxed);
        account.step();
        assert_eq!(remembered(&account), Some(true));
    }

    #[test]
    fn a_store_that_panics_has_only_failed() {
        let store = Arc::<Store>::default();
        store.panics.store(true, Ordering::Relaxed);
        let http = Script::new([challenge(&SALT), login(), list(Vec::new())]);
        let mut account = account(&http, &store);
        lock(&account.view).session = SessionState::Opening;
        account.load();
        assert_eq!(lock(&account.view).session, SessionState::SignedOut);
        sign_in(&mut account, true);
        assert_eq!(remembered(&account), Some(false));
        account.step();
        assert_eq!(account.sign_out(false), Err(CoreError::SessionStillStored));
    }

    #[test]
    fn a_birthdays_calendar_is_known_by_its_marker() {
        let data = include_str!("../../../contracts/birthday-calendar/v1-vectors.json");
        let vectors: serde_json::Value = serde_json::from_str(data).unwrap();
        for row in vectors["marker"].as_array().unwrap() {
            let state = match read_marker(row["content"].as_str().unwrap().as_bytes()) {
                Some(Birthdays::Active) => Some("active"),
                Some(Birthdays::Retired) => Some("retired"),
                Some(Birthdays::Unknown) | None => None,
            };
            assert_eq!(state, row["state"].as_str());
        }
        let marker = |v: &str, state: &str| {
            let text = format!(r#"{{"type":"silentsuite.birthdays","v":{v},"state":"{state}"}}"#);
            read_marker(text.as_bytes())
        };
        assert_eq!(marker("1", "active"), Some(Birthdays::Active));
        assert_eq!(marker("1", "retired"), Some(Birthdays::Retired));
        // What this app does not know is shown, but not changed.
        assert_eq!(marker("2", "retired"), Some(Birthdays::Unknown));
        for other in [
            "",
            "text",
            "[]",
            r#"{"type":"other","v":1,"state":"retired"}"#,
        ] {
            assert_eq!(read_marker(other.as_bytes()), None);
        }
    }

    fn phase(account: &RealAccount) -> SyncPhase {
        lock(&account.view).sync.phase
    }

    const ALL: EditScope = EditScope::AllOccurrences;

    /// An event that waits for an answer.
    fn add_waiting(account: &mut RealAccount) {
        let waiting = Change {
            state: WaitingState::Waiting,
            ..Change::unreadable(0)
        };
        account.open.as_mut().unwrap().queue.add(waiting);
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

        // The list, the change and the end.
        for _ in 0..3 {
            account.step();
        }
        assert_eq!(phase(&account), SyncPhase::Idle);
        assert_eq!(account.open.as_ref().unwrap().queue.count(), 1);
    }

    #[test]
    fn what_was_not_read_yet_is_not_called_missing() {
        let mut account = signed_in([list(Vec::new())]);
        let delete = |account: &mut RealAccount| {
            account.delete_event("calendar/event", "revision", ALL, None)
        };
        let details = |account: &RealAccount| {
            lock(&account.view).event_details("calendar/event", &TimeZone::UTC)
        };
        assert!(matches!(
            delete(&mut account),
            Err(CoreError::ServerUnreachable { .. })
        ));
        let unread = details(&account).unwrap_err();
        assert!(matches!(unread, CoreError::ServerUnreachable { .. }));
        account.step();
        assert_eq!(delete(&mut account), Err(CoreError::NotFound));
        assert_eq!(details(&account), Err(CoreError::NotFound));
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
        let deleted = account.delete_event("a/b", "revision", ALL, None);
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
        let ended = json(
            200,
            r#"{"contractVersion":2,"signup":"complete","status":"trialing",
                "hostedAccess":"trial_ended","readOnly":true,
                "notice":{"kind":"trial_ended","endedAt":"2026-12-29T04:00:00Z"}}"#,
        );
        let answers = [
            [whoami(), proof(), summary(false)],
            [whoami(), proof(), ended],
            [whoami(), proof(), json(503, "")],
            [whoami(), proof(), problem(404)],
            [challenge(&SALT), login(), whoami()],
            [proof(), summary(false), json(200, "")],
        ];
        let (mut account, _, http) = hosted(answers.into_iter().flatten(), &store);
        assert_eq!(access(&account), Some(AccountAccess::ReadWrite));
        assert_eq!(lock(&account.view).ended, None);
        six_hours_later(&mut account);
        assert_eq!(access(&account), Some(AccountAccess::ReadOnly));
        assert_eq!(lock(&account.view).ended, Some(EndedNotice::Trial));
        six_hours_later(&mut account);
        assert_eq!(access(&account), Some(AccountAccess::ReadOnly));
        assert_eq!(lock(&account.view).ended, Some(EndedNotice::Trial));

        // A stored answer alone cannot identify the account on the next start.
        account.open.as_mut().unwrap().is_proven = false;
        account.show_state();
        assert_eq!(lock(&account.view).ended, None);

        add_waiting(&mut account);
        six_hours_later(&mut account);
        let session = lock(&account.view).session.clone();
        assert!(matches!(session, SessionState::Ended { hosted: true, .. }));
        assert_eq!(account.due(), None);
        assert_eq!(account.open.as_ref().unwrap().queue.count(), 1);
        // The old answer does not count any more at the next start.
        assert_eq!(store.admission(), None);

        // Signing in again also ends the old session, which the server still accepts.
        let step = account.sign_in(&ServerChoice::Hosted, "ada", PASSWORD.clone(), true);
        assert_eq!(step, Ok(SignInStep::Done));
        assert_eq!(access(&account), Some(AccountAccess::ReadWrite));
        assert_eq!(lock(&account.view).ended, None);
        assert_eq!(account.open.as_ref().unwrap().queue.count(), 1);
        let last = http.paths().pop();
        assert_eq!(last.unwrap(), "/api/v1/authentication/logout/");
    }

    #[test]
    fn a_pause_the_server_asked_for_outlives_the_sign_out() {
        let store = Arc::default();
        let mut limited = json(429, "").ok().unwrap();
        limited.retry_after = Some(90);
        let first = [whoami(), proof(), Ok(limited), json(200, "")];
        // Nothing more is asked after the second sign-in.
        let answers = first.into_iter().chain([challenge(&SALT), login()]);
        let (mut account, step, http) = hosted(answers, &store);
        assert_eq!(step, Ok(SignInStep::Done));
        account.sign_out(false).unwrap();
        let step = account.sign_in(&ServerChoice::Hosted, "ada", PASSWORD.clone(), true);
        assert_eq!(step, Ok(SignInStep::Done));
        assert_eq!(access(&account), Some(AccountAccess::Unconfirmed));
        assert_eq!(http.paths().len(), 8);
        let check = account.open.as_ref().unwrap().next_check.unwrap();
        assert!(check.is_fixed && check.left() > Duration::from_secs(60));
    }

    #[test]
    fn a_hosted_account_without_access_is_not_signed_in() {
        let store = Arc::default();
        let answers = [whoami(), proof(), problem(404), json(200, "")];
        let (account, step, http) = hosted(answers, &store);
        assert_eq!(step, Err(CoreError::NoHostedAccess));
        assert_eq!(lock(&account.view).session, SessionState::SignedOut);
        assert_eq!(*lock(&store.secret), None);
        let last = http.paths().pop();
        assert_eq!(last.unwrap(), "/api/v1/authentication/logout/");
    }

    #[test]
    fn only_an_account_that_was_admitted_goes_on_without_billing() {
        let store = Arc::default();
        let start = |answers: [Reply; 3]| {
            let mut account = account(&Script::new(answers), &store);
            account.load();
            let before = access(&account);
            account.step();
            [before, access(&account)]
        };
        let (read_write, unconfirmed) = (
            Some(AccountAccess::ReadWrite),
            Some(AccountAccess::Unconfirmed),
        );
        let _ = hosted([whoami(), proof(), summary(false)], &store);
        let without_billing = || [whoami(), proof(), json(503, "")];
        assert_eq!(start(without_billing()), [read_write; 2]);
        let refused = [whoami(), proof(), problem(404)];
        assert_eq!(start(refused), [read_write, None]);
        assert_eq!(start(without_billing()), [unconfirmed; 2]);
    }
}

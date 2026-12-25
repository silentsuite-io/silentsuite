//! The signed-in account: its session, and what the core reads from the server and changes there.
//!
//! It works in small steps on the core's thread, so that something the user does does not wait for a
//! whole sync. A step is one answer from the server, or one check of a hosted account, which takes a
//! few short requests.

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
use crate::pins::{self, Pins};
use crate::server::{Hosted, Server};
use crate::sign_in::{SignIn, SignedIn};
use crate::store::{self, Contents, StoredCollection, Writer};
use crate::transport::{Http, Session, Tokens};
use crate::types::*;
use crate::view::{read_id, CalendarView, SharedView, StoredEvent, View};
use crate::wipe::Wipes;
use crate::{contained, lock, Result, SecretStore, ACCOUNT_CHANGES};

const CALENDAR: &str = "etebase.vevent";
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
const CHANGE_ID: &str = "change-";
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
    open: Option<Open>,
}

struct Open {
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
    pins: Pins,
    copy: LocalCopy,
    /// How far the list of calendars was read.
    stoken: Option<String>,
    calendars: BTreeMap<String, Synced>,
    round: Option<Round>,
    /// Changes that got no answer at first, by change ID.
    waiting: BTreeMap<u32, Change>,
    next_change: u32,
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
    /// For the app. It gets its ID when no answer came.
    shown: WaitingChange,
}

/// What the server made of a change.
enum Sent {
    Saved,
    Conflict,
    Refused(RefusalReason),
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
            wipes: Wipes::new(data_folder.join("offline")),
            data_folder,
            hosted,
            secrets: Arc::new(Contained(secrets)),
            stored: false,
            view,
            changes,
            billing_wait: Rc::default(),
            remember: false,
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
            pins,
            copy: LocalCopy::none(file.with_extension(store::EXTENSION)),
            stoken: None,
            calendars: BTreeMap::new(),
            round: None,
            waiting: BTreeMap::new(),
            next_change: 1,
            due: Some(Instant::now()),
        })
    }

    /// How many changes another account has left here.
    fn changes_of_another(&self, open: &Open) -> Option<i32> {
        let before = self.open.as_ref();
        let mut left = before
            .filter(|before| before.owner != open.owner)
            .map_or(0, |before| before.waiting.len());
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
        if let Some(before) = before.filter(|before| before.owner == open.owner) {
            open.waiting = before.waiting;
            open.next_change = before.next_change;
        }
        let signed_in = open.kept.signed_in.borrow();
        let server = &signed_in.server;
        let mut view = View {
            session: SessionState::SignedIn {
                username: signed_in.username.clone(),
                server_url: server.url.as_str().trim_end_matches('/').to_owned(),
                hosted: server.hosted,
                access: open.access,
                remembered: false,
            },
            is_from_disk: is_start,
            ..View::default()
        };
        drop(signed_in);
        view.sync.phase = SyncPhase::Syncing;
        let contents = open.copy.open(open.kept.is_saved.get());
        open.restore(contents, &mut view);
        open.show_state(&mut view);
        // In one step with the rest: an entry that is missing for a moment counts as saved.
        show(&open.waiting, &mut view);
        *lock(&self.view) = view;
        self.open = Some(open);
        replaced
    }

    /// Of what can change in the middle of anything.
    pub(crate) fn show_state(&self) {
        let Some(open) = &self.open else {
            return;
        };
        let mut view = lock(&self.view);
        let before = (view.session.clone(), view.sync.copy_state, view.is_locked);
        open.show_state(&mut view);
        let (session, copy_state, is_locked) = &before;
        if *is_locked != view.is_locked {
            self.tell(ACCOUNT_CHANGES);
        } else if *session != view.session {
            self.tell(&[CoreChange::Session, CoreChange::Calendars]);
        }
        if *copy_state != view.sync.copy_state {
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
            if !open.waiting.is_empty() && !discard_waiting_changes {
                return Err(CoreError::WaitingChanges {
                    count: count(&open.waiting),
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

    pub(crate) fn create_event(
        &mut self,
        draft: &EventDraft,
        replaces: Option<&str>,
    ) -> Result<SaveResult> {
        check(draft)?;
        lock(&self.view).require_writable(&draft.calendar_id)?;
        let replaces = self.replaced(replaces)?;
        let kept = replaces.and_then(|id| self.open.as_ref()?.waiting.get(&id));
        if let Some(WaitingContent::ForEvent {
            occurrence_id: Some(id),
            scope: EditScope::AllOccurrences,
            ..
        }) = kept.map(|kept| &kept.shown.content)
        {
            // The whole event is still there. Another one would be a second series.
            let now = lock(&self.view).event_details(id, &TimeZone::system());
            if now.is_ok_and(|now| now.can_write) {
                return Ok(self.conflict());
            }
        }
        let content = with_stamp(|stamp| edit::create(draft, stamp))?;
        let item = self.opened()?.new_item(&draft.calendar_id, &content)?;
        let change = Change {
            calendar: draft.calendar_id.clone(),
            items: vec![item],
            bases: vec![None],
            shown: shown(
                draft.title.clone(),
                None,
                EditScope::AllOccurrences,
                Some(draft.clone()),
            ),
        };
        self.save(change, replaces)
    }

    pub(crate) fn update_event(
        &mut self,
        occurrence_id: &str,
        revision: &str,
        draft: &EventDraft,
        scope: EditScope,
        replaces: Option<&str>,
    ) -> Result<SaveResult> {
        check(draft)?;
        let (calendar, uid, key) = read_id(occurrence_id).ok_or(CoreError::NotFound)?;
        lock(&self.view).require_writable(calendar)?;
        let replaces = self.replaced(replaces)?;
        let mut draft = draft.clone();
        if replaces.is_some() && key.is_some() && scope == EditScope::ThisOccurrence {
            // The rule can have changed after the app read the kept draft.
            let now = lock(&self.view).event_details(occurrence_id, &TimeZone::system())?;
            draft.repeat = now.draft.repeat;
        }
        if draft.calendar_id != calendar {
            lock(&self.view).require_writable(&draft.calendar_id)?;
            return Err(CoreError::Unsupported {
                detail: "an event cannot move to another calendar yet".to_owned(),
            });
        }
        let open = self.opened()?;
        let found = open.item_at(&self.view, calendar, uid, revision)?;
        let Some((mut item, content)) = found else {
            return Ok(self.conflict());
        };
        let edited = with_stamp(|stamp| edit::update(&content, key, &draft, scope, stamp))?;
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
            shown: shown(
                draft.title.clone(),
                Some(occurrence_id),
                if key.is_some() {
                    scope
                } else {
                    EditScope::AllOccurrences
                },
                Some(draft),
            ),
        };
        if let Some(separate) = separate {
            let own = self.opened()?.new_item(calendar, &separate)?;
            change.items.push(own);
            change.bases.push(None);
        }
        self.save(change, replaces)
    }

    pub(crate) fn delete_event(
        &mut self,
        occurrence_id: &str,
        revision: &str,
        scope: EditScope,
        replaces: Option<&str>,
    ) -> Result<SaveResult> {
        let (calendar, uid, key) = read_id(occurrence_id).ok_or(CoreError::NotFound)?;
        lock(&self.view).require_writable(calendar)?;
        let replaces = self.replaced(replaces)?;
        let title = lock(&self.view)
            .event_details(occurrence_id, &TimeZone::system())
            .map(|details| details.draft.title);
        let open = self.opened()?;
        let found = open.item_at(&self.view, calendar, uid, revision)?;
        let Some((mut item, content)) = found else {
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
        let scope = if key.is_some() {
            scope
        } else {
            EditScope::AllOccurrences
        };
        let change = Change {
            calendar: calendar.to_owned(),
            items: vec![item],
            bases: vec![Some(revision.to_owned())],
            shown: shown(title?, Some(occurrence_id), scope, None),
        };
        self.save(change, replaces)
    }

    pub(crate) fn retry_change(&mut self, change_id: &str) -> Result<SaveResult> {
        let id = read_change_id(change_id)?;
        let open = self.opened()?;
        let change = open.waiting.get(&id).ok_or(CoreError::NotFound)?;
        lock(&self.view).require_access()?;
        if change.shown.state == WaitingState::Conflict {
            return Ok(self.conflict());
        }
        let writable = lock(&self.view).require_writable(&change.calendar).is_ok();
        let not_writable = Ok(Sent::Refused(RefusalReason::NotWritable));
        let sent = if open.calendars.contains_key(&change.calendar) {
            open.find(change).and_then(|found| match found {
                Found::Saved => Ok(Sent::Saved),
                Found::Overtaken => Ok(Sent::Conflict),
                Found::NotSaved if writable => open.send(change),
                Found::NotSaved => not_writable,
            })
        } else if open.stoken.is_none() {
            // After signing in again the calendars are not here yet.
            Ok(Sent::Unanswered)
        } else {
            not_writable
        };
        let sent = match sent {
            Err(Failure::Offline) => Sent::Unanswered,
            sent => sent.map_err(|failure| self.report(&failure))?,
        };
        let open = self.open.as_mut().ok_or(CoreError::NotSignedIn)?;
        // The editor may be closed. Then this is the only place that still has what the user typed.
        if matches!(sent, Sent::Saved) {
            open.waiting.remove(&id);
        } else if let Some(change) = open.waiting.get_mut(&id) {
            change.shown.state = match sent {
                Sent::Conflict => WaitingState::Conflict,
                Sent::Refused(reason) => WaitingState::Refused { reason },
                Sent::Saved | Sent::Unanswered => WaitingState::Waiting,
            };
        }
        if !matches!(sent, Sent::Unanswered) {
            // The next sync brings what is on the server now.
            open.due = Some(Instant::now());
        }
        self.show_waiting();
        Ok(match sent {
            Sent::Saved => SaveResult::Saved,
            Sent::Conflict => SaveResult::Conflict,
            Sent::Refused(reason) => refused(reason),
            Sent::Unanswered => SaveResult::Waiting {
                change_id: change_id.to_owned(),
            },
        })
    }

    pub(crate) fn discard_change(&mut self, change_id: &str) -> Result<()> {
        let id = read_change_id(change_id)?;
        let open = self.open.as_mut().ok_or(CoreError::NotSignedIn)?;
        open.waiting.remove(&id).ok_or(CoreError::NotFound)?;
        self.show_waiting();
        Ok(())
    }

    /// The entry whose kept draft is being saved.
    fn replaced(&self, change_id: Option<&str>) -> Result<Option<u32>> {
        let Some(id) = change_id.map(read_change_id).transpose()? else {
            return Ok(None);
        };
        let change = self.opened()?.waiting.get(&id).ok_or(CoreError::NotFound)?;
        if change.shown.state == WaitingState::Waiting {
            return Err(invalid("this change is still waiting"));
        }
        Ok(Some(id))
    }

    fn opened(&self) -> Result<&Open> {
        self.open.as_ref().ok_or(CoreError::NotSignedIn)
    }

    fn save(&mut self, mut change: Change, replaces: Option<u32>) -> Result<SaveResult> {
        let sent = self.opened()?.send(&change);
        let sent = sent.map_err(|failure| self.report(&failure))?;
        let open = self.open.as_mut().ok_or(CoreError::NotSignedIn)?;
        if let (Some(id), Sent::Saved | Sent::Unanswered) = (replaces, &sent) {
            open.waiting.remove(&id);
        }
        let result = match sent {
            Sent::Saved => {
                let mut view = lock(&self.view);
                let synced = open.calendars.get_mut(&change.calendar);
                if let Some((synced, shown)) = synced.zip(view.calendars.get_mut(&change.calendar))
                {
                    for item in &change.items {
                        take_in(item, synced, shown);
                    }
                }
                drop(view);
                open.store_items(&change.calendar, &change.items);
                SaveResult::Saved
            }
            Sent::Conflict => self.conflict(),
            Sent::Refused(reason) => refused(reason),
            Sent::Unanswered => {
                let id = open.next_change;
                open.next_change += 1;
                let change_id = format!("{CHANGE_ID}{id}");
                change.shown.change_id.clone_from(&change_id);
                open.waiting.insert(id, change);
                // The next sync may find it.
                open.due = Some(Instant::now());
                SaveResult::Waiting { change_id }
            }
        };
        self.show_waiting();
        Ok(result)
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

    fn show_waiting(&self) {
        if let Some(open) = &self.open {
            show(&open.waiting, &mut lock(&self.view));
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
                    let mut view = lock(&self.view);
                    let is_first = std::mem::replace(&mut view.is_from_disk, false);
                    let behind = view.behind.clone();
                    drop(view);
                    let left: Vec<String> = behind.into_iter().flatten().collect();
                    let quiet = left.is_empty();
                    open.round = Some(Round {
                        left,
                        failed: false,
                    });
                    if changed || is_first {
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
                if let Some(behind) = &mut lock(&self.view).behind {
                    behind.remove(uid);
                }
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
            self.show_waiting();
            self.tell(&[CoreChange::Sync]);
        }
    }

    fn finish(&mut self, round: &Round) {
        if round.failed {
            self.stop(&Failure::Other);
            return;
        }
        self.pause();
        if let Some(open) = &mut self.open {
            open.copy.set_last_synced(now());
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
        match failure {
            Failure::Offline => self.set_phase(SyncPhase::Offline),
            Failure::Other => self.set_phase(SyncPhase::Failed),
            Failure::SessionEnded => {
                if let Some(open) = &mut self.open {
                    open.due = None;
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
        for (uid, stored) in contents.collections {
            let loaded = contained(|| self.load_calendar(&uid, &stored)).flatten();
            let Some((mut synced, mut shown)) = loaded else {
                lost.push(uid);
                continue;
            };
            let items = contained(|| self.load_items(&mut synced, &mut shown, &stored.items));
            if items.flatten().is_none() {
                synced.items.clear();
                synced.stoken = None;
                shown.events.clear();
                unread.push(uid.clone());
            }
            if stored.behind || synced.stoken.is_none() {
                behind.insert(uid.clone());
            }
            self.calendars.insert(uid.clone(), synced);
            view.calendars.insert(uid, shown);
        }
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

    /// `None` if it is not what was stored, or its key is not the one that is known.
    fn load_calendar(
        &self,
        uid: &str,
        stored: &StoredCollection,
    ) -> Option<(Synced, CalendarView)> {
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
        let mut shown = CalendarView::default();
        describe(&collection, &mut shown);
        let synced = Synced {
            collection,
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
        shown: &mut CalendarView,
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

    /// Stores what is here now of these items of a calendar.
    fn store_items(&mut self, calendar: &str, items: &[Item]) {
        let (Some(synced), Ok(manager)) = (self.calendars.get(calendar), self.items_of(calendar))
        else {
            return;
        };
        let uids = items.iter().map(Item::uid);
        self.copy
            .write(|copy| write_items(copy, &manager, synced, uids));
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

        let mut shared = lock(view);
        let view = &mut *shared;
        let behind = view.behind.get_or_insert_default();
        let mut changed = false;
        let (mut listed, mut gone) = (Vec::new(), Vec::new());
        if complete {
            for uid in self.calendars.keys() {
                latest.entry(uid.clone()).or_insert(None);
            }
        }
        for (uid, collection) in latest {
            // A server can list a collection without its type, which is then in the collection.
            let live = collection.filter(|collection| {
                !collection.is_deleted()
                    && birthdays(collection) != Some(Birthdays::Retired)
                    && contained(|| collection.collection_type())
                        .is_some_and(|kind| kind.is_ok_and(|kind| kind == CALENDAR))
            });
            let Some(collection) = live else {
                behind.remove(&uid);
                changed |= self.calendars.remove(&uid).is_some();
                view.calendars.remove(&uid);
                gone.push(uid);
                continue;
            };
            let shown = view.calendars.entry(uid.clone()).or_default();
            changed |= describe(&collection, shown) || !self.calendars.contains_key(&uid);
            behind.insert(uid.clone());
            listed.push(uid.clone());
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
        drop(shared);
        if stoken != self.stoken || !listed.is_empty() || !gone.is_empty() {
            // In one step: the server does not list them again for this `stoken`.
            let calendars = &self.calendars;
            self.copy.write(|copy| {
                for uid in &gone {
                    copy.remove_collection(uid)?;
                }
                for uid in &listed {
                    let record = manager.cache_save_with_content(&calendars[uid].collection);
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
            (self.calendars.get_mut(uid), view.calendars.get_mut(uid))
        else {
            return Err(Failure::Other);
        };
        let Some(list) = list else {
            // The server has forgotten that point, so everything is read again.
            synced.stoken = None;
            synced.unseen = synced.items.keys().cloned().collect();
            drop(view);
            self.copy.write(|copy| {
                copy.remove_items(uid)?;
                copy.set_read(uid, None, false)
            });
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
        let waiting = self.waiting.len();
        for item in list.data() {
            synced.unseen.remove(item.uid());
            changed |= take_in(item, synced, shown);
            // The items of a change are saved together, so finding one is enough.
            self.waiting.retain(|_, change| {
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
        drop(view);
        let synced = &*synced;
        self.copy.write(|copy| {
            write_items(copy, &manager, synced, list.data().iter().map(Item::uid))?;
            copy.set_read(uid, synced.stoken.as_deref(), list.done())
        });
        Ok(Page {
            changed,
            settled: self.waiting.len() < waiting,
            done: list.done(),
        })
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
    fn item_at(
        &self,
        view: &SharedView,
        calendar: &str,
        uid: &str,
        revision: &str,
    ) -> Result<Option<(Item, String)>> {
        let synced = self.calendars.get(calendar);
        let item = synced.and_then(|synced| synced.items.get(uid));
        let item = item.ok_or_else(|| lock(view).absent(calendar))?;
        if item.etag() != revision {
            return Ok(None);
        }
        let content = content_of(item)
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
            (Failure::Other, _) => Ok(Sent::Refused(RefusalReason::Server)),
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
    // An item that cannot be read must not hide the others.
    let content = content_of(item).filter(|_| !item.is_deleted());
    let Some(content) = content else {
        synced.items.remove(uid);
        return shown.events.remove(uid).is_some();
    };
    synced.items.insert(uid.to_owned(), item.clone());
    let Some(event) = Event::read(&String::from_utf8_lossy(&content)) else {
        return shown.events.remove(uid).is_some();
    };
    let stored = StoredEvent {
        revision: item.etag().to_owned(),
        event,
    };
    shown.events.insert(uid.to_owned(), stored);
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

fn set_content(item: &mut Item, content: &str) -> Result<()> {
    item.set_content(content.as_bytes())
        .map_err(|_| internal("the event cannot be encrypted"))
}

fn count(waiting: &BTreeMap<u32, Change>) -> i32 {
    i32::try_from(waiting.len()).unwrap_or(i32::MAX)
}

fn show(waiting: &BTreeMap<u32, Change>, view: &mut View) {
    view.sync.waiting_changes = count(waiting);
    let shown = waiting.values().map(|change| change.shown.clone());
    view.waiting = shown.collect();
}

fn read_change_id(id: &str) -> Result<u32> {
    let number = id.strip_prefix(CHANGE_ID);
    number
        .and_then(|number| number.parse().ok())
        .ok_or(CoreError::NotFound)
}

fn shown(
    title: String,
    occurrence_id: Option<&str>,
    scope: EditScope,
    draft: Option<EventDraft>,
) -> WaitingChange {
    WaitingChange {
        change_id: String::new(),
        state: WaitingState::Waiting,
        stored: false,
        title,
        content: WaitingContent::ForEvent {
            occurrence_id: occurrence_id.map(str::to_owned),
            scope,
            draft,
        },
    }
}

fn refused(reason: RefusalReason) -> SaveResult {
    SaveResult::Refused {
        reason,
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
        && birthdays(collection).is_none();
    let same = shown.name == name && shown.color == color && shown.can_write == can_write;
    shown.name = name;
    shown.color = color;
    shown.can_write = can_write;
    !same
}

#[derive(Debug, PartialEq, Eq)]
enum Birthdays {
    Active,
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
    } else {
        Birthdays::Active
    })
}

fn internal(detail: &str) -> CoreError {
    CoreError::Internal {
        detail: detail.to_owned(),
    }
}

#[cfg(test)]
mod offline_tests;

#[cfg(test)]
mod tests {
    use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};
    use std::sync::{mpsc, Mutex};

    use serde::Serialize;
    use serde_bytes::ByteBuf;

    use super::*;
    use crate::admission::tests::{json, proof, summary, whoami};
    use crate::files::tests::Folder;
    use crate::sign_in::tests::{challenge, encoded, login, Reply, PASSWORD, SALT};
    use crate::transport::script::{answer, Script};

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
        let expired = || [answer(401, &[]), renewed(), list(Vec::new())];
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
        let marker = |v: &str, state: &str| {
            let text = format!(r#"{{"type":"silentsuite.birthdays","v":{v},"state":"{state}"}}"#);
            read_marker(text.as_bytes())
        };
        assert_eq!(marker("1", "active"), Some(Birthdays::Active));
        assert_eq!(marker("1", "retired"), Some(Birthdays::Retired));
        // What this app does not know is shown, but not changed.
        assert_eq!(marker("2", "retired"), Some(Birthdays::Active));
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
            calendar: "calendar".to_owned(),
            items: Vec::new(),
            bases: Vec::new(),
            shown: shown("Waiting".to_owned(), None, ALL, None),
        };
        let open = account.open.as_mut().unwrap();
        open.waiting.insert(1, waiting);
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
        assert_eq!(account.open.as_ref().unwrap().waiting.len(), 1);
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
        let answers = [
            [whoami(), proof(), summary(false)],
            [whoami(), proof(), summary(true)],
            [whoami(), proof(), json(503, "")],
            [whoami(), proof(), json(404, "")],
            [challenge(&SALT), login(), whoami()],
            [proof(), summary(false), json(200, "")],
        ];
        let (mut account, _, http) = hosted(answers.into_iter().flatten(), &store);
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
        assert_eq!(account.open.as_ref().unwrap().waiting.len(), 1);
        // The old answer does not count any more at the next start.
        assert_eq!(store.admission(), None);

        // Signing in again also ends the old session, which the server still accepts.
        let step = account.sign_in(&ServerChoice::Hosted, "ada", PASSWORD.clone(), true);
        assert_eq!(step, Ok(SignInStep::Done));
        assert_eq!(access(&account), Some(AccountAccess::ReadWrite));
        assert_eq!(account.open.as_ref().unwrap().waiting.len(), 1);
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
        let answers = [whoami(), proof(), json(404, ""), json(200, "")];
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
        let refused = [whoami(), proof(), json(404, "")];
        assert_eq!(start(refused), [read_write, None]);
        assert_eq!(start(without_billing()), [unconfirmed; 2]);
    }
}

//! The signed-in account: its session, and what the core reads from the server.
//!
//! It works in small steps on the core's thread, so that something the user does waits for one
//! answer from the server at most, not for a whole sync.

use std::collections::{BTreeMap, BTreeSet, HashSet};
use std::path::PathBuf;
use std::rc::Rc;
use std::sync::mpsc::Sender;
use std::time::{Duration, Instant, SystemTime};

use etebase::error::Error as SdkError;
use etebase::{Collection, CollectionAccessLevel, FetchOptions};

use crate::days::invalid;
use crate::event::Event;
use crate::pins::{self, Pins};
use crate::server::Server;
use crate::sign_in::SignIn;
use crate::transport::{Http, Session};
use crate::types::*;
use crate::view::{CalendarView, SharedView, StoredEvent, View};
use crate::{lock, Result, ACCOUNT_CHANGES};

const CALENDAR: &str = "etebase.vevent";
/// How often the server is asked for changes, as in the web app.
const PAUSE: Duration = Duration::from_secs(30);
const ITEMS_IN_A_PAGE: usize = 200;
const MOST_COLLECTION_PAGES: usize = 1000;

pub(crate) struct RealAccount {
    http: Rc<dyn Http>,
    data_folder: PathBuf,
    view: SharedView,
    changes: Sender<CoreChange>,
    signing_in: SignIn,
    open: Option<Open>,
}

struct Open {
    account: etebase::Account,
    session: Rc<Session>,
    pins: Pins,
    /// How far the list of calendars was read.
    stoken: Option<String>,
    calendars: BTreeMap<String, Synced>,
    /// Calendars with changes that are not here yet.
    behind: BTreeSet<String>,
    round: Option<Round>,
    /// When to go on. `None` after the session has ended.
    due: Option<Instant>,
}

struct Synced {
    collection: Collection,
    /// How far its items were read.
    stoken: Option<String>,
    /// While everything is read again: what was here before and has not come again.
    unseen: HashSet<String>,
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
    done: bool,
}

impl RealAccount {
    pub(crate) fn new(
        http: Rc<dyn Http>,
        data_folder: PathBuf,
        view: SharedView,
        changes: Sender<CoreChange>,
    ) -> Result<Self> {
        etebase::init().map_err(|_| internal("the encryption library cannot start"))?;
        Ok(Self {
            signing_in: SignIn::new(http.clone()),
            http,
            data_folder,
            view,
            changes,
            open: None,
        })
    }

    pub(crate) fn sign_in(
        &mut self,
        server: &ServerChoice,
        username: &str,
        password: String,
    ) -> Result<SignInStep> {
        self.signing_in.cancel();
        if matches!(lock(&self.view).session, SessionState::SignedIn { .. }) {
            return Err(invalid("sign out first"));
        }
        let server = Server::choose(server)?;
        let username = username.trim();
        if username.is_empty() || password.is_empty() {
            return Err(CoreError::WrongCredentials);
        }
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
        // The session is not stored yet, so it ends with the app.
        let (account, session) = signed_in.open(self.http.clone(), Box::new(|_| {}))?;
        let server = &signed_in.server;
        let pins = {
            let identity = account
                .invitation_manager()
                .map_err(|_| internal("the account has no usable identity"))?;
            Pins::new(&self.data_folder, &server.url, identity.pubkey())
        };
        *lock(&self.view) = View {
            session: SessionState::SignedIn {
                username: signed_in.username.clone(),
                server_url: server.url.as_str().trim_end_matches('/').to_owned(),
                hosted: server.hosted,
                // Nothing asks the hosted service about the account yet.
                access: if server.hosted {
                    AccountAccess::Unconfirmed
                } else {
                    AccountAccess::ReadWrite
                },
            },
            ..View::default()
        };
        self.open = Some(Open {
            account,
            session,
            pins,
            stoken: None,
            calendars: BTreeMap::new(),
            behind: BTreeSet::new(),
            round: None,
            due: Some(Instant::now()),
        });
        lock(&self.view).sync.phase = SyncPhase::Syncing;
        self.tell(ACCOUNT_CHANGES);
        Ok(())
    }

    /// Only the key pins stay on this device.
    pub(crate) fn sign_out(&mut self) {
        self.signing_in.cancel();
        let open = self.open.take();
        *lock(&self.view) = View::default();
        self.tell(ACCOUNT_CHANGES);
        // Last, because the server may take long to answer or not be there.
        if let Some(open) = open {
            open.session.log_out();
        }
    }

    pub(crate) fn sync_now(&mut self) -> Result<()> {
        let open = self.open.as_mut().ok_or(CoreError::NotSignedIn)?;
        if open.due.is_none() {
            return Err(CoreError::SessionEnded);
        }
        open.due = Some(Instant::now());
        self.set_phase(SyncPhase::Syncing);
        Ok(())
    }

    /// When [`Self::step`] is to be called next.
    pub(crate) fn due(&self) -> Option<Instant> {
        self.open.as_ref()?.due
    }

    /// Goes on with the sync, or starts one.
    pub(crate) fn step(&mut self) {
        let Some(open) = self.open.as_mut() else {
            return;
        };
        let Some(mut round) = open.round.take() else {
            match open.list_calendars(&self.view) {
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
        let page = open.next_page(uid, &self.view);
        let changed = matches!(page, Ok(Page { changed: true, .. }));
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
                    && collection
                        .collection_type()
                        .is_ok_and(|kind| kind == CALENDAR)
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
            let (stoken, unseen) = match self.calendars.remove(&uid) {
                Some(known) => (known.stoken, known.unseen),
                None => (None, HashSet::new()),
            };
            self.calendars.insert(
                uid,
                Synced {
                    collection,
                    stoken,
                    unseen,
                },
            );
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
            synced.unseen = shown.events.keys().cloned().collect();
            return Ok(Page {
                changed: false,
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
            // An item that cannot be read must not hide the others.
            let event = (!item.is_deleted())
                .then(|| item.content().ok())
                .flatten()
                .and_then(|content| Event::read(&String::from_utf8_lossy(&content)));
            changed |= match event {
                Some(event) => {
                    let stored = StoredEvent {
                        revision: item.etag().to_owned(),
                        event,
                    };
                    shown.events.insert(item.uid().to_owned(), stored);
                    true
                }
                None => shown.events.remove(item.uid()).is_some(),
            };
        }
        if list.done() {
            for gone in synced.unseen.drain() {
                changed |= shown.events.remove(&gone).is_some();
            }
        }
        if next.is_some() {
            synced.stoken = next;
        }
        Ok(Page {
            changed,
            done: list.done(),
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

/// The SDK passes the server's code on only as part of a text.
fn is_stale(error: &SdkError) -> bool {
    matches!(error, SdkError::Http(text) if text.contains("Code: 'bad_stoken'"))
}

/// Says whether something in the calendar list changed.
fn describe(collection: &Collection, shown: &mut CalendarView) -> bool {
    let meta = collection.meta().ok();
    let text = |value: Option<&str>| value.unwrap_or_default().to_owned();
    let name = text(meta.as_ref().and_then(|meta| meta.name()));
    let color = text(meta.as_ref().and_then(|meta| meta.color()));
    let can_write = collection.access_level() != CollectionAccessLevel::ReadOnly;
    let same = shown.name == name && shown.color == color && shown.can_write == can_write;
    shown.name = name;
    shown.color = color;
    shown.can_write = can_write;
    !same
}

fn internal(detail: &str) -> CoreError {
    CoreError::Internal {
        detail: detail.to_owned(),
    }
}

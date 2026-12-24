//! The signed-in account: its session, and what the core reads from the server and changes there.
//!
//! It works in small steps on the core's thread, so that something the user does waits for one
//! answer from the server at most, not for a whole sync.

use std::collections::btree_map::Entry;
use std::collections::{BTreeMap, BTreeSet, HashSet};
use std::path::PathBuf;
use std::rc::Rc;
use std::sync::mpsc::Sender;
use std::time::{Duration, Instant, SystemTime};

use etebase::error::Error as SdkError;
use etebase::managers::ItemManager;
use etebase::{Collection, CollectionAccessLevel, FetchOptions, Item, ItemMetadata};
use jiff::tz::TimeZone;

use crate::days::{check, invalid};
use crate::event::edit::{self, Edited, Stamp};
use crate::event::Event;
use crate::pins::{self, Pins};
use crate::server::Server;
use crate::sign_in::SignIn;
use crate::transport::{Http, Session};
use crate::types::*;
use crate::view::{read_id, CalendarView, SharedView, StoredEvent, View};
use crate::{contained, lock, Result, ACCOUNT_CHANGES};

const CALENDAR: &str = "etebase.vevent";
/// In the content of a calendar that the web app fills with the birthdays of the contacts.
const BIRTHDAYS: &str = "\"silentsuite.birthdays\"";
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
    /// The server and the public key of the account's identity.
    owner: (String, Vec<u8>),
    session: Rc<Session>,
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
    title: String,
    /// `None` for a deletion.
    draft: Option<EventDraft>,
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
        let identity = account
            .invitation_manager()
            .map_err(|_| internal("the account has no usable identity"))?;
        let pins = Pins::new(&self.data_folder, &server.url, identity.pubkey());
        let owner = (server.url.to_string(), identity.pubkey().to_vec());
        // After the session ended, the user signs in again and goes on.
        let mut before = self.open.take();
        let (unconfirmed, next_save) = match &mut before {
            Some(old) if old.owner == owner => {
                (std::mem::take(&mut old.unconfirmed), old.next_save)
            }
            Some(old) if !old.unconfirmed.is_empty() => {
                let count = count(&old.unconfirmed);
                self.open = before;
                session.log_out();
                return Err(CoreError::WaitingChanges { count });
            }
            _ => (BTreeMap::new(), 1),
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
            owner,
            session,
            pins,
            stoken: None,
            calendars: BTreeMap::new(),
            behind: BTreeSet::new(),
            round: None,
            unconfirmed,
            next_save,
            due: Some(Instant::now()),
        });
        self.show_unconfirmed();
        lock(&self.view).sync.phase = SyncPhase::Syncing;
        self.tell(ACCOUNT_CHANGES);
        Ok(())
    }

    /// Only the key pins stay on this device.
    pub(crate) fn sign_out(&mut self, discard_waiting_changes: bool) -> Result<()> {
        if let Some(open) = &self.open {
            if !open.unconfirmed.is_empty() && !discard_waiting_changes {
                return Err(CoreError::WaitingChanges {
                    count: count(&open.unconfirmed),
                });
            }
        }
        self.signing_in.cancel();
        let open = self.open.take();
        *lock(&self.view) = View::default();
        self.tell(ACCOUNT_CHANGES);
        // Last, because the server may take long to answer or not be there.
        if let Some(open) = open {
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
            title: draft.title.clone(),
            draft: Some(draft.clone()),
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
            title: draft.title.clone(),
            draft: Some(draft.clone()),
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
            title: title?,
            draft: None,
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

    fn save(&mut self, change: Change) -> Result<SaveResult> {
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
            .iter()
            .map(|(save_id, change)| UnconfirmedSave {
                save_id: save_id.clone(),
                title: change.title.clone(),
                draft: change.draft.clone(),
            })
            .collect();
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
    use std::sync::mpsc;

    use serde::Serialize;
    use serde_bytes::ByteBuf;

    use super::*;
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

    fn signed_in(lists: impl IntoIterator<Item = Reply>) -> RealAccount {
        let http = Script::new([challenge(&SALT), login()].into_iter().chain(lists));
        // Nothing is written there, because no list has a key to keep.
        let folder = std::env::temp_dir().join("silentsuite-core-account");
        let (changes, _) = mpsc::channel();
        let mut account = RealAccount::new(http, folder, SharedView::default(), changes).unwrap();
        let server = ServerChoice::SelfHosted {
            url: "https://sync.example.com".to_owned(),
        };
        let step = account.sign_in(&server, "ada", PASSWORD.clone());
        assert_eq!(step, Ok(SignInStep::Done));
        account
    }

    fn phase(account: &RealAccount) -> SyncPhase {
        lock(&account.view).sync.phase
    }

    #[test]
    fn a_damaged_list_of_calendars_fails_only_this_sync() {
        let mut account = signed_in([list(vec![cut_short()]), list(Vec::new())]);
        let waiting = Change {
            calendar: "calendar".to_owned(),
            items: Vec::new(),
            bases: Vec::new(),
            title: "Waiting".to_owned(),
            draft: None,
        };
        let open = account.open.as_mut().unwrap();
        open.unconfirmed.insert("save-1".to_owned(), waiting);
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
}

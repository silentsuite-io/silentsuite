//! The shared core of the SilentSuite desktop apps. The interface is provisional.
//!
//! An app holds one [`CoreClient`] and draws what it returns. No call blocks: each hands its work
//! to the core's own thread and is awaited. A [`ChangeListener`] says when to read again.

mod account;
mod admission;
mod days;
mod event;
mod fake;
mod ical;
mod pins;
#[allow(dead_code)] // A part is for ending a series, which the interface cannot ask for yet.
mod recurrence;
mod server;
mod sign_in;
mod transport;
mod types;
mod view;
mod zones;

use std::panic::{catch_unwind, AssertUnwindSafe};
use std::path::PathBuf;
use std::rc::Rc;
use std::sync::mpsc::{self, Receiver, RecvTimeoutError, Sender};
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};
use std::thread;
use std::time::{Duration, Instant, SystemTime};

use account::RealAccount;
use fake::FakeAccount;
use futures_channel::oneshot;
use jiff::tz::TimeZone;
use server::Hosted;
use transport::HttpClient;
pub use types::*;
use url::Url;
use view::{SharedView, View};

uniffi::setup_scaffolding!();

type Result<T> = std::result::Result<T, CoreError>;
type Job = Box<dyn FnOnce(&mut Worker) + Send>;
type Read = Box<dyn FnOnce(&View) + Send>;
type Listener = Arc<Mutex<Option<Arc<dyn ChangeListener>>>>;

const ACCOUNT_CHANGES: &[CoreChange] = &[
    CoreChange::Session,
    CoreChange::Calendars,
    CoreChange::Events,
    CoreChange::Sync,
];
const EVENT_CHANGES: &[CoreChange] = &[CoreChange::Events, CoreChange::Sync];

/// Called on a thread of the core, never on the caller's. It may call the core. What it throws is dropped.
#[uniffi::export(rust, foreign)]
pub trait ChangeListener: Send + Sync {
    fn changed(&self, change: CoreChange);
}

/// Where the app keeps the session, in the system's protected store and never in a plain file. It is
/// one secret, whose content only the core understands. The core calls it on its own thread, where a
/// call may wait for the user.
#[uniffi::export(rust, foreign)]
pub trait SecretStore: Send + Sync {
    /// Nothing if nothing is stored. If it throws, the app starts signed out, and what is stored
    /// stays until the next sign-in replaces it.
    fn load(&self) -> std::result::Result<Option<Vec<u8>>, SecretStoreError>;

    /// Replaces what is stored. Called after a sign-in with `remember`, and each time the session is
    /// renewed, which makes the stored one useless. If it throws, the session goes on until the app
    /// ends, and the user has to sign in at the next start.
    fn save(&self, secret: Vec<u8>) -> std::result::Result<(), SecretStoreError>;

    /// Called when the user signs out, and after a sign-in without `remember`. Nothing stored is no
    /// error. If it throws at sign-out, the server is asked to end the session, which makes the
    /// stored one useless. If that fails too, or if an older session is stored that was never
    /// replaced, `sign_out` throws `SessionStillStored`.
    fn delete(&self) -> std::result::Result<(), SecretStoreError>;
}

/// Work that was started goes on when the app stops waiting for it.
#[derive(uniffi::Object)]
pub struct CoreClient {
    jobs: Sender<Job>,
    /// Reads of the real account, on a thread of their own because the core's thread can wait for
    /// the server.
    reads: Option<Sender<Read>>,
    listener: Listener,
}

/// Lives on the core's thread. Etebase objects cannot leave the thread they are used on, so the
/// account stays here and only plain values cross to the apps.
struct Worker {
    account: Account,
    changes: Sender<CoreChange>,
}

enum Account {
    Fake(Box<FakeAccount>),
    /// It tells of its changes itself.
    Real(Box<RealAccount>),
}

#[uniffi::export]
impl CoreClient {
    /// A signed-in account with made-up calendars around `today`, kept in memory only. It never
    /// uses the network.
    ///
    /// To try the other cases: signing in takes any name, the password `wrong` is refused, and the
    /// name `two-factor` needs the code `123456`. The names `no-access`, `read-only` and
    /// `unconfirmed` are such accounts on the hosted service.
    ///
    /// Saving an event with one of these titles gives that result:
    /// - `refused`
    /// - `conflict`: for an event that exists, the other version is there two seconds later.
    /// - `unconfirmed`: trying it again saves it.
    /// - `unconfirmed conflict`: trying it again finds a conflict.
    /// - `unconfirmed found`: a sync finds five seconds later that it was saved.
    /// - `ended`: the session ends, and nothing is saved.
    #[uniffi::constructor]
    pub fn fake(today: CivilDate) -> Result<Arc<Self>> {
        Self::start(None, move |_| {
            FakeAccount::new(today).map(|account| Account::Fake(Box::new(account)))
        })
    }

    /// The real core. It returns before the stored session is read, with the state `Opening`. Calls
    /// that need the core's thread, such as `sign_in`, wait until then.
    ///
    /// `data_folder` is this app's own folder for data of this user on this device. Only one
    /// client may use it at a time, so the app must not run twice.
    #[uniffi::constructor]
    pub fn open(data_folder: String, secrets: Arc<dyn SecretStore>) -> Result<Arc<Self>> {
        Self::open_at(data_folder, secrets, Hosted::default())
    }

    pub async fn session_state(&self) -> Result<SessionState> {
        self.read(
            |fake| Ok(fake.session.clone()),
            |view| Ok(view.session.clone()),
        )
        .await
    }

    /// Never creates an account. With `remember` false the session is not stored and ends with the
    /// app. A sign-in that waits for a code is dropped by the next `sign_in` or `sign_out`.
    ///
    /// On the hosted service this and `confirm_two_factor` throw `NoHostedAccess` if the account
    /// may not be used, for example because its sign-up was never finished.
    ///
    /// The password is an argument, not a record field, because generated C# records print
    /// their fields.
    pub async fn sign_in(
        &self,
        server: ServerChoice,
        username: String,
        password: String,
        remember: bool,
    ) -> Result<SignInStep> {
        self.run(move |worker| {
            let account = match &mut worker.account {
                Account::Fake(account) => account,
                Account::Real(account) => {
                    return account.sign_in(&server, &username, password, remember)
                }
            };
            let step = account.sign_in(server, username, &password)?;
            if step == SignInStep::Done {
                worker.changed(ACCOUNT_CHANGES);
            }
            Ok(step)
        })
        .await
    }

    /// After a wrong code the sign-in still waits, so the user can try again.
    pub async fn confirm_two_factor(&self, method: TwoFactorMethod, code: String) -> Result<()> {
        self.run(move |worker| {
            match &mut worker.account {
                Account::Fake(account) => account.confirm_two_factor(method, &code)?,
                Account::Real(account) => return account.confirm_two_factor(method, &code),
            }
            worker.changed(ACCOUNT_CHANGES);
            Ok(())
        })
        .await
    }

    /// Removes the account's data from this device. Fails with `WaitingChanges` while there are
    /// changes the server has not confirmed, unless `discard_waiting_changes` is true.
    pub async fn sign_out(&self, discard_waiting_changes: bool) -> Result<()> {
        self.run(move |worker| {
            match &mut worker.account {
                Account::Fake(account) => account.sign_out(discard_waiting_changes)?,
                Account::Real(account) => return account.sign_out(discard_waiting_changes),
            }
            worker.changed(ACCOUNT_CHANGES);
            Ok(())
        })
        .await
    }

    pub async fn calendars(&self) -> Result<Vec<Calendar>> {
        self.read(|fake| fake.calendars(), |view| view.calendars())
            .await
    }

    /// What takes place on `day_count` days from `first_day` on, seen in `display_zone` (see
    /// `device_zone`). One entry for each day, also for an empty one. This one call serves the
    /// month grid (42 days), the week and the agenda.
    pub async fn days(
        &self,
        first_day: CivilDate,
        day_count: i32,
        display_zone: String,
    ) -> Result<Vec<DayEvents>> {
        let zone = display_zone.clone();
        self.read(
            move |fake| fake.days(first_day, day_count, &zone),
            move |view| view.days(first_day, day_count, &display_zone),
        )
        .await
    }

    /// For the editor. The draft has the dates of this occurrence, not of the first one.
    pub async fn event_details(&self, occurrence_id: String) -> Result<EventDetails> {
        let id = occurrence_id.clone();
        self.read(
            move |fake| fake.event_details(&id),
            move |view| view.event_details(&occurrence_id, &TimeZone::system()),
        )
        .await
    }

    pub async fn create_event(&self, draft: EventDraft) -> Result<SaveResult> {
        self.save(move |account| account.create_event(draft)).await
    }

    /// Saves the draft over the revision the editor read. What the user did not change stays as it
    /// is stored.
    ///
    /// With `AllOccurrences`, moving the opened occurrence moves the series by the same amount.
    /// Occurrences that were changed on their own earlier keep their own time and texts, even the
    /// opened one. A series on one weekday then takes place on the new one. If the series is on several
    /// weekdays, or repeats in a way the editor cannot show, a move to another day is refused with
    /// `RepeatDaysFixed`, unless the user has changed the weekdays as well. A new time of day is
    /// possible for editable series.
    ///
    /// With `ThisOccurrence`, the repeat rule cannot change, and the occurrence becomes an event of
    /// its own. `Unsupported` for one occurrence of an event with guests, and for moving an event to
    /// another calendar. Events with RDATE but no RRULE return `Unsupported` in both scopes
    /// because only their first date is shown. With both RDATE and RRULE, changing the repeat
    /// rule returns `Unsupported` to protect the extra dates.
    pub async fn update_event(
        &self,
        occurrence_id: String,
        revision: String,
        draft: EventDraft,
        scope: EditScope,
    ) -> Result<SaveResult> {
        self.save(move |account| account.update_event(&occurrence_id, &revision, draft, scope))
            .await
    }

    /// Events with RDATE but no RRULE return `Unsupported` in both scopes.
    pub async fn delete_event(
        &self,
        occurrence_id: String,
        revision: String,
        scope: EditScope,
    ) -> Result<SaveResult> {
        self.save(move |account| account.delete_event(&occurrence_id, &revision, scope))
            .await
    }

    /// Finds out whether an `Unconfirmed` change reached the server and sends it again only if it
    /// did not. After any answer but `Saved` the change stays in `unconfirmed_saves`.
    pub async fn retry_save(&self, save_id: String) -> Result<SaveResult> {
        self.save(move |account| account.retry_save(&save_id)).await
    }

    /// The changes that got no answer when they were saved. Each stays until it is found on the
    /// server, by `retry_save` or a sync, or until `dismiss_save`. A sync never sends one again: the
    /// event may have changed since, so that is for the user to decide. They are gone when the app is
    /// closed.
    pub async fn unconfirmed_saves(&self) -> Result<Vec<UnconfirmedSave>> {
        self.read(
            |fake| Ok(fake.unconfirmed_saves()),
            |view| Ok(view.unconfirmed.clone()),
        )
        .await
    }

    /// Forgets one of the `unconfirmed_saves` and its draft, once the user no longer needs them. It
    /// changes nothing on the server.
    pub async fn dismiss_save(&self, save_id: String) -> Result<()> {
        self.run(move |worker| {
            match &mut worker.account {
                Account::Fake(account) => account.dismiss_save(&save_id)?,
                Account::Real(account) => account.dismiss_save(&save_id)?,
            }
            worker.changed(&[CoreChange::Sync]);
            Ok(())
        })
        .await
    }

    pub async fn sync_status(&self) -> Result<SyncStatus> {
        self.read(|fake| Ok(fake.sync.clone()), |view| Ok(view.sync.clone()))
            .await
    }

    /// Starts a sync and returns before it is done. The listener hears how it goes. A hosted account
    /// that cannot make changes is checked again as well, in case the user has just paid.
    pub async fn sync_now(&self) -> Result<()> {
        let jobs = self.jobs.clone();
        self.run(move |worker| {
            let account = match &mut worker.account {
                Account::Fake(account) => account,
                Account::Real(account) => return account.sync_now(),
            };
            account.require_session()?;
            if account.sync.phase == SyncPhase::Syncing {
                return Ok(());
            }
            account.sync.phase = SyncPhase::Syncing;
            worker.changed(&[CoreChange::Sync]);
            start("core-fake-sync", move || {
                thread::sleep(Duration::from_millis(300));
                let _ = jobs.send(Box::new(Worker::end_fake_sync));
            })
        })
        .await
    }

    /// Replaces the previous listener. The core keeps it until `clear_listener`.
    pub fn set_listener(&self, listener: Arc<dyn ChangeListener>) {
        *lock(&self.listener) = Some(listener);
    }

    pub fn clear_listener(&self) {
        *lock(&self.listener) = None;
    }
}

impl CoreClient {
    /// `open` with a hosted service of the tests. Not part of the interface for the apps.
    #[doc(hidden)]
    pub fn open_for_tests(
        data_folder: String,
        secrets: Arc<dyn SecretStore>,
        hosted_sync: &str,
        billing: &str,
    ) -> Result<Arc<Self>> {
        let url = |address| {
            Url::parse(address).map_err(|_| CoreError::InvalidServer {
                detail: "not a web address".to_owned(),
            })
        };
        let hosted = Hosted {
            sync: url(hosted_sync)?,
            billing: url(billing)?,
        };
        Self::open_at(data_folder, secrets, hosted)
    }

    fn open_at(
        data_folder: String,
        secrets: Arc<dyn SecretStore>,
        hosted: Hosted,
    ) -> Result<Arc<Self>> {
        let view = SharedView::default();
        lock(&view).session = SessionState::Opening;
        let shown = view.clone();
        let (reads, waiting_reads) = mpsc::channel::<Read>();
        start("core-reads", move || {
            for read in waiting_reads {
                contained(|| read(&lock(&shown)));
            }
        })?;
        Self::start(Some(reads), move |changes| {
            let http = HttpClient::new(false).map_err(|detail| CoreError::Internal { detail })?;
            let folder = PathBuf::from(data_folder);
            RealAccount::new(
                Rc::new(http),
                folder,
                hosted,
                secrets,
                view,
                changes.clone(),
            )
            .map(|account| Account::Real(Box::new(account)))
        })
    }

    /// `open` runs on the core's thread, which the account never leaves.
    fn start(
        reads: Option<Sender<Read>>,
        open: impl FnOnce(&Sender<CoreChange>) -> Result<Account> + Send + 'static,
    ) -> Result<Arc<Self>> {
        let listener = Listener::default();
        let (changes, changes_made) = mpsc::channel();
        let (jobs, waiting_jobs) = mpsc::channel::<Job>();
        let (opened, is_open) = mpsc::channel();
        let told = listener.clone();
        // Two threads: a listener may wait for an answer from the core.
        start("core-changes", move || tell(&told, &changes_made))?;
        start("core", move || match open(&changes) {
            Ok(account) => {
                let _ = opened.send(Ok(()));
                Worker { account, changes }.work(&waiting_jobs);
            }
            Err(error) => {
                let _ = opened.send(Err(error));
            }
        })?;
        is_open.recv().map_err(|_| stopped())??;
        Ok(Arc::new(Self {
            jobs,
            reads,
            listener,
        }))
    }

    async fn read<T: Send + 'static>(
        &self,
        fake: impl FnOnce(&FakeAccount) -> Result<T> + Send + 'static,
        real: impl FnOnce(&View) -> Result<T> + Send + 'static,
    ) -> Result<T> {
        let Some(reads) = &self.reads else {
            return self
                .run(move |worker| match &worker.account {
                    Account::Fake(account) => fake(account),
                    Account::Real(_) => Err(stopped()),
                })
                .await;
        };
        let (reply, answer) = oneshot::channel();
        reads
            .send(Box::new(move |view: &View| {
                let _ = reply.send(real(view));
            }))
            .map_err(|_| stopped())?;
        answer.await.map_err(|_| stopped())?
    }

    async fn run<T: Send + 'static>(
        &self,
        work: impl FnOnce(&mut Worker) -> Result<T> + Send + 'static,
    ) -> Result<T> {
        let (reply, answer) = oneshot::channel();
        self.jobs
            .send(Box::new(move |worker: &mut Worker| {
                let result = contained(|| work(worker)).unwrap_or_else(|| {
                    Err(CoreError::Internal {
                        detail: "the core failed on this call".to_owned(),
                    })
                });
                // The caller may have stopped waiting.
                let _ = reply.send(result);
            }))
            .map_err(|_| stopped())?;
        answer.await.map_err(|_| stopped())?
    }

    async fn save(
        &self,
        change: impl FnOnce(&mut Account) -> Result<SaveResult> + Send + 'static,
    ) -> Result<SaveResult> {
        self.run(move |worker| {
            let result = change(&mut worker.account);
            let is_fake = matches!(worker.account, Account::Fake(_));
            if result.is_ok() {
                worker.changed(EVENT_CHANGES);
            } else if is_fake && result == Err(CoreError::SessionEnded) {
                worker.changed(ACCOUNT_CHANGES);
            }
            result
        })
        .await
    }
}

impl Account {
    fn create_event(&mut self, draft: EventDraft) -> Result<SaveResult> {
        match self {
            Self::Fake(account) => account.create_event(draft),
            Self::Real(account) => account.create_event(&draft),
        }
    }

    fn update_event(
        &mut self,
        occurrence_id: &str,
        revision: &str,
        draft: EventDraft,
        scope: EditScope,
    ) -> Result<SaveResult> {
        match self {
            Self::Fake(account) => account.update_event(occurrence_id, revision, draft, scope),
            Self::Real(account) => account.update_event(occurrence_id, revision, &draft, scope),
        }
    }

    fn delete_event(
        &mut self,
        occurrence_id: &str,
        revision: &str,
        scope: EditScope,
    ) -> Result<SaveResult> {
        match self {
            Self::Fake(account) => account.delete_event(occurrence_id, revision, scope),
            Self::Real(account) => account.delete_event(occurrence_id, revision, scope),
        }
    }

    fn retry_save(&mut self, save_id: &str) -> Result<SaveResult> {
        match self {
            Self::Fake(account) => account.retry_save(save_id),
            Self::Real(account) => account.retry_save(save_id),
        }
    }
}

impl Worker {
    /// Does what the apps ask for, and in between what the account has to do.
    fn work(&mut self, jobs: &Receiver<Job>) {
        if let Account::Real(account) = &mut self.account {
            account.load();
        }
        loop {
            let due = match &self.account {
                Account::Fake(account) => account.due(),
                Account::Real(account) => account.due(),
            };
            let job = match due {
                None => jobs.recv().map_err(|_| RecvTimeoutError::Disconnected),
                // A job that waits already comes first, even when the time is over.
                Some(due) => jobs.recv_timeout(due.saturating_duration_since(Instant::now())),
            };
            match job {
                Ok(job) => job(self),
                Err(RecvTimeoutError::Timeout) => match &mut self.account {
                    Account::Fake(account) => {
                        let changes = account.step();
                        self.changed(changes);
                    }
                    Account::Real(account) => account.step(),
                },
                Err(RecvTimeoutError::Disconnected) => return,
            }
            if let Account::Real(account) = &self.account {
                account.show_remembered();
            }
        }
    }

    fn end_fake_sync(&mut self) {
        let Account::Fake(account) = &mut self.account else {
            return;
        };
        // The user may have signed out meanwhile.
        if account.sync.phase == SyncPhase::Syncing {
            account.sync.phase = SyncPhase::Idle;
            account.sync.last_synced = Some(SystemTime::now());
            self.changed(&[CoreChange::Sync]);
        }
    }

    fn changed(&self, changes: &[CoreChange]) {
        for change in changes {
            let _ = self.changes.send(*change);
        }
    }
}

fn start(name: &str, work: impl FnOnce() + Send + 'static) -> Result<()> {
    thread::Builder::new()
        .name(name.to_owned())
        .spawn(work)
        .map(drop)
        .map_err(|error| CoreError::Internal {
            detail: format!("cannot start a thread: {error}"),
        })
}

fn tell(listener: &Listener, changes: &Receiver<CoreChange>) {
    for change in changes {
        // The lock is not held during the call, so the listener can replace itself.
        let current = lock(listener).clone();
        if let Some(current) = current {
            // UniFFI turns an exception in the app's listener into a panic here. It must not end
            // the thread, or every later change would go unheard.
            contained(|| current.changed(change));
        }
    }
}

/// `None` after a panic. etebase-rs panics on some data that is cut short instead of returning an
/// error, and such data must not end the thread that all calls depend on. The text of a panic goes to
/// the standard error output and has only lengths and places in the code.
fn contained<T>(work: impl FnOnce() -> T) -> Option<T> {
    catch_unwind(AssertUnwindSafe(work)).ok()
}

fn stopped() -> CoreError {
    CoreError::Internal {
        detail: "the core has stopped".to_owned(),
    }
}

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(PoisonError::into_inner)
}

/// The IANA name of this device's time zone, or `UTC` if it has none.
#[uniffi::export]
pub fn device_zone() -> String {
    let zone = TimeZone::system();
    zone.iana_name().unwrap_or("UTC").to_owned()
}

#[cfg(test)]
mod tests;

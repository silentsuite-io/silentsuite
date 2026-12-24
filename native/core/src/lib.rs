//! The shared core of the SilentSuite desktop apps. The interface is provisional.
//!
//! An app holds one [`CoreClient`] and draws what it returns. No call blocks: each hands its work
//! to the core's own thread and is awaited. A [`ChangeListener`] says when to read again.

mod fake;
#[allow(dead_code)] // For the real account, which replaces the fake one.
mod recurrence;
#[allow(dead_code)]
mod server;
#[allow(dead_code)]
mod sign_in;
#[allow(dead_code)]
mod transport;
mod types;
#[allow(dead_code)]
mod zones;

use std::panic::{catch_unwind, AssertUnwindSafe};
use std::sync::mpsc::{self, Receiver, Sender};
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};
use std::thread;
use std::time::{Duration, SystemTime};

use fake::FakeAccount;
use futures_channel::oneshot;
pub use types::*;

uniffi::setup_scaffolding!();

type Result<T> = std::result::Result<T, CoreError>;
type Job = Box<dyn FnOnce(&mut Worker) + Send>;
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

/// Work that was started goes on when the app stops waiting for it.
#[derive(uniffi::Object)]
pub struct CoreClient {
    jobs: Sender<Job>,
    listener: Listener,
}

/// Lives on the core's thread. Etebase objects cannot leave the thread they are used on, so the
/// account stays here and only plain values cross to the apps.
struct Worker {
    account: FakeAccount,
    changes: Sender<CoreChange>,
}

#[uniffi::export]
impl CoreClient {
    /// A signed-in account with made-up calendars around `today`, kept in memory only. It never
    /// uses the network.
    ///
    /// To try the other cases: signing in takes any name, the password `wrong` is refused, and the
    /// name `two-factor` needs the code `123456`. Saving an event titled `conflict`, `refused` or
    /// `unconfirmed` gives that result.
    #[uniffi::constructor]
    pub fn fake(today: CivilDate) -> Result<Arc<Self>> {
        let account = FakeAccount::new(today)?;
        let listener = Listener::default();
        let (changes, changes_made) = mpsc::channel();
        let (jobs, waiting_jobs) = mpsc::channel::<Job>();
        let told = listener.clone();
        // Two threads: a listener may wait for an answer from the core.
        start("core-changes", move || tell(&told, &changes_made))?;
        start("core", move || {
            let mut worker = Worker { account, changes };
            for job in waiting_jobs {
                job(&mut worker);
            }
        })?;
        Ok(Arc::new(Self { jobs, listener }))
    }

    pub async fn session_state(&self) -> Result<SessionState> {
        self.run(|worker| Ok(worker.account.session.clone())).await
    }

    /// Never creates an account. With `remember` false the session ends with the app. A sign-in
    /// that waits for a code is dropped by the next `sign_in` or `sign_out`.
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
            let _ = remember; // The fake keeps no session.
            let step = worker.account.sign_in(server, username, &password)?;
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
            worker.account.confirm_two_factor(method, &code)?;
            worker.changed(ACCOUNT_CHANGES);
            Ok(())
        })
        .await
    }

    /// Removes the account's data from this device. Fails with `WaitingChanges` while there are
    /// changes the server has not confirmed, unless `discard_waiting_changes` is true.
    pub async fn sign_out(&self, discard_waiting_changes: bool) -> Result<()> {
        self.run(move |worker| {
            worker.account.sign_out(discard_waiting_changes)?;
            worker.changed(ACCOUNT_CHANGES);
            Ok(())
        })
        .await
    }

    pub async fn calendars(&self) -> Result<Vec<Calendar>> {
        self.run(|worker| worker.account.calendars()).await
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
        self.run(move |worker| worker.account.days(first_day, day_count, &display_zone))
            .await
    }

    /// For the editor. The draft has the dates of this occurrence, not of the first one.
    pub async fn event_details(&self, occurrence_id: String) -> Result<EventDetails> {
        self.run(move |worker| worker.account.event_details(&occurrence_id))
            .await
    }

    pub async fn create_event(&self, draft: EventDraft) -> Result<SaveResult> {
        self.save(move |account| account.create_event(draft)).await
    }

    /// Saves the whole draft over the revision the editor read. With `AllOccurrences`, moving the
    /// opened occurrence moves every occurrence by the same amount. With `ThisOccurrence`, the
    /// calendar and the repeat rule cannot change.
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
    /// did not.
    pub async fn retry_save(&self, save_id: String) -> Result<SaveResult> {
        self.save(move |account| account.retry_save(&save_id)).await
    }

    /// The changes that got no answer. A sync takes out those it finds on the server. It never sends
    /// one again: the event may have changed since, so that is for the user to decide. They are
    /// gone when the app is closed.
    pub async fn unconfirmed_saves(&self) -> Result<Vec<UnconfirmedSave>> {
        self.run(|worker| Ok(worker.account.unconfirmed_saves()))
            .await
    }

    pub async fn sync_status(&self) -> Result<SyncStatus> {
        self.run(|worker| Ok(worker.account.sync.clone())).await
    }

    /// Starts a sync and returns before it is done. The listener hears how it goes.
    pub async fn sync_now(&self) -> Result<()> {
        let jobs = self.jobs.clone();
        self.run(move |worker| {
            worker.account.require_session()?;
            if worker.account.sync.phase == SyncPhase::Syncing {
                return Ok(());
            }
            worker.account.sync.phase = SyncPhase::Syncing;
            worker.changed(&[CoreChange::Sync]);
            start("core-fake-sync", move || {
                thread::sleep(Duration::from_millis(300));
                let _ = jobs.send(Box::new(|worker: &mut Worker| {
                    // The user may have signed out meanwhile.
                    if worker.account.sync.phase == SyncPhase::Syncing {
                        worker.account.sync.phase = SyncPhase::Idle;
                        worker.account.sync.last_synced = Some(SystemTime::now());
                        worker.changed(&[CoreChange::Sync]);
                    }
                }));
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
    async fn run<T: Send + 'static>(
        &self,
        work: impl FnOnce(&mut Worker) -> Result<T> + Send + 'static,
    ) -> Result<T> {
        let (reply, answer) = oneshot::channel();
        self.jobs
            .send(Box::new(move |worker: &mut Worker| {
                // The caller may have stopped waiting.
                let _ = reply.send(work(worker));
            }))
            .map_err(|_| stopped())?;
        answer.await.map_err(|_| stopped())?
    }

    async fn save(
        &self,
        change: impl FnOnce(&mut FakeAccount) -> Result<SaveResult> + Send + 'static,
    ) -> Result<SaveResult> {
        self.run(move |worker| {
            let result = change(&mut worker.account)?;
            worker.changed(EVENT_CHANGES);
            Ok(result)
        })
        .await
    }
}

impl Worker {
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
            let _ = catch_unwind(AssertUnwindSafe(|| current.changed(change)));
        }
    }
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
    let zone = jiff::tz::TimeZone::system();
    zone.iana_name().unwrap_or("UTC").to_owned()
}

#[cfg(test)]
mod tests;

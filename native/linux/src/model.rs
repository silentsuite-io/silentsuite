//! What the core says about the account and the days on screen.
//!
//! Nothing is read again after a save, a sign-in or a sign-out by the code that asked for it. The
//! core's `ChangeListener` is the only trigger, so a change made by a sync shows the same way.

use std::cell::{Cell, OnceCell, RefCell};
use std::rc::Rc;
use std::sync::Arc;

use gtk::glib;
use silentsuite_core::{
    device_zone, Calendar, ChangeListener, CivilDate, CoreChange, CoreClient, CoreError, DayEvents,
    SessionState, SyncStatus, UnconfirmedSave,
};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Changed {
    Session,
    Calendar,
    Sync,
}

pub struct Model {
    pub client: Arc<CoreClient>,
    /// Nothing until the core has answered for the first time.
    session: RefCell<Option<SessionState>>,
    calendars: RefCell<Vec<Calendar>>,
    days: RefCell<Vec<DayEvents>>,
    sync: RefCell<Option<SyncStatus>>,
    /// Changes the server did not answer. Only the user can have them sent again.
    unconfirmed: RefCell<Vec<UnconfirmedSave>>,
    failed: Cell<bool>,
    shown: Cell<Option<(CivilDate, i32)>>,
    latest_request: Cell<u32>,
    watcher: OnceCell<Box<dyn Fn(Changed)>>,
}

impl Model {
    pub fn new(client: Arc<CoreClient>) -> Rc<Self> {
        Rc::new(Self {
            client,
            session: RefCell::default(),
            calendars: RefCell::default(),
            days: RefCell::default(),
            sync: RefCell::default(),
            unconfirmed: RefCell::default(),
            failed: Cell::default(),
            shown: Cell::default(),
            latest_request: Cell::default(),
            watcher: OnceCell::new(),
        })
    }

    pub fn session(&self) -> Option<SessionState> {
        self.session.borrow().clone()
    }

    pub fn username(&self) -> Option<String> {
        match &*self.session.borrow() {
            Some(
                SessionState::SignedIn { username, .. } | SessionState::Ended { username, .. },
            ) => Some(username.clone()),
            Some(SessionState::Opening | SessionState::SignedOut) | None => None,
        }
    }

    pub fn calendars(&self) -> Vec<Calendar> {
        self.calendars.borrow().clone()
    }

    pub fn days(&self) -> Vec<DayEvents> {
        self.days.borrow().clone()
    }

    pub fn sync(&self) -> Option<SyncStatus> {
        self.sync.borrow().clone()
    }

    pub fn unconfirmed(&self) -> Vec<UnconfirmedSave> {
        self.unconfirmed.borrow().clone()
    }

    pub fn failed(&self) -> bool {
        self.failed.get()
    }

    /// Reads for the first time and then whenever the core says so. `watcher` is called when
    /// something is different.
    pub fn listen(self: &Rc<Self>, watcher: impl Fn(Changed) + 'static) {
        assert!(self.watcher.set(Box::new(watcher)).is_ok());
        let (sender, changes) = async_channel::unbounded();
        self.client.set_listener(Arc::new(Listener(sender)));
        let model = self.clone();
        glib::spawn_future_local(async move {
            model.read_session().await;
            while let Ok(change) = changes.recv().await {
                match change {
                    CoreChange::Session => model.read_session().await,
                    CoreChange::Calendars | CoreChange::Events => model.read_calendar(false).await,
                    CoreChange::Sync => model.read_sync().await,
                }
            }
        });
    }

    pub fn show(self: &Rc<Self>, days: &[CivilDate]) {
        self.shown.set(Some((days[0], days.len() as i32)));
        let model = self.clone();
        glib::spawn_future_local(async move { model.read_calendar(true).await });
    }

    async fn read_session(&self) {
        let Ok(session) = self.client.session_state().await else {
            self.failed.set(true);
            self.tell(Changed::Session);
            return;
        };
        self.session.replace(Some(session));
        // First, because it says whether the account's access is still being asked for.
        self.read_sync().await;
        self.tell(Changed::Session);
        self.read_calendar(true).await;
    }

    async fn read_sync(&self) {
        let sync = self.client.sync_status().await.ok();
        let unconfirmed = self.client.unconfirmed_saves().await.unwrap_or_default();
        self.sync.replace(sync);
        self.unconfirmed.replace(unconfirmed);
        self.tell(Changed::Sync);
    }

    /// With `always` the watcher is told even if nothing is different.
    async fn read_calendar(&self, always: bool) {
        let request = self.latest_request.get() + 1;
        self.latest_request.set(request);
        let read = match (self.username(), self.shown.get()) {
            // Signed out: nothing of the account stays on screen.
            (None, _) => Ok((Vec::new(), Vec::new())),
            (_, None) => return,
            (_, Some((first, count))) => self.read_days(first, count).await,
        };
        // The user may have moved on to other days meanwhile.
        if request != self.latest_request.get() {
            return;
        }
        let failed = self.failed.replace(read.is_err());
        let mut different = failed != self.failed.get();
        if let Ok((calendars, days)) = read {
            different |= *self.calendars.borrow() != calendars || *self.days.borrow() != days;
            self.calendars.replace(calendars);
            self.days.replace(days);
        }
        if always || different {
            self.tell(Changed::Calendar);
        }
    }

    async fn read_days(
        &self,
        first: CivilDate,
        count: i32,
    ) -> Result<(Vec<Calendar>, Vec<DayEvents>), CoreError> {
        let calendars = self.client.calendars().await?;
        let days = self.client.days(first, count, device_zone()).await?;
        Ok((calendars, days))
    }

    fn tell(&self, change: Changed) {
        if let Some(watcher) = self.watcher.get() {
            watcher(change);
        }
    }
}

/// The core calls this on its own thread; the channel brings the change to the main loop.
struct Listener(async_channel::Sender<CoreChange>);

impl ChangeListener for Listener {
    fn changed(&self, change: CoreChange) {
        // It fails only when the window is gone.
        let _ = self.0.try_send(change);
    }
}

/// What the user is told. The core's own `detail` is English text for a bug report.
pub fn message(error: &CoreError) -> String {
    let text = match error {
        CoreError::WrongCredentials => "Wrong email, username or password.",
        CoreError::WrongTwoFactorCode => "Wrong code.",
        CoreError::NoSignInWaiting => "That took too long. Sign in again.",
        CoreError::InvalidServer { .. } => "Enter a server address that starts with https://.",
        CoreError::ServerUnreachable { .. } => "The server cannot be reached.",
        CoreError::NoHostedAccess => "This account has no access to the app.",
        CoreError::NotSignedIn | CoreError::SessionEnded => {
            "Your session has ended. Sign in again."
        }
        CoreError::ReadOnly => "This calendar is read-only.",
        CoreError::AccessUnconfirmed => "This account is not confirmed yet.",
        CoreError::Unsupported { .. } => "This is not possible yet.",
        CoreError::NotFound => "This event no longer exists.",
        CoreError::TooManyAttempts {
            retry_after_seconds: Some(seconds),
        } => {
            let minutes = seconds.div_ceil(60);
            let unit = if minutes == 1 { "minute" } else { "minutes" };
            return format!("Too many attempts. Try again in {minutes} {unit}.");
        }
        CoreError::TooManyAttempts { .. } => "Too many attempts. Try again later.",
        // Only signing in as somebody else comes here, sign_out has a question of its own.
        CoreError::WaitingChanges { .. } => "Another account has unsaved changes. Sign out first.",
        CoreError::SessionStillStored
        | CoreError::InvalidInput { .. }
        | CoreError::Internal { .. } => "Something went wrong.",
    };
    text.to_owned()
}

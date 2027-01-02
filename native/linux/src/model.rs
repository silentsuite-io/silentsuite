//! What the core says about the account and the days on screen.
//!
//! Nothing is read again after a save, a sign-in or a sign-out by the code that asked for it. The
//! core's `ChangeListener` is the only trigger, so a change made by a sync shows the same way.

use std::cell::{Cell, OnceCell, RefCell};
use std::rc::Rc;
use std::sync::Arc;

use gtk::glib;
use silentsuite_core::{
    Calendar, ChangeListener, CivilDate, ContactEntry, CoreChange, CoreClient, CoreError,
    DayEvents, ItemList, KeptSettings, NoteEntry, OfflineCopy, RefusalReason, SessionState,
    SyncPhase, SyncStatus, TaskEntry, WaitingChange,
};

use crate::dates::{follow, shown_zone, today};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Changed {
    Session,
    Calendar,
    Sync,
    Tasks,
    Contacts,
    Notes,
    /// Something is due.
    Reminders,
    /// The preferences of the account.
    Settings,
    /// How dates and times are shown.
    Dates,
}

pub struct Model {
    pub client: Arc<CoreClient>,
    /// Nothing until the core has answered for the first time.
    session: RefCell<Option<SessionState>>,
    calendars: RefCell<Vec<Calendar>>,
    days: RefCell<Vec<DayEvents>>,
    sync: RefCell<Option<SyncStatus>>,
    /// Changes the server has not confirmed, or has not taken.
    waiting: RefCell<Vec<WaitingChange>>,
    failed: Cell<bool>,
    task_lists: RefCell<Vec<ItemList>>,
    tasks: RefCell<Vec<TaskEntry>>,
    tasks_failed: Cell<bool>,
    address_books: RefCell<Vec<ItemList>>,
    /// Those the search finds, which are all without one.
    contacts: RefCell<Vec<ContactEntry>>,
    contacts_failed: Cell<bool>,
    notebooks: RefCell<Vec<ItemList>>,
    notebooks_read: Cell<bool>,
    /// Those the search finds.
    notes: RefCell<Vec<NoteEntry>>,
    notes_failed: Cell<bool>,
    task_search: RefCell<String>,
    contact_search: RefCell<String>,
    note_search: RefCell<String>,
    settings: RefCell<Option<KeptSettings>>,
    /// The server was asked for them and answered.
    settings_read: Cell<bool>,
    latest_tasks: Cell<u32>,
    latest_contacts: Cell<u32>,
    latest_notes: Cell<u32>,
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
            waiting: RefCell::default(),
            failed: Cell::default(),
            task_lists: RefCell::default(),
            tasks: RefCell::default(),
            tasks_failed: Cell::default(),
            address_books: RefCell::default(),
            contacts: RefCell::default(),
            contacts_failed: Cell::default(),
            notebooks: RefCell::default(),
            notebooks_read: Cell::default(),
            notes: RefCell::default(),
            notes_failed: Cell::default(),
            task_search: RefCell::default(),
            contact_search: RefCell::default(),
            note_search: RefCell::default(),
            settings: RefCell::default(),
            settings_read: Cell::default(),
            latest_tasks: Cell::default(),
            latest_contacts: Cell::default(),
            latest_notes: Cell::default(),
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

    pub fn waiting(&self) -> Vec<WaitingChange> {
        self.waiting.borrow().clone()
    }

    /// There is data on this device, but it cannot be shown before the account is checked again.
    pub fn is_locked(&self) -> bool {
        let sync = self.sync.borrow();
        sync.as_ref()
            .is_some_and(|sync| sync.copy_state == OfflineCopy::Locked)
    }

    pub fn failed(&self) -> bool {
        self.failed.get()
    }

    pub fn task_lists(&self) -> Vec<ItemList> {
        self.task_lists.borrow().clone()
    }

    pub fn tasks(&self) -> Vec<TaskEntry> {
        self.tasks.borrow().clone()
    }

    pub fn tasks_failed(&self) -> bool {
        self.tasks_failed.get()
    }

    pub fn address_books(&self) -> Vec<ItemList> {
        self.address_books.borrow().clone()
    }

    pub fn contacts(&self) -> Vec<ContactEntry> {
        self.contacts.borrow().clone()
    }

    pub fn contacts_failed(&self) -> bool {
        self.contacts_failed.get()
    }

    pub fn notebooks(&self) -> Vec<ItemList> {
        self.notebooks.borrow().clone()
    }

    /// Otherwise an empty list of notebooks means nothing.
    pub fn notebooks_read(&self) -> bool {
        self.notebooks_read.get()
    }

    pub fn notes(&self) -> Vec<NoteEntry> {
        self.notes.borrow().clone()
    }

    pub fn notes_failed(&self) -> bool {
        self.notes_failed.get()
    }

    pub fn settings(&self) -> Option<KeptSettings> {
        self.settings.borrow().clone()
    }

    /// What a new event gets, in minutes before it. Known without asking the server, because the
    /// user can save the event before an answer comes.
    pub fn default_reminder(&self) -> Option<i32> {
        let settings = self.settings.borrow();
        let minutes: Option<i32> = settings.as_ref()?.settings.default_reminder.parse().ok();
        minutes.filter(|minutes| (0..=525_600).contains(minutes))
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
                    CoreChange::Sync => {
                        model.read_sync().await;
                        model.catch_up_settings().await;
                    }
                    CoreChange::Tasks => model.read_tasks().await,
                    CoreChange::Contacts => model.read_contacts().await,
                    CoreChange::Reminders => model.tell(Changed::Reminders),
                    CoreChange::Notes => model.read_notes().await,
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
        self.keep_settings().await;
        // First, because it says whether the account's access is still being asked for.
        self.read_sync().await;
        self.tell(Changed::Session);
        self.read_calendar(true).await;
        self.read_tasks().await;
        self.read_contacts().await;
        self.read_notes().await;
        // Last, because this asks the server.
        self.refresh_settings().await;
    }

    /// Another device may have changed them. Says whether the server answered.
    pub async fn refresh_settings(&self) -> bool {
        let is_signed_in = matches!(self.session(), Some(SessionState::SignedIn { .. }));
        let is_read = is_signed_in && self.client.settings().await.is_ok_and(|now| now.loaded);
        self.settings_read.set(is_read);
        if is_signed_in {
            self.keep_settings().await;
        }
        is_read
    }

    /// The app may have started without a connection.
    async fn catch_up_settings(&self) {
        let Some(sync) = self.sync() else { return };
        let is_synced = sync.phase == SyncPhase::Idle && sync.last_synced.is_some();
        if is_synced && !self.settings_read.get() {
            self.refresh_settings().await;
        }
    }

    /// Reads what is on this device. The dates and times are shown that way from now on.
    pub async fn keep_settings(&self) {
        let kept = match self.username() {
            None => None,
            Some(_) => self.client.kept_settings().await.ok(),
        };
        let is_followed = follow(kept.as_ref());
        let old = self.settings.replace(kept.clone());
        if old != kept {
            self.tell(Changed::Settings);
        }
        if is_followed {
            self.tell(Changed::Dates);
        }
    }

    pub async fn read_sync(&self) {
        let sync = self.client.sync_status().await.ok();
        let waiting = self.client.waiting_changes().await.unwrap_or_default();
        self.sync.replace(sync);
        self.waiting.replace(waiting);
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

    /// Also when a new day begins, because the headings depend on it.
    pub async fn find_tasks(&self, search: String) {
        self.task_search.replace(search);
        self.read_tasks().await;
    }

    pub async fn read_tasks(&self) {
        let request = self.latest_tasks.get() + 1;
        self.latest_tasks.set(request);
        let search = self.task_search.borrow().clone();
        let read = match self.username() {
            None => Ok((Vec::new(), Vec::new())),
            Some(_) => self.read_task_lists(search).await,
        };
        // The user may have typed on, or another account may have signed in meanwhile.
        if request != self.latest_tasks.get() {
            return;
        }
        self.tasks_failed.set(read.is_err());
        if let Ok((lists, tasks)) = read {
            self.task_lists.replace(lists);
            self.tasks.replace(tasks);
        }
        self.tell(Changed::Tasks);
    }

    async fn read_task_lists(
        &self,
        search: String,
    ) -> Result<(Vec<ItemList>, Vec<TaskEntry>), CoreError> {
        let lists = self.client.task_lists().await?;
        let tasks = self.client.tasks(search, today(), shown_zone()).await?;
        Ok((lists, tasks))
    }

    pub async fn find_contacts(&self, search: String) {
        self.contact_search.replace(search);
        self.read_contacts().await;
    }

    pub async fn read_contacts(&self) {
        let request = self.latest_contacts.get() + 1;
        self.latest_contacts.set(request);
        let search = self.contact_search.borrow().clone();
        let read = match self.username() {
            None => Ok((Vec::new(), Vec::new())),
            Some(_) => self.read_address_books(search).await,
        };
        // The user may have typed on meanwhile.
        if request != self.latest_contacts.get() {
            return;
        }
        self.contacts_failed.set(read.is_err());
        if let Ok((books, contacts)) = read {
            self.address_books.replace(books);
            self.contacts.replace(contacts);
        }
        self.tell(Changed::Contacts);
    }

    async fn read_address_books(
        &self,
        search: String,
    ) -> Result<(Vec<ItemList>, Vec<ContactEntry>), CoreError> {
        let books = self.client.address_books().await?;
        let contacts = self.client.contacts(search).await?;
        Ok((books, contacts))
    }

    pub async fn find_notes(&self, search: String) {
        self.note_search.replace(search);
        self.read_notes().await;
    }

    pub async fn read_notes(&self) {
        let request = self.latest_notes.get() + 1;
        self.latest_notes.set(request);
        let search = self.note_search.borrow().clone();
        let read = match self.username() {
            None => Ok((Vec::new(), Vec::new())),
            Some(_) => self.read_notebooks(search).await,
        };
        // The user may have typed on meanwhile.
        if request != self.latest_notes.get() {
            return;
        }
        self.notes_failed.set(read.is_err());
        let has_answer = read.is_ok() && self.username().is_some();
        self.notebooks_read.set(has_answer);
        if let Ok((notebooks, notes)) = read {
            self.notebooks.replace(notebooks);
            self.notes.replace(notes);
        }
        self.tell(Changed::Notes);
    }

    async fn read_notebooks(
        &self,
        search: String,
    ) -> Result<(Vec<ItemList>, Vec<NoteEntry>), CoreError> {
        let notebooks = self.client.notebooks().await?;
        let ids = notebooks.iter().map(|book| book.id.clone()).collect();
        let notes = self.client.notes(search, ids).await?;
        Ok((notebooks, notes))
    }

    async fn read_days(
        &self,
        first: CivilDate,
        count: i32,
    ) -> Result<(Vec<Calendar>, Vec<DayEvents>), CoreError> {
        let calendars = self.client.calendars().await?;
        let days = self.client.days(first, count, shown_zone()).await?;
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

pub fn refusal(reason: RefusalReason) -> &'static str {
    match reason {
        RefusalReason::Server => "The server refused this change. It is not saved.",
        RefusalReason::RepeatDaysFixed => {
            "These events cannot all move to another day. Move only this one."
        }
        RefusalReason::NotWritable => "This is read-only now. The change is not saved.",
        RefusalReason::PlanLimit => "Your plan does not allow this change. It is not saved.",
        RefusalReason::NotStored => "This change could be neither sent nor stored.",
    }
}

/// Why a kept change could not be discarded. Nothing if there was nothing left to discard.
pub fn discard_problem(error: &CoreError) -> Option<String> {
    match error {
        CoreError::NotFound => None,
        CoreError::WaitingChanges { .. } => {
            Some("Other waiting changes are based on this one.".to_owned())
        }
        error => Some(message(error)),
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
        CoreError::ReadOnly => "This is read-only.",
        CoreError::AccessUnconfirmed => "This account is not confirmed yet.",
        CoreError::Unsupported { .. } => "This is not possible yet.",
        CoreError::NotFound => "This no longer exists.",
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

//! The first notebook. It is made when the user opens the notes and the server has none.

use std::cell::{Cell, OnceCell};
use std::rc::Rc;

use gtk::glib;
use silentsuite_core::{
    AccountAccess, CoreError, ListStatus, OfflineCopy, SessionState, SyncPhase,
};

use crate::model::Model;
use crate::notes_page::NotesPage;

const NAME: &str = "Personal Notes";
/// Remembers an attempt that was not answered, also when the app starts again.
const MARKER: &str = "notes.setup";
const LIST_FAILED: &str = "Your first notebook was not created: Notes could not load your notebook list from the server, and it creates one only after checking that you have none.";
const NOT_CONFIRMED: &str = "The server did not confirm your first notebook. Notes checks the server for it before it creates another one.";

pub struct FirstNotebook {
    model: Rc<Model>,
    page: OnceCell<Rc<NotesPage>>,
    /// Counts how often the notes were opened or left, or the account went away.
    visit: Cell<u32>,
    account: Cell<u32>,
    is_open: Cell<bool>,
    /// Another device may delete the last notebook while it is looked at. That makes no new one.
    saw_one: Cell<bool>,
    is_working: Cell<bool>,
    has_news: Cell<bool>,
    was_sent: Cell<bool>,
    checked_marker: Cell<bool>,
    failure: Cell<Option<&'static str>>,
}

impl FirstNotebook {
    pub fn new(model: Rc<Model>) -> Rc<Self> {
        Rc::new(Self {
            model,
            page: OnceCell::new(),
            visit: Cell::default(),
            account: Cell::default(),
            is_open: Cell::default(),
            saw_one: Cell::default(),
            is_working: Cell::default(),
            has_news: Cell::default(),
            was_sent: Cell::default(),
            checked_marker: Cell::default(),
            failure: Cell::default(),
        })
    }

    pub fn connect(self: &Rc<Self>, page: &Rc<NotesPage>) {
        assert!(self.page.set(page.clone()).is_ok());
        page.connect_retry(glib::clone!(
            #[weak(rename_to = first)]
            self,
            move || first.check(true)
        ));
    }

    /// The user came to the notes, or left them.
    pub fn set_open(&self, is_open: bool) {
        self.visit.set(self.visit.get() + 1);
        self.is_open.set(is_open);
        self.saw_one.set(false);
    }

    /// The next account starts afresh.
    pub fn forget(&self) {
        self.visit.set(self.visit.get() + 1);
        self.account.set(self.account.get() + 1);
        self.saw_one.set(false);
        self.checked_marker.set(false);
        self.failure.set(None);
    }

    /// Whenever something is different. Only `retry` comes from the user.
    pub fn check(self: &Rc<Self>, retry: bool) {
        if !self.is_open.get() {
            return;
        }
        if !self.model.notebooks().is_empty() {
            self.saw_one.set(true);
            self.failure.set(None);
            self.clear_marker();
        }
        self.draw();
        if self.is_working.get() {
            if !retry {
                self.has_news.set(true);
            }
            return;
        }
        if !self.is_ready() || retry != self.failure.get().is_some() {
            return;
        }
        self.is_working.set(true);
        self.has_news.set(false);
        self.was_sent.set(false);
        self.draw();
        let first = self.clone();
        glib::spawn_future_local(async move { first.work(retry).await });
    }

    fn is_own_server(&self) -> bool {
        matches!(
            self.model.session(),
            Some(SessionState::SignedIn {
                hosted: false,
                access: AccountAccess::ReadWrite,
                ..
            })
        )
    }

    /// The notebooks were read, and there is none.
    fn has_none(&self) -> bool {
        self.model.notebooks_read()
            && self.model.notebooks().is_empty()
            && !self.saw_one.get()
            && self.is_own_server()
    }

    fn is_ready(&self) -> bool {
        self.is_open.get()
            && self.has_none()
            && self.model.waiting().is_empty()
            && self.model.sync().is_some_and(|sync| {
                sync.phase == SyncPhase::Idle
                    && sync.last_synced.is_some()
                    && sync.waiting_changes == 0
                    && !matches!(sync.copy_state, OfflineCopy::Locked | OfflineCopy::Failed)
            })
    }

    fn draw(&self) {
        let Some(page) = self.page.get() else {
            return;
        };
        let phase = self.model.sync().map(|sync| sync.phase);
        let is_offline = phase == Some(SyncPhase::Offline);
        let offline = is_offline.then_some("Connect to create your first notebook.");
        let failure = self.failure.get();
        let message = failure.or(offline).filter(|_| self.has_none());
        let can_retry = self.is_ready() || self.is_working.get();
        page.show_setup(message, failure.is_some(), can_retry);
    }

    async fn work(self: Rc<Self>, retry: bool) {
        let (visit, account) = (self.visit.get(), self.account.get());
        let result = self.set_up(retry, visit, account).await;
        let is_same = account == self.account.get();
        if result.is_err() && is_same && !self.saw_one.get() {
            // An unanswered creation stays the more important thing to say.
            let failure = self.failure.get().unwrap_or(LIST_FAILED);
            self.failure.set(Some(failure));
            if failure == LIST_FAILED {
                self.checked_marker.set(false);
                // Without storage it is remembered until the app ends.
                let _ = self.set_marker(Some("list")).await;
            }
        }
        self.is_working.set(false);
        self.draw();
        // A sync may have ended meanwhile. What was sent is never sent again by itself.
        if visit != self.visit.get() || (!self.was_sent.get() && self.has_news.get()) {
            self.check(false);
        }
    }

    async fn set_up(&self, retry: bool, visit: u32, account: u32) -> Result<(), CoreError> {
        let client = &self.model.client;
        let is_current = || visit == self.visit.get() && self.is_ready();
        let Some(session) = self.model.session() else {
            return Ok(());
        };
        let marker = client.device_value(MARKER.to_owned()).await?;
        if !is_current() {
            return Ok(());
        }
        if let Some(marker) = marker.as_deref().filter(|_| !retry) {
            let is_list = marker == "list";
            let failure = if is_list { LIST_FAILED } else { NOT_CONFIRMED };
            self.failure.set(Some(failure));
            return Ok(());
        }
        if !client.notebooks().await?.is_empty() || !is_current() {
            return Ok(());
        }
        self.checked_marker.set(false);
        self.set_marker(Some("pending")).await?;
        if !is_current() || client.session_state().await? != session || !is_current() {
            if account == self.account.get() {
                self.set_marker(marker.as_deref()).await?;
            }
            return Ok(());
        }
        self.was_sent.set(true);
        let made = client.ensure_first_notebook(session, NAME.to_owned());
        let made = made.await?;
        if account != self.account.get() {
            return Ok(());
        }
        if made.status != ListStatus::Done && self.model.notebooks().is_empty() {
            self.failure.set(Some(NOT_CONFIRMED));
            return Ok(());
        }
        self.failure.set(None);
        if visit == self.visit.get() {
            self.saw_one.set(true);
        }
        self.set_marker(None).await?;
        self.model.read_notes().await;
        Ok(())
    }

    /// A sync can find what an unanswered attempt made, also at the next start.
    fn clear_marker(self: &Rc<Self>) {
        if self.is_working.get() || !self.is_own_server() || self.checked_marker.replace(true) {
            return;
        }
        let first = self.clone();
        glib::spawn_future_local(async move {
            let account = first.account.get();
            let marker = first.model.client.device_value(MARKER.to_owned()).await;
            if account != first.account.get() || first.is_working.get() {
                return;
            }
            let result = match marker {
                Ok(Some(_)) => first.set_marker(None).await,
                Ok(None) => Ok(()),
                Err(error) => Err(error),
            };
            if result.is_err() {
                first.checked_marker.set(false);
            }
        });
    }

    async fn set_marker(&self, value: Option<&str>) -> Result<(), CoreError> {
        let client = &self.model.client;
        client
            .set_device_value(MARKER.to_owned(), value.map(str::to_owned))
            .await
    }
}

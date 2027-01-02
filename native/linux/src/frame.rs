//! What the editors of events, tasks and contacts have in common. An editor closes when the core
//! has the change, saved or waiting for the server, or when the user closes it; until then the
//! fields keep what was typed.

use std::cell::{Cell, OnceCell, RefCell};
use std::future::Future;
use std::rc::Rc;
use std::sync::Arc;
use std::time::Duration;

use adw::prelude::*;
use gtk::glib;
use silentsuite_core::{
    CoreClient, CoreError, EventSpan, RefusalReason, SaveResult, WaitingChange,
};

use crate::look::{at_once, use_icons};
use crate::model::{discard_problem, message, refusal};
use crate::question;

/// What an editor is opened for. The texts are IDs.
pub enum Target {
    NewEvent(EventSpan),
    /// An occurrence.
    Event(String),
    NewTask,
    Task(String),
    NewContact,
    Contact(String),
    /// A change that the core keeps because it was not saved, and why.
    Kept(Box<WaitingChange>, Problem),
}

#[derive(Clone, PartialEq)]
pub enum Problem {
    Conflict,
    Refused(RefusalReason),
    Other(String),
}

/// What the frame needs of the editor in it.
pub trait Fields {
    /// Whether the fields are different from what they were filled with.
    fn has_typed(&self) -> bool;
    fn can_save(&self) -> bool {
        true
    }
    fn save(self: Rc<Self>);
    fn delete(self: Rc<Self>);
    /// Shows what is on the server instead of what the user typed.
    fn reload(self: Rc<Self>);
    /// The server has the kept new item after all, and the user has typed more since. Looks for that
    /// item, so that the next save changes it. Without it a save goes on naming the kept change, which
    /// the core refuses: a save that names none would make a second item.
    fn adopt(self: Rc<Self>);
}

pub struct Frame {
    pub client: Arc<CoreClient>,
    pub dialog: adw::Dialog,
    /// Kept here while the dialog is open.
    fields: RefCell<Option<Rc<dyn Fields>>>,
    problem: RefCell<Option<Problem>>,
    /// The change this editor was opened for. The core keeps it until this editor has saved, so
    /// closing the editor loses nothing.
    kept: RefCell<Option<String>>,
    /// The version the fields were filled from. Nothing for something new.
    revision: RefCell<Option<String>>,
    /// The revision the server no longer takes changes to.
    outdated: RefCell<Option<String>>,
    can_write: Cell<bool>,
    is_filled: Cell<bool>,
    session_ended: Cell<bool>,
    closed: Cell<bool>,
    busy: Cell<bool>,
    /// While the user is asked whether to close it.
    leaving: Cell<bool>,

    header: adw::HeaderBar,
    pub cancel: gtk::Button,
    pub save: gtk::Button,
    banner: adw::Banner,
    session: adw::Banner,
    page: adw::PreferencesPage,
    /// What cannot be used while nothing can be changed.
    groups: RefCell<Vec<gtk::Widget>>,
    /// Whether the dialog has the look of the web app, and what is in it to delete something.
    web: OnceCell<gtk::Widget>,
    delete_group: adw::PreferencesGroup,
    pub delete: gtk::Button,
}

impl Frame {
    pub fn new(client: Arc<CoreClient>, title: &str) -> Rc<Self> {
        Rc::new(Self {
            client,
            dialog: adw::Dialog::builder()
                .title(title)
                .content_width(480)
                .content_height(680)
                .build(),
            fields: RefCell::default(),
            problem: RefCell::default(),
            kept: RefCell::default(),
            revision: RefCell::default(),
            outdated: RefCell::default(),
            can_write: Cell::new(true),
            is_filled: Cell::default(),
            session_ended: Cell::default(),
            closed: Cell::default(),
            busy: Cell::default(),
            leaving: Cell::default(),
            header: adw::HeaderBar::builder()
                .show_start_title_buttons(false)
                .build(),
            cancel: gtk::Button::builder().label("Cancel").build(),
            save: gtk::Button::builder()
                .label("Save")
                .css_classes(["suggested-action"])
                .build(),
            banner: adw::Banner::builder().use_markup(false).build(),
            session: adw::Banner::builder().button_label("Sign In").build(),
            page: adw::PreferencesPage::builder().vexpand(true).build(),
            groups: RefCell::default(),
            web: OnceCell::new(),
            delete_group: adw::PreferencesGroup::new(),
            delete: gtk::Button::builder()
                .label("Delete")
                .halign(gtk::Align::Center)
                .css_classes(["pill", "destructive-action"])
                .build(),
        })
    }

    pub fn add(&self, group: &adw::PreferencesGroup) {
        self.page.add(group);
        self.groups.borrow_mut().push(group.clone().upcast());
    }

    /// Shows the dialog with the groups that were added.
    pub fn open(self: &Rc<Self>, fields: Rc<dyn Fields>, window: &adw::ApplicationWindow) {
        self.fields.replace(Some(fields));
        self.delete_group.add(&self.delete);
        self.page.add(&self.delete_group);
        self.header.pack_start(&self.cancel);
        self.header.pack_end(&self.save);
        // Not as top bars: those get the height of one line, and a longer banner covers the fields.
        let below = gtk::Box::new(gtk::Orientation::Vertical, 0);
        below.append(&self.session);
        below.append(&self.banner);
        below.append(&self.page);
        let content = adw::ToolbarView::builder().content(&below).build();
        content.add_top_bar(&self.header);
        self.present(&content, window);
    }

    /// Shows the dialog as the web app does: `head` is above the messages and `body` below them.
    /// `delete` is the part of the body for something that is stored.
    pub fn open_web(
        self: &Rc<Self>,
        fields: Rc<dyn Fields>,
        window: &adw::ApplicationWindow,
        [head, body]: [&gtk::Widget; 2],
        parts: Vec<gtk::Widget>,
        delete: gtk::Widget,
    ) {
        self.fields.replace(Some(fields));
        self.groups.replace(parts);
        assert!(self.web.set(delete).is_ok());
        let content = gtk::Box::new(gtk::Orientation::Vertical, 0);
        content.append(head);
        content.append(&self.session);
        content.append(&self.banner);
        content.append(body);
        self.present(&content, window);
    }

    fn present(self: &Rc<Self>, content: &impl IsA<gtk::Widget>, window: &adw::ApplicationWindow) {
        self.dialog.set_child(Some(content));
        self.dialog.set_default_widget(Some(&self.save));
        self.connect(content.upcast_ref());
        self.update();
        at_once(|| self.dialog.present(Some(window)));
        use_icons(&self.dialog);
    }

    fn connect(self: &Rc<Self>, content: &gtk::Widget) {
        self.cancel.connect_clicked(glib::clone!(
            #[weak(rename_to = this)]
            self,
            move |_| this.close()
        ));
        self.dialog.connect_closed(glib::clone!(
            #[weak(rename_to = this)]
            self,
            move |_| {
                this.closed.set(true);
                this.fields.take();
            }
        ));
        // Without this it would look like closing the window.
        let escape = gtk::CallbackAction::new(glib::clone!(
            #[weak(rename_to = this)]
            self,
            #[upgrade_or]
            glib::Propagation::Proceed,
            move |_, _| {
                this.leave();
                glib::Propagation::Stop
            }
        ));
        let outside = gtk::GestureClick::new();
        outside.connect_pressed(glib::clone!(
            #[weak(rename_to = this)]
            self,
            #[weak]
            content,
            move |click, _, x, y| {
                let at = gtk::graphene::Point::new(x as f32, y as f32);
                let at = this.dialog.compute_point(&content, &at);
                let is_outside =
                    at.is_some_and(|at| !content.contains(f64::from(at.x()), f64::from(at.y())));
                // A click in an open menu comes here as well.
                let surface = click.current_event().and_then(|event| event.surface());
                let window = this.dialog.native().and_then(|native| native.surface());
                if is_outside && surface == window {
                    this.leave();
                }
            }
        ));
        self.dialog.add_controller(outside);
        let keys = gtk::ShortcutController::new();
        keys.add_shortcut(gtk::Shortcut::new(
            gtk::ShortcutTrigger::parse_string("Escape"),
            Some(escape),
        ));
        content.add_controller(keys);
        self.save.connect_clicked(glib::clone!(
            #[weak(rename_to = this)]
            self,
            move |_| this.tell(|fields| fields.save())
        ));
        self.delete.connect_clicked(glib::clone!(
            #[weak(rename_to = this)]
            self,
            move |_| this.tell(|fields| fields.delete())
        ));
        self.banner.connect_button_clicked(glib::clone!(
            #[weak(rename_to = this)]
            self,
            move |_| this.tell(|fields| fields.reload())
        ));
    }

    fn tell(&self, what: impl FnOnce(Rc<dyn Fields>)) {
        let fields = self.fields.borrow().clone();
        if let Some(fields) = fields {
            what(fields);
        }
    }

    pub fn connect_sign_in(&self, sign_in: impl Fn() + 'static) {
        self.session.connect_button_clicked(move |_| sign_in());
    }

    /// Closing the window closes the dialog on top first. If that has something to lose, this is
    /// called instead.
    pub fn connect_window_closing(&self, closing: impl Fn() + 'static) {
        self.dialog.connect_close_attempt(move |_| closing());
    }

    /// Whether closing it now loses what was typed, or the result of a save.
    pub fn has_changes(&self) -> bool {
        let fields = self.fields.borrow().clone();
        self.is_filled.get() && (self.busy.get() || fields.is_some_and(|fields| fields.has_typed()))
    }

    pub fn is_closed(&self) -> bool {
        self.closed.get()
    }

    /// While it saves, or reads.
    pub fn is_busy(&self) -> bool {
        self.busy.get()
    }

    /// The core has news about the session or the changes that wait.
    pub fn refresh(self: &Rc<Self>, session_ended: bool) {
        self.session_ended.set(session_ended);
        self.update();
        let this = self.clone();
        glib::spawn_future_local(async move { this.close_if_settled().await });
    }

    /// Nothing is left to do for the kept change, for example because a sync has sent it. What the
    /// user has typed since stays open.
    async fn close_if_settled(&self) {
        let Some(id) = self.kept() else { return };
        let Ok(waiting) = self.client.waiting_changes().await else {
            return;
        };
        if self.busy.get()
            || self.kept().as_ref() != Some(&id)
            || waiting.iter().any(|change| change.change_id == id)
        {
            return;
        }
        if !self.has_changes() {
            self.close();
        } else if self.revision().is_some() {
            self.set_settled();
        } else {
            self.tell(|fields| fields.adopt());
        }
    }

    /// From now on it is about what is stored, and not about the kept change.
    pub fn set_settled(&self) {
        self.kept.take();
        self.update();
    }

    /// Escape and a click outside can be a mistake, so they ask before typed text is lost.
    fn leave(self: &Rc<Self>) {
        if self.busy.get() || self.leaving.replace(true) {
            return;
        }
        let this = self.clone();
        glib::spawn_future_local(async move {
            if !this.has_changes() || this.may_delete("Discard changes?", "Discard").await {
                this.close();
            }
            this.leaving.set(false);
        });
    }

    pub fn close(&self) {
        if !self.closed.get() {
            at_once(|| self.dialog.force_close());
        }
    }

    /// Closes without saving, because the fields say what is stored already.
    pub async fn close_unchanged(&self) {
        if let Some(id) = self.kept() {
            let result = self.client.discard_change(id).await;
            if let Some(problem) = result.err().as_ref().and_then(discard_problem) {
                return self.set_problem(Problem::Other(problem));
            }
        }
        self.close();
    }

    pub fn kept(&self) -> Option<String> {
        self.kept.borrow().clone()
    }

    pub fn keep(&self, change_id: String) {
        self.kept.replace(Some(change_id));
    }

    pub fn revision(&self) -> Option<String> {
        self.revision.borrow().clone()
    }

    /// It is about something that is stored.
    pub fn set_stored(&self, revision: &str, can_write: bool) {
        self.revision.replace(Some(revision.to_owned()));
        self.can_write.set(can_write);
    }

    /// The fields have been filled.
    pub fn set_filled(&self) {
        self.is_filled.set(true);
        self.problem.replace(None);
        self.update();
    }

    pub fn set_problem(&self, problem: Problem) {
        self.problem.replace(Some(problem));
        self.update();
    }

    /// The user changed a field.
    pub fn changed(&self) {
        let fields = self.fields.borrow().clone();
        let can_save = fields.is_some_and(|fields| fields.can_save());
        self.save.set_sensitive(self.can_send() && can_save);
        self.dialog
            .set_can_close(!self.busy.get() && !self.has_changes());
    }

    fn can_edit(&self) -> bool {
        self.can_write.get() && !self.busy.get() && self.is_filled.get()
    }

    fn can_send(&self) -> bool {
        self.can_edit() && !self.session_ended.get()
    }

    /// Shows what can be done now.
    fn update(&self) {
        let problem = self.problem.borrow();
        let busy = self.busy.get();
        let can_write = self.can_write.get();
        let is_stored = self.revision.borrow().is_some();

        for group in &*self.groups.borrow() {
            group.set_sensitive(self.can_edit());
        }
        let web = self.web.get();
        self.cancel.set_visible(can_write || web.is_some());
        self.cancel.set_sensitive(!busy);
        self.save.set_visible(can_write || web.is_some());
        self.save
            .set_tooltip_text((!can_write).then_some("This calendar is read-only"));
        self.header.set_show_end_title_buttons(!can_write);
        web.unwrap_or(self.delete_group.upcast_ref())
            .set_visible(is_stored && can_write);
        self.delete.set_sensitive(self.can_send());
        self.changed();

        let session = if can_write && self.session_ended.get() {
            "Your session has ended."
        } else {
            ""
        };
        self.session.set_title(session);
        self.session.set_revealed(!session.is_empty());

        let (text, button) = match &*problem {
            None => ("", None),
            Some(Problem::Conflict) => (
                "This was changed elsewhere. Your change is not saved.",
                // While the session has ended it could not be changed after that.
                (is_stored && !self.session_ended.get()).then_some("Discard and Reload"),
            ),
            Some(Problem::Refused(reason)) => (refusal(*reason), None),
            Some(Problem::Other(text)) => (text.as_str(), None),
        };
        // Also without a problem: screen readers find the text of a banner that is not shown.
        self.banner.set_title(text);
        self.banner.set_button_label(button);
        self.banner.set_revealed(problem.is_some() && !busy);
    }

    fn set_busy(&self, busy: bool) {
        self.busy.set(busy);
        self.update();
    }

    /// Fills the fields with what `read` finds. Gives whether that worked.
    pub async fn load(&self, read: impl Future<Output = Result<(), CoreError>>) -> bool {
        self.set_busy(true);
        let result = read.await;
        self.set_busy(false);
        if let Err(error) = &result {
            self.set_problem(Problem::Other(message(error)));
        }
        result.is_ok()
    }

    /// After a conflict the core still has to fetch what is on the server; if it does not come,
    /// everything stays as it is. `show` gets the outdated version and says whether there was
    /// another one.
    pub async fn reload<R>(&self, show: impl Fn(Option<String>) -> R)
    where
        R: Future<Output = Result<bool, CoreError>>,
    {
        self.set_busy(true);
        let outdated = self.outdated.borrow().clone();
        for _ in 0..40 {
            match show(outdated.clone()).await {
                Ok(true) => break,
                Err(CoreError::NotFound) => {
                    self.set_problem(Problem::Other(message(&CoreError::NotFound)));
                    break;
                }
                Ok(false) | Err(_) => glib::timeout_future(Duration::from_millis(250)).await,
            }
        }
        self.set_busy(false);
    }

    /// Makes a change and shows what became of it.
    pub async fn run(&self, change: impl Future<Output = Result<SaveResult, CoreError>>) {
        let focus = self.dialog.root().and_then(|root| root.focus());
        let saves = self.save.label();
        if self.web.get().is_some() {
            self.save.set_label("Saving…");
        }
        self.set_busy(true);
        let result = change.await;
        self.busy.set(false);
        self.save.set_label(&saves.unwrap_or_default());
        let problem = match result {
            Ok(SaveResult::Saved | SaveResult::Waiting { .. }) => return self.close(),
            Ok(SaveResult::Conflict) => {
                self.outdated.replace(self.revision());
                Some(Problem::Conflict)
            }
            Ok(SaveResult::Refused { reason, .. }) => Some(Problem::Refused(reason)),
            // Another banner says so, with a way to sign in.
            Err(CoreError::SessionEnded) => None,
            // The kept change is gone, because the server has the new item after all.
            Err(CoreError::NotFound) if self.kept().is_some() && self.revision().is_none() => {
                Some(Problem::Conflict)
            }
            Err(error) => Some(Problem::Other(message(&error))),
        };
        self.problem.replace(problem);
        self.update();
        if let Some(focus) = focus {
            // It was lost while the fields were off.
            focus.grab_focus();
        }
        self.close_if_settled().await;
    }

    pub async fn say(&self, what: &str) {
        question::say(&self.dialog, what, "").await;
    }

    /// Asks before something is deleted.
    pub async fn may_delete(&self, question: &str, button: &str) -> bool {
        question::may_delete(&self.dialog, question, None, button).await
    }
}

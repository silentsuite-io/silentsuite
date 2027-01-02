//! The notes: on the left their list, on the right the one that is open, which is saved by itself.

use std::cell::{Cell, OnceCell, RefCell};
use std::future::Future;
use std::rc::Rc;
use std::sync::Arc;
use std::time::Duration;

use adw::prelude::*;
use gtk::{accessible, gio, glib, pango};
use silentsuite_core::{
    note_blocks, AccountAccess, CoreClient, CoreError, ItemList, MoveResult, NoteDetails,
    NoteDraft, NoteEntry, SaveResult, SessionState,
};

use crate::dates::{civil, shown_zone, text, time_text, today};
use crate::event::title_label;
use crate::look::{fill, icon};
use crate::model::{message, refusal};
use crate::note_preview;
use crate::popup::{add_hint, Item, Menu};
use crate::question::{self, Kind};
use crate::search::Search;
use crate::shell::icon_button;

const SAVE_AFTER: Duration = Duration::from_millis(1500);
const CHANGED: &str =
    "This note changed somewhere else after you started editing, so your text was not saved over \
     it. Your text is still here.";

const NOT_MOVED: &str = "The note was not moved";
const NOT_SYNCED: &str = "It is not synced yet. Try again after the next sync.";
const CHANGED_MEANWHILE: &str = "The note or the notebook was changed elsewhere.";
const CHECK_LINKS: &str = "Check its contact links after the next sync.";
// Moving it again could make another copy.
const NOT_FINISHED: &str = "The move is not finished";
const COPY_PENDING: &str =
    "The note stays where it was, and a copy may still arrive. Check both notebooks after the \
     next sync, and do not move it again.";
const REMOVAL_PENDING: &str =
    "The note arrived, but may also still be where it was. Check both notebooks after the next \
     sync, and do not move it again.";

/// The note on the right.
struct Open {
    /// The version the next save changes.
    stored: NoteDetails,
    /// What the fields said when they were last saved. An empty title is stored as another one.
    saved: NoteDraft,
    /// The stored version is another one now. Only a copy can still be saved.
    is_outdated: bool,
    /// It waits for the server.
    is_waiting: bool,
    /// The fields show all of it as it is. Otherwise a save would change what nobody touched.
    is_whole: bool,
}

impl Open {
    fn can_change(&self) -> bool {
        self.stored.can_write && self.is_whole
    }
}

pub struct NotesPage {
    pub root: gtk::Box,
    pub search: Search,
    client: Arc<CoreClient>,
    lists: gtk::Stack,
    list: gtk::ListBox,
    /// The IDs of the notes in the list, from the top.
    rows: RefCell<Vec<String>>,
    sides: gtk::Stack,
    notebook: gtk::Box,
    notebook_name: gtk::Box,
    move_button: gtk::Button,
    /// The notebooks of this user, which a note can leave and come to.
    owned: RefCell<Vec<String>>,
    latest_owned: Cell<u32>,
    state: gtk::Label,
    preview: gtk::ToggleButton,
    delete: gtk::Button,
    title: gtk::Entry,
    read_only: gtk::Box,
    notice: gtk::Box,
    notice_text: gtk::Label,
    body: gtk::TextView,
    /// The text, or what it looks like.
    texts: gtk::Stack,
    formatted: gtk::Box,
    open: RefCell<Option<Open>>,
    notebooks: RefCell<Vec<ItemList>>,
    /// The fields are being filled by the app and not by the user.
    filling: Cell<bool>,
    saving: Cell<bool>,
    /// How many answers are awaited that bring another note into the fields.
    holds: Cell<u32>,
    timer: RefCell<Option<glib::SourceId>>,
    sign_in: OnceCell<Box<dyn Fn()>>,
    /// Why there is no first notebook yet.
    setup_text: gtk::Label,
    retry: gtk::Button,
}

impl NotesPage {
    pub fn new(client: Arc<CoreClient>) -> Rc<Self> {
        let list = gtk::ListBox::builder()
            .selection_mode(gtk::SelectionMode::None)
            .css_classes(["note-list"])
            .valign(gtk::Align::Start)
            .build();
        list.update_property(&[accessible::Property::Label("Notes")]);
        let search = Search::new("No notes yet", "lucide-sticky-note-symbolic");
        search
            .entry
            .update_property(&[accessible::Property::Label("Search notes")]);
        search.entry.set_placeholder_text(Some("Search notes"));
        search.entry.set_margin_start(0);
        search.entry.set_margin_end(0);
        search.entry.set_margin_top(0);
        search.entry.set_margin_bottom(8);

        let title = gtk::Entry::builder()
            .placeholder_text("Note title")
            .name("note-title")
            .css_classes(["note-title"])
            .hexpand(true)
            .build();
        title.update_property(&[accessible::Property::Label("Note title")]);
        let body = gtk::TextView::builder()
            .name("note-text")
            .wrap_mode(gtk::WrapMode::WordChar)
            .accepts_tab(false)
            .top_margin(12)
            .bottom_margin(12)
            .left_margin(12)
            .right_margin(12)
            .css_classes(["note-text"])
            .build();
        body.update_property(&[accessible::Property::Label("Note text")]);

        let page = Rc::new(Self {
            root: gtk::Box::builder().css_classes(["notes-page"]).build(),
            search,
            client,
            lists: gtk::Stack::builder().vexpand(true).build(),
            list,
            rows: RefCell::default(),
            sides: gtk::Stack::builder().hexpand(true).build(),
            notebook: gtk::Box::builder()
                .spacing(8)
                .valign(gtk::Align::Center)
                .css_classes(["note-notebook"])
                .build(),
            notebook_name: gtk::Box::builder().spacing(8).build(),
            move_button: icon_button("chevron-down", 14, "Move note", &["tiny-button"]),
            owned: RefCell::default(),
            latest_owned: Cell::default(),
            state: gtk::Label::builder()
                .xalign(0.0)
                .hexpand(true)
                .ellipsize(pango::EllipsizeMode::End)
                .css_classes(["cal-note"])
                .build(),
            preview: gtk::ToggleButton::builder()
                .valign(gtk::Align::Center)
                .css_classes(["note-preview"])
                .build(),
            delete: icon_button("trash-2", 16, "Delete note", &["icon-button"]),
            title,
            read_only: gtk::Box::builder()
                .spacing(6)
                .css_classes(["note-line"])
                .build(),
            notice: gtk::Box::builder()
                .orientation(gtk::Orientation::Vertical)
                .spacing(8)
                .css_classes(["note-notice"])
                .build(),
            notice_text: gtk::Label::builder()
                .xalign(0.0)
                .wrap(true)
                .accessible_role(gtk::AccessibleRole::Alert)
                .build(),
            body,
            texts: gtk::Stack::builder()
                .vexpand(true)
                .hhomogeneous(false)
                .vhomogeneous(false)
                .build(),
            formatted: gtk::Box::builder()
                .orientation(gtk::Orientation::Vertical)
                .spacing(8)
                .css_classes(["note-formatted"])
                .accessible_role(gtk::AccessibleRole::Group)
                .build(),
            open: RefCell::default(),
            notebooks: RefCell::default(),
            filling: Cell::default(),
            saving: Cell::default(),
            holds: Cell::default(),
            timer: RefCell::default(),
            sign_in: OnceCell::new(),
            setup_text: gtk::Label::builder()
                .wrap(true)
                .justify(gtk::Justification::Center)
                .css_classes(["dim-label"])
                .accessible_role(gtk::AccessibleRole::Alert)
                .build(),
            retry: gtk::Button::builder()
                .label("Retry")
                .halign(gtk::Align::Center)
                .css_classes(["compact"])
                .build(),
        });
        page.build();
        page.connect();
        page
    }

    fn build(self: &Rc<Self>) {
        let scroller = gtk::ScrolledWindow::builder()
            .hscrollbar_policy(gtk::PolicyType::Never)
            .child(&self.list)
            .build();
        self.lists.add_named(&scroller, Some("list"));
        self.lists.add_named(&self.search.empty, Some("empty"));
        let setup = gtk::Box::builder()
            .orientation(gtk::Orientation::Vertical)
            .valign(gtk::Align::Center)
            .spacing(12)
            .margin_start(12)
            .margin_end(12)
            .build();
        setup.append(&self.setup_text);
        setup.append(&self.retry);
        self.lists.add_named(&setup, Some("setup"));
        let side = gtk::Box::builder()
            .orientation(gtk::Orientation::Vertical)
            .width_request(320)
            .css_classes(["notes-side"])
            .build();
        side.append(&self.search.entry);
        side.append(&self.lists);
        self.root.append(&side);

        let nothing = gtk::Label::builder()
            .label("Select a note to edit, or create a new one.")
            .wrap(true)
            .justify(gtk::Justification::Center)
            .css_classes(["note-nothing"])
            .build();
        self.sides.add_named(&nothing, Some("nothing"));

        let tools = gtk::Box::builder().spacing(8).build();
        self.notebook.append(&self.notebook_name);
        self.notebook.append(&self.move_button);
        self.move_button
            .update_property(&[accessible::Property::HasPopup(true)]);
        tools.append(&self.notebook);
        tools.append(&self.state);
        let eye = gtk::Box::builder().spacing(6).build();
        eye.append(&icon("eye", 16));
        eye.append(&gtk::Label::new(Some("Preview")));
        self.preview.set_child(Some(&eye));
        self.preview
            .update_property(&[accessible::Property::Label("Preview")]);
        let preview = self.preview.downgrade();
        add_hint(&self.preview, move || {
            let is_on = preview.upgrade()?.is_active();
            let text = if is_on {
                "Return to editor"
            } else {
                "Preview Markdown"
            };
            Some(text.to_owned())
        });
        tools.append(&self.preview);
        tools.append(&self.delete);
        self.read_only.append(&icon("lock", 14));
        self.read_only.append(&gtk::Label::new(Some("Read-only")));
        self.notice.append(&self.notice_text);
        let answers = gtk::Box::builder().spacing(8).build();
        let copy = gtk::Button::builder()
            .label("Save as a copy")
            .css_classes(["compact"])
            .build();
        copy.connect_clicked(glib::clone!(
            #[weak(rename_to = page)]
            self,
            move |_| {
                glib::spawn_future_local(page.save_copy());
            }
        ));
        let discard = gtk::Button::builder()
            .label("Discard")
            .css_classes(["compact"])
            .build();
        discard.connect_clicked(glib::clone!(
            #[weak(rename_to = page)]
            self,
            move |_| {
                glib::spawn_future_local(page.discard());
            }
        ));
        answers.append(&copy);
        answers.append(&discard);
        self.notice.append(&answers);

        let text = gtk::ScrolledWindow::builder()
            .hscrollbar_policy(gtk::PolicyType::Never)
            .css_classes(["note-box"])
            .child(&self.body)
            .build();
        self.texts.add_named(&text, Some("text"));
        self.formatted
            .update_property(&[accessible::Property::Label("Note preview")]);
        let formatted = gtk::ScrolledWindow::builder()
            .hscrollbar_policy(gtk::PolicyType::Never)
            .css_classes(["note-box"])
            .child(&self.formatted)
            .build();
        self.texts.add_named(&formatted, Some("preview"));
        let note = gtk::Box::builder()
            .orientation(gtk::Orientation::Vertical)
            .spacing(8)
            .build();
        note.append(&tools);
        note.append(&self.title);
        note.append(&self.read_only);
        note.append(&self.notice);
        note.append(&self.texts);
        self.sides.add_named(&note, Some("note"));
        self.root.append(&self.sides);
    }

    fn connect(self: &Rc<Self>) {
        self.list.connect_row_activated(glib::clone!(
            #[weak(rename_to = page)]
            self,
            move |_, row| {
                let index = usize::try_from(row.index()).ok();
                let id = index.and_then(|index| page.rows.borrow().get(index).cloned());
                if let Some(id) = id {
                    glib::spawn_future_local(async move { page.show(id).await });
                }
            }
        ));
        self.title.connect_changed(glib::clone!(
            #[weak(rename_to = page)]
            self,
            move |_| page.typed()
        ));
        self.title.connect_activate(glib::clone!(
            #[weak(rename_to = page)]
            self,
            move |_| {
                page.body
                    .buffer()
                    .place_cursor(&page.body.buffer().start_iter());
                page.body.grab_focus();
            }
        ));
        self.body.buffer().connect_changed(glib::clone!(
            #[weak(rename_to = page)]
            self,
            move |_| page.typed()
        ));
        self.preview.connect_toggled(glib::clone!(
            #[weak(rename_to = page)]
            self,
            move |_| {
                glib::spawn_future_local(page.show_preview());
            }
        ));
        self.move_button.connect_clicked(glib::clone!(
            #[weak(rename_to = page)]
            self,
            move |_| page.choose_notebook()
        ));
        self.delete.connect_clicked(glib::clone!(
            #[weak(rename_to = page)]
            self,
            move |_| {
                glib::spawn_future_local(page.delete_note());
            }
        ));
    }

    /// Called when a save finds that the session has ended.
    pub fn connect_sign_in(&self, sign_in: impl Fn() + 'static) {
        assert!(self.sign_in.set(Box::new(sign_in)).is_ok());
    }

    /// The notes of the notebooks that are shown. `notebooks` are all of them.
    pub fn draw(self: &Rc<Self>, notes: &[NoteEntry], notebooks: &[ItemList]) {
        if self.notebooks.replace(notebooks.to_vec()) != notebooks {
            let page = self.clone();
            glib::spawn_future_local(async move { page.find_owned().await });
        }
        self.rows.borrow_mut().clear();
        self.list.remove_all();
        // The web names the notebook only where it says something.
        let first = notes.first().map(|note| &note.notebook_id);
        let is_mixed = notes.iter().any(|note| Some(&note.notebook_id) != first);
        for note in notes {
            self.rows.borrow_mut().push(note.id.clone());
            let book = notebooks.iter().find(|book| book.id == note.notebook_id);
            self.list.append(&row(note, book.filter(|_| is_mixed)));
        }
        self.search.draw_empty();
        self.choose_list();
        self.search
            .entry
            .set_visible(!notes.is_empty() || !self.search.text().is_empty());
        self.mark();
    }

    fn choose_list(&self) {
        let page = if !self.rows.borrow().is_empty() {
            "list"
        } else if self.setup_text.text().is_empty() {
            "empty"
        } else {
            "setup"
        };
        self.lists.set_visible_child_name(page);
    }

    pub fn connect_retry(&self, retry: impl Fn() + 'static) {
        self.retry.connect_clicked(move |_| retry());
    }

    /// Why there is no notebook, if the app could not make one.
    pub fn show_setup(&self, message: Option<&str>, has_retry: bool, can_retry: bool) {
        self.setup_text.set_text(message.unwrap_or_default());
        self.retry.set_visible(has_retry);
        self.retry.set_sensitive(can_retry);
        self.choose_list();
    }

    /// Shows which note of the list is open.
    fn mark(&self) {
        let open = self.open_id();
        for (index, id) in self.rows.borrow().iter().enumerate() {
            let Some(row) = self.list.row_at_index(index as i32) else {
                continue;
            };
            let is_open = open.as_ref() == Some(id);
            if is_open {
                row.add_css_class("is-open");
            } else {
                row.remove_css_class("is-open");
            }
            row.update_state(&[accessible::State::Selected(Some(is_open))]);
        }
    }

    fn open_id(&self) -> Option<String> {
        let open = self.open.borrow();
        open.as_ref().map(|open| open.stored.note_id.clone())
    }

    /// Where a new note goes: to the notebook of the open one, or else to the first.
    pub fn notebook_for_new(&self, writable: &[ItemList]) -> Option<String> {
        let open = self.open.borrow();
        let of_open = open.as_ref().map(|open| &open.saved.notebook_id);
        let book = writable.iter().find(|book| Some(&book.id) == of_open);
        book.or(writable.first()).map(|book| book.id.clone())
    }

    /// Nothing of the account stays.
    pub fn forget(&self) {
        self.stop_timer();
        self.open.take();
        self.notebooks.take();
        self.owned.take();
        self.setup_text.set_text("");
        self.search.entry.set_text("");
        self.fill(&NoteDraft {
            notebook_id: String::new(),
            title: String::new(),
            text: String::new(),
        });
        self.sides.set_visible_child_name("nothing");
    }

    // The note that is open

    async fn show(self: Rc<Self>, id: String) {
        if self.open_id().as_ref() == Some(&id) {
            self.body.grab_focus();
            return;
        }
        if !self.save().await {
            return;
        }
        match self.hold(self.client.note_details(id)).await {
            Ok(details) => self.set_open(details),
            Err(error) => {
                let what = "This note cannot be opened";
                question::say(&self.root, what, &message(&error)).await;
            }
        }
    }

    /// Nothing can be typed until the answer is there, because it replaces what the fields say.
    async fn hold<T>(&self, answer: impl Future<Output = T>) -> T {
        self.holds.set(self.holds.get() + 1);
        self.allow_typing();
        let answer = answer.await;
        // The made-up account answers at once, a server does not.
        if crate::is_given("--demo") && crate::is_given("--slow-notes") {
            glib::timeout_future(Duration::from_secs(6)).await;
        }
        self.holds.set(self.holds.get() - 1);
        self.allow_typing();
        answer
    }

    fn allow_typing(&self) {
        let can_change = self.open.borrow().as_ref().is_some_and(Open::can_change);
        let can_type = can_change && self.holds.get() == 0;
        self.title.set_editable(can_type);
        self.body.set_editable(can_type);
        self.body.set_cursor_visible(can_type);
    }

    fn text(&self) -> String {
        let buffer = self.body.buffer();
        let (start, end) = buffer.bounds();
        buffer.text(&start, &end, true).into()
    }

    async fn show_preview(self: Rc<Self>) {
        if !self.preview.is_active() {
            self.texts.set_visible_child_name("text");
            return;
        }
        let source = self.text();
        let parsed = source.clone();
        // A long note takes a moment.
        let parts = gio::spawn_blocking(move || note_blocks(parsed)).await;
        // Another note may be open by now.
        if self.preview.is_active() && self.text() == source {
            note_preview::show(&self.formatted, parts.ok().flatten(), &source);
            self.texts.set_visible_child_name("preview");
        }
    }

    fn set_open(&self, details: NoteDetails) {
        self.stop_timer();
        self.preview.set_active(false);
        let can_write = details.can_write;
        let saved = details.draft.clone();
        self.fill(&saved);
        let is_whole = self.title.text() == saved.title && self.text() == saved.text;
        self.open.replace(Some(Open {
            stored: details,
            saved,
            is_outdated: false,
            is_waiting: false,
            is_whole,
        }));
        self.allow_typing();
        self.read_only.set_visible(!can_write || !is_whole);
        self.delete.set_visible(can_write);
        self.notice.set_visible(false);
        self.say_state("");
        self.show_notebook();
        self.sides.set_visible_child_name("note");
        self.mark();
    }

    fn fill(&self, draft: &NoteDraft) {
        self.filling.set(true);
        self.title.set_text(&shown(&draft.title));
        let buffer = self.body.buffer();
        // Undo must not bring back the text of another note.
        buffer.begin_irreversible_action();
        buffer.set_text(&shown(&draft.text));
        buffer.end_irreversible_action();
        buffer.place_cursor(&buffer.start_iter());
        self.filling.set(false);
    }

    fn show_notebook(&self) {
        while let Some(child) = self.notebook_name.first_child() {
            self.notebook_name.remove(&child);
        }
        let open = self.open.borrow();
        let id = open.as_ref().map(|open| &open.saved.notebook_id);
        let notebooks = self.notebooks.borrow();
        let book = notebooks.iter().find(|book| Some(&book.id) == id);
        if let Some(book) = book {
            self.notebook_name.append(&square(&book.color));
            let name = title_label(&book.name);
            name.set_max_width_chars(20);
            self.notebook_name.append(&name);
        }
        self.notebook.set_visible(book.is_some());
        let can_move = !self.destinations().is_empty();
        self.move_button.set_visible(can_move);
        // Filled before its page is shown, it kept the width it had without a name.
        self.notebook.queue_resize();
    }

    /// The notebooks that the open note can move to.
    fn destinations(&self) -> Vec<ItemList> {
        let open = self.open.borrow();
        let can_move = |open: &&Open| open.can_change() && !open.is_outdated && !open.is_waiting;
        let Some(open) = open.as_ref().filter(can_move) else {
            return Vec::new();
        };
        let owned = self.owned.borrow();
        let from = &open.stored.draft.notebook_id;
        if !owned.contains(from) {
            return Vec::new();
        }
        let mut books = self.notebooks.borrow().clone();
        books.retain(|book| book.id != *from && owned.contains(&book.id));
        books
    }

    /// Moving deletes the note where it was, so both notebooks have to belong to the user.
    async fn find_owned(&self) {
        let latest = self.latest_owned.get() + 1;
        self.latest_owned.set(latest);
        let session = self.client.session_state().await;
        let is_possible = matches!(
            session,
            Ok(SessionState::SignedIn {
                hosted: false,
                access: AccountAccess::ReadWrite,
                ..
            })
        );
        let mut owned = Vec::new();
        let books = self.notebooks.borrow().clone();
        for book in books.iter().filter(|book| is_possible && book.can_write) {
            let controls = self.client.list_controls(book.id.clone()).await;
            if controls.is_ok_and(|controls| controls.can_edit && controls.delete_block.is_none()) {
                owned.push(book.id.clone());
            }
        }
        if latest == self.latest_owned.get() {
            self.owned.replace(owned);
            self.show_notebook();
        }
    }

    fn choose_notebook(&self) {
        let menu = Menu::new("Move note", 192, false);
        let books = self.destinations();
        // A short menu that scrolls has an empty line at its end.
        if books.len() > 8 {
            menu.scroll();
        }
        for book in books {
            menu.add(Item {
                icon: "folder",
                title: &book.name,
                action: "win.move-note",
                target: Some(book.id.to_variant()),
                classes: &[],
            });
        }
        menu.open(&self.move_button, &self.move_button);
    }

    /// Asks first. Then what was typed is saved, and exactly that version moves.
    pub async fn move_to(self: Rc<Self>, notebook_id: String) {
        let Some(id) = self.open_id() else { return };
        let books = self.destinations();
        let Some(book) = books.into_iter().find(|book| book.id == notebook_id) else {
            return;
        };
        let title = self.title.text();
        let title = if title.trim().is_empty() {
            "Untitled"
        } else {
            title.trim()
        };
        let text = format!("Move “{title}” to “{}”?", book.name);
        let answers = [("Cancel", Kind::Quiet), ("Move note", Kind::Main)];
        if question::ask(&self.root, "Move note?", Some(&text), &answers).await != 1
            || self.open_id().as_ref() != Some(&id)
            || !self.save().await
        {
            return;
        }
        let version = {
            let open = self.open.borrow();
            let open = open.as_ref().filter(|open| open.stored.note_id == id);
            open.map(|open| (open.is_waiting, open.stored.revision.clone()))
        };
        let Some((is_waiting, revision)) = version else {
            return;
        };
        if is_waiting {
            return question::say(&self.root, NOT_MOVED, NOT_SYNCED).await;
        }
        self.saving.set(true);
        self.say_state("Moving…");
        let moving = self.client.move_note(id.clone(), revision, notebook_id);
        let answer = self.hold(moving).await;
        self.saving.set(false);
        self.say_state("");
        if self.open_id() != Some(id) {
            return;
        }
        let answer = answer.map(|answer| (answer.outcome, answer.links_confirmed));
        let (what, text) = match answer {
            Ok((MoveResult::Saved { item_id }, has_links)) => {
                match self.hold(self.client.note_details(item_id)).await {
                    Ok(moved) => self.set_open(moved),
                    Err(_) => self.close(),
                }
                if has_links {
                    return;
                }
                ("The note was moved", CHECK_LINKS.to_owned())
            }
            Ok((MoveResult::Conflict, _)) => (NOT_MOVED, CHANGED_MEANWHILE.to_owned()),
            Ok((MoveResult::Refused { reason }, _)) => (NOT_MOVED, refusal(reason).to_owned()),
            Ok((MoveResult::CopyPending { .. }, _)) => {
                self.close();
                (NOT_FINISHED, COPY_PENDING.to_owned())
            }
            Ok((MoveResult::RemovalPending { .. } | MoveResult::CheckBoth { .. }, _)) => {
                self.close();
                (NOT_FINISHED, REMOVAL_PENDING.to_owned())
            }
            Err(error) => (NOT_MOVED, message(&error)),
        };
        question::say(&self.root, what, &text).await;
        self.refresh().await;
    }

    fn say_state(&self, state: &str) {
        self.state.set_label(state);
    }

    fn say_problem(&self, text: &str) {
        self.say_state("Not saved");
        self.notice_text.set_label(text);
        self.notice.set_visible(true);
    }

    /// What the fields say, if that is not what is stored.
    fn unsaved(&self) -> Option<NoteDraft> {
        let open = self.open.borrow();
        let open = open.as_ref().filter(|open| open.can_change())?;
        let typed = NoteDraft {
            notebook_id: open.saved.notebook_id.clone(),
            title: self.title.text().into(),
            text: self.text(),
        };
        (typed != open.saved).then_some(typed)
    }

    pub fn has_changes(&self) -> bool {
        self.saving.get() || self.unsaved().is_some()
    }

    fn typed(self: &Rc<Self>) {
        if self.filling.get() || self.open.borrow().is_none() {
            return;
        }
        self.stop_timer();
        if self.unsaved().is_none() {
            return self.say_state("");
        }
        let open = self.open.borrow();
        if open.as_ref().is_some_and(|open| open.is_outdated) {
            return;
        }
        self.say_state("Unsaved changes");
        let page = Rc::downgrade(self);
        let timer = glib::timeout_add_local_once(SAVE_AFTER, move || {
            let Some(page) = page.upgrade() else { return };
            page.timer.take();
            glib::spawn_future_local(async move { page.save().await });
        });
        self.timer.replace(Some(timer));
    }

    fn stop_timer(&self) {
        if let Some(timer) = self.timer.take() {
            timer.remove();
        }
    }

    /// Gives whether everything that was typed is safe now.
    pub async fn save(self: &Rc<Self>) -> bool {
        self.stop_timer();
        // The next save changes the version that this one makes.
        while self.saving.get() {
            glib::timeout_future(Duration::from_millis(50)).await;
        }
        while let Some(typed) = self.unsaved() {
            let version = {
                let open = self.open.borrow();
                let open = open.as_ref().filter(|open| !open.is_outdated);
                open.map(|open| (open.stored.note_id.clone(), open.stored.revision.clone()))
            };
            let Some((id, revision)) = version else {
                return false;
            };
            self.saving.set(true);
            self.say_state("Saving…");
            let answer = self
                .client
                .update_note(id.clone(), revision, typed.clone(), None)
                .await;
            self.saving.set(false);
            // Somebody else may have signed in meanwhile.
            if self.open_id() != Some(id) {
                return true;
            }
            let (result, current) = match answer {
                Ok(answer) => (Ok(answer.result), answer.current),
                Err(error) => (Err(error), None),
            };
            match result {
                Ok(result @ (SaveResult::Saved | SaveResult::Waiting { .. })) => {
                    self.set_saved(typed, current, result != SaveResult::Saved);
                }
                Ok(SaveResult::Conflict) | Err(CoreError::NotFound) => {
                    self.set_outdated();
                    return false;
                }
                Ok(SaveResult::Refused { reason, .. }) => {
                    self.say_problem(refusal(reason));
                    return false;
                }
                Err(error) => {
                    self.say_problem(&message(&error));
                    if let (CoreError::SessionEnded, Some(sign_in)) = (&error, self.sign_in.get()) {
                        sign_in();
                    }
                    return false;
                }
            }
        }
        true
    }

    /// Only what was sent is safe. What was typed since belongs to the next save.
    fn set_saved(&self, draft: NoteDraft, current: Option<NoteDetails>, is_waiting: bool) {
        if let Some(open) = &mut *self.open.borrow_mut() {
            open.saved = draft;
            open.is_waiting = is_waiting;
            match current {
                Some(current) => open.stored = current,
                // Without its version another save could change what somebody else wrote.
                None => open.is_outdated = true,
            }
        }
        self.show_notebook();
        self.notice.set_visible(false);
        self.say_state(if is_waiting {
            "Saved on this device. Waiting to sync."
        } else {
            "Saved"
        });
    }

    fn set_outdated(&self) {
        if let Some(open) = &mut *self.open.borrow_mut() {
            open.is_outdated = true;
        }
        self.show_notebook();
        self.say_problem(CHANGED);
    }

    /// The core says that notes have changed, which can be by this page as well.
    pub async fn refresh(self: &Rc<Self>) {
        self.show_notebook();
        let page = self.clone();
        glib::spawn_future_local(async move { page.find_owned().await });
        let before = {
            let open = self.open.borrow();
            open.as_ref().map(|open| open.stored.clone())
        };
        let Some(before) = before.filter(|_| !self.saving.get()) else {
            return;
        };
        let now = self.client.note_details(before.note_id.clone()).await;
        {
            let open = self.open.borrow();
            let is_same = open.as_ref().is_some_and(|open| open.stored == before);
            if !is_same || self.saving.get() {
                return;
            }
        }
        let has_typed = self.unsaved().is_some();
        match now {
            Ok(now) if now == before => {}
            // Only the version is new, or what may be done with it.
            Ok(now) if now.draft == before.draft && now.can_write == before.can_write => {
                if let Some(open) = &mut *self.open.borrow_mut() {
                    open.stored = now;
                    open.is_outdated = false;
                }
                let was_waiting = {
                    let mut open = self.open.borrow_mut();
                    let open = open.as_mut();
                    open.is_some_and(|open| std::mem::take(&mut open.is_waiting))
                };
                if has_typed {
                    // It can be saved over this version again.
                    self.notice.set_visible(false);
                    self.typed();
                } else if was_waiting {
                    self.say_state("Saved");
                }
            }
            Ok(now) if !has_typed => self.set_open(now),
            Ok(_) => self.set_outdated(),
            Err(CoreError::NotFound) if !has_typed => self.close(),
            Err(CoreError::NotFound) => self.set_outdated(),
            // It is asked for again with the next change.
            Err(_) => {}
        }
        self.show_notebook();
    }

    fn close(&self) {
        self.stop_timer();
        self.open.take();
        self.sides.set_visible_child_name("nothing");
        self.mark();
    }

    /// Opens a new note, with its title ready to be typed over.
    pub async fn create(self: Rc<Self>, notebook_id: String) {
        if !self.save().await {
            return;
        }
        self.search.entry.set_text("");
        let draft = NoteDraft {
            notebook_id,
            title: String::new(),
            text: String::new(),
        };
        let answer = self.hold(self.client.create_note(draft, None)).await;
        let why = match answer {
            Ok(answer) => match (answer.result, answer.current) {
                (_, Some(note)) => {
                    self.set_open(note);
                    self.title.grab_focus();
                    return self.title.select_region(0, -1);
                }
                (SaveResult::Refused { reason, .. }, None) => refusal(reason).to_owned(),
                (SaveResult::Conflict, None) => "Try again.".to_owned(),
                // It is there, and comes into the list.
                _ => return,
            },
            Err(error) => message(&error),
        };
        question::say(&self.root, "The note was not created", &why).await;
    }

    async fn save_copy(self: Rc<Self>) {
        let Some(draft) = self.unsaved() else { return };
        if self.saving.replace(true) {
            return;
        }
        self.say_state("Saving a copy…");
        let id = self.open_id();
        let answer = self
            .hold(self.client.create_note(as_copy(draft), None))
            .await;
        self.saving.set(false);
        if self.open_id() != id {
            return;
        }
        match answer {
            Ok(answer) => match (answer.result, answer.current) {
                (_, Some(copy)) => {
                    self.set_open(copy);
                    self.say_state("Saved as a copy");
                    self.body.grab_focus();
                }
                (SaveResult::Refused { reason, .. }, None) => self.say_problem(refusal(reason)),
                (SaveResult::Conflict, None) => {
                    self.say_problem("The copy was not saved. Your text is still here.");
                }
                // It is stored, so a second one must not be made.
                _ => self.close(),
            },
            Err(error) => self.say_problem(&message(&error)),
        }
    }

    async fn discard(self: Rc<Self>) {
        let Some(id) = self.open_id() else { return };
        if !question::may_delete(&self.root, "Discard changes?", None, "Discard").await {
            return;
        }
        if self.saving.get() || self.open_id().as_ref() != Some(&id) {
            return;
        }
        match self.hold(self.client.note_details(id)).await {
            Ok(note) => self.set_open(note),
            Err(_) => self.close(),
        }
    }

    async fn delete_note(self: Rc<Self>) {
        let Some(id) = self.open_id() else { return };
        let title = self.title.text();
        let title = if title.trim().is_empty() {
            "Untitled"
        } else {
            title.trim()
        };
        let text = format!(
            "“{title}” will be deleted. This cannot be undone. The server keeps the note and its \
             earlier versions, encrypted."
        );
        if !question::may_delete(&self.root, "Delete note?", Some(&text), "Delete note").await {
            return;
        }
        self.stop_timer();
        while self.saving.get() {
            glib::timeout_future(Duration::from_millis(50)).await;
        }
        let revision = {
            let open = self.open.borrow();
            let open = open.as_ref().filter(|open| open.stored.note_id == id);
            open.map(|open| open.stored.revision.clone())
        };
        let Some(revision) = revision else { return };
        self.saving.set(true);
        let result = self.client.delete_note(id, revision, None).await;
        self.saving.set(false);
        let why = match result {
            Ok(SaveResult::Saved | SaveResult::Waiting { .. }) | Err(CoreError::NotFound) => {
                return self.close();
            }
            Ok(SaveResult::Conflict) => "It was changed elsewhere.".to_owned(),
            Ok(SaveResult::Refused { reason, .. }) => refusal(reason).to_owned(),
            Err(error) => message(&error),
        };
        question::say(&self.root, "The note was not deleted", &why).await;
        self.refresh().await;
        // What was typed before is saved after all.
        self.typed();
    }
}

/// GTK takes no text with a NUL character in it.
fn shown(text: &str) -> String {
    text.replace('\0', "\u{fffd}")
}

/// The name that the web app gives a copy. It is never there twice.
fn as_copy(mut draft: NoteDraft) -> NoteDraft {
    const COPY: &str = " (conflicted copy)";
    if draft.title.trim().is_empty() {
        draft.title = "Untitled".to_owned();
    }
    if !draft.title.ends_with(COPY) {
        draft.title.push_str(COPY);
    }
    draft
}

fn row(note: &NoteEntry, book: Option<&ItemList>) -> gtk::ListBoxRow {
    let title = if note.title.trim().is_empty() {
        "Untitled".to_owned()
    } else {
        shown(&note.title)
    };
    let head = gtk::Box::builder().spacing(8).build();
    let name = title_label(&title);
    name.set_hexpand(true);
    name.add_css_class("note-name");
    head.append(&name);
    let edited = edited_text(note.edited_ms);
    let date = title_label(&edited);
    date.add_css_class("note-date");
    head.append(&date);

    let under = gtk::Box::builder()
        .spacing(6)
        .css_classes(["note-under"])
        .build();
    if let Some(book) = book {
        under.append(&square(&book.color));
        let name = title_label(&book.name);
        name.set_max_width_chars(14);
        under.append(&name);
        under.append(&gtk::Label::new(Some("·")));
    }
    let excerpt = one_line(&shown(&note.excerpt));
    under.append(&title_label(&excerpt));

    let words = gtk::Box::builder()
        .orientation(gtk::Orientation::Vertical)
        .spacing(2)
        .hexpand(true)
        .build();
    words.append(&head);
    words.append(&under);
    let line = gtk::Box::builder().spacing(8).build();
    let sign = icon("sticky-note", 16);
    sign.add_css_class("dim-label");
    line.append(&sign);
    line.append(&words);
    let row = gtk::ListBoxRow::builder()
        .child(&line)
        .name(format!("{} note", note.id))
        .css_classes(["note-row"])
        .build();
    let mut spoken = vec![title, edited];
    spoken.extend(book.map(|book| book.name.clone()));
    if note.waiting {
        spoken.push("Not synced yet".to_owned());
    }
    row.update_property(&[accessible::Property::Label(&spoken.join(", "))]);
    row
}

fn square(color: &str) -> gtk::Box {
    gtk::Box::builder()
        .valign(gtk::Align::Center)
        .css_classes(["note-dot", &fill(color)])
        .build()
}

fn one_line(text: &str) -> String {
    let words: Vec<_> = text.split_whitespace().collect();
    if words.is_empty() {
        "Empty note".to_owned()
    } else {
        words.join(" ")
    }
}

fn edited_text(edited_ms: i64) -> String {
    let edited = glib::DateTime::from_unix_utc(edited_ms.div_euclid(1000));
    let zone = glib::TimeZone::new(Some(&shown_zone()));
    let Ok(edited) = edited.and_then(|edited| edited.to_timezone(&zone)) else {
        return String::new();
    };
    let (date, today) = (civil(&edited), today());
    if date == today {
        time_text(edited.hour(), edited.minute())
    } else if date.year == today.year {
        text(date, "%b %-d")
    } else {
        text(date, "%b %-d, %Y")
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_copy_is_named_once() {
        let draft = |title: &str| NoteDraft {
            notebook_id: "book".to_owned(),
            title: title.to_owned(),
            text: "Text".to_owned(),
        };
        let copy = as_copy(draft("Trip"));
        assert_eq!(copy, draft("Trip (conflicted copy)"));
        assert_eq!(as_copy(copy.clone()), copy);
        assert_eq!(as_copy(draft(" ")), draft("Untitled (conflicted copy)"));
    }

    #[test]
    fn the_list_has_the_text_on_one_line() {
        assert_eq!(one_line("# One\n\n  two\tthree\n"), "# One two three");
        assert_eq!(one_line(" \n"), "Empty note");
    }
}

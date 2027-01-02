use std::cell::{Cell, RefCell};
use std::collections::HashSet;
use std::rc::Rc;
use std::sync::Arc;
use std::time::Duration;

use adw::prelude::*;
use gtk::{accessible, gdk, gio, glib};
use silentsuite_core::{
    AccountAccess, CivilDate, CivilDateTime, CoreClient, CoreError, EditScope, EventSpan, ItemList,
    Occurrence, SaveResult, SessionState, SyncPhase, SyncStatus, WaitingChange, WaitingContent,
    WaitingState,
};

use crate::app::{self, NAME};
use crate::calendar_page::CalendarPage;
use crate::contact_editor::ContactEditor;
use crate::contacts::ContactsView;
use crate::dates::{
    add_months, clock, first_of_month, first_weekday, now, seconds, shown_zone, six_weeks, today,
    Mode,
};
use crate::editor::Editor;
use crate::event::{arrange, DayEvent};
use crate::first_notebook::FirstNotebook;
use crate::frame::{Frame, Problem, Target};
use crate::look::{self, icon, Choices, Theme};
use crate::model::{discard_problem, message, refusal, Changed, Model};
use crate::moment_row::name_menu_button;
use crate::notes_page::NotesPage;
use crate::popup::{name_symbol, watch_focus_keys};
use crate::preferences;
use crate::question::{self, Kind};
use crate::reminders::Reminders;
use crate::series_question;
use crate::settings_page::SettingsPage;
use crate::shell::{Dot, Entry, Shell, Words};
use crate::sign_in::SignIn;
use crate::task_editor::TaskEditor;
use crate::tasks::TasksView;
use crate::week::Drawn;

/// shortcuts.ui lists them for the user.
pub const KEYS: [(&str, &[&str]); 17] = [
    ("win.area::calendar", &["<Alt>1"]),
    ("win.area::tasks", &["<Alt>2"]),
    ("win.area::contacts", &["<Alt>3"]),
    ("win.area::notes", &["<Alt>4"]),
    ("win.search", &["<Ctrl>f"]),
    ("win.view::month", &["<Ctrl>1"]),
    ("win.view::week", &["<Ctrl>2"]),
    ("win.today", &["<Ctrl>t"]),
    ("win.previous", &["<Alt>Left"]),
    ("win.next", &["<Alt>Right"]),
    ("win.new", &["<Ctrl>n"]),
    ("win.sync", &["<Ctrl>r", "F5"]),
    ("win.show-sidebar", &["F9"]),
    ("win.preferences", &["<Ctrl>comma"]),
    ("win.show-help-overlay", &["<Ctrl>question"]),
    ("window.close", &["<Ctrl>w"]),
    ("app.quit", &["<Ctrl>q"]),
];

/// Where the web app has something that this app does not have yet.
const NOT_YET: [&str; 2] = ["Not available yet", "Use the web app for this."];

/// A note that was not saved is not edited again, because another client may have it by now.
const SAVE_COPY: &str = "Save as a copy";

/// What the window is about, as the sidebar offers it.
#[derive(Clone, Copy, PartialEq, Eq)]
enum Area {
    Calendar,
    Tasks,
    Notes,
    Contacts,
    /// Of an own server.
    Admin,
    Settings,
}

impl Area {
    const ALL: [Self; 6] = [
        Self::Calendar,
        Self::Tasks,
        Self::Notes,
        Self::Contacts,
        Self::Admin,
        Self::Settings,
    ];

    fn entry(self) -> Entry {
        let (name, title, icon) = match self {
            Self::Calendar => ("calendar", "Calendar", "calendar-days"),
            Self::Tasks => ("tasks", "Tasks", "square-check-big"),
            Self::Notes => ("notes", "Notes", "sticky-note"),
            Self::Contacts => ("contacts", "Contacts", "users"),
            Self::Admin => ("admin", "Admin", "shield"),
            Self::Settings => ("settings", "Settings", "settings"),
        };
        Entry { name, title, icon }
    }

    fn name(self) -> &'static str {
        self.entry().name
    }

    fn title(self) -> &'static str {
        self.entry().title
    }

    /// What its lists are called, and what the button for something new says. The calendar has a line
    /// of its own with such a button. The other areas are not there yet.
    fn words(self) -> Option<(Words, &'static str)> {
        let (title, one, add, new) = match self {
            Self::Calendar => ("Calendars", "calendar", "calendar-plus", ""),
            Self::Tasks => ("Task Lists", "task list", "list-plus", "New Task"),
            Self::Contacts => ("Address Books", "address book", "book-plus", "New Contact"),
            Self::Notes => ("Notebooks", "notebook", "folder-plus", "New note"),
            Self::Admin | Self::Settings => return None,
        };
        Some((Words { title, one, add }, new))
    }

    /// The one whose editor the change belongs to.
    fn of(target: &Target) -> Self {
        match target {
            Target::NewEvent(_) | Target::Event(_) => Self::Calendar,
            Target::NewTask | Target::Task(_) => Self::Tasks,
            Target::NewContact | Target::Contact(_) => Self::Contacts,
            Target::Kept(change, _) => match change.content {
                WaitingContent::ForEvent { .. } | WaitingContent::Unknown => Self::Calendar,
                WaitingContent::ForTask { .. } => Self::Tasks,
                WaitingContent::ForContact { .. } => Self::Contacts,
                WaitingContent::ForNote { .. } => Self::Notes,
            },
        }
    }
}

pub struct MainWindow {
    model: Rc<Model>,
    window: adw::ApplicationWindow,
    pages: gtk::Stack,
    /// Made anew for each time the user is signed out, so nothing typed stays behind.
    sign_in: RefCell<Option<Rc<SignIn>>>,
    /// Over the page, next to the buttons that change it.
    title: gtk::Label,
    shell: Rc<Shell>,
    choices: Choices,
    app_menu: gio::Menu,
    access: adw::Banner,
    /// The changes that wait.
    waiting: adw::Banner,
    views: gtk::Stack,
    calendar: Rc<CalendarPage>,
    tasks: Rc<TasksView>,
    contacts: Rc<ContactsView>,
    notes: Rc<NotesPage>,
    first_notebook: Rc<FirstNotebook>,
    settings: Rc<SettingsPage>,
    new: gio::SimpleAction,
    new_button: gtk::Button,
    new_event: gtk::Button,
    /// The line over the page. The calendar has another one.
    tools: gtk::Box,
    view: gio::SimpleAction,
    area: Cell<Area>,
    area_action: gio::SimpleAction,
    mode: Cell<Mode>,
    date: Cell<CivilDate>,
    today: Cell<CivilDate>,
    hidden: RefCell<HashSet<String>>,
    /// Those the sidebar shows.
    lists: RefCell<Vec<ItemList>>,
    /// Whose they are.
    listed: Cell<Option<Area>>,
    /// The tasks and contacts that are changed without an editor. Until they are read again, another
    /// click would change a version that is not there any more.
    changing: RefCell<HashSet<String>>,
    /// While the changes that wait are sent again.
    checking: Cell<bool>,
    /// Whether the page that says so is shown.
    locked: Cell<bool>,
    /// While it is open.
    editor: RefCell<Option<Rc<Frame>>>,
    /// While the user is asked whether to quit, or whether to close the window.
    leaving: Cell<bool>,
    /// The user wants to quit, but the window is closing and waits for a save.
    quits_next: Cell<bool>,
    reminders: Rc<Reminders>,
    needs: RefCell<Vec<Need>>,
}

/// What a hidden window would keep from the user. There can be more than one, and each is news.
#[derive(Clone, Copy, PartialEq, Eq)]
enum Need {
    Failed,
    SignedOut,
    Ended,
    Locked,
    NoReminders,
}

impl MainWindow {
    pub fn open(app: &adw::Application, client: Arc<CoreClient>, is_visible: bool) {
        let today = today();
        let text = glib::VariantTy::STRING;
        let model = Model::new(client.clone());
        let choices = Choices::new(app);
        let first = [Area::Calendar, Area::Tasks, Area::Notes, Area::Contacts];
        let synced = glib::clone!(
            #[weak]
            model,
            #[upgrade_or_default]
            move || sync_text(model.sync().as_ref())
        );
        let shell = Shell::new(
            &first.map(Area::entry),
            Area::Admin.entry(),
            Area::Settings.entry(),
            synced,
        );
        shell.set_theme(choices.theme());
        let new_button = || {
            gtk::Button::builder()
                .css_classes(["suggested-action", "compact"])
                .action_name("win.new")
                .valign(gtk::Align::Center)
                .build()
        };
        let new_event = new_button();
        name_new(&new_event, "New event");
        let main = Rc::new(Self {
            tasks: TasksView::new(),
            contacts: ContactsView::new(client.clone()),
            notes: NotesPage::new(client),
            first_notebook: FirstNotebook::new(model.clone()),
            settings: SettingsPage::new(model.clone()),
            reminders: Reminders::new(app, model.clone()),
            model,
            window: adw::ApplicationWindow::builder()
                .application(app)
                .title(NAME)
                .default_width(1280)
                .default_height(837)
                .width_request(768)
                .height_request(480)
                .build(),
            pages: gtk::Stack::new(),
            sign_in: RefCell::default(),
            title: gtk::Label::builder()
                .xalign(0.0)
                .hexpand(true)
                .ellipsize(gtk::pango::EllipsizeMode::End)
                .css_classes(["page-title"])
                .accessible_role(gtk::AccessibleRole::Heading)
                .build(),
            shell,
            choices,
            app_menu: gio::Menu::new(),
            access: adw::Banner::new(""),
            waiting: adw::Banner::builder()
                .use_markup(false)
                .button_label("Check Again")
                .build(),
            views: gtk::Stack::builder().vexpand(true).build(),
            calendar: CalendarPage::new(&new_event),
            new: gio::SimpleAction::new("new", None),
            new_button: new_button(),
            new_event,
            tools: gtk::Box::builder()
                .spacing(8)
                .css_classes(["page-tools"])
                .build(),
            view: gio::SimpleAction::new_stateful("view", Some(text), &"week".to_variant()),
            area: Cell::new(Area::Calendar),
            area_action: gio::SimpleAction::new_stateful(
                "area",
                Some(text),
                &Area::Calendar.name().to_variant(),
            ),
            mode: Cell::new(Mode::Week),
            date: Cell::new(today),
            today: Cell::new(today),
            hidden: RefCell::default(),
            lists: RefCell::default(),
            listed: Cell::default(),
            changing: RefCell::default(),
            checking: Cell::default(),
            locked: Cell::default(),
            editor: RefCell::default(),
            leaving: Cell::default(),
            quits_next: Cell::default(),
            needs: RefCell::default(),
        });
        main.add_actions();
        main.guard_changes(app);
        main.add_pages();
        main.watch_the_clock();
        if is_visible {
            main.window.present();
        }
        main.model.show(&main.shown_days());
        // This keeps the window's state for as long as the app runs.
        let watcher = main.clone();
        main.model.listen(move |change| match change {
            Changed::Session => {
                let is_stored = watcher.reminders.check_account();
                watcher.draw_session();
                watcher.refresh_editor();
                watcher.come_up();
                watcher.show_reminders();
                if !is_stored {
                    watcher.say_went_wrong();
                }
            }
            Changed::Calendar => {
                watcher.calendar.forget_events();
                watcher.draw();
                watcher.find_events();
            }
            Changed::Tasks | Changed::Contacts => watcher.draw(),
            Changed::Notes => {
                watcher.draw();
                let notes = watcher.notes.clone();
                glib::spawn_future_local(async move { notes.refresh().await });
            }
            Changed::Sync => {
                watcher.draw_sync();
                watcher.first_notebook.check(false);
                if watcher.locked.get() != watcher.model.is_locked() {
                    watcher.draw();
                }
                watcher.refresh_editor();
                watcher.come_up();
            }
            Changed::Reminders => watcher.show_reminders(),
            Changed::Settings => watcher.settings.draw(),
            Changed::Dates => watcher.follow_dates(),
        });
        let watcher = main.clone();
        main.reminders.connect_blocked(move || {
            watcher.come_up();
            watcher.show_reminders();
        });
    }

    /// Everything with a date or a time can be different now.
    fn follow_dates(&self) {
        if self.date.get() == self.today.replace(today()) {
            self.date.set(self.today.get());
        }
        self.model.show(&self.shown_days());
        let model = self.model.clone();
        glib::spawn_future_local(async move { model.read_tasks().await });
    }

    fn show_reminders(&self) {
        let reminders = self.reminders.clone();
        glib::spawn_future_local(async move { reminders.show_due().await });
    }

    /// Shows a hidden window as soon as there would be no more reminders, or nothing new for them.
    fn come_up(&self) {
        let mut needs = Vec::new();
        match self.model.session() {
            None if self.model.failed() => needs.push(Need::Failed),
            None | Some(SessionState::Opening | SessionState::SignedIn { .. }) => {}
            Some(SessionState::SignedOut) => needs.push(Need::SignedOut),
            Some(SessionState::Ended { .. }) => needs.push(Need::Ended),
        }
        if self.model.username().is_some() {
            if self.model.is_locked() {
                needs.push(Need::Locked);
            }
            if !self.reminders.are_shown() {
                needs.push(Need::NoReminders);
            }
        }
        let before = self.needs.replace(needs);
        if self.has_news_since(&before) {
            self.show_window();
        }
    }

    fn has_news_since(&self, before: &[Need]) -> bool {
        let needs = self.needs.borrow();
        needs.iter().any(|need| !before.contains(need))
    }

    /// Leaves one that is not hidden where it is.
    fn show_window(&self) {
        if !self.window.is_visible() {
            self.window.present();
        }
    }

    /// Has closing the window and quitting ask first. A click on a notification comes here too.
    fn guard_changes(self: &Rc<Self>, app: &adw::Application) {
        let quit = action("quit", None);
        quit.connect_activate(glib::clone!(
            #[weak(rename_to = main)]
            self,
            move |_, _| main.quit()
        ));
        app.add_action(&quit);
        for name in ["open-event", "open-task"] {
            let open = action(name, Some(glib::VariantTy::STRING));
            open.connect_activate(glib::clone!(
                #[weak(rename_to = main)]
                self,
                move |_, value| {
                    main.window.present();
                    let id = value.and_then(|value| value.get());
                    // Nothing comes over what is open.
                    let can_open = main.model.username().is_some()
                        && !main.model.is_locked()
                        && main.window.visible_dialog().is_none();
                    let Some(id) = id.filter(|_| can_open) else {
                        return;
                    };
                    let (area, target) = if name == "open-task" {
                        (Area::Tasks, Target::Task(id))
                    } else {
                        (Area::Calendar, Target::Event(id))
                    };
                    main.show_area(area);
                    main.edit(target);
                }
            ));
            app.add_action(&open);
        }
        self.window.connect_close_request(glib::clone!(
            #[weak(rename_to = main)]
            self,
            #[upgrade_or]
            glib::Propagation::Proceed,
            move |_| {
                main.close();
                glib::Propagation::Stop
            }
        ));
    }

    /// While reminders are on the app keeps running without its window. Then only what was typed can
    /// be lost.
    fn close(self: &Rc<Self>) {
        if !self.reminders.are_shown() {
            return self.quit();
        }
        if self.notes.has_changes() {
            let main = self.clone();
            glib::spawn_future_local(async move {
                // Nobody would see that it was not saved.
                if !main.notes.save().await {
                    main.show_window();
                }
            });
        }
        let editor = self.editor.borrow().clone();
        let Some(editor) = editor.filter(|editor| editor.has_changes()) else {
            return self.window.set_visible(false);
        };
        if self.leaving.replace(true) {
            return;
        }
        let main = self.clone();
        glib::spawn_future_local(async move {
            let before = main.needs.borrow().clone();
            let was_busy = editor.is_busy();
            main.quits_next.set(false);
            while editor.is_busy() {
                glib::timeout_future(Duration::from_millis(100)).await;
            }
            if main.quits_next.take() {
                main.leaving.set(false);
                return main.quit();
            }
            // It closes itself when all went well. Otherwise it now says why not.
            let may_close = if was_busy {
                editor.is_closed()
            } else {
                main.may_delete("Discard changes?", "Discard", 0).await
            };
            if may_close {
                editor.close();
                // Meanwhile the session may have ended, and nobody has seen that.
                main.window.set_visible(main.has_news_since(&before));
            }
            main.leaving.set(false);
        });
    }

    /// Saves the open note first.
    fn quit(self: &Rc<Self>) {
        if !self.notes.has_changes() {
            return self.quit_unless_lost(false);
        }
        let main = self.clone();
        glib::spawn_future_local(async move {
            let is_safe = main.notes.save().await;
            main.quit_unless_lost(!is_safe);
        });
    }

    /// Asks first if something is lost: typed text, or a change that could not be stored.
    fn quit_unless_lost(self: &Rc<Self>, has_note: bool) {
        let Some(app) = self.window.application() else {
            return;
        };
        let editor = self.editor.borrow().clone();
        let waiting = self.model.waiting();
        let waiting = waiting.iter().filter(|change| !change.stored).count();
        let is_changing = !self.changing.borrow().is_empty();
        let has_changes =
            has_note || is_changing || editor.is_some_and(|editor| editor.has_changes());
        if waiting == 0 && !has_changes {
            app.quit();
            return;
        }
        if self.leaving.replace(true) {
            self.quits_next.set(true);
            return;
        }
        let main = self.clone();
        glib::spawn_future_local(async move {
            let question = "Quit and delete changes?";
            if main.may_delete(question, "Quit", waiting).await {
                app.quit();
            }
            main.leaving.set(false);
        });
    }

    /// Asks before changes are lost. `waiting` is how many the server has not confirmed.
    async fn may_delete(&self, question: &str, button: &str, waiting: usize) -> bool {
        let text = format!("Changes the server has not confirmed: {waiting}");
        let text = (waiting > 0).then_some(&*text);
        // Nobody sees a question in a hidden window.
        self.show_window();
        question::may_delete(&self.window, question, text, button).await
    }

    fn refresh_editor(&self) {
        let editor = self.editor.borrow().clone();
        if let Some(editor) = editor {
            let session = self.model.session();
            editor.refresh(matches!(session, Some(SessionState::Ended { .. })));
        }
    }

    fn add_actions(self: &Rc<Self>) {
        let day = <(i32, i32, i32)>::static_variant_type();
        let text = glib::VariantTy::STRING;

        self.on(&self.view, |main, value| {
            let Some(value) = value.filter(|value| value.is::<String>()) else {
                return;
            };
            let mode = Mode::from_name(value.str().unwrap_or_default());
            main.go(mode, main.date.get());
        });
        self.on(&action("previous", None), |main, _| main.step(-1));
        self.on(&action("next", None), |main, _| main.step(1));
        self.on(&action("today", None), |main, _| {
            main.go(main.mode.get(), main.today.get());
        });
        self.on(&action("show-week", Some(&day)), |main, value| {
            if let Some(day) = value.and_then(day_from) {
                main.go(Mode::Week, day);
            }
        });
        self.on(&action("show-day", Some(&day)), |main, value| {
            if let Some(day) = value.and_then(day_from) {
                main.show_area(Area::Calendar);
                main.go(main.mode.get(), day);
            }
        });
        let steps = Some(glib::VariantTy::INT32);
        self.on(&action("step-month", steps), |main, value| {
            if let Some(steps) = value.and_then(|value| value.get()) {
                let month = first_of_month(main.date.get());
                main.go(main.mode.get(), add_months(month, steps));
            }
        });
        self.on(&action("show-list", Some(text)), |main, value| {
            if let Some(id) = value.and_then(|value| value.get::<String>()) {
                if !main.hidden.borrow_mut().remove(&id) {
                    main.hidden.borrow_mut().insert(id);
                }
                main.draw();
                main.find_events();
            }
        });
        self.on(&action("move-note", Some(text)), |main, value| {
            if let Some(id) = value.and_then(|value| value.get()) {
                glib::spawn_future_local(main.notes.clone().move_to(id));
            }
        });
        self.on(&self.new, |main, _| {
            match main.area.get() {
                Area::Calendar => {}
                Area::Tasks => return main.edit(Target::NewTask),
                Area::Contacts => return main.edit(Target::NewContact),
                Area::Notes => return main.new_note(),
                Area::Admin | Area::Settings => return,
            }
            // Now, to the nearest half hour, whatever is on screen.
            let start = (seconds(now()) + 900).div_euclid(1800) * 1800;
            main.edit_new(clock(start), clock(start + 3600));
        });
        for (name, target) in [
            ("open", Target::Event as fn(String) -> Target),
            ("open-task", Target::Task),
            ("open-contact", Target::Contact),
        ] {
            self.on(&action(name, Some(text)), move |main, value| {
                if let Some(id) = value.and_then(|value| value.get()) {
                    main.edit(target(id));
                }
            });
        }
        self.on(&self.area_action, |main, value| {
            let name: String = value.and_then(|value| value.get()).unwrap_or_default();
            if let Some(area) = Area::ALL.iter().find(|area| area.name() == name) {
                main.show_area(*area);
            }
        });
        self.on(&action("search", None), |main, _| {
            match main.area.get() {
                Area::Calendar => main.calendar.search.grab_focus(),
                Area::Tasks => main.tasks.search.entry.grab_focus(),
                Area::Contacts => main.contacts.search.entry.grab_focus(),
                Area::Notes => main.notes.search.entry.grab_focus(),
                Area::Admin | Area::Settings => false,
            };
        });
        self.on(&action("sync", None), |main, _| {
            let client = main.model.client.clone();
            glib::spawn_future_local(async move {
                // How it goes comes with the sync status.
                let _ = client.sync_now().await;
            });
        });
        self.on(&action("sign-out", None), |main, _| {
            glib::spawn_future_local(main.clone().sign_out());
        });
        self.on(&action("preferences", None), |main, _| {
            let chosen = glib::clone!(
                #[weak]
                main,
                move |is_stored: bool| {
                    main.draw_app_menu();
                    main.come_up();
                    if !is_stored {
                        main.say_went_wrong();
                    }
                }
            );
            preferences::open(&main.reminders, &main.model, &main.window, chosen);
        });
        self.on(&action("account", None), |main, _| {
            main.show_area(Area::Settings)
        });
        self.on(&action("not-yet", None), |main, _| {
            let main = main.clone();
            glib::spawn_future_local(async move { main.say(NOT_YET[0], NOT_YET[1]).await });
        });
        let theme = self.choices.theme().name().to_variant();
        let theme = gio::SimpleAction::new_stateful("theme", Some(text), &theme);
        self.on(&theme, |main, value| {
            let name: String = value.and_then(|value| value.get()).unwrap_or_default();
            let theme = Theme::from_name(&name);
            let is_stored = main.choices.set_theme(theme);
            main.shell.set_theme(theme);
            if !is_stored {
                main.say_went_wrong();
            }
        });
        self.on(&action("show-sidebar", None), |main, _| {
            let is_collapsed = !main.shell.is_collapsed();
            main.shell.set_collapsed(is_collapsed);
            if !main.choices.set_collapsed(is_collapsed) {
                main.say_went_wrong();
            }
        });
        self.on(&action("about", None), |main, _| {
            let dialog = about();
            look::at_once(|| dialog.present(Some(&main.window)));
            look::use_icons(&dialog);
        });
    }

    fn say_went_wrong(self: &Rc<Self>) {
        let main = self.clone();
        glib::spawn_future_local(async move { main.say("Something went wrong.", "").await });
    }

    /// Actions do nothing while a dialog is open or nobody is signed in, though their keys arrive.
    fn on(
        self: &Rc<Self>,
        action: &gio::SimpleAction,
        activate: impl Fn(&Rc<Self>, Option<&glib::Variant>) + 'static,
    ) {
        action.connect_activate(glib::clone!(
            #[weak(rename_to = main)]
            self,
            move |_, value| {
                if main.window.visible_dialog().is_none() && main.model.username().is_some() {
                    main.leave_menu();
                    activate(&main, value);
                }
            }
        ));
        self.window.add_action(action);
    }

    /// A dialog gives the focus back to what had it. An item of a closed menu would get no more keys.
    fn leave_menu(&self) {
        let menu = gtk::prelude::GtkWindowExt::focus(&self.window)
            .and_then(|focus| focus.ancestor(gtk::Popover::static_type()));
        if let Some(button) = menu.and_then(|menu| menu.parent()) {
            button.grab_focus();
        }
    }

    fn add_pages(self: &Rc<Self>) {
        let spinner = gtk::Spinner::builder()
            .spinning(true)
            .halign(gtk::Align::Center)
            .valign(gtk::Align::Center)
            .build();
        self.pages.add_named(&spinner, Some("loading"));
        self.pages.add_named(
            &problem_page(&format!("{NAME} Could Not Start")),
            Some("problem"),
        );
        self.pages.add_named(&adw::Bin::new(), Some("sign-in"));
        self.add_shell();
        self.pages.add_named(&self.shell.root, Some("calendar"));

        let menu = gtk::MenuButton::builder()
            .icon_name("lucide-menu-symbolic")
            .menu_model(&self.app_menu)
            .primary(true)
            .build();
        name_menu_button(&menu, "Main Menu");
        // The button inside of it gets the focus.
        if let Some(inner) = menu.first_child() {
            name_symbol(&inner, "Main Menu");
        }
        let frame = adw::HeaderBar::builder().css_classes(["frame-bar"]).build();
        frame.pack_start(&menu);
        let content = adw::ToolbarView::builder().content(&self.pages).build();
        content.add_top_bar(&frame);
        self.window.set_content(Some(&content));
        // Only keys show where the focus is.
        let click = gtk::GestureClick::builder()
            .button(0)
            .propagation_phase(gtk::PropagationPhase::Capture)
            .build();
        click.connect_pressed(glib::clone!(
            #[weak(rename_to = window)]
            self.window,
            move |_, _, _, _| gtk::prelude::GtkWindowExt::set_focus_visible(&window, false)
        ));
        self.window.add_controller(click);
        watch_focus_keys(&self.window);

        let help = gtk::Builder::from_string(include_str!("shortcuts.ui"));
        self.window
            .set_help_overlay(help.object::<gtk::ShortcutsWindow>("shortcuts").as_ref());
    }

    fn add_shell(self: &Rc<Self>) {
        self.views
            .add_named(&self.calendar.root, Some(Area::Calendar.name()));
        self.views.add_named(&self.tasks.root, Some("tasks"));
        self.views.add_named(&self.contacts.root, Some("contacts"));
        self.views.add_named(&self.notes.root, Some("notes"));
        self.connect_views();
        self.views
            .add_named(&problem_page("Could Not Load Your Data"), Some("problem"));
        let again = gtk::Button::builder()
            .label("Try Again")
            .action_name("win.sync")
            .halign(gtk::Align::Center)
            .css_classes(["pill"])
            .build();
        let locked = adw::StatusPage::builder()
            .icon_name("lucide-wifi-off-symbolic")
            .title("No Connection")
            .description("Connect to the internet to see your data.")
            .child(&again)
            .build();
        self.views
            .add_named(&look::with_tile(locked), Some("locked"));
        let admin = not_yet_page(Area::Admin.entry().icon);
        self.views.add_named(&admin, Some(Area::Admin.name()));
        let settings = Area::Settings.name();
        self.views.add_named(&self.settings.root, Some(settings));
        self.add_tools();
        let page = &self.shell.page;
        page.append(&self.access);
        page.append(&self.waiting);
        page.append(&self.tools);
        page.append(&self.views);
        self.access.connect_button_clicked(glib::clone!(
            #[weak(rename_to = main)]
            self,
            move |_| main.sign_in_again()
        ));
        self.waiting.connect_button_clicked(glib::clone!(
            #[weak(rename_to = main)]
            self,
            move |_| {
                glib::spawn_future_local(main.check_again());
            }
        ));

        // Narrower than this there is little room next to it. What the user chose stays.
        let narrow = adw::BreakpointCondition::parse("max-width: 1279px").expect("it is valid");
        let narrow = adw::Breakpoint::new(narrow);
        for is_narrow in [true, false] {
            let change = glib::clone!(
                #[weak(rename_to = main)]
                self,
                move |_: &adw::Breakpoint| {
                    if main.choices.is_collapsed().is_none() {
                        main.shell.set_collapsed(is_narrow);
                    }
                }
            );
            if is_narrow {
                narrow.connect_apply(change);
            } else {
                narrow.connect_unapply(change);
            }
        }
        self.window.add_breakpoint(narrow);
        if let Some(is_collapsed) = self.choices.is_collapsed() {
            self.shell.set_collapsed(is_collapsed);
        }
    }

    fn add_tools(&self) {
        self.tools.append(&self.title);
        self.tools.append(&self.new_button);
    }

    fn connect_views(self: &Rc<Self>) {
        self.calendar.search.connect_changed(glib::clone!(
            #[weak(rename_to = main)]
            self,
            move |_| main.find_events()
        ));
        self.calendar.connect_open(glib::clone!(
            #[weak(rename_to = main)]
            self,
            move |date, id| {
                main.go(main.mode.get(), date);
                main.edit(Target::Event(id));
            }
        ));
        self.calendar.week.connect_drawn(glib::clone!(
            #[weak(rename_to = main)]
            self,
            move |drawn| match drawn {
                Drawn::New(start, end) if main.new.is_enabled() => main.edit_new(start, end),
                Drawn::New(..) => {}
                Drawn::Changed(event, start, end) => {
                    glib::spawn_future_local(main.move_event(event, start, end));
                }
            }
        ));
        // What is drawn and not styled has the colours of the old theme until then.
        adw::StyleManager::default().connect_dark_notify(glib::clone!(
            #[weak(rename_to = main)]
            self,
            move |_| main.draw()
        ));
        self.tasks.search.connect_changed(glib::clone!(
            #[weak(rename_to = main)]
            self,
            move || {
                let search = main.tasks.search.text();
                glib::spawn_future_local(async move { main.model.find_tasks(search).await });
            }
        ));
        self.contacts.search.connect_changed(glib::clone!(
            #[weak(rename_to = main)]
            self,
            move || {
                let search = main.contacts.search.text();
                glib::spawn_future_local(async move { main.model.find_contacts(search).await });
            }
        ));
        self.notes.search.connect_changed(glib::clone!(
            #[weak(rename_to = main)]
            self,
            move || {
                let search = main.notes.search.text();
                glib::spawn_future_local(async move { main.model.find_notes(search).await });
            }
        ));
        self.first_notebook.connect(&self.notes);
        self.notes.connect_sign_in(glib::clone!(
            #[weak(rename_to = main)]
            self,
            move || main.sign_in_again()
        ));
        self.tasks.connect_set_done(glib::clone!(
            #[weak(rename_to = main)]
            self,
            move |task, done| {
                if !main.changing.borrow_mut().insert(task.id.clone()) {
                    // The box says what the user chose until then.
                    return main.draw();
                }
                glib::spawn_future_local(async move {
                    let client = &main.model.client;
                    let id = task.id.clone();
                    let result = client.set_task_done(id, task.revision, done).await;
                    main.model.read_tasks().await;
                    main.changing.borrow_mut().remove(&task.id);
                    main.say_if_not_saved(&task.title, result).await;
                    main.draw();
                });
            }
        ));
        self.contacts.connect_set_favorite(glib::clone!(
            #[weak(rename_to = main)]
            self,
            move |contact, favorite| {
                if !main.changing.borrow_mut().insert(contact.id.clone()) {
                    return;
                }
                glib::spawn_future_local(async move {
                    let client = &main.model.client;
                    let id = contact.id.clone();
                    let result = client
                        .set_contact_favorite(id, contact.revision, favorite)
                        .await;
                    main.model.read_contacts().await;
                    main.changing.borrow_mut().remove(&contact.id);
                    main.say_if_not_saved(&contact.name, result).await;
                });
            }
        ));
    }

    fn find_events(self: &Rc<Self>) {
        let main = self.clone();
        glib::spawn_future_local(async move {
            let hidden = main.hidden.borrow().clone();
            let calendars = main.model.calendars();
            main.calendar
                .find(&main.model.client, calendars, |id| hidden.contains(id))
                .await;
        });
    }

    fn new_note(&self) {
        let writable = |book: &ItemList| book.can_write;
        let mut books = self.model.notebooks();
        books.retain(writable);
        let shown: Vec<_> = books
            .iter()
            .filter(|book| !self.hidden.borrow().contains(&book.id))
            .cloned()
            .collect();
        let books = if shown.is_empty() { books } else { shown };
        if let Some(id) = self.notes.notebook_for_new(&books) {
            glib::spawn_future_local(self.notes.clone().create(id));
        }
    }

    fn edit_new(self: &Rc<Self>, start: CivilDateTime, end: CivilDateTime) {
        self.edit(Target::NewEvent(EventSpan::Timed {
            start,
            end,
            zone: Some(shown_zone()),
        }));
    }

    /// The user has drawn an event to another time, which is in the time zone of the calendar.
    async fn move_event(
        self: Rc<Self>,
        event: Box<DayEvent>,
        start: CivilDateTime,
        end: CivilDateTime,
    ) {
        let event = event.occurrence;
        if self.editor.borrow().is_some() || !self.changing.borrow_mut().insert(event.id.clone()) {
            return;
        }
        let result = self.save_moved(&event.id, &event.span, start, end).await;
        self.changing.borrow_mut().remove(&event.id);
        let (result, old, scope) = match result {
            Ok(Some((result, old, scope))) => (Ok(result), Some(old), scope),
            Ok(None) => return,
            Err(error) => (Err(error), None, EditScope::AllOccurrences),
        };
        if let (Ok(SaveResult::Saved), Some(old)) = (&result, old) {
            let main = Rc::downgrade(&self);
            return self.calendar.show_moved(move || {
                let Some(main) = main.upgrade() else { return };
                let (event, old) = (event.clone(), old.clone());
                glib::spawn_future_local(async move {
                    let result = main.move_back(&event, start, old, scope).await;
                    main.say_if_not_saved(&event.title, result).await;
                });
            });
        }
        self.say_if_not_saved(&event.title, result).await;
    }

    /// Gives the time that the event had in its own time zone, and what was changed. Nothing if the
    /// user does not want it after all.
    async fn save_moved(
        &self,
        id: &str,
        shown: &EventSpan,
        start: CivilDateTime,
        end: CivilDateTime,
    ) -> Result<Option<(SaveResult, EventSpan, EditScope)>, CoreError> {
        let client = &self.model.client;
        let details = client.event_details(id.to_owned()).await?;
        let mut draft = details.draft;
        let old = draft.span.clone();
        let (
            EventSpan::Timed {
                start: old_start,
                end: old_end,
                ..
            },
            EventSpan::Timed {
                start: shown_start,
                end: shown_end,
                ..
            },
        ) = (&mut draft.span, shown)
        else {
            return Ok(None);
        };
        let moved = |old: CivilDateTime, shown: CivilDateTime, new: CivilDateTime| {
            clock(seconds(old) + seconds(new) - seconds(shown))
        };
        *old_start = moved(*old_start, *shown_start, start);
        *old_end = moved(*old_end, *shown_end, end);
        let scope = if details.repeats {
            // Undo could not put a cut series together again.
            let Some(scope) = series_question::ask(&self.window, false, true, false).await else {
                return Ok(None);
            };
            scope
        } else {
            EditScope::AllOccurrences
        };
        let result = client
            .update_event(id.to_owned(), details.revision, draft, scope, None)
            .await?;
        Ok(Some((result, old, scope)))
    }

    /// Gives an event the time `old` again, which was moved to `start`.
    async fn move_back(
        &self,
        event: &Occurrence,
        start: CivilDateTime,
        old: EventSpan,
        scope: EditScope,
    ) -> Result<SaveResult, CoreError> {
        let client = &self.model.client;
        // An ID can have the day in it, so it can be another one now.
        let days = client.days(start.date, 1, shown_zone()).await?;
        let events = days.into_iter().flat_map(|day| day.occurrences);
        let there = events.filter(|now| {
            let is_there = matches!(&now.span, EventSpan::Timed { start: at, .. } if *at == start);
            is_there && now.calendar_id == event.calendar_id && now.title == event.title
        });
        let moved = there.max_by_key(|now| now.id == event.id);
        let id = moved.ok_or(CoreError::NotFound)?.id;
        let details = client.event_details(id.clone()).await?;
        let mut draft = details.draft;
        draft.span = old;
        client
            .update_event(id, details.revision, draft, scope, None)
            .await
    }

    /// For a change that is made without an editor.
    async fn say_if_not_saved(&self, title: &str, result: Result<SaveResult, CoreError>) {
        let why = match result {
            Ok(SaveResult::Saved | SaveResult::Waiting { .. }) => return,
            Ok(SaveResult::Conflict) => "It was changed elsewhere.".to_owned(),
            Ok(SaveResult::Refused { reason, .. }) => refusal(reason).to_owned(),
            Err(error) => message(&error),
        };
        self.say(&format!("“{title}” was not saved"), &why).await;
    }

    fn show_area(self: &Rc<Self>, area: Area) {
        let before = self.area.replace(area);
        if before == area {
            return;
        }
        if before == Area::Notes {
            let notes = self.notes.clone();
            glib::spawn_future_local(async move { notes.save().await });
        }
        self.area_action.set_state(&area.name().to_variant());
        self.first_notebook.set_open(area == Area::Notes);
        self.draw();
    }

    /// What the sidebar offers in an area.
    fn lists(&self, area: Area) -> Vec<ItemList> {
        match area {
            Area::Calendar => {
                let calendars = self.model.calendars().into_iter();
                calendars
                    .map(|calendar| ItemList {
                        id: calendar.id,
                        name: calendar.name,
                        color: calendar.color,
                        can_write: calendar.can_write,
                    })
                    .collect()
            }
            Area::Tasks => self.model.task_lists(),
            Area::Contacts => self.model.address_books(),
            Area::Notes => self.model.notebooks(),
            Area::Admin | Area::Settings => Vec::new(),
        }
    }

    fn can_create(&self, area: Area) -> bool {
        self.lists(area).iter().any(|list| list.can_write)
    }

    fn dates(&self) -> Vec<CivilDate> {
        self.mode.get().days(self.date.get(), first_weekday())
    }

    /// What is read: the small calendar has the days of every view.
    fn shown_days(&self) -> Vec<CivilDate> {
        six_weeks(self.date.get(), first_weekday())
    }

    fn step(&self, steps: i32) {
        let date = self.mode.get().step(self.date.get(), steps);
        self.go(self.mode.get(), date);
    }

    fn go(&self, mode: Mode, date: CivilDate) {
        self.mode.set(mode);
        self.date.set(date);
        self.view.set_state(&mode.name().to_variant());
        self.model.show(&self.shown_days());
    }

    fn watch_the_clock(self: &Rc<Self>) {
        glib::timeout_add_seconds_local(
            60,
            glib::clone!(
                #[weak(rename_to = main)]
                self,
                #[upgrade_or]
                glib::ControlFlow::Break,
                move || {
                    main.calendar.week.set_now(now());
                    if main.today.replace(today()) != today() {
                        main.draw();
                        // The headings of the tasks depend on the day.
                        glib::spawn_future_local(async move { main.model.read_tasks().await });
                    }
                    glib::ControlFlow::Continue
                }
            ),
        );
    }

    fn draw_session(self: &Rc<Self>) {
        let session = self.model.session();
        let page = match &session {
            None if self.model.failed() => "problem",
            None | Some(SessionState::Opening) => "loading",
            Some(SessionState::SignedOut) => "sign-in",
            Some(SessionState::SignedIn { .. } | SessionState::Ended { .. }) => "calendar",
        };
        let old = self.sign_in.take();
        if page == "sign-in" {
            // Still the same one if the user is already typing.
            let sign_in = old.unwrap_or_else(|| self.show_sign_in());
            self.sign_in.replace(Some(sign_in));
        }
        self.pages.set_visible_child_name(page);
        if let Some(sign_in) = &*self.sign_in.borrow() {
            sign_in.focus();
        }

        self.draw_access();

        let account = match &session {
            Some(
                SessionState::SignedIn {
                    username, hosted, ..
                }
                | SessionState::Ended {
                    username, hosted, ..
                },
            ) => (username.as_str(), *hosted),
            _ => ("", false),
        };
        self.shell.set_account(account.0, account.1);
        self.settings.draw();
        self.draw_app_menu();
    }

    fn draw_app_menu(&self) {
        self.app_menu.remove_all();
        let add = |label: &str, action: &str| self.app_menu.append(Some(label), Some(action));
        add("Preferences", "win.preferences");
        add("Keyboard Shortcuts", "win.show-help-overlay");
        add(&format!("About {NAME}"), "win.about");
        // Otherwise closing the window does that.
        if self.reminders.are_on() {
            add("Quit", "app.quit");
        }
    }

    /// Why the account cannot be changed, if it cannot.
    fn draw_access(&self) {
        let is_syncing = |sync: SyncStatus| sync.phase == SyncPhase::Syncing;
        let (text, button) = match self.model.session() {
            Some(SessionState::SignedIn {
                access: AccountAccess::ReadOnly,
                ..
            }) => ("This account is read-only.", None),
            // The core asks the hosted service before it syncs, so the answer is there when it is
            // done.
            Some(SessionState::SignedIn {
                access: AccountAccess::Unconfirmed,
                ..
            }) if !self.model.is_locked() && !self.model.sync().is_none_or(is_syncing) => {
                ("This account is not confirmed yet. Changes are off.", None)
            }
            Some(SessionState::Ended { .. }) => ("Your session has ended.", Some("Sign In")),
            _ => ("", None),
        };
        self.access.set_title(text);
        self.access.set_button_label(button);
        self.access.set_revealed(!text.is_empty());
    }

    fn show_sign_in(self: &Rc<Self>) -> Rc<SignIn> {
        // The core's listener shows the calendar.
        let done = glib::clone!(
            #[weak(rename_to = main)]
            self,
            move |not_stored: bool| main.signed_in(not_stored)
        );
        let sign_in = SignIn::new(self.model.client.clone(), None, done);
        let page = self.pages.child_by_name("sign-in");
        if let Some(page) = page.and_downcast::<adw::Bin>() {
            page.set_child(Some(&sign_in.root));
        }
        sign_in
    }

    fn signed_in(self: &Rc<Self>, not_stored: bool) {
        if not_stored {
            let main = self.clone();
            glib::spawn_future_local(async move {
                main.say(
                    "Your session could not be stored",
                    "Sign in again the next time you open the app.",
                )
                .await;
            });
        }
    }

    async fn say(&self, what: &str, text: &str) {
        self.show_window();
        question::say(&self.window, what, text).await;
    }

    fn sign_in_again(self: &Rc<Self>) {
        let dialog = adw::Dialog::builder()
            .title("Sign In")
            .content_width(400)
            .build();
        let close = glib::clone!(
            #[weak]
            dialog,
            #[weak(rename_to = main)]
            self,
            move |not_stored: bool| {
                dialog.close();
                main.signed_in(not_stored);
            }
        );
        let session = self.model.session();
        let sign_in = SignIn::new(self.model.client.clone(), session.as_ref(), close);
        dialog.set_child(Some(&with_header(&sign_in.root)));
        look::at_once(|| dialog.present(Some(&self.window)));
        sign_in.focus();
        // The form lives as long as its dialog is open.
        let kept = Cell::new(Some(sign_in));
        dialog.connect_closed(move |_| drop(kept.take()));
    }

    fn draw(self: &Rc<Self>) {
        if self.model.username().is_none() {
            // The next account starts afresh.
            self.hidden.borrow_mut().clear();
            self.date.set(self.today.get());
            self.calendar.search.set_text("");
            self.calendar.hide_toast();
            self.tasks.search.entry.set_text("");
            self.contacts.search.entry.set_text("");
            self.notes.forget();
            self.first_notebook.forget();
            self.settings.forget();
        }
        let area = self.area.get();
        self.new.set_enabled(self.can_create(area));
        let words = area.words();
        let new_title = words.map_or("", |(_, new)| new);
        if self.new_button.tooltip_text().as_deref() != Some(new_title) {
            name_new(&self.new_button, new_title);
            self.new_button.set_tooltip_text(Some(new_title));
        }
        self.new_event.set_visible(self.can_create(Area::Calendar));
        self.tools.set_visible(!new_title.is_empty());
        self.shell.set_title(area.title());
        // Their keys work without the buttons.
        for name in ["view", "previous", "next", "today"] {
            let action = self.window.lookup_action(name);
            if let Some(action) = action.and_downcast::<gio::SimpleAction>() {
                action.set_enabled(area == Area::Calendar);
            }
        }
        let mode = self.mode.get();
        self.title.set_label(area.title());
        let lists = self.lists(area);
        if lists != *self.lists.borrow() || self.listed.replace(Some(area)) != Some(area) {
            self.lists.replace(lists.clone());
            self.shell.draw_lists(words.map(|(words, _)| words), &lists);
        }
        self.shell
            .draw_hidden(|id| self.hidden.borrow().contains(id));
        self.draw_small_calendar();

        self.locked.set(self.model.is_locked());
        let failed = match area {
            Area::Calendar => self.model.failed(),
            Area::Tasks => self.model.tasks_failed(),
            Area::Contacts => self.model.contacts_failed(),
            Area::Notes => self.model.notes_failed(),
            Area::Admin | Area::Settings => {
                return self.views.set_visible_child_name(area.name());
            }
        };
        if self.locked.get() || failed {
            let page = if self.locked.get() {
                "locked"
            } else {
                "problem"
            };
            self.views.set_visible_child_name(page);
            return;
        }
        let focused =
            gtk::prelude::GtkWindowExt::focus(&self.window).map(|focus| focus.widget_name());
        let today = self.today.get();
        let is_hidden = |id: &str| self.hidden.borrow().contains(id);
        match area {
            Area::Calendar => {
                let calendars = self.model.calendars();
                let days = arrange(&self.dates(), &self.model.days(), &calendars, is_hidden);
                self.calendar
                    .draw(mode, self.date.get(), days, first_weekday());
                self.views.set_visible_child_name(area.name());
            }
            Area::Tasks => {
                let mut tasks = self.model.tasks();
                tasks.retain(|task| !is_hidden(&task.list_id));
                self.tasks.draw(&tasks, &lists, today);
                self.views.set_visible_child_name(area.name());
            }
            Area::Contacts => {
                let mut contacts = self.model.contacts();
                // Otherwise they are only those that the search finds.
                if self.contacts.search.text().is_empty() {
                    self.shell.draw_counts(|id| {
                        let all = contacts.iter();
                        all.filter(|contact| contact.book_id == id).count()
                    });
                }
                contacts.retain(|contact| !is_hidden(&contact.book_id));
                self.contacts.draw(contacts);
                self.views.set_visible_child_name(area.name());
            }
            Area::Notes => {
                let mut notes = self.model.notes();
                notes.retain(|note| !is_hidden(&note.notebook_id));
                self.notes.draw(&notes, &lists);
                self.first_notebook.check(false);
                self.views.set_visible_child_name(area.name());
            }
            Area::Admin | Area::Settings => {}
        }
        // What had the focus was drawn anew.
        if let Some(widget) = focused.and_then(|name| find(&self.views, &name)) {
            widget.grab_focus();
        }
    }

    fn draw_small_calendar(&self) {
        let days = self.shown_days();
        let events = self.model.days();
        let mut calendars = self.model.calendars();
        calendars.retain(|calendar| !self.hidden.borrow().contains(&calendar.id));
        let colors = |date| {
            let day = events.iter().find(|day| day.date == date);
            let occurrences = day.map_or(&[][..], |day| &day.occurrences);
            let mut colors: Vec<String> = Vec::new();
            for calendar in &calendars {
                let has_one = occurrences
                    .iter()
                    .any(|occurrence| occurrence.calendar_id == calendar.id);
                if has_one && !colors.contains(&calendar.color) {
                    colors.push(calendar.color.clone());
                }
            }
            colors
        };
        self.shell
            .calendar
            .draw(days[0], self.date.get(), self.today.get(), colors);
    }

    fn draw_sync(&self) {
        let sync = self.model.sync();
        let waiting = self.model.waiting();
        let needs_answer = waiting.iter().any(|change| {
            matches!(
                change.state,
                WaitingState::Conflict | WaitingState::Refused { .. } | WaitingState::Unreadable
            )
        });
        let dot = match sync.as_ref().map(|sync| sync.phase) {
            Some(SyncPhase::Syncing) => Dot::Syncing,
            Some(SyncPhase::Offline) => Dot::Offline,
            Some(SyncPhase::Failed) => Dot::Failed,
            Some(SyncPhase::Idle) | None if needs_answer => Dot::Attention,
            Some(SyncPhase::Idle) | None => Dot::Synced,
        };
        self.shell
            .draw_sync(dot, waiting.len(), &sync_text(sync.as_ref()));

        self.draw_access();
        let titles = waiting.iter().map(|change| change.title.as_str());
        let titles: Vec<_> = titles.filter(|title| !title.is_empty()).collect();
        let is_shown = !waiting.is_empty() && !self.model.is_locked();
        let text = if !is_shown {
            // Screen readers find the text of a banner that is not shown.
            String::new()
        } else if titles.is_empty() || waiting.len() > 3 {
            let count = waiting.len();
            let changes = if count == 1 { "change" } else { "changes" };
            format!("Not confirmed by the server: {count} {changes}")
        } else {
            format!("Not confirmed by the server: {}", titles.join(", "))
        };
        self.waiting.set_title(&text);
        self.waiting.set_revealed(is_shown);
    }

    fn edit(self: &Rc<Self>, target: Target) {
        // A second one would take the place of the first, which then could not be saved.
        if self.editor.borrow().is_some() {
            return;
        }
        let area = Area::of(&target);
        let id = match &target {
            Target::NewEvent(_) | Target::NewTask | Target::NewContact => None,
            Target::Event(id) | Target::Task(id) | Target::Contact(id) => Some(id.clone()),
            Target::Kept(change, _) => match &change.content {
                WaitingContent::ForEvent { occurrence_id, .. } => occurrence_id.clone(),
                WaitingContent::ForTask { task_id, .. } => task_id.clone(),
                WaitingContent::ForContact { contact_id, .. } => contact_id.clone(),
                WaitingContent::ForNote { note_id, .. } => note_id.clone(),
                WaitingContent::Unknown => None,
            },
        };
        let client = self.model.client.clone();
        let editor = match area {
            Area::Tasks => TaskEditor::open(client, self.lists(area), target, &self.window),
            Area::Contacts => ContactEditor::open(client, self.lists(area), target, &self.window),
            // Nothing in the other areas has an editor yet.
            _ => {
                let reminder = self.model.default_reminder();
                Editor::open(
                    client,
                    self.model.calendars(),
                    reminder,
                    target,
                    &self.window,
                )
            }
        };
        // What was saved was drawn anew behind the dialog, so the focus has no place to go back to.
        editor.dialog.connect_closed(glib::clone!(
            #[weak(rename_to = main)]
            self,
            move |_| {
                main.editor.take();
                let name = id.as_ref().map(|id| format!("{id} "));
                if let Some(widget) = name.and_then(|name| find(&main.views, &name)) {
                    widget.grab_focus();
                }
            }
        ));
        editor.connect_sign_in(glib::clone!(
            #[weak(rename_to = main)]
            self,
            move || main.sign_in_again()
        ));
        editor.connect_window_closing(glib::clone!(
            #[weak(rename_to = main)]
            self,
            move || main.close()
        ));
        self.editor.replace(Some(editor));
    }

    async fn check_again(self: Rc<Self>) {
        if self.checking.replace(true) {
            return;
        }
        let unanswered = self.check_all().await;
        self.checking.set(false);
        if let Some(why) = unanswered {
            if self.window.visible_dialog().is_none() {
                self.say(&why, "").await;
            }
        }
    }

    /// Gives why there was no answer for some. What was not saved can be edited or discarded without
    /// a connection as well.
    async fn check_all(self: &Rc<Self>) -> Option<String> {
        let mut unanswered = None;
        for change in self.model.waiting() {
            let mut problem = match change.state {
                WaitingState::Conflict => Some(Problem::Conflict),
                WaitingState::Refused { reason } => Some(Problem::Refused(reason)),
                WaitingState::Waiting | WaitingState::Unreadable => None,
            };
            let is_unreadable = change.state == WaitingState::Unreadable;
            // Without an answer for one there is none for the others.
            if !is_unreadable && unanswered.is_none() {
                let id = change.change_id.clone();
                match self.model.client.retry_change(id).await {
                    // Nothing is left to do for one that is not found: a sync may have sent it.
                    Ok(SaveResult::Saved) | Err(CoreError::NotFound) => continue,
                    Ok(SaveResult::Conflict) => problem = Some(Problem::Conflict),
                    Ok(SaveResult::Refused { reason, .. }) => {
                        problem = Some(Problem::Refused(reason));
                    }
                    Ok(SaveResult::Waiting { .. }) => {
                        // It waits again, also if it was refused before, and what waits cannot be
                        // edited.
                        problem = None;
                        unanswered = Some("The server did not answer.".to_owned());
                    }
                    Err(error) => {
                        unanswered = Some(message(&error));
                        // The error may have come after it was made to wait again.
                        let now = self.model.client.waiting_changes().await;
                        if now.iter().flatten().any(|now| {
                            now.change_id == change.change_id && now.state == WaitingState::Waiting
                        }) {
                            problem = None;
                        }
                    }
                }
            }
            // While the account is locked the core does not say what they are about.
            let is_hidden = matches!(change.content, WaitingContent::Unknown);
            if !is_unreadable && (problem.is_none() || is_hidden) {
                continue;
            }
            // Nothing may come over what was opened meanwhile. The change stays in the list.
            if self.window.visible_dialog().is_some() || self.is_edited(change, problem).await {
                return None;
            }
        }
        unanswered
    }

    /// Asks what to do with a change that was not saved. Unless the user discards it, or edits and
    /// then saves it, the core keeps it. Without a problem it is one that cannot be read.
    async fn is_edited(self: &Rc<Self>, change: WaitingChange, problem: Option<Problem>) -> bool {
        let title = &change.title;
        let what = match &change.content {
            WaitingContent::Unknown => "Changes on this device could not be read".to_owned(),
            WaitingContent::ForEvent { draft: None, .. }
            | WaitingContent::ForTask { draft: None, .. }
            | WaitingContent::ForContact { draft: None, .. }
            | WaitingContent::ForNote { draft: None, .. } => {
                format!("“{title}” was not deleted")
            }
            _ => format!("“{title}” was not saved"),
        };
        let why = match &problem {
            Some(Problem::Conflict) => Some("It was changed elsewhere."),
            Some(Problem::Refused(reason)) => Some(refusal(*reason)),
            Some(Problem::Other(_)) | None => None,
        };
        let mut answers = vec![("Cancel", Kind::Quiet), ("Discard", Kind::Danger)];
        let area = match &change.content {
            WaitingContent::ForEvent { draft: Some(_), .. } => Some(Area::Calendar),
            WaitingContent::ForTask { draft: Some(_), .. } => Some(Area::Tasks),
            WaitingContent::ForContact { draft: Some(_), .. } => Some(Area::Contacts),
            WaitingContent::ForNote { draft: Some(_), .. } => Some(Area::Notes),
            _ => None,
        };
        if problem.is_some() && area.is_some_and(|area| self.can_create(area)) {
            let answer = if area == Some(Area::Notes) {
                SAVE_COPY
            } else {
                "Edit"
            };
            answers.push((answer, Kind::Main));
        }
        self.show_window();
        let answer = question::ask(&self.window, &what, why, &answers).await;
        match (answers[answer].0, problem) {
            ("Discard", _) => {
                let result = self.model.client.discard_change(change.change_id).await;
                if let Some(why) = result.err().as_ref().and_then(discard_problem) {
                    self.say(&why, "").await;
                }
                false
            }
            (SAVE_COPY, _) => {
                if let WaitingContent::ForNote {
                    draft: Some(draft), ..
                } = change.content
                {
                    let client = &self.model.client;
                    let answer = client.create_note(draft, Some(change.change_id)).await;
                    let result = answer.map(|answer| answer.result);
                    self.say_if_not_saved(&change.title, result).await;
                }
                false
            }
            ("Edit", Some(problem)) => {
                // Read again: the core fits the draft to what is on the server now.
                let waiting = self
                    .model
                    .client
                    .waiting_changes()
                    .await
                    .unwrap_or_default();
                let now = waiting
                    .into_iter()
                    .find(|now| now.change_id == change.change_id);
                let Some(now) = now else { return false };
                self.edit(Target::Kept(Box::new(now), problem));
                true
            }
            _ => false,
        }
    }

    async fn sign_out(self: Rc<Self>) {
        let question = "Sign out and delete changes?";
        let is_safe = self.notes.save().await;
        if !is_safe && !self.may_delete(question, "Sign Out", 0).await {
            return;
        }
        let client = &self.model.client;
        let mut result = client.sign_out(false).await;
        if let Err(CoreError::WaitingChanges { count }) = result {
            if !self.may_delete(question, "Sign Out", count as usize).await {
                return;
            }
            result = client.sign_out(true).await;
        }
        match result {
            Ok(()) => {}
            Err(CoreError::SessionStillStored) => {
                self.say(
                    "You are still signed in",
                    "The stored session could not be deleted. Try again.",
                )
                .await;
            }
            Err(error) => self.say(&message(&error), "").await,
        }
    }
}

pub fn open_problem(app: &adw::Application, problem: &str) {
    adw::ApplicationWindow::builder()
        .application(app)
        .title(NAME)
        .default_width(600)
        .default_height(400)
        .content(&with_header(&problem_page(problem)))
        .build()
        .present();
}

fn action(name: &str, parameter: Option<&glib::VariantTy>) -> gio::SimpleAction {
    gio::SimpleAction::new(name, parameter)
}

fn day_from(value: &glib::Variant) -> Option<CivilDate> {
    let (year, month, day) = value.get()?;
    Some(CivilDate { year, month, day })
}

fn name_new(button: &gtk::Button, title: &str) {
    let line = gtk::Box::builder().spacing(6).build();
    line.append(&icon("plus", 16));
    line.append(&gtk::Label::new(Some(title)));
    button.set_child(Some(&line));
    button.update_property(&[accessible::Property::Label(title)]);
}

/// What the web app says about the last sync, or about the one that is running.
fn sync_text(sync: Option<&SyncStatus>) -> String {
    let last = sync.and_then(|sync| sync.last_synced);
    let ago = last.map(|time| {
        let seconds = time.elapsed().unwrap_or_default().as_secs();
        match seconds {
            0..5 => "just now".to_owned(),
            5..60 => format!("{seconds}s ago"),
            60..3600 => format!("{} min ago", seconds / 60),
            3600..86_400 => format!("{} hr ago", seconds / 3600),
            _ => format!("{}d ago", seconds / 86_400),
        }
    });
    let ago = ago.map(|ago| format!("Synced {ago}"));
    let with_ago = |text: &str| match &ago {
        Some(ago) => format!("{text} · {ago}"),
        None => text.to_owned(),
    };
    match sync.map(|sync| sync.phase) {
        Some(SyncPhase::Syncing) => "Syncing...".to_owned(),
        Some(SyncPhase::Offline) => with_ago("Offline"),
        Some(SyncPhase::Failed) => with_ago("Sync failed"),
        Some(SyncPhase::Idle) | None => ago.unwrap_or_else(|| "Not synced yet".to_owned()),
    }
}

fn with_header(content: &impl IsA<gtk::Widget>) -> adw::ToolbarView {
    let view = adw::ToolbarView::builder().content(content).build();
    view.add_top_bar(&adw::HeaderBar::new());
    view
}

fn problem_page(title: &str) -> adw::StatusPage {
    let page = adw::StatusPage::builder()
        .icon_name("lucide-triangle-alert-symbolic")
        .title(title)
        .build();
    look::with_tile(page)
}

pub fn not_yet_page(icon: &str) -> adw::StatusPage {
    let page = adw::StatusPage::builder()
        .icon_name(format!("lucide-{icon}-symbolic"))
        .title(NOT_YET[0])
        .description(NOT_YET[1])
        .build();
    look::with_tile(page)
}

fn about() -> adw::AboutDialog {
    let dialog = adw::AboutDialog::builder()
        .application_name(NAME)
        .version(app::version())
        .website("https://silentsuite.io")
        .issue_url("https://github.com/silentsuite-io/silentsuite/issues")
        .license_type(gtk::License::Agpl30Only)
        .build();
    // Only an installed app has one.
    let icons = gdk::Display::default().map(|display| gtk::IconTheme::for_display(&display));
    if icons.is_some_and(|icons| icons.has_icon(app::ID)) {
        dialog.set_application_icon(app::ID);
    }
    dialog
}

/// The widget of an event, a task or a contact, see `DayEvent::connect`: `name` is the start of its
/// name. Every such name has a space, which GTK's own names do not have.
pub fn find(widget: &impl IsA<gtk::Widget>, name: &str) -> Option<gtk::Widget> {
    if !name.contains(' ') {
        return None;
    }
    let mut child = widget.first_child();
    while let Some(widget) = child {
        if widget.widget_name().starts_with(name) {
            return Some(widget);
        }
        if let Some(found) = find(&widget, name) {
            return Some(found);
        }
        child = widget.next_sibling();
    }
    None
}

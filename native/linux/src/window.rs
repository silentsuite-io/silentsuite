use std::cell::{Cell, RefCell};
use std::collections::HashSet;
use std::rc::Rc;
use std::sync::Arc;
use std::time::{Duration, UNIX_EPOCH};

use adw::prelude::*;
use gtk::{accessible, gdk, gio, glib, pango};
use silentsuite_core::{
    AccountAccess, CivilDate, CoreClient, CoreError, ItemList, SaveResult, SessionState, SyncPhase,
    SyncStatus, WaitingChange, WaitingContent, WaitingState,
};

use crate::agenda::AgendaView;
use crate::app::{self, NAME};
use crate::contact_editor::ContactEditor;
use crate::contacts::ContactsView;
use crate::dates::{first_weekday, time_text, today, Mode};
use crate::editor::Editor;
use crate::event::{arrange, color_styles, dot};
use crate::frame::{Frame, Problem, Target};
use crate::model::{discard_problem, message, refusal, Changed, Model};
use crate::moment_row::name_menu_button;
use crate::month::MonthView;
use crate::preferences;
use crate::reminders::Reminders;
use crate::sign_in::SignIn;
use crate::task_editor::TaskEditor;
use crate::tasks::TasksView;
use crate::week::WeekView;

/// shortcuts.ui lists them for the user.
pub const KEYS: [(&str, &[&str]); 17] = [
    ("win.area::calendar", &["<Alt>1"]),
    ("win.area::tasks", &["<Alt>2"]),
    ("win.area::contacts", &["<Alt>3"]),
    ("win.search", &["<Ctrl>f"]),
    ("win.view::month", &["<Ctrl>1"]),
    ("win.view::week", &["<Ctrl>2"]),
    ("win.view::agenda", &["<Ctrl>3"]),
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

/// What the window is about, as the sidebar offers it.
#[derive(Clone, Copy, PartialEq, Eq)]
enum Area {
    Calendar,
    Tasks,
    Contacts,
}

impl Area {
    const ALL: [Self; 3] = [Self::Calendar, Self::Tasks, Self::Contacts];

    fn name(self) -> &'static str {
        match self {
            Self::Calendar => "calendar",
            Self::Tasks => "tasks",
            Self::Contacts => "contacts",
        }
    }

    fn title(self) -> &'static str {
        match self {
            Self::Calendar => "Calendar",
            Self::Tasks => "Tasks",
            Self::Contacts => "Contacts",
        }
    }

    fn icon(self) -> &'static str {
        match self {
            Self::Calendar => "x-office-calendar-symbolic",
            Self::Tasks => "object-select-symbolic",
            Self::Contacts => "x-office-address-book-symbolic",
        }
    }

    fn new_title(self) -> &'static str {
        match self {
            Self::Calendar => "New Event",
            Self::Tasks => "New Task",
            Self::Contacts => "New Contact",
        }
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
    title: gtk::Label,
    /// The calendars, task lists or address books.
    sidebar: gtk::Box,
    account_menu: gio::Menu,
    app_menu: gio::Menu,
    preferences: gio::SimpleAction,
    sync: gtk::Button,
    access: adw::Banner,
    /// The changes that wait.
    waiting: adw::Banner,
    views: gtk::Stack,
    month: Rc<MonthView>,
    week: Rc<WeekView>,
    agenda: Rc<AgendaView>,
    tasks: Rc<TasksView>,
    contacts: Rc<ContactsView>,
    colors: gtk::CssProvider,
    new: gio::SimpleAction,
    new_button: gtk::Button,
    /// The buttons that only the calendar has.
    calendar_buttons: [gtk::Box; 2],
    view: gio::SimpleAction,
    area: Cell<Area>,
    area_action: gio::SimpleAction,
    mode: Cell<Mode>,
    date: Cell<CivilDate>,
    today: Cell<CivilDate>,
    hidden: RefCell<HashSet<String>>,
    /// Those the sidebar shows.
    lists: RefCell<Vec<ItemList>>,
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
        let main = Rc::new(Self {
            tasks: TasksView::new(),
            contacts: ContactsView::new(client),
            reminders: Reminders::new(app, model.clone()),
            model,
            window: adw::ApplicationWindow::builder()
                .application(app)
                .title(NAME)
                .default_width(1100)
                .default_height(760)
                .width_request(720)
                .height_request(480)
                .build(),
            pages: gtk::Stack::new(),
            sign_in: RefCell::default(),
            title: gtk::Label::builder().css_classes(["title"]).build(),
            sidebar: gtk::Box::builder()
                .orientation(gtk::Orientation::Vertical)
                .css_classes(["calendars"])
                .build(),
            account_menu: gio::Menu::new(),
            app_menu: gio::Menu::new(),
            preferences: action("preferences", None),
            sync: icon_button("view-refresh-symbolic", "Sync", "win.sync"),
            access: adw::Banner::new(""),
            waiting: adw::Banner::builder()
                .use_markup(false)
                .button_label("Check Again")
                .build(),
            views: gtk::Stack::builder().vexpand(true).build(),
            month: MonthView::new(),
            week: WeekView::new(),
            agenda: AgendaView::new(),
            colors: crate::load_style(""),
            new: gio::SimpleAction::new("new", None),
            new_button: icon_button("list-add-symbolic", "New Event", "win.new"),
            calendar_buttons: std::array::from_fn(|_| gtk::Box::builder().spacing(6).build()),
            view: gio::SimpleAction::new_stateful("view", Some(text), &"month".to_variant()),
            area: Cell::new(Area::Calendar),
            area_action: gio::SimpleAction::new_stateful(
                "area",
                Some(text),
                &Area::Calendar.name().to_variant(),
            ),
            mode: Cell::new(Mode::Month),
            date: Cell::new(today),
            today: Cell::new(today),
            hidden: RefCell::default(),
            lists: RefCell::default(),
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
        main.model.show(&main.dates());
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
            Changed::Calendar | Changed::Tasks | Changed::Contacts => watcher.draw(),
            Changed::Sync => {
                watcher.draw_sync();
                if watcher.locked.get() != watcher.model.is_locked() {
                    watcher.draw();
                }
                watcher.refresh_editor();
                watcher.come_up();
            }
            Changed::Reminders => watcher.show_reminders(),
        });
        let watcher = main.clone();
        main.reminders.connect_blocked(move || {
            watcher.come_up();
            watcher.show_reminders();
        });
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

    /// Asks first if something is lost: typed text, or a change that could not be stored.
    fn quit(self: &Rc<Self>) {
        let Some(app) = self.window.application() else {
            return;
        };
        let editor = self.editor.borrow().clone();
        let waiting = self.model.waiting();
        let waiting = waiting.iter().filter(|change| !change.stored).count();
        let is_changing = !self.changing.borrow().is_empty();
        let has_changes = is_changing || editor.is_some_and(|editor| editor.has_changes());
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
        let alert = adw::AlertDialog::new(Some(question), (waiting > 0).then_some(&*text));
        alert.add_responses(&[("cancel", "Cancel"), ("delete", button)]);
        alert.set_response_appearance("delete", adw::ResponseAppearance::Destructive);
        self.ask(alert).await == "delete"
    }

    /// Nobody sees a question in a hidden window.
    async fn ask(&self, alert: adw::AlertDialog) -> glib::GString {
        self.show_window();
        alert.choose_future(Some(&self.window)).await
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
        self.on(&self.new, |main, _| {
            match main.area.get() {
                Area::Calendar => {}
                Area::Tasks => return main.edit(Target::NewTask),
                Area::Contacts => return main.edit(Target::NewContact),
            }
            // Today if it is on screen, otherwise the first day of the month or week.
            let (mode, today) = (main.mode.get(), main.today.get());
            let first = |date| mode.step(date, 0, first_weekday());
            let shown = first(main.date.get());
            main.edit(Target::NewEvent(if first(today) == shown {
                today
            } else {
                shown
            }));
        });
        self.on(&action("new-on", Some(&day)), |main, value| {
            if let Some(day) = value.and_then(day_from) {
                if main.new.is_enabled() {
                    main.edit(Target::NewEvent(day));
                }
            }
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
                Area::Calendar => false,
                Area::Tasks => main.tasks.search.entry.grab_focus(),
                Area::Contacts => main.contacts.search.entry.grab_focus(),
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
        self.on(&self.preferences, |main, _| {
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
            preferences::open(&main.reminders, &main.window, chosen);
        });
        self.on(&action("about", None), |main, _| {
            about().present(Some(&main.window))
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
        self.pages
            .add_named(&with_header(&spinner), Some("loading"));
        self.pages.add_named(
            &with_header(&problem_page(&format!("{NAME} Could Not Start"))),
            Some("problem"),
        );
        self.pages.add_named(&adw::Bin::new(), Some("sign-in"));
        self.pages
            .add_named(&self.calendar_page(), Some("calendar"));
        self.window.set_content(Some(&self.pages));

        let help = gtk::Builder::from_string(include_str!("shortcuts.ui"));
        self.window
            .set_help_overlay(help.object::<gtk::ShortcutsWindow>("shortcuts").as_ref());
    }

    fn calendar_page(self: &Rc<Self>) -> adw::OverlaySplitView {
        let menu = gio::Menu::new();
        menu.append_section(None, &self.account_menu);
        menu.append_section(None, &self.app_menu);
        let menu = gtk::MenuButton::builder()
            .icon_name("open-menu-symbolic")
            .tooltip_text("Main Menu")
            .menu_model(&menu)
            .primary(true)
            .build();
        name_menu_button(&menu, "Main Menu");

        let side_header = adw::HeaderBar::builder()
            .title_widget(&adw::WindowTitle::new(NAME, ""))
            .build();
        side_header.pack_end(&menu);
        let calendars = gtk::ScrolledWindow::builder()
            .hscrollbar_policy(gtk::PolicyType::Never)
            .vexpand(true)
            .child(&self.sidebar)
            .build();
        // Buttons, because a list would open each area that the Tab key only passes.
        let areas = gtk::Box::builder()
            .orientation(gtk::Orientation::Vertical)
            .css_classes(["areas"])
            .build();
        for area in Area::ALL {
            let line = gtk::Box::builder().spacing(12).build();
            line.append(&gtk::Image::from_icon_name(area.icon()));
            line.append(&gtk::Label::new(Some(area.title())));
            let button = gtk::ToggleButton::builder()
                .child(&line)
                .css_classes(["flat"])
                .action_name("win.area")
                .action_target(&area.name().to_variant())
                .build();
            button.update_property(&[accessible::Property::Label(area.title())]);
            areas.append(&button);
        }
        let content = gtk::Box::new(gtk::Orientation::Vertical, 0);
        content.append(&areas);
        content.append(&calendars);
        let side = adw::ToolbarView::builder().content(&content).build();
        side.add_top_bar(&side_header);

        self.views.add_named(&self.month.root, Some("month"));
        self.views.add_named(&self.week.root, Some("week"));
        self.views.add_named(&self.agenda.root, Some("agenda"));
        self.views.add_named(&self.tasks.root, Some("tasks"));
        self.views.add_named(&self.contacts.root, Some("contacts"));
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
            .icon_name("network-offline-symbolic")
            .title("No Connection")
            .description("Connect to the internet to see your data.")
            .child(&again)
            .build();
        self.views.add_named(&locked, Some("locked"));
        // Not as top bars: those get the height of one line, and a longer banner covers more.
        let below = gtk::Box::new(gtk::Orientation::Vertical, 0);
        below.append(&self.access);
        below.append(&self.waiting);
        below.append(&self.views);
        let content = adw::ToolbarView::builder().content(&below).build();
        content.add_top_bar(&self.header());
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

        let split = adw::OverlaySplitView::builder()
            .sidebar(&side)
            .content(&content)
            .min_sidebar_width(180.0)
            .max_sidebar_width(220.0)
            .build();
        self.window.add_action(&gio::PropertyAction::new(
            "show-sidebar",
            &split,
            "show-sidebar",
        ));
        let narrow = adw::BreakpointCondition::parse("max-width: 860sp").expect("it is valid");
        let narrow = adw::Breakpoint::new(narrow);
        narrow.add_setters(&[(&split, "collapsed", true)]);
        self.window.add_breakpoint(narrow);
        split
    }

    fn header(&self) -> adw::HeaderBar {
        let header = adw::HeaderBar::builder().title_widget(&self.title).build();
        let sidebar = gtk::ToggleButton::builder()
            .icon_name("sidebar-show-symbolic")
            .tooltip_text("Sidebar")
            .action_name("win.show-sidebar")
            .build();
        header.pack_start(&sidebar);
        let [steps, modes] = &self.calendar_buttons;
        steps.append(&icon_button(
            "go-previous-symbolic",
            "Previous",
            "win.previous",
        ));
        let today = gtk::Button::builder()
            .label("Today")
            .action_name("win.today")
            .build();
        steps.append(&today);
        steps.append(&icon_button("go-next-symbolic", "Next", "win.next"));
        header.pack_start(steps);

        let views = gtk::Box::builder().css_classes(["linked"]).build();
        for (label, mode) in [
            ("Month", Mode::Month),
            ("Week", Mode::Week),
            ("Agenda", Mode::Agenda),
        ] {
            let button = gtk::ToggleButton::builder()
                .label(label)
                .action_name("win.view")
                .action_target(&mode.name().to_variant())
                .build();
            views.append(&button);
        }
        modes.append(&views);
        header.pack_end(&self.new_button);
        header.pack_end(&self.sync);
        header.pack_end(modes);
        header
    }

    fn connect_views(self: &Rc<Self>) {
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
        if self.area.replace(area) == area {
            return;
        }
        self.area_action.set_state(&area.name().to_variant());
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
        }
    }

    fn can_create(&self, area: Area) -> bool {
        self.lists(area).iter().any(|list| list.can_write)
    }

    fn dates(&self) -> Vec<CivilDate> {
        self.mode.get().days(self.date.get(), first_weekday())
    }

    fn step(&self, steps: i32) {
        let date = self
            .mode
            .get()
            .step(self.date.get(), steps, first_weekday());
        self.go(self.mode.get(), date);
    }

    fn go(&self, mode: Mode, date: CivilDate) {
        self.mode.set(mode);
        self.date.set(date);
        self.view.set_state(&mode.name().to_variant());
        self.model.show(&self.dates());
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

        self.account_menu.remove_all();
        if let Some(username) = self.model.username() {
            let account = gio::Menu::new();
            account.append(Some("Sign Out"), Some("win.sign-out"));
            self.account_menu.append_section(Some(&username), &account);
        }
        self.draw_app_menu();
    }

    fn draw_app_menu(&self) {
        let are_offered = self.reminders.are_offered();
        self.preferences.set_enabled(are_offered);
        self.app_menu.remove_all();
        let add = |label: &str, action: &str| self.app_menu.append(Some(label), Some(action));
        if are_offered {
            add("Preferences", "win.preferences");
        }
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
            page.set_child(Some(&with_header(&sign_in.root)));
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
        let alert = adw::AlertDialog::new(Some(what), Some(text));
        alert.add_response("ok", "OK");
        self.ask(alert).await;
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
        dialog.present(Some(&self.window));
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
            self.tasks.search.entry.set_text("");
            self.contacts.search.entry.set_text("");
        }
        let area = self.area.get();
        self.new.set_enabled(self.can_create(area));
        let new_title = area.new_title();
        self.new_button.set_tooltip_text(Some(new_title));
        self.new_button
            .update_property(&[accessible::Property::Label(new_title)]);
        for buttons in &self.calendar_buttons {
            buttons.set_visible(area == Area::Calendar);
        }
        // Their keys work without the buttons.
        for name in ["view", "previous", "next", "today"] {
            let action = self.window.lookup_action(name);
            if let Some(action) = action.and_downcast::<gio::SimpleAction>() {
                action.set_enabled(area == Area::Calendar);
            }
        }
        let mode = self.mode.get();
        self.title.set_label(&match area {
            Area::Calendar => mode.title(self.date.get(), first_weekday()),
            Area::Tasks | Area::Contacts => area.title().to_owned(),
        });
        let lists = self.lists(area);
        if lists != *self.lists.borrow() {
            self.draw_sidebar(&lists);
        }

        self.locked.set(self.model.is_locked());
        let failed = match area {
            Area::Calendar => self.model.failed(),
            Area::Tasks => self.model.tasks_failed(),
            Area::Contacts => self.model.contacts_failed(),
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
                match mode {
                    Mode::Month => self.month.draw(days, self.date.get(), today),
                    Mode::Week => self.week.draw(&days, today),
                    Mode::Agenda => self.agenda.draw(&days, today),
                }
                self.views.set_visible_child_name(mode.name());
            }
            Area::Tasks => {
                let mut tasks = self.model.tasks();
                tasks.retain(|task| !is_hidden(&task.list_id));
                self.tasks.draw(&tasks, &lists, today);
                self.views.set_visible_child_name(area.name());
            }
            Area::Contacts => {
                let mut contacts = self.model.contacts();
                contacts.retain(|contact| !is_hidden(&contact.book_id));
                self.contacts.draw(contacts);
                self.views.set_visible_child_name(area.name());
            }
        }
        // What had the focus was drawn anew.
        if let Some(widget) = focused.and_then(|name| find(&self.views, &name)) {
            widget.grab_focus();
        }
    }

    fn draw_sidebar(self: &Rc<Self>, lists: &[ItemList]) {
        self.lists.replace(lists.to_vec());
        if self.area.get() == Area::Calendar {
            self.colors.load_from_string(&color_styles(lists));
        }
        while let Some(child) = self.sidebar.first_child() {
            self.sidebar.remove(&child);
        }
        for list in lists {
            let line = gtk::Box::builder().spacing(6).build();
            line.append(&dot(&list.color, false));
            let name = gtk::Label::builder()
                .label(list.name.as_str())
                .xalign(0.0)
                .hexpand(true)
                .ellipsize(pango::EllipsizeMode::End)
                .build();
            line.append(&name);
            let check = gtk::CheckButton::builder()
                .child(&line)
                .active(!self.hidden.borrow().contains(&list.id))
                .build();
            check.update_property(&[accessible::Property::Label(&list.name)]);
            if !list.can_write {
                line.append(&gtk::Image::from_icon_name("changes-prevent-symbolic"));
                check.set_tooltip_text(Some("Read-Only"));
            }
            let id = list.id.clone();
            check.connect_toggled(glib::clone!(
                #[weak(rename_to = main)]
                self,
                move |check| {
                    if check.is_active() {
                        main.hidden.borrow_mut().remove(&id);
                    } else {
                        main.hidden.borrow_mut().insert(id.clone());
                    }
                    main.draw();
                }
            ));
            self.sidebar.append(&check);
        }
    }

    fn draw_sync(&self) {
        let sync = self.model.sync();
        let (icon, text) = match sync.as_ref().map(|sync| sync.phase) {
            Some(SyncPhase::Syncing) => ("view-refresh-symbolic", "Syncing".to_owned()),
            Some(SyncPhase::Offline) => ("network-offline-symbolic", "Offline".to_owned()),
            Some(SyncPhase::Failed) => ("dialog-warning-symbolic", "Sync Failed".to_owned()),
            Some(SyncPhase::Idle) | None => {
                let last = sync
                    .and_then(|sync| sync.last_synced)
                    .and_then(|time| time.duration_since(UNIX_EPOCH).ok())
                    .and_then(|time| glib::DateTime::from_unix_local(time.as_secs() as i64).ok());
                let text = last.map_or_else(
                    || "Not synced yet".to_owned(),
                    |time| {
                        let day = time.format("%x").expect("the format is valid");
                        format!("Synced {day} {}", time_text(time.hour(), time.minute()))
                    },
                );
                ("view-refresh-symbolic", text)
            }
        };
        self.sync.set_icon_name(icon);
        self.sync.set_tooltip_text(Some(&text));
        self.sync.update_property(&[
            accessible::Property::Label("Sync"),
            accessible::Property::Description(&text),
        ]);

        self.draw_access();
        let waiting = self.model.waiting();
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
                WaitingContent::Unknown => None,
            },
        };
        let client = self.model.client.clone();
        let editor = match area {
            Area::Calendar => Editor::open(client, self.model.calendars(), target, &self.window),
            Area::Tasks => TaskEditor::open(client, self.lists(area), target, &self.window),
            Area::Contacts => ContactEditor::open(client, self.lists(area), target, &self.window),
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
            | WaitingContent::ForContact { draft: None, .. } => {
                format!("“{title}” was not deleted")
            }
            _ => format!("“{title}” was not saved"),
        };
        let why = match &problem {
            Some(Problem::Conflict) => Some("It was changed elsewhere."),
            Some(Problem::Refused(reason)) => Some(refusal(*reason)),
            Some(Problem::Other(_)) | None => None,
        };
        let alert = adw::AlertDialog::new(Some(&what), why);
        alert.add_responses(&[("cancel", "Cancel"), ("discard", "Discard")]);
        alert.set_response_appearance("discard", adw::ResponseAppearance::Destructive);
        let area = match &change.content {
            WaitingContent::ForEvent { draft: Some(_), .. } => Some(Area::Calendar),
            WaitingContent::ForTask { draft: Some(_), .. } => Some(Area::Tasks),
            WaitingContent::ForContact { draft: Some(_), .. } => Some(Area::Contacts),
            _ => None,
        };
        if problem.is_some() && area.is_some_and(|area| self.can_create(area)) {
            alert.add_response("edit", "Edit");
        }
        let response = self.ask(alert).await;
        match (response.as_str(), problem) {
            ("discard", _) => {
                let result = self.model.client.discard_change(change.change_id).await;
                if let Some(why) = result.err().as_ref().and_then(discard_problem) {
                    self.say(&why, "").await;
                }
                false
            }
            ("edit", Some(problem)) => {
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
        let client = &self.model.client;
        let mut result = client.sign_out(false).await;
        if let Err(CoreError::WaitingChanges { count }) = result {
            let question = "Sign out and delete changes?";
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

fn icon_button(icon: &str, name: &str, action: &str) -> gtk::Button {
    let button = gtk::Button::builder()
        .icon_name(icon)
        .tooltip_text(name)
        .action_name(action)
        .build();
    button.update_property(&[accessible::Property::Label(name)]);
    button
}

fn with_header(content: &impl IsA<gtk::Widget>) -> adw::ToolbarView {
    let view = adw::ToolbarView::builder().content(content).build();
    view.add_top_bar(&adw::HeaderBar::new());
    view
}

fn problem_page(title: &str) -> adw::StatusPage {
    adw::StatusPage::builder()
        .icon_name("dialog-warning-symbolic")
        .title(title)
        .build()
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

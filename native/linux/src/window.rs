use std::cell::{Cell, RefCell};
use std::collections::HashSet;
use std::rc::Rc;
use std::sync::Arc;
use std::time::UNIX_EPOCH;

use adw::prelude::*;
use gtk::{accessible, gio, glib, pango};
use silentsuite_core::{
    AccountAccess, Calendar, CivilDate, CoreClient, CoreError, SaveResult, SessionState, SyncPhase,
    SyncStatus, WaitingChange, WaitingContent, WaitingState,
};

use crate::agenda::AgendaView;
use crate::dates::{first_weekday, time_text, today, Mode};
use crate::editor::{Editor, Problem, Target};
use crate::event::{arrange, color_styles, dot};
use crate::model::{message, refusal, Changed, Model};
use crate::month::MonthView;
use crate::sign_in::SignIn;
use crate::week::WeekView;

/// shortcuts.ui lists them for the user.
pub const KEYS: [(&str, &[&str]); 12] = [
    ("win.view::month", &["<Ctrl>1"]),
    ("win.view::week", &["<Ctrl>2"]),
    ("win.view::agenda", &["<Ctrl>3"]),
    ("win.today", &["<Ctrl>t"]),
    ("win.previous", &["<Alt>Left"]),
    ("win.next", &["<Alt>Right"]),
    ("win.new", &["<Ctrl>n"]),
    ("win.sync", &["<Ctrl>r", "F5"]),
    ("win.show-sidebar", &["F9"]),
    ("win.show-help-overlay", &["<Ctrl>question"]),
    ("window.close", &["<Ctrl>w"]),
    ("app.quit", &["<Ctrl>q"]),
];

pub struct MainWindow {
    model: Rc<Model>,
    window: adw::ApplicationWindow,
    pages: gtk::Stack,
    /// Made anew for each time the user is signed out, so nothing typed stays behind.
    sign_in: RefCell<Option<Rc<SignIn>>>,
    title: gtk::Label,
    sidebar: gtk::Box,
    account_menu: gio::Menu,
    sync: gtk::Button,
    access: adw::Banner,
    /// The changes that wait.
    waiting: adw::Banner,
    views: gtk::Stack,
    month: Rc<MonthView>,
    week: Rc<WeekView>,
    agenda: Rc<AgendaView>,
    colors: gtk::CssProvider,
    new_event: gio::SimpleAction,
    view: gio::SimpleAction,
    mode: Cell<Mode>,
    date: Cell<CivilDate>,
    today: Cell<CivilDate>,
    hidden: RefCell<HashSet<String>>,
    /// Those the sidebar shows.
    calendars: RefCell<Vec<Calendar>>,
    /// While the changes that wait are sent again.
    checking: Cell<bool>,
    /// Whether the page that says so is shown.
    locked: Cell<bool>,
    /// While it is open.
    editor: RefCell<Option<Rc<Editor>>>,
    /// While the user is asked whether to quit.
    quitting: Cell<bool>,
}

impl MainWindow {
    pub fn open(app: &adw::Application, client: Arc<CoreClient>) {
        let today = today();
        let text = glib::VariantTy::STRING;
        let main = Rc::new(Self {
            model: Model::new(client),
            window: adw::ApplicationWindow::builder()
                .application(app)
                .title("SilentSuite")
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
            new_event: gio::SimpleAction::new("new", None),
            view: gio::SimpleAction::new_stateful("view", Some(text), &"month".to_variant()),
            mode: Cell::new(Mode::Month),
            date: Cell::new(today),
            today: Cell::new(today),
            hidden: RefCell::default(),
            calendars: RefCell::default(),
            checking: Cell::default(),
            locked: Cell::default(),
            editor: RefCell::default(),
            quitting: Cell::default(),
        });
        main.add_actions();
        main.guard_changes(app);
        main.add_pages();
        main.watch_the_clock();
        main.window.present();
        main.model.show(&main.dates());
        // This keeps the window's state for as long as the app runs.
        let watcher = main.clone();
        main.model.listen(move |change| match change {
            Changed::Session => {
                watcher.draw_session();
                watcher.refresh_editor();
            }
            Changed::Calendar => watcher.draw(),
            Changed::Sync => {
                watcher.draw_sync();
                if watcher.locked.get() != watcher.model.is_locked() {
                    watcher.draw();
                }
                watcher.refresh_editor();
            }
        });
    }

    /// Closing the only window quits as well.
    fn guard_changes(self: &Rc<Self>, app: &adw::Application) {
        let quit = action("quit", None);
        quit.connect_activate(glib::clone!(
            #[weak(rename_to = main)]
            self,
            move |_, _| main.quit()
        ));
        app.add_action(&quit);
        self.window.connect_close_request(glib::clone!(
            #[weak(rename_to = main)]
            self,
            #[upgrade_or]
            glib::Propagation::Proceed,
            move |_| {
                main.quit();
                glib::Propagation::Stop
            }
        ));
    }

    /// Asks first if something is lost: typed text, or a change that could not be stored.
    fn quit(self: &Rc<Self>) {
        let Some(app) = self.window.application() else {
            return;
        };
        let editor = self.editor.borrow().clone();
        let waiting = self.model.waiting();
        let waiting = waiting.iter().filter(|change| !change.stored).count();
        if waiting == 0 && !editor.is_some_and(|editor| editor.has_changes()) {
            app.quit();
            return;
        }
        if self.quitting.replace(true) {
            return;
        }
        let main = self.clone();
        glib::spawn_future_local(async move {
            let question = "Quit and delete changes?";
            if main.may_delete(question, "Quit", waiting).await {
                app.quit();
            }
            main.quitting.set(false);
        });
    }

    /// Asks before changes are lost. `waiting` is how many the server has not confirmed.
    async fn may_delete(&self, question: &str, button: &str, waiting: usize) -> bool {
        let text = format!("Changes the server has not confirmed: {waiting}");
        let alert = adw::AlertDialog::new(Some(question), (waiting > 0).then_some(&*text));
        alert.add_responses(&[("cancel", "Cancel"), ("delete", button)]);
        alert.set_response_appearance("delete", adw::ResponseAppearance::Destructive);
        alert.choose_future(Some(&self.window)).await == "delete"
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
        self.on(&self.new_event, |main, _| {
            // Today if it is on screen, otherwise the first day of the month or week.
            let (mode, today) = (main.mode.get(), main.today.get());
            let first = |date| mode.step(date, 0, first_weekday());
            let shown = first(main.date.get());
            main.edit(Target::New(if first(today) == shown {
                today
            } else {
                shown
            }));
        });
        self.on(&action("new-on", Some(&day)), |main, value| {
            if let Some(day) = value.and_then(day_from) {
                if main.new_event.is_enabled() {
                    main.edit(Target::New(day));
                }
            }
        });
        self.on(&action("open", Some(text)), |main, value| {
            if let Some(id) = value.and_then(|value| value.get()) {
                main.edit(Target::Existing(id));
            }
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
        self.on(&action("about", None), |main, _| {
            about().present(Some(&main.window))
        });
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
                    activate(&main, value);
                }
            }
        ));
        self.window.add_action(action);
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
            &with_header(&problem_page("SilentSuite Could Not Start")),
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
        let app = gio::Menu::new();
        app.append(Some("Keyboard Shortcuts"), Some("win.show-help-overlay"));
        app.append(Some("About SilentSuite"), Some("win.about"));
        menu.append_section(None, &app);
        let menu = gtk::MenuButton::builder()
            .icon_name("open-menu-symbolic")
            .tooltip_text("Main Menu")
            .menu_model(&menu)
            .primary(true)
            .build();

        let side_header = adw::HeaderBar::builder()
            .title_widget(&adw::WindowTitle::new("SilentSuite", ""))
            .build();
        side_header.pack_end(&menu);
        let calendars = gtk::ScrolledWindow::builder()
            .hscrollbar_policy(gtk::PolicyType::Never)
            .child(&self.sidebar)
            .build();
        let side = adw::ToolbarView::builder().content(&calendars).build();
        side.add_top_bar(&side_header);

        self.views.add_named(&self.month.root, Some("month"));
        self.views.add_named(&self.week.root, Some("week"));
        self.views.add_named(&self.agenda.root, Some("agenda"));
        self.views.add_named(
            &problem_page("Could Not Load the Calendar"),
            Some("problem"),
        );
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
        let content = adw::ToolbarView::builder().content(&self.views).build();
        content.add_top_bar(&self.header());
        content.add_top_bar(&self.access);
        content.add_top_bar(&self.waiting);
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
            .tooltip_text("Calendars")
            .action_name("win.show-sidebar")
            .build();
        header.pack_start(&sidebar);
        header.pack_start(&icon_button(
            "go-previous-symbolic",
            "Previous",
            "win.previous",
        ));
        let today = gtk::Button::builder()
            .label("Today")
            .action_name("win.today")
            .build();
        header.pack_start(&today);
        header.pack_start(&icon_button("go-next-symbolic", "Next", "win.next"));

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
        header.pack_end(&icon_button("list-add-symbolic", "New Event", "win.new"));
        header.pack_end(&self.sync);
        header.pack_end(&views);
        header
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
    }

    /// Why the account cannot be changed, if it cannot.
    fn draw_access(&self) {
        let is_syncing = |sync: SyncStatus| sync.phase == SyncPhase::Syncing;
        let (text, button) = match self.model.session() {
            Some(SessionState::SignedIn {
                access: AccountAccess::ReadOnly,
                ..
            }) => ("This account is read-only.", None),
            // Every start begins like this. The core asks the hosted service before it syncs, so
            // the answer is there when it is done.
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
        alert.choose_future(Some(&self.window)).await;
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
        }
        let calendars = self.model.calendars();
        self.new_event
            .set_enabled(calendars.iter().any(|calendar| calendar.can_write));
        if calendars != *self.calendars.borrow() {
            self.draw_sidebar(&calendars);
        }

        let mode = self.mode.get();
        self.title
            .set_label(&mode.title(self.date.get(), first_weekday()));
        self.locked.set(self.model.is_locked());
        if self.locked.get() || self.model.failed() {
            let page = if self.locked.get() {
                "locked"
            } else {
                "problem"
            };
            self.views.set_visible_child_name(page);
            return;
        }
        let days = {
            let hidden = self.hidden.borrow();
            let is_hidden = |id: &str| hidden.contains(id);
            arrange(&self.dates(), &self.model.days(), &calendars, is_hidden)
        };
        let focused =
            gtk::prelude::GtkWindowExt::focus(&self.window).map(|focus| focus.widget_name());
        match mode {
            Mode::Month => self.month.draw(days, self.date.get(), self.today.get()),
            Mode::Week => self.week.draw(&days, self.today.get()),
            Mode::Agenda => self.agenda.draw(&days, self.today.get()),
        }
        self.views.set_visible_child_name(mode.name());
        // The event that had the focus was drawn anew.
        if let Some(event) = focused.and_then(|name| find(&self.views, &name)) {
            event.grab_focus();
        }
        self.calendars.replace(calendars);
    }

    fn draw_sidebar(self: &Rc<Self>, calendars: &[Calendar]) {
        self.colors.load_from_string(&color_styles(calendars));
        while let Some(child) = self.sidebar.first_child() {
            self.sidebar.remove(&child);
        }
        for calendar in calendars {
            let line = gtk::Box::builder().spacing(6).build();
            line.append(&dot(&calendar.color, false));
            let name = gtk::Label::builder()
                .label(calendar.name.as_str())
                .xalign(0.0)
                .hexpand(true)
                .ellipsize(pango::EllipsizeMode::End)
                .build();
            line.append(&name);
            let check = gtk::CheckButton::builder()
                .child(&line)
                .active(!self.hidden.borrow().contains(&calendar.id))
                .build();
            check.update_property(&[accessible::Property::Label(&calendar.name)]);
            if !calendar.can_write {
                line.append(&gtk::Image::from_icon_name("changes-prevent-symbolic"));
                check.set_tooltip_text(Some("Read-Only"));
            }
            let id = calendar.id.clone();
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
        } else if titles.is_empty() {
            format!("Changes not confirmed by the server: {}", waiting.len())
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
        let id = match &target {
            Target::New(_) => None,
            Target::Existing(id) => Some(id.clone()),
            Target::Kept(change, _) => match &change.content {
                WaitingContent::ForEvent { occurrence_id, .. } => occurrence_id.clone(),
                _ => None,
            },
        };
        let editor = Editor::open(
            self.model.client.clone(),
            self.model.calendars(),
            target,
            &self.window,
        );
        // A saved event was drawn anew behind the dialog, so the focus has no place to go back to.
        editor.dialog.connect_closed(glib::clone!(
            #[weak(rename_to = main)]
            self,
            move |_| {
                main.editor.take();
                let event = id.as_ref().map(|id| format!("{id} "));
                if let Some(event) = event.and_then(|event| find(&main.views, &event)) {
                    event.grab_focus();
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
            move || main.quit()
        ));
        self.editor.replace(Some(editor));
    }

    async fn check_again(self: Rc<Self>) {
        if self.checking.replace(true) {
            return;
        }
        for change in self.model.waiting() {
            let is_unreadable = change.state == WaitingState::Unreadable;
            let result = if is_unreadable {
                None
            } else {
                let id = change.change_id.clone();
                Some(self.model.client.retry_change(id).await)
            };
            // Nothing is left to do for one that is not found: a sync may have sent it.
            if let Some(Ok(SaveResult::Saved) | Err(CoreError::NotFound)) = result {
                continue;
            }
            // Nothing may come over what was opened meanwhile. The change stays in the list.
            if self.window.visible_dialog().is_some() {
                break;
            }
            let problem = match result {
                None => None,
                Some(Ok(SaveResult::Conflict)) => Some(Problem::Conflict),
                Some(Ok(SaveResult::Refused { reason, .. })) => Some(Problem::Refused(reason)),
                Some(Ok(_)) => {
                    self.say("The server did not answer.", "").await;
                    break;
                }
                Some(Err(error)) => {
                    self.say(&message(&error), "").await;
                    break;
                }
            };
            if self.is_edited(change, problem).await {
                break;
            }
        }
        self.checking.set(false);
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
        let has_draft = matches!(change.content, WaitingContent::ForEvent { draft: Some(_), .. });
        let can_create = self.model.calendars().iter().any(|to| to.can_write);
        if problem.is_some() && has_draft && can_create {
            alert.add_response("edit", "Edit");
        }
        let response = alert.choose_future(Some(&self.window)).await;
        match (response.as_str(), problem) {
            ("discard", _) => {
                // It fails only if nothing is left to do for the change.
                let _ = self.model.client.discard_change(change.change_id).await;
                false
            }
            ("edit", Some(problem)) => {
                // Read again: the core fits the draft to what is on the server now.
                let waiting = self.model.client.waiting_changes().await.unwrap_or_default();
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
        .title("SilentSuite")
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
    adw::AboutDialog::builder()
        .application_name("SilentSuite")
        .version(env!("CARGO_PKG_VERSION"))
        .website("https://silentsuite.io")
        .issue_url("https://github.com/silentsuite-io/silentsuite/issues")
        .license_type(gtk::License::Agpl30Only)
        .build()
}

/// The widget of an event, see `DayEvent::connect`: `name` is the start of its name. Every such
/// name has a space, which GTK's own names do not have.
fn find(widget: &impl IsA<gtk::Widget>, name: &str) -> Option<gtk::Widget> {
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

//! What is around the pages: the sidebar and the bar above them. It says what the user wants with the
//! actions of the window, and the window tells it what to show.

use std::cell::{Cell, RefCell};
use std::rc::Rc;

use gtk::prelude::*;
use gtk::{accessible, glib, pango};
use silentsuite_core::ItemList;

use crate::look::{fill, icon, Theme};
use crate::popup::{add_hint, add_hint_at, name_symbol, Item, Menu};
use crate::small_calendar::SmallCalendar;

const WIDTH: i32 = 240;
const COLLAPSED_WIDTH: i32 = 56;

/// A page that the sidebar goes to.
#[derive(Clone, Copy)]
pub struct Entry {
    /// As the action `win.area` knows it.
    pub name: &'static str,
    pub title: &'static str,
    pub icon: &'static str,
}

/// What the lists of a page are called.
#[derive(Clone, Copy)]
pub struct Words {
    /// "Calendars"
    pub title: &'static str,
    /// "calendar"
    pub one: &'static str,
    /// The icon to make a new one.
    pub add: &'static str,
}

/// What the dot in the bar says.
#[derive(Clone, Copy, PartialEq, Eq)]
pub enum Dot {
    Synced,
    Syncing,
    Offline,
    Failed,
    /// There is something to look at.
    Attention,
}

pub struct Shell {
    pub root: gtk::Box,
    /// Under the bar.
    pub page: gtk::Box,
    pub calendar: Rc<SmallCalendar>,
    sidebar: gtk::Box,
    name: gtk::Box,
    /// The calendar and the lists.
    block: gtk::Box,
    lists: gtk::Box,
    rows: RefCell<Vec<Row>>,
    navigation: RefCell<Vec<(gtk::Widget, gtk::Label)>>,
    admin: gtk::ToggleButton,
    collapse: gtk::Button,
    collapse_icon: gtk::Image,
    is_collapsed: Rc<Cell<bool>>,
    title: gtk::Label,
    dot: gtk::Box,
    count: gtk::Label,
    failed: gtk::Label,
    sync: gtk::Button,
    email: gtk::Label,
    theme: Cell<Theme>,
}

struct Row {
    id: String,
    name: String,
    is_hidden: Rc<Cell<bool>>,
    show: gtk::Button,
    square: gtk::Box,
    line: gtk::Box,
    count: gtk::Label,
}

impl Shell {
    /// `synced` says when that was.
    pub fn new(
        top: &[Entry],
        admin: Entry,
        settings: Entry,
        synced: impl Fn() -> String + 'static,
    ) -> Rc<Self> {
        let column = |classes: &[&str]| {
            gtk::Box::builder()
                .orientation(gtk::Orientation::Vertical)
                .css_classes(classes.to_vec())
                .build()
        };
        let label = |class: &str| gtk::Label::builder().css_classes([class]).build();
        let is_collapsed = Rc::new(Cell::new(false));
        let line = gtk::Box::builder().spacing(12).build();
        let collapse_icon = icon("chevron-left", 20);
        let collapse_label = gtk::Label::new(Some("Collapse"));
        line.append(&collapse_icon);
        line.append(&collapse_label);
        let collapse = gtk::Button::builder()
            .child(&line)
            .css_classes(["nav"])
            .action_name("win.show-sidebar")
            .build();
        let sync = symbol("refresh-cw", 14, &["icon-button", "small"]);
        sync.update_property(&[accessible::Property::Label("Sync now")]);
        sync.set_action_name(Some("win.sync"));
        let (admin, admin_label) = nav(admin, &is_collapsed);
        let this = Rc::new(Self {
            root: gtk::Box::new(gtk::Orientation::Horizontal, 0),
            page: column(&[]),
            calendar: SmallCalendar::new(),
            sidebar: gtk::Box::builder()
                .orientation(gtk::Orientation::Vertical)
                .css_classes(["sidebar"])
                .width_request(WIDTH)
                // What is in it takes all the room there is, and it has just this much.
                .hexpand(false)
                .accessible_role(gtk::AccessibleRole::Navigation)
                .build(),
            name: gtk::Box::builder().css_classes(["brand"]).build(),
            block: column(&["lists-block"]),
            lists: column(&["list-panel"]),
            rows: RefCell::default(),
            navigation: RefCell::default(),
            admin,
            collapse,
            collapse_icon,
            is_collapsed,
            title: gtk::Label::builder()
                .xalign(0.0)
                .hexpand(true)
                .css_classes(["page-name"])
                .accessible_role(gtk::AccessibleRole::Heading)
                .build(),
            dot: gtk::Box::builder()
                .css_classes(["sync-dot"])
                .accessible_role(gtk::AccessibleRole::Status)
                .build(),
            count: label("sync-count"),
            failed: label("sync-words"),
            sync,
            email: gtk::Label::builder()
                .ellipsize(pango::EllipsizeMode::End)
                .max_width_chars(20)
                .build(),
            theme: Cell::new(Theme::System),
        });
        this.sidebar
            .update_property(&[accessible::Property::Label("Main navigation")]);
        let is_collapsed = this.is_collapsed.clone();
        let text = move || is_collapsed.get().then(|| "Expand sidebar".to_owned());
        add_hint_at(&this.collapse, gtk::PositionType::Right, text);

        let logo = gtk::Image::builder()
            .icon_name("silentsuite-logo")
            .pixel_size(32)
            .valign(gtk::Align::Center)
            .accessible_role(gtk::AccessibleRole::Presentation)
            .build();
        let head = gtk::Box::builder()
            .spacing(8)
            .css_classes(["logo-row"])
            .build();
        head.append(&logo);
        head.append(&this.name);
        this.block.append(&this.calendar.root);
        this.block.append(&this.lists);
        let navigation = column(&["navigation"]);
        navigation.set_spacing(4);
        for entry in top {
            this.add_nav(&navigation, nav(*entry, &this.is_collapsed));
        }
        let middle = column(&[]);
        middle.append(&this.block);
        middle.append(&navigation);
        let middle = gtk::ScrolledWindow::builder()
            .hscrollbar_policy(gtk::PolicyType::Never)
            .vexpand(true)
            .child(&middle)
            .build();
        let bottom = column(&["navigation-bottom"]);
        bottom.set_spacing(4);
        this.add_nav(&bottom, (this.admin.clone(), admin_label));
        this.add_nav(&bottom, nav(settings, &this.is_collapsed));
        bottom.append(&this.collapse);
        this.navigation
            .borrow_mut()
            .push((this.collapse.clone().upcast(), collapse_label));
        this.sidebar.append(&head);
        this.sidebar.append(&middle);
        this.sidebar.append(&bottom);
        this.set_collapsed(false);

        let content = column(&[]);
        content.set_hexpand(true);
        content.append(&this.bar(synced));
        content.append(&this.page);
        this.root.append(&this.sidebar);
        this.root.append(&content);
        this
    }

    fn add_nav(&self, place: &gtk::Box, (button, label): (gtk::ToggleButton, gtk::Label)) {
        place.append(&button);
        self.navigation.borrow_mut().push((button.upcast(), label));
    }

    fn bar(self: &Rc<Self>, synced: impl Fn() -> String + 'static) -> gtk::Box {
        self.dot.set_valign(gtk::Align::Center);
        self.count.set_halign(gtk::Align::End);
        self.count.set_valign(gtk::Align::Start);
        let dot = gtk::Overlay::builder().child(&self.dot).build();
        dot.add_overlay(&self.count);
        dot.set_valign(gtk::Align::Center);
        let status = gtk::Box::builder().spacing(6).build();
        for part in [
            dot.upcast_ref::<gtk::Widget>(),
            self.failed.upcast_ref(),
            self.sync.upcast_ref(),
        ] {
            status.append(part);
        }
        let sync = move || Some(format!("Sync now\n{}", synced()));
        add_hint(&self.sync, sync);

        let lock = gtk::Box::builder()
            .spacing(4)
            .valign(gtk::Align::Center)
            .css_classes(["lock-badge"])
            .build();
        lock.append(&icon("lock", 12));
        lock.append(&gtk::Label::new(Some("E2E Encrypted")));
        add_hint(&lock, || Some("End-to-end encrypted".to_owned()));

        let theme = icon_button("sun-moon", 16, "Toggle theme", &["icon-button"]);
        theme.connect_clicked(glib::clone!(
            #[weak(rename_to = this)]
            self,
            move |button| this.open_theme_menu(button)
        ));
        let line = gtk::Box::builder().spacing(4).build();
        line.append(&self.email);
        line.append(&icon("menu", 16));
        let account = gtk::Button::builder()
            .child(&line)
            .valign(gtk::Align::Center)
            .css_classes(["icon-button", "account"])
            .build();
        name_symbol(&account, "User menu");
        account.connect_clicked(glib::clone!(
            #[weak(rename_to = this)]
            self,
            move |button| this.open_account_menu(button)
        ));
        for button in [&theme, &account] {
            button.update_property(&[accessible::Property::HasPopup(true)]);
        }

        let bar = gtk::Box::builder()
            .spacing(4)
            .css_classes(["page-bar"])
            .build();
        for part in [
            self.title.upcast_ref::<gtk::Widget>(),
            status.upcast_ref(),
            lock.upcast_ref(),
            theme.upcast_ref(),
            account.upcast_ref(),
        ] {
            bar.append(part);
        }
        bar
    }

    fn open_theme_menu(&self, button: &gtk::Button) {
        let menu = Menu::new("Theme options", 144, false);
        for theme in Theme::ALL {
            let item = menu.add(Item {
                icon: theme.icon(),
                title: theme.title(),
                action: "win.theme",
                target: Some(theme.name().to_variant()),
                classes: &[],
            });
            if theme == self.theme.get() {
                let line = item.child().and_downcast::<gtk::Box>();
                let check = icon("check", 16);
                check.add_css_class("check");
                line.expect("it has a line").append(&check);
                item.update_state(&[accessible::State::Checked(gtk::AccessibleTristate::True)]);
            }
        }
        menu.open(button, button);
    }

    fn open_account_menu(&self, button: &gtk::Button) {
        let menu = Menu::new("User menu", 192, false);
        menu.add_text(&self.email.text(), "menu-head");
        for (image, title, action) in [
            ("settings", "Account settings", "win.account"),
            ("log-out", "Log out", "win.sign-out"),
        ] {
            menu.add(Item {
                icon: image,
                title,
                action,
                target: None,
                classes: &[],
            });
        }
        menu.open(button, button);
    }

    pub fn set_theme(&self, theme: Theme) {
        self.theme.set(theme);
    }

    /// An own server has another name, and a page to manage it.
    pub fn set_account(&self, username: &str, is_hosted: bool) {
        self.email.set_label(username);
        self.admin.set_visible(!is_hosted);
        while let Some(part) = self.name.first_child() {
            self.name.remove(&part);
        }
        let parts: &[(&str, bool)] = if is_hosted {
            &[("app.", true), ("silentsuite", false), (".io", true)]
        } else {
            &[("SilentSuite", false)]
        };
        for (text, is_accent) in parts {
            let label = gtk::Label::new(Some(text));
            if *is_accent {
                label.add_css_class("brand-accent");
            }
            self.name.append(&label);
        }
    }

    pub fn set_title(&self, title: &str) {
        self.title.set_label(title);
    }

    pub fn is_collapsed(&self) -> bool {
        self.is_collapsed.get()
    }

    pub fn set_collapsed(&self, is_collapsed: bool) {
        self.is_collapsed.set(is_collapsed);
        self.sidebar
            .set_width_request(if is_collapsed { COLLAPSED_WIDTH } else { WIDTH });
        self.name.set_visible(!is_collapsed);
        self.block.set_visible(!is_collapsed);
        for (_, label) in &*self.navigation.borrow() {
            label.set_visible(!is_collapsed);
        }
        let (image, name) = if is_collapsed {
            ("chevron-right", "Expand sidebar")
        } else {
            ("chevron-left", "Collapse sidebar")
        };
        self.collapse_icon
            .set_icon_name(Some(&format!("lucide-{image}-symbolic")));
        self.collapse
            .update_property(&[accessible::Property::Label(name)]);
    }

    pub fn draw_sync(&self, dot: Dot, waiting: usize, text: &str) {
        let (class, name) = match dot {
            Dot::Synced => ("synced", "Sync status: synced"),
            Dot::Syncing => ("syncing", "Sync status: syncing"),
            Dot::Offline => ("offline", "Sync status: offline"),
            Dot::Failed => ("failed", "Sync status: error"),
            Dot::Attention => ("attention", "Sync status: changes need your attention"),
        };
        self.dot.set_css_classes(&["sync-dot", class]);
        self.dot
            .update_property(&[accessible::Property::Label(name)]);
        let count = if waiting > 9 {
            "9+".to_owned()
        } else {
            waiting.to_string()
        };
        self.count.set_label(&count);
        self.count.set_visible(waiting > 0);
        let words = match dot {
            Dot::Failed => "Sync error".to_owned(),
            _ if waiting > 0 => format!("{waiting} pending"),
            _ => String::new(),
        };
        self.failed.set_label(&words);
        self.failed.set_visible(!words.is_empty());
        self.failed.set_css_classes(if dot == Dot::Failed {
            &["sync-words", "failed"]
        } else {
            &["sync-words"]
        });
        // It stays on, so that it does not lose the focus and one can always try.
        self.sync.set_css_classes(match dot {
            Dot::Syncing => &["icon-button", "small", "off", "turns"],
            Dot::Offline => &["icon-button", "small", "off"],
            _ => &["icon-button", "small"],
        });
        self.sync
            .update_property(&[accessible::Property::Description(text)]);
    }

    /// Without words the page has no lists.
    pub fn draw_lists(&self, words: Option<Words>, lists: &[ItemList]) {
        self.rows.borrow_mut().clear();
        while let Some(child) = self.lists.first_child() {
            self.lists.remove(&child);
        }
        self.lists.set_visible(words.is_some());
        let Some(words) = words else { return };
        let head = gtk::Box::builder().margin_bottom(4).build();
        let title = gtk::Label::builder()
            .label(words.title.to_uppercase())
            .xalign(0.0)
            .hexpand(true)
            .css_classes(["heading"])
            .accessible_role(gtk::AccessibleRole::Heading)
            .build();
        title.update_property(&[accessible::Property::Label(words.title)]);
        head.append(&title);
        let name = format!("New {}", words.one);
        let add = icon_button(words.add, 14, &name, &["tiny-button", "add"]);
        add.set_action_name(Some("win.not-yet"));
        head.append(&add);
        self.lists.append(&head);
        let rows = gtk::Box::new(gtk::Orientation::Vertical, 2);
        // The core does not know which one the user chose. New events go to this one. For the other
        // lists the web app marks none until one was chosen.
        let default = lists
            .iter()
            .find(|list| list.can_write && words.one == "calendar");
        for list in lists {
            let is_default = default.is_some_and(|default| default.id == list.id);
            let row = Row::new(list, words, is_default, lists.len());
            rows.append(&row.line);
            self.rows.borrow_mut().push(row);
        }
        self.lists.append(&rows);
    }

    pub fn draw_hidden(&self, is_hidden: impl Fn(&str) -> bool) {
        for row in &*self.rows.borrow() {
            let is_hidden = is_hidden(&row.id);
            row.is_hidden.set(is_hidden);
            let name = show_name(&row.name, is_hidden);
            row.show
                .update_property(&[accessible::Property::Label(&name)]);
            for widget in [&row.line, &row.square] {
                if is_hidden {
                    widget.add_css_class("is-hidden");
                } else {
                    widget.remove_css_class("is-hidden");
                }
            }
        }
    }

    /// How many are in each list.
    pub fn draw_counts(&self, count: impl Fn(&str) -> usize) {
        for row in &*self.rows.borrow() {
            row.count.set_label(&count(&row.id).to_string());
            row.count.set_visible(true);
        }
    }
}

impl Row {
    fn new(list: &ItemList, words: Words, is_default: bool, how_many: usize) -> Self {
        let square = gtk::Box::builder()
            .halign(gtk::Align::Center)
            .valign(gtk::Align::Center)
            .css_classes(["square", &*fill(&list.color)])
            .build();
        let show = gtk::Button::builder()
            .child(&square)
            .valign(gtk::Align::Center)
            .css_classes(["swatch"])
            .action_name("win.show-list")
            .action_target(&list.id.to_variant())
            .build();
        let is_hidden = Rc::new(Cell::new(false));
        let (title, hidden) = (list.name.clone(), is_hidden.clone());
        add_hint(&show, move || Some(show_name(&title, hidden.get())));
        let name = gtk::Label::builder()
            .label(list.name.as_str())
            .xalign(0.0)
            .hexpand(true)
            .ellipsize(pango::EllipsizeMode::End)
            .css_classes(["name"])
            .build();
        let click = gtk::GestureClick::new();
        click.connect_released(glib::clone!(
            #[weak]
            show,
            move |_, _, _, _| show.emit_clicked()
        ));
        name.add_controller(click);
        let count = gtk::Label::builder()
            .visible(false)
            .css_classes(["count", "numeric"])
            .build();
        // The menu button must not make it wider.
        let end = gtk::Box::builder().width_request(40).hexpand(false).build();
        if is_default {
            let star = gtk::Image::builder()
                .icon_name("lucide-star-filled-symbolic")
                .pixel_size(12)
                .css_classes(["default-star"])
                .build();
            star.update_property(&[accessible::Property::Label(&format!(
                "Default {}",
                words.one
            ))]);
            end.append(&star);
        }
        let menu = icon_button(
            "ellipsis",
            14,
            &format!("Open {} actions", list.name),
            &["tiny-button"],
        );
        menu.set_hexpand(true);
        menu.set_halign(gtk::Align::End);
        menu.update_property(&[accessible::Property::HasPopup(true)]);
        end.append(&menu);
        let line = gtk::Box::builder()
            .spacing(8)
            .css_classes(["list-row"])
            .build();
        for part in [
            show.upcast_ref::<gtk::Widget>(),
            name.upcast_ref(),
            count.upcast_ref(),
            end.upcast_ref(),
        ] {
            line.append(part);
        }
        if !list.can_write {
            name.set_tooltip_text(Some("Read-Only"));
            show.update_property(&[accessible::Property::Description("Read-Only")]);
        }
        let can_write = list.can_write;
        menu.connect_clicked(glib::clone!(
            #[weak]
            line,
            move |button| open_list_menu(&line, button, words, is_default, can_write, how_many)
        ));
        Self {
            id: list.id.clone(),
            name: list.name.clone(),
            is_hidden,
            show,
            square,
            line,
            count,
        }
    }
}

fn show_name(list: &str, is_hidden: bool) -> String {
    format!("{} {list}", if is_hidden { "Show" } else { "Hide" })
}

/// `how_many` lists there are. The last one and one of somebody else cannot be deleted.
fn open_list_menu(
    line: &gtk::Box,
    button: &gtk::Button,
    words: Words,
    is_default: bool,
    can_write: bool,
    how_many: usize,
) {
    let menu = Menu::new(&format!("Open {} actions", words.one), 176, true);
    let delete = format!("Delete {}", words.one);
    let default = format!("Default {}", words.one);
    let (star, default, star_class): (_, _, &[&str]) = if is_default {
        ("star-filled", default.as_str(), &["default-star"])
    } else {
        ("star", "Set as default", &[])
    };
    let can_delete = can_write && how_many > 1;
    let items: [(&str, &str, &[&str], bool); 4] = [
        ("pencil", "Rename", &[], true),
        (star, default, star_class, !is_default),
        ("palette", "Change color", &[], true),
        ("trash-2", &delete, &["danger"], can_delete),
    ];
    for (image, title, classes, is_on) in items {
        let item = menu.add(Item {
            icon: image,
            title,
            action: "win.not-yet",
            target: None,
            classes,
        });
        item.set_sensitive(is_on);
    }
    if !can_write {
        let text = format!("Only an admin of this shared {} can delete it.", words.one);
        menu.add_text(&text, "menu-hint");
    } else if how_many == 1 {
        let text = format!("Create another {} before deleting.", words.one);
        menu.add_text(&text, "menu-hint");
    }
    menu.open(line, button);
}

fn nav(entry: Entry, is_collapsed: &Rc<Cell<bool>>) -> (gtk::ToggleButton, gtk::Label) {
    let line = gtk::Box::builder().spacing(12).build();
    let label = gtk::Label::new(Some(entry.title));
    line.append(&icon(entry.icon, 20));
    line.append(&label);
    let button = gtk::ToggleButton::builder()
        .child(&line)
        .css_classes(["nav"])
        .action_name("win.area")
        .action_target(&entry.name.to_variant())
        .build();
    button.update_property(&[accessible::Property::Label(entry.title)]);
    let is_collapsed = is_collapsed.clone();
    let text = move || is_collapsed.get().then(|| entry.title.to_owned());
    add_hint_at(&button, gtk::PositionType::Right, text);
    (button, label)
}

pub fn icon_button(image: &str, size: i32, name: &str, classes: &[&str]) -> gtk::Button {
    let button = symbol(image, size, classes);
    name_symbol(&button, name);
    button
}

fn symbol(image: &str, size: i32, classes: &[&str]) -> gtk::Button {
    let button = gtk::Button::new();
    button.set_child(Some(&icon(image, size)));
    button.set_valign(gtk::Align::Center);
    button.set_css_classes(classes);
    button
}

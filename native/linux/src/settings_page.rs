//! The settings of the account. What this app cannot do yet is in the web app.

use std::cell::{Cell, RefCell};
use std::rc::Rc;

use adw::prelude::*;
use gtk::{accessible, glib};
use silentsuite_core::{
    device_zone, CoreError, DesktopSettings, KeptSettings, ListStatus, SessionState,
};

use crate::dates::{first_weekday, twelve_hours, zones};
use crate::event_fields::choice;
use crate::model::{message, Model};
use crate::question;

/// The groups of the web app, and the icon of each page.
const GROUPS: [(&str, &[(&str, &str)]); 6] = [
    (
        "Account",
        &[
            ("Account", "settings"),
            ("Security", "shield"),
            ("Subscription", "settings"),
        ],
    ),
    (
        "Preferences",
        &[
            ("Language and time", "settings"),
            ("Calendar", "calendar"),
            ("Appearance", "sun-moon"),
            ("Extras", "settings"),
        ],
    ),
    (
        "Data",
        &[
            ("Sharing", "users"),
            ("Import", "settings"),
            ("Export", "settings"),
        ],
    ),
    (
        "Get the apps",
        &[("Mobile app", "settings"), ("Desktop bridge", "settings")],
    ),
    ("Advanced", &[("Experimental", "settings")]),
    ("Help", &[("Report a problem", "settings")]),
];
const REMINDERS: [(&str, &str); 6] = [
    ("none", "None"),
    ("5", "5 minutes before"),
    ("15", "15 minutes before"),
    ("30", "30 minutes before"),
    ("60", "1 hour before"),
    ("1440", "1 day before"),
];
const DATE_FORMATS: [&str; 5] = [
    "DD/MM/YYYY",
    "MM/DD/YYYY",
    "DD.MM.YYYY",
    "YYYY/MM/DD",
    "YYYY-MM-DD",
];
const SYNC: &str = "Save these preferences to your encrypted vault so your other SilentSuite \
                    sessions can use them.";
const FULL_DAY: &str = "Choose 00:00–24:00 to show the full day.";

pub struct SettingsPage {
    pub root: gtk::ScrolledWindow,
    model: Rc<Model>,
    email: gtk::Label,
    status: gtk::Label,
    server: gtk::Label,
    subscription: gtk::ToggleButton,
    account: gtk::ToggleButton,
    /// Language and time, and the calendar.
    preferences: [gtk::Box; 2],
    fields: RefCell<Vec<(&'static str, Field)>>,
    send: gtk::Button,
    answer: gtk::Box,
    answer_text: gtk::Label,
    filling: Cell<bool>,
}

enum Field {
    /// The values, each with its button.
    Buttons(Vec<(&'static str, gtk::ToggleButton)>),
    /// The values of the lines in the menu.
    Menu(gtk::DropDown, RefCell<Vec<String>>),
}

impl SettingsPage {
    pub fn new(model: Rc<Model>) -> Rc<Self> {
        let stack = gtk::Stack::builder()
            .hexpand(true)
            .vhomogeneous(false)
            .build();
        let rail = column(16);
        rail.set_width_request(200);
        rail.set_accessible_role(gtk::AccessibleRole::Navigation);
        let mut first: Option<gtk::ToggleButton> = None;
        let mut subscription = None;
        for (title, links) in GROUPS {
            let group = column(4);
            group.append(&label(title, &["settings-group"]));
            for (name, icon) in links {
                let text = label(name, &[]);
                let link = gtk::ToggleButton::builder()
                    .child(&text)
                    .css_classes(["settings-link"])
                    .build();
                link.update_property(&[accessible::Property::Label(name)]);
                link.set_group(first.as_ref());
                link.connect_toggled(glib::clone!(
                    #[weak]
                    stack,
                    move |link| {
                        if link.is_active() {
                            stack.set_visible_child_name(name);
                        }
                    }
                ));
                group.append(&link);
                if !["Account", "Language and time", "Calendar"].contains(name) {
                    let page = crate::window::not_yet_page(icon);
                    stack.add_named(&page, Some(name));
                }
                if *name == "Subscription" {
                    subscription = Some(link.clone());
                }
                first.get_or_insert(link);
            }
            rail.append(&group);
        }

        let value = || {
            gtk::Label::builder()
                .xalign(0.0)
                .ellipsize(gtk::pango::EllipsizeMode::End)
                .build()
        };
        // A label that is a status itself would have no name.
        let answer = gtk::Box::builder()
            .accessible_role(gtk::AccessibleRole::Status)
            .visible(false)
            .build();
        let answer_text = label("", &["settings-label"]);
        answer.append(&answer_text);
        let send = gtk::Button::builder()
            .label("Sync account preferences")
            .halign(gtk::Align::Start)
            .css_classes(["settings-sync"])
            .build();
        let this = Rc::new(Self {
            root: gtk::ScrolledWindow::builder()
                .hscrollbar_policy(gtk::PolicyType::Never)
                .build(),
            model,
            email: value(),
            status: value(),
            server: value(),
            subscription: subscription.expect("it is in the groups"),
            account: first.expect("there are groups"),
            preferences: [card("Language and time"), card("Calendar")],
            fields: RefCell::default(),
            send,
            answer,
            answer_text,
            filling: Cell::default(),
        });

        let account = column(24);
        account.append(&this.profile());
        account.append(&this.device());
        stack.add_named(&account, Some("Account"));
        this.add_preferences();
        let [region, calendar] = &this.preferences;
        for page in [region, calendar] {
            page.add_css_class("large");
        }
        stack.add_named(region, Some("Language and time"));
        stack.add_named(calendar, Some("Calendar"));
        this.account.set_active(true);
        stack.set_visible_child_name("Account");

        let page = gtk::Box::builder()
            .spacing(32)
            .css_classes(["settings-page"])
            .build();
        page.append(&rail);
        page.append(&stack);
        let clamp = adw::Clamp::builder()
            .maximum_size(944)
            .tightening_threshold(944)
            .child(&page)
            .build();
        this.root.set_child(Some(&clamp));
        this.root.connect_map(glib::clone!(
            #[weak]
            this,
            move |_| {
                this.draw();
                let model = this.model.clone();
                glib::spawn_future_local(async move { model.refresh_settings().await });
            }
        ));
        this.send.connect_clicked(glib::clone!(
            #[weak]
            this,
            move |_| {
                glib::spawn_future_local(async move { this.send().await });
            }
        ));
        this
    }

    /// The next account starts at the first page.
    pub fn forget(&self) {
        self.account.set_active(true);
        self.answer.set_visible(false);
    }

    fn profile(&self) -> gtk::Box {
        let card = card("Profile");
        let pairs = column(12);
        for (title, value) in [
            ("Email address", &self.email),
            ("Status", &self.status),
            ("Connected server", &self.server),
        ] {
            let pair = column(0);
            pair.append(&label(title, &["settings-label"]));
            pair.append(value);
            pairs.append(&pair);
        }
        card.append(&pairs);
        card
    }

    fn device(&self) -> gtk::Box {
        let card = card("This device");
        let button = gtk::Button::builder()
            .label("Reminders and offline copy")
            .halign(gtk::Align::Start)
            .action_name("win.preferences")
            .build();
        card.append(&button);
        card
    }

    fn add_preferences(self: &Rc<Self>) {
        let [region, calendar] = &self.preferences;
        region.append(&self.buttons(
            "timeFormat",
            "Time format",
            [("12h", "12-hour", "7:00 PM"), ("24h", "24-hour", "19:00")],
        ));
        region.append(&self.menu("dateFormat", "Date format"));
        region.append(&self.menu("defaultTimezone", "Default timezone"));
        let sync = column(12);
        sync.add_css_class("settings-inner");
        let text = column(4);
        text.append(&label("Account preference sync", &["settings-strong"]));
        text.append(&label(SYNC, &["settings-label"]));
        sync.append(&text);
        sync.append(&self.send);
        sync.append(&self.answer);
        region.append(&sync);

        calendar.append(&self.buttons(
            "firstDayOfWeek",
            "First day of week",
            [("monday", "Monday", ""), ("sunday", "Sunday", "")],
        ));
        let day = column(8);
        day.append(&label("Visible calendar day", &["settings-label"]));
        let hours = gtk::Box::builder().spacing(8).homogeneous(true).build();
        for (key, title) in [("dayStartHour", "Start"), ("dayEndHour", "End")] {
            let field = self.menu(key, title);
            field.set_spacing(4);
            hours.append(&field);
        }
        day.append(&hours);
        day.append(&label(FULL_DAY, &["settings-label"]));
        calendar.append(&day);
        calendar.append(&self.menu("defaultReminder", "Default reminder for new events"));
    }

    fn buttons(
        self: &Rc<Self>,
        key: &'static str,
        title: &str,
        options: [(&'static str, &str, &str); 2],
    ) -> gtk::Box {
        let field = column(8);
        field.append(&label(title, &["settings-label"]));
        let row = gtk::Box::builder().spacing(8).homogeneous(true).build();
        row.set_accessible_role(gtk::AccessibleRole::Group);
        row.update_property(&[accessible::Property::Label(title)]);
        let mut buttons: Vec<(&str, gtk::ToggleButton)> = Vec::new();
        for (value, text, example) in options {
            let content = gtk::Box::builder()
                .spacing(8)
                .halign(gtk::Align::Center)
                .build();
            content.append(&gtk::Label::new(Some(text)));
            if !example.is_empty() {
                let example = gtk::Label::builder().label(example);
                content.append(&example.css_classes(["settings-example"]).build());
            }
            let button = gtk::ToggleButton::builder()
                .child(&content)
                .css_classes(["settings-choice"])
                .build();
            button.update_property(&[accessible::Property::Label(text)]);
            button.set_group(buttons.first().map(|(_, first)| first));
            button.connect_toggled(glib::clone!(
                #[weak(rename_to = this)]
                self,
                move |button| {
                    if button.is_active() {
                        this.choose(key, value.to_owned());
                    }
                }
            ));
            row.append(&button);
            buttons.push((value, button));
        }
        field.append(&row);
        let buttons = Field::Buttons(buttons);
        self.fields.borrow_mut().push((key, buttons));
        field
    }

    fn menu(self: &Rc<Self>, key: &'static str, title: &str) -> gtk::Box {
        let field = column(8);
        field.append(&label(title, &["settings-label"]));
        let menu = choice(title, &["settings-field"]);
        menu.connect_selected_notify(glib::clone!(
            #[weak(rename_to = this)]
            self,
            move |menu| {
                let fields = this.fields.borrow();
                let values = fields.iter().find_map(|(other, field)| match field {
                    Field::Menu(_, values) if *other == key => Some(values),
                    _ => None,
                });
                let index = menu.selected() as usize;
                let value = values.and_then(|values| values.borrow().get(index).cloned());
                drop(fields);
                if let Some(value) = value {
                    this.choose(key, value);
                }
            }
        ));
        field.append(&menu);
        let menu = Field::Menu(menu, RefCell::default());
        self.fields.borrow_mut().push((key, menu));
        field
    }

    /// Only while it is seen: the menu of the time zones has hundreds of lines and slows the app.
    pub fn draw(&self) {
        if !self.root.is_mapped() {
            return;
        }
        let (email, status, server, is_hosted, can_change) = match self.model.session() {
            Some(SessionState::SignedIn {
                username,
                server_url,
                hosted,
                ..
            }) => (username, None, server_url, hosted, true),
            Some(SessionState::Ended {
                username,
                server_url,
                hosted,
            }) => (username, Some("Session ended"), server_url, hosted, false),
            _ => return,
        };
        self.email.set_label(&email);
        let kind = if is_hosted { "Hosted" } else { "Self-Hosted" };
        self.status.set_label(status.unwrap_or(kind));
        let official = "silentsuite.io".to_owned();
        let server = if is_hosted { official } else { server };
        self.server.set_label(&server);
        self.subscription.set_visible(is_hosted);
        let kept = self.model.settings();
        for page in &self.preferences {
            page.set_sensitive(can_change && kept.is_some());
        }
        if let Some(kept) = kept {
            self.filling.set(true);
            self.fill(&kept);
            self.filling.set(false);
        }
    }

    fn fill(&self, kept: &KeptSettings) {
        for (key, field) in &*self.fields.borrow() {
            let (options, value) = options(key, &kept.settings);
            match field {
                Field::Buttons(buttons) => {
                    for (other, button) in buttons {
                        button.set_active(*other == value);
                    }
                }
                Field::Menu(menu, values) => {
                    let known: Vec<_> = options.iter().map(|(value, _)| value.clone()).collect();
                    if *values.borrow() != known {
                        let texts = options.into_iter().map(|(_, text)| text);
                        let texts: gtk::StringList = texts.collect();
                        // The menu then has its first line selected, which the user did not do.
                        values.replace(known.clone());
                        menu.set_model(Some(&texts));
                    }
                    let index = known.iter().position(|other| *other == value);
                    menu.set_selected(index.unwrap_or(0) as u32);
                }
            }
        }
    }

    fn choose(self: &Rc<Self>, key: &'static str, value: String) {
        if self.filling.get() {
            return;
        }
        let this = self.clone();
        glib::spawn_future_local(async move {
            let client = this.model.client.clone();
            this.answer.set_visible(false);
            let result = client.change_setting(key.to_owned(), value).await;
            this.model.keep_settings().await;
            this.draw();
            if let Err(error) = result {
                question::say(&this.root, &message(&error), "").await;
            }
        });
    }

    async fn send(&self) {
        let has_focus = self.send.has_focus();
        self.send.set_sensitive(false);
        self.send.set_label("Syncing preferences…");
        self.answer.set_visible(false);
        let result: Result<ListStatus, CoreError> = self.model.client.send_settings().await;
        // With nothing to send the core did not ask the server.
        let is_read = matches!(result, Ok(ListStatus::Done)) && self.model.refresh_settings().await;
        self.send.set_label("Sync account preferences");
        self.send.set_sensitive(true);
        if has_focus {
            self.send.grab_focus();
        }
        let answer = match result {
            Ok(ListStatus::Done) if is_read => "Preferences synced.".to_owned(),
            Ok(ListStatus::Refused) => "The server refused these changes.".to_owned(),
            Err(error @ (CoreError::ReadOnly | CoreError::SessionEnded)) => message(&error),
            _ => "Could not sync preferences. Check your connection and try again.".to_owned(),
        };
        self.answer_text.set_label(&answer);
        self.answer.set_visible(true);
    }
}

/// What there is to choose from, with its text, and what is chosen.
fn options(key: &str, settings: &DesktopSettings) -> (Vec<(String, String)>, String) {
    let pair = |value: &str, text: &str| (value.to_owned(), text.to_owned());
    let hour = |hour: u32| (hour.to_string(), format!("{hour:02}:00"));
    match key {
        // The app can follow the system instead, see `dates`.
        "timeFormat" => {
            let value = if twelve_hours() { "12h" } else { "24h" };
            (Vec::new(), value.to_owned())
        }
        "firstDayOfWeek" => {
            let value = match first_weekday() {
                1 => "monday",
                7 => "sunday",
                _ => "",
            };
            (Vec::new(), value.to_owned())
        }
        // The day ends after it starts.
        "dayStartHour" => {
            let hours = (0..settings.day_end_hour).map(hour).collect();
            (hours, settings.day_start_hour.to_string())
        }
        "dayEndHour" => {
            let hours = (settings.day_start_hour + 1..=24).map(hour).collect();
            (hours, settings.day_end_hour.to_string())
        }
        "defaultReminder" => {
            let texts = REMINDERS.iter().map(|(value, text)| pair(value, text));
            (texts.collect(), settings.default_reminder.clone())
        }
        "defaultTimezone" => {
            let zone = &settings.default_timezone;
            let device = format!("System default ({})", device_zone().replace('_', " "));
            let mut known = zones();
            if zone != "system" && !known.contains(zone) {
                known.push(zone.clone());
            }
            let others = known.iter().map(|zone| pair(zone, &zone.replace('_', " ")));
            let all = std::iter::once(pair("system", &device)).chain(others);
            (all.collect(), zone.clone())
        }
        _ => {
            let others = DATE_FORMATS.iter().map(|format| pair(format, format));
            let all = std::iter::once(pair("system", "System locale")).chain(others);
            (all.collect(), settings.date_format.clone())
        }
    }
}

fn column(spacing: i32) -> gtk::Box {
    gtk::Box::new(gtk::Orientation::Vertical, spacing)
}

fn label(text: &str, classes: &[&str]) -> gtk::Label {
    gtk::Label::builder()
        .label(text)
        .xalign(0.0)
        .wrap(true)
        .css_classes(classes.to_vec())
        .build()
}

fn card(title: &str) -> gtk::Box {
    let card = column(16);
    card.add_css_class("settings-card");
    card.set_valign(gtk::Align::Start);
    let title = label(title, &["settings-heading"]);
    title.set_accessible_role(gtk::AccessibleRole::Heading);
    card.append(&title);
    card
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_visible_day_ends_after_it_starts() {
        let settings = DesktopSettings {
            time_format: "24h".to_owned(),
            first_day_of_week: "monday".to_owned(),
            default_reminder: "15".to_owned(),
            default_timezone: "Mars/Base".to_owned(),
            date_format: "system".to_owned(),
            day_start_hour: 9,
            day_end_hour: 17,
            tasks_completed_expanded: false,
            tasks_cancelled_expanded: false,
            unsent: false,
            loaded: true,
        };
        let (starts, start) = options("dayStartHour", &settings);
        assert_eq!((starts.len(), start.as_str()), (17, "9"));
        let (ends, end) = options("dayEndHour", &settings);
        assert_eq!((ends[0].0.as_str(), ends.len()), ("10", 15));
        assert_eq!(end, "17");
        // A zone from another device that this one does not know.
        let (zones, zone) = options("defaultTimezone", &settings);
        assert!(zones.iter().any(|(value, _)| *value == zone));
    }
}

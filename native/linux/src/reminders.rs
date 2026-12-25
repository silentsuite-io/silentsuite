//! Shows what the core says is due, and keeps what the user chose about it.

use std::cell::{Cell, RefCell};
use std::fs;
use std::io;
use std::path::{Path, PathBuf};
use std::rc::Rc;

use adw::prelude::*;
use gtk::{gio, glib};
use silentsuite_core::{device_zone, CivilDate, Reminder, ReminderTarget, SessionState, TaskDate};

use crate::app::NAME;
use crate::dates::{near_text, time_text, today};
use crate::model::Model;
use crate::tasks::due_text;

/// Starts the app without its window.
pub const BACKGROUND: &str = "--background";
/// GNOME does not tell what is still shown. So there are this many names, used in turn, and to take
/// everything away the app takes them all.
const NAMES: u32 = 64;
const SETTINGS: &str = "settings.ini";
const GROUP: &str = "Reminders";
const ACCOUNT: &str = "Account";
const TITLES: &str = "Titles";
const ENTRY: &str = "Desktop Entry";
const ENABLE: &str = "enable";

pub struct Reminders {
    app: adw::Application,
    model: Rc<Model>,
    /// The account they are on for, so nobody else who signs in gets them. See `account`.
    on_for: RefCell<Option<String>>,
    titles: Cell<bool>,
    /// The account there was before in this run.
    known: RefCell<Option<String>>,
    last_name: Cell<u32>,
    /// What the user has chosen about this app in the settings of GNOME, where that is installed.
    desktop: Option<gio::Settings>,
}

impl Reminders {
    pub fn new(app: &adw::Application, model: Rc<Model>) -> Rc<Self> {
        let this = Self {
            app: app.clone(),
            model,
            on_for: RefCell::default(),
            titles: Cell::new(true),
            known: RefCell::default(),
            last_name: Cell::default(),
            desktop: app.application_id().and_then(|id| desktop_settings(&id)),
        };
        let file = glib::KeyFile::new();
        let path = this.folder().join(SETTINGS);
        // Without one everything is as it was at first.
        if file.load_from_file(path, glib::KeyFileFlags::NONE).is_ok() {
            let account = file.string(GROUP, ACCOUNT).ok();
            this.on_for.replace(account.map(String::from));
            let titles = file.boolean(GROUP, TITLES);
            this.titles.set(titles.unwrap_or(true));
        }
        Rc::new(this)
    }

    /// GNOME drops the notifications of an app without this file and does not say so.
    pub fn are_offered(&self) -> bool {
        let file = format!("applications/{}.desktop", self.id());
        let mut folders = glib::system_data_dirs();
        folders.push(glib::user_data_dir());
        folders.iter().any(|folder| folder.join(&file).exists())
    }

    pub fn are_on(&self) -> bool {
        let account = self.account();
        account.is_some() && *self.on_for.borrow() == account && self.are_offered()
    }

    /// Whether GNOME drops them, which it does not say either.
    pub fn are_blocked(&self) -> bool {
        let desktop = self.desktop.as_ref();
        desktop.is_some_and(|settings| !settings.boolean(ENABLE))
    }

    /// Only then the core is asked, and the app keeps running without its window.
    pub fn are_shown(&self) -> bool {
        self.are_on() && !self.are_blocked()
    }

    pub fn connect_blocked(&self, changed: impl Fn() + 'static) {
        if let Some(settings) = &self.desktop {
            settings.connect_changed(Some(ENABLE), move |_, _| changed());
        }
    }

    /// Keeps a text about it up to date for as long as `row` is there.
    pub fn describe(&self, row: &adw::SwitchRow) {
        let text = |is_enabled| {
            if is_enabled {
                "Keeps running when the window is closed."
            } else {
                "Notifications are off for this app."
            }
        };
        let Some(settings) = &self.desktop else {
            return row.set_subtitle(text(true));
        };
        settings
            .bind(ENABLE, row, "subtitle")
            .mapping(move |value, _| Some(text(value.get().unwrap_or(true)).to_value()))
            .get_only()
            .no_sensitivity()
            .build();
    }

    pub fn have_titles(&self) -> bool {
        self.titles.get()
    }

    pub fn set_titles(&self, titles: bool) -> bool {
        self.titles.set(titles);
        if !titles {
            self.withdraw();
        }
        self.save()
    }

    /// Like the other changes, this says whether it can be relied on after the next start.
    pub async fn turn_on(&self) -> bool {
        self.on_for.replace(self.account());
        if !self.save() {
            self.on_for.take();
            return false;
        }
        // What was due before is not shown.
        let client = &self.model.client;
        let _ = client.take_due_reminders(device_zone()).await;
        true
    }

    pub fn turn_off(&self) -> bool {
        self.on_for.take();
        self.withdraw();
        let is_saved = self.save();
        self.set_start_at_login(false) && is_saved
    }

    fn withdraw(&self) {
        for number in 1..=NAMES {
            self.app.withdraw_notification(&name(number));
        }
    }

    /// Turns them off when the user signs out, or somebody else signs in after the session ended.
    /// Says whether that could be stored.
    pub fn check_account(&self) -> bool {
        let account = self.account();
        let known = self.known.replace(account.clone());
        let on_for = self.on_for.borrow().clone();
        // Without an account since the start, the same user may sign in again.
        let is_other = on_for.is_some() && on_for != account;
        !is_other || account.is_none() && known.is_none() || self.turn_off()
    }

    pub async fn show_due(&self) {
        if !self.are_shown() {
            return;
        }
        let due = self.model.client.take_due_reminders(device_zone()).await;
        // They may have been turned off meanwhile.
        if self.are_on() {
            for reminder in due.unwrap_or_default() {
                self.show(&reminder);
            }
        }
    }

    fn show(&self, reminder: &Reminder) {
        let number = self.last_name.get() % NAMES + 1;
        self.last_name.set(number);
        let (title, text) = words(reminder, self.titles.get(), today());
        let notification = gio::Notification::new(&title);
        notification.set_body(text.as_deref());
        let (action, id) = match &reminder.target {
            ReminderTarget::ForEvent { occurrence_id } => ("app.open-event", occurrence_id),
            ReminderTarget::ForTask { task_id } => ("app.open-task", task_id),
        };
        notification.set_default_action_and_target_value(action, Some(&id.to_variant()));
        self.app
            .send_notification(Some(&name(number)), &notification);
    }

    pub fn start_at_login(&self) -> bool {
        self.login_entry().exists()
    }

    pub fn set_start_at_login(&self, start: bool) -> bool {
        let entry = self.login_entry();
        if !start {
            return match fs::remove_file(entry) {
                Ok(()) => true,
                Err(error) => error.kind() == io::ErrorKind::NotFound,
            };
        }
        let program = std::env::current_exe();
        let Some(command) = program.ok().and_then(|path| path.to_str().map(command)) else {
            return false;
        };
        let file = glib::KeyFile::new();
        file.set_string(ENTRY, "Type", "Application");
        file.set_string(ENTRY, "Name", NAME);
        file.set_string(ENTRY, "Exec", &command);
        store(&file, &entry)
    }

    fn save(&self) -> bool {
        let file = glib::KeyFile::new();
        if let Some(account) = &*self.on_for.borrow() {
            file.set_string(GROUP, ACCOUNT, account);
        }
        file.set_boolean(GROUP, TITLES, self.titles.get());
        store(&file, &self.folder().join(SETTINGS))
    }

    fn folder(&self) -> PathBuf {
        glib::user_config_dir().join(self.id())
    }

    fn login_entry(&self) -> PathBuf {
        let folder = glib::user_config_dir().join("autostart");
        folder.join(format!("{}.desktop", self.id()))
    }

    fn id(&self) -> glib::GString {
        self.app.application_id().expect("the app has an ID")
    }

    /// A checksum, because this is stored in the clear.
    fn account(&self) -> Option<String> {
        let account = match self.model.session()? {
            SessionState::SignedIn {
                username,
                server_url,
                ..
            }
            | SessionState::Ended {
                username,
                server_url,
                ..
            } => format!("{server_url} {username}"),
            SessionState::Opening | SessionState::SignedOut => return None,
        };
        glib::compute_checksum_for_string(glib::ChecksumType::Sha256, account.as_str())
            .map(String::from)
    }
}

fn desktop_settings(id: &str) -> Option<gio::Settings> {
    const SCHEMA: &str = "org.gnome.desktop.notifications.application";
    // GLib ends the app if it is told to open one that is not installed.
    let schema = gio::SettingsSchemaSource::default()?.lookup(SCHEMA, true)?;
    let path = format!(
        "/org/gnome/desktop/notifications/application/{}/",
        desktop_name(id)
    );
    let backend = None::<&gio::SettingsBackend>;
    Some(gio::Settings::new_full(&schema, backend, Some(&path)))
}

/// GNOME's own rule: small letters, digits and single dashes.
fn desktop_name(id: &str) -> String {
    let mut name = String::new();
    for letter in id.to_lowercase().chars() {
        if letter.is_ascii_alphanumeric() {
            name.push(letter);
        } else if !name.ends_with('-') {
            name.push('-');
        }
    }
    name
}

fn name(number: u32) -> String {
    format!("reminder-{number}")
}

pub fn store(file: &glib::KeyFile, path: &Path) -> bool {
    let has_folder = path.parent().map(fs::create_dir_all);
    matches!(has_folder, Some(Ok(()))) && file.save_to_file(path).is_ok()
}

/// For a desktop entry, which has rules of its own for quoting.
fn command(program: &str) -> String {
    let mut quoted = String::new();
    for letter in program.chars() {
        match letter {
            '"' | '`' | '$' | '\\' => quoted.push('\\'),
            '%' => quoted.push('%'),
            _ => {}
        }
        quoted.push(letter);
    }
    format!("\"{quoted}\" {BACKGROUND}")
}

/// The two lines of a notification.
fn words(reminder: &Reminder, with_title: bool, today: CivilDate) -> (String, Option<String>) {
    let when = reminder.when.as_ref().map(|when| due_text(when, today));
    if with_title && !reminder.title.is_empty() {
        return (reminder.title.clone(), when);
    }
    match (&reminder.target, &reminder.when) {
        (ReminderTarget::ForTask { .. }, _) => ("Task due".to_owned(), when),
        (ReminderTarget::ForEvent { .. }, Some(TaskDate::Timed { at, .. })) => (
            format!("Event at {}", time_text(at.hour, at.minute)),
            (at.date != today).then(|| near_text(at.date, today)),
        ),
        (ReminderTarget::ForEvent { .. }, _) => ("Event".to_owned(), when),
    }
}

#[cfg(test)]
mod tests {
    use silentsuite_core::CivilDateTime;

    use super::*;

    const TODAY: CivilDate = CivilDate {
        year: 2026,
        month: 3,
        day: 14,
    };

    fn at(date: CivilDate) -> Option<TaskDate> {
        let at = CivilDateTime {
            date,
            hour: 10,
            minute: 0,
            second: 0,
        };
        Some(TaskDate::Timed { at, zone: None })
    }

    fn event(title: &str, when: Option<TaskDate>) -> Reminder {
        Reminder {
            id: "1".to_owned(),
            title: title.to_owned(),
            when,
            target: ReminderTarget::ForEvent {
                occurrence_id: "1".to_owned(),
            },
        }
    }

    #[test]
    fn gnome_has_a_name_of_its_own_for_the_app() {
        let name = desktop_name("io.silentsuite.SilentSuite.Test");
        assert_eq!(name, "io-silentsuite-silentsuite-test");
    }

    #[test]
    fn a_reminder_says_no_title_if_it_must_not() {
        let time = time_text(10, 0);
        let (today_at, event_at) = (format!("Today, {time}"), format!("Event at {time}"));
        let tomorrow = CivilDate { day: 15, ..TODAY };
        let say = |reminder: &Reminder, with_title| {
            let (title, text) = words(reminder, with_title, TODAY);
            (title, text.unwrap_or_default())
        };
        let line = |title: &str, text: &str| (title.to_owned(), text.to_owned());

        let doctor = event("Doctor", at(TODAY));
        assert_eq!(say(&doctor, true), line("Doctor", &today_at));
        assert_eq!(say(&doctor, false), line(&event_at, ""));
        let doctor = event("Doctor", at(tomorrow));
        assert_eq!(say(&doctor, false), line(&event_at, "Tomorrow"));
        let trip = event("Trip", Some(TaskDate::Day { on: tomorrow }));
        assert_eq!(say(&trip, false), line("Event", "Tomorrow"));
        assert_eq!(say(&event("", None), true), line("Event", ""));

        let mut offer = event("Offer", None);
        offer.target = ReminderTarget::ForTask {
            task_id: "1".to_owned(),
        };
        assert_eq!(say(&offer, true), line("Offer", ""));
        assert_eq!(say(&offer, false), line("Task due", ""));
    }

    #[test]
    fn the_command_is_quoted() {
        let quoted = r#""/a b/100%%\$\"\\" --background"#;
        assert_eq!(command("/a b/100%$\"\\"), quoted);
    }
}

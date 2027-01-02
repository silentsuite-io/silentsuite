//! What the user can choose: about reminders, and whether the data stays on this device.

use std::rc::Rc;

use adw::prelude::*;
use gtk::glib;
use silentsuite_core::{OfflineCopy, SessionState};

use crate::look::{at_once, use_icons};
use crate::model::{message, Model};
use crate::question;
use crate::reminders::Reminders;

/// `chosen` is called after each choice about reminders and says whether it could be stored.
pub fn open(
    reminders: &Rc<Reminders>,
    model: &Rc<Model>,
    window: &adw::ApplicationWindow,
    chosen: impl Fn(bool) + 'static,
) {
    let chosen = Rc::new(chosen);
    let row = |title: &str, is_active| {
        adw::SwitchRow::builder()
            .title(title)
            .active(is_active)
            .build()
    };
    let on = row("Reminders", reminders.are_on());
    reminders.describe(&on);
    let titles = row("Show Titles", reminders.have_titles());
    let login = row("Start at Login", reminders.start_at_login());
    let group = adw::PreferencesGroup::new();
    group.add(&on);
    for row in [&titles, &login] {
        group.add(row);
        on.bind_property("active", row, "sensitive")
            .sync_create()
            .build();
    }

    on.connect_active_notify(glib::clone!(
        #[strong]
        reminders,
        #[strong]
        chosen,
        #[weak]
        login,
        move |row| {
            if row.is_active() == reminders.are_on() {
                return;
            }
            let (row, reminders, chosen) = (row.clone(), reminders.clone(), chosen.clone());
            glib::spawn_future_local(async move {
                let is_stored = if row.is_active() {
                    reminders.turn_on().await
                } else {
                    login.set_active(false);
                    reminders.turn_off()
                };
                row.set_active(reminders.are_on());
                chosen(is_stored);
            });
        }
    ));
    titles.connect_active_notify(glib::clone!(
        #[strong]
        reminders,
        #[strong]
        chosen,
        move |row| chosen(reminders.set_titles(row.is_active()))
    ));
    login.connect_active_notify(glib::clone!(
        #[strong]
        reminders,
        #[strong]
        chosen,
        move |row| {
            if row.is_active() != reminders.start_at_login() {
                let is_stored = reminders.set_start_at_login(row.is_active());
                row.set_active(reminders.start_at_login());
                chosen(is_stored);
            }
        }
    ));

    let page = adw::PreferencesPage::new();
    if reminders.are_offered() {
        page.add(&group);
    }
    let data = adw::PreferencesGroup::new();
    data.add(&offline_copy(model));
    page.add(&data);
    let dialog = adw::PreferencesDialog::new();
    dialog.set_title("Preferences");
    dialog.add(&page);
    at_once(|| dialog.present(Some(window)));
    use_icons(&dialog);
}

/// It is off at first, as in the web app. Changes that wait are kept either way.
fn offline_copy(model: &Rc<Model>) -> adw::SwitchRow {
    let state = |model: &Model| model.sync().map(|sync| sync.copy_state);
    let is_remembered = matches!(
        model.session(),
        Some(SessionState::SignedIn {
            remembered: true,
            ..
        })
    );
    let can_change = matches!(
        state(model),
        Some(OfflineCopy::Kept | OfflineCopy::NotKept)
    );
    let row = adw::SwitchRow::builder()
        .title("Keep an offline copy on this device")
        .subtitle("Encrypted. Signing out removes it.")
        .active(state(model) == Some(OfflineCopy::Kept))
        .sensitive(is_remembered && can_change)
        .build();
    row.connect_active_notify(glib::clone!(
        #[strong]
        model,
        move |row| {
            if row.is_active() == (state(&model) == Some(OfflineCopy::Kept)) {
                return;
            }
            let (row, model) = (row.clone(), model.clone());
            glib::spawn_future_local(async move {
                let answer = model.client.set_offline_copy(row.is_active()).await;
                // A failure can change the state as well.
                model.read_sync().await;
                row.set_active(state(&model) == Some(OfflineCopy::Kept));
                if let Err(error) = answer {
                    let what = "The offline copy could not be changed";
                    question::say(&row, what, &message(&error)).await;
                }
            });
        }
    ));
    row
}

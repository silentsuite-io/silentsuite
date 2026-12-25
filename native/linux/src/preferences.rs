//! What the user can choose. All of it is about reminders.

use std::rc::Rc;

use adw::prelude::*;
use gtk::glib;

use crate::look::{at_once, use_icons};
use crate::reminders::Reminders;

/// `chosen` is called after each choice and says whether it could be stored.
pub fn open(
    reminders: &Rc<Reminders>,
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
    page.add(&group);
    let dialog = adw::PreferencesDialog::new();
    dialog.set_title("Preferences");
    dialog.add(&page);
    at_once(|| dialog.present(Some(window)));
    use_icons(&dialog);
}

//! The SilentSuite app for Linux. It draws what the core returns and holds no data of its own.

mod agenda;
mod app;
mod contact_editor;
mod contacts;
mod dates;
mod editor;
mod event;
mod form;
mod frame;
mod labels;
mod model;
mod moment_row;
mod month;
mod notes;
mod preferences;
mod reminders;
mod search;
mod secrets;
mod sign_in;
mod task_editor;
mod tasks;
#[cfg(target_os = "macos")]
mod trial;
mod week;
mod window;

use std::fs::{DirBuilder, File, TryLockError};
use std::os::unix::fs::DirBuilderExt;
use std::sync::Arc;

use adw::prelude::*;
use gtk::{gdk, gio, glib};
use silentsuite_core::CoreClient;

use window::MainWindow;

const DEMO_ID: &str = "io.silentsuite.SilentSuite.Demo";
const SERVICE: &str = "--gapplication-service";

fn main() -> glib::ExitCode {
    #[cfg(target_os = "macos")]
    trial::prepare();
    // A made-up account in memory, for the UI tests.
    let is_demo = is_given("--demo");
    let in_background = is_given(reminders::BACKGROUND);
    let app = adw::Application::builder()
        .application_id(if is_demo { DEMO_ID } else { app::ID })
        .build();
    glib::set_application_name(app::NAME);
    app.connect_startup(|app| {
        load_style(include_str!("style.css"));
        #[cfg(target_os = "macos")]
        if std::env::var_os("TRIAL_FONTS").is_some() {
            load_style("* { font-family: Inter; }");
        }
        let quit = gio::ActionEntry::builder("quit")
            .activate(|app: &adw::Application, _, _| app.quit())
            .build();
        // A click on a notification comes here if the app was closed. The window has its own.
        let opens = ["open-event", "open-task"].map(|name| {
            gio::ActionEntry::builder(name)
                .parameter_type(Some(glib::VariantTy::STRING))
                .activate(|app: &adw::Application, _, _| app.activate())
                .build()
        });
        app.add_action_entries([quit]);
        app.add_action_entries(opens);
        for (action, keys) in window::KEYS {
            #[cfg(target_os = "macos")]
            let keys: Vec<String> = keys.iter().map(|k| k.replace("<Ctrl>", "<Meta>")).collect();
            #[cfg(target_os = "macos")]
            let keys = &keys.iter().map(String::as_str).collect::<Vec<_>>()[..];
            app.set_accels_for_action(action, keys);
        }
    });
    // Starting the app a second time comes here too, in the copy that already runs.
    app.connect_activate(move |app| match app.active_window() {
        Some(window) => window.present(),
        None => {
            match open_core(is_demo) {
                Ok(client) => MainWindow::open(app, client, !in_background),
                Err(problem) => window::open_problem(app, &format!("{} {problem}", app::NAME)),
            }
            #[cfg(target_os = "macos")]
            trial::watch(app);
        }
    });
    let mut arguments = vec!["silentsuite"];
    // The desktop starts it this way for a click on a notification, and then says what to open.
    if is_given(SERVICE) {
        arguments.push(SERVICE);
    }
    app.run_with_args(&arguments)
}

fn is_given(option: &str) -> bool {
    std::env::args().any(|argument| argument == option)
}

/// Gives what goes wrong after the name of the app.
fn open_core(is_demo: bool) -> Result<Arc<CoreClient>, &'static str> {
    const FAILED: &str = "Could Not Start";

    if is_demo {
        return CoreClient::fake(dates::today()).map_err(|_| FAILED);
    }
    let folder = glib::user_data_dir().join(app::ID);
    DirBuilder::new()
        .recursive(true)
        .mode(0o700)
        .create(&folder)
        .map_err(|_| FAILED)?;
    // Two cores in one folder could spend the same session. GTK already keeps to one copy of the
    // app for each desktop session; this is for a user who has two.
    let lock = File::create(folder.join("lock")).map_err(|_| FAILED)?;
    match lock.try_lock() {
        // Never closed: the lock lasts until the app ends, also after a crash.
        Ok(()) => std::mem::forget(lock),
        Err(TryLockError::WouldBlock) => return Err("Is Already Running"),
        Err(TryLockError::Error(_)) => return Err(FAILED),
    }
    let folder = folder.into_os_string().into_string().map_err(|_| FAILED)?;
    CoreClient::open(folder, Arc::new(secrets::Keyring)).map_err(|_| FAILED)
}

fn load_style(style: &str) -> gtk::CssProvider {
    let provider = gtk::CssProvider::new();
    provider.load_from_string(style);
    if let Some(display) = gdk::Display::default() {
        gtk::style_context_add_provider_for_display(
            &display,
            &provider,
            gtk::STYLE_PROVIDER_PRIORITY_APPLICATION,
        );
    }
    provider
}

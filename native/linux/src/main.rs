//! The SilentSuite app for Linux. It draws what the core returns and holds no data of its own.

mod agenda;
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
mod search;
mod secrets;
mod sign_in;
mod task_editor;
mod tasks;
mod week;
mod window;

use std::fs::{DirBuilder, File, TryLockError};
use std::os::unix::fs::DirBuilderExt;
use std::sync::Arc;

use adw::prelude::*;
use gtk::{gdk, gio, glib};
use silentsuite_core::CoreClient;

use window::MainWindow;

/// Also names the data folder and the entry in the keyring. Until the first release it ends in "Test",
/// so that a release never opens the data of a test build.
const APP_ID: &str = "io.silentsuite.SilentSuite.Test";
const DEMO_ID: &str = "io.silentsuite.SilentSuite.Demo";

fn main() -> glib::ExitCode {
    // A made-up account in memory, for the UI tests.
    let is_demo = std::env::args().any(|argument| argument == "--demo");
    let app = adw::Application::builder()
        .application_id(if is_demo { DEMO_ID } else { APP_ID })
        .build();
    app.connect_startup(|app| {
        load_style(include_str!("style.css"));
        let quit = gio::ActionEntry::builder("quit")
            .activate(|app: &adw::Application, _, _| app.quit())
            .build();
        app.add_action_entries([quit]);
        for (action, keys) in window::KEYS {
            app.set_accels_for_action(action, keys);
        }
    });
    // Starting the app a second time comes here too, in the copy that already runs.
    app.connect_activate(move |app| match app.active_window() {
        Some(window) => window.present(),
        None => match open_core(is_demo) {
            Ok(client) => MainWindow::open(app, client),
            Err(problem) => window::open_problem(app, problem),
        },
    });
    app.run_with_args(&["silentsuite"])
}

fn open_core(is_demo: bool) -> Result<Arc<CoreClient>, &'static str> {
    const FAILED: &str = "SilentSuite Could Not Start";

    if is_demo {
        return CoreClient::fake(dates::today()).map_err(|_| FAILED);
    }
    let folder = glib::user_data_dir().join(APP_ID);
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
        Err(TryLockError::WouldBlock) => return Err("SilentSuite Is Already Running"),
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

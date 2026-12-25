//! Only for the trial on macOS: says what GTK does there. Not for the product.

use std::ffi::c_void;
use std::path::Path;
use std::ptr::{null, null_mut};
use std::sync::OnceLock;
use std::time::Instant;

use adw::prelude::*;
use gtk::glib;

#[link(name = "CoreText", kind = "framework")]
extern "C" {
    fn CTFontManagerRegisterFontsForURL(
        url: *const c_void,
        scope: u32,
        error: *mut *const c_void,
    ) -> bool;
}

#[link(name = "CoreFoundation", kind = "framework")]
extern "C" {
    fn CFURLCreateFromFileSystemRepresentation(
        allocator: *const c_void,
        path: *const u8,
        length: isize,
        is_folder: u8,
    ) -> *const c_void;
}

static START: OnceLock<Instant> = OnceLock::new();

pub fn prepare() {
    START.get_or_init(Instant::now);
    // In an app bundle everything GTK reads is beside the program.
    if let Ok(program) = std::env::current_exe() {
        let contents = program.parent().and_then(Path::parent);
        if let Some(share) = contents.map(|folder| folder.join("Resources/share")) {
            if share.exists() {
                std::env::set_var("XDG_DATA_DIRS", &share);
                std::env::set_var("GSETTINGS_SCHEMA_DIR", share.join("glib-2.0/schemas"));
            }
        }
    }
    let fonts = std::env::var("TRIAL_FONTS").unwrap_or_default();
    for font in fonts.split(':').filter(|font| !font.is_empty()) {
        const THIS_PROCESS: u32 = 1;
        // SAFETY: the path outlives the call, and the URL is checked before it is used.
        let is_taken = unsafe {
            let url = CFURLCreateFromFileSystemRepresentation(
                null(),
                font.as_ptr(),
                font.len() as isize,
                0,
            );
            !url.is_null() && CTFontManagerRegisterFontsForURL(url, THIS_PROCESS, null_mut())
        };
        eprintln!("trial: font {font} taken {is_taken}");
    }
}

pub fn watch(app: &adw::Application) {
    let Some(window) = app.active_window() else {
        return eprintln!("trial: no window");
    };
    let start = *START.get_or_init(Instant::now);
    if std::env::var_os("TRIAL_TICK").is_some() {
        // Something else that wakes the loop, to see whether frames wait for that.
        let interval = std::time::Duration::from_millis(16);
        glib::timeout_add_local(interval, || glib::ControlFlow::Continue);
    }
    let style = adw::StyleManager::default();
    style.connect_dark_notify(|style| eprintln!("trial: dark {}", style.is_dark()));
    let count = std::cell::Cell::new(0);
    let times = std::cell::RefCell::new(Vec::new());
    window.add_tick_callback(move |window, _| {
        count.set(count.get() + 1);
        times.borrow_mut().push(start.elapsed().as_millis());
        if count.get() == 2 {
            eprintln!("trial: second frame after {} ms", start.elapsed().as_millis());
            let renderer = window.renderer().map(|renderer| renderer.type_());
            eprintln!("trial: renderer {renderer:?}, scale {}", window.scale_factor());
        }
        if count.get() < 60 {
            return glib::ControlFlow::Continue;
        }
        eprintln!("trial: frames at {:?} ms", times.borrow());
        glib::ControlFlow::Break
    });
}

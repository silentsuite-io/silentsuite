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
    window.add_tick_callback(move |window, clock| {
        if clock.frame_counter() < 2 {
            return glib::ControlFlow::Continue;
        }
        eprintln!("trial: second frame after {} ms", start.elapsed().as_millis());
        let renderer = window.renderer().map(|renderer| renderer.type_());
        eprintln!("trial: renderer {renderer:?}, scale {}", window.scale_factor());
        let families = window.pango_context().list_families();
        let inter: Vec<_> = families
            .iter()
            .filter(|family| family.name().contains("Inter"))
            .map(|family| family.name())
            .collect();
        eprintln!("trial: {} font families, Inter: {inter:?}", families.len());
        let settings = gtk::Settings::default();
        let font = settings.and_then(|settings| settings.gtk_font_name());
        eprintln!("trial: font of the system {font:?}");
        glib::ControlFlow::Break
    });
}

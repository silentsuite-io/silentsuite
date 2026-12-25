//! What the app looks like, which is the same as the web app: the font, the icons and the light and
//! dark styles. The user's choice of a theme is kept for this device.

use std::cell::{Cell, RefCell};
use std::ffi::{c_char, c_int, c_uint, c_void, CString};
use std::fs::File;
use std::io::Write;
#[cfg(unix)]
use std::os::fd::{FromRawFd, IntoRawFd};
use std::path::PathBuf;

use adw::prelude::*;
use gtk::{gdk, gio, glib};

use crate::reminders::store;

const FONT: &[u8] = include_bytes!("../fonts/InterVariable.ttf");
const ICONS: &[u8] = include_bytes!(concat!(env!("OUT_DIR"), "/icons.gresource"));
const LIGHT: &str = include_str!("../style/light.css");
const DARK: &str = include_str!("../style/dark.css");

const SETTINGS: &str = "window.ini";
const GROUP: &str = "Window";
const THEME: &str = "Theme";
const COLLAPSED: &str = "SidebarCollapsed";

#[derive(Clone, Copy, PartialEq, Eq)]
pub enum Theme {
    Light,
    Dark,
    System,
}

impl Theme {
    pub const ALL: [Self; 3] = [Self::Light, Self::Dark, Self::System];

    pub fn name(self) -> &'static str {
        match self {
            Self::Light => "light",
            Self::Dark => "dark",
            Self::System => "system",
        }
    }

    pub fn title(self) -> &'static str {
        match self {
            Self::Light => "Light",
            Self::Dark => "Dark",
            Self::System => "System",
        }
    }

    pub fn icon(self) -> &'static str {
        match self {
            Self::Light => "sun",
            Self::Dark => "moon",
            Self::System => "monitor",
        }
    }

    pub fn from_name(name: &str) -> Self {
        let named = Self::ALL.into_iter().find(|theme| theme.name() == name);
        named.unwrap_or(Self::System)
    }
}

/// What the user has chosen about the window.
pub struct Choices {
    path: PathBuf,
    theme: Cell<Theme>,
    /// Nothing until the user chooses. Until then it depends on how wide the window is.
    is_collapsed: Cell<Option<bool>>,
}

impl Choices {
    pub fn new(app: &adw::Application) -> Self {
        let id = app.application_id().expect("the app has an ID");
        let path = glib::user_config_dir().join(id).join(SETTINGS);
        let file = glib::KeyFile::new();
        // Without one, or without an entry in it, everything is as it was at first.
        let _ = file.load_from_file(&path, glib::KeyFileFlags::NONE);
        let theme = file.string(GROUP, THEME).unwrap_or_default();
        let this = Self {
            path,
            theme: Cell::new(Theme::from_name(&theme)),
            is_collapsed: Cell::new(file.boolean(GROUP, COLLAPSED).ok()),
        };
        this.show_theme();
        this
    }

    pub fn theme(&self) -> Theme {
        self.theme.get()
    }

    /// Gives whether it could be stored.
    pub fn set_theme(&self, theme: Theme) -> bool {
        self.theme.set(theme);
        self.show_theme();
        self.save()
    }

    fn show_theme(&self) {
        adw::StyleManager::default().set_color_scheme(match self.theme.get() {
            Theme::Light => adw::ColorScheme::ForceLight,
            Theme::Dark => adw::ColorScheme::ForceDark,
            Theme::System => adw::ColorScheme::Default,
        });
    }

    pub fn is_collapsed(&self) -> Option<bool> {
        self.is_collapsed.get()
    }

    pub fn set_collapsed(&self, is_collapsed: bool) -> bool {
        self.is_collapsed.set(Some(is_collapsed));
        self.save()
    }

    fn save(&self) -> bool {
        let file = glib::KeyFile::new();
        file.set_string(GROUP, THEME, self.theme.get().name());
        if let Some(is_collapsed) = self.is_collapsed.get() {
            file.set_boolean(GROUP, COLLAPSED, is_collapsed);
        }
        store(&file, &self.path)
    }
}

/// Before the first window.
pub fn load() {
    load_font();
    let resource = gio::Resource::from_data(&glib::Bytes::from_static(ICONS));
    gio::resources_register(&resource.expect("the build has made it"));
    if let Some(display) = gdk::Display::default() {
        gtk::IconTheme::for_display(&display).add_resource_path("/io/silentsuite/icons");
        // As in the web app, a scroll bar has a place of its own.
        gtk::Settings::for_display(&display).set_gtk_overlay_scrolling(false);
    }
    let style = load_style("");
    let show = move |manager: &adw::StyleManager| {
        style.load_from_string(if manager.is_dark() { DARK } else { LIGHT });
    };
    let manager = adw::StyleManager::default();
    show(&manager);
    manager.connect_dark_notify(show);
}

/// Only this app gets the font: it is not installed. GTK has no way to add one from memory in this
/// version, so it is read from a file without a name, which stays open for as long as the app runs.
/// Without it the text has the font of the system.
#[cfg(unix)]
fn load_font() {
    #[link(name = "fontconfig")]
    extern "C" {
        fn FcConfigAppFontAddFile(config: *mut c_void, file: *const c_char) -> c_int;
    }
    extern "C" {
        fn memfd_create(name: *const c_char, flags: c_uint) -> c_int;
    }
    const CLOSE_ON_EXEC: c_uint = 1;

    // SAFETY: the name is a C string.
    let number = unsafe { memfd_create(c"Inter".as_ptr(), CLOSE_ON_EXEC) };
    if number < 0 {
        return;
    }
    // SAFETY: it was opened just now and nothing else has it.
    let mut file = unsafe { File::from_raw_fd(number) };
    if file.write_all(FONT).is_err() {
        return;
    }
    let path = CString::new(format!("/proc/self/fd/{}", file.into_raw_fd()));
    let path = path.expect("it has no zero byte");
    // SAFETY: without a configuration it takes the current one, and it copies the path.
    unsafe { FcConfigAppFontAddFile(std::ptr::null_mut(), path.as_ptr()) };
}

/// Pango takes a file only, so the font is written to one first.
#[cfg(windows)]
fn load_font() {
    #[link(name = "pangocairo-1.0")]
    extern "C" {
        fn pango_cairo_font_map_get_default() -> *mut c_void;
    }
    #[link(name = "pango-1.0")]
    extern "C" {
        fn pango_font_map_add_font_file(
            map: *mut c_void,
            file: *const c_char,
            error: *mut *mut c_void,
        ) -> c_int;
    }
    let path = std::env::temp_dir().join(format!("silentsuite-inter-{}.ttf", std::process::id()));
    if File::create(&path).and_then(|mut file| file.write_all(FONT)).is_err() {
        return eprintln!("trial: the font could not be written");
    }
    let path = CString::new(path.to_string_lossy().as_bytes()).expect("it has no zero byte");
    // SAFETY: the map lives as long as the thread, the path is a C string, errors are not wanted.
    let is_taken = unsafe {
        let map = pango_cairo_font_map_get_default();
        pango_font_map_add_font_file(map, path.as_ptr(), std::ptr::null_mut())
    };
    eprintln!("trial: font taken {is_taken}");
}

/// The one loaded last wins.
pub fn load_style(style: &str) -> gtk::CssProvider {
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

/// The class that fills a widget with the colour of a list, `#RRGGBB`.
pub fn fill(color: &str) -> String {
    thread_local! {
        static FILLS: (gtk::CssProvider, RefCell<String>) = (load_style(""), RefCell::default());
    }
    let class = format!("fill-{}", color.trim_start_matches('#').to_lowercase());
    FILLS.with(|(provider, rules)| {
        let mut rules = rules.borrow_mut();
        let rule = format!(
            ".{class} {{ background-color: {color}; border-color: {color}; }}\n\
             .{class}.is-hidden {{ background-color: transparent; }}\n"
        );
        if !rules.contains(&rule) {
            rules.push_str(&rule);
            provider.load_from_string(&rules);
        }
    });
    class
}

/// One of the web app's icons, see `icons`. It says nothing to a screen reader.
pub fn icon(name: &str, size: i32) -> gtk::Image {
    gtk::Image::builder()
        .icon_name(format!("lucide-{name}-symbolic"))
        .pixel_size(size)
        .accessible_role(gtk::AccessibleRole::Presentation)
        .build()
}

/// Leaves the icon of a page without content as wide as it is, so that its background is a tile.
pub fn with_tile(page: adw::StatusPage) -> adw::StatusPage {
    let mut widget = page.first_child();
    while let Some(now) = widget {
        if now.has_css_class("icon") {
            now.set_halign(gtk::Align::Center);
            break;
        }
        widget = now.first_child();
    }
    page
}

/// Gives rows and dialogs the icons of the web app where libadwaita sets its own.
pub fn use_icons(widget: &impl IsA<gtk::Widget>) {
    let mut child = widget.first_child();
    while let Some(widget) = child {
        if let Some(image) = widget.downcast_ref::<gtk::Image>() {
            let name = match image.icon_name().as_deref() {
                Some("pan-down-symbolic") => Some("lucide-chevron-down-symbolic"),
                Some("window-close-symbolic") => Some("lucide-x-symbolic"),
                _ => None,
            };
            if name.is_some() {
                image.set_icon_name(name);
            }
        }
        use_icons(&widget);
        child = widget.next_sibling();
    }
}

/// Dialogs appear and go at once, as in the web app. Other things still move.
pub fn at_once(change: impl FnOnce()) {
    let settings = gtk::Settings::default();
    let moves = settings
        .as_ref()
        .is_some_and(|settings| settings.is_gtk_enable_animations());
    if let Some(settings) = &settings {
        settings.set_gtk_enable_animations(false);
    }
    change();
    if let Some(settings) = &settings {
        settings.set_gtk_enable_animations(moves);
    }
}

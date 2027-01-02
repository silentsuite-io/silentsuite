//! The search field above a list, and what stands in the place of a list without rows.

use std::cell::OnceCell;
use std::rc::Rc;

use gtk::accessible;
use gtk::prelude::*;

use crate::look::with_tile;

pub struct Search {
    pub entry: gtk::SearchEntry,
    pub empty: adw::StatusPage,
    nothing: &'static str,
    icon: &'static str,
    changed: Rc<OnceCell<Box<dyn Fn()>>>,
}

impl Search {
    /// `nothing` is the title when there is nothing to search.
    pub fn new(nothing: &'static str, icon: &'static str) -> Self {
        let entry = gtk::SearchEntry::builder()
            .placeholder_text("Search")
            .margin_top(6)
            .margin_bottom(6)
            .margin_start(12)
            .margin_end(12)
            .build();
        entry.update_property(&[accessible::Property::Label("Search")]);
        // GTK has no other way to choose it.
        if let Some(image) = entry.first_child().and_downcast::<gtk::Image>() {
            image.set_icon_name(Some("lucide-search-symbolic"));
        }
        entry.connect_stop_search(|entry| entry.set_text(""));
        let changed: Rc<OnceCell<Box<dyn Fn()>>> = Rc::default();
        let listener = changed.clone();
        entry.connect_search_changed(move |_| {
            if let Some(changed) = listener.get() {
                changed();
            }
        });
        Self {
            entry,
            empty: with_tile(adw::StatusPage::new()),
            nothing,
            icon,
            changed,
        }
    }

    pub fn connect_changed(&self, changed: impl Fn() + 'static) {
        assert!(self.changed.set(Box::new(changed)).is_ok());
    }

    /// As if the user had changed the text.
    pub fn tell(&self) {
        if let Some(changed) = self.changed.get() {
            changed();
        }
    }

    pub fn text(&self) -> String {
        self.entry.text().trim().to_owned()
    }

    pub fn draw_empty(&self) {
        let (title, icon) = if self.text().is_empty() {
            (self.nothing, self.icon)
        } else {
            ("No Results", "lucide-search-symbolic")
        };
        self.empty.set_title(title);
        self.empty.set_icon_name(Some(icon));
    }
}

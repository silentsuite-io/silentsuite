//! The labels of an event, and the one that is being typed.

use std::cell::{Cell, OnceCell, RefCell};
use std::rc::Rc;

use gtk::prelude::*;
use gtk::{accessible, glib, pango};
use silentsuite_core::label_style;

use crate::look::{fill, icon};
use crate::shell::icon_button;

/// What they have to share in a line.
const LINE_WIDTH: i32 = 206;

pub struct EventLabels {
    pub root: gtk::Box,
    chips: gtk::Box,
    entry: gtk::Entry,
    labels: RefCell<Vec<String>>,
    can_write: Cell<bool>,
    filling: Cell<bool>,
    changed: OnceCell<Box<dyn Fn(Vec<String>)>>,
}

impl EventLabels {
    pub fn new(entry: gtk::Entry) -> Rc<Self> {
        let this = Rc::new(Self {
            root: gtk::Box::new(gtk::Orientation::Vertical, 6),
            chips: gtk::Box::builder()
                .orientation(gtk::Orientation::Vertical)
                .spacing(6)
                .visible(false)
                .build(),
            entry,
            labels: RefCell::default(),
            can_write: Cell::new(true),
            filling: Cell::default(),
            changed: OnceCell::new(),
        });
        this.entry.set_hexpand(true);
        this.entry.set_width_chars(1);
        this.root.append(&this.chips);
        this.root.append(&this.entry);
        this.entry.connect_changed(glib::clone!(
            #[weak]
            this,
            move |entry| {
                if entry.text().contains(',') {
                    this.take_typed();
                }
                this.tell();
            }
        ));
        this.entry.connect_activate(glib::clone!(
            #[weak]
            this,
            move |_| this.take_typed()
        ));
        this
    }

    pub fn connect_changed(&self, changed: impl Fn(Vec<String>) + 'static) {
        assert!(self.changed.set(Box::new(changed)).is_ok());
    }

    fn tell(&self) {
        if let Some(changed) = self.changed.get().filter(|_| !self.filling.get()) {
            changed(self.all());
        }
    }

    /// Those that are saved.
    fn all(&self) -> Vec<String> {
        with_typed(&self.labels.borrow(), &self.entry.text())
    }

    /// The typed one joins the others.
    fn take_typed(self: &Rc<Self>) {
        let all = self.all();
        self.fill(all);
    }

    pub fn show(self: &Rc<Self>, labels: &[String], can_write: bool) {
        let could_write = self.can_write.replace(can_write);
        if self.all() != labels || could_write != can_write {
            self.fill(labels.to_vec());
        }
    }

    fn fill(self: &Rc<Self>, labels: Vec<String>) {
        self.filling.set(true);
        self.entry.set_text("");
        self.filling.set(false);
        self.entry.set_visible(self.can_write.get());
        self.labels.replace(labels);
        self.draw();
    }

    fn draw(self: &Rc<Self>) {
        while let Some(line) = self.chips.first_child() {
            self.chips.remove(&line);
        }
        let labels = self.labels.borrow();
        self.chips.set_visible(!labels.is_empty());
        let mut line: Option<gtk::Box> = None;
        let mut taken = 0;
        for label in labels.iter() {
            let chip = self.chip(label);
            let (_, width, ..) = chip.measure(gtk::Orientation::Horizontal, -1);
            let old = line.filter(|_| taken + 6 + width <= LINE_WIDTH);
            let now = old.unwrap_or_else(|| {
                let new = gtk::Box::builder().spacing(6).build();
                self.chips.append(&new);
                taken = 0;
                new
            });
            now.append(&chip);
            taken += width + 6;
            line = Some(now);
        }
    }

    fn chip(self: &Rc<Self>, label: &str) -> gtk::Box {
        let style = label_style(label.to_owned(), None);
        let ink = if style.foreground == "#ffffff" {
            "light-ink"
        } else {
            "dark-ink"
        };
        let chip = gtk::Box::builder()
            .spacing(4)
            .css_classes(["label-chip", ink, &fill(&style.background)])
            .build();
        chip.append(&icon("tag", 12));
        let name = gtk::Label::builder()
            .label(label)
            .ellipsize(pango::EllipsizeMode::End)
            .max_width_chars(18)
            .tooltip_text(label)
            .build();
        chip.append(&name);
        if self.can_write.get() {
            let what = format!("Remove label: {label}");
            let remove = icon_button("x", 12, &what, &["chip-button"]);
            let label = label.to_owned();
            remove.connect_clicked(glib::clone!(
                #[weak(rename_to = this)]
                self,
                move |_| {
                    this.labels.borrow_mut().retain(|other| *other != label);
                    this.draw();
                    this.entry.grab_focus();
                    this.tell();
                }
            ));
            chip.append(&remove);
        } else {
            chip.update_property(&[accessible::Property::Label(label)]);
        }
        chip
    }
}

/// A label is the same in capitals, as on the web.
fn with_typed(labels: &[String], typed: &str) -> Vec<String> {
    let key = |label: &str| label_style(label.to_owned(), None).key;
    let mut all = labels.to_vec();
    for label in typed.split(',').map(str::trim) {
        if !label.is_empty() && !all.iter().any(|other| key(other) == key(label)) {
            all.push(label.to_owned());
        }
    }
    all
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_label_is_there_once() {
        let labels = ["Work".to_owned()];
        assert_eq!(with_typed(&labels, " "), labels);
        assert_eq!(with_typed(&labels, "work"), labels);
        assert_eq!(with_typed(&labels, "Home, Trip,"), ["Work", "Home", "Trip"]);
    }
}

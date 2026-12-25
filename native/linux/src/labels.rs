//! The labels of a task or a contact, and the one that is being typed.

use std::cell::RefCell;
use std::rc::Rc;

use adw::prelude::*;
use gtk::{accessible, glib};

use crate::frame::Frame;
use crate::sign_in::name_entry;

pub struct Labels {
    pub group: adw::PreferencesGroup,
    frame: Rc<Frame>,
    entry: adw::EntryRow,
    labels: RefCell<Vec<(String, adw::ActionRow)>>,
}

impl Labels {
    pub fn new(frame: &Rc<Frame>) -> Rc<Self> {
        let this = Rc::new(Self {
            group: adw::PreferencesGroup::new(),
            frame: frame.clone(),
            entry: adw::EntryRow::builder().title("Add Label").build(),
            labels: RefCell::default(),
        });
        name_entry(&this.entry);
        this.group.add(&this.entry);
        this.entry.connect_changed(glib::clone!(
            #[weak]
            this,
            move |_| this.frame.changed()
        ));
        this.entry.connect_entry_activated(glib::clone!(
            #[weak]
            this,
            move |_| this.set(&this.all())
        ));
        this
    }

    /// Those that are saved.
    pub fn all(&self) -> Vec<String> {
        let labels = self.labels.borrow();
        let mut all: Vec<_> = labels.iter().map(|(label, _)| label.clone()).collect();
        let typed = self.entry.text();
        let typed = typed.trim();
        if !typed.is_empty() && !all.iter().any(|label| label == typed) {
            all.push(typed.to_owned());
        }
        all
    }

    pub fn set(self: &Rc<Self>, labels: &[String]) {
        for (_, row) in self.labels.take() {
            self.group.remove(&row);
        }
        for label in labels {
            let row = adw::ActionRow::builder()
                .use_markup(false)
                .title(label.as_str())
                .build();
            let remove = remove_button(&format!("Remove {label}"));
            remove.connect_clicked(glib::clone!(
                #[weak(rename_to = this)]
                self,
                #[weak]
                row,
                move |_| {
                    this.group.remove(&row);
                    this.labels.borrow_mut().retain(|(_, other)| *other != row);
                    this.frame.changed();
                }
            ));
            row.add_suffix(&remove);
            self.group.add(&row);
            self.labels.borrow_mut().push((label.clone(), row));
        }
        self.entry.set_text("");
    }
}

pub fn remove_button(name: &str) -> gtk::Button {
    let button = gtk::Button::builder()
        .icon_name("list-remove-symbolic")
        .tooltip_text(name)
        .valign(gtk::Align::Center)
        .css_classes(["flat"])
        .build();
    button.update_property(&[accessible::Property::Label(name)]);
    button
}

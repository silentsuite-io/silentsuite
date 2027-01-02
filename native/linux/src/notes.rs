//! A field for longer text.

use std::rc::Rc;

use adw::prelude::*;
use gtk::{accessible, glib};

use crate::frame::Frame;

pub struct Notes {
    pub group: adw::PreferencesGroup,
    view: gtk::TextView,
}

impl Notes {
    pub fn new(frame: &Rc<Frame>) -> Self {
        let view = text_view();
        let group = adw::PreferencesGroup::builder().title("Notes").build();
        group.add(&view);
        view.buffer().connect_changed(glib::clone!(
            #[weak]
            frame,
            move |_| frame.changed()
        ));
        Self { group, view }
    }

    pub fn set(&self, text: &str) {
        self.view.buffer().set_text(text);
    }

    pub fn text(&self) -> String {
        let buffer = self.view.buffer();
        let (start, end) = buffer.bounds();
        buffer.text(&start, &end, true).into()
    }
}

pub fn text_view() -> gtk::TextView {
    let view = gtk::TextView::builder()
        .wrap_mode(gtk::WrapMode::WordChar)
        .accepts_tab(false)
        .top_margin(12)
        .bottom_margin(12)
        .left_margin(12)
        .right_margin(12)
        .height_request(96)
        .css_classes(["card", "notes"])
        .build();
    view.update_property(&[accessible::Property::Label("Notes")]);
    view
}

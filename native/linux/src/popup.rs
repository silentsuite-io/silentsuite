//! Menus and hints that open at a widget, as the web app draws them.

use std::rc::Rc;

use gtk::prelude::*;
use gtk::{accessible, gdk, glib};

use crate::look::icon;

/// It lives until it is closed.
pub struct Menu {
    popover: gtk::Popover,
    items: gtk::Box,
    is_small: bool,
}

pub struct Item<'a> {
    pub icon: &'a str,
    pub title: &'a str,
    pub action: &'a str,
    pub target: Option<glib::Variant>,
    pub classes: &'a [&'a str],
}

impl Menu {
    /// A small one belongs to a row of the sidebar.
    pub fn new(name: &str, width: i32, is_small: bool) -> Self {
        let items = gtk::Box::builder()
            .orientation(gtk::Orientation::Vertical)
            // The line around it is not part of what is in it.
            .width_request(width - 2)
            .accessible_role(gtk::AccessibleRole::Menu)
            .build();
        items.update_property(&[accessible::Property::Label(name)]);
        let popover = gtk::Popover::builder()
            .has_arrow(false)
            .halign(gtk::Align::End)
            .position(gtk::PositionType::Bottom)
            .css_classes(["panel"])
            .child(&items)
            .build();
        popover.set_offset(0, 4);
        let keys = gtk::EventControllerKey::new();
        keys.set_propagation_phase(gtk::PropagationPhase::Capture);
        keys.connect_key_pressed(glib::clone!(
            #[weak]
            items,
            #[upgrade_or]
            glib::Propagation::Proceed,
            move |_, key, _, _| step(&items, key)
        ));
        popover.add_controller(keys);
        Self {
            popover,
            items,
            is_small,
        }
    }

    /// For as many items as the user has lists.
    pub fn scroll(&self) {
        self.popover.set_child(gtk::Widget::NONE);
        let scroller = gtk::ScrolledWindow::builder()
            .hscrollbar_policy(gtk::PolicyType::Never)
            .propagate_natural_height(true)
            .max_content_height(320)
            .child(&self.items)
            .build();
        self.popover.set_child(Some(&scroller));
    }

    pub fn add_text(&self, text: &str, class: &str) {
        let label = gtk::Label::builder()
            .label(text)
            .xalign(0.0)
            .wrap(self.is_small)
            .ellipsize(if self.is_small {
                gtk::pango::EllipsizeMode::None
            } else {
                gtk::pango::EllipsizeMode::End
            })
            .max_width_chars(1)
            .css_classes([class])
            .build();
        self.items.append(&label);
    }

    pub fn add(&self, item: Item) -> gtk::Button {
        let line = gtk::Box::builder().spacing(8).build();
        let size = if self.is_small { 14 } else { 16 };
        let image = icon(item.icon, size);
        image.set_css_classes(item.classes);
        line.append(&image);
        let title = gtk::Label::builder()
            .label(item.title)
            .xalign(0.0)
            .hexpand(true)
            .build();
        line.append(&title);
        let button = gtk::Button::builder()
            .child(&line)
            .css_classes(["menu-item"])
            .accessible_role(gtk::AccessibleRole::MenuItem)
            .build();
        button.update_property(&[accessible::Property::Label(item.title)]);
        for class in item.classes.iter().chain(self.is_small.then_some(&"small")) {
            button.add_css_class(class);
        }
        let (action, target) = (item.action.to_owned(), item.target);
        let popover = self.popover.downgrade();
        button.connect_clicked(move |_| {
            let Some(popover) = popover.upgrade() else {
                return;
            };
            let place = popover.parent();
            popover.popdown();
            if let Some(place) = place {
                // It fails only for an action that is off.
                let _ = place.activate_action(&action, target.as_ref());
            }
        });
        self.items.append(&button);
        button
    }

    /// `opener` has the focus again afterwards, and `place` is what the menu opens under.
    pub fn open(self, place: &impl IsA<gtk::Widget>, opener: &gtk::Button) {
        let place = place.upcast_ref::<gtk::Widget>();
        self.popover.set_parent(place);
        opener.update_state(&[accessible::State::Expanded(Some(true))]);
        place.add_css_class("has-menu");
        self.popover.connect_closed(glib::clone!(
            #[weak]
            place,
            #[weak]
            opener,
            move |popover| {
                opener.update_state(&[accessible::State::Expanded(Some(false))]);
                place.remove_css_class("has-menu");
                opener.grab_focus();
                let popover = popover.clone();
                glib::idle_add_local_once(move || popover.unparent());
            }
        ));
        self.popover.popup();
    }
}

/// The arrow keys go round.
fn step(items: &gtk::Box, key: gdk::Key) -> glib::Propagation {
    let mut buttons = Vec::new();
    let mut child = items.first_child();
    while let Some(widget) = child {
        child = widget.next_sibling();
        if widget.is::<gtk::Button>() && widget.is_sensitive() {
            buttons.push(widget);
        }
    }
    let last = buttons.len().saturating_sub(1);
    let now = buttons.iter().position(|button| button.has_focus());
    let next = match (key, now) {
        (gdk::Key::Down, Some(now)) if now < last => now + 1,
        (gdk::Key::Down | gdk::Key::Home, _) => 0,
        (gdk::Key::Up, Some(now)) if now > 0 => now - 1,
        (gdk::Key::Up | gdk::Key::End, _) => last,
        _ => return glib::Propagation::Proceed,
    };
    if let Some(button) = buttons.get(next) {
        button.grab_focus();
    }
    glib::Propagation::Stop
}

/// Shows a text beside a widget while the pointer or the focus of the keyboard is on it. Without a
/// text there is none.
pub fn add_hint(
    widget: &impl IsA<gtk::Widget>,
    position: gtk::PositionType,
    class: &str,
    text: impl Fn() -> Option<String> + 'static,
) {
    let label = gtk::Label::new(None);
    let popover = gtk::Popover::builder()
        .autohide(false)
        .has_arrow(false)
        .position(position)
        .css_classes(["hint", class])
        .child(&label)
        .build();
    popover.set_can_target(false);
    if position == gtk::PositionType::Right {
        popover.set_offset(8, 0);
    } else {
        // The arrow of GTK is three times as large. In the web app the dot to the left counts as well.
        let content = gtk::Box::new(gtk::Orientation::Vertical, 0);
        let arrow = gtk::Box::builder()
            .halign(gtk::Align::Center)
            .css_classes(["hint-arrow"])
            .build();
        popover.set_child(gtk::Widget::NONE);
        content.append(&arrow);
        content.append(&label);
        popover.set_child(Some(&content));
        popover.set_offset(-7, 5);
    }
    popover.set_parent(widget);
    widget.connect_destroy(glib::clone!(
        #[weak]
        popover,
        move |_| popover.unparent()
    ));
    let show = Rc::new(glib::clone!(
        #[weak]
        popover,
        move || {
            if let Some(text) = text() {
                label.set_label(&text);
                popover.popup();
            }
        }
    ));
    let pointer = gtk::EventControllerMotion::new();
    let shown = show.clone();
    pointer.connect_enter(move |_, _, _| shown());
    pointer.connect_leave(glib::clone!(
        #[weak]
        popover,
        move |_| popover.popdown()
    ));
    widget.add_controller(pointer);
    widget.connect_has_focus_notify(move |widget| {
        let by_key = widget.root().and_downcast::<gtk::Window>();
        if widget.has_focus() && by_key.is_some_and(|window| window.gets_focus_visible()) {
            show();
        } else {
            popover.popdown();
        }
    });
}

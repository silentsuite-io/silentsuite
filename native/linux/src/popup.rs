//! Menus and hints that open at a widget, as the web app draws them.

use std::cell::{Cell, RefCell};
use std::rc::Rc;
use std::time::Duration;

use gtk::prelude::*;
use gtk::{accessible, gdk, glib, pango};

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

/// How long the pointer rests before the text shows, as in the web app.
const HINT_DELAY: Duration = Duration::from_millis(400);

thread_local! {
    static KEY_MOVES_FOCUS: Cell<bool> = const { Cell::new(false) };
}

/// Remembers whether the last thing pressed in the window was a key that moves the focus. Only then
/// a button that gets it shows its hint, and not when a menu or a dialog gives the focus back.
pub fn watch_focus_keys(window: &impl IsA<gtk::Widget>) {
    let keys = gtk::EventControllerKey::builder()
        .propagation_phase(gtk::PropagationPhase::Capture)
        .build();
    keys.connect_key_pressed(|_, key, _, _| {
        KEY_MOVES_FOCUS.set(matches!(
            key,
            gdk::Key::Tab
                | gdk::Key::ISO_Left_Tab
                | gdk::Key::Up
                | gdk::Key::Down
                | gdk::Key::Left
                | gdk::Key::Right
                | gdk::Key::Home
                | gdk::Key::End
        ));
        glib::Propagation::Proceed
    });
    window.add_controller(keys);
    let press = gtk::GestureClick::builder()
        .button(0)
        .propagation_phase(gtk::PropagationPhase::Capture)
        .build();
    press.connect_pressed(|_, _, _, _| KEY_MOVES_FOCUS.set(false));
    window.add_controller(press);
}

/// Names a button that shows only a symbol, for the eye as well as for a screen reader.
pub fn name_symbol(button: &impl IsA<gtk::Widget>, name: &str) {
    let button = button.upcast_ref::<gtk::Widget>();
    button.update_property(&[accessible::Property::Label(name)]);
    let name = name.to_owned();
    add_hint(button, move || Some(name.clone()));
}

/// Shows a text beside a widget while the pointer rests on it or the keyboard has moved the focus
/// to it, until a key or a button is pressed. Without a text there is none.
pub fn add_hint(widget: &impl IsA<gtk::Widget>, text: impl Fn() -> Option<String> + 'static) {
    add_hint_at(widget, gtk::PositionType::Bottom, text);
}

pub fn add_hint_at(
    widget: &impl IsA<gtk::Widget>,
    position: gtk::PositionType,
    text: impl Fn() -> Option<String> + 'static,
) {
    let widget = widget.upcast_ref::<gtk::Widget>();
    let waiting: Rc<Cell<Option<glib::SourceId>>> = Rc::default();
    let shown: Rc<RefCell<Option<gtk::Popover>>> = Rc::default();
    let hide = glib::clone!(
        #[strong]
        waiting,
        #[strong]
        shown,
        move || {
            if let Some(timer) = waiting.take() {
                timer.remove();
            }
            if let Some(popover) = shown.take() {
                popover.unparent();
            }
        }
    );
    let show = Rc::new(glib::clone!(
        #[weak]
        widget,
        #[strong]
        hide,
        move || {
            hide();
            let Some(text) = text().filter(|_| widget.is_mapped()) else {
                return;
            };
            let popover = hint(&text, position);
            popover.set_parent(&widget);
            popover.popup();
            let_clicks_through(&popover);
            shown.replace(Some(popover));
        }
    ));

    let pointer = gtk::EventControllerMotion::new();
    pointer.connect_enter(glib::clone!(
        #[strong]
        show,
        #[strong]
        hide,
        move |pointer, _, _| {
            let source = pointer.current_event_device().map(|device| device.source());
            if source == Some(gdk::InputSource::Touchscreen) {
                return;
            }
            hide();
            let timer = glib::timeout_add_local_once(
                HINT_DELAY,
                glib::clone!(
                    #[strong]
                    show,
                    #[strong]
                    waiting,
                    move || {
                        waiting.set(None);
                        show();
                    }
                ),
            );
            waiting.set(Some(timer));
        }
    ));
    let left = hide.clone();
    pointer.connect_leave(move |_| left());
    widget.add_controller(pointer);
    let press = gtk::GestureClick::builder()
        .button(0)
        .propagation_phase(gtk::PropagationPhase::Capture)
        .build();
    let pressed = hide.clone();
    press.connect_pressed(move |_, _, _, _| pressed());
    widget.add_controller(press);
    let keys = gtk::EventControllerKey::builder()
        .propagation_phase(gtk::PropagationPhase::Capture)
        .build();
    let pressed = hide.clone();
    keys.connect_key_pressed(move |_, _, _, _| {
        pressed();
        glib::Propagation::Proceed
    });
    widget.add_controller(keys);
    // Before the widget goes, so that nothing is left in it.
    let gone = hide.clone();
    widget.connect_unmap(move |_| gone());
    widget.connect_has_focus_notify(move |widget| {
        if widget.has_focus() && KEY_MOVES_FOCUS.get() {
            show();
        } else {
            hide();
        }
    });
}

/// The popover has a window of its own, over other buttons. `can_target` is not enough there, and GTK
/// sets the region anew with each layout.
fn let_clicks_through(popover: &gtk::Popover) {
    let Some(surface) = popover.surface() else {
        return;
    };
    let nowhere = gdk::cairo::Region::create();
    surface.set_input_region(Some(&nowhere));
    surface.connect_layout(move |surface, _, _| surface.set_input_region(Some(&nowhere)));
}

fn hint(text: &str, position: gtk::PositionType) -> gtk::Popover {
    let label = gtk::Label::builder()
        .label(text)
        .wrap(true)
        .wrap_mode(pango::WrapMode::WordChar)
        .max_width_chars(40)
        // The widget has this name already.
        .accessible_role(gtk::AccessibleRole::Presentation)
        .build();
    let popover = gtk::Popover::builder()
        .autohide(false)
        .has_arrow(false)
        .can_target(false)
        .position(position)
        .css_classes(["hint"])
        .child(&label)
        .build();
    if position == gtk::PositionType::Right {
        popover.set_offset(6, 0);
    } else {
        popover.set_offset(0, 6);
    }
    popover
}

#[cfg(test)]
mod tests {
    use std::fs;

    #[test]
    fn a_button_with_only_a_symbol_has_a_hint() {
        for file in fs::read_dir(concat!(env!("CARGO_MANIFEST_DIR"), "/src")).unwrap() {
            let path = file.unwrap().path();
            let source = fs::read_to_string(&path).unwrap();
            for made in source.split("Button::builder()").skip(1) {
                let (made, after) = made.split_once(".build()").unwrap();
                let after: String = after.lines().take(7).collect();
                let is_symbol = made.contains(".icon_name(") || made.contains(".child(&icon(");
                let has_hint = after.contains("name_symbol(") || after.contains("add_hint(");
                assert!(!is_symbol || has_hint, "{}: {made}", path.display());
            }
        }
    }
}

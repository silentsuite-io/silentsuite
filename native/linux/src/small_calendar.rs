//! The month in the sidebar. A day in it opens the calendar there.

use std::cell::Cell;
use std::rc::Rc;

use gtk::prelude::*;
use gtk::{accessible, gdk, glib};
use silentsuite_core::CivilDate;

use crate::dates::{add_days, text};
use crate::event::day_target;
use crate::look::{fill, icon};

const WEEKDAYS: [&str; 7] = ["Mo", "Tu", "We", "Th", "Fr", "Sa", "Su"];
const MOST_DOTS: usize = 4;

pub struct SmallCalendar {
    pub root: gtk::Box,
    month: gtk::Label,
    weekdays: Vec<gtk::Label>,
    days: Vec<Day>,
    /// The day that has the only Tab stop.
    selected: Cell<Option<CivilDate>>,
}

struct Day {
    button: gtk::Button,
    label: gtk::Label,
    dots: gtk::Box,
}

impl SmallCalendar {
    pub fn new() -> Rc<Self> {
        let row = || gtk::Box::builder().homogeneous(true).build();
        let head = gtk::Box::builder().margin_bottom(8).build();
        let month = gtk::Label::builder()
            .xalign(0.0)
            .hexpand(true)
            .margin_start(4)
            .css_classes(["month"])
            .build();
        head.append(&month);
        for (name, image, steps, margin) in [
            ("Previous month", "chevron-left", -1, 2),
            ("Next month", "chevron-right", 1, 4),
        ] {
            let button = gtk::Button::builder()
                .child(&icon(image, 14))
                .margin_end(margin)
                .css_classes(["tiny-button"])
                .action_name("win.step-month")
                .action_target(&steps.to_variant())
                .build();
            button.update_property(&[accessible::Property::Label(name)]);
            head.append(&button);
        }
        let names = row();
        names.set_margin_bottom(4);
        let weekdays: Vec<_> = WEEKDAYS
            .iter()
            .map(|_| {
                let label = gtk::Label::builder().css_classes(["weekday"]).build();
                names.append(&label);
                label
            })
            .collect();
        let grid = gtk::Box::new(gtk::Orientation::Vertical, 0);
        let mut days = Vec::new();
        for _ in 0..6 {
            let week = row();
            for _ in 0..7 {
                let day = Day::new();
                week.append(&day.button);
                days.push(day);
            }
            grid.append(&week);
        }
        let root = gtk::Box::builder()
            .orientation(gtk::Orientation::Vertical)
            .css_classes(["small-calendar"])
            .build();
        for part in [&head, &names, &grid] {
            root.append(part);
        }
        let this = Rc::new(Self {
            root,
            month,
            weekdays,
            days,
            selected: Cell::default(),
        });
        let keys = gtk::EventControllerKey::new();
        keys.set_propagation_phase(gtk::PropagationPhase::Capture);
        keys.connect_key_pressed(glib::clone!(
            #[weak]
            this,
            #[upgrade_or]
            glib::Propagation::Proceed,
            move |_, key, _, state| {
                let steps = match key {
                    // With Alt they are the keys of the calendar itself.
                    _ if state.contains(gdk::ModifierType::ALT_MASK) => None,
                    gdk::Key::Left => Some(-1),
                    gdk::Key::Right => Some(1),
                    gdk::Key::Up => Some(-7),
                    gdk::Key::Down => Some(7),
                    _ => None,
                };
                let Some(steps) = steps else {
                    return glib::Propagation::Proceed;
                };
                this.step(steps);
                glib::Propagation::Stop
            }
        ));
        grid.add_controller(keys);
        this
    }

    /// Goes to another day without opening it. It stops at the ends.
    fn step(&self, steps: i32) {
        let now = self.days.iter().position(|day| day.button.has_focus());
        let next = now.and_then(|now| now.checked_add_signed(steps as isize));
        if let Some(next) = next.filter(|next| *next < self.days.len()) {
            self.focus(next);
        }
    }

    fn focus(&self, number: usize) {
        self.days[number].button.set_focusable(true);
        self.days[number].button.grab_focus();
        self.leave_one_stop(number);
    }

    fn leave_one_stop(&self, number: usize) {
        for (other, day) in self.days.iter().enumerate() {
            day.button.set_focusable(other == number);
        }
    }

    /// `first` is the first of the 42 days, and `colors` gives those of the lists with events then.
    pub fn draw(
        &self,
        first: CivilDate,
        selected: CivilDate,
        today: CivilDate,
        colors: impl Fn(CivilDate) -> Vec<String>,
    ) {
        self.month.set_label(&text(selected, "%OB %Y"));
        for (number, label) in self.weekdays.iter().enumerate() {
            let day = crate::dates::weekday(add_days(first, number as i32));
            label.set_label(WEEKDAYS[day as usize - 1]);
        }
        let mut stop = 0;
        for (number, day) in self.days.iter().enumerate() {
            let date = add_days(first, number as i32);
            if date == selected {
                stop = number;
            }
            day.draw(date, selected, today, &colors(date));
        }
        if self.selected.replace(Some(selected)) != Some(selected) {
            if self.days.iter().any(|day| day.button.has_focus()) {
                self.focus(stop);
            } else {
                self.leave_one_stop(stop);
            }
        }
    }
}

impl Day {
    fn new() -> Self {
        let label = gtk::Label::new(None);
        let dots = gtk::Box::builder()
            .spacing(2)
            .halign(gtk::Align::Center)
            .valign(gtk::Align::End)
            .margin_bottom(2)
            .build();
        let both = gtk::Overlay::builder().child(&label).build();
        both.add_overlay(&dots);
        let button = gtk::Button::builder()
            .child(&both)
            .css_classes(["small-day"])
            .build();
        // The first `draw` says which.
        button.set_focusable(false);
        Self {
            button,
            label,
            dots,
        }
    }

    fn draw(&self, date: CivilDate, selected: CivilDate, today: CivilDate, colors: &[String]) {
        self.label.set_label(&date.day.to_string());
        self.button
            .set_action_target_value(Some(&day_target(date)));
        self.button.set_action_name(Some("win.show-day"));
        self.button
            .update_property(&[accessible::Property::Label(&text(date, "%A, %B %-d, %Y"))]);
        let looks = [
            ("other-month", date.month != selected.month),
            ("selected", date == selected),
            ("today", date == today),
        ];
        for (class, has_it) in looks {
            if has_it {
                self.button.add_css_class(class);
            } else {
                self.button.remove_css_class(class);
            }
        }
        while let Some(dot) = self.dots.first_child() {
            self.dots.remove(&dot);
        }
        for color in colors.iter().take(MOST_DOTS) {
            let dot = gtk::Box::builder()
                .css_classes(["small-dot", &*fill(color)])
                .build();
            self.dots.append(&dot);
        }
    }
}

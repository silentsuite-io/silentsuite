//! A row of the editor with a day and a clock time.

use std::cell::{Cell, RefCell};
use std::rc::Rc;

use adw::prelude::*;
use gtk::{accessible, glib};

use crate::dates::{civil, clock, text, time_text, utc, DAY};

type Changed = Box<dyn Fn(i64)>;

pub struct MomentRow {
    pub row: adw::ActionRow,
    day: gtk::MenuButton,
    calendar: gtk::Calendar,
    time: gtk::MenuButton,
    hour: gtk::SpinButton,
    minute: gtk::SpinButton,
    /// See `dates::seconds`.
    value: Cell<i64>,
    changed: RefCell<Option<Changed>>,
}

impl MomentRow {
    pub fn new(title: &str) -> Rc<Self> {
        let calendar = gtk::Calendar::new();
        let hour = spin(23, "Hour");
        let minute = spin(59, "Minute");
        let clock_face = gtk::Box::builder().spacing(6).build();
        clock_face.append(&hour);
        clock_face.append(&gtk::Label::new(Some(":")));
        clock_face.append(&minute);
        let this = Rc::new(Self {
            row: adw::ActionRow::builder().title(title).build(),
            day: menu_button(&calendar),
            calendar,
            time: menu_button(&clock_face),
            hour,
            minute,
            value: Cell::default(),
            changed: RefCell::default(),
        });
        this.row.add_suffix(&this.day);
        this.row.add_suffix(&this.time);
        this.calendar.connect_day_selected(glib::clone!(
            #[weak]
            this,
            move |calendar| {
                let day = utc(civil(&calendar.date())).to_unix();
                this.pick(day + this.value.get().rem_euclid(DAY));
            }
        ));
        for (spin, unit, size) in [(&this.hour, 3600, 24), (&this.minute, 60, 60)] {
            spin.connect_value_changed(glib::clone!(
                #[weak]
                this,
                move |spin| {
                    let value = this.value.get();
                    let old = value.div_euclid(unit).rem_euclid(size);
                    this.pick(value + (i64::from(spin.value_as_int()) - old) * unit);
                }
            ));
        }
        this
    }

    pub fn connect_changed(&self, changed: impl Fn(i64) + 'static) {
        self.changed.replace(Some(Box::new(changed)));
    }

    /// Does not call the function for changes.
    pub fn set(&self, value: i64) {
        // First, so that the handlers above find nothing different.
        self.value.set(value);
        let now = clock(value);
        self.calendar.select_day(&utc(now.date));
        self.hour.set_value(f64::from(now.hour));
        self.minute.set_value(f64::from(now.minute));
        let title = self.row.title();
        let show = |button: &gtk::MenuButton, text: &str| {
            button.set_label(text);
            button.update_property(&[accessible::Property::Label(&format!("{title}, {text}"))]);
        };
        show(&self.day, &text(now.date, "%-d %b %Y"));
        show(&self.time, &time_text(now.hour, now.minute));
    }

    pub fn set_has_time(&self, has_time: bool) {
        self.time.set_visible(has_time);
    }

    fn pick(&self, value: i64) {
        if value != self.value.get() {
            self.set(value);
            if let Some(changed) = &*self.changed.borrow() {
                changed(value);
            }
        }
    }
}

fn menu_button(content: &impl IsA<gtk::Widget>) -> gtk::MenuButton {
    gtk::MenuButton::builder()
        .popover(&gtk::Popover::builder().child(content).build())
        .valign(gtk::Align::Center)
        .css_classes(["flat", "numeric"])
        .build()
}

fn spin(max: i32, name: &str) -> gtk::SpinButton {
    let spin = gtk::SpinButton::with_range(0.0, f64::from(max), 1.0);
    spin.set_orientation(gtk::Orientation::Vertical);
    spin.set_wrap(true);
    spin.set_numeric(true);
    spin.set_width_chars(2);
    spin.connect_output(|spin| {
        spin.set_text(&format!("{:02}", spin.value_as_int()));
        glib::Propagation::Stop
    });
    spin.update_property(&[accessible::Property::Label(name)]);
    spin
}

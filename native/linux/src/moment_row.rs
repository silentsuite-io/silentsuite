//! A row of the editor with a day and a clock time, and one with a day that need not be set.

use std::cell::{Cell, RefCell};
use std::rc::Rc;

use adw::prelude::*;
use gtk::{accessible, glib};

use silentsuite_core::CivilDate;

use crate::dates::{civil, clock, text, time_text, today, utc, DAY};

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
    has_year: Cell<bool>,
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
            has_year: Cell::new(true),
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
            name_menu_button(button, &format!("{title}, {text}"));
        };
        let format = if self.has_year.get() {
            "%-d %b %Y"
        } else {
            "%-d %B"
        };
        show(&self.day, &text(now.date, format));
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

/// The user can turn it off, and then there is no day.
pub struct DayRow {
    moment: Rc<MomentRow>,
    switch: gtk::Switch,
    /// A text in place of the day, which can only be removed.
    words: RefCell<Option<String>>,
}

impl DayRow {
    pub fn new(title: &str) -> Rc<Self> {
        let this = Rc::new(Self {
            moment: MomentRow::new(title),
            switch: gtk::Switch::builder().valign(gtk::Align::Center).build(),
            words: RefCell::default(),
        });
        let row = this.row();
        row.set_use_markup(false);
        row.add_suffix(&this.switch);
        row.set_activatable_widget(Some(&this.switch));
        this.switch
            .update_property(&[accessible::Property::Label(title)]);
        this.moment.set_has_time(false);
        this.set(None);
        this
    }

    pub fn row(&self) -> &adw::ActionRow {
        &self.moment.row
    }

    pub fn connect_changed(self: &Rc<Self>, changed: impl Fn() + 'static) {
        let changed = Rc::new(changed);
        let picked = changed.clone();
        self.moment.connect_changed(move |_| picked());
        self.switch.connect_active_notify(glib::clone!(
            #[weak(rename_to = this)]
            self,
            move |switch| {
                if !switch.is_active() {
                    this.words.take();
                }
                this.show();
                changed();
            }
        ));
    }

    pub fn set(&self, day: Option<CivilDate>) {
        self.words.take();
        self.moment.set(utc(day.unwrap_or_else(today)).to_unix());
        self.switch.set_active(day.is_some());
        self.show();
    }

    pub fn set_words(&self, words: &str) {
        self.switch.set_active(true);
        self.words.replace(Some(words.to_owned()));
        self.show();
    }

    pub fn set_has_year(&self, has_year: bool) {
        self.moment.has_year.set(has_year);
        self.moment.set(self.moment.value.get());
    }

    pub fn is_set(&self) -> bool {
        self.switch.is_active()
    }

    pub fn words(&self) -> Option<String> {
        self.words.borrow().clone()
    }

    pub fn day(&self) -> Option<CivilDate> {
        self.is_set().then(|| clock(self.moment.value.get()).date)
    }

    fn show(&self) {
        let words = self.words.borrow();
        self.moment
            .day
            .set_visible(self.is_set() && words.is_none());
        self.row().set_subtitle(words.as_deref().unwrap_or(""));
    }
}

/// Screen readers say the name of what has the focus, which is a button inside of it.
pub fn name_menu_button(button: &gtk::MenuButton, name: &str) {
    button.update_property(&[accessible::Property::Label(name)]);
    if let Some(inner) = button.first_child() {
        inner.update_property(&[accessible::Property::Label(name)]);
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

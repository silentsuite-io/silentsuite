//! The reminders of an event.

use std::cell::{Cell, OnceCell, RefCell};
use std::rc::Rc;

use gtk::glib;
use gtk::prelude::*;
use silentsuite_core::ReminderRow;

use crate::dates::{parse_time, time_text, twelve_hours};
use crate::event_fields::{choice, small_entry};
use crate::shell::icon_button;

const PRESETS: [i32; 6] = [0, 5, 15, 30, 60, 1440];
const PRESET_TEXTS: [&str; 7] = [
    "At start",
    "5 minutes before",
    "15 minutes before",
    "30 minutes before",
    "1 hour before",
    "1 day before",
    "Custom…",
];
const DAY_MINUTES: i32 = 1440;
const MOST_MINUTES: i32 = 525_600;
/// As many as the core takes.
const MOST: usize = 16;

pub struct EventReminders {
    pub root: gtk::Box,
    pub add: gtk::Button,
    lines: gtk::Box,
    none: gtk::Label,
    problem: gtk::Label,
    rows: RefCell<Vec<Row>>,
    all_day: Cell<bool>,
    can_write: Cell<bool>,
    changed: OnceCell<Box<dyn Fn(Vec<ReminderRow>)>>,
}

struct Row {
    value: ReminderRow,
    /// The user types the number of minutes.
    is_custom: bool,
    /// What was typed for it cannot be read.
    is_wrong: bool,
}

impl EventReminders {
    pub fn new() -> Rc<Self> {
        let text = |text: &str, classes: &[&str]| {
            gtk::Label::builder()
                .label(text)
                .xalign(0.0)
                .wrap(true)
                .css_classes(classes.to_vec())
                .build()
        };
        let this = Rc::new(Self {
            root: gtk::Box::new(gtk::Orientation::Vertical, 12),
            add: gtk::Button::builder()
                .label("+ Add")
                .valign(gtk::Align::Center)
                .css_classes(["sheet-add"])
                .build(),
            lines: gtk::Box::new(gtk::Orientation::Vertical, 12),
            none: text("No reminders", &["sheet-box", "empty", "sheet-hint"]),
            problem: text("", &["sheet-problem"]),
            rows: RefCell::default(),
            all_day: Cell::default(),
            can_write: Cell::new(true),
            changed: OnceCell::new(),
        });
        let name = gtk::accessible::Property::Label("Add reminder");
        // Otherwise it would be read as its label.
        this.add.reset_relation(gtk::AccessibleRelation::LabelledBy);
        this.add.update_property(&[name]);
        this.problem.set_accessible_role(gtk::AccessibleRole::Alert);
        this.root.append(&this.none);
        this.root.append(&this.lines);
        this.root.append(&this.problem);
        this.add.connect_clicked(glib::clone!(
            #[weak]
            this,
            move |_| this.add_one()
        ));
        this.draw();
        this
    }

    pub fn connect_changed(&self, changed: impl Fn(Vec<ReminderRow>) + 'static) {
        assert!(self.changed.set(Box::new(changed)).is_ok());
    }

    /// Whether one of them has a text that cannot be read.
    pub fn is_wrong(&self) -> bool {
        self.rows.borrow().iter().any(|row| row.is_wrong)
    }

    fn values(&self) -> Vec<ReminderRow> {
        let rows = self.rows.borrow();
        rows.iter().map(|row| row.value.clone()).collect()
    }

    pub fn show(self: &Rc<Self>, values: &[ReminderRow], all_day: bool, can_write: bool) {
        let is_same = self.values() == values
            && self.all_day.get() == all_day
            && self.can_write.get() == can_write;
        if is_same {
            return;
        }
        self.all_day.set(all_day);
        self.can_write.set(can_write);
        let rows = values.iter().cloned().map(Row::new);
        self.rows.replace(rows.collect());
        self.draw();
    }

    fn add_one(self: &Rc<Self>) {
        // Nine in the morning of an event that lasts all day.
        let minutes = if self.all_day.get() { -540 } else { 15 };
        self.rows.borrow_mut().push(Row::new(ReminderRow {
            stored_row: None,
            minutes: Some(minutes),
        }));
        self.draw();
        if let Some(line) = self.lines.last_child() {
            line.child_focus(gtk::DirectionType::TabForward);
        }
        self.tell();
    }

    fn remove(self: &Rc<Self>, index: usize) {
        self.rows.borrow_mut().remove(index);
        self.draw();
        self.add.grab_focus();
        self.tell();
    }

    /// Nothing for a text that cannot be read. The last number stays until it can be.
    fn set(&self, index: usize, minutes: Option<i32>, is_custom: bool) {
        if let Some(row) = self.rows.borrow_mut().get_mut(index) {
            row.is_wrong = minutes.is_none();
            row.is_custom = is_custom;
            row.value.minutes = minutes.or(row.value.minutes);
        }
        self.show_problem();
        self.tell();
    }

    fn tell(&self) {
        if let Some(changed) = self.changed.get() {
            changed(self.values());
        }
    }

    fn show_problem(&self) {
        let text = if self.all_day.get() {
            format!("Use {} format", time_text(9, 0))
        } else {
            format!("Enter whole minutes from 0 to {MOST_MINUTES}.")
        };
        self.problem.set_label(&text);
        self.problem.set_visible(self.is_wrong());
    }

    fn draw(self: &Rc<Self>) {
        while let Some(line) = self.lines.first_child() {
            self.lines.remove(&line);
        }
        // The new fields show the last number that could be read.
        for row in &mut *self.rows.borrow_mut() {
            row.is_wrong = false;
        }
        let rows = self.rows.borrow();
        for (index, row) in rows.iter().enumerate() {
            self.lines.append(&self.line(index, row));
        }
        self.none.set_visible(rows.is_empty());
        self.lines.set_visible(!rows.is_empty());
        self.add.set_visible(self.can_write.get());
        self.add.set_sensitive(rows.len() < MOST);
        drop(rows);
        self.show_problem();
    }

    fn line(self: &Rc<Self>, index: usize, row: &Row) -> gtk::Box {
        let line = gtk::Box::builder()
            .spacing(8)
            .css_classes(["sheet-box", "reminder"])
            .build();
        let Some(minutes) = row.value.minutes else {
            let text = "Imported reminder kept unchanged. Edit it in its original calendar app.";
            let text = gtk::Label::builder().label(text).xalign(0.0).wrap(true);
            line.append(&text.css_classes(["sheet-hint"]).build());
            return line;
        };
        let number = index + 1;
        let kind = choice(&format!("Reminder {number}"), &["sheet-field"]);
        kind.set_hexpand(true);
        line.append(&kind);
        if self.all_day.get() {
            self.on_day(index, minutes, &kind, &line);
        } else {
            self.before_start(index, minutes, row.is_custom, &kind, &line);
        }
        if self.can_write.get() {
            let what = format!("Remove reminder {number}");
            let remove = icon_button("x", 16, &what, &["icon-button"]);
            remove.connect_clicked(glib::clone!(
                #[weak(rename_to = this)]
                self,
                move |_| this.remove(index)
            ));
            line.append(&remove);
        }
        line
    }

    fn before_start(
        self: &Rc<Self>,
        index: usize,
        minutes: i32,
        is_custom: bool,
        kind: &gtk::DropDown,
        line: &gtk::Box,
    ) {
        let preset = PRESETS.iter().position(|preset| *preset == minutes);
        let preset = preset.filter(|_| !is_custom);
        kind.set_model(Some(&gtk::StringList::new(&PRESET_TEXTS)));
        kind.set_selected(preset.unwrap_or(PRESETS.len()) as u32);
        let name = format!("Custom reminder {} minutes before", index + 1);
        let entry = field(&name);
        entry.set_text(&minutes.to_string());
        let custom = gtk::Box::builder()
            .spacing(8)
            .visible(preset.is_none())
            .build();
        custom.append(&entry);
        let unit = gtk::Label::builder().label("minutes before");
        custom.append(&unit.css_classes(["sheet-hint"]).build());
        line.append(&custom);
        entry.connect_changed(glib::clone!(
            #[weak(rename_to = this)]
            self,
            #[weak]
            custom,
            move |entry| {
                if custom.is_visible() {
                    this.set(index, whole_minutes(&entry.text()), true);
                }
            }
        ));
        kind.connect_selected_notify(glib::clone!(
            #[weak(rename_to = this)]
            self,
            move |kind| {
                let preset = PRESETS.get(kind.selected() as usize).copied();
                custom.set_visible(preset.is_none());
                this.set(index, preset.or(Some(10)), preset.is_none());
                if preset.is_none() {
                    entry.set_text("10");
                    entry.grab_focus();
                }
            }
        ));
    }

    fn on_day(self: &Rc<Self>, index: usize, minutes: i32, kind: &gtk::DropDown, line: &gtk::Box) {
        let (days, clock) = day_and_clock(minutes);
        let mut options = vec![0, 1, 2, 7];
        if !options.contains(&days) {
            options.push(days);
        }
        let texts: Vec<_> = options.iter().map(|days| days_text(*days)).collect();
        let texts: Vec<_> = texts.iter().map(String::as_str).collect();
        kind.set_model(Some(&gtk::StringList::new(&texts)));
        let selected = options.iter().position(|option| *option == days);
        kind.set_selected(selected.unwrap_or(0) as u32);
        let time = field(&format!("Reminder {} time", index + 1));
        time.set_text(&time_text(clock / 60, clock % 60));
        line.append(&time);
        let update = Rc::new(glib::clone!(
            #[weak(rename_to = this)]
            self,
            #[weak]
            kind,
            #[weak]
            time,
            move || {
                let days = options.get(kind.selected() as usize).copied().unwrap_or(0);
                let clock = parse_time(&time.text(), twelve_hours());
                let minutes = clock.map(|clock| days * DAY_MINUTES - (clock / 60) as i32);
                this.set(index, minutes, false);
            }
        ));
        let changed = update.clone();
        kind.connect_selected_notify(move |_| changed());
        time.connect_changed(move |_| update());
    }
}

fn field(name: &str) -> gtk::Entry {
    let field = small_entry(name, 96);
    field.remove_css_class("sheet-small");
    field
}

impl Row {
    fn new(value: ReminderRow) -> Self {
        Self {
            value,
            is_custom: false,
            is_wrong: false,
        }
    }
}

fn whole_minutes(text: &str) -> Option<i32> {
    let is_number = !text.is_empty() && text.bytes().all(|byte| byte.is_ascii_digit());
    let minutes = text.parse().ok().filter(|_| is_number);
    minutes.filter(|minutes| *minutes <= MOST_MINUTES)
}

/// How many days before, and at what minute of that day. The core counts from midnight.
fn day_and_clock(minutes: i32) -> (i32, i32) {
    let days = ((minutes + DAY_MINUTES - 1) / DAY_MINUTES).max(0);
    (days, days * DAY_MINUTES - minutes)
}

fn days_text(days: i32) -> String {
    match days {
        0 => "On the day".to_owned(),
        1 => "1 day before".to_owned(),
        7 => "1 week before".to_owned(),
        _ => format!("{days} days before"),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn minutes_are_whole_numbers() {
        assert_eq!(whole_minutes("0"), Some(0));
        assert_eq!(whole_minutes("525600"), Some(525_600));
        for text in ["", "525601", "-1", "+1", "1.5", "ten", "99999999999"] {
            assert_eq!(whole_minutes(text), None, "{text}");
        }
    }

    #[test]
    fn a_reminder_of_a_whole_day_has_a_day_and_a_time() {
        assert_eq!(day_and_clock(-540), (0, 540));
        assert_eq!(day_and_clock(0), (0, 0));
        assert_eq!(day_and_clock(900), (1, 540));
        assert_eq!(day_and_clock(1440), (1, 0));
        assert_eq!(day_and_clock(-1439), (0, 1439));
    }
}

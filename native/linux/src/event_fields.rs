//! The fields of the event dialog, with the look of the web app. `editor` fills and reads them.

use gtk::prelude::*;
use gtk::{accessible, glib, pango};
use silentsuite_core::Calendar;

use crate::dates::twelve_hours;
use crate::look::{fill, icon};

pub const REPEATS: [&str; 5] = ["Does not repeat", "Daily", "Weekly", "Monthly", "Yearly"];
/// For a rule that the core only keeps.
pub const OTHER_REPEAT: &str = "Custom";
const NOT_YET: &str = "Not available yet";
/// What the calendars of an event have to share, in the dialog without its scroll bar.
const CHOICES_WIDTH: i32 = 528;

pub struct EventFields {
    pub head: gtk::CenterBox,
    pub heading: gtk::Label,
    /// The date and the times.
    pub summary: gtk::Label,
    pub body: gtk::ScrolledWindow,
    /// Everything that can be changed.
    pub parts: Vec<gtk::Widget>,
    pub danger: gtk::Box,

    pub title: gtk::Entry,
    pub location: gtk::Entry,
    labels: gtk::Box,
    new_label: gtk::Entry,
    choices: gtk::Box,
    pub all_day: gtk::CheckButton,
    /// Over the dates, for what the user has to know about them.
    pub note: gtk::Label,
    pub starts: Moment,
    pub ends: Moment,
    pub repeat: gtk::DropDown,
    pub custom: gtk::Button,
    pub rule: gtk::Box,
    pub interval: gtk::Entry,
    pub unit: gtk::Label,
    pub never: gtk::CheckButton,
    pub after: gtk::CheckButton,
    pub count: gtk::Entry,
    pub on: gtk::CheckButton,
    pub last_day: gtk::Entry,
    pub zone_box: gtk::Box,
    pub zone: gtk::DropDown,
    pub zone_note: gtk::Label,
    pub reminders: gtk::Label,
    pub notes: gtk::TextView,
}

/// A date and a time.
pub struct Moment {
    root: gtk::Box,
    pub date: gtk::Entry,
    pub time: gtk::Entry,
    /// Says what a date looks like.
    pub problem: gtk::Label,
}

impl EventFields {
    pub fn new(cancel: &gtk::Button, save: &gtk::Button, delete: &gtk::Button) -> Self {
        let heading = label("", "sheet-title");
        heading.set_accessible_role(gtk::AccessibleRole::Heading);
        let summary = label("", "sheet-text");
        let middle = column(2);
        // The web app has it in the middle between its two buttons.
        middle.set_margin_start(5);
        heading.set_halign(gtk::Align::Center);
        summary.set_halign(gtk::Align::Center);
        middle.append(&heading);
        middle.append(&summary);
        for button in [cancel, save] {
            button.set_valign(gtk::Align::Center);
        }
        cancel.add_css_class("sheet-cancel");
        save.add_css_class("sheet-save");
        save.set_label("Done");
        let head = gtk::CenterBox::builder()
            .css_classes(["sheet-head"])
            .start_widget(cancel)
            .center_widget(&middle)
            .end_widget(save)
            .build();

        let this = Self {
            head,
            heading,
            summary,
            body: gtk::ScrolledWindow::builder()
                .hscrollbar_policy(gtk::PolicyType::Never)
                .propagate_natural_height(true)
                .build(),
            parts: Vec::new(),
            danger: danger_box(delete),
            title: entry("Event title", "Event title", &["sheet-field", "large"]),
            location: entry("Event location", "Add location", &["sheet-plain"]),
            labels: row_box(8, &["low"]),
            new_label: entry("Event labels", "Add label…", &["sheet-plain"]),
            choices: column(8),
            all_day: gtk::CheckButton::builder()
                .label("All day")
                .valign(gtk::Align::Center)
                .css_classes(["sheet-all-day"])
                .build(),
            note: gtk::Label::builder()
                .xalign(0.0)
                .wrap(true)
                .visible(false)
                .css_classes(["sheet-hint"])
                .build(),
            starts: Moment::new("Starts", "Start", 14),
            ends: Moment::new("Ends", "End", 15),
            repeat: choice("Repeat frequency", &["sheet-small"]),
            custom: gtk::Button::builder()
                .css_classes(["sheet-link"])
                .valign(gtk::Align::Center)
                .build(),
            rule: gtk::Box::builder()
                .orientation(gtk::Orientation::Vertical)
                .spacing(8)
                .margin_start(24)
                .css_classes(["sheet-panel"])
                .build(),
            interval: small_entry("Repeat interval", 56),
            unit: gtk::Label::new(None),
            never: gtk::CheckButton::with_label("Never"),
            after: gtk::CheckButton::with_label("After"),
            count: small_entry("Number of occurrences", 56),
            on: gtk::CheckButton::with_label("On"),
            last_day: small_entry("Last day", 124),
            zone_box: row_box(12, &[]),
            zone: choice("Event timezone", &["sheet-field"]),
            zone_note: gtk::Label::builder()
                .xalign(0.0)
                .wrap(true)
                .css_classes(["cal-note"])
                .build(),
            reminders: gtk::Label::builder()
                .xalign(0.0)
                .css_classes(["sheet-box", "empty", "sheet-hint"])
                .build(),
            notes: gtk::TextView::builder()
                .wrap_mode(gtk::WrapMode::WordChar)
                .accepts_tab(false)
                .top_margin(10)
                .bottom_margin(10)
                .left_margin(14)
                .right_margin(14)
                .height_request(100)
                .build(),
        };
        this.arrange()
    }

    fn arrange(mut self) -> Self {
        let sections = [
            self.details(),
            self.schedule(),
            self.reminder_section(),
            self.notes_section(),
        ];
        let content = column(16);
        content.add_css_class("sheet-body");
        for section in sections {
            content.append(&section);
            self.parts.push(section.upcast());
        }
        content.append(&self.danger);
        self.body.set_child(Some(&content));
        self
    }

    fn details(&self) -> gtk::Box {
        let details = section("pencil", "Details", None, 16);
        self.title.set_activates_default(true);
        details.append(&self.title);

        let place = row_box(8, &["low"]);
        place.set_hexpand(true);
        place.set_valign(gtk::Align::Start);
        self.location.set_activates_default(true);
        self.location.set_hexpand(true);
        place.append(&mark("map-pin", 2));
        place.append(&self.location);
        let labels = &self.labels;
        labels.set_width_request(278);
        labels.set_hexpand(false);
        labels.set_tooltip_text(Some(NOT_YET));
        labels.set_sensitive(false);
        self.new_label.set_hexpand(true);
        self.new_label.set_width_chars(1);
        let inner = gtk::Box::builder().css_classes(["sheet-inner"]).build();
        inner.append(&self.new_label);
        inner.set_hexpand(true);
        inner.set_valign(gtk::Align::Start);
        labels.append(&mark("tag", 4));
        labels.append(&inner);
        let line = gtk::Box::builder().spacing(12).build();
        line.append(&place);
        line.append(labels);
        details.append(&line);

        let calendar = row_box(8, &[]);
        calendar.append(&mark("calendar-days", 2));
        let right = column(8);
        right.append(&label("Calendar", "medium"));
        right.append(&self.choices);
        calendar.append(&right);
        details.append(&calendar);
        details
    }

    fn schedule(&self) -> gtk::Box {
        let schedule = section("clock", "Schedule", Some(self.all_day.upcast_ref()), 16);
        schedule.append(&self.note);
        let times = column(12);
        times.append(&self.starts.root);
        times.append(&self.ends.root);
        schedule.append(&times);

        let first = gtk::Box::builder().spacing(8).build();
        self.repeat.set_hexpand(true);
        first.append(&self.repeat);
        first.append(&self.custom);
        let every = small_row();
        every.append(&gtk::Label::new(Some("Every")));
        every.append(&self.interval);
        every.append(&self.unit);
        let endings = column(6);
        endings.append(&label("Ends", "cal-note"));
        self.after.set_group(Some(&self.never));
        self.on.set_group(Some(&self.never));
        endings.append(&self.never);
        let after = small_row();
        after.append(&self.after);
        after.append(&self.count);
        after.append(&gtk::Label::new(Some("occurrences")));
        endings.append(&after);
        let on = small_row();
        on.append(&self.on);
        self.last_day.set_placeholder_text(Some("yyyy-mm-dd"));
        on.append(&self.last_day);
        endings.append(&on);
        self.rule.append(&every);
        self.rule.append(&endings);
        let right = column(8);
        right.set_hexpand(true);
        right.append(&first);
        right.append(&self.rule);
        let repeat = row_box(12, &[]);
        repeat.append(&mark("repeat", 8));
        repeat.append(&right);
        schedule.append(&repeat);

        let right = column(8);
        right.set_hexpand(true);
        right.append(&self.zone);
        right.append(&self.zone_note);
        self.zone_box.append(&mark("globe", 12));
        self.zone_box.append(&right);
        // Hundreds of them: the user types a part of the name.
        let name = gtk::PropertyExpression::new(
            gtk::StringObject::static_type(),
            gtk::Expression::NONE,
            "string",
        );
        self.zone.set_expression(Some(&name));
        self.zone.set_enable_search(true);
        self.zone
            .set_search_match_mode(gtk::StringFilterMatchMode::Substring);
        schedule.append(&self.zone_box);
        schedule
    }

    fn reminder_section(&self) -> gtk::Box {
        let add = gtk::Button::builder()
            .label("+ Add")
            .valign(gtk::Align::Center)
            .css_classes(["sheet-add"])
            .sensitive(false)
            .tooltip_text(NOT_YET)
            .build();
        let reminders = section("bell", "Reminders", Some(add.upcast_ref()), 12);
        reminders.append(&self.reminders);
        reminders
    }

    fn notes_section(&self) -> gtk::Box {
        let hint = gtk::Label::builder()
            .label("Add description")
            .halign(gtk::Align::Start)
            .valign(gtk::Align::Start)
            .margin_top(10)
            .margin_start(14)
            .can_target(false)
            .css_classes(["sheet-hint"])
            .accessible_role(gtk::AccessibleRole::Presentation)
            .build();
        self.notes
            .update_property(&[accessible::Property::Label("Event description")]);
        self.notes.buffer().connect_changed(glib::clone!(
            #[weak]
            hint,
            move |buffer| hint.set_visible(buffer.char_count() == 0)
        ));
        let field = gtk::Overlay::builder()
            .child(&self.notes)
            .margin_bottom(6)
            .css_classes(["sheet-notes"])
            .build();
        field.add_overlay(&hint);
        let notes = section("align-left", "Notes", None, 12);
        notes.append(&field);
        notes
    }

    /// Without the field for another label, as on the web.
    pub fn show_read_only(&self) {
        self.new_label.set_visible(false);
        self.labels.set_width_request(224);
    }

    /// Shows `calendars`. Without `is_free` the event stays in the selected one.
    pub fn set_calendars(
        &self,
        calendars: &[Calendar],
        selected: &str,
        is_free: bool,
        chosen: impl Fn(&str) + Clone + 'static,
    ) {
        while let Some(line) = self.choices.first_child() {
            self.choices.remove(&line);
        }
        // One that events cannot be put in is there only for this event.
        let mut calendars: Vec<_> = calendars.iter().collect();
        calendars.sort_by_key(|calendar| calendar.can_write || calendar.id != selected);
        let mut line = gtk::Box::builder().spacing(8).build();
        self.choices.append(&line);
        let mut taken = 0;
        let mut first: Option<gtk::ToggleButton> = None;
        for calendar in calendars {
            let button = calendar_button(calendar);
            button.set_sensitive(is_free || calendar.id == selected);
            if !is_free {
                button.set_tooltip_text(Some(NOT_YET));
            }
            if first.is_some() {
                button.set_group(first.as_ref());
            }
            first = first.or_else(|| Some(button.clone()));
            let color = fill(&calendar.color);
            let show = move |button: &gtk::ToggleButton| {
                if button.is_active() {
                    button.add_css_class(&color);
                } else {
                    button.remove_css_class(&color);
                }
            };
            button.set_active(calendar.id == selected);
            show(&button);
            button.connect_toggled(show);
            let (id, chosen) = (calendar.id.clone(), chosen.clone());
            button.connect_toggled(move |button| {
                if button.is_active() {
                    chosen(&id);
                }
            });

            let (_, width, ..) = button.measure(gtk::Orientation::Horizontal, -1);
            if taken > 0 && taken + 8 + width > CHOICES_WIDTH {
                line = gtk::Box::builder().spacing(8).build();
                self.choices.append(&line);
                taken = 0;
            }
            taken += width + 8;
            line.append(&button);
        }
    }
}

impl Moment {
    fn new(title: &str, name: &str, hour: i32) -> Self {
        let date = entry(&format!("{name} date"), "2026-06-09", &["sheet-field"]);
        let example = match (twelve_hours(), hour) {
            (true, 14) => "2:00 PM",
            (true, _) => "2:30 PM",
            (false, 14) => "14:00",
            (false, _) => "14:30",
        };
        let time = entry(&format!("{name} time"), example, &["sheet-field"]);
        date.set_hexpand(true);
        date.set_activates_default(true);
        time.set_width_request(120);
        time.set_max_width_chars(0);
        time.set_activates_default(true);
        let problem = gtk::Label::builder()
            .label("Use 2026-06-09 format")
            .xalign(0.0)
            .visible(false)
            .css_classes(["sheet-problem"])
            .accessible_role(gtk::AccessibleRole::Alert)
            .build();
        let day = column(4);
        day.append(&date);
        day.append(&problem);
        time.set_valign(gtk::Align::Start);
        let root = row_box(8, &[]);
        let title = label(title, "sheet-label");
        title.set_width_request(80);
        root.append(&title);
        root.append(&day);
        root.append(&time);
        Self {
            root,
            date,
            time,
            problem,
        }
    }
}

fn calendar_button(calendar: &Calendar) -> gtk::ToggleButton {
    let dot = gtk::Box::builder()
        .css_classes(["cal-dot".to_owned(), fill(&calendar.color)])
        .valign(gtk::Align::Center)
        .build();
    let name = gtk::Label::builder()
        .label(&calendar.name)
        .ellipsize(pango::EllipsizeMode::End)
        .max_width_chars(40)
        .build();
    let line = gtk::Box::builder().spacing(8).build();
    line.append(&dot);
    line.append(&name);
    let button = gtk::ToggleButton::builder()
        .css_name("cal-choice")
        .child(&line)
        .build();
    button.update_property(&[accessible::Property::Label(&calendar.name)]);
    button
}

fn danger_box(delete: &gtk::Button) -> gtk::Box {
    let words = column(4);
    words.set_hexpand(true);
    words.append(&label("Delete event", "title"));
    words.append(&label(
        "Remove this event from the selected calendar.",
        "cal-note",
    ));
    let line = gtk::Box::builder().spacing(8).build();
    line.append(&icon("trash-2", 16));
    line.append(&gtk::Label::new(Some("Delete event")));
    delete.set_child(Some(&line));
    delete.set_css_classes(&["sheet-delete"]);
    delete.set_valign(gtk::Align::Center);
    // The label it had before still counts otherwise.
    delete.reset_relation(gtk::AccessibleRelation::LabelledBy);
    delete.update_property(&[accessible::Property::Label("Delete event")]);
    let danger = gtk::Box::builder()
        .spacing(16)
        .css_classes(["sheet-danger"])
        .build();
    danger.append(&words);
    danger.append(delete);
    danger
}

/// A part of the dialog, with `end` on the right of its heading.
fn section(image: &str, title: &str, end: Option<&gtk::Widget>, spacing: i32) -> gtk::Box {
    let heading = gtk::Box::builder().spacing(8).build();
    heading.append(&icon(image, 16));
    let text = label(title, "sheet-heading");
    text.set_accessible_role(gtk::AccessibleRole::Heading);
    text.set_hexpand(true);
    heading.append(&text);
    if let Some(end) = end {
        heading.append(end);
    }
    let section = column(spacing);
    section.add_css_class("sheet-section");
    section.append(&heading);
    section
}

/// An icon so far below the top of what is beside it.
fn mark(image: &str, top: i32) -> gtk::Image {
    let icon = icon(image, 16);
    icon.set_valign(gtk::Align::Start);
    icon.set_margin_top(top);
    icon
}

fn column(spacing: i32) -> gtk::Box {
    gtk::Box::new(gtk::Orientation::Vertical, spacing)
}

fn row_box(spacing: i32, classes: &[&str]) -> gtk::Box {
    let line = gtk::Box::builder()
        .spacing(spacing)
        .css_classes(["sheet-box"])
        .build();
    for class in classes {
        line.add_css_class(class);
    }
    line
}

fn small_row() -> gtk::Box {
    gtk::Box::builder().spacing(8).build()
}

fn label(text: &str, class: &str) -> gtk::Label {
    gtk::Label::builder()
        .label(text)
        .xalign(0.0)
        .css_classes([class])
        .build()
}

fn entry(name: &str, hint: &str, classes: &[&str]) -> gtk::Entry {
    let entry = gtk::Entry::builder()
        .placeholder_text(hint)
        .css_classes(classes.to_vec())
        .build();
    entry.update_property(&[accessible::Property::Label(name)]);
    entry
}

fn small_entry(name: &str, width: i32) -> gtk::Entry {
    let entry = entry(name, "", &["sheet-field", "sheet-small"]);
    entry.set_width_request(width);
    entry.set_max_width_chars(0);
    entry.set_valign(gtk::Align::Center);
    entry
}

fn choice(name: &str, classes: &[&str]) -> gtk::DropDown {
    let choice = gtk::DropDown::builder()
        .css_classes(classes.to_vec())
        .build();
    // Otherwise it would be read as its value alone.
    choice.reset_relation(gtk::AccessibleRelation::LabelledBy);
    let name = name.to_owned();
    choice.connect_selected_item_notify(move |choice| {
        let item = choice.selected_item().and_downcast::<gtk::StringObject>();
        let value = item.map(|item| item.string()).unwrap_or_default();
        choice.update_property(&[accessible::Property::Label(&format!("{name}, {value}"))]);
    });
    choice
}

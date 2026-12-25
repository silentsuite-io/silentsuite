//! An occurrence as one day shows it.

use gtk::prelude::*;
use gtk::{accessible, glib, pango};
use silentsuite_core::{Calendar, CivilDate, DayEvents, EventSpan, ItemList, Occurrence};

use crate::dates::{text, time_text};

#[derive(Clone)]
pub struct DayEvent {
    pub occurrence: Occurrence,
    pub calendar: String,
    /// `#RRGGBB`
    color: String,
    pub day: CivilDate,
}

pub struct Day {
    pub date: CivilDate,
    pub events: Vec<DayEvent>,
}

/// The events of `dates`, without those of a calendar that is hidden.
pub fn arrange(
    dates: &[CivilDate],
    days: &[DayEvents],
    calendars: &[Calendar],
    is_hidden: impl Fn(&str) -> bool,
) -> Vec<Day> {
    let events = |date: CivilDate| -> Vec<DayEvent> {
        let day = days.iter().find(|day| day.date == date);
        day.into_iter()
            .flat_map(|day| &day.occurrences)
            .filter(|occurrence| !is_hidden(&occurrence.calendar_id))
            .map(|occurrence| {
                let calendar = calendars
                    .iter()
                    .find(|calendar| calendar.id == occurrence.calendar_id);
                DayEvent {
                    occurrence: occurrence.clone(),
                    calendar: calendar.map_or_else(String::new, |calendar| calendar.name.clone()),
                    color: calendar
                        .map_or("#808080", |calendar| calendar.color.as_str())
                        .to_owned(),
                    day: date,
                }
            })
            .collect()
    };
    dates
        .iter()
        .map(|&date| Day {
            date,
            events: events(date),
        })
        .collect()
}

impl DayEvent {
    pub fn title(&self) -> &str {
        if self.occurrence.title.is_empty() {
            "Untitled"
        } else {
            &self.occurrence.title
        }
    }

    pub fn is_all_day(&self) -> bool {
        matches!(self.occurrence.span, EventSpan::AllDay { .. })
    }

    /// Nothing for an all-day event, and nothing on the later days of one that runs past midnight.
    pub fn start_text(&self) -> Option<String> {
        match &self.occurrence.span {
            EventSpan::Timed { start, .. } if start.date == self.day => {
                Some(time_text(start.hour, start.minute))
            }
            _ => None,
        }
    }

    pub fn dot(&self) -> gtk::Label {
        dot(&self.color, self.occurrence.waiting)
    }

    /// The class with this event's colour, see `color_styles`.
    pub fn color_class(&self) -> String {
        color_class(&self.color)
    }

    /// Makes `widget`, a button or a row, open this event and say what it is.
    pub fn connect(
        &self,
        widget: &(impl IsA<gtk::Widget> + IsA<gtk::Actionable> + IsA<gtk::Accessible>),
    ) {
        widget.set_action_target_value(Some(&self.occurrence.id.to_variant()));
        widget.set_action_name(Some("win.open"));
        // To find it again after the view is drawn anew. An event over several days has one a day.
        let name = format!("{} {}", self.occurrence.id, text(self.day, "%F"));
        widget.set_widget_name(&name);
        let time = self.start_text();
        let day = text(self.day, "%A %-d %B");
        let mut spoken = vec![self.title()];
        spoken.extend(time.as_deref());
        spoken.extend([self.calendar.as_str(), day.as_str()]);
        if self.occurrence.waiting {
            spoken.push("Not synced yet");
        }
        widget.update_property(&[accessible::Property::Label(&spoken.join(", "))]);
    }

    /// One line, in the month grid and in the all-day row of the week.
    pub fn line(&self) -> gtk::Button {
        let line = gtk::Box::builder().spacing(4).build();
        let class = self.color_class();
        let mut classes = vec!["flat", "event-line"];
        if self.is_all_day() {
            classes.push(&class);
        }
        if !self.is_all_day() || self.occurrence.waiting {
            line.append(&self.dot());
        }
        if let Some(time) = self.start_text() {
            line.append(&dim_label(&time));
        }
        line.append(&title_label(self.title()));
        let button = gtk::Button::builder()
            .child(&line)
            .tooltip_text(self.title())
            .css_classes(classes)
            .build();
        self.connect(&button);
        button
    }
}

/// The colour of a calendar. A ring if the server has not confirmed the change yet.
pub fn dot(color: &str, is_waiting: bool) -> gtk::Label {
    let shape = if is_waiting { "○" } else { "●" };
    let markup = format!("<span foreground=\"{color}\">{shape}</span>");
    gtk::Label::builder()
        .label(markup)
        .use_markup(true)
        .accessible_role(gtk::AccessibleRole::Presentation)
        .build()
}

pub fn dim_label(text: &str) -> gtk::Label {
    gtk::Label::builder()
        .label(text)
        .css_classes(["dim-label", "numeric"])
        .build()
}

pub fn title_label(text: &str) -> gtk::Label {
    gtk::Label::builder()
        .label(text)
        .xalign(0.0)
        .ellipsize(pango::EllipsizeMode::End)
        .single_line_mode(true)
        .build()
}

/// A heading for a day: `format` is what it shows, the whole date is what it says.
pub fn day_label(date: CivilDate, format: &str, today: CivilDate) -> gtk::Label {
    let label = gtk::Label::builder()
        .label(text(date, format))
        .halign(gtk::Align::Center)
        .css_classes(["day", "numeric"])
        .accessible_role(gtk::AccessibleRole::Heading)
        .build();
    if date == today {
        label.add_css_class("today");
    }
    label.update_property(&[
        accessible::Property::Label(&text(date, "%A %-d %B %Y")),
        accessible::Property::Level(2),
    ]);
    label
}

/// The parameter of the actions that take a day.
pub fn day_target(date: CivilDate) -> glib::Variant {
    (date.year, date.month, date.day).to_variant()
}

fn color_class(color: &str) -> String {
    format!("event-{}", color.trim_start_matches('#'))
}

pub fn color_styles(calendars: &[ItemList]) -> String {
    calendars
        .iter()
        .map(|calendar| {
            let color = &calendar.color;
            format!(
                ".{class} {{ background-color: alpha({color}, 0.2); border-left-color: {color}; }}\n\
                 .{class}:hover {{ background-color: alpha({color}, 0.35); }}\n",
                class = color_class(color)
            )
        })
        .collect()
}

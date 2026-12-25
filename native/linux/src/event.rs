//! An occurrence as one day shows it.

use gtk::prelude::*;
use gtk::{accessible, gdk, glib, pango};
use silentsuite_core::{Calendar, CivilDate, DayEvents, EventSpan, Occurrence};

use crate::dates::{text, time_text};
use crate::look::fill;
use crate::paint::{readable, Painted};

#[derive(Clone)]
pub struct DayEvent {
    pub occurrence: Occurrence,
    pub calendar: String,
    /// `#RRGGBB`
    pub color: String,
    pub day: CivilDate,
    /// The calendar can be changed, and the server has confirmed the event as it is.
    pub can_write: bool,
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
                    can_write: calendar.is_some_and(|calendar| calendar.can_write)
                        && !occurrence.waiting,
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

    /// The title after a sign for an event that repeats. A ring says that the server has not
    /// confirmed the change yet.
    pub fn shown_title(&self) -> String {
        let waiting = if self.occurrence.waiting { "○ " } else { "" };
        let repeats = if self.occurrence.repeats { "↻ " } else { "" };
        format!("{waiting}{repeats}{}", self.title())
    }

    /// The colour of text on the colour of the calendar.
    pub fn text_color(&self) -> gdk::RGBA {
        readable(&self.color)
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

    /// Opens this event. `picture` is all that is seen of it.
    pub fn button(&self, picture: &Painted) -> gtk::Button {
        // With a name of its own it has nothing of the look of other buttons.
        let button = gtk::Button::builder()
            .css_name("cal-event")
            .child(picture)
            .tooltip_text(self.title())
            .css_classes([fill(&self.color)])
            .overflow(gtk::Overflow::Hidden)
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

/// The parameter of the actions that take a day.
pub fn day_target(date: CivilDate) -> glib::Variant {
    (date.year, date.month, date.day).to_variant()
}

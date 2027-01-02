//! The page with the week and the month: the line above them, the search and what it finds.

use std::cell::{Cell, OnceCell, RefCell};
use std::collections::HashMap;
use std::rc::Rc;
use std::time::Duration;

use gtk::prelude::*;
use gtk::{accessible, gdk, glib};
use silentsuite_core::{
    Calendar, CivilDate, CivilDateTime, CoreClient, CoreError, EventSpan, Occurrence,
};

use crate::dates::{
    add_days, now, seconds, short_text, shown_zone, time_text, week_number, zone_text, Mode,
};
use crate::event::{title_label, Day};
use crate::look::fill;
use crate::month::MonthView;
use crate::shell::icon_button;
use crate::week::WeekView;

/// The core has no search for events, so those of so many days before and after today are looked
/// through. It gives no more days at once.
const SEARCHED_DAYS: i32 = 400;
const MOST_RESULTS: usize = 50;
const TOAST: Duration = Duration::from_secs(5);

pub struct CalendarPage {
    pub root: gtk::Overlay,
    pub week: Rc<WeekView>,
    pub search: gtk::Entry,
    month: MonthView,
    title: gtk::Label,
    week_badge: gtk::Label,
    zone: gtk::Label,
    views: gtk::Stack,
    results: gtk::Box,
    results_scroller: gtk::ScrolledWindow,
    nothing: gtk::Label,
    /// What the search looks through. Nothing before the first search, and after a change.
    events: RefCell<Option<Rc<Vec<Occurrence>>>>,
    latest_search: Cell<u32>,
    toast: RefCell<Option<gtk::Box>>,
    opener: OnceCell<Box<dyn Fn(CivilDate, String)>>,
}

/// An event that the search found. A series is found once.
struct Found {
    id: String,
    title: String,
    color: String,
    date: CivilDate,
    /// The calendar and the time.
    detail: String,
}

impl CalendarPage {
    /// `new_button` stands at the end of the line above the days.
    pub fn new(new_button: &gtk::Button) -> Rc<Self> {
        let search = gtk::Entry::builder()
            .placeholder_text("Search events...")
            .primary_icon_name("lucide-search-symbolic")
            .primary_icon_activatable(false)
            .css_classes(["search", "cal-search"])
            .build();
        search.update_property(&[accessible::Property::Label("Search events")]);
        let results = gtk::Box::builder()
            .orientation(gtk::Orientation::Vertical)
            .spacing(4)
            .build();
        let results_scroller = gtk::ScrolledWindow::builder()
            .hscrollbar_policy(gtk::PolicyType::Never)
            .propagate_natural_height(true)
            .max_content_height(276)
            .margin_top(8)
            .child(&results)
            .visible(false)
            .build();
        let page = Rc::new(Self {
            root: gtk::Overlay::new(),
            week: WeekView::new(),
            search,
            month: MonthView::new(),
            title: gtk::Label::builder()
                .css_classes(["page-title"])
                .accessible_role(gtk::AccessibleRole::Heading)
                .ellipsize(gtk::pango::EllipsizeMode::End)
                .build(),
            week_badge: gtk::Label::builder()
                .css_classes(["week-badge"])
                .valign(gtk::Align::Center)
                .build(),
            zone: gtk::Label::builder()
                .css_classes(["cal-note"])
                .ellipsize(gtk::pango::EllipsizeMode::End)
                .build(),
            views: gtk::Stack::builder()
                .vexpand(true)
                .hhomogeneous(false)
                .vhomogeneous(false)
                .build(),
            results,
            results_scroller,
            nothing: gtk::Label::builder()
                .label("No results")
                .xalign(0.0)
                .margin_top(8)
                .visible(false)
                .css_classes(["cal-note"])
                .build(),
            events: RefCell::default(),
            latest_search: Cell::default(),
            toast: RefCell::default(),
            opener: OnceCell::new(),
        });
        page.views.add_named(&page.week.root, Some("week"));
        page.views.add_named(&page.month.root, Some("month"));

        let finder = gtk::Box::builder()
            .orientation(gtk::Orientation::Vertical)
            .halign(gtk::Align::Start)
            .margin_start(4)
            .margin_end(4)
            .width_request(448)
            .build();
        finder.append(&page.search);
        finder.append(&page.results_scroller);
        finder.append(&page.nothing);
        let keys = gtk::EventControllerKey::new();
        keys.connect_key_pressed(|keys, key, _, _| {
            let entry = keys.widget().and_downcast::<gtk::Entry>();
            match entry.filter(|entry| key == gdk::Key::Escape && !entry.text().is_empty()) {
                Some(entry) => {
                    entry.set_text("");
                    glib::Propagation::Stop
                }
                None => glib::Propagation::Proceed,
            }
        });
        page.search.add_controller(keys);

        let content = gtk::Box::builder()
            .orientation(gtk::Orientation::Vertical)
            .spacing(12)
            .css_classes(["cal-page"])
            .build();
        content.append(&page.toolbar(new_button));
        content.append(&finder);
        content.append(&page.views);
        page.root.set_child(Some(&content));
        page
    }

    /// Everything in it is an action of the window.
    fn toolbar(&self, new_button: &gtk::Button) -> gtk::Box {
        let bar = gtk::Box::builder().spacing(8).build();
        let today = gtk::Button::builder()
            .label("Today")
            .action_name("win.today")
            .css_classes(["today-button"])
            .build();
        bar.append(&today);
        for (image, name, action) in [
            ("chevron-left", "Previous", "win.previous"),
            ("chevron-right", "Next", "win.next"),
        ] {
            let button = icon_button(image, 20, name, &["icon-button", "step"]);
            button.set_action_name(Some(action));
            button.set_valign(gtk::Align::Center);
            bar.append(&button);
        }
        bar.append(&self.title);
        bar.append(&self.week_badge);
        bar.append(&self.zone);

        let modes = gtk::Box::builder()
            .accessible_role(gtk::AccessibleRole::Group)
            .css_classes(["segments"])
            .overflow(gtk::Overflow::Hidden)
            .hexpand(true)
            .halign(gtk::Align::End)
            .build();
        modes.update_property(&[accessible::Property::Label("Calendar view")]);
        for (label, mode) in [("Week", Mode::Week), ("Month", Mode::Month)] {
            let button = gtk::ToggleButton::builder()
                .label(label)
                .action_name("win.view")
                .action_target(&mode.name().to_variant())
                .build();
            modes.append(&button);
        }
        bar.append(&modes);
        bar.append(new_button);
        bar
    }

    pub fn draw(&self, mode: Mode, date: CivilDate, days: Vec<Day>, first_weekday: i32) {
        let now = now();
        self.title.set_label(&mode.title(date, first_weekday));
        self.week_badge.set_visible(mode == Mode::Week);
        let number = week_number(mode.days(date, first_weekday)[0]);
        self.week_badge.set_label(&format!("Week {number}"));
        let zone = zone_text(&shown_zone(), CivilDateTime { date, ..now });
        let zone = format!("Times in {zone}");
        self.zone.set_label(&zone);
        self.zone.set_tooltip_text(Some(&zone));
        match mode {
            Mode::Week => self.week.draw(days, now),
            Mode::Month => self.month.draw(&days, now.date),
        }
        self.views.set_visible_child_name(mode.name());
    }

    /// Asks for an event that was found, and the day it is on.
    pub fn connect_open(&self, open: impl Fn(CivilDate, String) + 'static) {
        assert!(self.opener.set(Box::new(open)).is_ok());
    }

    /// The events are different now.
    pub fn forget_events(&self) {
        self.events.take();
    }

    /// Shows what fits the text in the search field, without the events of a hidden calendar.
    pub async fn find(
        self: &Rc<Self>,
        client: &CoreClient,
        calendars: Vec<Calendar>,
        is_hidden: impl Fn(&str) -> bool,
    ) {
        let request = self.latest_search.get() + 1;
        self.latest_search.set(request);
        let search = folded(self.search.text().trim());
        if search.is_empty() {
            self.nothing.set_visible(false);
            return self.results_scroller.set_visible(false);
        }
        let known = self.events.borrow().clone();
        let events = match known {
            Some(events) => events,
            None => {
                let events = Rc::new(read_events(client).await.unwrap_or_default());
                // Another change, or more text, may have come meanwhile.
                if self.latest_search.get() != request {
                    return;
                }
                self.events.replace(Some(events.clone()));
                events
            }
        };
        let fitting = events.iter().filter(|event| {
            !is_hidden(&event.calendar_id)
                && [&event.title, &event.location]
                    .iter()
                    .any(|text| folded(text).contains(&search))
        });
        let found = find_once(fitting, now());
        self.draw_results(found.into_iter().map(|event| describe(event, &calendars)));
    }

    fn draw_results(self: &Rc<Self>, results: impl Iterator<Item = Found>) {
        while let Some(child) = self.results.first_child() {
            self.results.remove(&child);
        }
        for found in results.take(MOST_RESULTS) {
            let button = result_button(&found);
            button.connect_clicked(glib::clone!(
                #[weak(rename_to = page)]
                self,
                move |_| {
                    if let Some(open) = page.opener.get() {
                        open(found.date, found.id.clone());
                    }
                }
            ));
            self.results.append(&button);
        }
        let is_found = self.results.first_child().is_some();
        self.results_scroller.set_visible(is_found);
        self.nothing.set_visible(!is_found);
    }

    /// Says that an event was moved. `undo` moves it back.
    pub fn show_moved(self: &Rc<Self>, undo: impl Fn() + 'static) {
        self.hide_toast();
        let toast = gtk::Box::builder()
            .spacing(12)
            .halign(gtk::Align::Center)
            .valign(gtk::Align::End)
            .css_classes(["toast"])
            .accessible_role(gtk::AccessibleRole::Status)
            .build();
        toast.append(&gtk::Label::new(Some("Event moved")));
        let back = gtk::Button::builder()
            .label("Undo")
            .css_classes(["undo"])
            .build();
        let close = gtk::Button::builder()
            .label("×")
            .css_classes(["dismiss"])
            .build();
        // Otherwise it is read as the sign.
        close.reset_relation(gtk::AccessibleRelation::LabelledBy);
        close.update_property(&[accessible::Property::Label("Dismiss")]);
        back.connect_clicked(glib::clone!(
            #[weak(rename_to = page)]
            self,
            move |_| {
                page.hide_toast();
                undo();
            }
        ));
        close.connect_clicked(glib::clone!(
            #[weak(rename_to = page)]
            self,
            move |_| page.hide_toast()
        ));
        toast.append(&back);
        toast.append(&close);
        self.root.add_overlay(&toast);
        self.toast.replace(Some(toast.clone()));
        glib::timeout_add_local_once(
            TOAST,
            glib::clone!(
                #[weak(rename_to = page)]
                self,
                move || {
                    // Another one may stand there now.
                    if page.toast.borrow().as_ref() == Some(&toast) {
                        page.hide_toast();
                    }
                }
            ),
        );
    }

    pub fn hide_toast(&self) {
        if let Some(toast) = self.toast.take() {
            self.root.remove_overlay(&toast);
        }
    }
}

fn result_button(found: &Found) -> gtk::Button {
    let line = gtk::Box::builder().spacing(8).build();
    let dot = gtk::Box::builder()
        .css_classes(["cal-dot".to_owned(), fill(&found.color)])
        .valign(gtk::Align::Center)
        .build();
    line.append(&dot);
    let title = title_label(&found.title);
    title.add_css_class("title");
    line.append(&title);
    let detail = title_label(&found.detail);
    detail.set_margin_start(16);
    detail.add_css_class("cal-note");
    let lines = gtk::Box::new(gtk::Orientation::Vertical, 0);
    lines.append(&line);
    lines.append(&detail);
    let button = gtk::Button::builder()
        .css_name("cal-found")
        .child(&lines)
        .build();
    let spoken = format!("{}, {}", found.title, found.detail);
    button.update_property(&[accessible::Property::Label(&spoken)]);
    button
}

/// Every event once, also if it is on several days.
async fn read_events(client: &CoreClient) -> Result<Vec<Occurrence>, CoreError> {
    let today = now().date;
    let mut events: Vec<Occurrence> = Vec::new();
    for first in [add_days(today, -SEARCHED_DAYS), today] {
        let days = client.days(first, SEARCHED_DAYS, shown_zone()).await?;
        for day in days {
            // It is in the list from its first day on that was read.
            let is_first_day = day.date == first;
            events.extend(day.occurrences.into_iter().filter(|event| {
                let start = start(event).date;
                start == day.date || is_first_day && start < day.date
            }));
        }
    }
    Ok(events)
}

fn start(event: &Occurrence) -> CivilDateTime {
    match &event.span {
        EventSpan::Timed { start, .. } => *start,
        EventSpan::AllDay { first_day, .. } => CivilDateTime {
            date: *first_day,
            hour: 0,
            minute: 0,
            second: 0,
        },
    }
}

/// Of a series only the next event, or the latest if there is none. By date.
fn find_once<'a>(
    events: impl Iterator<Item = &'a Occurrence>,
    now: CivilDateTime,
) -> Vec<&'a Occurrence> {
    // All events of a series are read from the same version. One over the days where the two halves
    // of what was read meet comes twice.
    let mut found: HashMap<&str, &Occurrence> = HashMap::new();
    let rank = |event: &Occurrence| {
        let ahead = seconds(start(event)) - seconds(now);
        (ahead < 0, ahead.abs())
    };
    for event in events {
        let key = if event.repeats {
            event.revision.as_str()
        } else {
            event.id.as_str()
        };
        found
            .entry(key)
            .and_modify(|best| {
                if rank(event) < rank(best) {
                    *best = event;
                }
            })
            .or_insert(event);
    }
    let mut found: Vec<_> = found.into_values().collect();
    found.sort_by_key(|event| {
        (
            seconds(start(event)),
            event.title.as_str(),
            event.id.as_str(),
        )
    });
    found
}

fn describe(event: &Occurrence, calendars: &[Calendar]) -> Found {
    let start = start(event);
    let calendar = calendars
        .iter()
        .find(|calendar| calendar.id == event.calendar_id);
    let mut detail = calendar.map_or_else(String::new, |calendar| format!("{} · ", calendar.name));
    detail.push_str(&short_text(start.date));
    if matches!(event.span, EventSpan::Timed { .. }) {
        detail.push_str(&format!(", {}", time_text(start.hour, start.minute)));
    }
    Found {
        id: event.id.clone(),
        title: if event.title.is_empty() {
            "Untitled".to_owned()
        } else {
            event.title.clone()
        },
        color: calendar
            .map_or("#808080", |calendar| &calendar.color)
            .to_owned(),
        date: start.date,
        detail,
    }
}

/// Without upper case and accents.
fn folded(text: &str) -> String {
    glib::normalize(text, glib::NormalizeMode::All)
        .to_lowercase()
        .chars()
        .filter(|letter| !('\u{300}'..='\u{36f}').contains(letter))
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn event(id: &str, revision: &str, day: i32, repeats: bool) -> Occurrence {
        let date = CivilDate {
            year: 2026,
            month: 12,
            day,
        };
        Occurrence {
            id: id.to_owned(),
            revision: revision.to_owned(),
            calendar_id: "work".to_owned(),
            title: id.to_owned(),
            location: String::new(),
            notes_start: String::new(),
            labels: Vec::new(),
            own_zone: None,
            birthday_of: None,
            can_move: false,
            span: EventSpan::AllDay {
                first_day: date,
                last_day: date,
            },
            repeats,
            waiting: false,
        }
    }

    #[test]
    fn a_series_is_found_once() {
        let events = [
            event("late", "1", 1, true),
            event("next", "1", 28, true),
            event("later", "1", 30, true),
            event("old", "2", 3, true),
            event("last", "2", 4, true),
            event("one", "3", 5, false),
            event("other", "3", 6, false),
        ];
        let now = CivilDateTime {
            date: CivilDate {
                year: 2026,
                month: 12,
                day: 24,
            },
            hour: 10,
            minute: 5,
            second: 0,
        };
        let found = find_once(events.iter(), now);
        let titles: Vec<_> = found.iter().map(|event| event.title.as_str()).collect();
        assert_eq!(titles, ["last", "one", "other", "next"]);
    }

    #[test]
    fn a_search_does_not_need_accents() {
        assert_eq!(folded("Zoë MÜLLER"), "zoe muller");
        assert!(folded("日本語レッスン").contains(&folded("レッスン")));
    }
}

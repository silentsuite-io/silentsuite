//! The month: whole weeks, with a line for each event as far as there is room.

use std::cell::RefCell;
use std::rc::Rc;

use gtk::accessible;
use gtk::pango::Weight;
use gtk::prelude::*;
use silentsuite_core::{CivilDate, EventSpan};

use crate::dates::text;
use crate::event::{day_target, Day, DayEvent};
use crate::layout::{lines, share_height};
use crate::paint::{color, draw_box, font, line, rect, Font, Painted, Stage};
use crate::paint::{DAY_TEXT, GRID, MUTED, PRIMARY_STRONG, WHITE};

/// The names of the weekdays, above the first week.
const NAMES: f64 = 16.5;
/// From the top of a day to its first event.
const HEADER: f64 = 40.0;
/// The lowest a week can be.
const LOWEST: f64 = 91.0;
const LINES: usize = 4;
const CHIP: f64 = 20.0;
const BAR: f64 = 21.0;
const MORE: f64 = 26.0;
/// Between two lines, and above and below an event.
const GAP: f64 = 4.0;
const MARGIN: f64 = 2.0;

const WEEKDAY: Font = font(11.0, Weight::Normal, 16.5);
const NUMBER: Font = font(12.0, Weight::Normal, 18.0);
const TITLE: Font = font(10.88, Weight::Medium, 13.6);

pub struct MonthView {
    pub root: gtk::ScrolledWindow,
    stage: Stage,
    /// How high each week has to be.
    lowest: Rc<RefCell<Vec<f64>>>,
}

/// An event in a week, from its first to its last day there.
struct Bar {
    event: DayEvent,
    from: usize,
    to: usize,
}

impl MonthView {
    pub fn new() -> Self {
        // Its height is that of all weeks. They are drawn day by day.
        let stage = Stage::new(Painted::new(0, 0, |_, _| {}));
        let root = gtk::ScrolledWindow::builder()
            .css_classes(["cal-frame", "month"])
            .hscrollbar_policy(gtk::PolicyType::Never)
            .vexpand(true)
            .hexpand(true)
            .overflow(gtk::Overflow::Hidden)
            .child(&stage.root)
            .build();
        Self {
            root,
            stage,
            lowest: Rc::default(),
        }
    }

    pub fn draw(&self, days: &[Day], today: CivilDate) {
        self.stage.clear();
        let weeks: Vec<_> = days.chunks(7).collect();
        // All days first, so the events lie on them.
        for (week, days) in weeks.iter().enumerate() {
            for (column, day) in days.iter().enumerate() {
                let cell = day_button(day.date, day.date == today, week == 0);
                let place = self.place(week);
                self.stage.add(&cell, move |width, height| {
                    let (top, height) = place(height);
                    let width = width / 7.0;
                    [width * column as f64, top, width, height]
                });
            }
        }
        let lowest: Vec<_> = weeks
            .iter()
            .enumerate()
            .map(|(week, days)| self.add_events(week, days))
            .collect();
        let total: f64 = lowest.iter().sum();
        self.lowest.replace(lowest);
        self.stage.ground.set_height(total.ceil() as i32);
        self.stage.root.queue_allocate();
    }

    /// The top and the height of a week, for the height of the whole month.
    fn place(&self, week: usize) -> impl Fn(f64) -> (f64, f64) {
        let lowest = self.lowest.clone();
        move |height| {
            let heights = share_height(&lowest.borrow(), height);
            let top = heights.iter().take(week).sum();
            (top, heights.get(week).copied().unwrap_or(0.0))
        }
    }

    /// Gives how high the week has to be.
    fn add_events(&self, week: usize, days: &[Day]) -> f64 {
        let bars = bars(days);
        let spans: Vec<_> = bars.iter().map(|bar| (bar.from, bar.to)).collect();
        let lines = lines(&spans);
        let first = HEADER + if week == 0 { NAMES } else { 0.0 };
        let mut lowest = LOWEST;
        for (column, day) in days.iter().enumerate() {
            let mut top = first;
            let mut hidden = 0;
            let here = |line: usize| {
                let mut all = bars.iter().zip(&lines);
                all.find(|(bar, at)| **at == line && (bar.from..=bar.to).contains(&column))
            };
            let last = (0..bars.len()).rev().find(|line| here(*line).is_some());
            for line in 0..last.map_or(0, |last| last + 1) {
                let bar = here(line).map(|(bar, _)| bar);
                if line >= LINES {
                    hidden += usize::from(bar.is_some());
                    continue;
                }
                top += match bar {
                    Some(bar) if bar.from == column => {
                        let height = if bar.is_over_days() { BAR } else { CHIP };
                        self.add_event(week, bar, top + MARGIN, height);
                        height + 2.0 * MARGIN + GAP
                    }
                    // Only the space, also where an event of the day before goes on.
                    _ => CHIP + GAP,
                };
            }
            if hidden > 0 {
                self.add_more(week, column, day.date, hidden, top);
                top += MORE + GAP;
            }
            lowest = lowest.max(top - GAP + 5.0);
        }
        lowest
    }

    fn add_event(&self, week: usize, bar: &Bar, top: f64, height: f64) {
        let button = event_button(bar);
        let (from, count) = (bar.from as f64, (bar.to - bar.from + 1) as f64);
        let place = self.place(week);
        self.stage.add(&button, move |width, all| {
            let day = width / 7.0;
            // Between the lines and the space inside them, and ten less at the end.
            let width = count * (day - 9.0) - 10.0;
            [day * from + 5.0, place(all).0 + top, width, height]
        });
    }

    /// Says how many events have no line, and opens the day.
    fn add_more(&self, week: usize, column: usize, date: CivilDate, count: usize, top: f64) {
        let events = if count == 1 { "event" } else { "events" };
        let more = gtk::Button::builder()
            .css_name("cal-more")
            .label(format!("+ {count} {events}"))
            .action_name("win.show-week")
            .action_target(&day_target(date))
            .build();
        let spoken = format!("{count} more {events}, {}", text(date, "%A %-d %B"));
        // Otherwise its own label counts, which is without the day.
        more.reset_relation(gtk::AccessibleRelation::LabelledBy);
        more.update_property(&[accessible::Property::Label(&spoken)]);
        let place = self.place(week);
        self.stage.add(&more, move |width, all| {
            let day = width / 7.0;
            let left = day * column as f64 + 5.0;
            [left, place(all).0 + top, day - 10.0, MORE]
        });
    }
}

impl Bar {
    /// Whether it is on more than one day, which can be before or after the week.
    fn is_over_days(&self) -> bool {
        let (first, last) = dates(&self.event);
        first != last
    }
}

fn dates(event: &DayEvent) -> (CivilDate, CivilDate) {
    match &event.occurrence.span {
        EventSpan::AllDay {
            first_day,
            last_day,
        } => (*first_day, *last_day),
        EventSpan::Timed { start, end, .. } => (start.date, end.date.max(start.date)),
    }
}

/// The events of a week in the order in which they get their lines.
fn bars(days: &[Day]) -> Vec<Bar> {
    let mut bars: Vec<Bar> = Vec::new();
    for (column, day) in days.iter().enumerate() {
        for event in &day.events {
            let known = bars
                .iter_mut()
                .find(|bar| bar.event.occurrence.id == event.occurrence.id);
            match known {
                Some(bar) => bar.to = column,
                None => bars.push(Bar {
                    event: event.clone(),
                    from: column,
                    to: column,
                }),
            }
        }
    }
    bars.sort_by_key(|bar| {
        let (first, last) = dates(&bar.event);
        let time = match &bar.event.occurrence.span {
            EventSpan::Timed { start, .. } => start.hour * 60 + start.minute,
            EventSpan::AllDay { .. } => 0,
        };
        (first, std::cmp::Reverse(last), time)
    });
    bars
}

fn day_button(date: CivilDate, is_today: bool, has_name: bool) -> gtk::Button {
    let picture = Painted::new(0, 0, move |day, snapshot| {
        let (width, height) = (f64::from(day.width()), f64::from(day.height()));
        // The line above the week, and then a frame around the day.
        snapshot.append_color(&color(crate::paint::FRAME), &rect(0.0, 0.0, width, 1.0));
        let grid = color(GRID);
        for area in [
            rect(0.0, 1.0, width, 1.0),
            rect(0.0, height - 1.0, width, 1.0),
            rect(0.0, 2.0, 1.0, height - 3.0),
            rect(width - 1.0, 2.0, 1.0, height - 3.0),
        ] {
            snapshot.append_color(&grid, &area);
        }
        let mut top = 8.0;
        if has_name {
            let name = text(date, "%a").to_uppercase();
            let name = line(day, &name, WEEKDAY, false, None);
            let left = (width - name.width()) / 2.0;
            name.draw(snapshot, left, top, &color(DAY_TEXT));
            top += NAMES;
        }
        let number_color = if is_today {
            let circle = rect(width / 2.0 - 12.0, top, 24.0, 24.0);
            draw_box(snapshot, circle, 12.0, &color(PRIMARY_STRONG), None);
            WHITE
        } else {
            MUTED
        };
        let number = line(day, &date.day.to_string(), NUMBER, false, None);
        let left = (width - number.width()) / 2.0;
        number.draw(snapshot, left, top + 3.0, &color(number_color));
    });
    let button = gtk::Button::builder()
        .css_name("cal-day")
        .child(&picture)
        .action_name("win.show-week")
        .action_target(&day_target(date))
        .build();
    let spoken = text(date, "%A %-d %B %Y");
    let spoken = if is_today {
        format!("{spoken}, Today")
    } else {
        spoken
    };
    button.update_property(&[accessible::Property::Label(&spoken)]);
    button
}

fn event_button(bar: &Bar) -> gtk::Button {
    let is_over_days = bar.is_over_days();
    let start = bar.event.start_text().filter(|_| !is_over_days);
    let title = bar.event.shown_title();
    let text_color = bar.event.text_color();
    let picture = Painted::new(0, 0, move |chip, snapshot| {
        let (width, height) = (f64::from(chip.width()), f64::from(chip.height()));
        let top = (height - TITLE.line) / 2.0;
        let mut left = 6.0;
        if let Some(start) = &start {
            let start = line(chip, start, TITLE, true, None);
            start.draw(snapshot, left, top, &text_color);
            left += start.width() + 4.0;
        }
        line(chip, &title, TITLE, false, Some(width - left - 6.0)).draw(
            snapshot,
            left,
            top,
            &text_color,
        );
    });
    let button = bar.event.button(&picture);
    button.add_css_class(if is_over_days { "long" } else { "short" });
    button
}

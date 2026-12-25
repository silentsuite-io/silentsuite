use std::cell::{Cell, RefCell};
use std::collections::HashMap;
use std::rc::Rc;

use gtk::prelude::*;
use gtk::{gdk, glib};
use silentsuite_core::{CivilDate, EventSpan};

use crate::dates::time_text;
use crate::event::{day_label, dim_label, title_label, Day, DayEvent};
use crate::month::on_double_click;

const HOUR: i32 = 48;
/// The width of the clock times on the left.
const GUTTER: i32 = 60;

pub struct WeekView {
    pub root: gtk::Box,
    headings: gtk::Box,
    all_day: gtk::Box,
    lines: gtk::DrawingArea,
    overlay: gtk::Overlay,
    blocks: RefCell<HashMap<gtk::Widget, Block>>,
    dates: RefCell<Vec<CivilDate>>,
}

/// Where an event sits: its day, minutes from midnight, and a lane beside the events it overlaps.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct Block {
    column: i32,
    start: i32,
    end: i32,
    lane: i32,
    lanes: i32,
}

impl WeekView {
    pub fn new() -> Rc<Self> {
        let view = Rc::new(Self {
            root: gtk::Box::new(gtk::Orientation::Vertical, 0),
            headings: columns(),
            all_day: columns(),
            lines: gtk::DrawingArea::builder()
                .content_height(24 * HOUR)
                .hexpand(true)
                .build(),
            overlay: gtk::Overlay::new(),
            blocks: RefCell::default(),
            dates: RefCell::default(),
        });
        view.overlay.set_child(Some(&view.lines));
        view.lines.set_draw_func(draw_lines);
        for hour in 0..24 {
            let label = dim_label(&time_text(hour, 0));
            label.add_css_class("caption");
            label.set_accessible_role(gtk::AccessibleRole::Presentation);
            label.set_halign(gtk::Align::Start);
            label.set_valign(gtk::Align::Start);
            label.set_xalign(1.0);
            label.set_width_request(GUTTER - 8);
            label.set_margin_top(hour * HOUR);
            view.overlay.add_overlay(&label);
        }
        view.overlay.connect_get_child_position(glib::clone!(
            #[weak]
            view,
            #[upgrade_or]
            None,
            move |_, child| view.place(child)
        ));
        on_double_click(
            &view.lines,
            glib::clone!(
                #[weak]
                view,
                #[upgrade_or]
                None,
                move |x| view.day_at(x)
            ),
        );

        // A scroll bar beside the columns would push them out of line with the days.
        let scroller = gtk::ScrolledWindow::builder()
            .hscrollbar_policy(gtk::PolicyType::Never)
            .vscrollbar_policy(gtk::PolicyType::External)
            .vexpand(true)
            .child(&view.overlay)
            .build();
        // Opens at eight in the morning.
        let is_scrolled = Cell::new(false);
        scroller.vadjustment().connect_changed(move |scroll| {
            if scroll.upper() > scroll.page_size() && !is_scrolled.replace(true) {
                let scroll = scroll.clone();
                glib::idle_add_local_once(move || scroll.set_value(f64::from(8 * HOUR)));
            }
        });
        let all_day = gtk::ScrolledWindow::builder()
            .hscrollbar_policy(gtk::PolicyType::Never)
            .vscrollbar_policy(gtk::PolicyType::External)
            .propagate_natural_height(true)
            .max_content_height(120)
            .child(&view.all_day)
            .build();
        view.root.append(&view.headings);
        view.root.append(&all_day);
        view.root
            .append(&gtk::Separator::new(gtk::Orientation::Horizontal));
        view.root.append(&scroller);
        view
    }

    pub fn draw(&self, days: &[Day], today: CivilDate) {
        self.dates
            .replace(days.iter().map(|day| day.date).collect());
        for row in [&self.headings, &self.all_day] {
            while let Some(child) = row.first_child() {
                row.remove(&child);
            }
        }
        let old: Vec<_> = self.blocks.borrow_mut().drain().collect();
        for (button, _) in old {
            self.overlay.remove_overlay(&button);
        }

        for (column, day) in days.iter().enumerate() {
            self.headings.append(&day_label(day.date, "%a %-d", today));
            let all_day = gtk::Box::new(gtk::Orientation::Vertical, 0);
            for event in day.events.iter().filter(|event| event.is_all_day()) {
                all_day.append(&event.line());
            }
            self.all_day.append(&all_day);
            for (event, mut block) in blocks(&day.events) {
                block.column = column as i32;
                let button = button(event, block);
                // The place first: the overlay asks for it.
                self.blocks
                    .borrow_mut()
                    .insert(button.clone().upcast(), block);
                self.overlay.add_overlay(&button);
            }
        }
    }

    fn place(&self, child: &gtk::Widget) -> Option<gdk::Rectangle> {
        let block = *self.blocks.borrow().get(child)?;
        let column = f64::from(self.lines.width() - GUTTER) / 7.0;
        let lane = column / f64::from(block.lanes);
        let x = f64::from(GUTTER)
            + column * f64::from(block.column)
            + lane * f64::from(block.lane)
            + 2.0;
        let (narrowest, ..) = child.measure(gtk::Orientation::Horizontal, -1);
        let width = (lane as i32 - 3).max(narrowest);
        let (lowest, ..) = child.measure(gtk::Orientation::Vertical, width);
        let height = ((block.end.min(24 * 60) - block.start) * HOUR / 60 - 1).max(lowest);
        let y = block.start * HOUR / 60 + 1;
        Some(gdk::Rectangle::new(x as i32, y, width, height))
    }

    fn day_at(&self, x: f64) -> Option<CivilDate> {
        let x = x - f64::from(GUTTER);
        if x < 0.0 {
            return None;
        }
        let column = x * 7.0 / f64::from(self.lines.width() - GUTTER);
        self.dates.borrow().get(column as usize).copied()
    }
}

/// A row in line with the seven days below it.
fn columns() -> gtk::Box {
    gtk::Box::builder()
        .homogeneous(true)
        .margin_start(GUTTER)
        .build()
}

fn draw_lines(area: &gtk::DrawingArea, context: &gtk::cairo::Context, width: i32, height: i32) {
    let color = area.color();
    let [red, green, blue] = [color.red(), color.green(), color.blue()].map(f64::from);
    context.set_source_rgba(red, green, blue, 0.15);
    let (width, height, gutter) = (f64::from(width), f64::from(height), f64::from(GUTTER));
    for hour in 1..24 {
        context.rectangle(gutter, f64::from(hour * HOUR), width - gutter, 1.0);
    }
    for column in 0..7 {
        let x = gutter + (width - gutter) / 7.0 * f64::from(column);
        context.rectangle(x.floor(), 0.0, 1.0, height);
    }
    // It fails only when the window's surface is gone.
    let _ = context.fill();
}

fn button(event: &DayEvent, block: Block) -> gtk::Button {
    let text = gtk::Box::new(gtk::Orientation::Vertical, 0);
    let title = gtk::Box::builder().spacing(4).build();
    if event.occurrence.waiting {
        title.append(&event.dot());
    }
    title.append(&title_label(event.title()));
    text.append(&title);
    if let Some(time) = event.start_text().filter(|_| block.end - block.start >= 45) {
        let time = dim_label(&time);
        time.set_xalign(0.0);
        time.set_ellipsize(gtk::pango::EllipsizeMode::End);
        text.append(&time);
    }
    let color = event.color_class();
    let button = gtk::Button::builder()
        .child(&text)
        .tooltip_text(event.title())
        .css_classes(["flat", "event-block", color.as_str()])
        .build();
    event.connect(&button);
    button
}

/// The timed events of one day, each with its place in the first column.
fn blocks(events: &[DayEvent]) -> Vec<(&DayEvent, Block)> {
    let mut timed: Vec<_> = events
        .iter()
        .filter_map(|event| minutes(event).map(|(start, end)| (event, start, end)))
        .collect();
    timed.sort_by_key(|&(_, start, end)| (start, -end));
    let spans: Vec<_> = timed.iter().map(|&(_, start, end)| (start, end)).collect();
    timed
        .into_iter()
        .zip(lanes(&spans))
        .map(|((event, start, end), (lane, lanes))| {
            let block = Block {
                column: 0,
                start,
                end,
                lane,
                lanes,
            };
            (event, block)
        })
        .collect()
}

fn minutes(event: &DayEvent) -> Option<(i32, i32)> {
    let EventSpan::Timed { start, end, .. } = &event.occurrence.span else {
        return None;
    };
    let first = if start.date == event.day {
        start.hour * 60 + start.minute
    } else {
        0
    };
    let last = if end.date == event.day {
        end.hour * 60 + end.minute
    } else {
        24 * 60
    };
    // Tall enough for one line of text, also in the hour a clock change repeats.
    Some((first, last.max(first + 24)))
}

/// A lane for each span, and how many lanes there are where it is. `spans` are sorted by start.
fn lanes(spans: &[(i32, i32)]) -> Vec<(i32, i32)> {
    let mut placed: Vec<(i32, i32)> = Vec::new();
    let mut ends: Vec<i32> = Vec::new();
    let mut group = 0;
    for &(start, end) in spans {
        if ends.iter().all(|&end| end <= start) {
            // Nothing here overlaps what came before.
            finish(&mut placed[group..], &mut ends);
            group = placed.len();
        }
        let lane = ends.iter().position(|&end| end <= start);
        let lane = lane.unwrap_or_else(|| {
            ends.push(0);
            ends.len() - 1
        });
        ends[lane] = end;
        placed.push((lane as i32, 0));
    }
    finish(&mut placed[group..], &mut ends);
    placed
}

fn finish(group: &mut [(i32, i32)], ends: &mut Vec<i32>) {
    for (_, lanes) in group {
        *lanes = ends.len() as i32;
    }
    ends.clear();
}

#[cfg(test)]
mod tests {
    use super::lanes;

    #[test]
    fn overlapping_events_share_the_width() {
        assert_eq!(lanes(&[]), []);
        assert_eq!(lanes(&[(0, 60), (60, 120)]), [(0, 1), (0, 1)]);
        // The third takes the lane the second left. The last stands alone.
        assert_eq!(
            lanes(&[(0, 180), (0, 60), (60, 120), (180, 240)]),
            [(0, 2), (1, 2), (1, 2), (0, 1)]
        );
    }
}

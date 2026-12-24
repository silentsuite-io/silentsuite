use std::cell::{Cell, RefCell};
use std::rc::Rc;

use adw::prelude::*;
use gtk::{accessible, glib};
use silentsuite_core::CivilDate;

use crate::dates::text;
use crate::event::{day_label, day_target, Day, DayEvent};

pub struct MonthView {
    pub root: gtk::Box,
    weekdays: gtk::Box,
    /// Empty. It has the size of the grid without asking for any, so the weeks share the height
    /// evenly and a day with many events shows as many as fit.
    space: gtk::DrawingArea,
    weeks: adw::Bin,
    shown: RefCell<Option<Shown>>,
    height: Cell<i32>,
}

struct Shown {
    days: Vec<Day>,
    /// Any day of the month.
    date: CivilDate,
    today: CivilDate,
}

impl MonthView {
    pub fn new() -> Rc<Self> {
        let view = Rc::new(Self {
            root: gtk::Box::new(gtk::Orientation::Vertical, 0),
            weekdays: gtk::Box::builder().homogeneous(true).build(),
            space: gtk::DrawingArea::builder()
                .hexpand(true)
                .vexpand(true)
                .build(),
            weeks: adw::Bin::new(),
            shown: RefCell::default(),
            height: Cell::default(),
        });
        let overlay = gtk::Overlay::builder().child(&view.space).build();
        overlay.add_overlay(&view.weeks);
        overlay.set_clip_overlay(&view.weeks, true);
        view.root.append(&view.weekdays);
        view.root.append(&overlay);
        view.space.connect_resize(glib::clone!(
            #[weak]
            view,
            move |_, _, height| {
                if view.height.replace(height) != height {
                    // Not now: the widgets are being given their places.
                    glib::idle_add_local_once(move || view.fill());
                }
            }
        ));
        view
    }

    pub fn draw(&self, days: Vec<Day>, date: CivilDate, today: CivilDate) {
        while let Some(child) = self.weekdays.first_child() {
            self.weekdays.remove(&child);
        }
        for day in &days[..7] {
            let label = gtk::Label::builder()
                .label(text(day.date, "%a"))
                .css_classes(["weekday", "caption-heading", "dim-label"])
                .accessible_role(gtk::AccessibleRole::Presentation)
                .build();
            self.weekdays.append(&label);
        }
        self.shown.replace(Some(Shown { days, date, today }));
        self.fill();
    }

    fn fill(&self) {
        let shown = self.shown.borrow();
        let Some(shown) = shown.as_ref().filter(|_| self.height.get() > 0) else {
            return;
        };
        let grid = gtk::Grid::builder()
            .column_homogeneous(true)
            .row_homogeneous(true)
            .build();
        let height = self.height.get() / (shown.days.len() as i32 / 7);
        for (index, day) in shown.days.iter().enumerate() {
            let cell = cell(day, shown, height);
            grid.attach(&cell, index as i32 % 7, index as i32 / 7, 1, 1);
        }
        self.weeks.set_child(Some(&grid));
    }
}

fn cell(day: &Day, shown: &Shown, height: i32) -> gtk::Box {
    let cell = gtk::Box::builder()
        .orientation(gtk::Orientation::Vertical)
        .overflow(gtk::Overflow::Hidden)
        .css_classes(["month-cell"])
        .build();
    if day.date.month != shown.date.month {
        cell.add_css_class("other-month");
    }
    let number = day_label(day.date, "%-d", shown.today);
    number.set_halign(gtk::Align::Start);
    cell.append(&number);

    let lines: Vec<_> = day.events.iter().map(DayEvent::line).collect();
    let fitting = lines.first().map_or(0, |line| {
        // Two pixels are the cell's border and padding.
        (height - natural_height(&number) - 2) / natural_height(line).max(1)
    });
    let fitting = usize::try_from(fitting).unwrap_or(0).max(1);
    let visible = if lines.len() > fitting {
        fitting - 1
    } else {
        lines.len()
    };
    for line in &lines[..visible] {
        cell.append(line);
    }
    let hidden = lines.len() - visible;
    if hidden > 0 {
        let more = gtk::Button::builder()
            .label(format!("+{hidden}"))
            .css_classes(["flat", "event-line", "dim-label"])
            .action_name("win.show-week")
            .action_target(&day_target(day.date))
            .build();
        let spoken = format!("{hidden} more, {}", text(day.date, "%A %-d %B"));
        more.update_property(&[accessible::Property::Label(&spoken)]);
        cell.append(&more);
    }
    on_double_click(&cell, {
        let date = day.date;
        move |_| Some(date)
    });
    cell
}

fn natural_height(widget: &impl IsA<gtk::Widget>) -> i32 {
    widget.measure(gtk::Orientation::Vertical, -1).1
}

/// Creates an event on the day that `day` finds for the horizontal position.
pub fn on_double_click(
    widget: &impl IsA<gtk::Widget>,
    day: impl Fn(f64) -> Option<CivilDate> + 'static,
) {
    let click = gtk::GestureClick::new();
    click.connect_pressed(move |click, count, x, _| {
        if let (2, Some(day), Some(widget)) = (count, day(x), click.widget()) {
            // It fails only without a calendar to write to.
            let _ = widget.activate_action("win.new-on", Some(&day_target(day)));
        }
    });
    widget.add_controller(click);
}

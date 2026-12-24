use std::cell::Cell;
use std::collections::HashMap;
use std::rc::Rc;
use std::sync::Arc;

use gtk::glib;
use gtk::prelude::*;
use silentsuite_core::{
    device_zone, Calendar, CivilDate, CoreClient, CoreError, DayEvents, EventSpan, Occurrence,
};

const WEEKS: i32 = 6;
const EVENTS_IN_A_CELL: usize = 3;

pub struct MonthView {
    client: Arc<CoreClient>,
    today: CivilDate,
    /// Year and month.
    shown: Cell<(i32, i32)>,
    title: gtk::Label,
    grid: gtk::Grid,
    /// One box for each day, row by row.
    cells: Vec<gtk::Box>,
}

impl MonthView {
    pub fn new(client: Arc<CoreClient>, today: CivilDate) -> Rc<Self> {
        let grid = gtk::Grid::builder()
            .column_homogeneous(true)
            .hexpand(true)
            .vexpand(true)
            .build();
        for column in 0..7 {
            // 1 June 2026 is a Monday.
            let weekday = date(2026, 6, 1 + column);
            let label = gtk::Label::builder()
                .label(text(&weekday, "%a"))
                .margin_top(6)
                .margin_bottom(6)
                .css_classes(["caption-heading", "dim-label"])
                .build();
            grid.attach(&label, column, 0, 1, 1);
        }
        let mut cells = Vec::new();
        for row in 1..=WEEKS {
            for column in 0..7 {
                let cell = gtk::Box::builder()
                    .orientation(gtk::Orientation::Vertical)
                    .spacing(2)
                    .vexpand(true)
                    .css_classes(["month-cell"])
                    .build();
                grid.attach(&cell, column, row, 1, 1);
                cells.push(cell);
            }
        }
        Rc::new(Self {
            client,
            today,
            shown: Cell::new((today.year, today.month)),
            title: gtk::Label::builder().css_classes(["title"]).build(),
            grid,
            cells,
        })
    }

    pub fn title(&self) -> &gtk::Label {
        &self.title
    }

    pub fn grid(&self) -> &gtk::Grid {
        &self.grid
    }

    pub fn move_by(self: &Rc<Self>, months: i32) {
        let (year, month) = self.shown.get();
        let index = year * 12 + month - 1 + months;
        self.shown
            .set((index.div_euclid(12), index.rem_euclid(12) + 1));
        self.refresh();
    }

    pub fn show_today(self: &Rc<Self>) {
        self.shown.set((self.today.year, self.today.month));
        self.refresh();
    }

    pub fn refresh(self: &Rc<Self>) {
        let view = self.clone();
        glib::spawn_future_local(async move {
            let shown = view.shown.get();
            let loaded = view.load(shown).await;
            // The user may have moved on while the core worked.
            if view.shown.get() != shown {
                return;
            }
            match loaded {
                Ok((calendars, days)) => view.draw(shown, &calendars, &days),
                Err(error) => glib::g_warning!("silentsuite", "cannot show the month: {error}"),
            }
        });
    }

    async fn load(
        &self,
        (year, month): (i32, i32),
    ) -> Result<(Vec<Calendar>, Vec<DayEvents>), CoreError> {
        let first = date(year, month, 1);
        let monday = first
            .add_days(1 - first.day_of_week())
            .expect("the month is in range");
        let monday = CivilDate {
            year: monday.year(),
            month: monday.month(),
            day: monday.day_of_month(),
        };
        let calendars = self.client.calendars().await?;
        let days = self.client.days(monday, WEEKS * 7, device_zone()).await?;
        Ok((calendars, days))
    }

    fn draw(&self, (year, month): (i32, i32), calendars: &[Calendar], days: &[DayEvents]) {
        self.title.set_label(&text(&date(year, month, 1), "%OB %Y"));
        let colors: HashMap<&str, &str> = calendars
            .iter()
            .map(|calendar| (calendar.id.as_str(), calendar.color.as_str()))
            .collect();
        for (cell, day) in self.cells.iter().zip(days) {
            while let Some(child) = cell.first_child() {
                cell.remove(&child);
            }
            let number = gtk::Label::builder()
                .label(day.date.day.to_string())
                .halign(gtk::Align::Start)
                .css_classes(["month-day", "numeric"])
                .build();
            if day.date == self.today {
                number.add_css_class("today");
            } else if day.date.month != month {
                number.add_css_class("dim-label");
            }
            cell.append(&number);
            for event in day.occurrences.iter().take(EVENTS_IN_A_CELL) {
                let color = colors
                    .get(event.calendar_id.as_str())
                    .copied()
                    .unwrap_or("#808080");
                cell.append(&event_label(event, day.date, color));
            }
            let hidden = day.occurrences.len().saturating_sub(EVENTS_IN_A_CELL);
            if hidden > 0 {
                let more = gtk::Label::builder()
                    .label(format!("+{hidden}"))
                    .halign(gtk::Align::Start)
                    .css_classes(["caption", "dim-label"])
                    .build();
                cell.append(&more);
            }
        }
    }
}

fn event_label(event: &Occurrence, day: CivilDate, color: &str) -> gtk::Label {
    let time = match &event.span {
        EventSpan::Timed { start, .. } if start.date == day => {
            format!("{:02}:{:02} ", start.hour, start.minute)
        }
        _ => String::new(),
    };
    gtk::Label::builder()
        .label(format!(
            "<span foreground=\"{color}\">●</span> {time}{}",
            glib::markup_escape_text(&event.title)
        ))
        .use_markup(true)
        .tooltip_text(event.title.as_str())
        .halign(gtk::Align::Start)
        .ellipsize(gtk::pango::EllipsizeMode::End)
        .css_classes(["caption"])
        .build()
}

fn date(year: i32, month: i32, day: i32) -> glib::DateTime {
    glib::DateTime::from_utc(year, month, day, 0, 0, 0.0).expect("the month is in range")
}

fn text(date: &glib::DateTime, format: &str) -> glib::GString {
    date.format(format).expect("the format is valid")
}

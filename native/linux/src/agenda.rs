use std::cell::{Cell, RefCell};
use std::rc::Rc;

use gtk::prelude::*;
use gtk::{accessible, glib};
use silentsuite_core::CivilDate;

use crate::dates::text;
use crate::event::{dim_label, title_label, Day, DayEvent};

/// The month as a list. The arrow keys and Return reach every event here.
pub struct AgendaView {
    pub root: gtk::Stack,
    list: gtk::ListBox,
    scroller: gtk::ScrolledWindow,
    /// The day of each row.
    dates: RefCell<Vec<CivilDate>>,
    /// The first day of the month that was scrolled to its place.
    scrolled: Cell<Option<CivilDate>>,
}

impl AgendaView {
    pub fn new() -> Rc<Self> {
        let list = gtk::ListBox::builder()
            .selection_mode(gtk::SelectionMode::None)
            .css_classes(["agenda"])
            .build();
        list.update_property(&[accessible::Property::Label("Agenda")]);
        let clamp = adw::Clamp::builder().maximum_size(800).child(&list).build();
        let view = Rc::new(Self {
            root: gtk::Stack::new(),
            list,
            scroller: gtk::ScrolledWindow::builder()
                .hscrollbar_policy(gtk::PolicyType::Never)
                .child(&clamp)
                .build(),
            dates: RefCell::default(),
            scrolled: Cell::default(),
        });
        let empty = adw::StatusPage::builder()
            .icon_name("x-office-calendar-symbolic")
            .title("No Events")
            .build();
        view.root.add_named(&view.scroller, Some("list"));
        view.root.add_named(&empty, Some("empty"));
        view.list.set_header_func(glib::clone!(
            #[weak]
            view,
            move |row, before| view.set_header(row, before)
        ));
        view
    }

    pub fn draw(&self, days: &[Day], today: CivilDate) {
        let events = || days.iter().flat_map(|day| &day.events);
        // The list asks for the headers while it is filled.
        self.dates
            .replace(events().map(|event| event.day).collect());
        self.list.remove_all();
        for event in events() {
            self.list.append(&row(event));
        }
        let is_empty = self.dates.borrow().is_empty();
        self.root
            .set_visible_child_name(if is_empty { "empty" } else { "list" });

        if !is_empty && self.scrolled.replace(Some(days[0].date)) != Some(days[0].date) {
            let next = self.dates.borrow().iter().position(|&day| day >= today);
            self.scroll_to(next.unwrap_or(0) as i32);
        }
    }

    fn set_header(&self, row: &gtk::ListBoxRow, before: Option<&gtk::ListBoxRow>) {
        let dates = self.dates.borrow();
        let date = |row: &gtk::ListBoxRow| dates.get(usize::try_from(row.index()).ok()?).copied();
        let day = date(row);
        if day.is_none() || day == before.and_then(date) {
            row.set_header(None::<&gtk::Widget>);
        } else if let Some(day) = day {
            let label = gtk::Label::builder()
                .label(text(day, "%A %-d %B"))
                .xalign(0.0)
                .css_classes(["agenda-day", "heading"])
                .accessible_role(gtk::AccessibleRole::Heading)
                .build();
            label.update_property(&[accessible::Property::Level(2)]);
            row.set_header(Some(&label));
        }
    }

    /// Brings the heading above the row to the top.
    fn scroll_to(&self, index: i32) {
        let frames = Cell::new(0);
        let scroll = self.scroller.vadjustment();
        self.list.add_tick_callback(move |list, _| {
            // The rows have a place only after the first frame.
            if frames.replace(frames.get() + 1) < 2 {
                return glib::ControlFlow::Continue;
            }
            let header = list.row_at_index(index).and_then(|row| row.header());
            if let Some(place) = header.and_then(|header| header.compute_bounds(list)) {
                scroll.set_value(f64::from(place.y()));
            }
            glib::ControlFlow::Break
        });
    }
}

fn row(event: &DayEvent) -> gtk::ListBoxRow {
    let line = gtk::Box::builder()
        .spacing(8)
        .css_classes(["agenda-event"])
        .build();
    let time = event.start_text().unwrap_or_else(|| {
        let text = if event.is_all_day() { "All Day" } else { "" };
        text.to_owned()
    });
    let time = dim_label(&time);
    time.set_xalign(1.0);
    time.set_width_chars(8);
    line.append(&time);
    line.append(&event.dot());
    line.append(&title_label(event.title()));
    let location = title_label(&event.occurrence.location);
    location.add_css_class("dim-label");
    location.set_hexpand(true);
    line.append(&location);
    if event.occurrence.repeats {
        line.append(
            &gtk::Image::builder()
                .icon_name("media-playlist-repeat-symbolic")
                .css_classes(["dim-label"])
                .build(),
        );
    }
    let row = gtk::ListBoxRow::builder().child(&line).build();
    event.connect(&row);
    row
}

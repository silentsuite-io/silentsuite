//! The week: its days, the events that last whole days, and the hours with the others.

use std::cell::{Cell, OnceCell, RefCell};
use std::rc::Rc;

use gtk::pango::Weight;
use gtk::prelude::*;
use gtk::{accessible, gdk, glib, gsk};
use silentsuite_core::{CivilDate, CivilDateTime, EventSpan};

use crate::dates::{clock, day_hours, seconds, text, time_range, time_text, twelve_hours};
use crate::event::{Day, DayEvent};
use crate::layout::{columns, lines, Hours};
use crate::paint::{self, color, font, line, rect, Font, Painted, Stage};

/// The width of the clock times on the left.
const GUTTER: f64 = 75.0;
/// The names and the numbers of the days.
const HEADINGS: f64 = 94.0;
const BAR: f64 = 20.0;
const BAR_STEP: f64 = 22.0;
/// How far the tip of a bar that goes on reaches.
const TIP: f64 = 10.0;
const DAY: i32 = 24 * 60;
/// How near the end of an event the pointer takes the end and not the event.
const EDGE: f64 = 6.0;
/// How near the edge a dragged event makes the hours scroll.
const SCROLL_ZONE: f64 = 50.0;

const SMALL: Font = font(12.0, Weight::Normal, 18.0);
const NAME: Font = font(12.0, Weight::Medium, 18.0);
const NAME_TODAY: Font = font(12.0, Weight::Bold, 18.0);
const NUMBER: Font = font(20.0, Weight::Medium, 30.0);
const BAR_TITLE: Font = font(12.0, Weight::Semibold, 18.0);
const TITLE: Font = font(11.52, Weight::Semibold, 13.248);
const TIME: Font = font(11.52, Weight::Medium, 15.0);
const TINY_TITLE: Font = font(10.88, Weight::Semibold, 11.424);
const TINY_TIME: Font = font(10.88, Weight::Medium, 11.424);
const GHOST_TITLE: Font = font(11.0, Weight::Semibold, 11.0);
const GHOST_EDGE: Font = font(11.0, Weight::Medium, 11.0);
const GHOST_TIME: Font = font(10.0, Weight::Medium, 10.0);

/// What the user did with the pointer.
pub enum Drawn {
    New(CivilDateTime, CivilDateTime),
    /// The event at another time.
    Changed(Box<DayEvent>, CivilDateTime, CivilDateTime),
}

pub struct WeekView {
    pub root: gtk::Box,
    head: Stage,
    grid: Stage,
    scroller: gtk::ScrolledWindow,
    /// The height of the days above the hours.
    head_height: Rc<Cell<f64>>,
    hours: Rc<Cell<Hours>>,
    shown: RefCell<Vec<Day>>,
    now: Rc<Cell<Option<CivilDateTime>>>,
    now_line: Painted,
    blocks: RefCell<Vec<Block>>,
    drag: RefCell<Option<Drag>>,
    ghost: Painted,
    ghost_place: Rc<Cell<[f64; 4]>>,
    ghost_text: Rc<RefCell<Ghost>>,
    listener: OnceCell<Box<dyn Fn(Drawn)>>,
}

/// An event in the hours: its day, minutes from midnight, and a column beside those it overlaps.
#[derive(Clone)]
struct Block {
    event: DayEvent,
    day: usize,
    start: i32,
    end: i32,
    column: i32,
    columns: i32,
    /// It is on one day only.
    can_move: bool,
}

#[derive(Clone)]
enum Grip {
    Empty,
    Event(Block),
    End(Block),
}

#[derive(Clone)]
struct Drag {
    grip: Grip,
    from: (f64, f64),
    /// Where the pointer is, down from the top of what can be seen.
    pointer: (f64, f64),
    /// It has gone far enough to be more than a click.
    is_moving: bool,
    result: Option<(CivilDateTime, CivilDateTime)>,
}

/// What is drawn while something is dragged.
#[derive(Default)]
struct Ghost {
    kind: GhostKind,
    title: String,
    start: String,
    end: String,
}

#[derive(Clone, Copy, Default, PartialEq)]
enum GhostKind {
    #[default]
    New,
    Move,
    End,
}

impl WeekView {
    pub fn new() -> Rc<Self> {
        let head_height = Rc::new(Cell::new(HEADINGS));
        let height = head_height.clone();
        let head = Stage::new(Painted::new(0, 0, move |head, snapshot| {
            draw_head_lines(head, snapshot, height.get());
        }));
        let hours = Rc::new(Cell::new(Hours::new(day_hours(), None, 0)));
        let drawn = hours.clone();
        let grid = Stage::new(Painted::new(0, 0, move |grid, snapshot| {
            draw_hours(grid, snapshot, drawn.get());
        }));
        grid.root.add_css_class("cal-hours");
        // GTK would scroll to an event that was just drawn before it has its place, so
        // `show_focused` does it.
        let viewport = gtk::Viewport::builder()
            .scroll_to_focus(false)
            .child(&grid.root)
            .build();
        let scroller = gtk::ScrolledWindow::builder()
            .hscrollbar_policy(gtk::PolicyType::Never)
            .vscrollbar_policy(gtk::PolicyType::External)
            .vexpand(true)
            .child(&viewport)
            .build();
        let days = gtk::Box::builder()
            .orientation(gtk::Orientation::Vertical)
            .hexpand(true)
            .build();
        days.append(&head.root);
        days.append(&scroller);
        // Beside the days as well, as on the web.
        let bar = gtk::Scrollbar::new(gtk::Orientation::Vertical, gtk::Adjustment::NONE);
        bar.set_adjustment(Some(&scroll_position(&scroller, &head_height)));
        bar.set_accessible_role(gtk::AccessibleRole::Presentation);
        let root = gtk::Box::builder()
            .css_classes(["cal-frame"])
            .overflow(gtk::Overflow::Hidden)
            .build();
        root.append(&days);
        root.append(&bar);

        let ghost_text: Rc<RefCell<Ghost>> = Rc::default();
        let ghost_drawn = ghost_text.clone();
        let ghost = Painted::new(0, 0, move |ghost, snapshot| {
            draw_ghost(ghost, snapshot, &ghost_drawn.borrow());
        });
        ghost.set_can_target(false);

        let view = Rc::new(Self {
            root,
            head,
            grid,
            scroller,
            head_height,
            hours,
            shown: RefCell::default(),
            now: Rc::default(),
            now_line: now_line(),
            blocks: RefCell::default(),
            drag: RefCell::default(),
            ghost,
            ghost_place: Rc::default(),
            ghost_text,
            listener: OnceCell::new(),
        });
        view.scroller
            .vadjustment()
            .connect_page_size_notify(glib::clone!(
                #[weak]
                view,
                move |_| {
                    // Not now: the widgets are being given their places.
                    glib::idle_add_local_once(move || {
                        if view.hours.get() != view.fitting_hours() {
                            view.fill();
                        }
                    });
                }
            ));
        view.connect_pointer();
        view
    }

    /// Tells what the user drew.
    pub fn connect_drawn(&self, listener: impl Fn(Drawn) + 'static) {
        assert!(self.listener.set(Box::new(listener)).is_ok());
    }

    /// `now` is for the line at the current time.
    pub fn draw(&self, days: Vec<Day>, now: CivilDateTime) {
        self.shown.replace(days);
        self.now.set(Some(now));
        self.fill();
    }

    /// Moves the line. Nothing else is drawn anew.
    pub fn set_now(&self, now: CivilDateTime) {
        if self.now.get().is_some() {
            self.now.set(Some(now));
            self.show_now();
        }
    }

    fn show_now(&self) {
        let hours = self.hours.get();
        let minutes = self.now.get().map_or(0, minute);
        let is_shown = (hours.first * 60..hours.last * 60).contains(&minutes);
        self.now_line.set_visible(is_shown);
        self.grid.root.queue_allocate();
    }

    fn fitting_hours(&self) -> Hours {
        let blocks = self.blocks.borrow();
        let events = blocks.iter().map(|block| {
            let last = block.end / 60 + i32::from(block.end % 60 > 0);
            (block.start / 60, last.max(block.start / 60 + 1))
        });
        let events = events.reduce(|all, one| (all.0.min(one.0), all.1.max(one.1)));
        let space = self.scroller.vadjustment().page_size() + self.head_height.get();
        Hours::new(day_hours(), events, space as i32)
    }

    fn fill(&self) {
        self.cancel_drag();
        self.head.clear();
        self.grid.clear();
        let days = self.shown.borrow();
        let Some(now) = self.now.get().filter(|_| !days.is_empty()) else {
            return;
        };
        for (index, day) in days.iter().enumerate() {
            let heading = heading(day.date, day.date == now.date);
            self.head.add(&heading, move |width, _| {
                let day = day_width(width);
                [GUTTER + day * index as f64, 0.0, day, HEADINGS]
            });
        }
        let rows = self.add_bars(&days);
        let height = HEADINGS + bars_height(rows) + 7.0;
        self.head_height.set(height);
        self.head.ground.set_height(height as i32);

        let blocks: Vec<_> = days
            .iter()
            .enumerate()
            .flat_map(|(index, day)| blocks(index, &day.events))
            .collect();
        self.blocks.replace(blocks);
        let hours = self.fitting_hours();
        self.hours.set(hours);
        self.grid.ground.set_height(hours.total().round() as i32);
        self.grid.ground.queue_draw();
        for block in &*self.blocks.borrow() {
            let button = block_button(block);
            let (top, end) = (hours.top(block.start), hours.top(block.end));
            show_focused(&button, &self.scroller, top, end);
            let place = block.clone();
            self.grid
                .add(&button, move |width, _| place.place(width, hours));
        }
        if let Some(index) = days.iter().position(|day| day.date == now.date) {
            let now = self.now.clone();
            self.grid.add(&self.now_line, move |width, _| {
                let day = day_width(width);
                let left = GUTTER + day * index as f64 + 1.0;
                let top = hours.top(now.get().map_or(0, minute));
                [left - 4.0, top - 3.0, day + 3.0, 8.0]
            });
            self.show_now();
        }
        let place = self.ghost_place.clone();
        self.ghost.set_visible(false);
        self.grid.add(&self.ghost, move |_, _| place.get());
    }

    /// The events of whole days, on as many lines as they need.
    fn add_bars(&self, days: &[Day]) -> usize {
        let (first, last) = (days[0].date, days[days.len() - 1].date);
        let mut bars: Vec<(DayEvent, CivilDate, CivilDate)> = Vec::new();
        for event in days.iter().flat_map(|day| &day.events) {
            let EventSpan::AllDay {
                first_day,
                last_day,
            } = event.occurrence.span
            else {
                continue;
            };
            let is_known = bars
                .iter()
                .any(|(known, ..)| known.occurrence.id == event.occurrence.id);
            if !is_known {
                bars.push((event.clone(), first_day, last_day));
            }
        }
        bars.sort_by(|(_, start, end), (_, other_start, other_end)| {
            start.cmp(other_start).then(other_end.cmp(end))
        });
        let index = |date: CivilDate| days.iter().position(|day| day.date == date);
        let spans: Vec<_> = bars
            .iter()
            .map(|(_, start, end)| {
                let start = index(*start).unwrap_or(0);
                (start, index(*end).unwrap_or(days.len() - 1))
            })
            .collect();
        let lines = lines(&spans);
        for (((event, start, end), (from, to)), row) in bars.iter().zip(&spans).zip(&lines) {
            let (goes_back, goes_on) = (*start < first, *end > last);
            let (from, count, top) = (
                *from as f64,
                (to - from + 1) as f64,
                HEADINGS + BAR_STEP * *row as f64,
            );
            let before = if goes_back { TIP } else { 0.0 };
            let after = if goes_on { TIP } else { 0.0 };
            let bar = bar_button(event, goes_back, goes_on);
            self.head.add(&bar, move |width, _| {
                let day = day_width(width);
                let left = GUTTER + day * from + before;
                [left, top, day * count - 2.0 - before - after, BAR]
            });
            for (is_shown, is_left) in [(goes_back, true), (goes_on, false)] {
                if is_shown {
                    self.head.add(&tip(is_left), move |width, _| {
                        let day = day_width(width);
                        let left = GUTTER + day * from;
                        let end = left + day * count - 2.0 - TIP;
                        [if is_left { left } else { end }, top, TIP, BAR]
                    });
                }
            }
        }
        lines.iter().max().map_or(0, |last| last + 1)
    }
}

/// Clicks and drags.
impl WeekView {
    fn connect_pointer(self: &Rc<Self>) {
        // Before the buttons of the events, which get the click if nothing is dragged.
        let drag = gtk::GestureDrag::builder()
            .button(gdk::BUTTON_PRIMARY)
            .propagation_phase(gtk::PropagationPhase::Capture)
            .build();
        drag.connect_drag_begin(glib::clone!(
            #[weak(rename_to = view)]
            self,
            move |drag, x, y| view.begin(drag, x, y)
        ));
        drag.connect_drag_update(glib::clone!(
            #[weak(rename_to = view)]
            self,
            move |drag, _, _| view.update(drag)
        ));
        drag.connect_drag_end(glib::clone!(
            #[weak(rename_to = view)]
            self,
            move |_, _, _| view.end()
        ));
        drag.connect_cancel(glib::clone!(
            #[weak(rename_to = view)]
            self,
            move |_, _| view.cancel_drag()
        ));
        self.grid.root.add_controller(drag);

        let motion = gtk::EventControllerMotion::new();
        motion.connect_motion(glib::clone!(
            #[weak(rename_to = view)]
            self,
            move |_, x, y| {
                let cursor = match view.grip(x, y) {
                    Some(Grip::End(_)) => Some("ns-resize"),
                    Some(Grip::Event(block)) if block.can_move => Some("grab"),
                    _ => None,
                };
                if view.drag.borrow().is_none() {
                    view.grid.root.set_cursor_from_name(cursor);
                }
            }
        ));
        self.grid.root.add_controller(motion);
        // Only for this: the window would take the key as a shortcut before the hours get it.
        let keys = gtk::EventControllerKey::builder()
            .propagation_phase(gtk::PropagationPhase::Capture)
            .build();
        keys.connect_key_pressed(glib::clone!(
            #[weak(rename_to = view)]
            self,
            #[upgrade_or]
            glib::Propagation::Proceed,
            move |_, key, _, _| {
                if key == gdk::Key::Escape && view.drag.borrow().is_some() {
                    view.cancel_drag();
                    return glib::Propagation::Stop;
                }
                glib::Propagation::Proceed
            }
        ));
        self.root.connect_root_notify(move |root| {
            if let Some(window) = root.root() {
                if keys.widget().is_none() {
                    window.add_controller(keys.clone());
                }
            }
        });
    }

    fn grip(&self, x: f64, y: f64) -> Option<Grip> {
        let (width, hours) = (f64::from(self.grid.root.width()), self.hours.get());
        // The last one is on top.
        let blocks = self.blocks.borrow();
        let block = blocks.iter().rev().find(|block| {
            let [left, top, width, height] = block.place(width, hours);
            (left..left + width).contains(&x) && (top..top + height).contains(&y)
        });
        match block {
            Some(block) => {
                let [_, top, _, height] = block.place(width, hours);
                let is_end = block.can_move && y > top + height - EDGE;
                Some(if is_end {
                    Grip::End(block.clone())
                } else {
                    Grip::Event(block.clone())
                })
            }
            None => (x >= GUTTER).then_some(Grip::Empty),
        }
    }

    fn day_at(&self, x: f64) -> usize {
        let day = (x - GUTTER) / day_width(f64::from(self.grid.root.width()));
        (day.max(0.0) as usize).min(self.shown.borrow().len().max(1) - 1)
    }

    fn begin(&self, drag: &gtk::GestureDrag, x: f64, y: f64) {
        let grip = self.grip(x, y).filter(|grip| match grip {
            Grip::Empty | Grip::End(_) => true,
            Grip::Event(block) => block.can_move,
        });
        let Some(grip) = grip else {
            drag.set_state(gtk::EventSequenceState::Denied);
            return;
        };
        let scrolled = self.scroller.vadjustment().value();
        self.drag.replace(Some(Drag {
            grip,
            from: (x, y),
            pointer: (x, y - scrolled),
            is_moving: false,
            result: None,
        }));
    }

    fn update(self: &Rc<Self>, gesture: &gtk::GestureDrag) {
        let (Some((left, top)), Some((x, y))) = (gesture.start_point(), gesture.offset()) else {
            return;
        };
        let scrolled = self.scroller.vadjustment().value();
        {
            let mut drag = self.drag.borrow_mut();
            let Some(drag) = drag.as_mut() else { return };
            drag.pointer = (left + x, top + y - scrolled);
            if !drag.is_moving {
                let far = match drag.grip {
                    Grip::Empty => x.hypot(y) >= 10.0,
                    Grip::Event(_) => x.hypot(y) >= 5.0,
                    Grip::End(_) => y.abs() >= 5.0,
                };
                if !far {
                    return;
                }
                drag.is_moving = true;
                gesture.set_state(gtk::EventSequenceState::Claimed);
                self.scroll_at_the_edge();
            }
        }
        self.show_drag();
    }

    /// Runs until nothing is dragged any more.
    fn scroll_at_the_edge(self: &Rc<Self>) {
        let view = Rc::downgrade(self);
        self.scroller.add_tick_callback(move |scroller, _| {
            let Some(view) = view.upgrade() else {
                return glib::ControlFlow::Break;
            };
            let Some(y) = view.drag.borrow().as_ref().map(|drag| drag.pointer.1) else {
                return glib::ControlFlow::Break;
            };
            let position = scroller.vadjustment();
            let step = if y < SCROLL_ZONE {
                -4.0
            } else if y > position.page_size() - SCROLL_ZONE {
                4.0
            } else {
                0.0
            };
            let before = position.value();
            position.set_value(before + step);
            if position.value() != before {
                view.show_drag();
            }
            glib::ControlFlow::Continue
        });
    }

    /// Works out what a drop would do now, and draws it.
    fn show_drag(&self) {
        let Some(mut drag) = self.drag.borrow().clone() else {
            return;
        };
        let hours = self.hours.get();
        let y = drag.pointer.1 + self.scroller.vadjustment().value();
        let at = hours.half_hour_at(y);
        let (day, start, end) = match &drag.grip {
            Grip::Empty => {
                let from = hours.half_hour_at(drag.from.1);
                let (start, end) = (from.min(at), from.max(at));
                let last = hours.last * 60;
                (
                    self.day_at(drag.from.0),
                    start.clamp(hours.first * 60, last),
                    end.clamp(hours.first * 60, last),
                )
            }
            Grip::Event(block) => {
                let length = block.length();
                let latest = (hours.last * 60 - length).max(hours.first * 60);
                let start = at.clamp(hours.first * 60, latest);
                (self.day_at(drag.pointer.0), start, start + length)
            }
            Grip::End(block) => {
                let end = at.min(hours.last * 60).max(block.start + 30);
                (block.day, block.start, end)
            }
        };
        let Some(date) = self.shown.borrow().get(day).map(|day| day.date) else {
            return;
        };
        let (from, to) = (at_minute(date, start), at_minute(date, end));
        drag.result = Some((from, to));
        let (kind, title, cursor) = match &drag.grip {
            Grip::Empty => (GhostKind::New, String::new(), "default"),
            Grip::Event(block) => (GhostKind::Move, block.event.title().to_owned(), "grabbing"),
            Grip::End(_) => (GhostKind::End, String::new(), "ns-resize"),
        };
        self.drag.replace(Some(drag));
        self.ghost_text.replace(Ghost {
            kind,
            title,
            start: time_text(from.hour, from.minute),
            end: time_text(to.hour, to.minute),
        });
        let width = day_width(f64::from(self.grid.root.width()));
        // As high as half an hour, so an event without a length can be seen as well.
        let height = hours.top(end.max(start + 30)) - hours.top(start);
        self.ghost_place
            .set([GUTTER + width * day as f64, hours.top(start), width, height]);
        self.grid.root.set_cursor_from_name(Some(cursor));
        self.ghost.set_visible(true);
        self.ghost.queue_draw();
        self.grid.root.queue_allocate();
    }

    fn end(&self) {
        let Some(drag) = self.drag.borrow().clone() else {
            return;
        };
        self.cancel_drag();
        let drawn = match drag.grip {
            Grip::Empty => {
                let (start, end) = match drag.result {
                    Some((start, end)) if seconds(end) > seconds(start) => (start, end),
                    // A click, or a drag that ended where it began.
                    result => {
                        let date = self
                            .shown
                            .borrow()
                            .get(self.day_at(drag.from.0))
                            .map(|day| day.date);
                        let Some(date) = date else { return };
                        let minute = self.hours.get().half_hour_at(drag.from.1);
                        let start = result.map_or_else(
                            || at_minute(date, minute.min(self.hours.get().last * 60 - 30)),
                            |(start, _)| start,
                        );
                        (start, clock(seconds(start) + 3600))
                    }
                };
                Drawn::New(start, end)
            }
            Grip::Event(block) | Grip::End(block) => {
                let Some((start, end)) = drag.result else {
                    return;
                };
                let is_same = matches!(
                    &block.event.occurrence.span,
                    EventSpan::Timed { start: old, end: until, .. } if *old == start && *until == end
                );
                if is_same {
                    return;
                }
                Drawn::Changed(Box::new(block.event), start, end)
            }
        };
        if let Some(listener) = self.listener.get() {
            listener(drawn);
        }
    }

    fn cancel_drag(&self) {
        self.drag.take();
        self.ghost.set_visible(false);
        self.grid.root.set_cursor(None);
    }
}

impl Block {
    fn place(&self, width: f64, hours: Hours) -> [f64; 4] {
        let day = day_width(width);
        let part = (day - 1.0) * 0.95 / f64::from(self.columns);
        let left = GUTTER + day * self.day as f64 + 4.0 + part * f64::from(self.column);
        let top = hours.top(self.start);
        [left, top + 1.0, part, hours.top(self.end) - top]
    }

    /// In minutes. Nothing is added to an event that begins and ends at once.
    fn length(&self) -> i32 {
        match &self.event.occurrence.span {
            EventSpan::Timed { start, end, .. } => {
                (((seconds(*end) - seconds(*start)) / 60) as i32).max(0)
            }
            EventSpan::AllDay { .. } => 0,
        }
    }
}

/// The events of one day that have times, each with its place.
fn blocks(day: usize, events: &[DayEvent]) -> Vec<Block> {
    let mut blocks: Vec<_> = events
        .iter()
        .filter_map(|event| {
            let (start, end) = minutes(event)?;
            let EventSpan::Timed {
                start: from,
                end: to,
                ..
            } = &event.occurrence.span
            else {
                return None;
            };
            Some(Block {
                event: event.clone(),
                day,
                start,
                end,
                column: 0,
                columns: 1,
                can_move: event.can_write && from.date == to.date,
            })
        })
        .collect();
    blocks.sort_by_key(|block| (block.start, -block.end));
    let spans: Vec<_> = blocks
        .iter()
        .map(|block| (block.start, block.end))
        .collect();
    for (block, (column, columns)) in blocks.iter_mut().zip(columns(&spans)) {
        (block.column, block.columns) = (column, columns);
    }
    blocks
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
        DAY - 1
    };
    // One that ends when it begins is as high as half an hour. So is one that begins in the hour
    // that a clock change repeats, and seems to end before.
    if last <= first {
        return Some((first.min(DAY - 31), (first + 30).min(DAY - 1)));
    }
    Some((first, last))
}

fn at_minute(date: CivilDate, minutes: i32) -> CivilDateTime {
    let midnight = CivilDateTime {
        date,
        hour: 0,
        minute: 0,
        second: 0,
    };
    clock(seconds(midnight) + i64::from(minutes) * 60)
}

/// From midnight.
fn minute(time: CivilDateTime) -> i32 {
    time.hour * 60 + time.minute
}

fn day_width(width: f64) -> f64 {
    (width - GUTTER) / 7.0
}

fn bars_height(rows: usize) -> f64 {
    if rows == 0 {
        0.0
    } else {
        BAR_STEP * rows as f64 - (BAR_STEP - BAR)
    }
}

/// Scrolls to what is between `top` and `end` when the keyboard comes to it.
fn show_focused(button: &gtk::Button, scroller: &gtk::ScrolledWindow, top: f64, end: f64) {
    let focus = gtk::EventControllerFocus::new();
    let position = scroller.vadjustment();
    focus.connect_enter(move |focus| {
        let window = focus.widget().and_then(|button| button.root());
        let window = window.and_downcast::<gtk::Window>();
        if window.is_some_and(|window| window.gets_focus_visible()) {
            position.clamp_page(top, end);
        }
    });
    button.add_controller(focus);
}

/// The scroll bar is as long as the days and the hours together.
fn scroll_position(scroller: &gtk::ScrolledWindow, head_height: &Rc<Cell<f64>>) -> gtk::Adjustment {
    let inner = scroller.vadjustment();
    let outer = gtk::Adjustment::new(0.0, 0.0, 0.0, 48.0, 0.0, 0.0);
    let follow = {
        let (outer, head_height) = (outer.clone(), head_height.clone());
        move |inner: &gtk::Adjustment| {
            let (head, page) = (head_height.get(), inner.page_size());
            outer.configure(
                inner.value(),
                0.0,
                inner.upper() + head,
                48.0,
                page * 0.9,
                page + head,
            );
        }
    };
    inner.connect_changed(follow.clone());
    inner.connect_value_changed(follow);
    let inner = inner.downgrade();
    outer.connect_value_changed(move |outer| {
        if let Some(inner) = inner.upgrade() {
            inner.set_value(outer.value());
        }
    });
    outer
}

fn draw_head_lines(head: &Painted, snapshot: &gtk::Snapshot, height: f64) {
    let width = f64::from(head.width());
    let frame = color(paint::FRAME);
    let mut clear = frame;
    clear.set_alpha(0.0);
    snapshot.append_linear_gradient(
        &rect(0.0, height - 8.0, 250.0, 1.0),
        &paint::point(0.0, 0.0),
        &paint::point(250.0, 0.0),
        &[
            gsk::ColorStop::new(0.0, clear),
            gsk::ColorStop::new(1.0, frame),
        ],
    );
    snapshot.append_color(&frame, &rect(250.0, height - 8.0, width - 250.0, 1.0));
    let line = color(paint::HEADER_LINE);
    snapshot.append_color(&line, &rect(0.0, height - 1.0, width, 1.0));
}

fn draw_hours(grid: &Painted, snapshot: &gtk::Snapshot, hours: Hours) {
    let (width, height) = (f64::from(grid.width()), f64::from(grid.height()));
    let color_line = color(paint::GRID);
    let color_text = color(paint::DAY_TEXT);
    // The first one would stand in the days above.
    for hour in hours.first + 1..hours.last {
        let top = hours.top(hour * 60).round();
        snapshot.append_color(&color_line, &rect(60.0, top, width - 60.0, 1.0));
        line(grid, &hour_text(hour), SMALL, false, None).draw(
            snapshot,
            17.0,
            top - 8.0,
            &color_text,
        );
    }
    for day in 0..7 {
        let left = (GUTTER + day_width(width) * f64::from(day)).round();
        snapshot.append_color(&color_line, &rect(left, 0.0, 1.0, height));
    }
}

fn hour_text(hour: i32) -> String {
    if twelve_hours() {
        let half = if hour < 12 { "AM" } else { "PM" };
        format!("{} {half}", (hour + 11) % 12 + 1)
    } else {
        format!("{hour:02}")
    }
}

fn heading(date: CivilDate, is_today: bool) -> Painted {
    let draw = move |heading: &Painted, snapshot: &gtk::Snapshot| {
        let middle = f64::from(heading.width()) / 2.0;
        let name = text(date, "%a").to_uppercase();
        let (name_font, name_color, number_color) = if is_today {
            let circle = rect(middle - 20.0, 42.0, 40.0, 40.0);
            paint::draw_box(snapshot, circle, 20.0, &color(paint::PRIMARY_STRONG), None);
            (NAME_TODAY, paint::PRIMARY_TEXT, paint::WHITE)
        } else {
            (NAME, paint::DAY_TEXT, paint::DAY_TEXT)
        };
        let name = line(heading, &name, name_font, false, None);
        name.draw(
            snapshot,
            middle - name.width() / 2.0,
            20.0,
            &color(name_color),
        );
        let number = line(heading, &date.day.to_string(), NUMBER, false, None);
        number.draw(
            snapshot,
            middle - number.width() / 2.0,
            47.0,
            &color(number_color),
        );
    };
    let heading = Painted::with_role(gtk::AccessibleRole::Heading, 0, 0, Box::new(draw));
    let spoken = text(date, "%A %-d %B %Y");
    let spoken = if is_today {
        format!("{spoken}, Today")
    } else {
        spoken
    };
    heading.update_property(&[
        accessible::Property::Label(&spoken),
        accessible::Property::Level(2),
    ]);
    heading
}

fn now_line() -> Painted {
    let line = Painted::new(0, 0, |line, snapshot| {
        let fill = color(paint::PRIMARY_TEXT);
        let width = f64::from(line.width());
        snapshot.append_color(&fill, &rect(4.0, 3.0, width - 4.0, 2.0));
        paint::draw_box(snapshot, rect(0.0, 0.0, 8.0, 8.0), 4.0, &fill, None);
    });
    line.set_can_target(false);
    line
}

fn bar_button(event: &DayEvent, goes_back: bool, goes_on: bool) -> gtk::Button {
    let title = event.shown_title();
    let text_color = event.text_color();
    let picture = Painted::new(0, 0, move |bar, snapshot| {
        let (width, height) = (f64::from(bar.width()), f64::from(bar.height()));
        let mut left = 4.0;
        if !goes_back {
            let edge = color(paint::PRIMARY_STRONG);
            snapshot.append_color(&edge, &rect(0.0, 0.0, 4.0, height));
            left += 4.0;
        }
        line(bar, &title, BAR_TITLE, false, Some(width - left - 4.0)).draw(
            snapshot,
            left,
            1.0,
            &text_color,
        );
    });
    let button = event.button(&picture);
    button.add_css_class("bar");
    if goes_back {
        button.add_css_class("goes-back");
    }
    if goes_on {
        button.add_css_class("goes-on");
    }
    button
}

fn tip(is_left: bool) -> Painted {
    let tip = Painted::new(0, 0, move |tip, snapshot| {
        let (width, height) = (tip.width() as f32, tip.height() as f32);
        let (base, point) = if is_left { (width, 0.0) } else { (0.0, width) };
        let path = gsk::PathBuilder::new();
        path.move_to(base, 0.0);
        path.line_to(point, height / 2.0);
        path.line_to(base, height);
        path.close();
        snapshot.append_fill(&path.to_path(), gsk::FillRule::Winding, &color(paint::TIP));
    });
    tip.set_can_target(false);
    tip
}

fn block_button(block: &Block) -> gtk::Button {
    let event = &block.event;
    let text = BlockText {
        title: event.shown_title(),
        start: time_text(block.start / 60, block.start % 60),
        range: match &event.occurrence.span {
            EventSpan::Timed { start, end, .. } if start.date == end.date => {
                time_range(*start, *end)
            }
            // Only the hours on this day.
            _ => time_range(
                at_minute(event.day, block.start),
                at_minute(event.day, block.end),
            ),
        },
        place: event.occurrence.location.clone(),
        color: event.text_color(),
    };
    let picture = Painted::new(0, 0, move |picture, snapshot| text.draw(picture, snapshot));
    let button = event.button(&picture);
    button.add_css_class("block");
    button
}

struct BlockText {
    title: String,
    start: String,
    range: String,
    place: String,
    color: gdk::RGBA,
}

impl BlockText {
    /// The higher the block, the more it says.
    fn draw(&self, block: &Painted, snapshot: &gtk::Snapshot) {
        let (width, height) = (f64::from(block.width()), f64::from(block.height()));
        let space = width - 16.0;
        if height < 36.0 {
            let (title, time) = if height < 34.0 {
                (TINY_TITLE, TINY_TIME)
            } else {
                (TITLE, TIME)
            };
            let time = line(block, &self.start, time, false, None);
            let title = line(
                block,
                &self.title,
                title,
                false,
                Some(space - time.width() - 6.0),
            );
            let top = (height - title.height()) / 2.0;
            title.draw(snapshot, 8.0, top, &self.color);
            time.draw(snapshot, width - 8.0 - time.width(), top, &self.color);
            return;
        }
        // Up to an hour the lines stand in the middle.
        let (mut top, gap) = if height < 58.0 {
            ((height - TITLE.line - TIME.line) / 2.0, 0.0)
        } else {
            (3.0, 1.0)
        };
        line(block, &self.title, TITLE, false, Some(space)).draw(snapshot, 8.0, top, &self.color);
        top += TITLE.line + gap;
        self.draw_detail(block, snapshot, top, paint::CLOCK, &self.range);
        if height >= 92.0 && !self.place.is_empty() {
            top += TIME.line + gap;
            self.draw_detail(block, snapshot, top, paint::PLACE, &self.place);
        }
    }

    /// As many words as there is room for, as on the web.
    fn draw_detail(
        &self,
        block: &Painted,
        snapshot: &gtk::Snapshot,
        top: f64,
        icon: &str,
        text: &str,
    ) {
        let space = f64::from(block.width()) - 16.0;
        paint::draw_icon(snapshot, icon, 8.0, top, 15.0, &color(paint::PRIMARY_TEXT));
        snapshot.push_clip(&rect(8.0, top, space, TIME.line));
        let mut words = text;
        let mut shown = line(block, words, TIME, false, None);
        while let (true, Some((fewer, _))) = (shown.width() > space - 23.0, words.rsplit_once(' '))
        {
            words = fewer;
            shown = line(block, words, TIME, false, None);
        }
        shown.draw(snapshot, 31.0, top, &self.color);
        snapshot.pop();
    }
}

fn draw_ghost(ghost: &Painted, snapshot: &gtk::Snapshot, text: &Ghost) {
    let (width, height) = (f64::from(ghost.width()), f64::from(ghost.height()));
    let [fill, edge, ink] = match text.kind {
        GhostKind::New => [
            ["rgba(16,185,129,0.15)", "rgba(52,211,153,0.15)"],
            ["rgba(16,185,129,0.5)", "rgba(52,211,153,0.5)"],
            paint::PRIMARY_TEXT,
        ],
        GhostKind::Move => [
            ["rgba(16,185,129,0.2)"; 2],
            ["rgba(16,185,129,0.6)"; 2],
            ["#059669", "#34d399"],
        ],
        GhostKind::End => [
            ["rgba(59,130,246,0.2)"; 2],
            ["rgba(59,130,246,0.6)"; 2],
            ["rgba(37,99,235,0.8)", "rgba(96,165,250,0.8)"],
        ],
    }
    .map(color);
    let area = rect(0.0, 0.0, width, height);
    paint::draw_box(snapshot, area, 8.0, &fill, Some((2.0, &edge)));
    let write = |text: &str, font: Font, is_right: bool, top: f64| {
        let text = line(ghost, text, font, false, Some(width - 20.0));
        let left = if is_right {
            width - 10.0 - text.width()
        } else {
            10.0
        };
        text.draw(snapshot, left, top, &ink);
    };
    let range = format!("{} – {}", text.start, text.end);
    match text.kind {
        GhostKind::New => {
            write(&text.start, GHOST_EDGE, false, 6.0);
            write(&text.end, GHOST_EDGE, true, height - 17.0);
        }
        GhostKind::Move => {
            write(&text.title, GHOST_TITLE, false, 6.0);
            write(&range, GHOST_TIME, false, height - 16.0);
        }
        GhostKind::End => write(&range, GHOST_TIME, false, height - 16.0),
    }
}

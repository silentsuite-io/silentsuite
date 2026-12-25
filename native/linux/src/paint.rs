//! What plain widgets cannot draw the way the web app does. Such drawings are only pictures: a button
//! or a label beside them says the same to a screen reader.

use std::cell::{Cell, RefCell};
use std::collections::HashMap;
use std::rc::Rc;

use gtk::prelude::*;
use gtk::subclass::prelude::*;
use gtk::{gdk, glib, graphene, gsk, pango};

/// A colour in the light and in the dark theme. Those of the plain widgets are in style/calendar.css.
pub type Shade = [&'static str; 2];

pub const PRIMARY_TEXT: Shade = ["#047857", "#34d399"];
pub const PRIMARY_STRONG: Shade = ["#047857", "#047857"];
/// The frame around the week and the month.
pub const FRAME: Shade = ["#c4c7c5", "#c4c7c5"];
pub const GRID: Shade = ["rgba(200,210,222,0.4)", "rgba(37,53,73,0.25)"];
pub const HEADER_LINE: Shade = ["rgba(200,210,222,0.4)", "rgba(37,53,73,0.4)"];
pub const DAY_TEXT: Shade = ["#79747e", "#79747e"];
pub const MUTED: Shade = ["#475569", "#a3b3c9"];
pub const WHITE: Shade = ["#ffffff", "#ffffff"];
/// The tips of an event that began before the week or goes on after it.
pub const TIP: Shade = ["rgba(16,185,129,0.15)", "rgba(16,185,129,0.15)"];

pub fn color(shade: Shade) -> gdk::RGBA {
    let is_dark = adw::StyleManager::default().is_dark();
    gdk::RGBA::parse(shade[usize::from(is_dark)]).expect("the colours are valid")
}

/// White or navy, whichever is easier to read on `#RRGGBB`.
pub fn readable(background: &str) -> gdk::RGBA {
    let luminance = |color: gdk::RGBA| {
        let [red, green, blue] = [color.red(), color.green(), color.blue()].map(|value| {
            if value <= 0.03928 {
                value / 12.92
            } else {
                ((value + 0.055) / 1.055).powf(2.4)
            }
        });
        0.2126 * red + 0.7152 * green + 0.0722 * blue + 0.05
    };
    let navy = gdk::RGBA::new(10.0 / 255.0, 16.0 / 255.0, 24.0 / 255.0, 1.0);
    match gdk::RGBA::parse(background) {
        Ok(color) if luminance(color) / luminance(navy) > 1.05 / luminance(color) => navy,
        _ => gdk::RGBA::WHITE,
    }
}

type Draw = Box<dyn Fn(&Painted, &gtk::Snapshot)>;

mod imp {
    use super::*;

    #[derive(Default)]
    pub struct Painted {
        pub size: Cell<(i32, i32)>,
        pub draw: RefCell<Option<Draw>>,
    }

    #[glib::object_subclass]
    impl ObjectSubclass for Painted {
        const NAME: &'static str = "SilentSuitePainted";
        type Type = super::Painted;
        type ParentType = gtk::Widget;
    }

    impl ObjectImpl for Painted {}

    impl WidgetImpl for Painted {
        fn measure(&self, orientation: gtk::Orientation, _for_size: i32) -> (i32, i32, i32, i32) {
            let (width, height) = self.size.get();
            let size = if orientation == gtk::Orientation::Horizontal {
                width
            } else {
                height
            };
            (size, size, -1, -1)
        }

        fn snapshot(&self, snapshot: &gtk::Snapshot) {
            if let Some(draw) = &*self.draw.borrow() {
                draw(&self.obj(), snapshot);
            }
        }
    }
}

glib::wrapper! {
    /// A widget that a function draws.
    pub struct Painted(ObjectSubclass<imp::Painted>)
        @extends gtk::Widget,
        @implements gtk::Accessible, gtk::Buildable, gtk::ConstraintTarget;
}

impl Painted {
    /// The smallest size it asks for.
    pub fn new(width: i32, height: i32, draw: impl Fn(&Self, &gtk::Snapshot) + 'static) -> Self {
        Self::with_role(
            gtk::AccessibleRole::Presentation,
            width,
            height,
            Box::new(draw),
        )
    }

    pub fn with_role(role: gtk::AccessibleRole, width: i32, height: i32, draw: Draw) -> Self {
        let painted: Self = glib::Object::builder()
            .property("accessible-role", role)
            .build();
        painted.imp().size.set((width, height));
        painted.imp().draw.replace(Some(draw));
        painted
    }

    pub fn set_height(&self, height: i32) {
        let size = &self.imp().size;
        if size.replace((size.get().0, height)).1 != height {
            self.queue_resize();
        }
    }
}

/// Where a widget is on a stage of that width and height: left, top, width, height.
type Place = Box<dyn Fn(f64, f64) -> [f64; 4]>;

/// A drawing with widgets at places that are not whole pixels.
pub struct Stage {
    pub root: gtk::Overlay,
    pub ground: Painted,
    places: Rc<RefCell<HashMap<gtk::Widget, Place>>>,
}

impl Stage {
    pub fn new(ground: Painted) -> Self {
        let root = gtk::Overlay::builder().child(&ground).build();
        let places: Rc<RefCell<HashMap<gtk::Widget, Place>>> = Rc::default();
        let known = places.clone();
        root.connect_get_child_position(move |root, child| {
            let known = known.borrow();
            let place = known.get(child)?;
            let [left, top, width, height] =
                place(f64::from(root.width()), f64::from(root.height()));
            // As a browser does: each edge goes to the nearest pixel.
            let (x, y) = (left.round() as i32, top.round() as i32);
            let (narrowest, ..) = child.measure(gtk::Orientation::Horizontal, -1);
            let width = ((left + width).round() as i32 - x).max(narrowest);
            let (lowest, ..) = child.measure(gtk::Orientation::Vertical, width);
            let height = ((top + height).round() as i32 - y).max(lowest);
            Some(gdk::Rectangle::new(x, y, width, height))
        });
        Self {
            root,
            ground,
            places,
        }
    }

    pub fn add(
        &self,
        widget: &impl IsA<gtk::Widget>,
        place: impl Fn(f64, f64) -> [f64; 4] + 'static,
    ) {
        // The place first: the overlay asks for it.
        let known = widget.clone().upcast();
        self.places.borrow_mut().insert(known, Box::new(place));
        self.root.add_overlay(widget);
    }

    pub fn remove(&self, widget: &impl IsA<gtk::Widget>) {
        let widget = widget.upcast_ref::<gtk::Widget>();
        if self.places.borrow_mut().remove(widget).is_some() {
            self.root.remove_overlay(widget);
        }
    }

    pub fn clear(&self) {
        let old: Vec<_> = self.places.borrow_mut().drain().collect();
        for (widget, _) in old {
            self.root.remove_overlay(&widget);
        }
    }
}

#[derive(Clone, Copy)]
pub struct Font {
    pub size: f64,
    pub weight: pango::Weight,
    /// The height of a line.
    pub line: f64,
}

pub const fn font(size: f64, weight: pango::Weight, line: f64) -> Font {
    Font { size, weight, line }
}

/// A line of text that `draw_text` can draw.
pub struct Line {
    layout: pango::Layout,
    font: Font,
    /// From the top of the line to the foot of its letters.
    baseline: f64,
}

/// Digits have the same width with `tabular`. With a `width` the text ends in dots where it is too
/// long.
pub fn line(
    widget: &impl IsA<gtk::Widget>,
    text: &str,
    font: Font,
    tabular: bool,
    width: Option<f64>,
) -> Line {
    let layout = widget.as_ref().create_pango_layout(Some(text));
    let mut description = layout
        .context()
        .font_description()
        .unwrap_or_else(pango::FontDescription::new);
    description.set_absolute_size(font.size * f64::from(pango::SCALE));
    description.set_weight(font.weight);
    let metrics = layout.context().metrics(Some(&description), None);
    let pixels = |units: i32| (f64::from(units) / f64::from(pango::SCALE)).round();
    let (ascent, descent) = (pixels(metrics.ascent()), pixels(metrics.descent()));
    layout.set_font_description(Some(&description));
    layout.set_single_paragraph_mode(true);
    if tabular {
        let attributes = pango::AttrList::new();
        attributes.insert(pango::AttrFontFeatures::new("tnum"));
        layout.set_attributes(Some(&attributes));
    }
    if let Some(width) = width {
        layout.set_width((width.max(0.0) * f64::from(pango::SCALE)) as i32);
        layout.set_ellipsize(pango::EllipsizeMode::End);
    }
    Line {
        layout,
        font,
        baseline: (font.line - ascent - descent) / 2.0 + ascent,
    }
}

impl Line {
    pub fn width(&self) -> f64 {
        f64::from(self.layout.size().0) / f64::from(pango::SCALE)
    }

    pub fn height(&self) -> f64 {
        self.font.line
    }

    /// `top` is where the line begins, which is above its letters.
    pub fn draw(&self, snapshot: &gtk::Snapshot, left: f64, top: f64, color: &gdk::RGBA) {
        let baseline = f64::from(self.layout.baseline()) / f64::from(pango::SCALE);
        let top = (top + self.baseline).round() - baseline;
        snapshot.save();
        snapshot.translate(&point(left, top));
        snapshot.append_layout(&self.layout, color);
        snapshot.restore();
    }
}

pub fn point(x: f64, y: f64) -> graphene::Point {
    graphene::Point::new(x as f32, y as f32)
}

pub fn rect(x: f64, y: f64, width: f64, height: f64) -> graphene::Rect {
    graphene::Rect::new(x as f32, y as f32, width as f32, height as f32)
}

/// A box with round corners, filled or as an outline.
pub fn draw_box(
    snapshot: &gtk::Snapshot,
    area: graphene::Rect,
    radius: f32,
    fill: &gdk::RGBA,
    line: Option<(f32, &gdk::RGBA)>,
) {
    let outline = gsk::RoundedRect::from_rect(area, radius);
    snapshot.push_rounded_clip(&outline);
    snapshot.append_color(fill, &area);
    snapshot.pop();
    if let Some((width, color)) = line {
        snapshot.append_border(&outline, &[width; 4], &[*color; 4]);
    }
}

/// Two icons that only the calendar of the web app has, on a square of 24.
pub const CLOCK: &str = "M12 8V12L15 15M3 12a9 9 0 1 0 18 0a9 9 0 1 0 -18 0";
pub const PLACE: &str = "M12 22L17.5 16.5C20.5376 13.4624 20.5376 8.53757 17.5 5.5\
    C14.4624 2.46244 9.53757 2.46244 6.5 5.5C3.46244 8.53757 3.46244 13.4624 6.5 16.5L12 22Z\
    M12 11h.01";

/// `shape` is `CLOCK` or `PLACE`.
pub fn draw_icon(
    snapshot: &gtk::Snapshot,
    shape: &str,
    left: f64,
    top: f64,
    size: f64,
    color: &gdk::RGBA,
) {
    let path = gsk::Path::parse(shape).expect("the icons are valid");
    let stroke = gsk::Stroke::new(2.0);
    stroke.set_line_cap(gsk::LineCap::Round);
    stroke.set_line_join(gsk::LineJoin::Round);
    snapshot.save();
    snapshot.translate(&point(left, top));
    let scale = (size / 24.0) as f32;
    snapshot.scale(scale, scale);
    snapshot.append_stroke(&path, &stroke, color);
    snapshot.restore();
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn text_on_an_event_can_be_read() {
        for light in ["#10B981", "#3B82F6", "#F59E0B", "#8B5CF6", "#FFFFFF"] {
            assert_ne!(readable(light), gdk::RGBA::WHITE, "{light}");
        }
        for dark in ["#047857", "#1E3A8A", "not a color"] {
            assert_eq!(readable(dark), gdk::RGBA::WHITE, "{dark}");
        }
    }
}

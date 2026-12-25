//! Only for the trial on Windows: says what GTK does there. Not for the product.

use std::cell::{Cell, RefCell};
use std::rc::Rc;
use std::sync::OnceLock;
use std::time::Instant;

use adw::prelude::*;
use gtk::pango;

static START: OnceLock<Instant> = OnceLock::new();

pub fn prepare() {
    START.get_or_init(Instant::now);
}

pub fn watch(app: &adw::Application) {
    let Some(window) = app.active_window() else {
        return eprintln!("trial: no window");
    };
    let start = *START.get_or_init(Instant::now);
    eprintln!("trial: window made after {} ms", start.elapsed().as_millis());
    let context = window.pango_context();
    for family in context.list_families() {
        if family.name().starts_with("Inter") {
            let faces = family.list_faces().len();
            eprintln!("trial: family {}, variable {}, faces {faces}", family.name(), family.is_variable());
        }
    }
    for wanted in ["Inter Variable 12", "Inter 12", "Inter Variable Semi-Bold 12"] {
        let font = context.load_font(&pango::FontDescription::from_string(wanted));
        let given = font.map(|font| font.describe().to_str());
        eprintln!("trial: font {wanted} gives {given:?}");
    }
    let Some(clock) = window.frame_clock() else {
        return eprintln!("trial: no frame clock");
    };
    let count = Cell::new(0);
    let times = Rc::new(RefCell::new(Vec::new()));
    clock.connect_after_paint(move |_| {
        count.set(count.get() + 1);
        if count.get() > 30 {
            return;
        }
        times.borrow_mut().push(start.elapsed().as_millis());
        if count.get() == 1 {
            let renderer = window.renderer().map(|renderer| renderer.type_());
            let (first, scale) = (start.elapsed().as_millis(), window.scale_factor());
            eprintln!("trial: first frame after {first} ms, renderer {renderer:?}, scale {scale}");
        }
        if count.get() == 30 {
            eprintln!("trial: frames at {:?} ms", times.borrow());
        }
    });
}

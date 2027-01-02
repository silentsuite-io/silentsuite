//! A note as its Markdown means it. Nothing is loaded for it, and HTML is shown as text.

use gtk::prelude::*;
use gtk::{accessible, glib, pango};
use silentsuite_core::{NoteAlignment, NotePart};

use crate::look::icon;

/// Each part can be a widget. With more, or deeper, the source is shown instead.
const MOST_PARTS: usize = 10_000;
const DEEPEST: usize = 24;

/// What the next `End` closes.
enum Open {
    /// Text of its own, with a class and the level of a heading.
    Text(&'static str, i32),
    /// Something within a text, with the tag that ends it.
    Inline(&'static str),
    Quote,
    List,
    Item,
    Table,
    Row,
    Cell,
}

struct Table {
    grid: gtk::Grid,
    alignment: Vec<NoteAlignment>,
    row: i32,
    column: i32,
}

struct Builder {
    /// What is filled, the innermost last.
    boxes: Vec<gtk::Box>,
    open: Vec<Open>,
    /// The number of the next item, or nothing for a list without numbers.
    lists: Vec<Option<u64>>,
    /// The signs before the items.
    signs: Vec<gtk::Box>,
    table: Option<Table>,
    markup: String,
}

/// Without `parts` the note is too long or too deep for that.
pub fn show(root: &gtk::Box, parts: Option<Vec<NotePart>>, source: &str) {
    while let Some(child) = root.first_child() {
        root.remove(&child);
    }
    let Some(parts) = parts.filter(|parts| parts.len() <= MOST_PARTS && depth(parts) <= DEEPEST)
    else {
        let text = "Shown as plain text: this note is too complex to format.";
        root.append(&line(&glib::markup_escape_text(text), "note-hint"));
        return root.append(&line(&glib::markup_escape_text(source), "note-p"));
    };
    let mut builder = Builder {
        boxes: vec![root.clone()],
        open: Vec::new(),
        lists: Vec::new(),
        signs: Vec::new(),
        table: None,
        markup: String::new(),
    };
    for part in parts {
        builder.add(part);
    }
    builder.flush("note-p", 0);
    if root.first_child().is_none() {
        root.append(&line("Nothing to preview yet.", "note-hint"));
    }
}

fn depth(parts: &[NotePart]) -> usize {
    let (mut now, mut deepest) = (0_usize, 0);
    for part in parts {
        match part {
            NotePart::End => now = now.saturating_sub(1),
            NotePart::Text { .. }
            | NotePart::Code { .. }
            | NotePart::Image { .. }
            | NotePart::Checkbox { .. }
            | NotePart::Rule
            | NotePart::HardBreak => {}
            _ => now += 1,
        }
        deepest = deepest.max(now);
    }
    deepest
}

impl Builder {
    fn add(&mut self, part: NotePart) {
        match part {
            NotePart::Paragraph => self.start("note-p", 0),
            NotePart::Heading { level } => self.start(heading(level), i32::from(level)),
            NotePart::CodeBlock => self.start("note-code", 0),
            NotePart::HtmlBlock => self.start("note-p", 0),
            NotePart::Quote => {
                self.flush("note-p", 0);
                let quote = column(8);
                quote.add_css_class("note-quote");
                self.append(&quote);
                self.boxes.push(quote);
                self.open.push(Open::Quote);
            }
            NotePart::List { start } => {
                self.flush("note-p", 0);
                let list = column(4);
                list.set_accessible_role(gtk::AccessibleRole::List);
                self.append(&list);
                self.boxes.push(list);
                self.lists.push(start);
                self.open.push(Open::List);
            }
            NotePart::Item => self.start_item(),
            NotePart::Table { alignment } => {
                self.flush("note-p", 0);
                let grid = gtk::Grid::builder()
                    .halign(gtk::Align::Start)
                    .css_classes(["note-table"])
                    .build();
                self.append(&grid);
                self.table = Some(Table {
                    grid,
                    alignment,
                    row: 0,
                    column: 0,
                });
                self.open.push(Open::Table);
            }
            NotePart::HeaderRow | NotePart::Row => self.open.push(Open::Row),
            NotePart::Cell => self.open.push(Open::Cell),
            NotePart::Strong => self.start_inline("<b>", "</b>"),
            NotePart::Emphasis => self.start_inline("<i>", "</i>"),
            NotePart::Strike => self.start_inline("<s>", "</s>"),
            NotePart::Link {
                target: Some(target),
            } => {
                let target = glib::markup_escape_text(&target);
                // The title shows where it goes. GTK reads it as markup once more.
                let title = glib::markup_escape_text(&target);
                let start = format!("<a href=\"{target}\" title=\"{title}\">");
                self.start_inline(&start, "</a>");
            }
            NotePart::Link { target: None } => self.start_inline("", ""),
            NotePart::Text { value } => self.markup.push_str(&glib::markup_escape_text(&value)),
            NotePart::Code { value } => {
                let value = glib::markup_escape_text(&value);
                self.markup.push_str(&format!("<tt>{value}</tt>"));
            }
            NotePart::Image { alt } => {
                let alt = glib::markup_escape_text(alt.trim());
                let colon = if alt.is_empty() { "" } else { ": " };
                let text = format!("<i>Image not shown{colon}{alt}</i>");
                self.markup.push_str(&text);
            }
            NotePart::Checkbox { checked } => self.check(checked),
            NotePart::HardBreak => self.markup.push('\n'),
            NotePart::Rule => {
                self.flush("note-p", 0);
                self.append(&gtk::Separator::new(gtk::Orientation::Horizontal));
            }
            NotePart::End => self.end(),
        }
    }

    fn start(&mut self, class: &'static str, level: i32) {
        self.flush("note-p", 0);
        self.open.push(Open::Text(class, level));
    }

    fn start_inline(&mut self, start: &str, end: &'static str) {
        self.markup.push_str(start);
        self.open.push(Open::Inline(end));
    }

    fn start_item(&mut self) {
        self.flush("note-p", 0);
        let number = self.lists.last_mut().and_then(Option::as_mut);
        let text = number.map_or_else(
            || "•".to_owned(),
            |number| {
                let text = format!("{number}.");
                *number = number.saturating_add(1);
                text
            },
        );
        let sign = gtk::Box::builder()
            .width_request(20)
            .valign(gtk::Align::Start)
            .build();
        let label = gtk::Label::new(Some(&text));
        label.add_css_class("note-p");
        sign.append(&label);
        let content = column(4);
        content.set_hexpand(true);
        let row = gtk::Box::builder()
            .spacing(4)
            .accessible_role(gtk::AccessibleRole::ListItem)
            .build();
        row.append(&sign);
        row.append(&content);
        self.append(&row);
        self.boxes.push(content);
        self.signs.push(sign);
        self.open.push(Open::Item);
    }

    /// The box of a task takes the place of the sign of its item. It cannot be clicked.
    fn check(&mut self, is_checked: bool) {
        let Some(sign) = self.signs.last() else {
            return;
        };
        while let Some(child) = sign.first_child() {
            sign.remove(&child);
        }
        let (class, name) = if is_checked {
            ("is-checked", "Checked")
        } else {
            ("is-open", "Not checked")
        };
        let square = gtk::Box::builder()
            .valign(gtk::Align::Center)
            .css_classes(["note-check", class])
            .accessible_role(gtk::AccessibleRole::Img)
            .build();
        square.update_property(&[accessible::Property::Label(name)]);
        if is_checked {
            square.append(&icon("check", 10));
        }
        sign.append(&square);
    }

    fn end(&mut self) {
        match self.open.pop() {
            Some(Open::Text(class, level)) => self.flush(class, level),
            Some(Open::Inline(end)) => self.markup.push_str(end),
            Some(Open::Quote) => {
                self.flush("note-p", 0);
                self.boxes.pop();
            }
            Some(Open::List) => {
                self.lists.pop();
                self.boxes.pop();
            }
            Some(Open::Item) => {
                self.flush("note-p", 0);
                self.boxes.pop();
                self.signs.pop();
            }
            Some(Open::Table) => self.table = None,
            Some(Open::Row) => {
                if let Some(table) = &mut self.table {
                    table.row += 1;
                    table.column = 0;
                }
            }
            Some(Open::Cell) => self.end_cell(),
            None => {}
        }
    }

    fn end_cell(&mut self) {
        let markup = std::mem::take(&mut self.markup);
        let Some(table) = &mut self.table else { return };
        let label = line(&markup, "note-cell");
        label.set_xalign(
            match usize::try_from(table.column).map(|column| table.alignment.get(column)) {
                Ok(Some(NoteAlignment::Center)) => 0.5,
                Ok(Some(NoteAlignment::Right)) => 1.0,
                _ => 0.0,
            },
        );
        if table.row == 0 {
            label.add_css_class("note-head");
        }
        table.grid.attach(&label, table.column, table.row, 1, 1);
        table.column += 1;
    }

    /// Makes a label of the text so far.
    fn flush(&mut self, class: &'static str, level: i32) {
        let markup = std::mem::take(&mut self.markup);
        let markup = markup.trim_end_matches('\n');
        if markup.trim().is_empty() {
            return;
        }
        let label = line(markup, class);
        if level > 0 {
            label.set_accessible_role(gtk::AccessibleRole::Heading);
            label.update_property(&[accessible::Property::Level(level)]);
        }
        self.append(&label);
    }

    fn append(&self, widget: &impl IsA<gtk::Widget>) {
        if let Some(last) = self.boxes.last() {
            last.append(widget);
        }
    }
}

fn heading(level: u8) -> &'static str {
    match level {
        1 => "note-h1",
        2 => "note-h2",
        3 => "note-h3",
        4 => "note-h4",
        _ => "note-h5",
    }
}

fn column(spacing: i32) -> gtk::Box {
    gtk::Box::new(gtk::Orientation::Vertical, spacing)
}

fn line(markup: &str, class: &str) -> gtk::Label {
    gtk::Label::builder()
        .label(markup)
        .use_markup(true)
        .xalign(0.0)
        .wrap(true)
        .wrap_mode(pango::WrapMode::WordChar)
        .css_classes([class])
        .build()
}

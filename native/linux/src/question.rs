//! A question or a message over the window, as the web app draws it.

use adw::prelude::*;
use gtk::{accessible, glib};

use crate::look::{at_once, icon};

#[derive(Clone, Copy, PartialEq, Eq)]
pub enum Kind {
    Quiet,
    Main,
    Danger,
}

/// Gives the number of the answer. Escape and a click outside give the first one, which has the focus,
/// so that the Enter key deletes nothing.
pub async fn ask(
    parent: &impl IsA<gtk::Widget>,
    title: &str,
    text: Option<&str>,
    answers: &[(&str, Kind)],
) -> usize {
    let is_danger = answers.iter().any(|(_, kind)| *kind == Kind::Danger);
    let words = gtk::Box::builder()
        .orientation(gtk::Orientation::Vertical)
        .hexpand(true)
        .build();
    let title_label = gtk::Label::builder()
        .label(title)
        .xalign(0.0)
        .wrap(true)
        .css_classes(["question-title"])
        .accessible_role(gtk::AccessibleRole::Heading)
        .build();
    words.append(&title_label);
    if let Some(text) = text.filter(|text| !text.is_empty()) {
        let label = gtk::Label::builder()
            .label(text)
            .xalign(0.0)
            .wrap(true)
            .css_classes(["question-text"])
            .build();
        words.append(&label);
    }
    let top = gtk::Box::builder().spacing(12).build();
    if is_danger {
        let sign = icon("triangle-alert", 20);
        sign.set_valign(gtk::Align::Start);
        sign.add_css_class("question-sign");
        top.append(&sign);
    }
    top.append(&words);
    let buttons = gtk::Box::builder()
        .spacing(8)
        .halign(gtk::Align::End)
        .css_classes(["question-answers"])
        .build();
    let content = gtk::Box::builder()
        .orientation(gtk::Orientation::Vertical)
        .css_classes(["question"])
        .build();
    content.append(&top);
    content.append(&buttons);

    let dialog = adw::Dialog::builder()
        .content_width(384)
        .presentation_mode(adw::DialogPresentationMode::Floating)
        .title(title)
        .child(&content)
        .build();
    if let Some(text) = text {
        // The title is its name already.
        let widget = dialog.upcast_ref::<gtk::Widget>();
        widget.update_property(&[accessible::Property::Description(text)]);
    }
    let (sender, answer) = async_channel::bounded(1);
    for (number, (label, kind)) in answers.iter().enumerate() {
        let button = gtk::Button::with_label(label);
        match kind {
            Kind::Quiet => button.add_css_class("flat"),
            Kind::Main => button.add_css_class("suggested-action"),
            Kind::Danger => button.add_css_class("destructive-action"),
        }
        let sender = sender.clone();
        button.connect_clicked(glib::clone!(
            #[weak]
            dialog,
            move |_| {
                // It is full only after an answer.
                let _ = sender.try_send(number);
                at_once(|| dialog.force_close());
            }
        ));
        buttons.append(&button);
        if number == 0 {
            dialog.set_focus(Some(&button));
        }
    }
    dialog.connect_closed(move |_| {
        let _ = sender.try_send(0);
    });
    at_once(|| dialog.present(Some(parent)));
    answer.recv().await.unwrap_or(0)
}

/// Asks before something is lost.
pub async fn may_delete(
    parent: &impl IsA<gtk::Widget>,
    question: &str,
    text: Option<&str>,
    button: &str,
) -> bool {
    let answers = [("Cancel", Kind::Quiet), (button, Kind::Danger)];
    ask(parent, question, text, &answers).await == 1
}

pub async fn say(parent: &impl IsA<gtk::Widget>, what: &str, text: &str) {
    ask(parent, what, Some(text), &[("OK", Kind::Main)]).await;
}

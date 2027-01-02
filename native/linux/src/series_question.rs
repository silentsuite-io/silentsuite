//! Asks which events of a series a change is for.

use adw::prelude::*;
use gtk::{accessible, glib};
use silentsuite_core::EditScope;

use crate::look::at_once;

/// Nothing if the user cancels. The repeat rule and the time zone cannot be changed for one event, and
/// then `can_be_one` is false. `can_split` is false where the series cannot be cut at this event.
pub async fn ask(
    parent: &impl IsA<gtk::Widget>,
    is_delete: bool,
    can_be_one: bool,
    can_split: bool,
) -> Option<EditScope> {
    let (title, verb) = if is_delete {
        ("Delete recurring event", "delete")
    } else {
        ("Edit recurring event", "edit")
    };
    let text = format!("This is a recurring event. Choose how broadly to {verb} it.");
    let head = lines(4, "scope-head");
    let heading = label(title, "sheet-title");
    heading.set_accessible_role(gtk::AccessibleRole::Heading);
    head.append(&heading);
    head.append(&label(&text, "sheet-text"));

    let cards = lines(8, "scope-cards");
    let content = lines(0, "scope");
    content.append(&head);
    content.append(&cards);
    let dialog = adw::Dialog::builder()
        .css_classes(["sheet", "small"])
        .content_width(446)
        .presentation_mode(adw::DialogPresentationMode::Floating)
        .title(title)
        .child(&content)
        .build();
    let accessible = dialog.upcast_ref::<gtk::Widget>();
    accessible.update_property(&[accessible::Property::Description(&text)]);

    let (sender, answer) = async_channel::bounded(1);
    let answers = [
        (
            "This event",
            [
                "Only modify this single occurrence",
                "Only remove this single occurrence",
            ],
            can_be_one.then_some(EditScope::ThisOccurrence),
        ),
        (
            "This and all future events",
            [
                "Modify this and all future occurrences",
                "Remove this and all future occurrences",
            ],
            can_split.then_some(EditScope::ThisAndFuture),
        ),
        (
            "All events",
            [
                "Modify every occurrence of this event",
                "Permanently delete all occurrences",
            ],
            Some(EditScope::AllOccurrences),
        ),
    ];
    let mut first = None;
    for (name, details, scope) in answers {
        let card = card(name, details[usize::from(is_delete)]);
        card.set_sensitive(scope.is_some());
        if is_delete && scope == Some(EditScope::AllOccurrences) {
            card.add_css_class("danger");
        }
        let sender = sender.clone();
        card.connect_clicked(glib::clone!(
            #[weak]
            dialog,
            move |_| {
                // It is full only after an answer.
                let _ = sender.try_send(scope);
                at_once(|| dialog.force_close());
            }
        ));
        cards.append(&card);
        first = first.or_else(|| scope.map(|_| card));
    }

    let cancel = gtk::Button::builder()
        .label("Cancel")
        .halign(gtk::Align::End)
        .hexpand(true)
        .build();
    cancel.connect_clicked(glib::clone!(
        #[weak]
        dialog,
        move |_| at_once(|| dialog.force_close())
    ));
    let foot = gtk::Box::builder().css_classes(["scope-foot"]).build();
    foot.append(&cancel);
    content.append(&foot);
    dialog.set_focus(first.as_ref());
    dialog.connect_closed(move |_| {
        let _ = sender.try_send(None);
    });
    at_once(|| dialog.present(Some(parent)));
    answer.recv().await.unwrap_or(None)
}

fn card(name: &str, detail: &str) -> gtk::Button {
    let text = lines(2, "scope-text");
    text.append(&label(name, "title"));
    text.append(&label(detail, "cal-note"));
    let card = gtk::Button::builder()
        .css_name("cal-scope")
        .child(&text)
        .build();
    card.update_property(&[
        accessible::Property::Label(name),
        accessible::Property::Description(detail),
    ]);
    card
}

fn lines(spacing: i32, class: &str) -> gtk::Box {
    gtk::Box::builder()
        .orientation(gtk::Orientation::Vertical)
        .spacing(spacing)
        .css_classes([class])
        .build()
}

fn label(text: &str, class: &str) -> gtk::Label {
    gtk::Label::builder()
        .label(text)
        .xalign(0.0)
        .wrap(true)
        .css_classes([class])
        .build()
}

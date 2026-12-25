//! The contacts of all address books that are shown, and the card of the selected one.

use std::cell::{Cell, RefCell};
use std::rc::Rc;
use std::sync::Arc;

use adw::prelude::*;
use gtk::{accessible, gdk, gio, glib, pango};
use silentsuite_core::{Birthday, CivilDate, ContactDraft, ContactEntry, CoreClient, CoreError};

use crate::dates::text;
use crate::event::{dot, title_label};
use crate::search::Search;
use crate::window::find;

type SetFavorite = Box<dyn Fn(ContactEntry, bool)>;

pub struct ContactsView {
    pub root: gtk::Box,
    pub search: Search,
    client: Arc<CoreClient>,
    pages: gtk::Stack,
    list: gtk::ListBox,
    card: adw::Bin,
    shown: RefCell<Vec<ContactEntry>>,
    selected: RefCell<Option<String>>,
    /// While the rows are replaced their signals are not the user's.
    drawing: Cell<bool>,
    set_favorite: RefCell<Option<SetFavorite>>,
}

impl ContactsView {
    pub fn new(client: Arc<CoreClient>) -> Rc<Self> {
        let list = gtk::ListBox::builder()
            .css_classes(["navigation-sidebar"])
            .build();
        list.update_property(&[accessible::Property::Label("Contacts")]);
        let view = Rc::new(Self {
            root: gtk::Box::new(gtk::Orientation::Horizontal, 0),
            search: Search::new("No Contacts", "lucide-users-symbolic"),
            client,
            pages: gtk::Stack::builder().vexpand(true).build(),
            list,
            card: adw::Bin::builder().hexpand(true).build(),
            shown: RefCell::default(),
            selected: RefCell::default(),
            drawing: Cell::default(),
            set_favorite: RefCell::default(),
        });
        let scroller = gtk::ScrolledWindow::builder()
            .hscrollbar_policy(gtk::PolicyType::Never)
            .child(&view.list)
            .build();
        view.pages.add_named(&scroller, Some("list"));
        view.pages.add_named(&view.search.empty, Some("empty"));
        let side = gtk::Box::builder()
            .orientation(gtk::Orientation::Vertical)
            .width_request(270)
            .build();
        side.append(&view.search.entry);
        side.append(&view.pages);
        view.root.append(&side);
        view.root
            .append(&gtk::Separator::new(gtk::Orientation::Vertical));
        view.root.append(&view.card);
        // The Tab key would go through all contacts, and select each, before it reached the card.
        let keys = gtk::EventControllerKey::new();
        keys.set_propagation_phase(gtk::PropagationPhase::Capture);
        keys.connect_key_pressed(glib::clone!(
            #[weak]
            view,
            #[upgrade_or]
            glib::Propagation::Proceed,
            move |_, key, _, _| {
                let has_moved = match key {
                    gdk::Key::Tab => view.card.child_focus(gtk::DirectionType::TabForward),
                    gdk::Key::ISO_Left_Tab => view.search.entry.grab_focus(),
                    _ => false,
                };
                if has_moved {
                    glib::Propagation::Stop
                } else {
                    glib::Propagation::Proceed
                }
            }
        ));
        view.list.add_controller(keys);
        view.list.connect_row_selected(glib::clone!(
            #[weak]
            view,
            move |_, row| view.select(row)
        ));
        view
    }

    pub fn connect_set_favorite(&self, set_favorite: impl Fn(ContactEntry, bool) + 'static) {
        self.set_favorite.replace(Some(Box::new(set_favorite)));
    }

    /// `contacts` is without those of an address book that is hidden.
    pub fn draw(self: &Rc<Self>, contacts: Vec<ContactEntry>) {
        self.search.draw_empty();
        let page = if contacts.is_empty() { "empty" } else { "list" };
        self.pages.set_visible_child_name(page);
        if contacts == *self.shown.borrow() {
            return;
        }
        self.drawing.set(true);
        self.list.remove_all();
        let selected = self.selected.borrow().clone();
        let mut row_to_select = None;
        for contact in &contacts {
            let row = self.row(contact);
            self.list.append(&row);
            if selected.as_ref() == Some(&contact.id) {
                row_to_select = Some(row);
            }
        }
        self.shown.replace(contacts);
        self.drawing.set(false);
        match row_to_select {
            Some(row) => self.list.select_row(Some(&row)),
            None => self.select(None),
        }
    }

    fn select(self: &Rc<Self>, row: Option<&gtk::ListBoxRow>) {
        if self.drawing.get() {
            return;
        }
        let contact = row.and_then(|row| {
            let shown = self.shown.borrow();
            shown.get(usize::try_from(row.index()).ok()?).cloned()
        });
        self.selected
            .replace(contact.as_ref().map(|contact| contact.id.clone()));
        match contact {
            Some(contact) => {
                glib::spawn_future_local(self.clone().show_card(contact));
            }
            None => self.card.set_child(None::<&gtk::Widget>),
        }
    }

    async fn show_card(self: Rc<Self>, contact: ContactEntry) {
        let details = self.client.contact_details(contact.id.clone()).await;
        // The user may have moved on meanwhile, or a sync has brought another version.
        if !self.shown.borrow().contains(&contact)
            || self.selected.borrow().as_ref() != Some(&contact.id)
        {
            return;
        }
        let focused = self
            .card
            .root()
            .and_then(|root| root.focus())
            .filter(|focus| focus.is_ancestor(&self.card))
            .map(|focus| focus.widget_name());
        let card: gtk::Widget = match details {
            Ok(details) => self.card_of(&contact, &details.draft).upcast(),
            Err(CoreError::NotFound) => return,
            Err(_) => adw::StatusPage::builder()
                .icon_name("lucide-triangle-alert-symbolic")
                .title("Could Not Load Your Data")
                .build()
                .upcast(),
        };
        self.card.set_child(Some(&card));
        // The button that had the focus was made anew.
        if let Some(button) = focused.and_then(|name| find(&self.card, &name)) {
            button.grab_focus();
        }
    }

    fn avatar(&self, contact: &ContactEntry, size: i32) -> adw::Avatar {
        let avatar = adw::Avatar::new(size, Some(&contact.name), !contact.is_group);
        if contact.is_group {
            avatar.set_icon_name(Some("lucide-users-symbolic"));
        }
        if contact.has_photo {
            let (client, id) = (self.client.clone(), contact.id.clone());
            glib::spawn_future_local(glib::clone!(
                #[weak]
                avatar,
                async move {
                    if let Ok(photo) = client.contact_photo(id).await {
                        avatar.set_custom_image(photo.and_then(picture).as_ref());
                    }
                }
            ));
        }
        avatar
    }

    fn row(&self, contact: &ContactEntry) -> gtk::ListBoxRow {
        let line = gtk::Box::builder()
            .spacing(12)
            .margin_top(6)
            .margin_bottom(6)
            .build();
        line.append(&self.avatar(contact, 32));
        let texts = gtk::Box::builder()
            .orientation(gtk::Orientation::Vertical)
            .valign(gtk::Align::Center)
            .hexpand(true)
            .build();
        texts.append(&title_label(&contact.name));
        let detail = if contact.email.is_empty() {
            &contact.phone
        } else {
            &contact.email
        };
        if !detail.is_empty() {
            let detail = title_label(detail);
            detail.add_css_class("dim-label");
            detail.add_css_class("caption");
            texts.append(&detail);
        }
        line.append(&texts);
        let mut spoken = vec![contact.name.as_str()];
        if contact.waiting {
            line.append(&dot("#808080", true));
            spoken.push("Not synced yet");
        }
        if contact.favorite {
            line.append(&gtk::Image::from_icon_name("lucide-star-filled-symbolic"));
            spoken.push("Favorite");
        }
        let row = gtk::ListBoxRow::builder()
            .child(&line)
            .name(format!("{} contact", contact.id))
            .build();
        row.update_property(&[accessible::Property::Label(&spoken.join(", "))]);
        row
    }

    fn card_of(
        self: &Rc<Self>,
        contact: &ContactEntry,
        draft: &ContactDraft,
    ) -> gtk::ScrolledWindow {
        let content = gtk::Box::builder()
            .orientation(gtk::Orientation::Vertical)
            .spacing(18)
            .margin_top(24)
            .margin_bottom(24)
            .margin_start(18)
            .margin_end(18)
            .build();
        content.append(&self.card_header(contact, draft));

        for (rows, launch) in [
            (&draft.phones, ("tel", "lucide-phone-symbolic", "Call")),
            (&draft.emails, ("mailto", "lucide-mail-symbolic", "Write")),
        ] {
            let lines = rows.iter().map(|row| {
                let line = property(&kind_name(&row.kind), &row.value);
                line.add_suffix(&launch_button(launch, &row.value));
                line
            });
            append_group(&content, lines);
        }
        let addresses = draft.addresses.iter().map(|row| {
            let city = [row.postal_code.as_str(), row.city.as_str()];
            let city = filled(&city).join(" ");
            let lines = [&*row.street, &*city, &*row.region, &*row.country];
            property(&kind_name(&row.kind), &filled(&lines).join("\n"))
        });
        append_group(&content, addresses);
        let born = draft.born.as_ref().map(birthday_text);
        let labels = (!draft.labels.is_empty()).then(|| draft.labels.join(", "));
        let notes = (!draft.notes.is_empty()).then(|| draft.notes.clone());
        for (title, text) in [("Birthday", born), ("Notes", notes), ("Labels", labels)] {
            append_group(
                &content,
                text.map(|text| property(title, &text)).into_iter(),
            );
        }
        let clamp = adw::Clamp::builder()
            .maximum_size(560)
            .child(&content)
            .build();
        gtk::ScrolledWindow::builder()
            .hscrollbar_policy(gtk::PolicyType::Never)
            .child(&clamp)
            .build()
    }

    fn card_header(self: &Rc<Self>, contact: &ContactEntry, draft: &ContactDraft) -> gtk::Box {
        let header = gtk::Box::builder().spacing(12).build();
        header.append(&self.avatar(contact, 64));
        let names = gtk::Box::builder()
            .orientation(gtk::Orientation::Vertical)
            .valign(gtk::Align::Center)
            .hexpand(true)
            .build();
        let name = gtk::Label::builder()
            .label(contact.name.as_str())
            .xalign(0.0)
            .wrap(true)
            .wrap_mode(pango::WrapMode::WordChar)
            .css_classes(["title-2"])
            .accessible_role(gtk::AccessibleRole::Heading)
            .build();
        names.append(&name);
        let work = [draft.job_title.as_str(), draft.company.as_str()];
        let work: Vec<_> = filled(&work)
            .into_iter()
            .filter(|text| *text != contact.name)
            .collect();
        if !work.is_empty() {
            let work = title_label(&work.join(", "));
            work.add_css_class("dim-label");
            names.append(&work);
        }
        header.append(&names);
        if contact.can_write {
            let (icon, title) = if contact.favorite {
                ("lucide-star-filled-symbolic", "Remove from Favorites")
            } else {
                ("lucide-star-symbolic", "Add to Favorites")
            };
            // The name is to find it again when the card is made anew.
            let star = gtk::Button::builder()
                .icon_name(icon)
                .tooltip_text(title)
                .valign(gtk::Align::Center)
                .css_classes(["flat"])
                .name(format!("{} favorite", contact.id))
                .build();
            star.update_property(&[accessible::Property::Label(title)]);
            star.connect_clicked(glib::clone!(
                #[weak(rename_to = this)]
                self,
                #[to_owned]
                contact,
                move |_| {
                    if let Some(set_favorite) = &*this.set_favorite.borrow() {
                        set_favorite(contact.clone(), !contact.favorite);
                    }
                }
            ));
            header.append(&star);
            let edit = gtk::Button::builder()
                .label("Edit")
                .valign(gtk::Align::Center)
                .action_name("win.open-contact")
                .action_target(&contact.id.to_variant())
                .name(format!("{} edit", contact.id))
                .build();
            header.append(&edit);
        }
        header
    }
}

fn append_group(content: &gtk::Box, rows: impl Iterator<Item = adw::ActionRow>) {
    let mut rows = rows.peekable();
    if rows.peek().is_none() {
        return;
    }
    let group = adw::PreferencesGroup::new();
    for row in rows {
        group.add(&row);
    }
    content.append(&group);
}

fn property(title: &str, value: &str) -> adw::ActionRow {
    adw::ActionRow::builder()
        .use_markup(false)
        .title(title)
        .subtitle(value)
        .subtitle_selectable(true)
        .css_classes(["property"])
        .build()
}

/// Hands the number or the address to the app the user has for it.
fn launch_button((scheme, icon, title): (&'static str, &str, &str), value: &str) -> gtk::Button {
    let name = format!("{title} {value}");
    let button = gtk::Button::builder()
        .icon_name(icon)
        .tooltip_text(title)
        .valign(gtk::Align::Center)
        .css_classes(["flat"])
        .build();
    button.update_property(&[accessible::Property::Label(&name)]);
    let address: String = if scheme == "tel" {
        value
            .chars()
            .filter(|c| "+*#0123456789".contains(*c))
            .collect()
    } else {
        value.to_owned()
    };
    // The card may have come from somebody else, so only the address goes into the link.
    let address = glib::Uri::escape_string(&address, Some("@+"), false);
    let link = format!("{scheme}:{address}");
    button.connect_clicked(move |button| {
        let window = button.root().and_downcast::<gtk::Window>();
        gtk::UriLauncher::new(&link).launch(window.as_ref(), None::<&gio::Cancellable>, |_| {});
    });
    button
}

fn filled<'a>(texts: &[&'a str]) -> Vec<&'a str> {
    let texts = texts.iter().copied();
    texts.filter(|text| !text.is_empty()).collect()
}

fn birthday_text(born: &Birthday) -> String {
    match born {
        Birthday::Text { words } => words.clone(),
        Birthday::Date { year, month, day } => {
            let date = CivilDate {
                year: year.unwrap_or(2000),
                month: *month,
                day: *day,
            };
            let format = if year.is_some() {
                "%-d %B %Y"
            } else {
                "%-d %B"
            };
            text(date, format)
        }
    }
}

pub fn picture(photo: Vec<u8>) -> Option<gdk::Texture> {
    gdk::Texture::from_bytes(&glib::Bytes::from_owned(photo)).ok()
}

/// What the core takes for new rows. Any other kind is a label from the card.
pub const PHONES: [&str; 20] = [
    "cell",
    "home",
    "work",
    "voice",
    "fax",
    "home,fax",
    "work,fax",
    "pager",
    "text",
    "video",
    "textphone",
    "callback",
    "main",
    "car",
    "msg",
    "bbs",
    "modem",
    "isdn",
    "pcs",
    "other",
];
pub const PLACES: [&str; 3] = ["home", "work", "other"];

pub fn kind_name(kind: &str) -> String {
    let name = match kind {
        "cell" => "Mobile",
        "home" => "Home",
        "work" => "Work",
        "voice" => "Voice",
        "fax" => "Fax",
        "home,fax" => "Home Fax",
        "work,fax" => "Work Fax",
        "pager" => "Pager",
        "text" => "Text Messages",
        "video" => "Video",
        "textphone" => "Textphone",
        "callback" => "Callback",
        "main" => "Main",
        "car" => "Car",
        "msg" => "Answering Service",
        "bbs" => "BBS",
        "modem" => "Modem",
        "isdn" => "ISDN",
        "pcs" => "PCS",
        "other" => "Other",
        _ => kind,
    };
    name.to_owned()
}

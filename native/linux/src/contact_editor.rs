//! Creates, changes or deletes a contact.

use std::cell::RefCell;
use std::path::Path;
use std::rc::Rc;
use std::sync::Arc;

use adw::prelude::*;
use gtk::gdk_pixbuf::{InterpType, Pixbuf};
use gtk::{accessible, glib};
use silentsuite_core::{
    AddressRow, Birthday, CivilDate, ContactDetails, ContactDraft, ContactRow, CoreClient,
    CoreError, ItemList, PhotoEdit, WaitingChange, WaitingContent,
};

use crate::contacts::{kind_name, picture, PHONES, PLACES};
use crate::frame::{Fields, Frame, Target};
use crate::labels::{remove_button, Labels};
use crate::moment_row::DayRow;
use crate::notes::Notes;
use crate::sign_in::name_entry;

/// The kind of a row, for example a phone at home, and the place the core has for the row.
struct Kind {
    stored_row: Option<i32>,
    names: Vec<String>,
    choice: gtk::DropDown,
}

impl Kind {
    /// A kind that is not among `known` is a label from the card, and stays a choice.
    fn new(frame: &Rc<Frame>, stored_row: Option<i32>, kind: &str, known: &[&str]) -> Self {
        let mut names: Vec<_> = known.iter().map(|&name| name.to_owned()).collect();
        if !known.contains(&kind) {
            names.insert(0, kind.to_owned());
        }
        let shown: Vec<_> = names.iter().map(|name| kind_name(name)).collect();
        let shown: Vec<_> = shown.iter().map(String::as_str).collect();
        let choice = gtk::DropDown::from_strings(&shown);
        choice.set_valign(gtk::Align::Center);
        choice.add_css_class("flat");
        choice.update_property(&[accessible::Property::Label("Kind")]);
        let selected = names.iter().position(|name| name == kind);
        choice.set_selected(selected.unwrap_or(0) as u32);
        choice.connect_selected_notify(glib::clone!(
            #[weak]
            frame,
            move |_| frame.changed()
        ));
        Self {
            stored_row,
            names,
            choice,
        }
    }

    fn name(&self) -> String {
        let name = self.names.get(self.choice.selected() as usize);
        name.cloned().unwrap_or_default()
    }
}

/// The phones or the emails.
struct Values {
    frame: Rc<Frame>,
    group: adw::PreferencesGroup,
    title: &'static str,
    kinds: &'static [&'static str],
    rows: RefCell<Vec<(Kind, adw::EntryRow)>>,
}

impl Values {
    fn new(frame: &Rc<Frame>, title: &'static str, kinds: &'static [&'static str]) -> Rc<Self> {
        let this = Rc::new(Self {
            frame: frame.clone(),
            group: adw::PreferencesGroup::builder().title(title).build(),
            title,
            kinds,
            rows: RefCell::default(),
        });
        let add = add_button(title);
        add.connect_clicked(glib::clone!(
            #[weak]
            this,
            move |_| {
                this.add_new().grab_focus();
            }
        ));
        this.group.set_header_suffix(Some(&add));
        this
    }

    fn add_new(self: &Rc<Self>) -> adw::EntryRow {
        self.add(&ContactRow {
            stored_row: None,
            kind: self.kinds[0].to_owned(),
            value: String::new(),
        })
    }

    fn add(self: &Rc<Self>, value: &ContactRow) -> adw::EntryRow {
        let kind = Kind::new(&self.frame, value.stored_row, &value.kind, self.kinds);
        let row = entry(&self.frame, self.title);
        row.set_text(&value.value);
        row.add_prefix(&kind.choice);
        let remove = remove_button(&format!("Remove {}", self.title));
        remove.connect_clicked(glib::clone!(
            #[weak(rename_to = this)]
            self,
            #[weak]
            row,
            move |_| {
                this.group.remove(&row);
                this.rows.borrow_mut().retain(|(_, other)| *other != row);
                this.frame.changed();
            }
        ));
        row.add_suffix(&remove);
        self.group.add(&row);
        self.rows.borrow_mut().push((kind, row.clone()));
        row
    }

    fn set(self: &Rc<Self>, values: &[ContactRow]) {
        for (_, row) in self.rows.take() {
            self.group.remove(&row);
        }
        for value in values {
            self.add(value);
        }
    }

    /// Without new rows that nothing was typed into.
    fn all(&self) -> Vec<ContactRow> {
        let rows = self.rows.borrow();
        let rows = rows.iter().map(|(kind, row)| ContactRow {
            stored_row: kind.stored_row,
            kind: kind.name(),
            value: row.text().into(),
        });
        rows.filter(|row| row.stored_row.is_some() || !row.value.trim().is_empty())
            .collect()
    }
}

struct Address {
    kind: Kind,
    /// The editor does not show these yet.
    po_box: String,
    second_line: String,
    group: adw::PreferencesGroup,
    street: adw::EntryRow,
    postal_code: adw::EntryRow,
    city: adw::EntryRow,
    region: adw::EntryRow,
    country: adw::EntryRow,
}

struct Addresses {
    frame: Rc<Frame>,
    group: adw::PreferencesGroup,
    /// Each address is a group of its own in here.
    list: gtk::Box,
    all: RefCell<Vec<Rc<Address>>>,
}

impl Addresses {
    fn new(frame: &Rc<Frame>) -> Rc<Self> {
        let this = Rc::new(Self {
            frame: frame.clone(),
            group: adw::PreferencesGroup::builder().title("Address").build(),
            list: gtk::Box::builder()
                .orientation(gtk::Orientation::Vertical)
                .spacing(12)
                .build(),
            all: RefCell::default(),
        });
        this.group.add(&this.list);
        let add = add_button("Address");
        add.connect_clicked(glib::clone!(
            #[weak]
            this,
            move |_| {
                let address = this.add(&AddressRow {
                    stored_row: None,
                    kind: PLACES[0].to_owned(),
                    po_box: String::new(),
                    second_line: String::new(),
                    street: String::new(),
                    city: String::new(),
                    region: String::new(),
                    postal_code: String::new(),
                    country: String::new(),
                });
                address.street.grab_focus();
            }
        ));
        this.group.set_header_suffix(Some(&add));
        this
    }

    fn add(self: &Rc<Self>, value: &AddressRow) -> Rc<Address> {
        let field = |title, text: &str| {
            let row = entry(&self.frame, title);
            row.set_text(text);
            row
        };
        let address = Rc::new(Address {
            kind: Kind::new(&self.frame, value.stored_row, &value.kind, &PLACES),
            po_box: value.po_box.clone(),
            second_line: value.second_line.clone(),
            group: adw::PreferencesGroup::new(),
            street: field("Street", &value.street),
            postal_code: field("Postal Code", &value.postal_code),
            city: field("City", &value.city),
            region: field("State", &value.region),
            country: field("Country", &value.country),
        });
        let remove = remove_button("Remove Address");
        remove.connect_clicked(glib::clone!(
            #[weak(rename_to = this)]
            self,
            #[weak]
            address,
            move |_| {
                this.list.remove(&address.group);
                this.all
                    .borrow_mut()
                    .retain(|other| !Rc::ptr_eq(other, &address));
                this.frame.changed();
            }
        ));
        address.street.add_prefix(&address.kind.choice);
        address.street.add_suffix(&remove);
        for row in [
            &address.street,
            &address.postal_code,
            &address.city,
            &address.region,
            &address.country,
        ] {
            address.group.add(row);
        }
        self.list.append(&address.group);
        self.all.borrow_mut().push(address.clone());
        address
    }

    fn set(self: &Rc<Self>, values: &[AddressRow]) {
        for address in self.all.take() {
            self.list.remove(&address.group);
        }
        for value in values {
            self.add(value);
        }
    }

    /// Without new ones that nothing was typed into.
    fn all(&self) -> Vec<AddressRow> {
        let all = self.all.borrow();
        let all = all.iter().map(|address| AddressRow {
            stored_row: address.kind.stored_row,
            kind: address.kind.name(),
            po_box: address.po_box.clone(),
            second_line: address.second_line.clone(),
            street: address.street.text().into(),
            city: address.city.text().into(),
            region: address.region.text().into(),
            postal_code: address.postal_code.text().into(),
            country: address.country.text().into(),
        });
        let is_empty = |row: &AddressRow| {
            [
                &row.street,
                &row.city,
                &row.region,
                &row.postal_code,
                &row.country,
            ]
            .iter()
            .all(|text| text.trim().is_empty())
        };
        all.filter(|row| row.stored_row.is_some() || !is_empty(row))
            .collect()
    }
}

pub struct ContactEditor {
    frame: Rc<Frame>,
    /// All of the account.
    books: Vec<ItemList>,
    /// The IDs in the address book field.
    choices: RefCell<Vec<String>>,
    /// Nothing for a new contact.
    details: RefCell<Option<ContactDetails>>,
    /// The draft the fields came from. Nothing for a new contact.
    source: RefCell<Option<ContactDraft>>,
    /// What the fields say when nothing was typed.
    filled: RefCell<Option<ContactDraft>>,
    photo: RefCell<PhotoEdit>,
    /// The one of a kept change is not typed.
    filled_photo: RefCell<PhotoEdit>,
    stored_photo: RefCell<Option<Vec<u8>>>,

    avatar: adw::Avatar,
    photo_group: adw::PreferencesGroup,
    choose_photo: gtk::Button,
    remove_photo: gtk::Button,
    given: adw::EntryRow,
    family: adw::EntryRow,
    prefix: adw::EntryRow,
    suffix: adw::EntryRow,
    phones: Rc<Values>,
    emails: Rc<Values>,
    addresses: Rc<Addresses>,
    company: adw::EntryRow,
    job_title: adw::EntryRow,
    book: adw::ComboRow,
    birthday: Rc<DayRow>,
    no_year: adw::SwitchRow,
    notes: Notes,
    labels: Rc<Labels>,
}

impl ContactEditor {
    pub fn open(
        client: Arc<CoreClient>,
        books: Vec<ItemList>,
        target: Target,
        window: &adw::ApplicationWindow,
    ) -> Rc<Frame> {
        let frame = Frame::new(client, "Contact");
        let editor = Rc::new(Self::new(&frame, books));
        editor.build();
        editor.connect();
        frame.open(editor.clone(), window);
        match target {
            Target::Contact(id) => {
                glib::spawn_future_local(async move {
                    editor.frame.load(editor.load(id)).await;
                });
            }
            Target::Kept(change, problem) => {
                glib::spawn_future_local(async move {
                    if editor.frame.load(editor.reopen(*change)).await {
                        editor.frame.set_problem(problem);
                        editor.given.grab_focus();
                    }
                });
            }
            _ => {
                editor.fill(None);
                editor.given.grab_focus();
            }
        }
        frame
    }

    fn new(frame: &Rc<Frame>, books: Vec<ItemList>) -> Self {
        let button = |label| {
            gtk::Button::builder()
                .label(label)
                .valign(gtk::Align::Center)
                .build()
        };
        Self {
            frame: frame.clone(),
            books,
            choices: RefCell::default(),
            details: RefCell::default(),
            source: RefCell::default(),
            filled: RefCell::default(),
            photo: RefCell::new(PhotoEdit::Keep),
            filled_photo: RefCell::new(PhotoEdit::Keep),
            stored_photo: RefCell::default(),
            avatar: adw::Avatar::new(64, None, true),
            photo_group: adw::PreferencesGroup::new(),
            choose_photo: button("Choose Photo…"),
            remove_photo: button("Remove Photo"),
            given: entry(frame, "Given Name"),
            family: entry(frame, "Family Name"),
            prefix: entry(frame, "Prefix"),
            suffix: entry(frame, "Suffix"),
            phones: Values::new(frame, "Phone", &PHONES),
            emails: Values::new(frame, "Email", &PLACES),
            addresses: Addresses::new(frame),
            company: entry(frame, "Company"),
            job_title: entry(frame, "Job Title"),
            book: adw::ComboRow::builder().title("Address Book").build(),
            birthday: DayRow::new("Birthday"),
            no_year: adw::SwitchRow::builder().title("No Year").build(),
            notes: Notes::new(frame),
            labels: Labels::new(frame),
        }
    }

    fn build(&self) {
        let picture = gtk::Box::builder()
            .spacing(12)
            .halign(gtk::Align::Center)
            .build();
        picture.append(&self.avatar);
        picture.append(&self.choose_photo);
        picture.append(&self.remove_photo);
        self.photo_group.add(&picture);
        let name = adw::PreferencesGroup::new();
        for row in [&self.given, &self.family, &self.prefix, &self.suffix] {
            name.add(row);
        }
        let work = adw::PreferencesGroup::new();
        work.add(&self.company);
        work.add(&self.job_title);
        let book = adw::PreferencesGroup::new();
        book.add(&self.book);
        let personal = adw::PreferencesGroup::new();
        personal.add(self.birthday.row());
        personal.add(&self.no_year);
        for group in [
            &self.photo_group,
            &name,
            &self.phones.group,
            &self.emails.group,
            &self.addresses.group,
            &work,
            &book,
            &personal,
            &self.notes.group,
            &self.labels.group,
        ] {
            self.frame.add(group);
        }
    }

    fn connect(self: &Rc<Self>) {
        for row in [&self.given, &self.family] {
            row.connect_changed(glib::clone!(
                #[weak(rename_to = this)]
                self,
                move |_| this.show()
            ));
        }
        self.book.connect_selected_notify(glib::clone!(
            #[weak(rename_to = this)]
            self,
            move |_| this.frame.changed()
        ));
        self.birthday.connect_changed(glib::clone!(
            #[weak(rename_to = this)]
            self,
            move || {
                this.show();
                this.frame.changed();
            }
        ));
        self.no_year.connect_active_notify(glib::clone!(
            #[weak(rename_to = this)]
            self,
            move |_| {
                this.show();
                this.frame.changed();
            }
        ));
        self.choose_photo.connect_clicked(glib::clone!(
            #[weak(rename_to = this)]
            self,
            move |_| {
                glib::spawn_future_local(this.pick_photo());
            }
        ));
        self.remove_photo.connect_clicked(glib::clone!(
            #[weak(rename_to = this)]
            self,
            move |_| {
                let has_stored = this.stored_photo.borrow().is_some();
                this.photo.replace(if has_stored {
                    PhotoEdit::Remove
                } else {
                    PhotoEdit::Keep
                });
                this.show();
                this.frame.changed();
                // This button is gone now.
                this.choose_photo.grab_focus();
            }
        ));
    }

    async fn pick_photo(self: Rc<Self>) {
        let pictures = gtk::FileFilter::new();
        pictures.add_mime_type("image/*");
        let dialog = gtk::FileDialog::builder()
            .title("Choose Photo")
            .default_filter(&pictures)
            .build();
        let window = self.frame.dialog.root().and_downcast::<gtk::Window>();
        // It fails when the user closes the dialog.
        let Ok(file) = dialog.open_future(window.as_ref()).await else {
            return;
        };
        match file.path().and_then(|path| small_photo(&path)) {
            Some(jpeg) => {
                self.photo.replace(PhotoEdit::Replace { jpeg });
                self.show();
                self.frame.changed();
            }
            None => self.frame.say("This picture cannot be used.").await,
        }
    }

    fn writable(&self, id: &str) -> String {
        let mut writable = self.books.iter().filter(|book| book.can_write);
        let first = writable.clone().next();
        let book = writable.find(|book| book.id == id).or(first);
        book.map_or_else(String::new, |book| book.id.clone())
    }

    fn fill(&self, draft: Option<ContactDraft>) {
        let book_id = match &draft {
            Some(draft) => draft.book_id.clone(),
            None => self.writable(""),
        };
        // The core cannot move a contact to another address book yet.
        let is_new = self.details.borrow().is_none();
        let choices = self
            .books
            .iter()
            .filter(|book| book.id == book_id || is_new && book.can_write);
        let names: gtk::StringList = choices.clone().map(|choice| choice.name.clone()).collect();
        let ids: Vec<_> = choices.map(|choice| choice.id.clone()).collect();
        let selected = ids.iter().position(|id| *id == book_id);
        self.choices.replace(ids);
        self.book.set_model(Some(&names));
        self.book.set_selected(selected.unwrap_or(0) as u32);

        self.source.replace(draft.clone());
        if let Some(draft) = &draft {
            for (row, text) in [
                (&self.given, &draft.given),
                (&self.family, &draft.family),
                (&self.prefix, &draft.prefix),
                (&self.suffix, &draft.suffix),
                (&self.company, &draft.company),
                (&self.job_title, &draft.job_title),
            ] {
                row.set_text(text);
            }
            self.phones.set(&draft.phones);
            self.emails.set(&draft.emails);
            self.addresses.set(&draft.addresses);
            self.notes.set(&draft.notes);
            self.labels.set(&draft.labels);
            self.set_birthday(draft.born.as_ref());
        } else {
            self.phones.add_new();
            self.emails.add_new();
        }
        self.show();
        self.filled.replace(Some(self.draft()));
        self.filled_photo.replace(self.photo.borrow().clone());
        self.frame.set_filled();
    }

    fn set_birthday(&self, born: Option<&Birthday>) {
        match born {
            None => self.birthday.set(None),
            Some(Birthday::Text { words }) => self.birthday.set_words(words),
            Some(Birthday::Date { year, month, day }) => {
                self.no_year.set_active(year.is_none());
                self.birthday.set(Some(CivilDate {
                    // It has every day.
                    year: year.unwrap_or(2000),
                    month: *month,
                    day: *day,
                }));
            }
        }
    }

    fn born(&self) -> Option<Birthday> {
        if let Some(words) = self.birthday.words() {
            return Some(Birthday::Text { words });
        }
        self.birthday.day().map(|day| Birthday::Date {
            year: (!self.no_year.is_active()).then_some(day.year),
            month: day.month,
            day: day.day,
        })
    }

    /// Shows what depends on other fields.
    fn show(&self) {
        let has_date = self.birthday.is_set() && self.birthday.words().is_none();
        self.no_year.set_visible(has_date);
        self.birthday.set_has_year(!self.no_year.is_active());

        let photo = match &*self.photo.borrow() {
            PhotoEdit::Keep => self.stored_photo.borrow().clone(),
            PhotoEdit::Remove => None,
            PhotoEdit::Replace { jpeg } => Some(jpeg.clone()),
        };
        self.remove_photo.set_visible(photo.is_some());
        self.avatar
            .set_custom_image(photo.and_then(picture).as_ref());
        let name = format!("{} {}", self.given.text(), self.family.text());
        self.avatar.set_text(Some(name.trim()));
    }

    fn draft(&self) -> ContactDraft {
        let source = self.source.borrow();
        let text = |row: &adw::EntryRow| String::from(row.text());
        let (given, family) = (text(&self.given), text(&self.family));
        let company = text(&self.company);
        let choices = self.choices.borrow();
        let book = choices.get(self.book.selected() as usize);
        ContactDraft {
            book_id: book.cloned().unwrap_or_default(),
            shown_name: shown_name(source.as_ref(), &given, &family, &company),
            prefix: text(&self.prefix),
            given,
            middle: source
                .as_ref()
                .map_or_else(String::new, |source| source.middle.clone()),
            family,
            suffix: text(&self.suffix),
            company,
            departments: source
                .as_ref()
                .map_or_else(Vec::new, |source| source.departments.clone()),
            job_title: text(&self.job_title),
            notes: self.notes.text(),
            phones: self.phones.all(),
            emails: self.emails.all(),
            addresses: self.addresses.all(),
            more: source
                .as_ref()
                .map_or_else(Vec::new, |source| source.more.clone()),
            born: self.born(),
            labels: self.labels.all(),
            favorite: source.as_ref().is_some_and(|source| source.favorite),
        }
    }

    async fn load(&self, contact_id: String) -> Result<(), CoreError> {
        let details = self.frame.client.contact_details(contact_id).await?;
        self.open_contact(details).await;
        Ok(())
    }

    async fn open_contact(&self, details: ContactDetails) {
        let draft = details.draft.clone();
        self.set_details(details).await;
        self.photo.replace(PhotoEdit::Keep);
        self.fill(Some(draft));
    }

    async fn set_details(&self, details: ContactDetails) {
        let id = details.contact_id.clone();
        let photo = self.frame.client.contact_photo(id).await;
        self.stored_photo.replace(photo.ok().flatten());
        self.frame.set_stored(&details.revision, details.can_write);
        self.details.replace(Some(details));
    }

    /// Shows what the user typed over the contact as it is now. See `Editor::reopen`.
    async fn reopen(&self, change: WaitingChange) -> Result<(), CoreError> {
        let WaitingContent::ForContact {
            contact_id,
            revision,
            draft: Some(mut draft),
            photo,
            photo_lost,
        } = change.content
        else {
            return Err(CoreError::NotFound);
        };
        self.frame.keep(change.change_id);
        let details = match contact_id {
            Some(id) => self.frame.client.contact_details(id).await,
            None => Err(CoreError::NotFound),
        };
        match details {
            Ok(details) if details.can_write || self.writable("").is_empty() => {
                let can_write = details.can_write;
                self.set_details(details).await;
                // The rows of the draft belong to this version, which can be older.
                if let Some(revision) = revision {
                    self.frame.set_stored(&revision, can_write);
                }
            }
            Ok(_) | Err(CoreError::NotFound) => {
                draft.book_id = self.writable(&draft.book_id);
                make_new(&mut draft);
            }
            Err(error) => return Err(error),
        }
        self.photo.replace(photo);
        if photo_lost {
            // It has to become a new one, which cannot get the photo it had.
            let text = "The old photo cannot be kept.";
            self.photo_group.set_description(Some(text));
        }
        self.fill(Some(draft));
        Ok(())
    }

    /// See `Fields::adopt`. It is the contact that says what the kept change said.
    async fn find_saved(self: Rc<Self>) {
        let Some(saved) = self.filled.borrow().clone() else {
            return;
        };
        let client = &self.frame.client;
        let contacts = client.contacts(String::new()).await;
        for contact in contacts.unwrap_or_default() {
            if contact.book_id != saved.book_id {
                continue;
            }
            let Ok(details) = client.contact_details(contact.id).await else {
                continue;
            };
            if details.can_write && is_saved(&details.draft, &saved) {
                self.set_details(details).await;
                self.frame.set_settled();
                // The core cannot move it to the one the user may have chosen.
                let choices = self.choices.borrow().clone();
                if let Some(index) = choices.iter().position(|id| *id == saved.book_id) {
                    self.book.set_selected(index as u32);
                }
                return;
            }
        }
    }

    async fn save_contact(self: Rc<Self>) {
        let draft = self.draft();
        let photo = self.photo.borrow().clone();
        let details = self.details.borrow().clone();
        let is_unchanged = details
            .as_ref()
            .is_some_and(|details| details.draft == draft);
        if is_unchanged && photo == PhotoEdit::Keep {
            return self.frame.close_unchanged().await;
        }
        let client = self.frame.client.clone();
        let replaces = self.frame.kept();
        let revision = self.frame.revision().unwrap_or_default();
        self.frame
            .run(async move {
                match details {
                    Some(details) => {
                        client
                            .update_contact(details.contact_id, revision, draft, photo, replaces)
                            .await
                    }
                    None => client.create_contact(draft, photo, replaces).await,
                }
            })
            .await;
    }

    async fn delete_contact(self: Rc<Self>) {
        let Some(details) = self.details.borrow().clone() else {
            return;
        };
        if !self
            .frame
            .may_delete("Delete this contact?", "Delete Contact")
            .await
        {
            return;
        }
        let client = self.frame.client.clone();
        let replaces = self.frame.kept();
        let revision = self.frame.revision().unwrap_or_default();
        self.frame
            .run(async move {
                client
                    .delete_contact(details.contact_id, revision, replaces)
                    .await
            })
            .await;
    }

    async fn reload_contact(self: Rc<Self>) {
        let details = self.details.borrow().clone();
        let Some(id) = details.map(|details| details.contact_id) else {
            return;
        };
        let this = &self;
        let show = move |outdated: Option<String>| {
            let id = id.clone();
            async move {
                let details = this.frame.client.contact_details(id).await?;
                let is_new = outdated.as_ref() != Some(&details.revision);
                if is_new {
                    this.open_contact(details).await;
                }
                Ok(is_new)
            }
        };
        self.frame.reload(show).await;
    }
}

impl Fields for ContactEditor {
    fn has_typed(&self) -> bool {
        *self.photo.borrow() != *self.filled_photo.borrow()
            || self.filled.borrow().as_ref() != Some(&self.draft())
    }

    /// The core needs one of the names, or the one an imported card came with.
    fn can_save(&self) -> bool {
        let draft = self.draft();
        [draft.given, draft.family, draft.company, draft.shown_name]
            .iter()
            .any(|name| !name.trim().is_empty())
    }

    fn save(self: Rc<Self>) {
        glib::spawn_future_local(self.save_contact());
    }

    fn delete(self: Rc<Self>) {
        glib::spawn_future_local(self.delete_contact());
    }

    fn reload(self: Rc<Self>) {
        glib::spawn_future_local(self.reload_contact());
    }

    fn adopt(self: Rc<Self>) {
        glib::spawn_future_local(self.find_saved());
    }
}

fn entry(frame: &Rc<Frame>, title: &str) -> adw::EntryRow {
    let row = adw::EntryRow::builder().title(title).build();
    name_entry(&row);
    row.set_activates_default(true);
    row.connect_changed(glib::clone!(
        #[weak]
        frame,
        move |_| frame.changed()
    ));
    row
}

fn add_button(what: &str) -> gtk::Button {
    let name = format!("Add {what}");
    let button = gtk::Button::builder()
        .icon_name("lucide-plus-symbolic")
        .tooltip_text(name.as_str())
        .css_classes(["flat"])
        .build();
    button.update_property(&[accessible::Property::Label(&name)]);
    button
}

/// The name in the list. A card can have one that is not made of its other fields, so it stays
/// until those change. When it is empty, the core makes a new one.
fn shown_name(source: Option<&ContactDraft>, given: &str, family: &str, company: &str) -> String {
    let Some(source) = source else {
        return String::new();
    };
    let is_same_name = given == source.given && family == source.family;
    let is_company = given.is_empty() && family.is_empty() && source.shown_name == source.company;
    if !is_same_name || is_company && company != source.company {
        return String::new();
    }
    source.shown_name.clone()
}

/// The picture in the size the web app stores, or nothing if the file is not a picture.
fn small_photo(path: &Path) -> Option<Vec<u8>> {
    const SIZE: i32 = 256;

    let picture = Pixbuf::from_file(path).ok()?;
    let picture = picture.apply_embedded_orientation().unwrap_or(picture);
    let (width, height) = (picture.width(), picture.height());
    let longest = width.max(height);
    let picture = if longest > SIZE {
        let scaled = |length: i32| {
            let length = i64::from(length) * i64::from(SIZE) / i64::from(longest);
            length.max(1) as i32
        };
        picture.scale_simple(scaled(width), scaled(height), InterpType::Bilinear)?
    } else {
        picture
    };
    picture.save_to_bufferv("jpeg", &[("quality", "85")]).ok()
}

/// The card is gone, so its rows are new ones.
fn make_new(draft: &mut ContactDraft) {
    for row in draft.phones.iter_mut().chain(&mut draft.emails) {
        row.stored_row = None;
    }
    for row in &mut draft.addresses {
        row.stored_row = None;
    }
    for row in &mut draft.more {
        row.stored_row = None;
    }
}

/// Whether `now`, which is stored, came from the new card `draft`. Its rows have a place now, and the
/// core may have made its name.
fn is_saved(now: &ContactDraft, draft: &ContactDraft) -> bool {
    let mut now = now.clone();
    make_new(&mut now);
    if draft.shown_name.is_empty() {
        now.shown_name.clear();
    }
    now == *draft
}

#[cfg(test)]
mod tests {
    use super::*;

    fn card(shown_name: &str, given: &str, company: &str) -> ContactDraft {
        ContactDraft {
            book_id: String::new(),
            shown_name: shown_name.to_owned(),
            prefix: String::new(),
            given: given.to_owned(),
            middle: String::new(),
            family: String::new(),
            suffix: String::new(),
            company: company.to_owned(),
            departments: Vec::new(),
            job_title: String::new(),
            notes: String::new(),
            phones: Vec::new(),
            emails: Vec::new(),
            addresses: Vec::new(),
            more: Vec::new(),
            born: None,
            labels: Vec::new(),
            favorite: false,
        }
    }

    #[test]
    fn a_new_card_is_found_when_it_is_stored() {
        let row = |stored_row, kind: &str| ContactRow {
            stored_row,
            kind: kind.to_owned(),
            value: "+49 30 23125 101".to_owned(),
        };
        let mut new = card("", "Ada", "");
        new.phones = vec![row(Some(4), "Boat"), row(None, "home,fax")];
        make_new(&mut new);
        assert_eq!(new.phones, [row(None, "Boat"), row(None, "home,fax")]);

        let mut stored = card("Ada", "Ada", "");
        stored.phones = vec![row(Some(0), "Boat"), row(Some(1), "home,fax")];
        assert!(is_saved(&stored, &new));
        stored.phones.pop();
        assert!(!is_saved(&stored, &new));
    }

    #[test]
    fn the_name_of_a_card_stays_until_its_parts_change() {
        let grace = card("Dr. Grace", "Grace", "Navy");
        assert_eq!(shown_name(Some(&grace), "Grace", "", "Other"), "Dr. Grace");
        assert_eq!(shown_name(Some(&grace), "Ada", "", "Navy"), "");
        let company = card("Navy", "", "Navy");
        assert_eq!(shown_name(Some(&company), "", "", "Navy"), "Navy");
        assert_eq!(shown_name(Some(&company), "", "", "Other"), "");
        let choir = card("Choir", "", "");
        assert_eq!(shown_name(Some(&choir), "", "", "Other"), "Choir");
        assert_eq!(shown_name(None, "Ada", "", ""), "");
    }
}

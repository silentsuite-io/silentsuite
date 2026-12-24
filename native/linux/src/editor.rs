//! Creates, changes or deletes an event. It closes only when the change is saved or the user
//! closes it; until then the fields keep what was typed.

use std::cell::{Cell, RefCell};
use std::future::Future;
use std::rc::Rc;
use std::sync::Arc;
use std::time::Duration;

use adw::prelude::*;
use gtk::{accessible, glib};
use silentsuite_core::{
    device_zone, Calendar, CivilDate, CoreClient, CoreError, EditScope, EventDetails, EventDraft,
    RefusalReason, RepeatFrequency, RepeatRule, SaveResult, UnconfirmedSave,
};

use crate::dates::{add_days, first_weekday, text, today, weekday};
use crate::form::{Ending, EventForm, Repeat, WEEKDAYS};
use crate::model::message;
use crate::moment_row::MomentRow;
use crate::sign_in::name_entry;

pub enum Target {
    New(CivilDate),
    /// The ID of an occurrence.
    Existing(String),
    /// A change that was not saved, and why.
    Unsaved(Box<UnconfirmedSave>, Problem),
}

#[derive(Clone, PartialEq)]
pub enum Problem {
    Conflict,
    Refused(RefusalReason),
    /// The change may have been saved, so it must not be sent again as a new one.
    Unconfirmed {
        save_id: String,
    },
    Other(String),
}

impl Problem {
    /// Nothing if the change is saved.
    pub fn of(result: SaveResult) -> Option<Self> {
        match result {
            SaveResult::Saved => None,
            SaveResult::Conflict => Some(Self::Conflict),
            SaveResult::Refused { reason, .. } => Some(Self::Refused(reason)),
            SaveResult::Unconfirmed { save_id } => Some(Self::Unconfirmed { save_id }),
        }
    }
}

const REPEATS: [(&str, Repeat); 5] = [
    ("Never", Repeat::Never),
    ("Daily", Repeat::Every(RepeatFrequency::Daily)),
    ("Weekly", Repeat::Every(RepeatFrequency::Weekly)),
    ("Monthly", Repeat::Every(RepeatFrequency::Monthly)),
    ("Yearly", Repeat::Every(RepeatFrequency::Yearly)),
];
const ENDINGS: [(&str, Ending); 3] = [
    ("Never", Ending::Never),
    ("After", Ending::AfterCount),
    ("On Date", Ending::OnDate),
];

pub struct Editor {
    client: Arc<CoreClient>,
    /// All of the account.
    calendars: Vec<Calendar>,
    /// The IDs in the calendar field.
    choices: RefCell<Vec<String>>,
    /// Nothing for a new event.
    details: RefCell<Option<EventDetails>>,
    form: RefCell<Option<EventForm>>,
    problem: RefCell<Option<Problem>>,
    /// The change the core keeps for this editor. It is kept until the user has saved something
    /// else instead, so closing the editor loses nothing.
    kept: RefCell<Option<String>>,
    /// What the fields were filled with.
    filled: RefCell<Option<EventDraft>>,
    /// The revision the server no longer takes changes to.
    outdated: RefCell<Option<String>>,
    session_ended: Cell<bool>,
    closed: Cell<bool>,
    busy: Cell<bool>,
    /// While the fields are filled their signals are not the user's.
    filling: Cell<bool>,

    pub dialog: adw::Dialog,
    header: adw::HeaderBar,
    cancel: gtk::Button,
    save: gtk::Button,
    banner: adw::Banner,
    session: adw::Banner,
    groups: [adw::PreferencesGroup; 4],
    delete_group: adw::PreferencesGroup,
    delete: gtk::Button,
    title: adw::EntryRow,
    location: adw::EntryRow,
    calendar: adw::ComboRow,
    all_day: adw::SwitchRow,
    starts: Rc<MomentRow>,
    ends: Rc<MomentRow>,
    zone: gtk::Label,
    zone_row: adw::ActionRow,
    repeat: adw::ComboRow,
    interval: adw::SpinRow,
    unit: gtk::Label,
    weekdays: [gtk::ToggleButton; 7],
    weekday_row: adw::PreferencesRow,
    ending: adw::ComboRow,
    count: adw::SpinRow,
    last_day: Rc<MomentRow>,
    notes: gtk::TextView,
}

impl Editor {
    pub fn open(
        client: Arc<CoreClient>,
        calendars: Vec<Calendar>,
        target: Target,
        window: &adw::ApplicationWindow,
    ) -> Rc<Self> {
        let editor = Rc::new(Self::new(client, calendars));
        editor.build();
        editor.connect();
        editor.dialog.present(Some(window));
        match target {
            Target::New(day) => {
                let hour = if day == today() {
                    // The next full hour.
                    let now = glib::DateTime::now_local().expect("the clock is set");
                    (now.hour() + 1).min(23)
                } else {
                    9
                };
                let calendar = editor.writable("");
                editor.fill(EventForm::new(day, hour, calendar, device_zone()));
                editor.update();
                editor.title.grab_focus();
            }
            Target::Unsaved(change, problem) => {
                glib::spawn_future_local(editor.clone().reopen(*change, problem));
            }
            Target::Existing(id) => {
                glib::spawn_future_local(editor.clone().load(id));
            }
        }
        editor
    }

    pub fn connect_sign_in(&self, sign_in: impl Fn() + 'static) {
        self.session.connect_button_clicked(move |_| sign_in());
    }

    /// Closing the window closes the dialog on top first. If that has something to lose, this is
    /// called instead.
    pub fn connect_window_closing(&self, closing: impl Fn() + 'static) {
        self.dialog.connect_close_attempt(move |_| closing());
    }

    /// Whether closing it now loses what was typed, or the result of a save.
    pub fn has_changes(&self) -> bool {
        let draft = self.draft();
        draft.is_some() && (self.busy.get() || draft != *self.filled.borrow())
    }

    /// The core has news about the session or the changes without an answer.
    pub fn refresh(self: &Rc<Self>, session_ended: bool) {
        self.session_ended.set(session_ended);
        self.update();
        glib::spawn_future_local(self.clone().close_if_settled());
    }

    /// A sync can find the change on the server. Then the core no longer keeps it, and it is saved.
    async fn close_if_settled(self: Rc<Self>) {
        let problem = self.problem.borrow().clone();
        let Some(Problem::Unconfirmed { save_id }) = &problem else {
            return;
        };
        let Ok(waiting) = self.client.unconfirmed_saves().await else {
            return;
        };
        let is_waiting = waiting.iter().any(|save| save.save_id == *save_id);
        if !is_waiting && !self.busy.get() && *self.problem.borrow() == problem {
            self.keep(None).await;
            self.close();
        }
    }

    fn close(&self) {
        if !self.closed.get() {
            self.dialog.force_close();
        }
    }

    /// The calendar with that ID if it can be changed, otherwise the first one that can.
    fn writable(&self, id: &str) -> String {
        let mut writable = self.calendars.iter().filter(|calendar| calendar.can_write);
        let first = writable.clone().next();
        let calendar = writable.find(|calendar| calendar.id == id).or(first);
        calendar.map_or_else(String::new, |calendar| calendar.id.clone())
    }

    fn new(client: Arc<CoreClient>, calendars: Vec<Calendar>) -> Self {
        let zone = gtk::Label::builder().css_classes(["dim-label"]).build();
        let zone_row = adw::ActionRow::builder().title("Time Zone").build();
        zone_row.add_suffix(&zone);
        let unit = gtk::Label::builder().css_classes(["dim-label"]).build();
        let interval = adw::SpinRow::with_range(1.0, 999.0, 1.0);
        interval.set_title("Every");
        interval.add_suffix(&unit);
        let count = adw::SpinRow::with_range(1.0, 999.0, 1.0);
        count.set_title("Times");
        Self {
            client,
            calendars,
            choices: RefCell::default(),
            details: RefCell::default(),
            form: RefCell::default(),
            problem: RefCell::default(),
            kept: RefCell::default(),
            filled: RefCell::default(),
            outdated: RefCell::default(),
            session_ended: Cell::default(),
            closed: Cell::default(),
            busy: Cell::default(),
            filling: Cell::default(),
            dialog: adw::Dialog::builder()
                .title("Event")
                .content_width(480)
                .content_height(680)
                .build(),
            header: adw::HeaderBar::builder()
                .show_start_title_buttons(false)
                .build(),
            cancel: gtk::Button::new(),
            save: gtk::Button::builder()
                .label("Save")
                .css_classes(["suggested-action"])
                .build(),
            banner: adw::Banner::builder().use_markup(false).build(),
            session: adw::Banner::builder().button_label("Sign In").build(),
            groups: std::array::from_fn(|_| adw::PreferencesGroup::new()),
            delete_group: adw::PreferencesGroup::new(),
            delete: gtk::Button::builder()
                .label("Delete")
                .halign(gtk::Align::Center)
                .css_classes(["pill", "destructive-action"])
                .build(),
            title: adw::EntryRow::builder().title("Title").build(),
            location: adw::EntryRow::builder().title("Location").build(),
            calendar: adw::ComboRow::builder().title("Calendar").build(),
            all_day: adw::SwitchRow::builder().title("All Day").build(),
            starts: MomentRow::new("Starts"),
            ends: MomentRow::new("Ends"),
            zone,
            zone_row,
            repeat: adw::ComboRow::builder().title("Repeat").build(),
            interval,
            unit,
            weekdays: WEEKDAYS.map(|_| gtk::ToggleButton::builder().hexpand(true).build()),
            weekday_row: adw::PreferencesRow::builder()
                .title("Days")
                .activatable(false)
                .focusable(false)
                .build(),
            ending: adw::ComboRow::builder().title("Ends").build(),
            count,
            last_day: MomentRow::new("Last Day"),
            notes: gtk::TextView::builder()
                .wrap_mode(gtk::WrapMode::WordChar)
                .accepts_tab(false)
                .top_margin(12)
                .bottom_margin(12)
                .left_margin(12)
                .right_margin(12)
                .height_request(96)
                .css_classes(["card", "notes"])
                .build(),
        }
    }

    fn build(&self) {
        let [what, time, repeat, notes] = &self.groups;
        what.add(&self.title);
        what.add(&self.location);
        what.add(&self.calendar);
        time.add(&self.all_day);
        time.add(&self.starts.row);
        time.add(&self.ends.row);
        time.add(&self.zone_row);
        repeat.add(&self.repeat);
        repeat.add(&self.interval);
        repeat.add(&self.weekday_row);
        repeat.add(&self.ending);
        repeat.add(&self.count);
        repeat.add(&self.last_day.row);
        notes.set_title("Notes");
        notes.add(&self.notes);
        self.notes
            .update_property(&[accessible::Property::Label("Notes")]);
        self.delete_group.add(&self.delete);
        self.last_day.set_has_time(false);
        name_entry(&self.title);
        name_entry(&self.location);

        // In the order of the user's region. 24 December 2026 is a Thursday.
        let monday = CivilDate {
            year: 2026,
            month: 12,
            day: 21,
        };
        let row = gtk::Box::builder()
            .spacing(6)
            .margin_top(9)
            .margin_bottom(9)
            .margin_start(12)
            .margin_end(12)
            .build();
        for day in (0..7).map(|offset| add_days(monday, first_weekday() - 1 + offset)) {
            let button = &self.weekdays[weekday(day) as usize - 1];
            button.set_label(&text(day, "%a"));
            button.update_property(&[accessible::Property::Label(&text(day, "%A"))]);
            row.append(button);
        }
        self.weekday_row.set_child(Some(&row));

        let page = adw::PreferencesPage::new();
        for group in &self.groups {
            page.add(group);
        }
        page.add(&self.delete_group);
        self.header.pack_start(&self.cancel);
        self.header.pack_end(&self.save);
        let content = adw::ToolbarView::builder().content(&page).build();
        content.add_top_bar(&self.header);
        content.add_top_bar(&self.session);
        content.add_top_bar(&self.banner);
        self.dialog.set_child(Some(&content));
        self.dialog.set_default_widget(Some(&self.save));
        self.title.set_activates_default(true);
        self.location.set_activates_default(true);
        self.update();
    }

    fn connect(self: &Rc<Self>) {
        self.on_text(&self.title, |form, text| form.title = text);
        self.on_text(&self.location, |form, text| form.location = text);
        self.notes.buffer().connect_changed(glib::clone!(
            #[weak(rename_to = this)]
            self,
            move |buffer| {
                let (start, end) = buffer.bounds();
                let text = buffer.text(&start, &end, true);
                this.change(|form| form.notes = text.into());
            }
        ));
        self.calendar.connect_selected_notify(glib::clone!(
            #[weak(rename_to = this)]
            self,
            move |row| {
                let id = this.choices.borrow().get(row.selected() as usize).cloned();
                this.change(|form| form.calendar_id = id.unwrap_or_default());
            }
        ));
        self.all_day.connect_active_notify(glib::clone!(
            #[weak(rename_to = this)]
            self,
            move |row| this.change(|form| form.set_all_day(row.is_active()))
        ));
        self.on_moment(&self.starts, EventForm::move_start);
        self.on_moment(&self.ends, EventForm::move_end);
        self.on_moment(&self.last_day, |form, day| form.last_day = day);
        self.repeat.connect_selected_notify(glib::clone!(
            #[weak(rename_to = this)]
            self,
            move |row| {
                // The last one, if there are six, is the rule that cannot be shown.
                let repeat = REPEATS.get(row.selected() as usize);
                let repeat = repeat.map_or(Repeat::Custom, |(_, repeat)| *repeat);
                this.change(|form| form.repeat = repeat);
            }
        ));
        self.interval.connect_value_notify(glib::clone!(
            #[weak(rename_to = this)]
            self,
            move |row| this.change(|form| form.interval = row.value() as i32)
        ));
        for (button, day) in self.weekdays.iter().zip(WEEKDAYS) {
            button.connect_toggled(glib::clone!(
                #[weak(rename_to = this)]
                self,
                move |button| this.change(|form| form.set_on(day, button.is_active()))
            ));
        }
        self.ending.connect_selected_notify(glib::clone!(
            #[weak(rename_to = this)]
            self,
            move |row| {
                if let Some((_, ending)) = ENDINGS.get(row.selected() as usize) {
                    this.change(|form| form.ending = *ending);
                }
            }
        ));
        self.count.connect_value_notify(glib::clone!(
            #[weak(rename_to = this)]
            self,
            move |row| this.change(|form| form.count = row.value() as i32)
        ));

        self.cancel.connect_clicked(glib::clone!(
            #[weak(rename_to = this)]
            self,
            move |_| this.close()
        ));
        self.dialog.connect_closed(glib::clone!(
            #[weak(rename_to = this)]
            self,
            move |_| this.closed.set(true)
        ));
        // The same as Cancel. Without this it would look like closing the window.
        let escape = gtk::CallbackAction::new(glib::clone!(
            #[weak(rename_to = this)]
            self,
            #[upgrade_or]
            glib::Propagation::Proceed,
            move |_, _| {
                if !this.busy.get() {
                    this.close();
                }
                glib::Propagation::Stop
            }
        ));
        let keys = gtk::ShortcutController::new();
        keys.add_shortcut(gtk::Shortcut::new(
            gtk::ShortcutTrigger::parse_string("Escape"),
            Some(escape),
        ));
        if let Some(content) = self.dialog.child() {
            content.add_controller(keys);
        }
        self.save.connect_clicked(glib::clone!(
            #[weak(rename_to = this)]
            self,
            move |_| {
                glib::spawn_future_local(this.save());
            }
        ));
        self.delete.connect_clicked(glib::clone!(
            #[weak(rename_to = this)]
            self,
            move |_| {
                glib::spawn_future_local(this.delete());
            }
        ));
        self.banner.connect_button_clicked(glib::clone!(
            #[weak(rename_to = this)]
            self,
            move |_| {
                glib::spawn_future_local(this.solve());
            }
        ));
    }

    fn on_text(self: &Rc<Self>, row: &adw::EntryRow, set: fn(&mut EventForm, String)) {
        row.connect_changed(glib::clone!(
            #[weak(rename_to = this)]
            self,
            move |row| this.change(|form| set(form, row.text().into()))
        ));
    }

    fn on_moment(self: &Rc<Self>, row: &MomentRow, set: fn(&mut EventForm, i64)) {
        row.connect_changed(glib::clone!(
            #[weak(rename_to = this)]
            self,
            move |value| this.change(|form| set(form, value))
        ));
    }

    /// A field was changed; others can depend on it.
    fn change(&self, change: impl FnOnce(&mut EventForm)) {
        if self.filling.get() {
            return;
        }
        let form = {
            let mut form = self.form.borrow_mut();
            let Some(form) = form.as_mut() else { return };
            change(form);
            form.clone()
        };
        self.show(&form);
        self.dialog.set_can_close(!self.has_changes());
    }

    /// Fills every field.
    fn fill(&self, form: EventForm) {
        self.filling.set(true);
        self.title.set_text(&form.title);
        self.location.set_text(&form.location);
        self.notes.buffer().set_text(&form.notes);

        // The core cannot move an event to another calendar yet.
        let is_new = self.details.borrow().is_none();
        let choices = self
            .calendars
            .iter()
            .filter(|calendar| calendar.id == form.calendar_id || is_new && calendar.can_write);
        let names: gtk::StringList = choices.clone().map(|choice| choice.name.clone()).collect();
        let ids: Vec<_> = choices.map(|choice| choice.id.clone()).collect();
        let selected = ids.iter().position(|id| *id == form.calendar_id);
        self.choices.replace(ids);
        self.calendar.set_model(Some(&names));
        self.calendar.set_selected(selected.unwrap_or(0) as u32);

        let mut repeats: Vec<_> = REPEATS.iter().map(|(name, _)| *name).collect();
        if form.repeat == Repeat::Custom {
            repeats.push("Custom");
        }
        self.repeat.set_model(Some(&gtk::StringList::new(&repeats)));
        let selected = REPEATS
            .iter()
            .position(|(_, repeat)| *repeat == form.repeat);
        self.repeat
            .set_selected(selected.unwrap_or(REPEATS.len()) as u32);
        let endings: Vec<_> = ENDINGS.iter().map(|(name, _)| *name).collect();
        self.ending.set_model(Some(&gtk::StringList::new(&endings)));
        let selected = ENDINGS
            .iter()
            .position(|(_, ending)| *ending == form.ending);
        self.ending.set_selected(selected.unwrap_or(0) as u32);

        self.all_day.set_active(form.all_day);
        self.interval.set_value(f64::from(form.interval));
        self.count.set_value(f64::from(form.count));
        self.show(&form);
        self.filled.replace(Some(form.draft()));
        self.form.replace(Some(form));
        self.filling.set(false);
    }

    /// Shows what depends on other fields.
    fn show(&self, form: &EventForm) {
        let was_filling = self.filling.replace(true);
        for (row, value) in [
            (&self.starts, form.start),
            (&self.ends, form.end),
            (&self.last_day, form.last_day),
        ] {
            row.set(value);
        }
        self.starts.set_has_time(!form.all_day);
        self.ends.set_has_time(!form.all_day);
        self.zone
            .set_label(form.zone.as_deref().unwrap_or("Floating"));
        self.zone_row
            .set_visible(!form.all_day && form.zone != Some(device_zone()));

        let units = match form.repeat {
            Repeat::Every(RepeatFrequency::Daily) => Some(["day", "days"]),
            Repeat::Every(RepeatFrequency::Weekly) => Some(["week", "weeks"]),
            Repeat::Every(RepeatFrequency::Monthly) => Some(["month", "months"]),
            Repeat::Every(RepeatFrequency::Yearly) => Some(["year", "years"]),
            Repeat::Never | Repeat::Custom => None,
        };
        let is_every = units.is_some();
        if let Some(units) = units {
            self.unit.set_label(units[usize::from(form.interval != 1)]);
        }
        self.interval.set_visible(is_every);
        self.ending.set_visible(is_every);
        self.weekday_row
            .set_visible(form.repeat == Repeat::Every(RepeatFrequency::Weekly));
        for (button, day) in self.weekdays.iter().zip(WEEKDAYS) {
            button.set_active(form.is_on(day));
        }
        self.count
            .set_visible(is_every && form.ending == Ending::AfterCount);
        self.last_day
            .row
            .set_visible(is_every && form.ending == Ending::OnDate);
        self.filling.set(was_filling);
    }

    /// Shows what can be done now.
    fn update(&self) {
        let details = self.details.borrow();
        let problem = self.problem.borrow();
        let busy = self.busy.get();
        let can_write = details.as_ref().is_none_or(|details| details.can_write);
        let is_unconfirmed = matches!(*problem, Some(Problem::Unconfirmed { .. }));
        let can_edit = can_write && !busy && !is_unconfirmed && self.form.borrow().is_some();

        for group in &self.groups {
            group.set_sensitive(can_edit);
        }
        self.cancel
            .set_label(if is_unconfirmed { "Close" } else { "Cancel" });
        self.cancel.set_visible(can_write);
        self.cancel.set_sensitive(!busy);
        self.save.set_visible(can_write);
        let can_send = can_edit && !self.session_ended.get();
        self.save.set_sensitive(can_send);
        self.header.set_show_end_title_buttons(!can_write);
        self.delete_group
            .set_visible(details.is_some() && can_write);
        self.delete.set_sensitive(can_send);
        self.dialog.set_can_close(!busy && !self.has_changes());

        let session = if can_write && self.session_ended.get() {
            "Your session has ended."
        } else {
            ""
        };
        self.session.set_title(session);
        self.session.set_revealed(!session.is_empty());

        let (text, button) = match &*problem {
            None => ("", None),
            Some(Problem::Conflict) => (
                "This event was changed elsewhere. Your change is not saved.",
                // While the session has ended the event could not be changed after that.
                (details.is_some() && !self.session_ended.get())
                    .then_some("Discard and Reload"),
            ),
            Some(Problem::Refused(RefusalReason::Server)) => {
                ("The server refused this change. It is not saved.", None)
            }
            Some(Problem::Refused(RefusalReason::RepeatDaysFixed)) => (
                "These events cannot all move to another day. Move only this one, or change the days.",
                None,
            ),
            Some(Problem::Unconfirmed { .. }) => (
                "The server did not answer. This change may be saved.",
                Some("Check Again"),
            ),
            Some(Problem::Other(text)) => (text.as_str(), None),
        };
        // Also without a problem: screen readers find the text of a banner that is not shown.
        self.banner.set_title(text);
        self.banner.set_button_label(button);
        self.banner.set_revealed(problem.is_some() && !busy);
    }

    async fn load(self: Rc<Self>, occurrence_id: String) {
        self.busy.set(true);
        self.update();
        match self.client.event_details(occurrence_id).await {
            Ok(details) => self.open_event(details),
            Err(error) => {
                self.problem.replace(Some(Problem::Other(message(&error))));
            }
        }
        self.busy.set(false);
        self.update();
    }

    fn open_event(&self, details: EventDetails) {
        let form = EventForm::from_draft(&details.draft, device_zone());
        self.details.replace(Some(details));
        self.fill(form);
        self.problem.replace(None);
    }

    /// Shows the event as it is on the server instead of what the user typed. After a conflict the
    /// core still has to fetch that; if it does not come, everything stays as it is.
    async fn reload(self: Rc<Self>, occurrence_id: String) {
        self.busy.set(true);
        self.update();
        let outdated = self.outdated.borrow().clone();
        for _ in 0..40 {
            match self.client.event_details(occurrence_id.clone()).await {
                Ok(details) if outdated.as_ref() != Some(&details.revision) => {
                    self.open_event(details);
                    break;
                }
                Err(CoreError::NotFound) => {
                    let text = message(&CoreError::NotFound);
                    self.problem.replace(Some(Problem::Other(text)));
                    break;
                }
                Ok(_) | Err(_) => glib::timeout_future(Duration::from_millis(250)).await,
            }
        }
        self.busy.set(false);
        self.update();
    }

    /// Shows what the user typed over the event as it is now.
    async fn reopen(self: Rc<Self>, change: UnconfirmedSave, problem: Problem) {
        let Some(mut draft) = change.draft else {
            return;
        };
        self.kept.replace(Some(change.save_id));
        self.busy.set(true);
        self.update();
        let details = match change.occurrence_id {
            Some(id) => self.client.event_details(id).await,
            None => Err(CoreError::NotFound),
        };
        self.busy.set(false);
        match details {
            Ok(details) => {
                self.details.replace(Some(details));
            }
            Err(CoreError::NotFound) => {
                // It becomes a new event. The draft of one occurrence has the rule of its series.
                if change.scope == EditScope::ThisOccurrence {
                    draft.repeat = RepeatRule::Never;
                }
                draft.calendar_id = self.writable(&draft.calendar_id);
            }
            Err(error) => {
                self.problem.replace(Some(Problem::Other(message(&error))));
                self.update();
                return;
            }
        }
        self.fill(EventForm::from_draft(&draft, device_zone()));
        self.problem.replace(Some(problem));
        self.update();
        self.title.grab_focus();
    }

    /// Has the core forget the change it kept until now, if there was one.
    async fn keep(&self, save_id: Option<String>) {
        let old = self.kept.replace(save_id);
        if let Some(old) = old.filter(|old| Some(old) != self.kept.borrow().as_ref()) {
            // It fails if this was the change that is now saved: the core has forgotten that one.
            let _ = self.client.dismiss_save(old).await;
        }
    }

    fn draft(&self) -> Option<EventDraft> {
        self.form.borrow().as_ref().map(EventForm::draft)
    }

    /// Says so if the user chose a last day before the start. `old` is the rule the event has.
    fn is_refused(&self, old: Option<&RepeatRule>) -> bool {
        let form = self.form.borrow().clone();
        let is_refused = form.is_some_and(|form| form.ends_too_early(old));
        if is_refused {
            let text = "The last day is before the start.".to_owned();
            self.problem.replace(Some(Problem::Other(text)));
            self.update();
        }
        is_refused
    }

    async fn save(self: Rc<Self>) {
        let Some(draft) = self.draft() else { return };
        let client = self.client.clone();
        let Some(details) = self.details.borrow().clone() else {
            if self.is_refused(None) {
                return;
            }
            return self
                .run(None, async move { client.create_event(draft).await })
                .await;
        };
        if details.draft == draft {
            self.keep(None).await;
            self.close();
            return;
        }
        if self.is_refused(Some(&details.draft.repeat)) {
            return;
        }
        let mut scope = EditScope::AllOccurrences;
        if details.repeats {
            // The core changes the repeat rule only for the whole series.
            let can_change_one = details.draft.repeat == draft.repeat;
            let choices = if can_change_one {
                ONE_OR_ALL
            } else {
                &ONE_OR_ALL[1..]
            };
            let Some(chosen) = self.ask("Change this event?", choices, false).await else {
                return;
            };
            scope = chosen;
        }
        self.run(None, async move {
            client
                .update_event(details.occurrence_id, details.revision, draft, scope)
                .await
        })
        .await;
    }

    async fn delete(self: Rc<Self>) {
        let Some(details) = self.details.borrow().clone() else {
            return;
        };
        let choices = if details.repeats {
            ONE_OR_ALL
        } else {
            &[("Delete Event", EditScope::AllOccurrences)]
        };
        let Some(scope) = self.ask("Delete this event?", choices, true).await else {
            return;
        };
        let client = self.client.clone();
        self.run(None, async move {
            client
                .delete_event(details.occurrence_id, details.revision, scope)
                .await
        })
        .await;
    }

    /// What the button beside the problem does.
    async fn solve(self: Rc<Self>) {
        let problem = self.problem.borrow().clone();
        match problem {
            Some(Problem::Conflict) => {
                let id = self
                    .details
                    .borrow()
                    .as_ref()
                    .map(|details| details.occurrence_id.clone());
                if let Some(id) = id {
                    self.reload(id).await;
                }
            }
            Some(Problem::Unconfirmed { save_id }) => {
                let client = self.client.clone();
                // If this gets no answer either, the change is still unconfirmed.
                let problem = Problem::Unconfirmed {
                    save_id: save_id.clone(),
                };
                self.run(
                    Some(problem),
                    async move { client.retry_save(save_id).await },
                )
                .await;
            }
            Some(Problem::Refused(_) | Problem::Other(_)) | None => {}
        }
    }

    async fn ask(
        &self,
        question: &str,
        choices: &[(&str, EditScope)],
        is_destructive: bool,
    ) -> Option<EditScope> {
        // Only a series has a question before it is changed.
        let note = (!is_destructive).then_some("Events changed on their own stay as they are.");
        let alert = adw::AlertDialog::new(Some(question), note);
        alert.add_response("cancel", "Cancel");
        let appearance = if is_destructive {
            adw::ResponseAppearance::Destructive
        } else {
            adw::ResponseAppearance::Default
        };
        for (label, _) in choices {
            alert.add_response(label, label);
            alert.set_response_appearance(label, appearance);
        }
        let response = alert.choose_future(Some(&self.dialog)).await;
        let chosen = choices.iter().find(|(label, _)| response == *label);
        chosen.map(|(_, scope)| *scope)
    }

    /// Makes a change and shows what became of it. `if_failed` is for a change that was made
    /// before: the problem that stays if it cannot be found out now.
    async fn run(
        self: &Rc<Self>,
        if_failed: Option<Problem>,
        change: impl Future<Output = Result<SaveResult, CoreError>>,
    ) {
        let focus = self.dialog.root().and_then(|root| root.focus());
        self.busy.set(true);
        self.update();
        let result = match change.await {
            // A sync has found it on the server meanwhile, so the core no longer keeps it.
            Err(CoreError::NotFound) if if_failed.is_some() => Ok(SaveResult::Saved),
            result => result,
        };
        match &result {
            Ok(SaveResult::Saved) => self.keep(None).await,
            Ok(SaveResult::Unconfirmed { save_id }) => self.keep(Some(save_id.clone())).await,
            Ok(SaveResult::Conflict) => {
                let details = self.details.borrow();
                self.outdated
                    .replace(details.as_ref().map(|details| details.revision.clone()));
            }
            _ => {}
        }
        self.busy.set(false);
        let is_saved = matches!(result, Ok(SaveResult::Saved));
        let problem = match result {
            Ok(result) => Problem::of(result),
            // Another banner says so, with a way to sign in.
            Err(CoreError::SessionEnded) => if_failed,
            Err(error) => Some(if_failed.unwrap_or_else(|| Problem::Other(message(&error)))),
        };
        self.problem.replace(problem);
        self.update();
        if is_saved {
            self.close();
            return;
        }
        if let Some(focus) = focus {
            // It was lost while the fields were off.
            focus.grab_focus();
        }
        // The sync that finds it can be faster than this.
        self.clone().close_if_settled().await;
    }
}

const ONE_OR_ALL: &[(&str, EditScope)] = &[
    ("Only This Event", EditScope::ThisOccurrence),
    ("All Events", EditScope::AllOccurrences),
];

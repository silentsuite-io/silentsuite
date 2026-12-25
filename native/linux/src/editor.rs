//! Creates, changes or deletes an event.

use std::cell::{Cell, RefCell};
use std::rc::Rc;
use std::sync::Arc;

use adw::prelude::*;
use gtk::{accessible, glib};
use silentsuite_core::{
    device_zone, Calendar, CivilDate, CoreClient, CoreError, EditScope, EventDetails, EventDraft,
    EventSpan, RepeatFrequency, RepeatRule, WaitingChange, WaitingContent,
};

use crate::dates::{add_days, first_weekday, text, today, weekday};
use crate::form::{Ending, EventForm, Repeat, WEEKDAYS};
use crate::frame::{Fields, Frame, Problem, Target};
use crate::moment_row::MomentRow;
use crate::notes::text_view;
use crate::sign_in::name_entry;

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
    frame: Rc<Frame>,
    /// All of the account.
    calendars: Vec<Calendar>,
    /// The IDs in the calendar field.
    choices: RefCell<Vec<String>>,
    /// Nothing for a new event.
    details: RefCell<Option<EventDetails>>,
    form: RefCell<Option<EventForm>>,
    /// What the fields were filled with.
    filled: RefCell<Option<EventDraft>>,
    /// While the fields are filled their signals are not the user's.
    filling: Cell<bool>,

    groups: [adw::PreferencesGroup; 4],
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
    ) -> Rc<Frame> {
        let editor = Rc::new(Self::new(Frame::new(client, "Event"), calendars));
        editor.build();
        editor.connect();
        editor.frame.open(editor.clone(), window);
        match target {
            Target::NewEvent(day) => {
                let hour = if day == today() {
                    // The next full hour.
                    let now = glib::DateTime::now_local().expect("the clock is set");
                    (now.hour() + 1).min(23)
                } else {
                    9
                };
                let calendar = editor.writable("");
                editor.fill(EventForm::new(day, hour, calendar, device_zone()));
                editor.title.grab_focus();
            }
            Target::Kept(change, problem) => {
                let this = editor.clone();
                glib::spawn_future_local(async move {
                    if this.frame.load(this.reopen(*change)).await {
                        this.frame.set_problem(problem);
                        this.title.grab_focus();
                    }
                });
            }
            Target::Event(id) => {
                let this = editor.clone();
                glib::spawn_future_local(async move { this.frame.load(this.load(id)).await });
            }
            _ => {}
        }
        editor.frame.clone()
    }

    /// The calendar with that ID if it can be changed, otherwise the first one that can.
    fn writable(&self, id: &str) -> String {
        let mut writable = self.calendars.iter().filter(|calendar| calendar.can_write);
        let first = writable.clone().next();
        let calendar = writable.find(|calendar| calendar.id == id).or(first);
        calendar.map_or_else(String::new, |calendar| calendar.id.clone())
    }

    fn new(frame: Rc<Frame>, calendars: Vec<Calendar>) -> Self {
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
            frame,
            calendars,
            choices: RefCell::default(),
            details: RefCell::default(),
            form: RefCell::default(),
            filled: RefCell::default(),
            filling: Cell::default(),
            groups: std::array::from_fn(|_| adw::PreferencesGroup::new()),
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
            notes: text_view(),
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

        for group in &self.groups {
            self.frame.add(group);
        }
        self.title.set_activates_default(true);
        self.location.set_activates_default(true);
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
        self.frame.changed();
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
        self.frame.set_filled();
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

    async fn load(&self, occurrence_id: String) -> Result<(), CoreError> {
        let details = self.frame.client.event_details(occurrence_id).await?;
        self.open_event(details);
        Ok(())
    }

    fn open_event(&self, details: EventDetails) {
        let form = EventForm::from_draft(&details.draft, device_zone());
        self.set_details(details);
        self.fill(form);
        // It is about the draft that was here before.
        self.groups[1].set_description(None);
    }

    fn set_details(&self, details: EventDetails) {
        self.frame.set_stored(&details.revision, details.can_write);
        self.details.replace(Some(details));
    }

    async fn reload_event(self: Rc<Self>) {
        let details = self.details.borrow().clone();
        let Some(id) = details.map(|details| details.occurrence_id) else {
            return;
        };
        let this = &self;
        let show = move |outdated: Option<String>| {
            let id = id.clone();
            async move {
                let details = this.frame.client.event_details(id).await?;
                let is_new = outdated.as_ref() != Some(&details.revision);
                if is_new {
                    this.open_event(details);
                }
                Ok(is_new)
            }
        };
        self.frame.reload(show).await;
    }

    /// Shows what the user typed over the event as it is now.
    async fn reopen(&self, change: WaitingChange) -> Result<(), CoreError> {
        let WaitingContent::ForEvent {
            occurrence_id,
            revision,
            scope,
            draft: Some(mut draft),
            schedule_replaced,
        } = change.content
        else {
            return Err(CoreError::NotFound);
        };
        self.frame.keep(change.change_id);
        let details = match occurrence_id {
            Some(id) => self.frame.client.event_details(id).await,
            None => Err(CoreError::NotFound),
        };
        match details {
            // In a calendar that became read-only it is as good as gone.
            Ok(details) if details.can_write || self.writable("").is_empty() => {
                let can_write = details.can_write;
                self.set_details(details);
                // The date and the rule of the draft belong to this version, which can be older.
                if let Some(revision) = revision {
                    self.frame.set_stored(&revision, can_write);
                }
            }
            Ok(_) | Err(CoreError::NotFound) => {
                // It becomes a new event. The draft of one occurrence has the rule of its series.
                if scope == EditScope::ThisOccurrence {
                    draft.repeat = RepeatRule::Never;
                }
                draft.calendar_id = self.writable(&draft.calendar_id);
            }
            Err(error) => return Err(error),
        }
        self.fill(EventForm::from_draft(&draft, device_zone()));
        if schedule_replaced {
            let text = "Date and repeat were reset. Check them before you save.";
            self.groups[1].set_description(Some(text));
        }
        Ok(())
    }

    /// See `Fields::adopt`. It is the event that says what the kept change said.
    async fn find_saved(self: Rc<Self>) {
        let Some(saved) = self.filled.borrow().clone() else {
            return;
        };
        let first = match &saved.span {
            EventSpan::AllDay { first_day, .. } => *first_day,
            EventSpan::Timed { start, .. } => start.date,
        };
        // In this device's time zone it can be on the day before or after.
        let client = &self.frame.client;
        let days = client.days(add_days(first, -1), 3, device_zone()).await;
        let events = days.unwrap_or_default().into_iter();
        for event in events.flat_map(|day| day.occurrences) {
            if event.calendar_id != saved.calendar_id || event.title != saved.title {
                continue;
            }
            let Ok(details) = client.event_details(event.id).await else {
                continue;
            };
            let now = EventForm::from_draft(&details.draft, device_zone()).draft();
            if details.can_write && now == saved {
                self.set_details(details);
                self.frame.set_settled();
                // The core cannot move it to the one the user may have chosen.
                let choices = self.choices.borrow().clone();
                if let Some(index) = choices.iter().position(|id| *id == saved.calendar_id) {
                    self.calendar.set_selected(index as u32);
                }
                return;
            }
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
            self.frame.set_problem(Problem::Other(text));
        }
        is_refused
    }

    async fn save_event(self: Rc<Self>) {
        let Some(draft) = self.draft() else { return };
        let client = self.frame.client.clone();
        let replaces = self.frame.kept();
        let Some(details) = self.details.borrow().clone() else {
            if self.is_refused(None) {
                return;
            }
            return self
                .frame
                .run(async move { client.create_event(draft, replaces).await })
                .await;
        };
        if details.draft == draft {
            return self.frame.close_unchanged().await;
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
        let id = details.occurrence_id;
        let revision = self.frame.revision().unwrap_or_default();
        self.frame
            .run(async move {
                client
                    .update_event(id, revision, draft, scope, replaces)
                    .await
            })
            .await;
    }

    async fn delete_event(self: Rc<Self>) {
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
        let client = self.frame.client.clone();
        let replaces = self.frame.kept();
        let revision = self.frame.revision().unwrap_or_default();
        self.frame
            .run(async move {
                client
                    .delete_event(details.occurrence_id, revision, scope, replaces)
                    .await
            })
            .await;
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
        let response = alert.choose_future(Some(&self.frame.dialog)).await;
        let chosen = choices.iter().find(|(label, _)| response == *label);
        chosen.map(|(_, scope)| *scope)
    }
}

impl Fields for Editor {
    fn has_typed(&self) -> bool {
        self.draft() != *self.filled.borrow()
    }

    fn save(self: Rc<Self>) {
        glib::spawn_future_local(self.save_event());
    }

    fn delete(self: Rc<Self>) {
        glib::spawn_future_local(self.delete_event());
    }

    fn reload(self: Rc<Self>) {
        glib::spawn_future_local(self.reload_event());
    }

    fn adopt(self: Rc<Self>) {
        glib::spawn_future_local(self.find_saved());
    }
}

const ONE_OR_ALL: &[(&str, EditScope)] = &[
    ("Only This Event", EditScope::ThisOccurrence),
    ("All Events", EditScope::AllOccurrences),
];

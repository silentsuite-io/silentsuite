//! Creates, changes or deletes an event.

use std::cell::{Cell, RefCell};
use std::rc::Rc;
use std::sync::Arc;

use adw::prelude::*;
use gtk::glib;
use silentsuite_core::{
    device_zone, Calendar, CoreClient, CoreError, EditScope, EventDetails, EventDraft, EventSpan,
    RepeatFrequency, RepeatRule, WaitingChange, WaitingContent,
};

use crate::dates::{
    add_days, clock, day_text, iso_text, offset_text, parse_date, parse_time, time_range,
    time_text, twelve_hours, utc, zones, DAY,
};
use crate::event_fields::{EventFields, OTHER_REPEAT, REPEATS};
use crate::form::{Ending, EventForm, Repeat};
use crate::frame::{Fields, Frame, Problem, Target};
use crate::question;
use crate::series_question;

/// In the order of `REPEATS`.
const REPEAT_KINDS: [Repeat; 5] = [
    Repeat::Never,
    Repeat::Every(RepeatFrequency::Daily),
    Repeat::Every(RepeatFrequency::Weekly),
    Repeat::Every(RepeatFrequency::Monthly),
    Repeat::Every(RepeatFrequency::Yearly),
];

pub struct Editor {
    frame: Rc<Frame>,
    fields: EventFields,
    /// All of the account.
    calendars: Vec<Calendar>,
    /// Those in the field. An event can have none.
    zones: RefCell<Vec<Option<String>>>,
    /// Nothing for a new event.
    details: RefCell<Option<EventDetails>>,
    form: RefCell<Option<EventForm>>,
    /// What the fields were filled with.
    filled: RefCell<Option<EventDraft>>,
    /// While the fields are filled their signals are not the user's.
    filling: Cell<bool>,
    /// Whether how often it repeats is shown in full.
    shows_rule: Cell<bool>,
}

impl Editor {
    pub fn open(
        client: Arc<CoreClient>,
        calendars: Vec<Calendar>,
        target: Target,
        window: &adw::ApplicationWindow,
    ) -> Rc<Frame> {
        let frame = Frame::new(client, "Event");
        let editor = Rc::new(Self {
            fields: EventFields::new(&frame.cancel, &frame.save, &frame.delete),
            frame,
            calendars,
            zones: RefCell::default(),
            details: RefCell::default(),
            form: RefCell::default(),
            filled: RefCell::default(),
            filling: Cell::default(),
            shows_rule: Cell::default(),
        });
        editor.connect();
        editor.present(window);
        match target {
            Target::NewEvent(span) => {
                editor.fill(EventForm::new(editor.writable(""), span));
                editor.fields.title.grab_focus();
                let this = editor.clone();
                glib::spawn_future_local(async move { this.add_default_reminder().await });
            }
            Target::Kept(change, problem) => {
                let this = editor.clone();
                glib::spawn_future_local(async move {
                    if this.frame.load(this.reopen(*change)).await {
                        this.frame.set_problem(problem);
                        this.fields.title.grab_focus();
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

    /// The one the user chose for new events, on any device.
    async fn add_default_reminder(&self) {
        let settings = self.frame.client.settings().await;
        let minutes = settings
            .ok()
            .and_then(|now| now.default_reminder.parse::<i32>().ok());
        let Some(minutes) = minutes.filter(|minutes| (0..=525_600).contains(minutes)) else {
            return;
        };
        let form = {
            let mut form = self.form.borrow_mut();
            let form = form.as_mut().filter(|form| form.reminders().is_empty());
            let Some(form) = form else { return };
            form.set_default_reminder(minutes);
            form.clone()
        };
        if let Some(filled) = self.filled.borrow_mut().as_mut() {
            filled.reminders = form.draft().reminders;
        }
        self.show(Some(&form), &form);
    }

    /// The calendar with that ID if it can be changed, otherwise the first one that can.
    fn writable(&self, id: &str) -> String {
        let mut writable = self.calendars.iter().filter(|calendar| calendar.can_write);
        let first = writable.clone().next();
        let calendar = writable.find(|calendar| calendar.id == id).or(first);
        calendar.map_or_else(String::new, |calendar| calendar.id.clone())
    }

    fn present(self: &Rc<Self>, window: &adw::ApplicationWindow) {
        let fields = &self.fields;
        let dialog = &self.frame.dialog;
        dialog.set_css_classes(&["sheet"]);
        dialog.set_presentation_mode(adw::DialogPresentationMode::Floating);
        dialog.set_content_width(670);
        dialog.set_content_height(-1);
        dialog.set_follows_content_size(true);
        fields.head.set_width_request(670);
        // As high as the web app allows, without the bar of the window, the frame and the head.
        let room = f64::from(window.height() - 37) * 0.88 - 81.0;
        fields.body.set_max_content_height((room as i32).max(200));
        self.frame.open_web(
            self.clone(),
            window,
            [fields.head.upcast_ref(), fields.body.upcast_ref()],
            fields.parts.clone(),
            fields.danger.clone().upcast(),
        );
    }

    fn connect(self: &Rc<Self>) {
        let fields = &self.fields;
        self.on_text(&fields.title, |form, text| form.title = text.to_owned());
        self.on_text(&fields.location, |form, text| {
            form.location = text.to_owned();
        });
        fields.notes.buffer().connect_changed(glib::clone!(
            #[weak(rename_to = this)]
            self,
            move |buffer| {
                let (start, end) = buffer.bounds();
                let text = buffer.text(&start, &end, true);
                this.change(|form| form.notes = text.into());
            }
        ));
        fields.all_day.connect_toggled(glib::clone!(
            #[weak(rename_to = this)]
            self,
            move |button| this.change(|form| form.set_all_day(button.is_active()))
        ));

        fields.labels.connect_changed(glib::clone!(
            #[weak(rename_to = this)]
            self,
            move |labels| this.change(|form| form.set_labels(labels))
        ));
        fields.reminders.connect_changed(glib::clone!(
            #[weak(rename_to = this)]
            self,
            move |reminders| this.change(|form| form.set_reminders(reminders))
        ));

        // What cannot be read changes nothing. See `is_wrong` for dates.
        self.on_text(&fields.starts.date, |form, text| {
            if let Some(day) = parse_date(text) {
                form.move_start(utc(day).to_unix() + form.start.rem_euclid(DAY));
            }
        });
        self.on_text(&fields.starts.time, |form, text| {
            if let Some(time) = parse_time(text, twelve_hours()) {
                form.move_start(form.start.div_euclid(DAY) * DAY + time);
            }
        });
        self.on_text(&fields.ends.date, |form, text| {
            if let Some(day) = parse_date(text) {
                form.end = utc(day).to_unix() + form.end.rem_euclid(DAY);
            }
        });
        self.on_text(&fields.ends.time, |form, text| {
            if let Some(time) = parse_time(text, twelve_hours()) {
                form.end = form.end.div_euclid(DAY) * DAY + time;
            }
        });
        for entry in [&fields.starts.time, &fields.ends.time] {
            let focus = gtk::EventControllerFocus::new();
            focus.connect_leave(glib::clone!(
                #[weak(rename_to = this)]
                self,
                move |_| this.show_times()
            ));
            entry.add_controller(focus);
        }

        fields.repeat.connect_selected_notify(glib::clone!(
            #[weak(rename_to = this)]
            self,
            move |field| {
                let repeat = REPEAT_KINDS.get(field.selected() as usize);
                let repeat = repeat.copied().unwrap_or(Repeat::Custom);
                this.change(|form| form.set_repeat(repeat));
            }
        ));
        fields.custom.connect_clicked(glib::clone!(
            #[weak(rename_to = this)]
            self,
            move |_| {
                this.shows_rule.set(!this.shows_rule.get());
                this.change(|_| {});
            }
        ));
        self.on_text(&fields.interval, |form, text| {
            form.interval = number(text).unwrap_or(form.interval);
        });
        self.on_text(&fields.count, |form, text| {
            form.count = number(text).unwrap_or(form.count);
        });
        self.on_text(&fields.last_day, |form, text| {
            if let Some(day) = parse_date(text) {
                form.last_day = utc(day).to_unix();
            }
        });
        for (button, ending) in [
            (&fields.never, Ending::Never),
            (&fields.after, Ending::AfterCount),
            (&fields.on, Ending::OnDate),
        ] {
            button.connect_toggled(glib::clone!(
                #[weak(rename_to = this)]
                self,
                move |button| {
                    if button.is_active() {
                        this.change(|form| {
                            form.ending = ending;
                            if ending == Ending::OnDate {
                                form.last_day = form.last_day.max(form.start);
                            }
                        });
                    }
                }
            ));
        }
        fields.zone.connect_selected_notify(glib::clone!(
            #[weak(rename_to = this)]
            self,
            move |field| {
                let zone = this.zones.borrow().get(field.selected() as usize).cloned();
                if let Some(zone) = zone {
                    this.change(|form| form.zone = zone);
                }
            }
        ));
    }

    fn on_text(self: &Rc<Self>, entry: &gtk::Entry, set: fn(&mut EventForm, &str)) {
        entry.connect_changed(glib::clone!(
            #[weak(rename_to = this)]
            self,
            move |entry| this.change(|form| set(form, &entry.text()))
        ));
    }

    /// A field was changed; others can depend on it.
    fn change(&self, change: impl FnOnce(&mut EventForm)) {
        if self.filling.get() {
            return;
        }
        let (old, form) = {
            let mut form = self.form.borrow_mut();
            let Some(form) = form.as_mut() else { return };
            let old = form.clone();
            change(form);
            (old, form.clone())
        };
        self.show(Some(&old), &form);
        self.frame.changed();
    }

    /// Fills every field.
    fn fill(self: &Rc<Self>, form: EventForm) {
        self.filling.set(true);
        let fields = &self.fields;
        fields.title.set_text(&form.title);
        fields.location.set_text(&form.location);
        fields.notes.buffer().set_text(&form.notes);
        self.show_calendars(&form.calendar_id);

        let mut repeats = REPEATS.to_vec();
        if form.repeat == Repeat::Custom {
            repeats.push(OTHER_REPEAT);
        }
        fields
            .repeat
            .set_model(Some(&gtk::StringList::new(&repeats)));
        let selected = REPEAT_KINDS.iter().position(|kind| *kind == form.repeat);
        let selected = selected.unwrap_or(REPEATS.len());
        fields.repeat.set_selected(selected as u32);

        let mut known: Vec<_> = zones().into_iter().map(Some).collect();
        for zone in [&form.zone, &Some(device_zone())] {
            if !known.contains(zone) {
                known.insert(0, zone.clone());
            }
        }
        let names: gtk::StringList = known
            .iter()
            .map(|zone| zone.as_deref().unwrap_or("Floating").replace('_', " "))
            .collect();
        let selected = known.iter().position(|zone| *zone == form.zone);
        self.zones.replace(known);
        fields.zone.set_model(Some(&names));
        fields.zone.set_selected(selected.unwrap_or(0) as u32);

        fields.interval.set_text(&form.interval.to_string());
        fields.count.set_text(&form.count.to_string());
        self.show(None, &form);
        self.filled.replace(Some(form.draft()));
        self.form.replace(Some(form));
        self.filling.set(false);
        self.frame.set_filled();
    }

    fn show_calendars(self: &Rc<Self>, selected: &str) {
        // The core cannot move an event to another calendar yet.
        let is_new = self.details.borrow().is_none();
        let offered = self.calendars.iter();
        let offered = offered.filter(|calendar| calendar.can_write || calendar.id == selected);
        let offered: Vec<_> = offered.cloned().collect();
        self.fields.set_calendars(
            &offered,
            selected,
            is_new,
            glib::clone!(
                #[weak(rename_to = this)]
                self,
                move |id: &str| this.change(|form| form.calendar_id = id.to_owned())
            ),
        );
    }

    /// Shows what depends on other fields. A date that is the same as in `old` keeps what the user
    /// typed for it.
    fn show(&self, old: Option<&EventForm>, form: &EventForm) {
        let was_filling = self.filling.replace(true);
        let fields = &self.fields;
        let is_new = self.details.borrow().is_none();
        let heading = if is_new { "New event" } else { "Edit event" };
        fields.heading.set_label(heading);
        self.frame.dialog.set_title(heading);
        fields.summary.set_label(&summary(form));
        fields.all_day.set_active(form.all_day);

        let old_day = |value: fn(&EventForm) -> i64| old.map(|old| clock(value(old)).date);
        let show_day = |entry: &gtk::Entry, old_day, value| {
            let day = clock(value).date;
            if old_day != Some(day) && parse_date(&entry.text()) != Some(day) {
                entry.set_text(&iso_text(day));
            }
        };
        show_day(&fields.starts.date, old_day(|form| form.start), form.start);
        show_day(&fields.ends.date, old_day(|form| form.end), form.end);
        let old_time = |value: fn(&EventForm) -> i64| old.map(|old| value(old).rem_euclid(DAY));
        for (moment, value, old_time) in [
            (&fields.starts, form.start, old_time(|form| form.start)),
            (&fields.ends, form.end, old_time(|form| form.end)),
        ] {
            let is_wrong = parse_date(&moment.date.text()).is_none();
            moment.problem.set_visible(is_wrong);
            moment.time.set_visible(!form.all_day);
            // Its place stays empty.
            let space = if form.all_day { 128 } else { 0 };
            moment.date.set_margin_end(space);
            let is_typed = moment
                .time
                .state_flags()
                .contains(gtk::StateFlags::FOCUS_WITHIN);
            if old_time != Some(value.rem_euclid(DAY)) && (old.is_none() || !is_typed) {
                moment.time.set_text(&time_of(value));
            }
        }

        let units = match form.repeat {
            Repeat::Every(RepeatFrequency::Daily) => Some(["day", "days"]),
            Repeat::Every(RepeatFrequency::Weekly) => Some(["week", "weeks"]),
            Repeat::Every(RepeatFrequency::Monthly) => Some(["month", "months"]),
            Repeat::Every(RepeatFrequency::Yearly) => Some(["year", "years"]),
            Repeat::Never | Repeat::Custom => None,
        };
        if let Some(units) = units {
            fields
                .unit
                .set_label(units[usize::from(form.interval != 1)]);
        } else {
            self.shows_rule.set(false);
        }
        let shows_rule = self.shows_rule.get();
        fields.custom.set_visible(units.is_some());
        fields
            .custom
            .set_label(if shows_rule { "Simple" } else { "Custom" });
        fields.rule.set_visible(shows_rule);
        fields.never.set_active(form.ending == Ending::Never);
        fields.after.set_active(form.ending == Ending::AfterCount);
        fields.on.set_active(form.ending == Ending::OnDate);
        fields
            .count
            .set_sensitive(form.ending == Ending::AfterCount);
        let has_last_day = form.ending == Ending::OnDate;
        fields.last_day.set_sensitive(has_last_day);
        if has_last_day {
            let old = old.filter(|old| old.ending == Ending::OnDate);
            let old = old.map(|old| clock(old.last_day).date);
            show_day(&fields.last_day, old, form.last_day);
        } else {
            fields.last_day.set_text("");
        }

        let (own, shown) = (form.zone.clone(), device_zone());
        fields.zone_box.set_visible(!form.all_day);
        fields.zone_note.set_visible(own.as_ref() != Some(&shown));
        let start = clock(form.start);
        let note = own.map(|own| {
            let (own, shown) = (offset_text(&own, start), offset_text(&shown, start));
            format!("Event anchored in {own}; your calendar shows {shown}.")
        });
        let floating = "The same clock time in every time zone.";
        fields
            .zone_note
            .set_label(note.as_deref().unwrap_or(floating));
        let details = self.details.borrow();
        let can_write = details.as_ref().is_none_or(|details| details.can_write);
        fields.labels.show(form.labels(), can_write);
        fields
            .reminders
            .show(form.reminders(), form.all_day, can_write);
        self.filling.set(was_filling);
    }

    /// What was typed for a time and cannot be read goes back to the last one that could be.
    fn show_times(&self) {
        let Some(form) = self.form.borrow().clone() else {
            return;
        };
        let was_filling = self.filling.replace(true);
        self.fields.starts.time.set_text(&time_of(form.start));
        self.fields.ends.time.set_text(&time_of(form.end));
        self.filling.set(was_filling);
        self.frame.changed();
    }

    /// Whether a field has text that cannot be read, which is not in the form.
    fn is_wrong(&self) -> bool {
        let form = self.form.borrow();
        let Some(form) = form.as_ref() else {
            return false;
        };
        let fields = &self.fields;
        let is_day = |entry: &gtk::Entry| parse_date(&entry.text()).is_some();
        let is_time = |entry: &gtk::Entry| parse_time(&entry.text(), twelve_hours()).is_some();
        let is_number = |entry: &gtk::Entry| number(&entry.text()).is_some();
        let has_rule = matches!(form.repeat, Repeat::Every(_));
        fields.reminders.is_wrong()
            || !is_day(&fields.starts.date)
            || !is_day(&fields.ends.date)
            || !form.all_day && !(is_time(&fields.starts.time) && is_time(&fields.ends.time))
            || has_rule && !is_number(&fields.interval)
            || has_rule && form.ending == Ending::AfterCount && !is_number(&fields.count)
            || has_rule && form.ending == Ending::OnDate && !is_day(&fields.last_day)
    }

    async fn load(self: &Rc<Self>, occurrence_id: String) -> Result<(), CoreError> {
        let details = self.frame.client.event_details(occurrence_id).await?;
        self.open_event(details);
        Ok(())
    }

    fn open_event(self: &Rc<Self>, details: EventDetails) {
        let form = EventForm::from_draft(&details.draft, device_zone());
        self.set_details(details);
        self.fill(form);
        // It is about the draft that was here before.
        self.fields.note.set_visible(false);
    }

    fn set_details(&self, details: EventDetails) {
        self.frame.set_stored(&details.revision, details.can_write);
        if !details.can_write {
            self.fields.show_read_only();
        }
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
    async fn reopen(self: &Rc<Self>, change: WaitingChange) -> Result<(), CoreError> {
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
            self.fields.note.set_label(text);
            self.fields.note.set_visible(true);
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
                self.show_calendars(&saved.calendar_id);
                return self.change(|form| form.calendar_id = saved.calendar_id);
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

    /// An event whose times were changed cannot end before it starts.
    fn turn_around(&self) {
        let old = self.filled.borrow().as_ref().map(|old| old.span.clone());
        let is_changed = self.draft().map(|draft| draft.span) != old;
        self.change(|form| {
            if form.is_backwards() && (is_changed || self.details.borrow().is_none()) {
                form.turn_around();
            }
        });
    }

    async fn save_event(self: Rc<Self>) {
        self.turn_around();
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
            // One event has no repeat rule and no time zone of its own.
            let can_be_one =
                details.draft.repeat == draft.repeat && zone(&details.draft) == zone(&draft);
            let dialog = &self.frame.dialog;
            let can_split = self.can_split(&details);
            let chosen = series_question::ask(dialog, false, can_be_one, can_split).await;
            let Some(chosen) = chosen else { return };
            if chosen == EditScope::ThisAndFuture && draft.repeat == RepeatRule::Never {
                let text = "This event stays. All later dates are deleted.";
                let title = "Stop repeating?";
                if !question::may_delete(dialog, title, Some(text), "Stop repeating").await {
                    return;
                }
            }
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

    /// What was kept after a failed save never cuts the series a second time.
    fn can_split(&self, details: &EventDetails) -> bool {
        details.can_write && details.future_changes.is_some() && self.frame.kept().is_none()
    }

    async fn delete_event(self: Rc<Self>) {
        let Some(details) = self.details.borrow().clone() else {
            return;
        };
        let dialog = &self.frame.dialog;
        let scope = if details.repeats {
            let can_split = self.can_split(&details);
            let scope = series_question::ask(dialog, true, true, can_split).await;
            let changed = details.future_changes.unwrap_or(0);
            if scope == Some(EditScope::ThisAndFuture) && changed > 0 {
                let text = if changed == 1 {
                    "1 individually changed event will also be deleted.".to_owned()
                } else {
                    format!("{changed} individually changed events will also be deleted.")
                };
                let title = "Delete this and all future events?";
                let button = "Delete future events";
                if !question::may_delete(dialog, title, Some(&text), button).await {
                    return;
                }
            }
            scope
        } else {
            let text = format!("Delete “{}”? This cannot be undone.", details.draft.title);
            let button = "Delete event";
            let may_delete = question::may_delete(dialog, "Delete event?", Some(&text), button);
            may_delete.await.then_some(EditScope::AllOccurrences)
        };
        let Some(scope) = scope else { return };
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
}

impl Fields for Editor {
    fn has_typed(&self) -> bool {
        self.draft() != *self.filled.borrow() || self.is_wrong()
    }

    fn can_save(&self) -> bool {
        let has_title = !self.fields.title.text().trim().is_empty();
        has_title && !self.is_wrong()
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

fn zone(draft: &EventDraft) -> Option<&str> {
    match &draft.span {
        EventSpan::Timed { zone, .. } => zone.as_deref(),
        EventSpan::AllDay { .. } => None,
    }
}

fn number(text: &str) -> Option<i32> {
    text.trim()
        .parse()
        .ok()
        .filter(|number| (1..=999).contains(number))
}

fn time_of(value: i64) -> String {
    let time = clock(value);
    time_text(time.hour, time.minute)
}

/// When the event is, for the head of the dialog.
fn summary(form: &EventForm) -> String {
    let (start, end) = (clock(form.start), clock(form.end));
    let (first, last) = (day_text(start.date), day_text(end.date));
    match (form.all_day, start.date == end.date) {
        (true, true) => first,
        (true, false) => format!("{first} – {last}"),
        (false, true) => format!("{first}, {}", time_range(start, end)),
        (false, false) => format!(
            "{first}, {} – {last}, {}",
            time_of(form.start),
            time_of(form.end)
        ),
    }
}

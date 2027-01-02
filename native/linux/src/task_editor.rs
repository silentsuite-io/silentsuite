//! Creates, changes or deletes a task.

use std::cell::{Cell, RefCell};
use std::rc::Rc;
use std::sync::Arc;

use adw::prelude::*;
use gtk::glib;
use silentsuite_core::{
    device_zone, CivilDate, CoreClient, CoreError, ItemList, TaskDate, TaskDetails, TaskDraft,
    TaskPriority, TaskProgress, TaskReminder, WaitingChange, WaitingContent,
};

use crate::dates::{time_text, today};
use crate::frame::{Fields, Frame, Target};
use crate::labels::Labels;
use crate::moment_row::DayRow;
use crate::notes::Notes;
use crate::sign_in::name_entry;

const PROGRESS: [(&str, TaskProgress); 4] = [
    ("Needs Action", TaskProgress::NeedsAction),
    ("In Progress", TaskProgress::InProgress),
    ("Completed", TaskProgress::Completed),
    ("Cancelled", TaskProgress::Cancelled),
];
const PRIORITIES: [(&str, Option<TaskPriority>); 5] = [
    ("None", None),
    ("Low", Some(TaskPriority::Low)),
    ("Medium", Some(TaskPriority::Medium)),
    ("High", Some(TaskPriority::High)),
    ("Urgent", Some(TaskPriority::Urgent)),
];

pub fn priority_name(priority: TaskPriority) -> &'static str {
    let found = PRIORITIES.iter().find(|(_, one)| *one == Some(priority));
    found.map_or("", |(name, _)| name)
}

pub struct TaskEditor {
    frame: Rc<Frame>,
    /// All of the account.
    lists: Vec<ItemList>,
    /// The IDs in the list field.
    choices: RefCell<Vec<String>>,
    /// Nothing for a new task.
    details: RefCell<Option<TaskDetails>>,
    /// What the fields were filled with.
    filled: RefCell<Option<TaskDraft>>,
    /// The dates they were filled with. The editor only changes the day.
    stored_start: RefCell<Option<TaskDate>>,
    stored_due: RefCell<Option<TaskDate>>,
    /// The editor does not show it yet. The core drops it with the due time.
    reminder: Cell<TaskReminder>,
    was_completed: Cell<bool>,

    title: adw::EntryRow,
    start: Rc<DayRow>,
    due: Rc<DayRow>,
    repeats: adw::ActionRow,
    progress: adw::ComboRow,
    percent: adw::SpinRow,
    place: adw::EntryRow,
    link: adw::EntryRow,
    priority: adw::ComboRow,
    list: adw::ComboRow,
    labels: Rc<Labels>,
    notes: Notes,
}

impl TaskEditor {
    pub fn open(
        client: Arc<CoreClient>,
        lists: Vec<ItemList>,
        target: Target,
        window: &adw::ApplicationWindow,
    ) -> Rc<Frame> {
        let frame = Frame::new(client, "Task");
        let editor = Rc::new(Self::new(&frame, lists));
        editor.build();
        editor.connect();
        frame.open(editor.clone(), window);
        match target {
            Target::Task(id) => {
                glib::spawn_future_local(async move {
                    editor.frame.load(editor.load(id)).await;
                });
            }
            Target::Kept(change, problem) => {
                glib::spawn_future_local(async move {
                    if editor.frame.load(editor.reopen(*change)).await {
                        editor.frame.set_problem(problem);
                        editor.title.grab_focus();
                    }
                });
            }
            _ => {
                editor.fill(&TaskDraft {
                    list_id: editor.writable(""),
                    title: String::new(),
                    notes: String::new(),
                    place: String::new(),
                    link: String::new(),
                    start: None,
                    due: None,
                    priority: None,
                    progress: TaskProgress::NeedsAction,
                    percent: 0,
                    labels: Vec::new(),
                    reminder: TaskReminder::Off,
                });
                editor.title.grab_focus();
            }
        }
        frame
    }

    fn new(frame: &Rc<Frame>, lists: Vec<ItemList>) -> Self {
        let percent = adw::SpinRow::with_range(0.0, 99.0, 10.0);
        percent.set_title("Progress");
        let sign = gtk::Label::builder()
            .label("%")
            .css_classes(["dim-label"])
            .build();
        percent.add_suffix(&sign);
        Self {
            frame: frame.clone(),
            lists,
            choices: RefCell::default(),
            details: RefCell::default(),
            filled: RefCell::default(),
            stored_start: RefCell::default(),
            stored_due: RefCell::default(),
            reminder: Cell::new(TaskReminder::Off),
            was_completed: Cell::default(),
            title: adw::EntryRow::builder().title("Title").build(),
            start: DayRow::new("Start"),
            due: DayRow::new("Due"),
            repeats: adw::ActionRow::builder()
                .title("Repeats")
                .visible(false)
                .build(),
            progress: combo("Status", &PROGRESS.map(|(name, _)| name)),
            percent,
            place: adw::EntryRow::builder().title("Location").build(),
            link: adw::EntryRow::builder().title("URL").build(),
            priority: combo("Priority", &PRIORITIES.map(|(name, _)| name)),
            list: adw::ComboRow::builder().title("List").build(),
            labels: Labels::new(frame),
            notes: Notes::new(frame),
        }
    }

    fn build(&self) {
        let what = adw::PreferencesGroup::new();
        what.add(&self.title);
        let time = adw::PreferencesGroup::new();
        time.add(self.start.row());
        time.add(self.due.row());
        time.add(&self.repeats);
        let progress = adw::PreferencesGroup::new();
        progress.add(&self.progress);
        progress.add(&self.percent);
        let place = adw::PreferencesGroup::new();
        place.add(&self.place);
        place.add(&self.link);
        let list = adw::PreferencesGroup::new();
        list.add(&self.priority);
        list.add(&self.list);
        for group in [&what, &time, &progress, &place, &list] {
            self.frame.add(group);
        }
        self.frame.add(&self.labels.group);
        self.frame.add(&self.notes.group);
        for entry in [&self.title, &self.place, &self.link] {
            name_entry(entry);
            entry.set_activates_default(true);
        }
    }

    fn connect(self: &Rc<Self>) {
        for entry in [&self.title, &self.place, &self.link] {
            entry.connect_changed(glib::clone!(
                #[weak(rename_to = this)]
                self,
                move |_| this.frame.changed()
            ));
        }
        for day in [&self.start, &self.due] {
            day.connect_changed(glib::clone!(
                #[weak(rename_to = this)]
                self,
                move || {
                    this.show();
                    this.frame.changed();
                }
            ));
        }
        for choice in [&self.progress, &self.priority, &self.list] {
            choice.connect_selected_notify(glib::clone!(
                #[weak(rename_to = this)]
                self,
                move |_| {
                    this.show();
                    this.frame.changed();
                }
            ));
        }
        self.percent.connect_value_notify(glib::clone!(
            #[weak(rename_to = this)]
            self,
            move |_| this.frame.changed()
        ));
    }

    fn writable(&self, id: &str) -> String {
        let mut writable = self.lists.iter().filter(|list| list.can_write);
        let first = writable.clone().next();
        let list = writable.find(|list| list.id == id).or(first);
        list.map_or_else(String::new, |list| list.id.clone())
    }

    fn fill(&self, draft: &TaskDraft) {
        // The core cannot move a task to another list yet.
        let is_new = self.details.borrow().is_none();
        let choices = self
            .lists
            .iter()
            .filter(|list| list.id == draft.list_id || is_new && list.can_write);
        let names: gtk::StringList = choices.clone().map(|choice| choice.name.clone()).collect();
        let ids: Vec<_> = choices.map(|choice| choice.id.clone()).collect();
        let selected = ids.iter().position(|id| *id == draft.list_id);
        self.choices.replace(ids);
        self.list.set_model(Some(&names));
        self.list.set_selected(selected.unwrap_or(0) as u32);

        self.stored_start.replace(draft.start.clone());
        self.stored_due.replace(draft.due.clone());
        self.reminder.set(draft.reminder);
        self.start.set(draft.start.as_ref().map(day_of));
        self.due.set(draft.due.as_ref().map(day_of));
        let progress = PROGRESS.iter().position(|(_, one)| *one == draft.progress);
        self.progress.set_selected(progress.unwrap_or(0) as u32);
        let priority = PRIORITIES
            .iter()
            .position(|(_, one)| *one == draft.priority);
        self.priority.set_selected(priority.unwrap_or(0) as u32);
        self.title.set_text(&draft.title);
        self.place.set_text(&draft.place);
        self.link.set_text(&draft.link);
        self.labels.set(&draft.labels);
        self.notes.set(&draft.notes);
        self.show();
        // After the status, which takes a completed task back to nothing.
        self.percent.set_value(f64::from(draft.percent));
        self.filled.replace(Some(self.draft()));
        self.frame.set_filled();
    }

    /// Shows what depends on other fields.
    fn show(&self) {
        let is_completed = self.chosen_progress() == TaskProgress::Completed;
        // A task that is taken up again starts from nothing, as with the box in the list.
        if self.was_completed.replace(is_completed) && !is_completed {
            self.percent.set_value(0.0);
        }
        self.percent.set_visible(!is_completed);
        for (row, stored) in [
            (&self.start, &self.stored_start),
            (&self.due, &self.stored_due),
        ] {
            let time = kept_date(row.day(), &stored.borrow()).and_then(|date| clock_text(&date));
            row.row().set_subtitle(&time.unwrap_or_default());
        }
        let details = self.details.borrow();
        self.repeats
            .set_visible(details.as_ref().is_some_and(|details| details.repeats));
    }

    fn chosen_progress(&self) -> TaskProgress {
        let chosen = PROGRESS.get(self.progress.selected() as usize);
        chosen.map_or(TaskProgress::NeedsAction, |(_, progress)| *progress)
    }

    fn draft(&self) -> TaskDraft {
        let progress = self.chosen_progress();
        let priority = PRIORITIES.get(self.priority.selected() as usize);
        let choices = self.choices.borrow();
        let list = choices.get(self.list.selected() as usize);
        TaskDraft {
            list_id: list.cloned().unwrap_or_default(),
            title: self.title.text().into(),
            notes: self.notes.text(),
            place: self.place.text().into(),
            link: self.link.text().into(),
            start: kept_date(self.start.day(), &self.stored_start.borrow()),
            due: kept_date(self.due.day(), &self.stored_due.borrow()),
            priority: priority.and_then(|(_, priority)| *priority),
            progress,
            percent: if progress == TaskProgress::Completed {
                100
            } else {
                self.percent.value() as i32
            },
            labels: self.labels.all(),
            reminder: self.reminder.get(),
        }
    }

    async fn load(&self, task_id: String) -> Result<(), CoreError> {
        let details = self.frame.client.task_details(task_id).await?;
        self.open_task(details);
        Ok(())
    }

    fn open_task(&self, details: TaskDetails) {
        let draft = details.draft.clone();
        self.set_details(details);
        self.fill(&draft);
    }

    fn set_details(&self, details: TaskDetails) {
        self.frame.set_stored(&details.revision, details.can_write);
        self.details.replace(Some(details));
    }

    /// Shows what the user typed over the task as it is now. See `Editor::reopen`.
    async fn reopen(&self, change: WaitingChange) -> Result<(), CoreError> {
        let WaitingContent::ForTask {
            task_id,
            revision,
            draft: Some(mut draft),
        } = change.content
        else {
            return Err(CoreError::NotFound);
        };
        self.frame.keep(change.change_id);
        let details = match task_id {
            Some(id) => self.frame.client.task_details(id).await,
            None => Err(CoreError::NotFound),
        };
        match details {
            Ok(details) if details.can_write || self.writable("").is_empty() => {
                let can_write = details.can_write;
                self.set_details(details);
                // The draft belongs to this version, which can be older.
                if let Some(revision) = revision {
                    self.frame.set_stored(&revision, can_write);
                }
            }
            Ok(_) | Err(CoreError::NotFound) => {
                draft.list_id = self.writable(&draft.list_id);
                // The alarm of the other app went with the task.
                if draft.reminder == TaskReminder::Imported {
                    draft.reminder = TaskReminder::Off;
                }
            }
            Err(error) => return Err(error),
        }
        self.fill(&draft);
        Ok(())
    }

    /// See `Fields::adopt`. It is the task that says what the kept change said.
    async fn find_saved(self: Rc<Self>) {
        let Some(saved) = self.filled.borrow().clone() else {
            return;
        };
        let client = &self.frame.client;
        let tasks = client.tasks(String::new(), today(), device_zone()).await;
        for task in tasks.unwrap_or_default() {
            if task.list_id != saved.list_id || task.title != saved.title {
                continue;
            }
            let Ok(details) = client.task_details(task.id).await else {
                continue;
            };
            if details.can_write && details.draft == saved {
                self.set_details(details);
                self.frame.set_settled();
                // The core cannot move it to the one the user may have chosen.
                let choices = self.choices.borrow().clone();
                if let Some(index) = choices.iter().position(|id| *id == saved.list_id) {
                    self.list.set_selected(index as u32);
                }
                return;
            }
        }
    }

    async fn save_task(self: Rc<Self>) {
        let draft = self.draft();
        let client = self.frame.client.clone();
        let replaces = self.frame.kept();
        let details = self.details.borrow().clone();
        let revision = self.frame.revision().unwrap_or_default();
        let is_unchanged = details
            .as_ref()
            .is_some_and(|details| details.draft == draft);
        if is_unchanged {
            return self.frame.close_unchanged().await;
        }
        self.frame
            .run(async move {
                match details {
                    Some(TaskDetails { task_id, .. }) => {
                        client.update_task(task_id, revision, draft, replaces).await
                    }
                    None => client.create_task(draft, replaces).await,
                }
            })
            .await;
    }

    async fn delete_task(self: Rc<Self>) {
        let Some(details) = self.details.borrow().clone() else {
            return;
        };
        if !self
            .frame
            .may_delete("Delete this task?", "Delete Task")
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
                    .delete_task(details.task_id, revision, replaces)
                    .await
            })
            .await;
    }

    async fn reload_task(self: Rc<Self>) {
        let details = self.details.borrow().clone();
        let Some(id) = details.map(|details| details.task_id) else {
            return;
        };
        let this = &self;
        let show = move |outdated: Option<String>| {
            let id = id.clone();
            async move {
                let details = this.frame.client.task_details(id).await?;
                let is_new = outdated.as_ref() != Some(&details.revision);
                if is_new {
                    this.open_task(details);
                }
                Ok(is_new)
            }
        };
        self.frame.reload(show).await;
    }
}

impl Fields for TaskEditor {
    fn has_typed(&self) -> bool {
        self.filled.borrow().as_ref() != Some(&self.draft())
    }

    fn save(self: Rc<Self>) {
        glib::spawn_future_local(self.save_task());
    }

    fn delete(self: Rc<Self>) {
        glib::spawn_future_local(self.delete_task());
    }

    fn reload(self: Rc<Self>) {
        glib::spawn_future_local(self.reload_task());
    }

    fn adopt(self: Rc<Self>) {
        glib::spawn_future_local(self.find_saved());
    }
}

fn combo(title: &str, names: &[&str]) -> adw::ComboRow {
    adw::ComboRow::builder()
        .title(title)
        .model(&gtk::StringList::new(names))
        .build()
}

pub fn day_of(date: &TaskDate) -> CivilDate {
    match date {
        TaskDate::Day { on } => *on,
        TaskDate::Timed { at, .. } => at.date,
    }
}

/// The same day keeps its time and zone, another one has none.
fn kept_date(day: Option<CivilDate>, stored: &Option<TaskDate>) -> Option<TaskDate> {
    let day = day?;
    match stored {
        Some(stored) if day_of(stored) == day => Some(stored.clone()),
        _ => Some(TaskDate::Day { on: day }),
    }
}

fn clock_text(date: &TaskDate) -> Option<String> {
    let TaskDate::Timed { at, zone } = date else {
        return None;
    };
    let time = time_text(at.hour, at.minute);
    Some(match zone {
        Some(zone) if *zone != device_zone() => format!("{time} {zone}"),
        _ => time,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use silentsuite_core::CivilDateTime;

    #[test]
    fn only_the_same_day_keeps_its_time() {
        let day = |day| CivilDate {
            year: 2026,
            month: 12,
            day,
        };
        let stored = Some(TaskDate::Timed {
            at: CivilDateTime {
                date: day(24),
                hour: 16,
                minute: 0,
                second: 0,
            },
            zone: Some("Europe/Berlin".to_owned()),
        });
        assert_eq!(kept_date(Some(day(24)), &stored), stored);
        assert_eq!(
            kept_date(Some(day(25)), &stored),
            Some(TaskDate::Day { on: day(25) })
        );
        assert_eq!(kept_date(None, &stored), None);
    }
}

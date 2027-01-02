//! The tasks of all lists that are shown, under the headings the core puts them in.

use std::cell::RefCell;
use std::collections::BTreeSet;
use std::rc::Rc;

use gtk::prelude::*;
use gtk::{accessible, glib};
use silentsuite_core::{
    CivilDate, ItemList, TaskDate, TaskEntry, TaskGroup, TaskPriority, TaskProgress,
};

use crate::dates::{near_text, time_text};
use crate::event::{dim_label, dot, title_label};
use crate::popup::add_hint;
use crate::search::Search;
use crate::task_editor::{day_of, priority_name};

type SetDone = Box<dyn Fn(TaskEntry, bool)>;

pub struct TasksView {
    pub root: gtk::Box,
    pub search: Search,
    pages: gtk::Stack,
    list: gtk::ListBox,
    /// The group of each row, and whether the row shows or hides that group.
    rows: RefCell<Vec<(TaskGroup, bool)>>,
    /// Those the user unfolded. The others start open.
    unfolded: RefCell<BTreeSet<TaskGroup>>,
    set_done: RefCell<Option<SetDone>>,
}

impl TasksView {
    pub fn new() -> Rc<Self> {
        let list = gtk::ListBox::builder()
            .selection_mode(gtk::SelectionMode::None)
            .css_classes(["agenda"])
            .build();
        list.update_property(&[accessible::Property::Label("Tasks")]);
        let clamp = adw::Clamp::builder().maximum_size(800).child(&list).build();
        let scroller = gtk::ScrolledWindow::builder()
            .hscrollbar_policy(gtk::PolicyType::Never)
            .child(&clamp)
            .build();
        let view = Rc::new(Self {
            root: gtk::Box::new(gtk::Orientation::Vertical, 0),
            search: Search::new("No Tasks", "lucide-square-check-big-symbolic"),
            pages: gtk::Stack::builder().vexpand(true).build(),
            list,
            rows: RefCell::default(),
            unfolded: RefCell::default(),
            set_done: RefCell::default(),
        });
        view.root.append(&view.search.entry);
        view.root.append(&view.pages);
        view.pages.add_named(&scroller, Some("list"));
        view.pages.add_named(&view.search.empty, Some("empty"));
        view.list.set_header_func(glib::clone!(
            #[weak]
            view,
            move |row, before| view.set_header(row, before)
        ));
        view.list.connect_row_activated(glib::clone!(
            #[weak]
            view,
            move |_, row| {
                if let Some((group, true)) = view.group_of(row) {
                    view.fold(group);
                }
            }
        ));
        view
    }

    pub fn connect_set_done(&self, set_done: impl Fn(TaskEntry, bool) + 'static) {
        self.set_done.replace(Some(Box::new(set_done)));
    }

    /// `tasks` is without those of a list that is hidden.
    pub fn draw(self: &Rc<Self>, tasks: &[TaskEntry], lists: &[ItemList], today: CivilDate) {
        let has_heading = |group| matches!(group, TaskGroup::Completed | TaskGroup::Cancelled);
        // The list asks for the headers while it is filled.
        self.rows.borrow_mut().clear();
        self.list.remove_all();
        let mut last = None;
        for task in tasks {
            let is_first = last.replace(task.group) != Some(task.group);
            let mut is_shown = true;
            if has_heading(task.group) {
                is_shown = self.unfolded.borrow().contains(&task.group);
                if is_first {
                    self.rows.borrow_mut().push((task.group, true));
                    self.list.append(&folder(task.group, is_shown));
                }
            }
            if is_shown {
                self.rows.borrow_mut().push((task.group, false));
                self.list.append(&self.row(task, lists, today));
            }
        }
        self.search.draw_empty();
        let page = if tasks.is_empty() { "empty" } else { "list" };
        self.pages.set_visible_child_name(page);
    }

    fn group_of(&self, row: &gtk::ListBoxRow) -> Option<(TaskGroup, bool)> {
        let index = usize::try_from(row.index()).ok()?;
        self.rows.borrow().get(index).copied()
    }

    fn set_header(&self, row: &gtk::ListBoxRow, before: Option<&gtk::ListBoxRow>) {
        let group = |row: &gtk::ListBoxRow| self.group_of(row).map(|(group, _)| group);
        let this = group(row);
        let is_first = this != before.and_then(group);
        // The others have a row of their own.
        let this = this.filter(|group| is_first && *group < TaskGroup::Completed);
        let header = this.map(|group| {
            let label = gtk::Label::builder()
                .label(name(group))
                .xalign(0.0)
                .css_classes(["agenda-day", "heading"])
                .accessible_role(gtk::AccessibleRole::Heading)
                .build();
            label.update_property(&[accessible::Property::Level(2)]);
            label
        });
        row.set_header(header.as_ref());
    }

    fn fold(&self, group: TaskGroup) {
        let mut unfolded = self.unfolded.borrow_mut();
        if !unfolded.remove(&group) {
            unfolded.insert(group);
        }
        drop(unfolded);
        self.search.tell();
    }

    fn row(
        self: &Rc<Self>,
        task: &TaskEntry,
        lists: &[ItemList],
        today: CivilDate,
    ) -> gtk::ListBoxRow {
        let title = if task.title.is_empty() {
            "Untitled"
        } else {
            &task.title
        };
        let line = gtk::Box::builder()
            .spacing(8)
            .css_classes(["agenda-event"])
            .build();
        // The names are to find both again after the view is drawn anew.
        let check = gtk::CheckButton::builder()
            .active(task.progress == TaskProgress::Completed)
            .sensitive(task.can_write)
            .name(format!("{} done", task.id))
            .build();
        check.update_property(&[accessible::Property::Label(title)]);
        let what = if check.is_active() {
            "Mark incomplete"
        } else {
            "Mark complete"
        };
        add_hint(&check, move || Some(what.to_owned()));
        check.connect_toggled(glib::clone!(
            #[weak(rename_to = this)]
            self,
            #[to_owned]
            task,
            move |check| {
                if let Some(set_done) = &*this.set_done.borrow() {
                    set_done(task.clone(), check.is_active());
                }
            }
        ));
        line.append(&check);
        let list = lists.iter().find(|list| list.id == task.list_id);
        let color = list.map_or("#808080", |list| list.color.as_str());
        line.append(&dot(color, task.waiting));

        let label = title_label(title);
        if task.group >= TaskGroup::Completed {
            label.add_css_class("dim-label");
            label.add_css_class("closed-task");
        }
        line.append(&label);
        let mut spoken = vec![title.to_owned()];
        if task.repeats {
            line.append(
                &gtk::Image::builder()
                    .icon_name("lucide-repeat-symbolic")
                    .css_classes(["dim-label"])
                    .build(),
            );
        }
        line.append(&gtk::Box::builder().hexpand(true).build());
        for label in &task.labels {
            let chip = title_label(label);
            chip.add_css_class("chip");
            line.append(&chip);
        }
        if let Some(due) = &task.due {
            let text = due_text(due, today);
            let label = dim_label(&text);
            if task.group == TaskGroup::Overdue {
                label.set_css_classes(&["error", "numeric"]);
            }
            line.append(&label);
            spoken.push(text);
        }
        if let Some(priority) = task.priority {
            line.append(&flag(priority));
            spoken.push(priority_name(priority).to_owned());
        }
        spoken.extend(list.map(|list| list.name.clone()));
        if task.waiting {
            spoken.push("Not synced yet".to_owned());
        }
        let row = gtk::ListBoxRow::builder()
            .child(&line)
            .name(format!("{} task", task.id))
            .action_name("win.open-task")
            .action_target(&task.id.to_variant())
            .build();
        row.update_property(&[accessible::Property::Label(&spoken.join(", "))]);
        row
    }
}

/// A row that shows or hides the tasks of a group.
fn folder(group: TaskGroup, is_open: bool) -> gtk::ListBoxRow {
    let line = gtk::Box::builder()
        .spacing(8)
        .css_classes(["agenda-event"])
        .build();
    let icon = if is_open {
        "lucide-chevron-down-symbolic"
    } else {
        "lucide-chevron-right-symbolic"
    };
    line.append(&gtk::Image::from_icon_name(icon));
    let label = title_label(name(group));
    label.add_css_class("heading");
    line.append(&label);
    let row = gtk::ListBoxRow::builder()
        .child(&line)
        .name(format!("{} heading", name(group)))
        .build();
    row.update_property(&[accessible::Property::Label(name(group))]);
    row.update_state(&[accessible::State::Expanded(Some(is_open))]);
    row
}

fn name(group: TaskGroup) -> &'static str {
    match group {
        TaskGroup::Overdue => "Overdue",
        TaskGroup::Today => "Today",
        TaskGroup::NextDays => "Next 7 Days",
        TaskGroup::Later => "Later",
        TaskGroup::NoDate => "No Date",
        TaskGroup::Completed => "Completed",
        TaskGroup::Cancelled => "Cancelled",
    }
}

pub fn due_text(due: &TaskDate, today: CivilDate) -> String {
    let day = near_text(day_of(due), today);
    match due {
        TaskDate::Day { .. } => day,
        TaskDate::Timed { at, .. } => format!("{day}, {}", time_text(at.hour, at.minute)),
    }
}

fn flag(priority: TaskPriority) -> gtk::Label {
    let class = match priority {
        TaskPriority::Low => "low",
        TaskPriority::Medium => "medium",
        TaskPriority::High => "high",
        TaskPriority::Urgent => "urgent",
    };
    gtk::Label::builder()
        .label("⚑")
        .tooltip_text(priority_name(priority))
        .css_classes(["priority", class])
        .accessible_role(gtk::AccessibleRole::Presentation)
        .build()
}

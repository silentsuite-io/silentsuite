//! The headings and the order of the task and contact lists, as in the web app.

use std::cmp::Reverse;

use jiff::civil::Date;

use crate::days::{date, days_between};
use crate::types::*;
use crate::Result;

/// `due` is in the zone that `today` is in.
pub(crate) fn task_group(
    progress: TaskProgress,
    due: Option<&TaskDate>,
    today: Date,
) -> Result<TaskGroup> {
    Ok(match (progress, due) {
        (TaskProgress::Cancelled, _) => TaskGroup::Cancelled,
        (TaskProgress::Completed, _) => TaskGroup::Completed,
        (_, None) => TaskGroup::NoDate,
        (_, Some(due)) => match days_between(today, date(time_of(due).date)?) {
            ..=-1 => TaskGroup::Overdue,
            0 => TaskGroup::Today,
            1..=6 => TaskGroup::NextDays,
            7.. => TaskGroup::Later,
        },
    })
}

pub(crate) fn sort_tasks(tasks: &mut [TaskEntry]) {
    tasks.sort_by_cached_key(|task| {
        (
            task.group,
            task.due.is_none(),
            task.due.as_ref().map(time_of),
            Reverse(task.priority.unwrap_or(TaskPriority::Medium)),
            task.title.clone(),
            task.id.clone(),
        )
    });
}

/// A whole day begins at midnight.
fn time_of(date: &TaskDate) -> CivilDateTime {
    match date {
        TaskDate::Day { on } => CivilDateTime {
            date: *on,
            hour: 0,
            minute: 0,
            second: 0,
        },
        TaskDate::Timed { at, .. } => *at,
    }
}

/// Family name, given name, shown name. A contact without a family name is found under its given
/// name, or else under its shown name.
pub(crate) fn contact_key(contact: &ContactDraft) -> [String; 3] {
    let folded = |text: &str| text.trim().to_lowercase();
    let (family, given) = (folded(&contact.family), folded(&contact.given));
    let name = folded(&contact.shown_name);
    if !family.is_empty() {
        [family, given, name]
    } else if !given.is_empty() {
        [given, String::new(), name]
    } else {
        [name.clone(), String::new(), name]
    }
}

pub(crate) fn is_found(contact: &ContactDraft, search: &str) -> bool {
    let names = [
        &contact.shown_name,
        &contact.given,
        &contact.family,
        &contact.company,
    ];
    let rows = contact.emails.iter().chain(&contact.phones);
    let mut text = String::new();
    for part in names
        .into_iter()
        .chain(rows.map(|row| &row.value))
        .chain(&contact.labels)
    {
        text.push_str(part);
        text.push(' ');
    }
    text.to_lowercase().contains(&search.trim().to_lowercase())
}

#[cfg(test)]
mod tests {
    use super::*;

    const TODAY: CivilDate = CivilDate {
        year: 2026,
        month: 6,
        day: 17,
    };

    fn on(day: i32) -> TaskDate {
        TaskDate::Day {
            on: CivilDate { day, ..TODAY },
        }
    }

    fn at(day: i32, hour: i32) -> TaskDate {
        TaskDate::Timed {
            at: CivilDateTime {
                date: CivilDate { day, ..TODAY },
                hour,
                minute: 0,
                second: 0,
            },
            zone: None,
        }
    }

    #[test]
    fn a_task_is_under_the_heading_of_its_day() {
        let today = date(TODAY).unwrap();
        let group =
            |progress, due: Option<TaskDate>| task_group(progress, due.as_ref(), today).unwrap();
        let open = |due| group(TaskProgress::InProgress, Some(due));
        assert_eq!(open(at(16, 23)), TaskGroup::Overdue);
        assert_eq!(open(on(17)), TaskGroup::Today);
        assert_eq!(open(at(17, 0)), TaskGroup::Today);
        assert_eq!(open(on(18)), TaskGroup::NextDays);
        assert_eq!(open(at(23, 23)), TaskGroup::NextDays);
        assert_eq!(open(on(24)), TaskGroup::Later);
        assert_eq!(group(TaskProgress::NeedsAction, None), TaskGroup::NoDate);
        // A closed task is never overdue.
        let past = || Some(on(1));
        assert_eq!(group(TaskProgress::Completed, past()), TaskGroup::Completed);
        assert_eq!(group(TaskProgress::Cancelled, past()), TaskGroup::Cancelled);
    }

    #[test]
    fn tasks_are_sorted_by_heading_date_and_priority() {
        let task = |title: &str, group, due, priority| TaskEntry {
            id: String::new(),
            revision: String::new(),
            list_id: String::new(),
            title: title.to_owned(),
            due,
            priority,
            progress: TaskProgress::NeedsAction,
            group,
            labels: Vec::new(),
            repeats: false,
            can_write: true,
            waiting: false,
        };
        let mut tasks = [
            task("done", TaskGroup::Completed, None, None),
            task("done on a day", TaskGroup::Completed, Some(on(3)), None),
            task(
                "low",
                TaskGroup::Today,
                Some(on(17)),
                Some(TaskPriority::Low),
            ),
            task("at eight", TaskGroup::Today, Some(at(17, 8)), None),
            task("none", TaskGroup::Today, Some(on(17)), None),
            task(
                "urgent",
                TaskGroup::Today,
                Some(on(17)),
                Some(TaskPriority::Urgent),
            ),
            task("missed", TaskGroup::Overdue, Some(on(2)), None),
        ];
        sort_tasks(&mut tasks);
        assert_eq!(
            tasks.map(|task| task.title),
            [
                "missed",
                "urgent",
                "none",
                "low",
                "at eight",
                "done on a day",
                "done"
            ]
        );
    }
}

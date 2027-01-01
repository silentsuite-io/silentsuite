//! The headings and the order of the task and contact lists, as in the web app.

use std::cmp::Reverse;

use icu_normalizer::{ComposingNormalizerBorrowed, DecomposingNormalizerBorrowed};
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

/// Text for the search and the order of names, without accents and capitals. The rules are those of
/// `apps/web/app/lib/note-search-fold.ts`.
pub(crate) fn folded(text: &str) -> String {
    if text.is_ascii() {
        return text.to_ascii_lowercase();
    }
    let split = DecomposingNormalizerBorrowed::new_nfkd().normalize(text);
    let mut plain = String::with_capacity(split.len());
    for char in split.to_lowercase().chars() {
        match char {
            // The accents of Latin, Greek and Cyrillic.
            '\u{300}'..='\u{36f}' => {}
            'ß' => plain.push_str("ss"),
            'æ' => plain.push_str("ae"),
            'œ' => plain.push_str("oe"),
            'ø' => plain.push('o'),
            'ł' => plain.push('l'),
            'đ' => plain.push('d'),
            'ı' => plain.push('i'),
            'ς' => plain.push('σ'),
            char => plain.push(char),
        }
    }
    // Puts letters of other scripts together again.
    ComposingNormalizerBorrowed::new_nfc()
        .normalize(&plain)
        .into_owned()
}

/// What the user typed in a search field.
pub(crate) struct Search(String);

impl Search {
    /// An empty one finds everything.
    pub(crate) fn new(typed: &str) -> Self {
        Self(folded(typed.trim()))
    }

    fn finds<'a>(&self, parts: impl IntoIterator<Item = &'a String>) -> bool {
        if self.0.is_empty() {
            return true;
        }
        let mut text = String::new();
        for part in parts {
            text.push_str(part);
            text.push(' ');
        }
        folded(&text).contains(&self.0)
    }

    pub(crate) fn finds_task(&self, task: &TaskDraft) -> bool {
        let parts = [&task.title, &task.notes, &task.place];
        self.finds(parts.into_iter().chain(&task.labels))
    }

    pub(crate) fn finds_contact(&self, contact: &ContactDraft) -> bool {
        let names = [
            &contact.shown_name,
            &contact.given,
            &contact.family,
            &contact.company,
        ];
        let rows = contact.emails.iter().chain(&contact.phones);
        let rows = rows.map(|row| &row.value);
        self.finds(names.into_iter().chain(rows).chain(&contact.labels))
    }
}

/// As in contact-avatar.ts, prefixes and local display order don't change the initials.
#[uniffi::export]
pub fn contact_avatar_style(name: String, given: String, family: String) -> AvatarStyle {
    const COLORS: [&str; 8] = [
        "#047857", "#1D4ED8", "#7E22CE", "#BE185D", "#B45309", "#0E7490", "#BE123C", "#4338CA",
    ];
    let mut initials = String::new();
    for part in [&given, &family] {
        initials.extend(part.trim().chars().next());
    }
    if initials.is_empty() {
        let mut words = name.split_whitespace();
        initials.extend(words.next().and_then(|word| word.chars().next()));
        initials.extend(words.next_back().and_then(|word| word.chars().next()));
    }
    if initials.is_empty() {
        initials.push('?');
    }
    // Only the shift truncates to a signed 32-bit value in JavaScript.
    let hash = name.encode_utf16().fold(0_i64, |hash, unit| {
        i64::from(unit) + i64::from((hash as i32) << 5) - hash
    });
    AvatarStyle {
        initials: initials.to_uppercase(),
        background: COLORS[hash.unsigned_abs() as usize % COLORS.len()].to_owned(),
    }
}

/// Family name, given name, shown name. A contact without a family name is found under its given
/// name, or else under its shown name.
pub(crate) fn contact_key(contact: &ContactDraft) -> [String; 3] {
    let folded = |text: &str| folded(text.trim());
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

/// A kept draft is saved on top of what is there now, so what the user did not change is taken from
/// there.
pub(crate) fn keep_change<T: Clone + PartialEq>(typed: &mut T, base: &T, now: &T) {
    if typed == base {
        typed.clone_from(now);
    }
}

pub(crate) const NOTEBOOK_COLOR: &str = "#f59e0b";

pub(crate) enum ListEdit {
    FirstNotebook(SessionState, String),
    Create(ListKind, String, String),
    Change(String, String, Option<String>, Option<String>),
    Delete(String, String),
}

impl ListEdit {
    pub(crate) fn validate(&self) -> Result<()> {
        let (name, color) = match self {
            Self::FirstNotebook(session, name) => {
                if !matches!(session, SessionState::SignedIn { hosted: false, .. }) {
                    return Err(CoreError::ReadOnly);
                }
                (Some(name), None)
            }
            Self::Create(_, name, color) => (Some(name), Some(color)),
            Self::Change(_, _, name, color) => (name.as_ref(), color.as_ref()),
            Self::Delete(..) => return Ok(()),
        };
        if (name.is_none() && color.is_none())
            || name.is_some_and(|s| s.trim().is_empty())
            || color.is_some_and(|s| s.len() != 7 || crate::view::read_color(s).is_none())
        {
            return Err(crate::days::invalid("invalid list name or color"));
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn avatars_match_the_web() {
        #[derive(serde::Deserialize)]
        #[serde(rename_all = "camelCase")]
        struct Example {
            display_name: String,
            given: String,
            family: String,
            initials: String,
            color: String,
        }
        let data = include_str!("../../../packages/core/fixtures/contact-avatars.json");
        let examples: Vec<Example> = serde_json::from_str(data).unwrap();
        for row in examples {
            let style = contact_avatar_style(row.display_name, row.given, row.family);
            assert_eq!(style.initials, row.initials);
            assert_eq!(style.background, row.color);
        }
    }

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

    /// The cases of `note-search-fold.test.ts`.
    #[test]
    fn accents_and_capitals_do_not_matter() {
        for (text, plain) in [
            ("Jörg Müller", "jorg muller"),
            ("Ångström", "angstrom"),
            ("Straße", "strasse"),
            ("Æsop Œuvre", "aesop oeuvre"),
            ("Łódź Đorđe Søren", "lodz dorde soren"),
            ("ﬁnal ＡＢＣ", "final abc"),
            ("ΣΊΣΥΦΟΣ", "σισυφοσ"),
            ("Йод", "иод"),
            // Marks that make another letter stay.
            ("ガ", "ガ"),
            ("한글", "한글"),
        ] {
            assert_eq!(folded(text), plain);
        }
        // Typed or stored in pieces.
        assert_eq!(folded("Mu\u{308}ller"), folded("Müller"));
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

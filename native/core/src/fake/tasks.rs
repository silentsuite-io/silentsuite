//! Made-up tasks.

use super::events::shown_at;
use super::waiting::Edit;
use super::{Content, FakeAccount};
use crate::days::*;
use crate::lists::{sort_tasks, task_group, Search};
use crate::task::{checked, editor_dates, reminder};
use crate::types::*;
use crate::Result;

#[derive(Clone)]
pub(super) struct FakeTask {
    pub(super) draft: TaskDraft,
    pub(super) repeats: bool,
    /// False for one that cannot be changed safely.
    pub(super) can_change: bool,
}

impl FakeAccount {
    pub(crate) fn task_lists(&self) -> Result<Vec<ItemList>> {
        self.lists(&self.task_lists)
    }

    pub(crate) fn tasks(
        &self,
        search: &str,
        today: CivilDate,
        display_zone: &str,
    ) -> Result<Vec<TaskEntry>> {
        let items = self.all()?;
        let search = Search::new(search);
        let today = date(today)?;
        let zone = time_zone(display_zone)?;
        let mut tasks = Vec::new();
        for (id, item, waiting) in items {
            let Content::Task(FakeTask {
                draft,
                repeats,
                can_change,
            }) = &item.content
            else {
                continue;
            };
            if !search.finds_task(draft) {
                continue;
            }
            let due = match &draft.due {
                Some(TaskDate::Timed { at, zone: stored }) => Some(TaskDate::Timed {
                    at: shown_at(*at, stored.as_deref(), &zone)?,
                    zone: Some(display_zone.to_owned()),
                }),
                due => due.clone(),
            };
            tasks.push(TaskEntry {
                id: id.to_string(),
                revision: item.revision.to_string(),
                list_id: draft.list_id.clone(),
                title: draft.title.clone(),
                group: task_group(draft.progress, due.as_ref(), today)?,
                due,
                priority: draft.priority,
                progress: draft.progress,
                labels: draft.labels.clone(),
                repeats: *repeats,
                can_write: *can_change && self.can_write(&draft.list_id),
                waiting,
            });
        }
        sort_tasks(&mut tasks);
        Ok(tasks)
    }

    pub(crate) fn task_details(&self, task_id: &str) -> Result<TaskDetails> {
        let (_, task, revision) = self.task(task_id)?;
        Ok(TaskDetails {
            task_id: task_id.to_owned(),
            revision,
            can_write: task.can_change && self.can_write(&task.draft.list_id),
            repeats: task.repeats,
            has_relations: false,
            draft: task.draft.clone(),
        })
    }

    /// With its number and revision.
    fn task(&self, task_id: &str) -> Result<(u32, &FakeTask, String)> {
        let id = task_id.parse().map_err(|_| CoreError::NotFound)?;
        let item = self.opened(id)?;
        match &item.content {
            Content::Task(task) => Ok((id, task, item.revision.to_string())),
            _ => Err(CoreError::NotFound),
        }
    }

    /// A task that is to be changed, or `None` if it is not the version the user saw.
    fn writable_task(&self, task_id: &str, revision: &str) -> Result<Option<(u32, FakeTask)>> {
        self.require_access()?;
        let (id, task, current) = self.task(task_id)?;
        self.require_writable(&task.draft.list_id)?;
        if !task.can_change {
            return Err(CoreError::Unsupported {
                detail: "this task cannot be changed safely".to_owned(),
            });
        }
        Ok((current == revision).then(|| (id, task.clone())))
    }

    pub(crate) fn create_task(
        &mut self,
        draft: TaskDraft,
        replaces: Option<&str>,
    ) -> Result<SaveResult> {
        self.require_writable(&draft.list_id)?;
        let replaces = self.replaced(replaces)?;
        let mut draft = checked(draft)?;
        editor_dates(&mut draft, None, false)?;
        if self.is_still_there(replaces.as_deref())? {
            return Ok(SaveResult::Conflict);
        }
        draft.reminder = reminder::effective(None, &draft)?;
        let id = self.number();
        let task = FakeTask {
            draft,
            repeats: false,
            can_change: true,
        };
        self.write(edit(id, None, task), replaces)
    }

    pub(crate) fn move_task(
        &mut self,
        task_id: &str,
        revision: &str,
        draft: TaskDraft,
    ) -> Result<MoveResult> {
        let Some((id, mut task)) = self.writable_task(task_id, revision)? else {
            return Ok(MoveResult::Conflict);
        };
        if !self.is_online || self.last_waiting(id).is_some() {
            return Err(invalid("sync before moving"));
        }
        if task.draft.list_id == draft.list_id {
            return Err(invalid("choose another task list"));
        }
        if !self.task_lists.iter().any(|list| list.id == draft.list_id) {
            return Err(CoreError::NotFound);
        }
        self.require_writable(&draft.list_id)?;
        let mut draft = checked(draft)?;
        editor_dates(&mut draft, Some(&task.draft), task.repeats)?;
        draft.reminder = reminder::effective(Some(&task.draft), &draft)?;
        task.draft = draft;
        let item_id = task_id.to_owned();
        Ok(match self.write(edit(id, Some(task_id), task), None)? {
            SaveResult::Saved => MoveResult::Saved { item_id },
            SaveResult::Waiting { .. } => MoveResult::CopyPending { item_id },
            SaveResult::Conflict => MoveResult::Conflict,
            SaveResult::Refused { reason, .. } => MoveResult::Refused { reason },
        })
    }

    pub(crate) fn update_task(
        &mut self,
        task_id: &str,
        revision: &str,
        draft: TaskDraft,
        replaces: Option<&str>,
    ) -> Result<SaveResult> {
        let found = self.writable_task(task_id, revision)?;
        let replaces = self.replaced(replaces)?;
        let mut draft = checked(draft)?;
        let Some((id, mut task)) = found else {
            return Ok(SaveResult::Conflict);
        };
        if draft.list_id != task.draft.list_id {
            return Err(CoreError::Unsupported {
                detail: "a task cannot move to another list yet".to_owned(),
            });
        }
        editor_dates(&mut draft, Some(&task.draft), task.repeats)?;
        draft.reminder = reminder::effective(Some(&task.draft), &draft)?;
        task.draft = draft;
        self.write(edit(id, Some(task_id), task), replaces)
    }

    pub(crate) fn set_task_done(
        &mut self,
        task_id: &str,
        revision: &str,
        done: bool,
    ) -> Result<SaveResult> {
        let Some((id, mut task)) = self.writable_task(task_id, revision)? else {
            return Ok(SaveResult::Conflict);
        };
        (task.draft.progress, task.draft.percent) = if done {
            (TaskProgress::Completed, 100)
        } else {
            (TaskProgress::NeedsAction, 0)
        };
        self.write(edit(id, Some(task_id), task), None)
    }

    pub(crate) fn delete_task(
        &mut self,
        task_id: &str,
        revision: &str,
        replaces: Option<&str>,
    ) -> Result<SaveResult> {
        let found = self.writable_task(task_id, revision)?;
        let replaces = self.replaced(replaces)?;
        let Some((id, task)) = found else {
            return Ok(SaveResult::Conflict);
        };
        let edit = Edit {
            item: id,
            after: None,
            title: task.draft.title,
            content: WaitingContent::ForTask {
                task_id: Some(task_id.to_owned()),
                revision: None,
                draft: None,
            },
        };
        self.write(edit, replaces)
    }
}

fn edit(item: u32, task_id: Option<&str>, task: FakeTask) -> Edit {
    Edit {
        item,
        title: task.draft.title.clone(),
        content: WaitingContent::ForTask {
            task_id: task_id.map(str::to_owned),
            revision: None,
            draft: Some(task.draft.clone()),
        },
        after: Some(Content::Task(task)),
    }
}

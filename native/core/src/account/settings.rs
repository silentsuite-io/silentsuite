//! Preferences use the web schema. Keep local edits until a confirmed save.
use super::*;
use crate::labels::index::Index;
use crate::{preferences, FakeAccount, KeptSettings};
use serde_json::Value;

pub(super) const KIND: &str = "silentsuite.preferences";
const LABELS: &str = "silentsuite.labelindex";
const LOCAL: &str = "core.preferences";
pub(super) const CHOICE: &str = "silentsuite-note-choice-v1\n";

#[derive(serde::Serialize, serde::Deserialize)]
struct Local {
    record: Value,
    unsent: bool,
}

impl Local {
    fn read(text: Option<&str>) -> Result<Self> {
        match text {
            None => Ok(Self {
                record: preferences::merge(&[]),
                unsent: false,
            }),
            Some(text) => {
                serde_json::from_str(text).map_err(|_| internal("unreadable preferences"))
            }
        }
    }

    fn text(&self) -> Result<String> {
        serde_json::to_string(self).map_err(|_| internal("cannot save preferences"))
    }

    fn change(&mut self, key: &str, value: String) -> Result<()> {
        let bad = || invalid("invalid preference");
        let value = match key {
            "dayStartHour" | "dayEndHour" => Value::from(value.parse::<u32>().map_err(|_| bad())?),
            "tasksCompletedExpanded" | "tasksCancelledExpanded" => {
                Value::from(value.parse::<bool>().map_err(|_| bad())?)
            }
            "defaultTimezone" if value != "system" && TimeZone::get(&value).is_err() => {
                return Err(bad());
            }
            "timeFormat" | "firstDayOfWeek" | "defaultReminder" | "dateFormat"
            | "defaultTimezone" => Value::String(value),
            _ => return Err(bad()),
        };
        if !preferences::change(&mut self.record, key, value, now()) {
            return Err(bad());
        }
        self.unsent = true;
        Ok(())
    }

    fn show(&self, loaded: bool) -> DesktopSettings {
        let fields = &self.record["fields"];
        let text = |key: &str| fields[key]["value"].as_str().unwrap_or_default().to_owned();
        let hour = |key: &str| fields[key]["value"].as_f64().unwrap_or_default() as u32;
        DesktopSettings {
            time_format: text("timeFormat"),
            first_day_of_week: text("firstDayOfWeek"),
            default_reminder: text("defaultReminder"),
            default_timezone: text("defaultTimezone"),
            date_format: text("dateFormat"),
            day_start_hour: hour("dayStartHour"),
            day_end_hour: hour("dayEndHour"),
            tasks_completed_expanded: fields["tasksCompletedExpanded"]["value"] == true,
            tasks_cancelled_expanded: fields["tasksCancelledExpanded"]["value"] == true,
            unsent: self.unsent,
            loaded,
        }
    }

    fn kept(&self) -> KeptSettings {
        let fields = self.record["fields"].as_object();
        let fields = fields.into_iter().flatten();
        let chosen = fields.filter(|(_, field)| field["updatedAt"].as_f64() > Some(0.0));
        let mut settings = self.show(false);
        // Another device can know zones that this one does not.
        if TimeZone::get(&settings.default_timezone).is_err() {
            settings.default_timezone = "system".to_owned();
        }
        KeptSettings {
            settings,
            chosen: chosen.map(|(key, _)| key.clone()).collect(),
        }
    }
}

impl FakeAccount {
    fn local_settings(&self) -> Result<Local> {
        Local::read(self.kept_device()?.get(LOCAL).map(String::as_str))
    }

    pub(crate) fn settings(&mut self) -> Result<DesktopSettings> {
        Ok(self.local_settings()?.show(true))
    }

    pub(crate) fn change_setting(&mut self, key: &str, value: String) -> Result<DesktopSettings> {
        let mut local = self.local_settings()?;
        local.change(key, value)?;
        self.device()?.insert(LOCAL.into(), local.text()?);
        Ok(local.show(true))
    }

    pub(crate) fn kept_settings(&self) -> Result<KeptSettings> {
        Ok(self.local_settings()?.kept())
    }

    pub(crate) fn send_settings(&mut self) -> Result<ListStatus> {
        self.require_access()?;
        let mut local = self.local_settings()?;
        local.unsent = false;
        self.device()?.insert(LOCAL.into(), local.text()?);
        Ok(ListStatus::Done)
    }
}

impl RealAccount {
    pub(crate) fn refresh_label_suggestions(&mut self) -> Result<()> {
        lock(&self.view).require_access()?;
        let open = self.opened()?;
        if open.next_check.is_some() || !open.is_connected || !open.is_listed {
            return Ok(());
        }
        let remote = open.read_records(LABELS).map_err(|e| self.report(&e))?;
        lock(&self.view).label_index = remote.index();
        Ok(())
    }

    pub(super) fn send_label_uses(&mut self) {
        let Some(open) = &mut self.open else { return };
        let uses = std::mem::take(&mut open.label_uses);
        if open.next_check.is_some()
            || !open.is_connected
            || !open.is_listed
            || lock(&self.view).require_access().is_err()
        {
            return;
        }
        // Only a confirmed conflict can be retried. Never replay a usage
        // after losing the response or change the outcome of an item save.
        for _ in 0..3 {
            let result = open.record_labels(&uses);
            match result {
                Ok((ListStatus::Conflict, _)) => continue,
                Ok((ListStatus::Done, index)) => lock(&self.view).label_index = index,
                Err(Failure::SessionEnded) => self.stop(&Failure::SessionEnded),
                _ => {}
            }
            break;
        }
    }

    fn local_settings(&self) -> Result<Local> {
        let local = Local::read(self.device_value(LOCAL)?.as_deref())?;
        self.show_settings(&local);
        Ok(local)
    }

    fn keep_settings(&mut self, local: &Local) -> Result<()> {
        self.set_device_value(LOCAL.into(), Some(local.text()?))?;
        self.show_settings(local);
        Ok(())
    }

    /// The apps read them from the view, because this thread can be waiting for the server.
    fn show_settings(&self, local: &Local) {
        lock(&self.view).settings = Some(local.kept());
    }

    /// If they cannot be read, the apps do without them.
    pub(super) fn open_settings(&self) {
        let _ = self.local_settings();
    }

    pub(crate) fn settings(&mut self) -> Result<DesktopSettings> {
        let mut local = self.local_settings()?;
        let open = self.opened()?;
        if !open.is_connected || !open.is_listed {
            return Ok(local.show(false));
        }
        let remote = match open.read_records(KIND) {
            Ok(remote) => remote,
            Err(Failure::SessionEnded) => return Err(self.report(&Failure::SessionEnded)),
            Err(Failure::Offline) => {
                if let Some(open) = &mut self.open {
                    open.is_connected = false;
                }
                return Ok(local.show(false));
            }
            Err(Failure::Other) => return Err(internal("could not verify remote preferences")),
        };
        let merged = remote.merge(&local);
        if merged != local.record {
            local.record = merged;
            self.keep_settings(&local)?;
        }
        Ok(local.show(true))
    }

    pub(crate) fn change_setting(&mut self, key: &str, value: String) -> Result<DesktopSettings> {
        let mut local = self.local_settings()?;
        local.change(key, value)?;
        self.keep_settings(&local)?;
        Ok(local.show(false))
    }

    pub(crate) fn send_settings(&mut self) -> Result<ListStatus> {
        lock(&self.view).require_access()?;
        let mut local = self.local_settings()?;
        if !local.unsent {
            return Ok(ListStatus::Done);
        }
        if self.opened()?.next_check.is_some() {
            return Ok(ListStatus::Refused);
        }
        let open = self.opened()?;
        if !open.is_connected || !open.is_listed {
            return Err(self.report(&Failure::Offline));
        }
        for _ in 0..3 {
            let result = self.opened()?.write_preferences(&mut local);
            if matches!(result, Err(Failure::Offline)) {
                if let Some(open) = &mut self.open {
                    open.is_connected = false;
                }
            }
            let status = result.map_err(|failure| self.report(&failure))?;
            if status == ListStatus::Conflict {
                continue;
            }
            if status == ListStatus::Done {
                local.unsent = false;
                self.keep_settings(&local)?;
            }
            return Ok(status);
        }
        Ok(ListStatus::Conflict)
    }
}

#[derive(Default)]
pub(super) struct Remote {
    pub(super) roots: BTreeMap<String, Collection>,
    pub(super) choices: Vec<(String, Item)>,
    records: Vec<Value>,
    has_collection: bool,
    has_items: bool,
    writable: Option<Collection>,
    target: Option<(usize, Collection, Item)>,
}

impl Remote {
    fn index(&self) -> Index {
        let mut index = Index::default();
        for document in &self.records {
            index.merge(document);
        }
        index
    }

    fn merge(&self, local: &Local) -> Value {
        if self.records.is_empty() {
            return local.record.clone();
        }
        let remote = preferences::merge(&self.records);
        if local.unsent {
            // Older web clients stored real choices with timestamp zero. On the
            // first read those must beat untouched defaults with the same stamp.
            preferences::merge(&[local.record.clone(), remote])
        } else {
            remote
        }
    }

    fn add(&mut self, root: &Collection, item: &Item, writable: bool, kind: &str) -> Attempt<()> {
        if item.is_deleted() {
            return Ok(());
        }
        let bytes = content_of(item).ok_or(Failure::Other)?;
        let text = std::str::from_utf8(&bytes).map_err(|_| Failure::Other)?;
        if kind == KIND && text.starts_with(CHOICE) {
            // Keep at most two. A second choice makes the selection ambiguous.
            if self.choices.len() < 2 {
                self.choices.push((root.uid().to_owned(), item.clone()));
            }
            return Ok(());
        }
        self.has_items = true;
        let record = if kind == LABELS {
            let value: Value = serde_json::from_str(text).map_err(|_| Failure::Other)?;
            if value["version"] != 1 || !value["labels"].is_object() {
                return Err(Failure::Other);
            }
            value
        } else if let Some(record) = preferences::parse(text) {
            record
        } else {
            return Ok(());
        };
        let latest = self.target.as_ref().is_none_or(|(index, _, _)| {
            let before = &self.records[*index]["updatedAt"];
            if kind == LABELS {
                crate::labels::index::date(&record["updatedAt"])
                    > crate::labels::index::date(before)
            } else {
                record["updatedAt"].as_f64() > before.as_f64()
            }
        });
        if writable && latest {
            self.target = Some((self.records.len(), root.clone(), item.clone()));
        }
        self.records.push(record);
        Ok(())
    }
}

impl Open {
    pub(super) fn read_records(&self, kind: &str) -> Attempt<Remote> {
        let manager = self
            .account
            .collection_manager()
            .map_err(|e| self.failure(&e))?;
        let mut remote = Remote::default();
        let mut token: Option<String> = None;
        for _ in 0..MOST_COLLECTION_PAGES {
            let options = FetchOptions::new().stoken(token.as_deref());
            let page = manager
                .list(kind, Some(&options))
                .map_err(|e| self.failure(&e))?;
            self.admit(page.data())?;
            for root in page.data().iter().filter(|root| !root.is_deleted()) {
                if !matches!(root.verify(), Ok(true))
                    || root.collection_type().ok().as_deref() != Some(kind)
                {
                    return Err(Failure::Other);
                }
                if kind == LABELS {
                    // Label history spans private address books and calendars.
                    // Never pool it in a collection shared with another account.
                    let members = manager.member_manager(root).map_err(|e| self.failure(&e))?;
                    let options = FetchOptions::new().limit(2);
                    let page = members.list(Some(&options)).map_err(|e| self.failure(&e))?;
                    if !page.done()
                        || page.data().len() != 1
                        || page.data()[0].username() != self.kept.signed_in.borrow().username
                        || root.access_level() != CollectionAccessLevel::Admin
                    {
                        return Err(Failure::Other);
                    }
                }
                if kind == KIND {
                    remote.roots.insert(root.uid().to_owned(), root.clone());
                }
                remote.has_collection = true;
                let writable = root.access_level() != CollectionAccessLevel::ReadOnly;
                if writable && remote.writable.is_none() {
                    remote.writable = Some(root.clone());
                }
                let items = manager.item_manager(root).map_err(|e| self.failure(&e))?;
                let mut cursor: Option<String> = None;
                for page_number in 1.. {
                    let options = FetchOptions::new().stoken(cursor.as_deref());
                    let batch = items.list(Some(&options)).map_err(|e| self.failure(&e))?;
                    for item in batch.data() {
                        remote.add(root, item, writable, kind)?;
                    }
                    if batch.done() {
                        break;
                    }
                    let next = batch.stoken().map(str::to_owned);
                    if next.is_none() || next == cursor || page_number >= MOST_COLLECTION_PAGES {
                        return Err(Failure::Other);
                    }
                    cursor = next;
                }
            }
            if page.done() {
                if remote.has_items && remote.records.is_empty() {
                    return Err(Failure::Other);
                }
                return Ok(remote);
            }
            let next = page.stoken().map(str::to_owned);
            if next.is_none() || next == token {
                return Err(Failure::Other);
            }
            token = next;
        }
        Err(Failure::Other)
    }

    fn record_labels(&self, uses: &[(Kind, Vec<String>, i64)]) -> Attempt<(ListStatus, Index)> {
        let remote = self.read_records(LABELS)?;
        let mut index = remote.index();
        for (kind, labels, time) in uses {
            index.record(*kind, labels, *time);
        }
        let status = self.write_record(remote, LABELS, &index.document())?;
        Ok((status, index))
    }

    fn write_preferences(&self, local: &mut Local) -> Attempt<ListStatus> {
        let remote = self.read_records(KIND)?;
        let merged = remote.merge(local);
        let status = self.write_record(remote, KIND, &merged)?;
        if status == ListStatus::Done {
            local.record = merged;
        }
        Ok(status)
    }

    pub(super) fn create_record_root(&self, kind: &str) -> Attempt<ListOutcome> {
        let manager = self
            .account
            .collection_manager()
            .map_err(|e| self.failure(&e))?;
        let mut meta = ItemMetadata::new();
        meta.set_name(Some(if kind == LABELS {
            "Label Suggestions"
        } else {
            "Preferences"
        }));
        meta.set_mtime(Some(now()));
        let root = manager
            .create(kind, &meta, b"")
            .map_err(|e| self.failure(&e))?;
        self.admit(std::slice::from_ref(&root))?;
        self.outcome(&root, manager.transaction(&root, None))
    }

    fn write_record(&self, remote: Remote, kind: &str, merged: &Value) -> Attempt<ListStatus> {
        let manager = self
            .account
            .collection_manager()
            .map_err(|e| self.failure(&e))?;
        let (root, existing, document) = if let Some((index, root, item)) = remote.target {
            let document = if kind == LABELS {
                crate::labels::index::overlay(&remote.records[index], merged)
                    .ok_or(Failure::Other)?
            } else {
                preferences::overlay(&remote.records[index], merged)
            };
            if document == remote.records[index] {
                return Ok(ListStatus::Done);
            }
            (root, Some(item), document)
        } else {
            let root = match remote.writable {
                Some(root) => root,
                None if remote.has_collection => return Ok(ListStatus::Refused),
                None => {
                    let result = self.create_record_root(kind)?;
                    if result.status != ListStatus::Done {
                        return Ok(result.status);
                    }
                    // Fetch the server's revision for the root transaction dependency.
                    return Ok(ListStatus::Conflict);
                }
            };
            (root, None, merged.clone())
        };
        let bytes = serde_json::to_vec(&document).map_err(|_| Failure::Other)?;
        let items = manager.item_manager(&root).map_err(|e| self.failure(&e))?;
        let item = if let Some(mut item) = existing {
            item.set_content(&bytes).map_err(|_| Failure::Other)?;
            item
        } else {
            let mut meta = ItemMetadata::new();
            meta.set_mtime(Some(now()));
            items.create(&meta, &bytes).map_err(|_| Failure::Other)?
        };
        let dependency = root.item().map_err(|_| Failure::Other)?;
        let changes = std::iter::once(&item);
        let deps = std::iter::once(&dependency);
        let result = items.transaction_deps(changes, deps, None);
        Ok(self.outcome(&root, result)?.status)
    }
}

#[test]
fn the_first_sync_keeps_an_undated_web_choice_and_an_unrelated_local_edit() {
    let mut local = Local::read(None).unwrap();
    local.change("firstDayOfWeek", "sunday".into()).unwrap();
    let mut record = preferences::merge(&[]);
    record["fields"]["timeFormat"]["value"] = Value::from("24h");
    let remote = Remote {
        has_collection: true,
        has_items: true,
        records: vec![record],
        ..Remote::default()
    };
    let merged = remote.merge(&local);
    assert_eq!(merged["fields"]["timeFormat"]["value"], "24h");
    assert_eq!(merged["fields"]["firstDayOfWeek"]["value"], "sunday");
}

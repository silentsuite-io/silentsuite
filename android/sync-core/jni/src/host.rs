// SPDX-License-Identifier: GPL-3.0-only

//! Lets the caller's sync thread host `runner::sync` for one collection. The runner lives on its
//! own thread and asks for one step at a time, so provider work, leases, interrupts and
//! exceptions all stay on the caller's thread. Only integers cross the boundary: the
//! caller numbers each UID, revision and cursor, and the core compares the numbers.
//! Rows, SDK items and claimed uploads stay with the caller, who names each by a slot.
//! The command and reply values mirror RustSync.kt.

use silentsuite_sync_core::runner::{self, Outcome, Page, Plan, Report, Session, Source, Target};
use silentsuite_sync_core::{restore, upload, Action, Applied, Destination, Item, Local};
use std::collections::{HashMap, HashSet};
use std::rc::Rc;
use std::sync::atomic::{AtomicI64, Ordering};
use std::sync::mpsc::{channel, Receiver, Sender, TryRecvError};
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};
use std::time::{Duration, Instant};

// Commands are `argument << CODE_BITS | code`, plus CHECK_FIRST. Every command wakes the other
// thread, which costs a phone about 2 ms, so the listing sends one command for most items.
const CODE_BITS: u32 = 8;
const CODE: i64 = CHECK_FIRST - 1;
/// The caller must check that its run may go on before it does the command.
const CHECK_FIRST: i64 = 1 << 7;
/// Two arguments travel as `first << PAIR_BITS | second`.
const PAIR_BITS: u32 = 27;

const FETCH: i64 = 2;
const LOCAL: i64 = 3;
const APPLY: i64 = 4;
const KEEP_EDIT: i64 = 5;
const MARK_FAILED: i64 = 6;
const SAVE_CURSOR: i64 = 7;
const POST_PROCESS: i64 = 8;
const COMPLETE: i64 = 9;
const CLEAR_FAILED: i64 = 10;
const DONE: i64 = 11;
// Both local phases. Row slots stay valid until the next PREPARE_LOCAL.
const PREPARE_LOCAL: i64 = 12;
const DELETED: i64 = 13;
const DIRTY: i64 = 14;
const CACHED: i64 = 15;
const DELETE_LOCAL: i64 = 16;
// Uploads.
const PREPARE_DIRTY: i64 = 17;
const PENDING_CREATE: i64 = 18;
const CREATE: i64 = 19;
const SAVE_PENDING: i64 = 20;
const BIND: i64 = 21;
const CAPTURE: i64 = 22;
const TOMBSTONE: i64 = 23;
const ADD_TO_BATCH: i64 = 24;
const BATCH: i64 = 25;
const PERSIST: i64 = 26;
const REMOVE_PENDING: i64 = 27;
const ACKNOWLEDGE: i64 = 28;
const IS_PENDING: i64 = 29;
const AFTER_UPLOAD: i64 = 30;
// Read-only collections.
const HAS_UUID: i64 = 31;
const RESET_DELETED: i64 = 32;
const RESTORE: i64 = 33;
const CLEAR_DIRTY: i64 = 34;
const DISCARDED: i64 = 35;
const RESTORED: i64 = 36;
/// How long the caller's thread waits for the next command before it sleeps.
const AWAKE: Duration = Duration::from_millis(5);
/// The run ended without an outcome. Never a result to act on.
const BROKEN: i64 = -1;

// DONE carries `count << KIND_BITS | kind`.
const KIND_BITS: u32 = 3;
const COMPLETED: i64 = 0;
const SKIPPED: i64 = 1;
const STALLED: i64 = 2;
const UNRESOLVED: i64 = 3;
const UNAVAILABLE: i64 = 4;

// Replies. FETCH answers `cursor << 1 | done`, with cursor 0 for none. LOCAL answers
// `revision << 1 | pending`. The revision is only given for a contact with a pending change.
const APPLY_INVALID: i64 = 1;
const YES: i64 = 1;

enum Failure {
    /// The caller closed the run or broke the protocol.
    Stopped,
    /// A discarded change has no server copy to restore.
    Unavailable,
}

// Row flags.
const DELETED_ITEM: i32 = 1;
const GROUP: i32 = 1;
/// A listed contact or group that had a local change when its page arrived.
const PENDING_ITEM: i32 = 2;

/// A listed item: UID, revision and flags. For a local row: slot, file name (0 for none) and
/// whether it is a contact group.
struct Row {
    uid: String,
    etag: String,
    flags: i32,
}

struct Answer {
    value: i64,
    rows: Vec<Row>,
}

struct Rows {
    rows: Vec<Row>,
    /// First row with this UID and revision. A repeat of both is the same item.
    index: HashMap<(String, String), i64>,
    cursor: Option<String>,
    done: bool,
}

impl Page for Rows {
    fn items(&self) -> Vec<Item<'_>> {
        self.rows
            .iter()
            .map(|row| Item {
                uid: &row.uid,
                etag: &row.etag,
                deleted: row.flags & DELETED_ITEM != 0,
            })
            .collect()
    }

    fn cursor(&self) -> Option<&str> {
        self.cursor.as_deref()
    }

    fn done(&self) -> bool {
        self.done
    }
}

struct LocalRow {
    slot: i64,
    file_name: Option<String>,
    group: bool,
}

/// An SDK item the caller holds.
struct Stored {
    slot: i64,
    uid: String,
    etag: String,
    deleted: bool,
}

impl upload::Revision for Stored {
    fn uid(&self) -> &str {
        &self.uid
    }

    fn etag(&self) -> &str {
        &self.etag
    }
}

fn number(id: &str) -> i64 {
    id.parse().expect("an ID the caller numbered")
}

fn optional(id: i64) -> Option<String> {
    (id != 0).then(|| id.to_string())
}

fn pair(first: i64, second: i64) -> i64 {
    first << PAIR_BITS | second
}

struct Host {
    commands: Sender<i64>,
    answers: Receiver<Answer>,
    page: Option<Rc<Rows>>,
    /// What this run uploaded, for the listing after it.
    uploads: Option<upload::UploadRun<Host>>,
    contacts: bool,
    /// Whether the rules for this run depend on the local change of a listed item.
    asks_local: bool,
    blocked: HashSet<String>,
    /// CHECK_FIRST for the next command, or 0.
    check: i64,
}

impl Host {
    fn send(&mut self, code: i64, argument: i64) -> Result<(), Failure> {
        let check = std::mem::take(&mut self.check);
        self.commands
            .send(argument << CODE_BITS | check | code)
            .map_err(|_| Failure::Stopped)
    }

    fn ask(&mut self, code: i64, argument: i64) -> Result<Answer, Failure> {
        self.send(code, argument)?;
        self.answers.recv().map_err(|_| Failure::Stopped)
    }

    fn tell(&mut self, code: i64, argument: i64) -> Result<(), Failure> {
        self.ask(code, argument).map(|_| ())
    }

    fn flag(&mut self, code: i64, argument: i64) -> Result<bool, Failure> {
        Ok(self.ask(code, argument)?.value == YES)
    }

    fn local_rows(&mut self, code: i64, argument: i64) -> Result<Vec<LocalRow>, Failure> {
        let rows = self.ask(code, argument)?.rows;
        Ok(rows
            .into_iter()
            .map(|row| LocalRow {
                slot: number(&row.uid),
                file_name: optional(number(&row.etag)),
                group: row.flags & GROUP != 0,
            })
            .collect())
    }

    /// The reply names the item's slot and describes it in one row. No row means a genuine miss.
    fn stored(&mut self, code: i64, argument: i64) -> Result<Option<Stored>, Failure> {
        let answer = self.ask(code, argument)?;
        Ok(answer.rows.into_iter().next().map(|row| Stored {
            slot: answer.value,
            uid: row.uid,
            etag: row.etag,
            deleted: row.flags & DELETED_ITEM != 0,
        }))
    }

    /// Looking up a contact costs a phone about 30 ms, and a new address book is always listed from
    /// the start. So the caller marks the changed ones on each page. The contacts sync checks
    /// again when it writes and keeps an edit made since. It does not for a deletion or a failed
    /// item, so those are always asked about.
    fn needs_local(&self, item: &Item<'_>) -> bool {
        let page = self.page.as_ref().expect("a fetched page");
        let flags = page.rows[self.row(item) as usize].flags;
        self.asks_local
            && (!self.contacts
                || flags & PENDING_ITEM != 0
                || item.deleted
                || self.blocked.contains(item.uid))
    }

    fn row(&self, item: &Item<'_>) -> i64 {
        let page = self.page.as_ref().expect("a fetched page");
        page.index[&(item.uid.to_owned(), item.etag.to_owned())]
    }
}

impl Destination for Host {
    type Error = Failure;

    fn check_run(&mut self) -> Result<(), Failure> {
        self.check = CHECK_FIRST;
        Ok(())
    }

    fn local<'a>(&'a mut self, item: &'a Item<'_>) -> Result<Local<'a>, Failure> {
        let uploads = self.uploads.take();
        let echo = match &uploads {
            Some(run) => run.pending_etag(self, item.uid, item.etag),
            None => Ok(None),
        };
        self.uploads = uploads;
        let pending_upload_etag = echo?;
        let local = if self.needs_local(item) {
            self.ask(LOCAL, self.row(item))?.value
        } else {
            0
        };
        let revision = optional(local >> 1);
        Ok(Local {
            pending_upload_etag,
            pending: local & YES != 0,
            contact_etag: (revision.as_deref() == Some(item.etag)).then_some(item.etag),
        })
    }

    fn apply(&mut self, item: &Item<'_>, action: Action) -> Result<Applied<Failure>, Failure> {
        // The provider still makes its own reuse checks, so may_reuse is not sent.
        let code = match action {
            Action::Apply { .. } => APPLY,
            Action::KeepEdit => KEEP_EDIT,
        };
        Ok(match self.ask(code, self.row(item))?.value {
            APPLY_INVALID => Applied::Invalid(Failure::Stopped),
            _ => Applied::Persisted,
        })
    }

    fn mark_failure(&mut self, uid: &str) -> Result<(), Failure> {
        self.tell(MARK_FAILED, number(uid))
    }

    fn save_cursor(&mut self, cursor: &str) -> Result<(), Failure> {
        self.tell(SAVE_CURSOR, number(cursor))
    }

    fn post_process(&mut self) -> Result<(), Failure> {
        self.tell(POST_PROCESS, 0)
    }

    fn complete(&mut self, cursor: Option<&str>) -> Result<(), Failure> {
        self.tell(COMPLETE, cursor.map_or(0, number))
    }

    fn clear_failure(&mut self, uid: &str) -> Result<(), Failure> {
        self.tell(CLEAR_FAILED, number(uid))
    }
}

impl Source for Host {
    type Page = Rows;

    fn fetch(&mut self, cursor: Option<&str>) -> Result<Rc<Rows>, Failure> {
        let answer = self.ask(FETCH, cursor.map_or(0, number))?;
        let mut index = HashMap::new();
        for (position, row) in (0..).zip(&answer.rows) {
            index
                .entry((row.uid.clone(), row.etag.clone()))
                .or_insert(position);
        }
        let page = Rc::new(Rows {
            rows: answer.rows,
            index,
            cursor: optional(answer.value >> 1),
            done: answer.value & 1 != 0,
        });
        self.page = Some(Rc::clone(&page));
        Ok(page)
    }
}

impl upload::Adapter for Host {
    type Error = Failure;
    type Row = LocalRow;
    type Item = Stored;
    type Snapshot = i64;

    fn check_run(&mut self) -> Result<(), Failure> {
        self.check = CHECK_FIRST;
        Ok(())
    }

    fn prepare_local(&mut self) -> Result<(), Failure> {
        self.tell(PREPARE_LOCAL, 0)
    }

    fn deleted(&mut self) -> Result<Vec<LocalRow>, Failure> {
        self.local_rows(DELETED, 0)
    }

    fn dirty(&mut self, limit: usize) -> Result<Vec<LocalRow>, Failure> {
        self.local_rows(DIRTY, limit as i64)
    }

    fn prepare_dirty(&mut self, row: &mut LocalRow) -> Result<(), Failure> {
        self.tell(PREPARE_DIRTY, row.slot)
    }

    fn file_name(row: &LocalRow) -> Option<&str> {
        row.file_name.as_deref()
    }

    fn cached(&mut self, uid: &str) -> Result<Option<Stored>, Failure> {
        self.stored(CACHED, number(uid))
    }

    fn pending_create(&mut self, uid: &str) -> Result<Option<Stored>, Failure> {
        self.stored(PENDING_CREATE, number(uid))
    }

    fn create(&mut self, row: &LocalRow) -> Result<Stored, Failure> {
        self.stored(CREATE, row.slot)?.ok_or(Failure::Stopped)
    }

    fn save_pending(&mut self, item: &Stored) -> Result<(), Failure> {
        self.tell(SAVE_PENDING, item.slot)
    }

    fn bind(&mut self, row: &mut LocalRow, item: &Stored) -> Result<(), Failure> {
        self.tell(BIND, pair(row.slot, item.slot))?;
        row.file_name = Some(item.uid.clone());
        Ok(())
    }

    fn capture(&mut self, row: &LocalRow, item: &mut Stored) -> Result<Option<i64>, Failure> {
        let snapshot = self.ask(CAPTURE, pair(row.slot, item.slot))?.value;
        Ok((snapshot != 0).then_some(snapshot))
    }

    fn tombstone(&mut self, row: &LocalRow, item: &mut Stored) -> Result<(), Failure> {
        self.tell(TOMBSTONE, pair(row.slot, item.slot))
    }

    /// The reply lists the accepted items in the order they were added.
    fn batch(&mut self, chunk: &mut [upload::Push<Host>]) -> Result<(), Failure> {
        for push in chunk.iter() {
            self.tell(ADD_TO_BATCH, push.item.slot)?;
        }
        let accepted = self.ask(BATCH, 0)?.rows;
        if accepted.len() != chunk.len() {
            return Err(Failure::Stopped);
        }
        for (push, row) in chunk.iter_mut().zip(accepted) {
            if push.item.uid != row.uid {
                return Err(Failure::Stopped);
            }
            push.item.etag = row.etag;
        }
        Ok(())
    }

    fn persist(&mut self, item: &Stored) -> Result<(), Failure> {
        self.tell(PERSIST, item.slot)
    }

    fn remove_pending(&mut self, uid: &str) -> Result<(), Failure> {
        self.tell(REMOVE_PENDING, number(uid))
    }

    fn delete_local(&mut self, row: LocalRow) -> Result<(), Failure> {
        self.tell(DELETE_LOCAL, row.slot)
    }

    fn acknowledge(&mut self, snapshot: &i64, etag: &str) -> Result<bool, Failure> {
        self.flag(ACKNOWLEDGE, pair(*snapshot, number(etag)))
    }

    fn is_pending(&mut self, snapshot: &i64) -> Result<bool, Failure> {
        self.flag(IS_PENDING, *snapshot)
    }
}

impl restore::Adapter for Host {
    type Error = Failure;
    type Row = LocalRow;
    type Content = i64;

    fn check_run(&mut self) -> Result<(), Failure> {
        self.check = CHECK_FIRST;
        Ok(())
    }

    fn prepare(&mut self) -> Result<(), Failure> {
        self.tell(PREPARE_LOCAL, 0)
    }

    fn deleted(&mut self) -> Result<Vec<LocalRow>, Failure> {
        self.local_rows(DELETED, 0)
    }

    fn dirty(&mut self, limit: usize) -> Result<Vec<LocalRow>, Failure> {
        self.local_rows(DIRTY, limit as i64)
    }

    fn file_name(row: &LocalRow) -> Option<&str> {
        row.file_name.as_deref()
    }

    fn has_uuid(&mut self, row: &LocalRow) -> Result<bool, Failure> {
        self.flag(HAS_UUID, row.slot)
    }

    fn is_group(row: &LocalRow) -> bool {
        row.group
    }

    fn reset_deleted(&mut self, row: &LocalRow) -> Result<(), Failure> {
        self.tell(RESET_DELETED, row.slot)
    }

    fn delete_local(&mut self, row: LocalRow) -> Result<(), Failure> {
        self.tell(DELETE_LOCAL, row.slot)
    }

    fn cached(&mut self, uid: &str) -> Result<Option<restore::Cached<i64>>, Failure> {
        let item = self.stored(CACHED, number(uid))?;
        Ok(item.map(|item| restore::Cached {
            etag: item.etag,
            deleted: item.deleted,
            content: item.slot,
        }))
    }

    fn apply(&mut self, row: &mut LocalRow, remote: &restore::Cached<i64>) -> Result<(), Failure> {
        self.tell(RESTORE, pair(row.slot, remote.content))
    }

    fn clear_dirty(&mut self, row: &LocalRow, etag: Option<&str>) -> Result<(), Failure> {
        self.tell(CLEAR_DIRTY, pair(row.slot, etag.map_or(0, number)))
    }

    fn finish(&mut self) -> Result<(), Failure> {
        if self.contacts {
            self.tell(RESTORED, 0)?;
        }
        Ok(())
    }

    fn unavailable(_: restore::Unavailable) -> Failure {
        Failure::Unavailable
    }
}

impl Session for Host {
    type Upload = Host;
    type Restore = Host;

    fn uploader(&mut self) -> &mut Host {
        self
    }

    fn restorer(&mut self) -> &mut Host {
        self
    }

    fn after_upload(&mut self, accepted: upload::UploadRun<Host>) -> Result<(), Failure> {
        self.uploads = Some(accepted);
        self.tell(AFTER_UPLOAD, 0)
    }
}

fn host(plan: Plan, commands: Sender<i64>, answers: Receiver<Answer>) {
    let contacts = matches!(plan.target, Target::AddressBook);
    let mut host = Host {
        commands,
        answers,
        page: None,
        uploads: None,
        contacts,
        blocked: plan.blocked.clone(),
        asks_local: plan.rebuild || !plan.blocked.is_empty() || (contacts && plan.writable),
        check: 0,
    };
    let (kind, count) = match runner::sync(plan, &mut host) {
        Ok(Report { outcome, discarded }) => {
            if discarded > 0 && host.tell(DISCARDED, discarded as i64).is_err() {
                return;
            }
            match outcome {
                Outcome::Complete => (COMPLETED, 0),
                Outcome::Skipped => (SKIPPED, 0),
                Outcome::Stalled => (STALLED, 0),
                Outcome::Unresolved(count) => (UNRESOLVED, count as i64),
            }
        }
        Err(Failure::Unavailable) => (UNAVAILABLE, 0),
        Err(Failure::Stopped) => return,
    };
    let _ = host.send(DONE, count << KIND_BITS | kind);
}

enum State {
    /// Collecting the failed UIDs before the first step.
    New(Plan),
    Running(Sender<Answer>, Receiver<i64>),
    Ended,
}

pub struct Run {
    state: State,
    rows: Vec<Row>,
}

/// The runner needs microseconds for its next command. A phone runs a thread slower for a while
/// after it slept, which costs far more, so stay awake for the usual case.
fn wait(commands: &Receiver<i64>) -> i64 {
    let until = Instant::now() + AWAKE;
    loop {
        match commands.try_recv() {
            Ok(command) => return command,
            Err(TryRecvError::Disconnected) => return BROKEN,
            Err(TryRecvError::Empty) if Instant::now() < until => std::hint::spin_loop(),
            Err(TryRecvError::Empty) => return commands.recv().unwrap_or(BROKEN),
        }
    }
}

impl Run {
    fn next(&mut self, value: i64) -> i64 {
        self.state = match std::mem::replace(&mut self.state, State::Ended) {
            State::New(plan) => {
                let (answer, answers) = channel();
                let (command, commands) = channel();
                std::thread::spawn(move || host(plan, command, answers));
                State::Running(answer, commands)
            }
            State::Running(answer, commands) => {
                let rows = std::mem::take(&mut self.rows);
                if answer.send(Answer { value, rows }).is_err() {
                    return BROKEN;
                }
                State::Running(answer, commands)
            }
            State::Ended => return BROKEN,
        };
        let State::Running(_, commands) = &self.state else {
            return BROKEN;
        };
        let command = wait(commands);
        if command == BROKEN || command & CODE == DONE {
            self.state = State::Ended;
        }
        command
    }
}

static NEXT: AtomicI64 = AtomicI64::new(1);
static RUNS: Mutex<Option<HashMap<i64, Arc<Mutex<Run>>>>> = Mutex::new(None);

fn locked<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(PoisonError::into_inner)
}

fn find(handle: i64) -> Option<Arc<Mutex<Run>>> {
    locked(&RUNS).as_ref()?.get(&handle).cloned()
}

/// A collection whose local changes are discarded, such as the active Birthdays calendar, is not
/// writable.
pub fn start(target: Target, writable: bool, shared: i64, remote: i64, rebuild: bool) -> i64 {
    let run = Run {
        state: State::New(Plan {
            target,
            writable,
            shared_token: optional(shared),
            remote_ctag: optional(remote),
            rebuild,
            blocked: HashSet::new(),
        }),
        rows: Vec::new(),
    };
    let handle = NEXT.fetch_add(1, Ordering::Relaxed);
    locked(&RUNS)
        .get_or_insert_with(HashMap::new)
        .insert(handle, Arc::new(Mutex::new(run)));
    handle
}

/// Name an item whose last download failed. Only before the first step.
pub fn block(handle: i64, uid: i64) {
    let Some(run) = find(handle) else { return };
    let mut run = locked(&run);
    if let State::New(plan) = &mut run.state {
        plan.blocked.insert(uid.to_string());
    }
}

/// Add one row to the next reply, in order.
pub fn row(handle: i64, uid: i64, etag: i64, flags: i32) {
    if let Some(run) = find(handle) {
        locked(&run).rows.push(Row {
            uid: uid.to_string(),
            etag: etag.to_string(),
            flags,
        });
    }
}

/// Answer the previous command and wait for the next one. The first answer is ignored.
pub fn next(handle: i64, answer: i64) -> i64 {
    // The registry lock is not held here, so parallel collections do not wait for each other.
    find(handle).map_or(BROKEN, |run| locked(&run).next(answer))
}

/// Ends the run at its current step, if it is still going. Needed after every run.
pub fn close(handle: i64) {
    if let Some(runs) = locked(&RUNS).as_mut() {
        runs.remove(&handle);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn row(handle: i64, uid: i64, etag: i64, deleted: bool) {
        super::row(handle, uid, etag, i32::from(deleted));
    }

    fn advance(handle: i64, answer: i64) -> (i64, i64) {
        let command = next(handle, answer);
        (command & CODE, command >> CODE_BITS)
    }

    /// Runs the local phase of a writable calendar without changes and returns the step after it.
    fn listing(handle: i64) -> (i64, i64) {
        assert_eq!(advance(handle, 0), (PREPARE_LOCAL, 0));
        assert_eq!(advance(handle, 0), (DELETED, 0));
        assert_eq!(advance(handle, 0).0, DIRTY);
        assert_eq!(advance(handle, 0), (AFTER_UPLOAD, 0));
        advance(handle, 0)
    }

    #[test]
    fn one_page_applies_every_row_then_certifies() {
        let run = start(Target::Calendar, true, 7, 9, false);
        assert_eq!(listing(run), (FETCH, 7));
        row(run, 21, 31, false);
        row(run, 22, 32, true);
        assert_eq!(advance(run, 9 << 1 | 1), (APPLY, 0));
        assert_eq!(advance(run, 0), (APPLY, 1));
        assert_eq!(advance(run, 0), (SAVE_CURSOR, 9));
        assert_eq!(advance(run, 0), (POST_PROCESS, 0));
        assert_eq!(advance(run, 0), (COMPLETE, 9));
        assert_eq!(advance(run, 0), (DONE, COMPLETED));
        assert_eq!(next(run, 0), BROKEN);
        close(run);
    }

    #[test]
    fn a_new_row_and_a_deletion_travel_in_one_confirmed_batch() {
        let run = start(Target::Calendar, true, 9, 9, false);
        assert_eq!(advance(run, 0), (PREPARE_LOCAL, 0));
        assert_eq!(advance(run, 0), (DELETED, 0));
        row(run, 1, 21, false);
        assert_eq!(advance(run, 0), (DIRTY, 30));
        row(run, 2, 0, false);
        assert_eq!(advance(run, 0), (CACHED, 21));
        row(run, 21, 31, false);
        assert_eq!(advance(run, 1), (TOMBSTONE, pair(1, 1)));
        assert_eq!(advance(run, 0), (PREPARE_DIRTY, 2));
        assert_eq!(advance(run, 0), (CREATE, 2));
        row(run, 22, 0, false);
        assert_eq!(advance(run, 2), (SAVE_PENDING, 2));
        assert_eq!(advance(run, 0), (BIND, pair(2, 2)));
        assert_eq!(advance(run, 0), (CAPTURE, pair(2, 2)));
        assert_eq!(advance(run, 5), (ADD_TO_BATCH, 1));
        assert_eq!(advance(run, 0), (ADD_TO_BATCH, 2));
        assert_eq!(advance(run, 0), (BATCH, 0));
        row(run, 21, 41, true);
        row(run, 22, 42, false);
        assert_eq!(advance(run, 0), (PERSIST, 1));
        assert_eq!(advance(run, 0), (REMOVE_PENDING, 21));
        assert_eq!(advance(run, 0), (PERSIST, 2));
        assert_eq!(advance(run, 0), (REMOVE_PENDING, 22));
        assert_eq!(advance(run, 0), (DELETE_LOCAL, 1));
        assert_eq!(advance(run, 0), (ACKNOWLEDGE, pair(5, 42)));
        assert_eq!(advance(run, YES), (AFTER_UPLOAD, 0));
        assert_eq!(advance(run, 0), (POST_PROCESS, 0));
        assert_eq!(advance(run, 0), (DONE, SKIPPED));
        close(run);
    }

    #[test]
    fn the_echo_of_an_upload_never_replaces_a_newer_edit() {
        let run = start(Target::Calendar, true, 7, 9, false);
        assert_eq!(advance(run, 0), (PREPARE_LOCAL, 0));
        assert_eq!(advance(run, 0), (DELETED, 0));
        assert_eq!(advance(run, 0), (DIRTY, 30));
        row(run, 1, 21, false);
        assert_eq!(advance(run, 0), (PREPARE_DIRTY, 1));
        assert_eq!(advance(run, 0), (CACHED, 21));
        assert_eq!(advance(run, 0), (PENDING_CREATE, 21));
        row(run, 21, 0, false);
        assert_eq!(advance(run, 1), (CAPTURE, pair(1, 1)));
        assert_eq!(advance(run, 5), (ADD_TO_BATCH, 1));
        assert_eq!(advance(run, 0), (BATCH, 0));
        row(run, 21, 41, false);
        assert_eq!(advance(run, 0), (PERSIST, 1));
        assert_eq!(advance(run, 0), (REMOVE_PENDING, 21));
        assert_eq!(advance(run, 0), (ACKNOWLEDGE, pair(5, 41)));
        assert_eq!(advance(run, 0), (AFTER_UPLOAD, 0));
        assert_eq!(advance(run, 0), (FETCH, 7));
        row(run, 21, 41, false);
        row(run, 21, 43, false);
        assert_eq!(advance(run, 9 << 1 | 1), (IS_PENDING, 5));
        // The echo is skipped. A later revision from another device still applies.
        assert_eq!(advance(run, YES), (APPLY, 1));
        close(run);
    }

    #[test]
    fn a_batch_answer_for_another_item_ends_without_an_outcome() {
        for answered in [vec![], vec![22], vec![21, 22]] {
            let run = start(Target::Calendar, true, 9, 9, false);
            assert_eq!(advance(run, 0), (PREPARE_LOCAL, 0));
            assert_eq!(advance(run, 0), (DELETED, 0));
            row(run, 1, 21, false);
            assert_eq!(advance(run, 0), (DIRTY, 30));
            assert_eq!(advance(run, 0), (CACHED, 21));
            row(run, 21, 31, false);
            assert_eq!(advance(run, 1), (TOMBSTONE, pair(1, 1)));
            assert_eq!(advance(run, 0), (ADD_TO_BATCH, 1));
            assert_eq!(advance(run, 0), (BATCH, 0));
            for uid in answered {
                row(run, uid, 41, true);
            }
            assert_eq!(next(run, 0), BROKEN);
            close(run);
        }
    }

    #[test]
    fn a_read_only_calendar_gets_the_server_copy_back() {
        let run = start(Target::Calendar, false, 9, 9, false);
        assert_eq!(advance(run, 0), (PREPARE_LOCAL, 0));
        assert_eq!(advance(run, 0), (DELETED, 0));
        row(run, 1, 21, false);
        assert_eq!(advance(run, 0), (RESET_DELETED, 1));
        assert_eq!(advance(run, 0), (DIRTY, 30));
        row(run, 2, 22, false);
        row(run, 3, 0, false);
        assert_eq!(advance(run, 0), (HAS_UUID, 2));
        assert_eq!(advance(run, YES), (CACHED, 22));
        row(run, 22, 32, false);
        assert_eq!(advance(run, 1), (RESTORE, pair(2, 1)));
        assert_eq!(advance(run, 0), (CLEAR_DIRTY, pair(2, 32)));
        assert_eq!(advance(run, 0), (HAS_UUID, 3));
        assert_eq!(advance(run, 0), (DELETE_LOCAL, 3));
        assert_eq!(advance(run, 0), (POST_PROCESS, 0));
        assert_eq!(advance(run, 0), (DISCARDED, 3));
        assert_eq!(advance(run, 0), (DONE, SKIPPED));
        close(run);
    }

    #[test]
    fn a_discarded_change_without_a_server_copy_is_reported() {
        // No file name, no cached copy, and a cached deletion.
        for (file, cached) in [(0, false), (22, false), (22, true)] {
            let run = start(Target::Calendar, false, 9, 9, false);
            assert_eq!(advance(run, 0), (PREPARE_LOCAL, 0));
            assert_eq!(advance(run, 0), (DELETED, 0));
            assert_eq!(advance(run, 0), (DIRTY, 30));
            row(run, 2, file, false);
            assert_eq!(advance(run, 0), (HAS_UUID, 2));
            let mut step = advance(run, YES);
            if file != 0 {
                assert_eq!(step, (CACHED, 22));
                if cached {
                    row(run, 22, 32, true);
                }
                step = advance(run, 1);
            }
            assert_eq!(step, (DONE, UNAVAILABLE));
            close(run);
        }
    }

    #[test]
    fn repeated_uid_on_one_page_reaches_each_revision() {
        let run = start(Target::Calendar, true, 0, 9, false);
        assert_eq!(listing(run), (FETCH, 0));
        row(run, 21, 31, false);
        row(run, 21, 33, false);
        assert_eq!(advance(run, 9 << 1 | 1), (APPLY, 0));
        assert_eq!(advance(run, 0), (APPLY, 1));
        close(run);
    }

    #[test]
    fn invalid_item_is_marked_and_reported_without_certifying() {
        let run = start(Target::Calendar, true, 7, 9, false);
        assert_eq!(listing(run), (FETCH, 7));
        row(run, 21, 31, false);
        assert_eq!(advance(run, 9 << 1 | 1), (APPLY, 0));
        assert_eq!(advance(run, APPLY_INVALID), (MARK_FAILED, 21));
        assert_eq!(advance(run, 0), (DONE, 1 << KIND_BITS | UNRESOLVED));
        close(run);
    }

    #[test]
    fn failed_item_with_a_pending_edit_is_left_alone_on_replay() {
        let run = start(Target::Calendar, true, 9, 9, false);
        block(run, 21);
        assert_eq!(listing(run), (FETCH, 0));
        row(run, 21, 31, false);
        row(run, 22, 32, false);
        assert_eq!(advance(run, 9 << 1 | 1), (LOCAL, 0));
        assert_eq!(advance(run, YES), (LOCAL, 1));
        assert_eq!(advance(run, YES), (KEEP_EDIT, 1));
        assert_eq!(advance(run, 0), (DONE, 1 << KIND_BITS | UNRESOLVED));
        close(run);
    }

    #[test]
    fn a_task_edited_during_a_listing_from_the_start_is_kept() {
        let run = start(Target::Tasks, true, 9, 9, true);
        assert_eq!(listing(run), (FETCH, 0));
        row(run, 21, 31, false);
        row(run, 22, 32, true);
        row(run, 23, 33, false);
        assert_eq!(advance(run, 9 << 1 | 1), (LOCAL, 0));
        assert_eq!(advance(run, YES), (KEEP_EDIT, 0));
        // The deletion of an edited task is neither applied nor cached.
        assert_eq!(advance(run, 0), (LOCAL, 1));
        assert_eq!(advance(run, YES), (LOCAL, 2));
        assert_eq!(advance(run, 0), (APPLY, 2));
        assert_eq!(advance(run, 0), (SAVE_CURSOR, 9));
        assert_eq!(advance(run, 0), (POST_PROCESS, 0));
        assert_eq!(advance(run, 0), (COMPLETE, 9));
        assert_eq!(advance(run, 0), (DONE, COMPLETED));
        close(run);
    }

    #[test]
    fn a_contact_edited_at_the_listed_revision_is_kept_without_a_replay() {
        let run = start(Target::AddressBook, true, 7, 9, false);
        assert_eq!(listing(run), (FETCH, 7));
        super::row(run, 21, 31, PENDING_ITEM);
        super::row(run, 22, 32, PENDING_ITEM);
        super::row(run, 23, 33, PENDING_ITEM | DELETED_ITEM);
        super::row(run, 24, 34, PENDING_ITEM);
        assert_eq!(advance(run, 9 << 1 | 1), (LOCAL, 0));
        assert_eq!(advance(run, 31 << 1 | YES), (KEEP_EDIT, 0));
        // A newer server revision wins, and so does a deletion.
        assert_eq!(advance(run, 0), (LOCAL, 1));
        assert_eq!(advance(run, 30 << 1 | YES), (APPLY, 1));
        assert_eq!(advance(run, 0), (LOCAL, 2));
        assert_eq!(advance(run, 33 << 1 | YES), (APPLY, 2));
        // A group has no revision to compare.
        assert_eq!(advance(run, 0), (LOCAL, 3));
        assert_eq!(advance(run, YES), (APPLY, 3));
        assert_eq!(advance(run, 0), (SAVE_CURSOR, 9));
        close(run);
    }

    #[test]
    fn a_kept_contact_the_caller_cannot_read_is_marked() {
        let run = start(Target::AddressBook, true, 9, 9, true);
        assert_eq!(listing(run), (FETCH, 0));
        super::row(run, 21, 31, PENDING_ITEM);
        assert_eq!(advance(run, 9 << 1 | 1), (LOCAL, 0));
        assert_eq!(advance(run, YES), (KEEP_EDIT, 0));
        assert_eq!(advance(run, APPLY_INVALID), (MARK_FAILED, 21));
        assert_eq!(advance(run, 0), (DONE, 1 << KIND_BITS | UNRESOLVED));
        close(run);
    }

    #[test]
    fn an_unchanged_contact_is_asked_about_only_if_it_failed_or_is_deleted() {
        let run = start(Target::AddressBook, true, 9, 9, true);
        block(run, 21);
        assert_eq!(listing(run), (FETCH, 0));
        row(run, 21, 31, false);
        row(run, 22, 32, false);
        row(run, 23, 33, true);
        // Edited since the page arrived, so neither the edit nor the cached copy is touched.
        assert_eq!(advance(run, 9 << 1 | 1), (LOCAL, 0));
        assert_eq!(advance(run, YES), (APPLY, 1));
        assert_eq!(advance(run, 0), (LOCAL, 2));
        assert_eq!(advance(run, YES), (DONE, 1 << KIND_BITS | UNRESOLVED));
        close(run);
    }

    #[test]
    fn a_read_only_group_is_only_marked_clean() {
        let run = start(Target::AddressBook, false, 7, 9, false);
        assert_eq!(advance(run, 0), (PREPARE_LOCAL, 0));
        assert_eq!(advance(run, 0), (DELETED, 0));
        assert_eq!(advance(run, 0), (DIRTY, 30));
        row(run, 1, 21, false);
        row(run, 2, 22, true);
        assert_eq!(advance(run, 0), (HAS_UUID, 1));
        assert_eq!(advance(run, YES), (CACHED, 21));
        row(run, 21, 31, false);
        assert_eq!(advance(run, 1), (RESTORE, pair(1, 1)));
        assert_eq!(advance(run, 0), (CLEAR_DIRTY, pair(1, 31)));
        assert_eq!(advance(run, 0), (HAS_UUID, 2));
        assert_eq!(advance(run, YES), (CLEAR_DIRTY, pair(2, 0)));
        assert_eq!(advance(run, 0), (RESTORED, 0));
        assert_eq!(advance(run, 0), (FETCH, 7));
        row(run, 21, 31, false);
        assert_eq!(advance(run, 9 << 1 | 1), (APPLY, 0));
        close(run);
    }

    #[test]
    fn unchanged_token_never_fetches() {
        let run = start(Target::Calendar, true, 9, 9, false);
        assert_eq!(listing(run), (POST_PROCESS, 0));
        assert_eq!(advance(run, 0), (DONE, SKIPPED));
        close(run);
    }

    #[test]
    fn the_run_check_travels_with_the_command_it_guards() {
        let run = start(Target::Calendar, true, 7, 9, false);
        assert_eq!(listing(run), (FETCH, 7));
        row(run, 21, 31, false);
        assert_eq!(next(run, 9 << 1 | 1), CHECK_FIRST | APPLY);
        // Marking the item as failed needs a check of its own.
        assert_eq!(next(run, APPLY_INVALID), 21 << CODE_BITS | CHECK_FIRST | MARK_FAILED);
        assert_eq!(advance(run, 0), (DONE, 1 << KIND_BITS | UNRESOLVED));
        close(run);
    }

    #[test]
    fn closing_early_ends_the_run_and_its_handle() {
        let run = start(Target::Calendar, true, 0, 9, false);
        assert_eq!(listing(run), (FETCH, 0));
        close(run);
        assert_eq!(next(run, 0), BROKEN);
    }
}

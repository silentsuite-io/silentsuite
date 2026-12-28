//! The part of an account that writes to its [`Store`]: whether there is one, and what a failure
//! means.

use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

use crate::reminders::Mark;
use crate::store::{self, Contents, Store, StoreError, Writer};
use crate::types::OfflineCopy;
use crate::wipe::Wipes;

/// A look for changes that finds none comes every 30 seconds, one for reminders every minute. Neither
/// is worth a write each time.
const PAUSE: Duration = Duration::from_secs(5 * 60);

pub(crate) struct LocalCopy {
    file: PathBuf,
    store: Option<Store>,
    /// Whether it gets what the server sends. Otherwise it is only for changes that wait.
    is_complete: bool,
    remembered: bool,
    /// What the server sent since then is missing in the file, so nothing more of it may follow. The
    /// next start goes on from what is there.
    has_failed: bool,
    synced: Option<Instant>,
    looked: Option<Instant>,
    /// There is a file that cannot be used, so nobody can say whether changes wait in it.
    is_unread: bool,
}

impl LocalCopy {
    pub(crate) fn none(file: PathBuf) -> Self {
        Self {
            file,
            store: None,
            is_complete: false,
            remembered: false,
            has_failed: false,
            synced: None,
            looked: None,
            is_unread: false,
        }
    }

    /// Opens the file. `is_remembered` says that the session, and with it the key, is stored. Without
    /// it only changes that wait stay on the device, which the user would lose otherwise.
    pub(crate) fn open(&mut self, is_remembered: bool) -> Contents {
        let is_unread = self.is_unread;
        *self = Self::none(std::mem::take(&mut self.file));
        self.remembered = is_remembered;
        self.is_complete = is_remembered;
        // A sign-out that could not delete it is still to be finished.
        if Wipes::is_marked(&self.file) {
            self.is_complete = false;
            return Contents::default();
        }
        let has_file = self.file.exists();
        if !self.is_complete && !has_file {
            return Contents::default();
        }
        if !self.is_complete && store::count_changes(&self.file) == Ok(0) {
            Wipes::delete(&self.file);
            return Contents::default();
        }
        if is_unread {
            // It is tried again at the next start. Until then new changes have IDs that can also be in
            // the file.
            self.is_unread = true;
            self.has_failed = true;
            return Contents::default();
        }
        let Ok((mut store, mut contents)) = Store::open(&self.file) else {
            self.is_unread = has_file;
            self.has_failed = self.is_complete || has_file;
            return Contents::default();
        };
        if is_remembered {
            match store.keep_copy() {
                // Earlier versions stored records without a choice. Preserve
                // those copies, but never opt in a fresh or recovered queue.
                Ok(choice) => {
                    let legacy = contents.stoken.is_some() || !contents.collections.is_empty();
                    self.is_complete = choice.unwrap_or(legacy);
                }
                Err(_) => {
                    self.is_complete = false;
                    self.has_failed = true;
                }
            }
            if !self.is_complete {
                contents = Contents {
                    changes: contents.changes,
                    looked: contents.looked,
                    ..Contents::default()
                };
            }
        } else {
            self.has_failed = store.erase_copy().is_err();
            contents = Contents {
                changes: contents.changes,
                ..Contents::default()
            };
        }
        self.store = Some(store);
        contents
    }

    pub(crate) fn file(&self) -> &Path {
        &self.file
    }

    /// Called before opening it, if the same account was here before in this run.
    pub(crate) fn take_over(&mut self, before: &Self) {
        self.is_unread = before.is_unread;
    }

    pub(crate) fn is_unread(&self) -> bool {
        self.is_unread
    }

    /// Whether there is a file for changes that wait. It can still be full.
    pub(crate) fn has_store(&self) -> bool {
        self.store.is_some()
    }

    /// Stores changes that wait and, in the same step, what the server sent. If that cannot be, at
    /// least the changes. Says whether those are stored.
    pub(crate) fn write_both(
        &mut self,
        changes: impl Fn(&Writer) -> rusqlite::Result<()>,
        sent: impl Fn(&Writer) -> rusqlite::Result<()>,
    ) -> bool {
        let is_written = self.is_written();
        let Some(store) = &mut self.store else {
            return false;
        };
        if is_written {
            let both = store.write(|copy| {
                changes(copy)?;
                sent(copy)
            });
            if both.is_ok() {
                return true;
            }
            self.has_failed = true;
        }
        store.write(changes).is_ok()
    }

    /// No change waits any more. A file that was only there for them goes.
    pub(crate) fn close_if_unused(&mut self) {
        if !self.remembered && self.store.take().is_some() {
            Wipes::delete(&self.file);
        }
    }

    /// Reuse an older waiting queue, or open a new queue without enabling
    /// caching halfway through a sync. Never overwrite an unexpected file.
    pub(crate) fn remember_queue(&mut self) -> bool {
        if self.remembered || self.has_failed || Wipes::is_marked(&self.file) {
            return false;
        }
        self.remembered = true;
        if self.store.is_none() {
            let existed = self.file.try_exists().unwrap_or(true);
            match Store::open(&self.file) {
                Ok((store, contents)) if contents == Contents::default() => {
                    self.store = Some(store);
                }
                _ => {
                    self.is_unread = existed;
                    self.has_failed = true;
                    return false;
                }
            }
        }
        if let Some(store) = &mut self.store {
            self.has_failed = store.switch_copy(false, |_| unreachable!()).is_err();
        }
        true
    }

    pub(crate) fn switch(
        &mut self,
        keep: bool,
        refill: impl FnOnce(&Writer) -> rusqlite::Result<()>,
    ) -> Result<(), StoreError> {
        if !self.remembered || self.has_failed {
            return Err(StoreError::Unusable);
        }
        let store = self.store.as_mut().ok_or(StoreError::Unusable)?;
        if self.is_complete != keep {
            if let Err(error) = store.switch_copy(keep, refill) {
                // A failed checkpoint can follow a successful commit. Never resume
                // caching into a file whose mode we cannot verify.
                self.is_complete = store.keep_copy().ok().flatten().unwrap_or(false);
                self.has_failed = true;
                return Err(error);
            }
            self.is_complete = keep;
            self.synced = None;
        }
        Ok(())
    }

    pub(crate) fn state(&self) -> OfflineCopy {
        if self.has_failed {
            OfflineCopy::Failed
        } else if self.is_complete {
            OfflineCopy::Kept
        } else {
            OfflineCopy::NotKept
        }
    }

    /// Whether what the server sends is to be stored.
    pub(crate) fn is_written(&self) -> bool {
        self.is_complete && !self.has_failed
    }

    /// Stores what the server sent. The sync goes on if that fails.
    pub(crate) fn write(&mut self, work: impl FnOnce(&Writer) -> rusqlite::Result<()>) {
        if !self.is_written() {
            return;
        }
        let written = match &mut self.store {
            Some(store) => store.write(work),
            None => Err(StoreError::Unusable),
        };
        self.has_failed = written.is_err();
    }

    pub(crate) fn set_last_synced(&mut self, at: i64) {
        if self.synced.is_none_or(|last| last.elapsed() > PAUSE) {
            self.synced = Some(Instant::now());
            self.write(|copy| copy.set_last_synced(at));
        }
    }

    /// How far reminders were looked for. `is_needed` if one would ring again or be lost otherwise.
    pub(crate) fn set_looked(&mut self, mark: Mark, is_needed: bool) {
        if is_needed || self.looked.is_none_or(|last| last.elapsed() > PAUSE) {
            self.looked = Some(Instant::now());
            if self.remembered {
                if let Some(store) = &mut self.store {
                    self.has_failed |= store.write(|copy| copy.set_looked(mark)).is_err();
                }
            }
        }
    }

    /// The account may not be used any more. Its waiting changes stay.
    pub(crate) fn erase(&mut self) {
        self.is_complete = false;
        self.remembered = false;
        if let Some(store) = &mut self.store {
            let _ = store.erase_copy();
        }
    }

    #[cfg(test)]
    pub(crate) fn fill_disk(&self) {
        self.store.as_ref().unwrap().fill_disk();
    }
}

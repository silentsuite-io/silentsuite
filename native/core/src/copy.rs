//! The part of an account that writes to its [`Store`]: whether there is one, and what a failure
//! means.

use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

use crate::store::{self, Contents, Store, StoreError, Writer};
use crate::types::OfflineCopy;
use crate::wipe::Wipes;

/// Whether an account that stays signed in also keeps its data on this device. The web app has a
/// setting for it, which is off.
const KEEP_A_COPY: bool = true;
/// A look for changes that finds none comes every 30 seconds and is not worth a write each time.
const SYNCED_PAUSE: Duration = Duration::from_secs(5 * 60);

pub(crate) struct LocalCopy {
    file: PathBuf,
    store: Option<Store>,
    /// Whether it gets what the server sends. Otherwise it is only for changes that wait.
    is_complete: bool,
    /// What the server sent since then is missing in the file, so nothing more of it may follow. The
    /// next start goes on from what is there.
    has_failed: bool,
    synced: Option<Instant>,
}

impl LocalCopy {
    pub(crate) fn none(file: PathBuf) -> Self {
        Self {
            file,
            store: None,
            is_complete: false,
            has_failed: false,
            synced: None,
        }
    }

    /// Opens the file. `is_remembered` says that the session, and with it the key, is stored. Without
    /// it only changes that wait stay on the device, which the user would lose otherwise.
    pub(crate) fn open(&mut self, is_remembered: bool) -> Contents {
        *self = Self::none(std::mem::take(&mut self.file));
        self.is_complete = KEEP_A_COPY && is_remembered;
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
        let Ok((mut store, mut contents)) = Store::open(&self.file) else {
            self.has_failed = self.is_complete || has_file;
            return Contents::default();
        };
        if !self.is_complete {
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
        if self.synced.is_none_or(|last| last.elapsed() > SYNCED_PAUSE) {
            self.synced = Some(Instant::now());
            self.write(|copy| copy.set_last_synced(at));
        }
    }

    /// The account may not be used any more. Its waiting changes stay.
    pub(crate) fn erase(&mut self) {
        self.is_complete = false;
        if let Some(store) = &mut self.store {
            let _ = store.erase_copy();
        }
    }

    #[cfg(test)]
    pub(crate) fn fill_disk(&self) {
        self.store.as_ref().unwrap().fill_disk();
    }
}

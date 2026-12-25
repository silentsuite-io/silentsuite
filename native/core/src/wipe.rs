//! Deleting an account's data at sign-out, so that a crash or a file that cannot be deleted does not
//! stop it half-way.
//!
//! A marker beside the store file says what is left to delete. It is written first, and every start
//! and sign-in goes on with it. Each store has its own marker, so that signing out of one account does
//! not make the core forget what is left of another one.

use std::fs;
use std::path::{Path, PathBuf};

use crate::{files, store};

const EXTENSION: &str = "wipe";
const FILES_ONLY: &str = "files only\n";
const SECRET_AND_FILES: &str = "secret and files\n";

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Left {
    /// The session is maybe still in the app's secret store.
    SecretAndFiles,
    FilesOnly,
}

/// All markers of one data folder.
#[derive(Clone)]
pub(crate) struct Wipes {
    /// With a folder for each server, and in it the store files.
    folder: PathBuf,
}

impl Wipes {
    pub(crate) fn new(folder: PathBuf) -> Self {
        Self { folder }
    }

    /// The first thing of a sign-out. If it cannot be written, the sign-out goes on without it.
    pub(crate) fn begin(store_file: &Path) {
        let _ = files::replace(&marker_of(store_file), SECRET_AND_FILES);
    }

    /// The user stays signed in.
    pub(crate) fn cancel(store_file: &Path) {
        let _ = fs::remove_file(marker_of(store_file));
    }

    /// Whether this store file is to be deleted, and must not be opened.
    pub(crate) fn is_marked(store_file: &Path) -> bool {
        marker_of(store_file).exists()
    }

    /// Whether the session in the secret store is one that the user has signed out of.
    pub(crate) fn wants_secret_deleted(&self) -> bool {
        self.left()
            .iter()
            .any(|(_, left)| *left == Left::SecretAndFiles)
    }

    /// Deletes what can be deleted. `is_secret_gone` once the secret was deleted or another one was
    /// saved over it.
    pub(crate) fn go_on(&self, is_secret_gone: bool) {
        for (marker, mut left) in self.left() {
            if is_secret_gone && left == Left::SecretAndFiles {
                // Before the files, which can take several starts. The secret of a later sign-in must
                // not be deleted for this one.
                let _ = files::replace(&marker, FILES_ONLY);
                left = Left::FilesOnly;
            }
            let deleted = store::delete(&marker.with_extension(store::EXTENSION));
            if deleted.is_ok() && left == Left::FilesOnly {
                let _ = fs::remove_file(marker);
            }
        }
        // Only those that are empty.
        for server in fs::read_dir(&self.folder).into_iter().flatten().flatten() {
            let _ = fs::remove_dir(server.path());
        }
        let _ = fs::remove_dir(&self.folder);
    }

    /// Every store file that is not to be deleted anyway, of whatever account.
    pub(crate) fn store_files(&self) -> Vec<PathBuf> {
        let mut files = self.files_with(store::EXTENSION);
        files.retain(|file| !Self::is_marked(file));
        files
    }

    /// Deletes a store file, now or at a later start. The session has nothing to do with it.
    pub(crate) fn delete(store_file: &Path) {
        let marker = marker_of(store_file);
        let _ = files::replace(&marker, FILES_ONLY);
        if store::delete(store_file).is_ok() {
            let _ = fs::remove_file(marker);
        }
    }

    fn left(&self) -> Vec<(PathBuf, Left)> {
        let stage = |file: PathBuf| {
            // One that cannot be read may be the first stage.
            let is_later = fs::read_to_string(&file).is_ok_and(|text| text == FILES_ONLY);
            let left = if is_later {
                Left::FilesOnly
            } else {
                Left::SecretAndFiles
            };
            (file, left)
        };
        let markers = self.files_with(EXTENSION);
        markers.into_iter().map(stage).collect()
    }

    fn files_with(&self, extension: &str) -> Vec<PathBuf> {
        let servers = fs::read_dir(&self.folder).into_iter().flatten().flatten();
        servers
            .flat_map(|server| fs::read_dir(server.path()).into_iter().flatten().flatten())
            .map(|file| file.path())
            .filter(|file| file.extension().is_some_and(|end| end == extension))
            .collect()
    }
}

fn marker_of(store_file: &Path) -> PathBuf {
    store_file.with_extension(EXTENSION)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::files::tests::Folder;

    /// An account's store file with something in it.
    fn add(folder: &Folder, account: &str) -> PathBuf {
        let file = folder.0.join("server").join(account);
        fs::create_dir_all(file.parent().unwrap()).unwrap();
        fs::write(&file, "copy").unwrap();
        file
    }

    /// A folder with something in it cannot be deleted as a file, on any system.
    fn add_undeletable(folder: &Folder, account: &str) -> PathBuf {
        let file = folder.0.join("server").join(account);
        fs::create_dir_all(file.join("in it")).unwrap();
        file
    }

    #[test]
    fn a_sign_out_that_was_interrupted_goes_on() {
        let folder = Folder::new("wipe-goes-on");
        let wipes = Wipes::new(folder.0.clone());
        assert!(!wipes.wants_secret_deleted());
        wipes.go_on(true);
        let (first, other) = (add(&folder, "first.db"), add(&folder, "other.db"));
        Wipes::begin(&first);
        assert!(Wipes::is_marked(&first) && !Wipes::is_marked(&other));
        assert!(wipes.wants_secret_deleted());

        // The secret store is locked. The files go all the same.
        wipes.go_on(false);
        assert!(!first.exists());
        assert!(Wipes::is_marked(&first) && wipes.wants_secret_deleted());
        wipes.go_on(true);
        assert!(!Wipes::is_marked(&first) && !wipes.wants_secret_deleted());
        assert!(other.exists());
    }

    #[test]
    fn each_file_that_cannot_be_deleted_is_remembered() {
        let folder = Folder::new("wipe-undeletable");
        let wipes = Wipes::new(folder.0.clone());
        let files = ["first.db", "second.db"].map(|name| add_undeletable(&folder, name));
        for file in &files {
            Wipes::begin(file);
            wipes.go_on(true);
        }
        // Not for the sake of these files: the secret can be a later one by now.
        assert!(!wipes.wants_secret_deleted());
        assert!(files.iter().all(|file| Wipes::is_marked(file)));

        fs::remove_dir_all(&files[0]).unwrap();
        wipes.go_on(false);
        assert!(!Wipes::is_marked(&files[0]) && Wipes::is_marked(&files[1]));
    }

    #[test]
    fn a_marker_that_cannot_be_read_counts_as_the_first_stage() {
        let folder = Folder::new("wipe-unreadable");
        let wipes = Wipes::new(folder.0.clone());
        let file = add(&folder, "first.db");
        fs::write(marker_of(&file), "").unwrap();
        assert!(wipes.wants_secret_deleted());
        Wipes::cancel(&file);
        assert!(!Wipes::is_marked(&file) && file.exists());
    }

    #[test]
    fn files_go_without_the_session() {
        let folder = Folder::new("wipe-files");
        let wipes = Wipes::new(folder.0.clone());
        let (first, other) = (
            add(&folder, "first.db"),
            add_undeletable(&folder, "other.db"),
        );
        assert_eq!(wipes.store_files().len(), 2);
        wipes
            .store_files()
            .iter()
            .for_each(|file| Wipes::delete(file));
        assert!(!first.exists() && !Wipes::is_marked(&first));
        // It is tried again later.
        assert!(Wipes::is_marked(&other) && !wipes.wants_secret_deleted());
        assert_eq!(wipes.store_files(), [] as [PathBuf; 0]);
    }
}

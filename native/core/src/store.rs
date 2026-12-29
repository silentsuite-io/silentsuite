//! The offline copy of one account: a SQLite file with the SDK's own encrypted records, how far they
//! were read, and the changes that wait. It opens only with the account's key, which is not in it.
//!
//! What can be read without the key: UIDs, revisions, access levels, the server's sync tokens, which
//! collections are of the same type, the number and size of items and of waiting changes, when the
//! last sync was, and when the app last looked for reminders or gave one, with what the clock of the
//! device showed then.
//!
//! What the server sent and how far that goes are stored in one transaction. Otherwise the server
//! would not send a change again that never reached the disk.

use std::collections::BTreeMap;
use std::ffi::OsString;
use std::fs;
use std::io;
use std::path::{Path, PathBuf};
use std::time::Duration;

use rusqlite::types::FromSql;
use rusqlite::{params, Connection, Error, ErrorCode, OpenFlags, OptionalExtension, Transaction};

use crate::reminders::Mark;

pub(crate) const EXTENSION: &str = "db";
/// Of a complete new file that is to replace a damaged one.
const WHOLE: &str = "whole";
/// 1 had only calendars, 2 added task lists and address books.
const VERSION: i64 = 3;
const TABLES: &str = "
    BEGIN IMMEDIATE;
    CREATE TABLE info (name TEXT PRIMARY KEY, value NOT NULL);
    CREATE TABLE collections
        (uid TEXT PRIMARY KEY, record BLOB NOT NULL, stoken TEXT, behind INTEGER NOT NULL);
    CREATE TABLE items
        (collection TEXT, uid TEXT, record BLOB NOT NULL, PRIMARY KEY (collection, uid));
    CREATE TABLE changes (id INTEGER PRIMARY KEY, sealed BLOB NOT NULL);
    PRAGMA user_version = 3;
    COMMIT;";
/// The server would not list the other collections for the old `stoken`.
const LIST_AGAIN: &str = "
    BEGIN IMMEDIATE;
    DELETE FROM info WHERE name = 'stoken';
    PRAGMA user_version = 3;
    COMMIT;";
/// Moves everything from the log into the file and empties the log, where deleted content could
/// still be read.
const EMPTY_THE_LOG: &str = "PRAGMA wal_checkpoint(TRUNCATE);";
const LIST_STOKEN: &str = "stoken";
const LAST_SYNCED: &str = "synced";
const KEEP_COPY: &str = "keep copy";
const LOOKED: &str = "looked";
const LOOKED_CLOCK: &str = "looked clock";
/// A virus scanner can hold a file for a moment. This is on the core's thread.
const LOCK_WAIT: Duration = Duration::from_millis(500);

/// Stands for changes that were in a damaged file. It does not open as a change, so it is shown as one
/// that cannot be read.
const LOST: &[u8] = &[];

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum StoreError {
    /// SQLite says that this is no usable database.
    Damaged,
    /// Locked, full, not allowed, or made by a newer app. The file is left alone.
    Unusable,
}

impl From<Error> for StoreError {
    fn from(error: Error) -> Self {
        match error.sqlite_error_code() {
            Some(ErrorCode::DatabaseCorrupt | ErrorCode::NotADatabase) => Self::Damaged,
            _ => Self::Unusable,
        }
    }
}

pub(crate) struct Store {
    db: Connection,
}

/// Everything in the file, as it is stored.
#[derive(Debug, Default, PartialEq, Eq)]
pub(crate) struct Contents {
    /// How far the list of collections was read.
    pub(crate) stoken: Option<String>,
    /// In milliseconds since 1970.
    pub(crate) last_synced: Option<i64>,
    /// How far reminders were looked for.
    pub(crate) looked: Option<Mark>,
    pub(crate) collections: BTreeMap<String, StoredCollection>,
    /// In the order they were made.
    pub(crate) changes: BTreeMap<u32, Vec<u8>>,
}

#[derive(Debug, PartialEq, Eq)]
pub(crate) struct StoredCollection {
    pub(crate) record: Vec<u8>,
    /// How far its items were read.
    pub(crate) stoken: Option<String>,
    /// It was listed as changed, and not all of that was read.
    pub(crate) behind: bool,
    pub(crate) items: Vec<(String, Vec<u8>)>,
}

impl Store {
    /// Makes the file if there is none. A damaged one is replaced, with the changes that can still be
    /// read and one entry for those that cannot.
    pub(crate) fn open(file: &Path) -> Result<(Self, Contents), StoreError> {
        let folder = file.parent().expect("a file in a folder");
        fs::create_dir_all(folder).map_err(|_| StoreError::Unusable)?;
        finish_replacement(file)?;
        Self::open_as_it_is(file).or_else(|error| match error {
            StoreError::Damaged => Self::open_damaged(file),
            StoreError::Unusable => Err(error),
        })
    }

    fn open_as_it_is(file: &Path) -> Result<(Self, Contents), StoreError> {
        let db = connect(file, OpenFlags::SQLITE_OPEN_CREATE)?;
        let version: i64 = db.pragma_query_value(None, "user_version", |row| row.get(0))?;
        match version {
            1 | 2 | VERSION => {}
            0 => {
                let is_empty: bool =
                    db.query_row("SELECT count(*) = 0 FROM sqlite_schema", [], |row| {
                        row.get(0)
                    })?;
                if !is_empty {
                    return Err(StoreError::Unusable);
                }
            }
            _ => return Err(StoreError::Unusable),
        }
        db.execute_batch(
            "PRAGMA journal_mode = WAL;
             PRAGMA synchronous = FULL;
             PRAGMA secure_delete = ON;",
        )?;
        match version {
            0 => db.execute_batch(TABLES)?,
            1 | 2 => db.execute_batch(LIST_AGAIN)?,
            _ => {}
        }
        // Again at every opening, for a crash between deleting something and this.
        db.execute_batch(EMPTY_THE_LOG)?;
        let store = Self { db };
        let contents = store.contents()?;
        Ok((store, contents))
    }

    /// The old file and its log stay until the new one is complete.
    fn open_damaged(file: &Path) -> Result<(Self, Contents), StoreError> {
        let mut changes = readable_changes(file);
        let next = changes.keys().next_back().map_or(1, |last| last + 1);
        changes.insert(next, LOST.to_vec());
        let new = file.with_extension("new");
        let replaced = || -> io::Result<()> {
            delete_database(&new)?;
            let not_written = |_| io::Error::other("the new file cannot be written");
            let (mut store, _) = Self::open_as_it_is(&new).map_err(not_written)?;
            let written = store.write(|copy| {
                changes
                    .iter()
                    .try_for_each(|(id, sealed)| copy.put_change(*id, sealed))
            });
            written.map_err(not_written)?;
            // Closing it empties its log.
            drop(store);
            fs::rename(&new, file.with_extension(WHOLE))
        };
        replaced().map_err(|_| StoreError::Unusable)?;
        finish_replacement(file)?;
        Self::open_as_it_is(file)
    }

    fn contents(&self) -> rusqlite::Result<Contents> {
        let mut contents = Contents {
            stoken: self.info(LIST_STOKEN)?,
            last_synced: self.info(LAST_SYNCED)?,
            looked: self.looked()?,
            ..Contents::default()
        };
        read_changes(&self.db, "ASC", &mut contents.changes)?;
        let mut statement = self
            .db
            .prepare("SELECT uid, record, stoken, behind FROM collections")?;
        let mut rows = statement.query([])?;
        while let Some(row) = rows.next()? {
            let collection = StoredCollection {
                record: row.get(1)?,
                stoken: row.get(2)?,
                behind: row.get(3)?,
                items: Vec::new(),
            };
            contents.collections.insert(row.get(0)?, collection);
        }
        let mut statement = self
            .db
            .prepare("SELECT collection, uid, record FROM items")?;
        let mut rows = statement.query([])?;
        while let Some(row) = rows.next()? {
            let collection: String = row.get(0)?;
            if let Some(collection) = contents.collections.get_mut(&collection) {
                collection.items.push((row.get(1)?, row.get(2)?));
            }
        }
        Ok(contents)
    }

    pub(crate) fn keep_copy(&self) -> rusqlite::Result<Option<bool>> {
        self.info(KEEP_COPY)
    }

    fn looked(&self) -> rusqlite::Result<Option<Mark>> {
        let (at, clock) = (self.info(LOOKED)?, self.info(LOOKED_CLOCK)?);
        Ok(at.zip(clock).map(|(at, clock)| Mark { at, clock }))
    }

    fn info<T: FromSql>(&self, name: &str) -> rusqlite::Result<Option<T>> {
        self.db
            .query_row("SELECT value FROM info WHERE name = ?1", [name], |row| {
                row.get(0)
            })
            .optional()
    }

    /// Everything that `work` does, or nothing.
    pub(crate) fn write(
        &mut self,
        work: impl FnOnce(&Writer) -> rusqlite::Result<()>,
    ) -> Result<(), StoreError> {
        let writer = Writer(self.db.transaction()?);
        work(&writer)?;
        #[cfg(test)]
        tests::at_commit();
        writer.0.commit()?;
        #[cfg(test)]
        tests::at_commit();
        Ok(())
    }

    /// Switch the policy and replace cached records as one transaction. Neither
    /// the sealed queue nor the reminder watermark is part of the cache.
    pub(crate) fn switch_copy(
        &mut self,
        keep: bool,
        refill: impl FnOnce(&Writer) -> rusqlite::Result<()>,
    ) -> Result<(), StoreError> {
        self.write(|copy| {
            copy.0.execute("DELETE FROM items", [])?;
            copy.0.execute("DELETE FROM collections", [])?;
            copy.0.execute(
                "DELETE FROM info WHERE name IN (?1, ?2)",
                [LIST_STOKEN, LAST_SYNCED],
            )?;
            copy.0.execute(
                "INSERT OR REPLACE INTO info (name, value) VALUES (?1, ?2)",
                params![KEEP_COPY, keep],
            )?;
            if keep {
                refill(copy)?;
            }
            Ok(())
        })?;
        self.db.execute_batch(EMPTY_THE_LOG)?;
        Ok(())
    }

    /// From now on there is no more space than what is in use.
    #[cfg(test)]
    pub(crate) fn fill_disk(&self) {
        // SQLite does not go below that.
        self.db.pragma_update(None, "max_page_count", 1).unwrap();
    }

    /// Deletes what came from the server, so that nothing of it can be read in the file. The changes
    /// that wait stay.
    pub(crate) fn erase_copy(&mut self) -> Result<(), StoreError> {
        self.write(|copy| {
            copy.0.execute("DELETE FROM items", [])?;
            copy.0.execute("DELETE FROM collections", [])?;
            copy.0
                .execute("DELETE FROM info WHERE name != ?1", [KEEP_COPY])?;
            Ok(())
        })?;
        self.db.execute_batch(EMPTY_THE_LOG)?;
        Ok(())
    }
}

/// One transaction.
pub(crate) struct Writer<'a>(Transaction<'a>);

impl Writer<'_> {
    pub(crate) fn set_list_stoken(&self, stoken: Option<&str>) -> rusqlite::Result<()> {
        match stoken {
            Some(stoken) => self.0.execute(
                "INSERT OR REPLACE INTO info (name, value) VALUES (?1, ?2)",
                [LIST_STOKEN, stoken],
            )?,
            None => self
                .0
                .execute("DELETE FROM info WHERE name = ?1", [LIST_STOKEN])?,
        };
        Ok(())
    }

    pub(crate) fn set_last_synced(&self, at: i64) -> rusqlite::Result<()> {
        self.0.execute(
            "INSERT OR REPLACE INTO info (name, value) VALUES (?1, ?2)",
            params![LAST_SYNCED, at],
        )?;
        Ok(())
    }

    pub(crate) fn set_looked(&self, mark: Mark) -> rusqlite::Result<()> {
        for (name, value) in [(LOOKED, mark.at), (LOOKED_CLOCK, mark.clock)] {
            self.0.execute(
                "INSERT OR REPLACE INTO info (name, value) VALUES (?1, ?2)",
                params![name, value],
            )?;
        }
        Ok(())
    }

    /// A listed collection. Its items and how far they were read stay.
    pub(crate) fn put_collection(&self, uid: &str, record: &[u8]) -> rusqlite::Result<()> {
        self.0.execute(
            "INSERT INTO collections (uid, record, behind) VALUES (?1, ?2, 1)
             ON CONFLICT (uid) DO UPDATE SET record = excluded.record, behind = 1",
            params![uid, record],
        )?;
        Ok(())
    }

    /// `is_done` after the last page.
    pub(crate) fn set_read(
        &self,
        uid: &str,
        stoken: Option<&str>,
        is_done: bool,
    ) -> rusqlite::Result<()> {
        self.0.execute(
            "UPDATE collections SET stoken = ?2, behind = ?3 WHERE uid = ?1",
            params![uid, stoken, !is_done],
        )?;
        Ok(())
    }

    /// Of a collection that is gone, or of one that is read again from the start.
    pub(crate) fn remove_items(&self, collection: &str) -> rusqlite::Result<()> {
        self.0
            .execute("DELETE FROM items WHERE collection = ?1", [collection])?;
        Ok(())
    }

    pub(crate) fn remove_collection(&self, uid: &str) -> rusqlite::Result<()> {
        self.remove_items(uid)?;
        self.0
            .execute("DELETE FROM collections WHERE uid = ?1", [uid])?;
        Ok(())
    }

    pub(crate) fn put_item(
        &self,
        collection: &str,
        uid: &str,
        record: &[u8],
    ) -> rusqlite::Result<()> {
        self.0.execute(
            "INSERT OR REPLACE INTO items (collection, uid, record) VALUES (?1, ?2, ?3)",
            params![collection, uid, record],
        )?;
        Ok(())
    }

    pub(crate) fn remove_item(&self, collection: &str, uid: &str) -> rusqlite::Result<()> {
        self.0.execute(
            "DELETE FROM items WHERE collection = ?1 AND uid = ?2",
            [collection, uid],
        )?;
        Ok(())
    }

    pub(crate) fn put_change(&self, id: u32, sealed: &[u8]) -> rusqlite::Result<()> {
        self.0.execute(
            "INSERT OR REPLACE INTO changes (id, sealed) VALUES (?1, ?2)",
            params![id, sealed],
        )?;
        Ok(())
    }

    pub(crate) fn require_empty_queue(&self) -> rusqlite::Result<()> {
        let mut query = self.0.prepare("SELECT 1 FROM changes LIMIT 1")?;
        if query.exists([])? {
            return Err(rusqlite::Error::InvalidQuery);
        }
        Ok(())
    }

    pub(crate) fn remove_change(&self, id: u32) -> rusqlite::Result<()> {
        self.0.execute("DELETE FROM changes WHERE id = ?1", [id])?;
        Ok(())
    }
}

/// How many changes wait in a file, which needs no key. An error if that cannot be said. No file is
/// made.
pub(crate) fn count_changes(file: &Path) -> Result<usize, StoreError> {
    finish_replacement(file)?;
    let db = connect(file, OpenFlags::empty())?;
    let count: i64 = db.query_row("SELECT count(*) FROM changes", [], |row| row.get(0))?;
    Ok(usize::try_from(count).unwrap_or_default())
}

/// Deletes the file with everything that belongs to it. It must not be open.
pub(crate) fn delete(file: &Path) -> io::Result<()> {
    // From replacing a damaged file that was interrupted. First, or it could come back.
    delete_database(&file.with_extension("new"))?;
    delete_file(&file.with_extension(WHOLE))?;
    delete_database(file)?;
    delete_file(&file.with_extension("device"))?;
    delete_file(&file.with_extension("device.new"))
}

/// Puts the new file in the place of a damaged one, also at the next start after a crash: from the
/// moment the old one has lost its log, only the new one has all changes that could be read.
fn finish_replacement(file: &Path) -> Result<(), StoreError> {
    let whole = file.with_extension(WHOLE);
    let finish = || -> io::Result<()> {
        if whole.try_exists()? {
            // The old log would be applied to the new file.
            for log in logs(file) {
                delete_file(&log)?;
            }
            fs::rename(&whole, file)?;
        }
        Ok(())
    };
    finish().map_err(|_| StoreError::Unusable)
}

fn delete_database(file: &Path) -> io::Result<()> {
    // The logs first: without the file nothing would lead to them.
    for log in logs(file) {
        delete_file(&log)?;
    }
    delete_file(file)
}

fn delete_file(file: &Path) -> io::Result<()> {
    match fs::remove_file(file) {
        Err(error) if error.kind() != io::ErrorKind::NotFound => Err(error),
        _ => Ok(()),
    }
}

fn logs(file: &Path) -> [PathBuf; 2] {
    ["-wal", "-shm"].map(|end| {
        let mut name = OsString::from(file);
        name.push(end);
        PathBuf::from(name)
    })
}

/// Only this process can read or write the file until the connection is closed.
fn connect(file: &Path, flags: OpenFlags) -> rusqlite::Result<Connection> {
    let usual = OpenFlags::SQLITE_OPEN_READ_WRITE | OpenFlags::SQLITE_OPEN_NO_MUTEX;
    let db = Connection::open_with_flags(file, usual | flags)?;
    db.busy_timeout(LOCK_WAIT)?;
    // Before the first read, so that no shared memory file is needed.
    db.execute_batch("PRAGMA locking_mode = EXCLUSIVE;")?;
    Ok(db)
}

/// From both ends, because reading stops at the first damaged page.
fn readable_changes(file: &Path) -> BTreeMap<u32, Vec<u8>> {
    let mut changes = BTreeMap::new();
    if let Ok(db) = connect(file, OpenFlags::empty()) {
        for order in ["ASC", "DESC"] {
            let _ = read_changes(&db, order, &mut changes);
        }
    }
    changes
}

fn read_changes(
    db: &Connection,
    order: &str,
    changes: &mut BTreeMap<u32, Vec<u8>>,
) -> rusqlite::Result<()> {
    let mut statement = db.prepare(&format!(
        "SELECT id, sealed FROM changes ORDER BY id {order}"
    ))?;
    let mut rows = statement.query([])?;
    while let Some(row) = rows.next()? {
        changes.insert(row.get(0)?, row.get(1)?);
    }
    Ok(())
}

#[cfg(test)]
pub(crate) mod tests {
    use std::cell::RefCell;

    use super::*;
    use crate::files::tests::Folder;

    type Work = Box<dyn Fn()>;

    thread_local! {
        /// Happens before and after each commit.
        pub(crate) static AT_COMMIT: RefCell<Option<Work>> = const { RefCell::new(None) };
    }

    pub(super) fn at_commit() {
        AT_COMMIT.with_borrow(|work| {
            if let Some(work) = work {
                work();
            }
        });
    }

    impl Folder {
        fn db(&self) -> PathBuf {
            self.0.join("server").join("account.db")
        }
    }

    /// A record that is easy to find in a file. Bigger than a page.
    fn record(name: &str) -> Vec<u8> {
        name.repeat(1000).into_bytes()
    }

    /// Two collections with items, and two changes.
    const LOOKED_AT: Mark = Mark { at: 8, clock: 9 };

    fn fill(store: &mut Store) {
        let filled = store.write(|copy| {
            copy.set_list_stoken(Some("list"))?;
            copy.set_last_synced(7)?;
            copy.set_looked(LOOKED_AT)?;
            for uid in ["one", "two"] {
                copy.put_collection(uid, &record(uid))?;
                for item in ["a", "b"] {
                    copy.put_item(uid, item, &record(&format!("{uid}-{item}-item")))?;
                }
            }
            copy.set_read("one", Some("page"), true)?;
            copy.put_change(3, &record("change-three"))?;
            copy.put_change(5, &record("change-five"))
        });
        assert_eq!(filled, Ok(()));
    }

    fn changes() -> BTreeMap<u32, Vec<u8>> {
        BTreeMap::from([(3, record("change-three")), (5, record("change-five"))])
    }

    /// The file and its logs.
    fn bytes(file: &Path) -> Vec<u8> {
        let mut all = fs::read(file).unwrap();
        for log in logs(file) {
            all.extend(fs::read(log).unwrap_or_default());
        }
        all
    }

    fn holds(file: &Path, text: &str) -> bool {
        bytes(file)
            .windows(text.len())
            .any(|part| part == text.as_bytes())
    }

    #[test]
    fn what_was_written_is_there_after_a_restart() {
        let folder = Folder::new("store-restart");
        let (mut store, new) = Store::open(&folder.db()).unwrap();
        assert_eq!(new, Contents::default());
        fill(&mut store);
        drop(store);

        let (mut store, contents) = Store::open(&folder.db()).unwrap();
        assert_eq!(contents.stoken.as_deref(), Some("list"));
        assert_eq!(contents.last_synced, Some(7));
        assert_eq!(contents.looked, Some(LOOKED_AT));
        assert_eq!(contents.changes, changes());
        let one = &contents.collections["one"];
        assert_eq!((one.stoken.as_deref(), one.behind), (Some("page"), false));
        assert_eq!(one.record, record("one"));
        assert_eq!(one.items.len(), 2);
        assert_eq!(one.items[0], ("a".to_owned(), record("one-a-item")));
        let two = &contents.collections["two"];
        assert_eq!((two.stoken.as_deref(), two.behind), (None, true));

        let written = store.write(|copy| {
            copy.set_list_stoken(None)?;
            // Listed again. How far it was read stays.
            copy.put_collection("one", &record("new"))?;
            copy.remove_item("one", "a")?;
            copy.remove_collection("two")?;
            copy.remove_change(3)
        });
        assert_eq!(written, Ok(()));
        drop(store);
        let (_store, contents) = Store::open(&folder.db()).unwrap();
        assert_eq!(contents.stoken, None);
        assert_eq!(contents.changes.keys().collect::<Vec<_>>(), [&5]);
        assert_eq!(contents.collections.len(), 1);
        let one = &contents.collections["one"];
        assert_eq!((one.stoken.as_deref(), one.behind), (Some("page"), true));
        assert_eq!(one.record, record("new"));
        assert_eq!(one.items, [("b".to_owned(), record("one-b-item"))]);
    }

    #[test]
    fn a_failed_transaction_leaves_nothing() {
        let folder = Folder::new("store-transaction");
        let (mut store, _) = Store::open(&folder.db()).unwrap();
        fill(&mut store);
        let failed = store.write(|copy| {
            copy.set_list_stoken(Some("later"))?;
            copy.remove_change(3)?;
            copy.0.execute("INSERT INTO nowhere VALUES (1)", [])?;
            Ok(())
        });
        assert_eq!(failed, Err(StoreError::Unusable));
        let contents = store.contents().unwrap();
        assert_eq!(contents.stoken.as_deref(), Some("list"));
        assert_eq!(contents.changes, changes());
    }

    #[test]
    fn a_full_disk_fails_and_what_was_stored_stays() {
        let folder = Folder::new("store-full");
        let (mut store, _) = Store::open(&folder.db()).unwrap();
        fill(&mut store);
        store.fill_disk();
        let put = |store: &mut Store| {
            store.write(|copy| copy.put_change(8, &record("change-eight").repeat(10)))
        };
        assert_eq!(put(&mut store), Err(StoreError::Unusable));
        assert_eq!(store.contents().unwrap().changes, changes());
        // There is space again.
        store
            .db
            .pragma_update(None, "max_page_count", 1_000_000)
            .unwrap();
        assert_eq!(put(&mut store), Ok(()));
    }

    #[test]
    fn a_file_in_use_is_left_alone() {
        let folder = Folder::new("store-in-use");
        let (mut first, _) = Store::open(&folder.db()).unwrap();
        fill(&mut first);
        let second = Store::open(&folder.db()).map(|(_, contents)| contents);
        assert_eq!(second, Err(StoreError::Unusable));
        assert_eq!(count_changes(&folder.db()), Err(StoreError::Unusable));
        drop(first);
        let (_store, contents) = Store::open(&folder.db()).unwrap();
        assert_eq!(contents.changes, changes());
    }

    /// The first version had only calendars, and the server lists nothing old for a new `stoken`.
    #[test]
    fn old_files_keep_all_but_the_stoken_of_the_list() {
        for version in [1, 2] {
            upgrade(version);
        }
    }

    fn upgrade(version: i64) {
        let folder = Folder::new("store-first");
        let (mut store, _) = Store::open(&folder.db()).unwrap();
        fill(&mut store);
        let before = store.contents().unwrap();
        assert!(before.stoken.is_some());
        store
            .db
            .pragma_update(None, "user_version", version)
            .unwrap();
        drop(store);
        let (store, contents) = Store::open(&folder.db()).unwrap();
        let expected = Contents {
            stoken: None,
            ..before
        };
        assert_eq!(contents, expected);
        drop(store);
        let (_store, contents) = Store::open(&folder.db()).unwrap();
        assert_eq!(contents, expected);
    }

    #[test]
    fn a_file_of_a_newer_app_is_left_alone() {
        let folder = Folder::new("store-newer");
        let (mut store, _) = Store::open(&folder.db()).unwrap();
        fill(&mut store);
        store
            .db
            .pragma_update(None, "user_version", VERSION + 1)
            .unwrap();
        drop(store);
        let before = bytes(&folder.db());
        let opened = Store::open(&folder.db()).map(|(_, contents)| contents);
        assert_eq!(opened, Err(StoreError::Unusable));
        assert!(before == bytes(&folder.db()));
        // The changes in it are counted all the same.
        assert_eq!(count_changes(&folder.db()), Ok(2));
    }

    #[test]
    fn a_folder_in_place_of_the_file_is_left_alone() {
        let folder = Folder::new("store-folder");
        fs::create_dir_all(folder.db()).unwrap();
        let opened = Store::open(&folder.db()).map(|(_, contents)| contents);
        assert_eq!(opened, Err(StoreError::Unusable));
        assert!(folder.db().is_dir());
    }

    #[test]
    fn something_that_is_no_database_is_replaced() {
        let folder = Folder::new("store-no-database");
        let file = folder.db();
        fs::create_dir_all(file.parent().unwrap()).unwrap();
        fs::write(&file, record("text")).unwrap();
        // Left from a replacement that was interrupted.
        fs::write(file.with_extension("new"), record("old")).unwrap();
        let (store, contents) = Store::open(&file).unwrap();
        // One entry says that changes may be lost.
        assert_eq!(contents.changes, BTreeMap::from([(1, LOST.to_vec())]));
        assert_eq!(contents.collections.len(), 0);
        drop(store);
        assert!(!file.with_extension("new").exists());
        let (_store, contents) = Store::open(&file).unwrap();
        assert_eq!(contents.changes.len(), 1);
    }

    #[test]
    fn changes_outlive_a_damaged_page_of_items() {
        let folder = Folder::new("store-damaged");
        let file = folder.db();
        let (mut store, _) = Store::open(&file).unwrap();
        fill(&mut store);
        let page: u32 = store
            .db
            .query_row(
                "SELECT rootpage FROM sqlite_schema WHERE name = 'items'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        let size: u32 = store
            .db
            .pragma_query_value(None, "page_size", |row| row.get(0))
            .unwrap();
        drop(store);
        let mut damaged = fs::read(&file).unwrap();
        let [from, to] = [page - 1, page].map(|page| (page * size) as usize);
        damaged[from..to].fill(0xff);
        fs::write(&file, damaged).unwrap();

        let (_store, contents) = Store::open(&file).unwrap();
        let mut expected = changes();
        expected.insert(6, LOST.to_vec());
        assert_eq!(contents.changes, expected);
        // Everything else is read from the server again.
        assert_eq!((contents.collections.len(), contents.stoken), (0, None));
    }

    #[test]
    fn a_replacement_that_was_interrupted_goes_on() {
        for counts_first in [false, true] {
            let folder = Folder::new("store-interrupted");
            let file = folder.db();
            let made = file.with_file_name("made.db");
            let (mut store, _) = Store::open(&made).unwrap();
            fill(&mut store);
            drop(store);
            // The old file has lost one of its logs already.
            fs::rename(&made, file.with_extension(WHOLE)).unwrap();
            fs::write(&file, record("text")).unwrap();
            fs::write(&logs(&file)[1], record("log")).unwrap();
            if counts_first {
                assert_eq!(count_changes(&file), Ok(2));
            }
            let (store, contents) = Store::open(&file).unwrap();
            assert_eq!(contents.changes, changes());
            drop(store);
            assert!(!file.with_extension(WHOLE).exists());

            fs::write(file.with_extension(WHOLE), record("text")).unwrap();
            delete(&file).unwrap();
            let left = fs::read_dir(file.parent().unwrap()).unwrap();
            assert_eq!(left.count(), 0);
        }
    }

    #[test]
    fn a_failed_refill_leaves_the_queue_and_policy_intact() {
        let folder = Folder::new("store-refill");
        let file = folder.db();
        let (mut store, _) = Store::open(&file).unwrap();
        fill(&mut store);
        store.switch_copy(false, |_| unreachable!()).unwrap();
        assert!(!holds(&file, "one-a-item"));
        let failed = store.switch_copy(true, |writer| {
            writer.put_collection("partial", b"unfinished")?;
            Err(Error::InvalidQuery)
        });
        assert_eq!(failed, Err(StoreError::Unusable));
        drop(store);
        let (store, contents) = Store::open(&file).unwrap();
        assert_eq!(store.keep_copy(), Ok(Some(false)));
        assert_eq!(contents.looked, Some(LOOKED_AT));
        assert_eq!(contents.changes, changes());
        assert!(contents.collections.is_empty());
        assert!(contents.stoken.is_none());
        assert!(contents.last_synced.is_none());
    }

    #[test]
    fn nothing_of_an_erased_copy_is_left_in_the_file() {
        let folder = Folder::new("store-erased");
        let file = folder.db();
        let (mut store, _) = Store::open(&file).unwrap();
        fill(&mut store);
        assert!(holds(&file, "one-a-item"));
        assert_eq!(store.erase_copy(), Ok(()));
        for text in ["one-a-item", "two-b-item", "oneoneone", "page"] {
            assert!(!holds(&file, text), "{text}");
        }
        assert_eq!(store.contents().unwrap().changes, changes());
        assert!(holds(&file, "change-three"));
    }

    #[test]
    fn a_crash_before_the_log_was_emptied_is_made_good_at_the_next_start() {
        let folder = Folder::new("store-crash");
        let (mut store, _) = Store::open(&folder.db()).unwrap();
        fill(&mut store);
        // The next pages are only in the log.
        let late = store.write(|copy| copy.put_item("one", "c", &record("late-item")));
        assert_eq!(late, Ok(()));
        let deleted = store.write(|copy| copy.remove_items("one"));
        assert_eq!(deleted, Ok(()));
        // What a crash leaves here: the file and its log, without the end of the connection.
        let crashed = folder.0.join("crashed").join("account.db");
        fs::create_dir_all(crashed.parent().unwrap()).unwrap();
        fs::write(&crashed, fs::read(folder.db()).unwrap()).unwrap();
        fs::write(
            &logs(&crashed)[0],
            fs::read(&logs(&folder.db())[0]).unwrap(),
        )
        .unwrap();
        assert!(holds(&crashed, "late-item"));

        let (_store, contents) = Store::open(&crashed).unwrap();
        assert!(contents.collections["one"].items.is_empty());
        assert_eq!(contents.collections["two"].items.len(), 2);
        assert!(!holds(&crashed, "late-item"));
        assert!(!holds(&crashed, "one-a-item"));
    }

    #[test]
    fn a_deleted_file_is_gone_with_its_logs() {
        let folder = Folder::new("store-deleted");
        let file = folder.db();
        assert!(delete(&file).is_ok());
        assert_eq!(count_changes(&file), Err(StoreError::Unusable));
        let (mut store, _) = Store::open(&file).unwrap();
        fill(&mut store);
        drop(store);
        for log in logs(&file) {
            fs::write(log, "left").unwrap();
        }
        assert!(delete(&file).is_ok());
        assert_eq!(fs::read_dir(file.parent().unwrap()).unwrap().count(), 0);
    }
}

//! What is known of each collection's key.
//!
//! Etebase never changes a collection's key, and every collection has its own. So a collection
//! that comes with another key than before, or with the key of another collection, was tampered
//! with, and nothing of it may be read or written. The rules are those of
//! `packages/core/src/etebase/collection-key-pins.ts`.

use std::collections::BTreeMap;
use std::fmt::Write as _;
use std::fs::{self, File};
use std::io::{self, ErrorKind, Write as _};
use std::path::{Path, PathBuf};

use url::Url;

/// What a fingerprint is the MAC of, under the collection's key. It tells nothing about the key.
pub(crate) const LABEL: &[u8] = b"silentsuite.collection-key-pin.v1";

#[derive(Debug, PartialEq, Eq)]
pub(crate) enum PinError {
    /// A key is not the one known for its collection.
    Mismatch,
    /// What is known cannot be read or stored. Going on would accept any key.
    Store,
}

/// The pins of one account on one server. They hold no content, only add up, and stay when the
/// user signs out: otherwise a server could swap a key at the next sign-in.
pub(crate) struct Pins {
    file: PathBuf,
}

impl Pins {
    /// `account_key` is the public key of the account's identity.
    pub(crate) fn new(data_folder: &Path, server: &Url, account_key: &[u8]) -> Self {
        let server: String = server
            .as_str()
            .chars()
            .map(|c| {
                if c.is_ascii_alphanumeric() || c == '.' {
                    c
                } else {
                    '-'
                }
            })
            .collect();
        let mut account = String::new();
        for byte in account_key {
            let _ = write!(account, "{byte:02x}");
        }
        Self {
            file: data_folder
                .join("collection-keys")
                .join(server)
                .join(account),
        }
    }

    /// Checks a whole batch of collections with their fingerprints before it stores the new ones.
    pub(crate) fn admit(&self, batch: &[(String, String)]) -> Result<(), PinError> {
        if batch.is_empty() {
            return Ok(());
        }
        let mut pins = self.read()?;
        let known = pins.len();
        let mut owners: BTreeMap<String, String> = pins
            .iter()
            .map(|(uid, fingerprint)| (fingerprint.clone(), uid.clone()))
            .collect();
        for (uid, fingerprint) in batch {
            let pinned = pins
                .entry(uid.clone())
                .or_insert_with(|| fingerprint.clone());
            let owner = owners
                .entry(fingerprint.clone())
                .or_insert_with(|| uid.clone());
            if pinned != fingerprint || owner != uid {
                return Err(PinError::Mismatch);
            }
        }
        if pins.len() > known {
            self.write(&pins).map_err(|_| PinError::Store)?;
        }
        Ok(())
    }

    fn read(&self) -> Result<BTreeMap<String, String>, PinError> {
        let text = match fs::read_to_string(&self.file) {
            Ok(text) => text,
            Err(error) if error.kind() == ErrorKind::NotFound => return Ok(BTreeMap::new()),
            Err(_) => return Err(PinError::Store),
        };
        // Each line ends with a line break, so a file that was cut off is noticed.
        if !text.ends_with('\n') {
            return Err(PinError::Store);
        }
        let mut pins = BTreeMap::new();
        for line in text.lines() {
            let (uid, fingerprint) = line.split_once(' ').ok_or(PinError::Store)?;
            let complete = !uid.is_empty() && !fingerprint.is_empty();
            if !complete
                || pins
                    .insert(uid.to_owned(), fingerprint.to_owned())
                    .is_some()
            {
                return Err(PinError::Store);
            }
        }
        Ok(pins)
    }

    /// The old file stays until the new one is on the disk.
    fn write(&self, pins: &BTreeMap<String, String>) -> io::Result<()> {
        let folder = self.file.parent().expect("a file in a folder");
        fs::create_dir_all(folder)?;
        let mut text = String::new();
        for (uid, fingerprint) in pins {
            let _ = writeln!(text, "{uid} {fingerprint}");
        }
        let new = self.file.with_extension("new");
        let mut file = File::create(&new)?;
        file.write_all(text.as_bytes())?;
        file.sync_all()?;
        drop(file);
        fs::rename(&new, &self.file)?;
        #[cfg(unix)]
        File::open(folder)?.sync_all()?;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A folder of its own for each test, removed at the end.
    struct Folder(PathBuf);

    impl Folder {
        fn new(name: &str) -> Self {
            let folder = std::env::temp_dir().join(format!("pins-{}-{name}", std::process::id()));
            let _ = fs::remove_dir_all(&folder);
            Self(folder)
        }

        fn pins(&self, server: &str, account: u8) -> Pins {
            Pins::new(&self.0, &Url::parse(server).unwrap(), &[account; 32])
        }
    }

    impl Drop for Folder {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    const SERVER: &str = "https://sync.example.com/";

    fn batch(pairs: &[(&str, &str)]) -> Vec<(String, String)> {
        let owned = pairs
            .iter()
            .map(|(uid, key)| ((*uid).to_owned(), (*key).to_owned()));
        owned.collect()
    }

    #[test]
    fn a_key_stays_with_its_collection() {
        let folder = Folder::new("stays");
        let pins = folder.pins(SERVER, 1);
        assert_eq!(
            pins.admit(&batch(&[("a", "1"), ("b", "2"), ("a", "1")])),
            Ok(())
        );
        // Read again from the disk, as after a restart.
        let pins = folder.pins(SERVER, 1);
        for refused in [
            batch(&[("a", "3")]),
            batch(&[("c", "1")]),
            batch(&[("d", "4"), ("d", "5")]),
            batch(&[("d", "4"), ("e", "4")]),
        ] {
            assert_eq!(pins.admit(&refused), Err(PinError::Mismatch));
        }
        // Nothing of a refused batch was stored.
        assert_eq!(pins.admit(&batch(&[("e", "4"), ("a", "1")])), Ok(()));
    }

    #[test]
    fn accounts_and_servers_are_kept_apart() {
        let folder = Folder::new("apart");
        let first = batch(&[("a", "1")]);
        let other = batch(&[("a", "2")]);
        assert_eq!(folder.pins(SERVER, 1).admit(&first), Ok(()));
        assert_eq!(folder.pins(SERVER, 2).admit(&other), Ok(()));
        let server = folder.pins("https://sync.example.com:8443/", 1);
        assert_eq!(server.admit(&other), Ok(()));
        assert_eq!(
            folder.pins(SERVER, 1).admit(&other),
            Err(PinError::Mismatch)
        );
    }

    #[test]
    fn a_damaged_store_accepts_nothing() {
        let folder = Folder::new("damaged");
        let pins = folder.pins(SERVER, 1);
        let known = batch(&[("a", "1")]);
        pins.admit(&known).unwrap();
        for damaged in ["", "a 1", "a\n", "a \n", "a 1\na 1\n", "\n"] {
            fs::write(&pins.file, damaged).unwrap();
            assert_eq!(pins.admit(&known), Err(PinError::Store), "{damaged:?}");
            assert_eq!(fs::read_to_string(&pins.file).unwrap(), damaged);
        }
        fs::remove_file(&pins.file).unwrap();
        fs::create_dir(&pins.file).unwrap();
        assert_eq!(pins.admit(&known), Err(PinError::Store));
    }
}

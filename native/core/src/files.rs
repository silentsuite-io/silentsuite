//! Where an account's files are, and how small ones are written.

use std::fmt::Write as _;
use std::fs::{self, File};
use std::io::{self, Write as _};
use std::path::{Path, PathBuf};

use url::Url;

/// The file of one account on one server, without an extension. `account_key` is the public key of
/// the account's identity.
pub(crate) fn account_file(folder: &Path, server: &Url, account_key: &[u8]) -> PathBuf {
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
    folder.join(server).join(account)
}

/// The old file stays until the new one is on the disk.
pub(crate) fn replace(file: &Path, text: &str) -> io::Result<()> {
    let folder = file.parent().expect("a file in a folder");
    fs::create_dir_all(folder)?;
    let new = if file.extension().is_some_and(|ext| ext == "device") {
        // The account database uses .new during recovery.
        file.with_extension("device.new")
    } else {
        file.with_extension("new")
    };
    let mut written = File::create(&new)?;
    written.write_all(text.as_bytes())?;
    written.sync_all()?;
    drop(written);
    fs::rename(&new, file)?;
    #[cfg(unix)]
    File::open(folder)?.sync_all()?;
    Ok(())
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;

    /// A folder of its own for each test, removed at the end.
    pub(crate) struct Folder(pub(crate) PathBuf);

    impl Folder {
        pub(crate) fn new(name: &str) -> Self {
            let folder = std::env::temp_dir().join(format!("core-{}-{name}", std::process::id()));
            let _ = fs::remove_dir_all(&folder);
            fs::create_dir_all(&folder).unwrap();
            Self(folder)
        }
    }

    impl Drop for Folder {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }
}

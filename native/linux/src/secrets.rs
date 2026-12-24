//! Keeps the session in the keyring of the desktop, through the Secret Service.

use std::collections::HashMap;

use gtk::{gio, glib};
use libsecret::{Schema, SchemaAttributeType, SchemaFlags, SearchFlags};
use silentsuite_core::{SecretStore, SecretStoreError};

/// There is one session, so what is looked for is always the same.
const ATTRIBUTE: (&str, &str) = ("kind", "session");
const NO_CANCEL: Option<&gio::Cancellable> = gio::Cancellable::NONE;

type Result<T> = std::result::Result<T, SecretStoreError>;

pub struct Keyring;

impl SecretStore for Keyring {
    fn load(&self) -> Result<Option<Vec<u8>>> {
        match look_up()? {
            Some(secret) => Ok(Some(glib::base64_decode(&secret))),
            // Also when the user does not unlock the keyring.
            None if is_stored()? => Err(SecretStoreError::Failed),
            None => Ok(None),
        }
    }

    fn save(&self, secret: Vec<u8>) -> Result<()> {
        // The Secret Service is made for text.
        let text = glib::base64_encode(&secret);
        let keyring = Some(libsecret::COLLECTION_DEFAULT.as_str());
        libsecret::password_store_sync(
            Some(&schema()),
            HashMap::from([ATTRIBUTE]),
            keyring,
            "SilentSuite",
            &text,
            NO_CANCEL,
        )
        .map_err(failed)
    }

    fn delete(&self) -> Result<()> {
        // libsecret passes over what is locked without an error, and the user would seem to be
        // signed out. So this has the keyring unlocked first, and looks again afterwards.
        look_up()?;
        libsecret::password_clear_sync(Some(&schema()), HashMap::from([ATTRIBUTE]), NO_CANCEL)
            .map_err(failed)?;
        if is_stored()? {
            return Err(SecretStoreError::Failed);
        }
        Ok(())
    }
}

/// Asks the user to unlock the keyring if it is locked.
fn look_up() -> Result<Option<glib::GString>> {
    libsecret::password_lookup_sync(Some(&schema()), HashMap::from([ATTRIBUTE]), NO_CANCEL)
        .map_err(failed)
}

/// Whether there is a session, locked or not.
fn is_stored() -> Result<bool> {
    let found = libsecret::password_search_sync(
        Some(&schema()),
        HashMap::from([ATTRIBUTE]),
        SearchFlags::NONE,
        NO_CANCEL,
    );
    Ok(!found.map_err(failed)?.is_empty())
}

fn schema() -> Schema {
    let (name, _) = ATTRIBUTE;
    Schema::new(
        crate::APP_ID,
        SchemaFlags::NONE,
        HashMap::from([(name, SchemaAttributeType::String)]),
    )
}

fn failed(_: glib::Error) -> SecretStoreError {
    SecretStoreError::Failed
}

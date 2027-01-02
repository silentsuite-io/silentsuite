//! Keeps the session in the keyring of the desktop, through the Secret Service.

use std::collections::HashMap;

use gtk::{gio, glib};
use libsecret::{Schema, SchemaAttributeType, SchemaFlags, SearchFlags};
use silentsuite_core::{SecretStore, SecretStoreError};

/// There is one session, so what is looked for is always the same.
const ATTRIBUTE: (&str, &str) = ("kind", "session");
const SERVICE: &str = "org.freedesktop.secrets";
const NO_CANCEL: Option<&gio::Cancellable> = gio::Cancellable::NONE;

type Result<T> = std::result::Result<T, SecretStoreError>;

pub struct Keyring;

impl SecretStore for Keyring {
    fn load(&self) -> Result<Option<Vec<u8>>> {
        unless_there_is_none(read())
    }

    fn save(&self, secret: Vec<u8>) -> Result<()> {
        // The Secret Service is made for text.
        let text = glib::base64_encode(&secret);
        let keyring = Some(libsecret::COLLECTION_DEFAULT.as_str());
        libsecret::password_store_sync(
            Some(&schema()),
            HashMap::from([ATTRIBUTE]),
            keyring,
            crate::app::NAME,
            &text,
            NO_CANCEL,
        )
        .map_err(failed)
    }

    fn delete(&self) -> Result<()> {
        unless_there_is_none(remove())
    }
}

/// A desktop without a keyring has nothing stored. That is no error, or the user could never sign
/// out there. A keyring that is locked or does not work is one: it may have a session.
fn unless_there_is_none<T: Default>(result: Result<T>) -> Result<T> {
    if result.is_err() && !has_keyring() {
        return Ok(T::default());
    }
    result
}

/// Whether there is a Secret Service, running or to be started when it is needed.
fn has_keyring() -> bool {
    let Ok(bus) = gio::bus_get_sync(gio::BusType::Session, NO_CANCEL) else {
        return false;
    };
    ["ListNames", "ListActivatableNames"].iter().any(|method| {
        let names = bus.call_sync(
            Some("org.freedesktop.DBus"),
            "/org/freedesktop/DBus",
            "org.freedesktop.DBus",
            method,
            None,
            None,
            gio::DBusCallFlags::NONE,
            -1,
            NO_CANCEL,
        );
        let names = names.ok().and_then(|names| names.get::<(Vec<String>,)>());
        // If the bus does not say, there may be one.
        names.is_none_or(|(names,)| names.iter().any(|name| name == SERVICE))
    })
}

fn read() -> Result<Option<Vec<u8>>> {
    match look_up()? {
        Some(secret) => Ok(Some(glib::base64_decode(&secret))),
        // Also when the user does not unlock the keyring.
        None if is_stored()? => Err(SecretStoreError::Failed),
        None => Ok(None),
    }
}

fn remove() -> Result<()> {
    // libsecret passes over what is locked without an error, and the user would seem to be signed
    // out. So this has the keyring unlocked first, and looks again afterwards.
    look_up()?;
    libsecret::password_clear_sync(Some(&schema()), HashMap::from([ATTRIBUTE]), NO_CANCEL)
        .map_err(failed)?;
    if is_stored()? {
        return Err(SecretStoreError::Failed);
    }
    Ok(())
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
        crate::app::ID,
        SchemaFlags::NONE,
        HashMap::from([(name, SchemaAttributeType::String)]),
    )
}

fn failed(_: glib::Error) -> SecretStoreError {
    SecretStoreError::Failed
}

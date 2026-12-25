//! Only for the trial on Windows, where the demo never asks for a session.

use silentsuite_core::{SecretStore, SecretStoreError};

pub struct Keyring;

impl SecretStore for Keyring {
    fn load(&self) -> Result<Option<Vec<u8>>, SecretStoreError> {
        Err(SecretStoreError::Failed)
    }

    fn save(&self, _: Vec<u8>) -> Result<(), SecretStoreError> {
        Err(SecretStoreError::Failed)
    }

    fn delete(&self) -> Result<(), SecretStoreError> {
        Err(SecretStoreError::Failed)
    }
}

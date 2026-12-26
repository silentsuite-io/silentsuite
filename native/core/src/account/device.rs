//! Account-specific preferences never sent to the server.
use super::*;

const DEVICE: &str = "silentsuite.local.device.v1";
type Choices = BTreeMap<String, String>;

fn unavailable() -> CoreError {
    internal("the device preferences cannot be opened or saved")
}

impl RealAccount {
    fn choices(&self) -> Result<Choices> {
        let open = self.opened()?;
        if open.due.is_none() {
            return Err(CoreError::SessionEnded);
        }
        if lock(&self.view).is_locked || Wipes::is_marked(open.copy.file()) {
            return Err(CoreError::AccessUnconfirmed);
        }
        if !open.kept.is_saved.get() {
            return Ok(open.device.clone());
        }
        let path = open.copy.file().with_extension("device");
        let text = match std::fs::read_to_string(path) {
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(Choices::new()),
            result => result.map_err(|_| unavailable())?,
        };
        // Never replace a file we could not read. A queue record cannot serve as preferences.
        contained(|| {
            let bytes = etebase::utils::from_base64(&text).ok()?;
            let manager = open.account.collection_manager().ok()?;
            let record = manager.cache_load(&bytes).ok()?;
            if !record.verify().ok()? || record.collection_type().ok()? != DEVICE {
                return None;
            }
            serde_json::from_slice(&record.content().ok()?).ok()
        })
        .flatten()
        .ok_or_else(unavailable)
    }

    pub(crate) fn device_value(&self, name: &str) -> Result<Option<String>> {
        Ok(self.choices()?.remove(name))
    }

    pub(crate) fn set_device_value(&mut self, name: String, value: Option<String>) -> Result<()> {
        let mut choices = self.choices()?;
        crate::set_choice(&mut choices, name, value);
        let open = self.open.as_mut().ok_or(CoreError::NotSignedIn)?;
        if !open.kept.is_saved.get() {
            open.device = choices;
            return Ok(());
        }
        let content = serde_json::to_vec(&choices).map_err(|_| unavailable())?;
        let manager = open
            .account
            .collection_manager()
            .map_err(|_| unavailable())?;
        let record = manager
            .create_raw(DEVICE, &[], &content)
            .and_then(|sealed| manager.cache_save_with_content(&sealed))
            .and_then(|bytes| etebase::utils::to_base64(&bytes))
            .map_err(|_| unavailable())?;
        let path = open.copy.file().with_extension("device");
        files::replace(&path, &record).map_err(|_| unavailable())
    }
}

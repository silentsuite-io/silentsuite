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
        let mut choices = self.choices()?;
        lock(&self.view).device = Some(choices.clone());
        Ok(choices.remove(name))
    }

    pub(crate) fn set_device_value(&mut self, name: String, value: Option<String>) -> Result<()> {
        let mut choices = self.choices()?;
        crate::set_choice(&mut choices, name, value);
        let open = self.open.as_mut().ok_or(CoreError::NotSignedIn)?;
        if !open.kept.is_saved.get() {
            open.device = choices.clone();
            lock(&self.view).device = Some(choices);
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
        files::replace(&path, &record).map_err(|_| unavailable())?;
        lock(&self.view).device = Some(choices);
        Ok(())
    }
}

impl RealAccount {
    pub(crate) fn set_offline_copy(&mut self, keep: bool) -> Result<()> {
        let open = self.open.as_mut().ok_or(CoreError::NotSignedIn)?;
        if open.due.is_none() {
            return Err(CoreError::SessionEnded);
        }
        if open.is_locked() || Wipes::is_marked(open.copy.file()) {
            return Err(CoreError::AccessUnconfirmed);
        }
        if !open.kept.is_saved.get() {
            return Err(invalid("remember the account first"));
        }
        // The worker serializes this transaction with incoming pages and outgoing
        // changes. Save each cursor with its data, never a cursor on its own.
        let (behind, last) = {
            let view = lock(&self.view);
            (view.behind.clone(), view.sync.last_synced)
        };
        let collections = &open.collections;
        let account = &open.account;
        let stoken = open.stoken.as_deref();
        let result = open.copy.switch(keep, |writer| {
            let manager = account.collection_manager().map_err(not_encoded)?;
            for (id, synced) in collections {
                let bytes = manager.cache_save_with_content(&synced.collection);
                writer.put_collection(id, &bytes.map_err(not_encoded)?)?;
                // Keep every readable item already visited in this scan. A
                // later page may advance the cursor without sending them again.
                let items = manager
                    .item_manager(&synced.collection)
                    .map_err(not_encoded)?;
                write_items(
                    writer,
                    &items,
                    synced,
                    synced
                        .items
                        .keys()
                        .filter(|key| !synced.unseen.contains(*key))
                        .map(String::as_str),
                )?;
                if !synced.unreadable.is_empty() || !synced.unseen.is_empty() {
                    writer.set_read(id, None, false)?;
                    continue;
                }
                let done = behind.as_ref().is_some_and(|ids| !ids.contains(id));
                writer.set_read(id, synced.stoken.as_deref(), done)?;
            }
            if let Some(at) = last.and_then(|t| t.duration_since(SystemTime::UNIX_EPOCH).ok()) {
                writer.set_last_synced(at.as_millis() as i64)?;
            }
            writer.set_list_stoken(stoken)
        });
        self.show_state();
        result.map_err(|_| internal("the offline copy could not be changed"))
    }
}

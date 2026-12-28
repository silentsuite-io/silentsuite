//! A first import is offered only after a complete, empty sync. Never use an
//! empty page in the UI as evidence that the account itself is empty.
use super::*;
use crate::admission::Plan;
use crate::transport::Method;

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct Selection {
    revision: u64,
    owned_collections: Vec<String>,
    incoming_collections: Vec<String>,
    editable_collections: Vec<String>,
}

impl Selection {
    fn owned_destinations(self, free: bool) -> Result<BTreeSet<String>> {
        let owned: BTreeSet<_> = self.owned_collections.into_iter().collect();
        let incoming: BTreeSet<_> = self.incoming_collections.into_iter().collect();
        let mut editable = BTreeSet::new();
        if self.revision > (1 << 53) - 1
            || owned.contains("")
            || incoming.contains("")
            || !owned.is_disjoint(&incoming)
            || self.editable_collections.iter().any(|id| {
                (!owned.contains(id) && !incoming.contains(id)) || !editable.insert(id.clone())
            })
        {
            return Err(CoreError::AccessUnconfirmed);
        }
        // Hosted file imports only target personal lists. The server returns
        // Free slot choices even on Premium, where they do not restrict writes.
        if !free {
            return Ok(owned);
        }
        editable.retain(|id| owned.contains(id));
        Ok(editable)
    }
}

impl RealAccount {
    pub(crate) fn first_import(&mut self) -> Result<bool> {
        let open = self.opened()?;
        if !open.kept.is_saved.get()
            || !open.queue.is_empty()
            || open.import.is_some()
            || self.device_value("import.welcome")?.is_some()
        {
            return Ok(false);
        }
        {
            let view = lock(&self.view);
            if !view.connected.is_empty()
                || view.collections.values().any(|list| !list.items.is_empty())
                || open.collections.values().any(|list| {
                    !list.items.is_empty() || !list.unreadable.is_empty() || !list.unseen.is_empty()
                })
            {
                return Ok(false);
            }
        }
        Ok(!self.import_destinations()?.is_empty())
    }

    /// The file picker and each approved batch use the same permission check.
    /// No plan is queried on an own server. Notes have separate selection rules.
    pub(crate) fn import_destinations(&mut self) -> Result<Vec<String>> {
        let open = self.opened()?;
        let mut ids = Vec::new();
        {
            let view = lock(&self.view);
            if !open.is_connected
                || !open.is_read
                || !open.is_listed
                || open.due.is_none()
                || !open.kept.is_saved.get()
                || view.require_access().is_err()
                || view.sync.phase != SyncPhase::Idle
                || view.sync.last_synced.is_none()
                || view.behind.as_ref().is_none_or(|left| !left.is_empty())
                || open.copy.is_unread()
                || open.queue.has_unreadable()
            {
                return Ok(ids);
            }
            for (id, row) in &view.collections {
                let Some(list) = open.collections.get(id) else {
                    continue;
                };
                if row.kind != Kind::Note
                    && view.list_writable(row)
                    && list.unreadable.is_empty()
                    && list.unseen.is_empty()
                    && list.items.len() == row.items.len()
                    && !row.items.values().any(|item| item.is_damaged)
                    && !open.queue.shown().any(|change| change.calendar == *id)
                    && matches!(list.collection.verify(), Ok(true))
                    && list.collection.content().is_ok()
                {
                    ids.push(id.clone());
                }
            }
        }
        let plan = {
            let session = open.kept.signed_in.borrow();
            if !session.server.hosted || ids.is_empty() {
                return Ok(ids);
            }
            match session.admission.map(|a| a.plan) {
                Some(Plan::Free) => "free",
                Some(Plan::Premium) => "premium",
                _ => return Err(CoreError::AccessUnconfirmed),
            }
        };
        let usage = open.session.ask(Method::Get, "hosted-plan/");
        if open.session.has_ended() {
            return Err(self.report(&Failure::SessionEnded));
        }
        let confirmed = usage
            .ok()
            .filter(|reply| reply.status == 200)
            .and_then(|reply| serde_json::from_slice::<serde_json::Value>(&reply.body).ok())
            .is_some_and(|body| {
                body["plan"] == plan
                    && (plan != "free" || body["storagePercent"].as_u64().is_some_and(|n| n <= 100))
            });
        if !confirmed {
            return Err(CoreError::AccessUnconfirmed);
        }
        let choices = open.session.ask(Method::Get, "hosted-plan/selection/");
        if open.session.has_ended() {
            return Err(self.report(&Failure::SessionEnded));
        }
        let allowed = choices
            .ok()
            .filter(|reply| reply.status == 200)
            .and_then(|reply| serde_json::from_slice::<Selection>(&reply.body).ok())
            .ok_or(CoreError::AccessUnconfirmed)?
            .owned_destinations(plan == "free")?;
        ids.retain(|id| allowed.contains(id));
        Ok(ids)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::account::offline_tests::{event, Device};
    use crate::account::queue_tests::{on_server, started};

    #[test]
    fn only_a_complete_empty_account_gets_the_offer() {
        let device = Device::new(false);
        let mut account = started(&device);
        assert!(account.first_import().unwrap());
        assert_eq!(
            account.import_destinations().unwrap(),
            [device.calendar.as_str()]
        );
        assert!(!device
            .server
            .asked
            .borrow()
            .iter()
            .any(|path| path.contains("hosted-plan")));
        account
            .set_device_value("import.welcome".into(), Some("seen".into()))
            .unwrap();
        drop(account);
        assert!(!started(&device).first_import().unwrap());

        let populated = Device::new(false);
        populated.other.add(&populated.calendar, &event("Trip"));
        assert!(!started(&populated).first_import().unwrap());
        assert!(!populated.start_offline().first_import().unwrap());
    }

    #[test]
    fn premium_can_import_into_both_owned_calendars_without_free_slots() {
        let device = Device::new(true);
        let work = device.other.add_calendar("Work");
        let shared = device.other.add_calendar("Shared");
        let mut account = started(&device);
        let mut admission = crate::admission::tests::admission(false);
        admission.plan = Plan::Premium;
        account
            .opened()
            .unwrap()
            .kept
            .set_admission(Some(admission));
        device.server.premium.set(true);
        *device.server.selection.borrow_mut() = Ok(crate::transport::Answer {
            status: 200,
            body: serde_json::to_vec(&serde_json::json!({
                "revision": 8, "ownedCollections": [device.calendar, work],
                "incomingCollections": [shared], "editableCollections": [],
            }))
            .unwrap(),
            retry_after: None,
        });
        assert!(account.first_import().unwrap());
        let mut expected = [device.calendar.clone(), work.clone()];
        expected.sort();
        assert_eq!(account.import_destinations().unwrap(), expected);
        let file = ImportFile {
            name: "work.ics".into(),
            bytes: event("Planning").into_bytes(),
            modified_ms: None,
        };
        let preview = account
            .preview_import(ListKind::Event, work, vec![file], false)
            .unwrap();
        let result = account
            .import_step(&preview.id, Some(DuplicateChoice::Skip))
            .unwrap();
        assert_eq!(result.saved, 1);
    }

    #[test]
    fn read_the_free_destination_again_before_writing() {
        let device = Device::new(true);
        let mut account = started(&device);
        let mut admission = crate::admission::tests::admission(false);
        admission.plan = Plan::Free;
        account
            .opened()
            .unwrap()
            .kept
            .set_admission(Some(admission));
        let id = device.calendar.clone();
        let choose = |ids: &[&str]| {
            *device.server.selection.borrow_mut() = Ok(crate::transport::Answer {
                status: 200,
                body: serde_json::to_vec(&serde_json::json!({
                    "revision": 8, "ownedCollections": [id], "incomingCollections": [],
                    "editableCollections": ids,
                }))
                .unwrap(),
                retry_after: None,
            });
        };
        assert!(account.first_import().is_err());
        choose(&[]);
        assert!(!account.first_import().unwrap());
        choose(&[&id]);
        assert!(account.first_import().unwrap());
        let file = || ImportFile {
            name: "work.ics".into(),
            bytes: event("Planning").into_bytes(),
            modified_ms: None,
        };
        let preview = account
            .preview_import(ListKind::Event, id.clone(), vec![file()], false)
            .unwrap();
        choose(&[]);
        assert!(matches!(
            account.import_step(&preview.id, Some(DuplicateChoice::Skip)),
            Err(CoreError::ReadOnly)
        ));
        assert!(on_server(&device).is_empty());
        choose(&[&id]);
        let preview = account
            .preview_import(ListKind::Event, id.clone(), vec![file()], false)
            .unwrap();
        let result = account
            .import_step(&preview.id, Some(DuplicateChoice::Skip))
            .unwrap();
        assert_eq!(result.saved, 1);
        assert_eq!(on_server(&device), ["Planning"]);
        assert!(!account.first_import().unwrap());
    }
}

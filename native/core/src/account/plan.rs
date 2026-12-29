//! The server sees opaque IDs and the client knows the collection names.
//! A new choice pauses the previous one, so send only a reviewed revision.
mod notes;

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
    fn owned_destinations(&self, free: bool) -> Result<BTreeSet<String>> {
        let owned: BTreeSet<_> = self.owned_collections.iter().cloned().collect();
        let incoming: BTreeSet<_> = self.incoming_collections.iter().cloned().collect();
        let mut editable = BTreeSet::new();
        if self.revision > (1 << 53) - 1
            || owned.len() != self.owned_collections.len()
            || incoming.len() != self.incoming_collections.len()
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
    pub(super) fn plan_destinations(
        &mut self,
        plan: &str,
        include_shared: bool,
    ) -> Result<BTreeSet<String>> {
        let selection = self.selection(plan)?;
        // Validate the entire selection, including incoming and paused IDs.
        let mut allowed = selection.owned_destinations(plan == "free")?;
        if include_shared {
            if plan == "free" {
                allowed.extend(selection.editable_collections);
            } else {
                allowed.extend(selection.incoming_collections);
            }
        }
        Ok(allowed)
    }

    fn selection(&mut self, plan: &str) -> Result<Selection> {
        let open = self.opened()?;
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
        choices
            .ok()
            .filter(|reply| reply.status == 200)
            .and_then(|reply| serde_json::from_slice::<Selection>(&reply.body).ok())
            .ok_or(CoreError::AccessUnconfirmed)
    }

    fn free_selection(&mut self, session: &SessionState) -> Result<Selection> {
        let open = self.opened()?;
        {
            let view = lock(&self.view);
            view.require_access()?;
            if &view.session != session || open.due.is_none() {
                return Err(CoreError::SessionEnded);
            }
            let login = open.kept.signed_in.borrow();
            if !login.server.hosted || login.admission.map(|a| a.plan) != Some(Plan::Free) {
                return Err(CoreError::AccessUnconfirmed);
            }
            if !open.is_connected
                || !open.is_read
                || !open.is_listed
                || view.sync.phase != SyncPhase::Idle
                || view.sync.last_synced.is_none()
                || view.behind.as_ref().is_none_or(|left| !left.is_empty())
            {
                return Err(CoreError::AccessUnconfirmed);
            }
        }
        self.selection("free")
    }

    pub(crate) fn free_lists(&mut self, session: &SessionState) -> Result<FreeLists> {
        let selection = self.free_selection(session)?;
        let owned = selection.owned_destinations(false)?;
        let open = self.opened()?;
        let view = lock(&self.view);
        let editable: BTreeSet<_> = selection.editable_collections.iter().collect();
        let mut lists = Vec::new();
        let mut selected_groups = Vec::new();
        for (id, row) in &view.collections {
            if !owned.contains(id) {
                continue;
            }
            let list = open
                .collections
                .get(id)
                .ok_or(CoreError::AccessUnconfirmed)?;
            if row.kind == Kind::Event && birthdays(&list.collection).is_some() {
                continue;
            }
            let kind = match row.kind {
                Kind::Event => ListKind::Event,
                Kind::Task => ListKind::Task,
                Kind::Contact => ListKind::Contact,
                Kind::Note => ListKind::Note,
            };
            let selected = editable.contains(id);
            if selected {
                if selected_groups.contains(&kind) {
                    return Err(CoreError::AccessUnconfirmed);
                }
                selected_groups.push(kind);
            }
            lists.push(PlanList {
                id: id.clone(),
                name: row.name.clone(),
                owned_kind: Some(kind),
                selected,
            });
        }
        // The server omits paused shares from sync. Keep their place in server
        // order for numbered fallback names, and ignore cached former shares.
        let mut chosen = false;
        for id in &selection.incoming_collections {
            let selected = editable.contains(id);
            if selected && chosen {
                return Err(CoreError::AccessUnconfirmed);
            }
            chosen |= selected;
            lists.push(PlanList {
                id: id.clone(),
                name: view
                    .collections
                    .get(id)
                    .map(|row| row.name.clone())
                    .unwrap_or_default(),
                owned_kind: None,
                selected,
            });
        }
        Ok(FreeLists {
            revision: selection.revision,
            lists,
            limited_to: open.queue.plan_destination().map(str::to_owned),
        })
    }

    pub(crate) fn choose_free_list(
        &mut self,
        session: &SessionState,
        revision: u64,
        id: &str,
    ) -> Result<ListStatus> {
        let choices = self.free_lists(session)?;
        if choices.revision != revision {
            return Ok(ListStatus::Conflict);
        }
        let target = choices
            .lists
            .iter()
            .find(|list| list.id == id)
            .ok_or(CoreError::NotFound)?;
        if target.selected {
            return Ok(ListStatus::Done);
        }
        let open = self.opened()?;
        // Switching pauses the old list immediately. Do not strand unsent work.
        if open.copy.is_unread() || open.import.is_some() {
            return Err(CoreError::AccessUnconfirmed);
        }
        if !open.queue.is_empty() && choices.limited_to.as_deref() != Some(id) {
            return Err(CoreError::WaitingChanges {
                count: open.queue.count().max(1) as i32,
            });
        }
        let body = serde_json::to_vec(&serde_json::json!({
            "editableCollection": id,
            "revision": revision,
        }))
        .map_err(|_| internal("cannot encode list choice"))?;
        let result = open.session.ask_json(Method::Post, "hosted-plan/", &body);
        if open.session.has_ended() {
            return Err(self.report(&Failure::SessionEnded));
        }
        let status = match result {
            Ok(reply) if reply.status == 204 => ListStatus::Done,
            Ok(reply) if reply.status == 409 => ListStatus::Conflict,
            Ok(reply) if matches!(reply.status, 400 | 403 | 404 | 422) => ListStatus::Refused,
            Err(crate::transport::NoAnswer::NotSent) => return Err(self.report(&Failure::Offline)),
            _ => ListStatus::Unconfirmed,
        };
        if matches!(status, ListStatus::Done | ListStatus::Unconfirmed) {
            self.sync_now()?;
        }
        Ok(status)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::account::offline_tests::Device;
    use crate::account::queue_tests::started;

    fn free_pair() -> (Device, RealAccount, SessionState, String) {
        let device = Device::new(true);
        let work = device.other.add_calendar("Work");
        let mut account = started(&device);
        let mut admission = crate::admission::tests::admission(false);
        admission.plan = Plan::Free;
        account
            .opened()
            .unwrap()
            .kept
            .set_admission(Some(admission));
        *device.server.selection.borrow_mut() = Ok(crate::transport::Answer {
            status: 200,
            body: serde_json::to_vec(&serde_json::json!({
                "revision": 8, "ownedCollections": [device.calendar, work],
                "incomingCollections": [], "editableCollections": [device.calendar],
            }))
            .unwrap(),
            retry_after: None,
        });
        let owner = lock(&account.view).session.clone();
        let choices = account.free_lists(&owner).unwrap();
        assert_eq!(choices.revision, 8);
        assert_eq!(choices.lists.len(), 2);
        let target = choices.lists.iter().find(|row| row.id == work).unwrap();
        assert_eq!(target.name, "Work");
        assert!(!target.selected);
        assert_eq!(target.owned_kind, Some(ListKind::Event));
        (device, account, owner, work)
    }

    #[test]
    fn only_a_current_free_choice_can_switch_lists() {
        let (device, mut account, owner, work) = free_pair();
        assert!(account
            .choose_free_list(&SessionState::SignedOut, 8, &work)
            .is_err());
        assert_eq!(
            account.choose_free_list(&owner, 7, &work).unwrap(),
            ListStatus::Conflict
        );
        assert!(account.choose_free_list(&owner, 8, "missing").is_err());
        assert_eq!(
            account
                .choose_free_list(&owner, 8, &device.calendar)
                .unwrap(),
            ListStatus::Done
        );
        device.server.premium.set(true);
        assert!(account.choose_free_list(&owner, 8, &work).is_err());
        assert!(device.server.choices.borrow().is_empty());
        device.server.premium.set(false);
        *device.server.choice_reply.borrow_mut() = Ok(crate::transport::Answer {
            status: 204,
            body: Vec::new(),
            retry_after: None,
        });
        assert_eq!(
            account.choose_free_list(&owner, 8, &work).unwrap(),
            ListStatus::Done
        );
        assert_eq!(
            device.server.choices.borrow().as_slice(),
            [serde_json::json!({"revision": 8, "editableCollection": work})]
        );
    }

    #[test]
    fn choosing_the_paused_list_can_release_its_pending_work() {
        use crate::account::offline_tests::sync;
        use crate::account::queue_tests::{create, waits};

        let (device, mut account, owner, work) = free_pair();
        device.server.refuses.set(Some((403, "hosted_limit")));
        waits(create(&mut account, &work, "Swim"));
        let choices = account.free_lists(&owner).unwrap();
        assert_eq!(choices.limited_to.as_ref(), Some(&work));
        *device.server.choice_reply.borrow_mut() = crate::transport::script::answer(204, &[]);
        assert_eq!(
            account.choose_free_list(&owner, 8, &work).unwrap(),
            ListStatus::Done
        );
        device.server.refuses.set(None);
        assert_eq!(sync(&mut account), SyncPhase::Idle);
        assert!(account.opened().unwrap().queue.is_empty());
        let events = device.other.contents(&work);
        assert_eq!(events.len(), 1);
        assert!(events.values().next().unwrap().contains("SUMMARY:Swim"));
    }

    #[test]
    fn choosing_the_list_releases_a_series_and_its_dependent_edit() {
        use crate::account::offline_tests::sync;
        use crate::account::queue_tests::{details, draft, entries, shown, waits};

        let (device, mut account, owner, work) = free_pair();
        device.server.refuses.set(Some((403, "hosted_limit")));
        let mut series = draft(&work, "Swim");
        series.repeat = RepeatRule::Every {
            frequency: RepeatFrequency::Weekly,
            interval: 1,
            weekdays: Vec::new(),
            ends: RepeatEnd::AfterCount { count: 4 },
        };
        waits(account.create_event(&series, None));
        let one = shown(&account, "Swim");
        let mut changed = details(&account, &one.id).unwrap().draft;
        changed.title = "Dive".into();
        waits(account.update_event(
            &one.id,
            &one.revision,
            &changed,
            EditScope::ThisOccurrence,
            None,
        ));
        assert_eq!(sync(&mut account), SyncPhase::Idle);
        let pending = entries(&account);
        assert_eq!(pending.len(), 2);
        assert!(pending
            .iter()
            .all(|c| c.waiting_reason == Some(RefusalReason::PlanLimit)));
        let choices = account.free_lists(&owner).unwrap();
        assert_eq!(choices.limited_to.as_ref(), Some(&work));
        *device.server.choice_reply.borrow_mut() = crate::transport::script::answer(204, &[]);
        assert_eq!(
            account.choose_free_list(&owner, 8, &work).unwrap(),
            ListStatus::Done
        );
        device.server.refuses.set(None);
        assert_eq!(sync(&mut account), SyncPhase::Idle);
        assert!(entries(&account).is_empty());
        let events = device.other.contents(&work);
        assert_eq!(events.len(), 2);
        assert!(events.values().any(|text| text.contains("SUMMARY:Swim")));
        assert!(events.values().any(|text| text.contains("SUMMARY:Dive")));
    }

    #[test]
    fn a_choice_must_not_pause_other_pending_work() {
        use crate::account::queue_tests::{create, waits};

        let (device, mut account, owner, work) = free_pair();
        device.server.refuses.set(Some((403, "hosted_limit")));
        waits(create(&mut account, &work, "Swim"));
        waits(create(&mut account, &device.calendar, "Walk"));
        assert!(account.free_lists(&owner).unwrap().limited_to.is_none());
        assert!(matches!(
            account.choose_free_list(&owner, 8, &work),
            Err(CoreError::WaitingChanges { count: 2 })
        ));
        assert!(device.server.choices.borrow().is_empty());
    }

    #[test]
    fn an_unanswered_choice_is_not_replayed_by_sync() {
        let (device, mut account, owner, work) = free_pair();
        *device.server.choice_reply.borrow_mut() = Err(crate::transport::NoAnswer::Unanswered);
        assert_eq!(
            account.choose_free_list(&owner, 8, &work).unwrap(),
            ListStatus::Unconfirmed
        );
        crate::account::offline_tests::sync(&mut account);
        assert_eq!(device.server.choices.borrow().len(), 1);
    }

    #[test]
    fn conflicts_and_refusals_do_not_replace_the_server_choice() {
        let (device, mut account, owner, work) = free_pair();
        for (code, expected) in [(409, ListStatus::Conflict), (403, ListStatus::Refused)] {
            // The server returns a MessagePack error even for a JSON request.
            // A bare 409 could instead come from a proxy.
            let reason = if code == 409 {
                "stale_selection"
            } else {
                "plan_limit"
            };
            *device.server.choice_reply.borrow_mut() =
                crate::transport::script::answer(code, &[("code", reason)]);
            assert_eq!(
                account.choose_free_list(&owner, 8, &work).unwrap(),
                expected
            );
            let fresh = account.free_lists(&owner).unwrap();
            assert!(fresh
                .lists
                .iter()
                .any(|row| row.id == device.calendar && row.selected));
        }
    }

    #[test]
    fn ambiguous_groups_cannot_be_chosen() {
        let (device, mut account, owner, work) = free_pair();
        for (incoming, editable) in [
            (vec![], vec![device.calendar.as_str(), work.as_str()]),
            (vec!["one", "two"], vec!["one", "two"]),
        ] {
            *device.server.selection.borrow_mut() = Ok(crate::transport::Answer {
                status: 200,
                body: serde_json::to_vec(&serde_json::json!({
                    "revision": 8, "ownedCollections": [device.calendar, work],
                    "incomingCollections": incoming, "editableCollections": editable,
                }))
                .unwrap(),
                retry_after: None,
            });
            assert!(account.choose_free_list(&owner, 8, &work).is_err());
        }
        assert!(device.server.choices.borrow().is_empty());
    }

    #[test]
    fn a_paused_share_does_not_block_an_owned_choice() {
        let (device, mut account, owner, work) = free_pair();
        *device.server.selection.borrow_mut() = Ok(crate::transport::Answer {
            status: 200,
            body: serde_json::to_vec(&serde_json::json!({
                "revision": 8, "ownedCollections": [work],
                "incomingCollections": ["unlisted"], "editableCollections": [],
            }))
            .unwrap(),
            retry_after: None,
        });
        let choices = account.free_lists(&owner).unwrap();
        assert_eq!(choices.lists.len(), 2);
        let share = &choices.lists[1];
        assert_eq!(share.id, "unlisted");
        assert!(share.name.is_empty() && share.owned_kind.is_none());
        *device.server.choice_reply.borrow_mut() = crate::transport::script::answer(204, &[]);
        assert_eq!(
            account.choose_free_list(&owner, 8, &work).unwrap(),
            ListStatus::Done
        );
        assert_eq!(device.server.choices.borrow().len(), 1);
    }

    #[test]
    fn switching_lists_waits_for_an_import_review_to_close() {
        let (device, mut account, owner, work) = free_pair();
        let file = ImportFile {
            name: "work.ics".into(),
            bytes: crate::account::offline_tests::event("Planning").into_bytes(),
            modified_ms: None,
        };
        account
            .preview_import(ListKind::Event, device.calendar.clone(), vec![file], false)
            .unwrap();
        assert!(matches!(
            account.choose_free_list(&owner, 8, &work),
            Err(CoreError::AccessUnconfirmed)
        ));
        assert!(device.server.choices.borrow().is_empty());
    }

    fn free_notebook() -> (Device, RealAccount, SessionState, String) {
        notebook_with_extra(serde_json::json!({"type": "attachment"}))
    }

    fn notebook_with_extra(meta: serde_json::Value) -> (Device, RealAccount, SessionState, String) {
        let device = Device::new(true);
        let book = device.other.add_collection(Kind::Note, "Ideas");
        let extra = device.other.add(&book, "Extra");
        let bytes = rmp_serde::to_vec_named(&meta).unwrap();
        device
            .other
            .change(&book, &extra, |item| item.set_meta_raw(&bytes).unwrap());
        device
            .other
            .add_all(&book, (0..11).map(|i| format!("Draft {i}")));
        let account = started(&device);
        let owner = lock(&account.view).session.clone();
        let mut admission = crate::admission::tests::admission(false);
        admission.plan = Plan::Free;
        account
            .opened()
            .unwrap()
            .kept
            .set_admission(Some(admission));
        publish_owned(&device, &[&device.calendar, &book]);
        (device, account, owner, book)
    }

    fn publish_owned(device: &Device, ids: &[&str]) {
        *device.server.selection.borrow_mut() = Ok(crate::transport::Answer {
            status: 200,
            body: serde_json::to_vec(&serde_json::json!({
                "revision": 8, "ownedCollections": ids,
                "incomingCollections": [], "editableCollections": ids,
            }))
            .unwrap(),
            retry_after: None,
        });
    }

    #[test]
    fn only_the_first_preferences_creation_can_advance_the_reviewed_revision() {
        for revision in [9, 10] {
            let (device, mut account, owner, _) = free_notebook();
            let initial = account.free_notes(&owner).unwrap();
            let selected = vec![initial.notes[0].id.clone()];
            device.server.revision_after_create.set(Some(revision));
            *device.server.members.borrow_mut() = crate::sign_in::tests::encoded(
                200,
                &serde_json::json!({
                    "data": [{"username": "ada", "accessLevel": 1}],
                    "iterator": null, "done": true,
                }),
            );
            let saved = account
                .choose_free_notes(&owner, initial.revision, None, selected)
                .unwrap();
            let remote = account
                .opened()
                .unwrap()
                .read_records(settings::KIND)
                .unwrap_or_else(|_| panic!("cannot read preferences"));
            assert_eq!(remote.roots.len(), 1);
            if revision == 9 {
                assert_eq!(saved, ListStatus::Done);
                assert_eq!(remote.choices.len(), 1);
                assert!(account.free_notes(&owner).unwrap().notes[0].selected);
            } else {
                assert_eq!(saved, ListStatus::Conflict);
                assert!(remote.choices.is_empty());
            }
        }
    }

    fn no_preferences(account: &RealAccount) {
        let remote = account
            .opened()
            .unwrap()
            .read_records(settings::KIND)
            .unwrap_or_else(|_| panic!("cannot read preferences"));
        assert!(remote.roots.is_empty());
    }

    #[test]
    fn only_a_known_non_note_can_be_excluded_from_the_inventory() {
        let (_device, mut account, owner, _) = free_notebook();
        assert_eq!(account.free_notes(&owner).unwrap().notes.len(), 11);
        let (_device, mut account, owner, _) = notebook_with_extra(serde_json::json!({"type": 42}));
        assert!(matches!(
            account.free_notes(&owner),
            Err(CoreError::AccessUnconfirmed)
        ));
        no_preferences(&account);
    }

    #[test]
    fn pending_changes_block_the_first_note_choice() {
        let (_device, mut account, owner, _) = free_notebook();
        let initial = account.free_notes(&owner).unwrap();
        let selected = vec![initial.notes[0].id.clone()];
        let open = account.open.as_mut().unwrap();
        open.queue.add(crate::queue::Change::unreadable(0));
        assert!(matches!(
            account.choose_free_notes(&owner, initial.revision, None, selected),
            Err(CoreError::WaitingChanges { count: 1 })
        ));
        no_preferences(&account);
    }

    #[test]
    fn stale_inventory_blocks_the_first_note_choice() {
        let (device, mut account, owner, book) = free_notebook();
        let initial = account.free_notes(&owner).unwrap();
        device.other.add(&book, "Just added");
        let selected = vec![initial.notes[0].id.clone()];
        assert!(matches!(
            account.choose_free_notes(&owner, initial.revision, None, selected),
            Err(CoreError::AccessUnconfirmed)
        ));
        no_preferences(&account);
    }

    #[test]
    fn note_choice_requires_private_preferences_and_a_current_revision() {
        let (device, mut account, owner, book) = free_notebook();
        let preferences = |account: &RealAccount| {
            let remote = account
                .opened()
                .unwrap()
                .read_records(settings::KIND)
                .unwrap_or_else(|_| panic!("cannot read preferences"));
            assert!(remote.choices.is_empty());
            remote.roots
        };
        let initial = account.free_notes(&owner).unwrap();
        assert_eq!(initial.notes.len(), 11);
        let selected = vec![initial.notes[0].id.clone()];
        assert_eq!(
            account
                .choose_free_notes(&owner, 7, None, selected.clone())
                .unwrap(),
            ListStatus::Conflict
        );
        assert!(preferences(&account).is_empty());

        // The server has not yet included the new root in the owned set.
        // Leave it empty and refuse a second create even on a fresh request.
        for _ in 0..2 {
            assert!(matches!(
                account.choose_free_notes(&owner, 8, None, selected.clone()),
                Err(CoreError::AccessUnconfirmed)
            ));
        }
        let roots = preferences(&account);
        assert_eq!(roots.len(), 1);
        let prefs = roots.into_keys().next().unwrap();
        device.server.set_access(&prefs, 1);
        device.server.set_token(&prefs);
        publish_owned(&device, &[&device.calendar, &book, &prefs]);
        let members = |done: bool, names: &[&str]| {
            let rows: Vec<_> = names
                .iter()
                .map(|name| {
                    serde_json::json!({
                        "username": name, "accessLevel": 1,
                    })
                })
                .collect();
            *device.server.members.borrow_mut() = crate::sign_in::tests::encoded(
                200,
                &serde_json::json!({"data": rows, "iterator": null, "done": done}),
            );
        };
        for (done, names) in [
            (false, vec!["ada"]),
            (true, vec!["other"]),
            (true, vec!["ada", "other"]),
        ] {
            members(done, &names);
            assert_eq!(
                account
                    .choose_free_notes(&owner, 8, None, selected.clone())
                    .unwrap(),
                ListStatus::Refused
            );
        }
        members(true, &["ada"]);
        device.server.asked.borrow_mut().clear();
        assert_eq!(
            account
                .choose_free_notes(&owner, 8, None, selected)
                .unwrap(),
            ListStatus::Done
        );
        assert_eq!(
            account.choose_free_notes(&owner, 8, None, vec![]).unwrap(),
            ListStatus::Conflict
        );
        let transaction = format!("/collection/{prefs}/item/transaction/");
        assert!(device
            .server
            .asked
            .borrow()
            .iter()
            .any(|url| { url.contains(&transaction) && url.contains("stoken=") }));
        let updated = account.free_notes(&owner).unwrap();
        assert!(updated.notes[0].selected);
        assert_eq!(
            account
                .choose_free_notes(&owner, 8, updated.note_revision, vec![])
                .unwrap(),
            ListStatus::Done
        );
        assert!(device.server.choices.borrow().is_empty());
    }

    #[test]
    fn an_own_server_never_receives_plan_requests() {
        let device = Device::new(false);
        let mut account = started(&device);
        let owner = lock(&account.view).session.clone();
        assert!(account.free_lists(&owner).is_err());
        assert!(account
            .choose_free_list(&owner, 8, &device.calendar)
            .is_err());
        assert!(!device
            .server
            .asked
            .borrow()
            .iter()
            .any(|path| path.contains("hosted-plan")));
    }
}

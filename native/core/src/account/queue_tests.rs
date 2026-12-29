//! Changes that wait: stored, sent later, taken or not.

use std::sync::atomic::Ordering;

use rusqlite::Connection;

use super::offline_tests::*;
use super::*;
use crate::admission::tests::summary;
use crate::store::Store;
use crate::test_server::{Loses, Other};

pub(super) const ALL: EditScope = EditScope::AllOccurrences;
const ONE: EditScope = EditScope::ThisOccurrence;
pub(super) const SAVED: Result<SaveResult> = Ok(SaveResult::Saved);
const DAY: i64 = 24 * 60 * 60 * 1000;

/// Everything in June.
fn occurrences(account: &RealAccount) -> Vec<Occurrence> {
    let first = CivilDate {
        year: 2026,
        month: 6,
        day: 1,
    };
    let days = lock(&account.view)
        .days(first, 30, "Europe/Berlin")
        .unwrap();
    days.into_iter().flat_map(|day| day.occurrences).collect()
}

pub(super) fn shown(account: &RealAccount, title: &str) -> Occurrence {
    let mut found = occurrences(account).into_iter();
    found.find(|one| one.title == title).unwrap()
}

pub(super) fn details(account: &RealAccount, id: &str) -> Result<EventDetails> {
    lock(&account.view).event_details(id, &TimeZone::system())
}

pub(super) fn entries(account: &RealAccount) -> Vec<WaitingChange> {
    lock(&account.view).waiting_changes()
}

/// Of the only entry.
fn entry(account: &RealAccount) -> Kept {
    let mut entries = entries(account);
    assert_eq!(entries.len(), 1);
    let entry = entries.remove(0);
    let WaitingContent::ForEvent {
        occurrence_id,
        revision,
        draft,
        schedule_replaced,
        ..
    } = entry.content
    else {
        panic!("{entry:?}");
    };
    Kept {
        change: entry.change_id,
        state: entry.state,
        occurrence_id,
        revision,
        draft: draft.unwrap(),
        is_replaced: schedule_replaced,
    }
}

struct Kept {
    change: String,
    state: WaitingState,
    occurrence_id: Option<String>,
    revision: Option<String>,
    draft: EventDraft,
    is_replaced: bool,
}

impl Kept {
    /// As an app saves it.
    fn save(&self, account: &mut RealAccount) -> Result<SaveResult> {
        let id = self.occurrence_id.as_deref().unwrap();
        let revision = self.revision.as_deref().unwrap();
        account.update_event(id, revision, &self.draft, ALL, Some(&self.change))
    }
}

pub(super) fn states(account: &RealAccount) -> Vec<WaitingState> {
    entries(account).iter().map(|entry| entry.state).collect()
}

pub(super) fn draft(calendar: &str, title: &str) -> EventDraft {
    let at = |hour| CivilDateTime {
        date: CivilDate {
            year: 2026,
            month: 6,
            day: 3,
        },
        hour,
        minute: 0,
        second: 0,
    };
    EventDraft {
        labels: None,
        reminders: None,
        calendar_id: calendar.to_owned(),
        title: title.to_owned(),
        location: String::new(),
        description: String::new(),
        span: EventSpan::Timed {
            start: at(10),
            end: at(11),
            zone: Some("Europe/Berlin".to_owned()),
        },
        repeat: RepeatRule::Never,
    }
}

pub(super) fn create(account: &mut RealAccount, calendar: &str, title: &str) -> Result<SaveResult> {
    account.create_event(&draft(calendar, title), None)
}

fn edit(
    account: &mut RealAccount,
    opened: &Occurrence,
    scope: EditScope,
    replaces: Option<&str>,
    change: impl FnOnce(&mut EventDraft),
) -> Result<SaveResult> {
    let mut draft = details(account, &opened.id)?.draft;
    change(&mut draft);
    account.update_event(&opened.id, &opened.revision, &draft, scope, replaces)
}

pub(super) fn rename(account: &mut RealAccount, title: &str, new: &str) -> Result<SaveResult> {
    let opened = shown(account, title);
    edit(account, &opened, ALL, None, |draft| {
        draft.title = new.to_owned();
    })
}

pub(super) fn waits(result: Result<SaveResult>) -> String {
    match result {
        Ok(SaveResult::Waiting { change_id }) => change_id,
        other => panic!("{other:?}"),
    }
}

pub(super) fn on_server(device: &Device) -> Vec<String> {
    let events = device.other.contents(&device.calendar);
    let title = |content: &String| {
        let mut lines = content.lines();
        let line = lines.find_map(|line| line.strip_prefix("SUMMARY:"));
        line.unwrap().to_owned()
    };
    let mut titles: Vec<String> = events.values().map(title).collect();
    titles.sort();
    titles
}

/// Signed in and up to date.
pub(super) fn started(device: &Device) -> RealAccount {
    device.line.loses.set(Loses::Nothing);
    let mut account = device.start();
    assert_eq!(sync(&mut account), SyncPhase::Idle);
    account
}

/// With one event on the server.
fn with_lunch() -> (Device, String) {
    let device = Device::new(false);
    let lunch = device.other.add(&device.calendar, &event("Lunch"));
    (device, lunch)
}

#[test]
fn labels_survive_folded_legacy_edits_and_an_offline_restart() {
    let (device, _) = with_lunch();
    device.sync_once();
    let mut account = device.start_offline();
    let lunch = shown(&account, "Lunch");
    waits(edit(&mut account, &lunch, ALL, None, |draft| {
        draft.labels = Some(vec!["Family".to_owned()]);
        draft.reminders = Some(vec![ReminderRow {
            stored_row: None,
            minutes: Some(15),
        }]);
    }));
    for title in ["Dinner", "Supper"] {
        let meal = occurrences(&account).remove(0);
        waits(edit(&mut account, &meal, ALL, None, |draft| {
            draft.title = title.into();
            draft.labels = None;
            draft.reminders = None;
        }));
    }
    drop(account);
    let mut account = device.start_offline();
    assert_eq!(shown(&account, "Supper").labels, ["Family"]);
    let suggest = |a: &RealAccount| lock(&a.view).label_suggestions("fam", &[]).unwrap();
    assert!(suggest(&account).is_empty());
    assert!(account.opened().unwrap().label_uses.is_empty());
    device.line.loses.set(Loses::Nothing);
    assert_eq!(sync(&mut account), SyncPhase::Idle);
    assert_eq!(suggest(&account), ["Family"]);
    let accepted = &account.opened().unwrap().label_uses;
    assert_eq!(accepted.len(), 1);
    assert_eq!(accepted[0].1, ["Family"]);
    let saved = device.other.contents(&device.calendar);
    assert_eq!(saved.len(), 1);
    let saved = saved.values().next().unwrap();
    assert!(saved.contains("CATEGORIES:Family"));
    assert_eq!(saved.matches("TRIGGER:-PT15M").count(), 1);
}

#[test]
fn changes_made_without_a_connection_are_sent_later() {
    let (device, _) = with_lunch();
    device.other.add(&device.calendar, &event("Old"));
    device.sync_once();
    let mut account = device.start_offline();
    waits(create(&mut account, &device.calendar, "Swim"));
    waits(rename(&mut account, "Lunch", "Dinner"));
    let old = shown(&account, "Old");
    waits(account.delete_event(&old.id, &old.revision, ALL, None));
    let is_shown = |account: &RealAccount| {
        assert_eq!(titles(account), ["Dinner", "Swim"]);
        assert!(occurrences(account).iter().all(|one| one.waiting));
        let entries = entries(account);
        assert!(entries.iter().all(|entry| entry.stored));
        assert_eq!(states(account), [WaitingState::Waiting; 3]);
        assert_eq!(lock(&account.view).sync.waiting_changes, 3);
        entries
    };
    let before = is_shown(&account);
    assert_eq!(sync(&mut account), SyncPhase::Offline);
    drop(account);
    let mut account = device.start_offline();
    assert_eq!(is_shown(&account), before);

    device.line.loses.set(Loses::Nothing);
    device.server.asked.borrow_mut().clear();
    assert_eq!(sync(&mut account), SyncPhase::Idle);
    // The calendar was not changed since the last list. No other collection was made.
    let asked = device.server.asked.borrow().clone();
    assert!(!asked.iter().any(|path| path == "/api/v1/collection/"));
    assert_eq!(on_server(&device), ["Dinner", "Swim"]);
    let is_done = |account: &RealAccount| {
        assert!(entries(account).is_empty());
        assert_eq!(titles(account), ["Dinner", "Swim"]);
        assert!(!occurrences(account).iter().any(|one| one.waiting));
    };
    is_done(&account);
    drop(account);
    is_done(&device.start_offline());
}

#[test]
fn a_change_without_an_answer_is_saved_once() {
    for lost in [Loses::Answers, Loses::Requests, Loses::Time] {
        let device = Device::new(false);
        let mut account = started(&device);
        device.line.loses.set(lost);
        let first = waits(create(&mut account, &device.calendar, "A"));
        let second = waits(rename(&mut account, "A", "B"));
        assert_ne!(first, second);
        let discarded = account.discard_change(&first);
        assert_eq!(discarded, Err(CoreError::WaitingChanges { count: 1 }));
        drop(account);
        let account = started(&device);
        assert!(entries(&account).is_empty());
        assert_eq!(on_server(&device), ["B"]);
        assert_eq!(titles(&account), ["B"]);
    }
}

#[test]
fn a_request_that_arrives_late_is_found() {
    let (device, lunch) = with_lunch();
    let mut account = started(&device);
    device.line.loses.set(Loses::Time);
    waits(rename(&mut account, "Lunch", "Mine"));
    // It arrives after the core has looked for it, and another client goes on from there.
    let (other, calendar) = (Other::new(&device.server), device.calendar.clone());
    let edit = move || other.edit(&calendar, &lunch, &event("Theirs"));
    *device.line.before_save.borrow_mut() = Some(Box::new(edit));
    device.line.loses.set(Loses::Nothing);
    assert_eq!(sync(&mut account), SyncPhase::Idle);
    assert!(entries(&account).is_empty());
    assert_eq!(titles(&account), ["Theirs"]);
}

#[test]
fn a_change_is_found_in_a_long_history() {
    let (device, lunch) = with_lunch();
    let mut account = started(&device);
    device.line.loses.set(Loses::Answers);
    waits(rename(&mut account, "Lunch", "Mine"));
    device.server.page.set(1);
    for title in ["B", "C", "Theirs"] {
        device.other.edit(&device.calendar, &lunch, &event(title));
    }
    device.line.loses.set(Loses::Nothing);
    assert_eq!(sync(&mut account), SyncPhase::Idle);
    assert!(entries(&account).is_empty());
    assert_eq!(titles(&account), ["Theirs"]);
}

#[test]
fn an_editor_that_was_open_while_its_change_was_sent_can_save() {
    let (device, lunch) = with_lunch();
    device.sync_once();
    let mut account = device.start_offline();
    waits(rename(&mut account, "Lunch", "Mine"));
    let opened = shown(&account, "Mine");
    device.line.loses.set(Loses::Nothing);
    assert_eq!(sync(&mut account), SyncPhase::Idle);
    let title = |title: &'static str| move |draft: &mut EventDraft| draft.title = title.to_owned();
    assert_eq!(edit(&mut account, &opened, ALL, None, title("B")), SAVED);
    // That was the version it was opened with.
    let again = edit(&mut account, &opened, ALL, None, title("C"));
    assert_eq!(again, Ok(SaveResult::Conflict));
    device
        .other
        .edit(&device.calendar, &lunch, &event("Theirs"));
    let late = rename(&mut account, "B", "D");
    assert_eq!(late, Ok(SaveResult::Conflict));
    assert!(entries(&account).is_empty());
    assert_eq!(on_server(&device), ["Theirs"]);
}

#[test]
fn a_kept_change_goes_only_when_the_new_one_is_taken() {
    let (device, lunch) = with_lunch();
    device.sync_once();
    let theirs = |title: &str| device.other.edit(&device.calendar, &lunch, &event(title));
    let mut account = device.start_offline();
    waits(rename(&mut account, "Lunch", "Mine"));
    theirs("One");
    device.line.loses.set(Loses::Nothing);
    assert_eq!(sync(&mut account), SyncPhase::Idle);
    assert_eq!(titles(&account), ["One"]);
    let kept = entry(&account);
    assert_eq!(kept.state, WaitingState::Conflict);
    assert_eq!(kept.draft.title, "Mine");
    assert_eq!(account.retry_change(&kept.change), Ok(SaveResult::Conflict));

    // Another client was faster, so the entry stays. Its version is another one after the sync.
    theirs("Two");
    assert_eq!(kept.save(&mut account), Ok(SaveResult::Conflict));
    assert_eq!(entry(&account).change, kept.change);
    assert_eq!(sync(&mut account), SyncPhase::Idle);
    assert_eq!(kept.save(&mut account), Ok(SaveResult::Conflict));
    device.server.refuses.set(Some((403, "hosted_limit")));
    let refused = entry(&account).save(&mut account);
    let reason = RefusalReason::PlanLimit;
    assert!(matches!(refused, Ok(SaveResult::Refused { reason: why, .. }) if why == reason));
    assert_eq!(entry(&account).change, kept.change);
    device.server.refuses.set(None);

    // Once the new one waits, only that is there.
    device.line.loses.set(Loses::Answers);
    let new = waits(entry(&account).save(&mut account));
    assert_ne!(new, kept.change);
    assert_eq!(entry(&account).change, new);
    let gone = account.retry_change(&kept.change);
    assert_eq!(gone, Err(CoreError::NotFound));
    drop(account);
    let account = started(&device);
    assert!(entries(&account).is_empty());
    assert_eq!(on_server(&device), ["Mine"]);
}

#[test]
fn a_kept_change_that_is_saved_goes_from_the_file_too() {
    let (device, lunch) = with_lunch();
    device.sync_once();
    let mut account = device.start_offline();
    waits(rename(&mut account, "Lunch", "Mine"));
    device.other.edit(&device.calendar, &lunch, &event("One"));
    drop(account);
    let mut account = started(&device);
    let kept = entry(&account);
    // As long as the event is there, it cannot become a second one.
    let created = account.create_event(&kept.draft, Some(&kept.change));
    assert_eq!(created, Ok(SaveResult::Conflict));
    assert_eq!(kept.save(&mut account), SAVED);
    drop(account);
    let account = device.start_offline();
    assert_eq!(
        (entries(&account), titles(&account)),
        (vec![], vec!["Mine".to_owned()])
    );
}

#[test]
fn a_kept_deletion_can_be_done_after_all() {
    let (device, lunch) = with_lunch();
    device.sync_once();
    let mut account = device.start_offline();
    let opened = shown(&account, "Lunch");
    waits(account.delete_event(&opened.id, &opened.revision, ALL, None));
    assert_eq!(titles(&account), nothing());
    let theirs = event("Theirs");
    device.other.edit(&device.calendar, &lunch, &theirs);
    drop(account);
    let mut account = started(&device);
    assert_eq!(titles(&account), ["Theirs"]);
    let entry = entries(&account).remove(0);
    assert_eq!(entry.state, WaitingState::Conflict);
    assert_eq!(entry.title, "Lunch");
    let WaitingContent::ForEvent {
        occurrence_id: Some(id),
        revision: Some(revision),
        scope: ALL,
        draft: None,
        schedule_replaced: false,
    } = entry.content.clone()
    else {
        panic!("{entry:?}");
    };
    let replaces = Some(entry.change_id.as_str());
    assert_eq!(account.delete_event(&id, &revision, ALL, replaces), SAVED);
    assert!(entries(&account).is_empty());
    assert_eq!(on_server(&device), nothing());
}

#[test]
fn a_chain_fails_together_also_after_a_restart() {
    let (device, lunch) = with_lunch();
    let mut account = started(&device);
    device.line.loses.set(Loses::Requests);
    let first = waits(rename(&mut account, "Lunch", "A"));
    let second = waits(rename(&mut account, "A", "B"));
    device
        .other
        .edit(&device.calendar, &lunch, &event("Theirs"));
    drop(account);
    let mut account = started(&device);
    assert_eq!(states(&account), [WaitingState::Conflict; 2]);
    assert_eq!(titles(&account), ["Theirs"]);
    account.discard_change(&first).unwrap();
    let left = entry(&account);
    assert_eq!(
        (left.change.clone(), left.draft.title.as_str()),
        (second, "B")
    );
    assert_eq!(left.save(&mut account), SAVED);
    assert!(entries(&account).is_empty());
    assert_eq!(on_server(&device), ["B"]);
}

#[test]
fn hosted_plan_limits_keep_online_and_offline_edits_pending_across_restart() {
    for offline in [false, true] {
        let device = Device::new(true);
        device.sync_once();
        let mut account = if offline {
            device.start_offline()
        } else {
            started(&device)
        };
        device.server.refuses.set(Some((403, "hosted_limit")));
        let id = waits(create(&mut account, &device.calendar, "Swim"));
        let check = |account: &RealAccount| {
            let pending = entries(account);
            assert_eq!(pending.len(), 1);
            let one = &pending[0];
            assert_eq!(one.change_id, id);
            assert_eq!(one.state, WaitingState::Waiting);
            assert_eq!(one.waiting_reason, Some(RefusalReason::PlanLimit));
            assert!(one.stored);
            assert_eq!(titles(account), ["Swim"]);
            let open = account.opened().unwrap();
            assert_eq!(open.queue.waiting().next().unwrap().tries, 0);
        };
        if !offline {
            check(&account);
        }
        device.line.loses.set(Loses::Nothing);
        for _ in 0..4 {
            assert_eq!(sync(&mut account), SyncPhase::Idle);
            check(&account);
        }
        drop(account);
        let mut account = device.start_offline();
        check(&account);
        device.line.loses.set(Loses::Nothing);
        assert_eq!(sync(&mut account), SyncPhase::Idle);
        device.server.refuses.set(None);
        assert_eq!(create(&mut account, &device.calendar, "Walk"), SAVED);
        assert_eq!(on_server(&device), ["Walk"]);
        assert_eq!(sync(&mut account), SyncPhase::Idle);
        assert!(entries(&account).is_empty());
        assert_eq!(on_server(&device), ["Swim", "Walk"]);
    }
}

#[test]
fn a_plan_limit_does_not_resolve_a_lost_reply() {
    let device = Device::new(true);
    let mut account = started(&device);
    device.server.refuses.set(Some((403, "hosted_limit")));
    waits(create(&mut account, &device.calendar, "Swim"));
    device.line.loses.set(Loses::Requests);
    sync(&mut account);
    assert_eq!(entries(&account)[0].waiting_reason, None);
    device.line.loses.set(Loses::Nothing);
    assert_eq!(sync(&mut account), SyncPhase::Idle);
    let pending = entries(&account);
    assert_eq!(pending[0].waiting_reason, Some(RefusalReason::PlanLimit));
    let queue = &account.opened().unwrap().queue;
    assert!(queue.waiting().next().unwrap().was_sent());
    assert!(queue.plan_destination().is_none());
    device.server.refuses.set(None);
    assert_eq!(sync(&mut account), SyncPhase::Idle);
    assert_eq!(on_server(&device), ["Swim"]);
}

#[test]
fn what_the_server_refuses_can_be_sent_again() {
    let device = Device::new(false);
    device.sync_once();
    for (status, code, expected) in [
        (403, "hosted_limit", RefusalReason::PlanLimit),
        (403, "no_write_access", RefusalReason::NotWritable),
        (400, "something", RefusalReason::Server),
    ] {
        let mut account = device.start_offline();
        let id = waits(create(&mut account, &device.calendar, code));
        device.server.refuses.set(Some((status, code)));
        device.line.loses.set(Loses::Nothing);
        assert_eq!(sync(&mut account), SyncPhase::Idle);
        let refused = WaitingState::Refused { reason: expected };
        assert_eq!(states(&account), [refused]);
        assert!(!titles(&account).contains(&code.to_owned()));
        // It does not try again by itself.
        device.server.refuses.set(None);
        assert_eq!(sync(&mut account), SyncPhase::Idle);
        assert_eq!(states(&account), [refused]);
        if expected == RefusalReason::Server {
            // Without a connection it waits for the next sync.
            device.line.loses.set(Loses::Everything);
            assert_eq!(waits(account.retry_change(&id)), id);
            device.line.loses.set(Loses::Nothing);
            assert_eq!(sync(&mut account), SyncPhase::Idle);
        } else {
            assert_eq!(account.retry_change(&id), SAVED);
        }
        assert!(entries(&account).is_empty());
        assert!(on_server(&device).contains(&code.to_owned()));
    }
}

#[test]
fn what_was_typed_for_a_lost_calendar_can_be_saved_in_another() {
    for is_removed in [false, true] {
        let (device, _) = with_lunch();
        let work = device.other.add_calendar("Work");
        device.sync_once();
        let mut account = device.start_offline();
        waits(rename(&mut account, "Lunch", "Mine"));
        if is_removed {
            device.server.remove(&device.calendar);
        } else {
            device.server.set_access(&device.calendar, 0);
        }
        device.line.loses.set(Loses::Nothing);
        assert_eq!(sync(&mut account), SyncPhase::Idle);
        let kept = entry(&account);
        let reason = RefusalReason::NotWritable;
        assert_eq!(kept.state, WaitingState::Refused { reason });
        assert_eq!(kept.revision, None);
        match details(&account, kept.occurrence_id.as_deref().unwrap()) {
            Ok(now) => assert!(!is_removed && !now.can_write),
            Err(error) => assert!(is_removed && error == CoreError::NotFound),
        }
        let draft = EventDraft {
            calendar_id: work.clone(),
            ..kept.draft
        };
        // As long as it is not known whether the event is still there, nothing is made.
        let home = lock(&account.view).collections.remove(&device.calendar);
        let behind = |account: &RealAccount| lock(&account.view).behind.clone().unwrap();
        let known = behind(&account);
        lock(&account.view).behind = Some([device.calendar.clone()].into());
        let created = account.create_event(&draft, Some(&kept.change));
        assert!(matches!(created, Err(CoreError::ServerUnreachable { .. })));
        assert_eq!(entries(&account).len(), 1);
        let mut view = lock(&account.view);
        view.behind = Some(known);
        view.collections
            .extend(home.map(|home| (device.calendar.clone(), home)));
        drop(view);

        assert_eq!(account.create_event(&draft, Some(&kept.change)), SAVED);
        assert!(entries(&account).is_empty());
        assert_eq!(device.other.contents(&work).len(), 1);
    }
}

#[test]
fn an_answer_that_cannot_be_used_is_not_waited_for_forever() {
    let (device, _) = with_lunch();
    let mut account = started(&device);
    device.line.loses.set(Loses::Answers);
    let id = waits(rename(&mut account, "Lunch", "Mine"));
    device.line.loses.set(Loses::Nothing);
    device.server.is_broken.set(true);
    let reason = RefusalReason::Server;
    let waiting = WaitingState::Waiting;
    for expected in [waiting, waiting, WaitingState::Refused { reason }] {
        assert_eq!(sync(&mut account), SyncPhase::Idle);
        assert_eq!(states(&account), [expected]);
    }
    device.server.is_broken.set(false);
    assert_eq!(account.retry_change(&id), SAVED);
    assert_eq!(on_server(&device), ["Mine"]);
}

#[test]
fn a_proxy_that_finds_no_event_does_not_settle_a_change() {
    for deletes in [false, true] {
        let (device, _) = with_lunch();
        let mut account = started(&device);
        device.line.loses.set(Loses::Requests);
        let id = waits(if deletes {
            let lunch = shown(&account, "Lunch");
            account.delete_event(&lunch.id, &lunch.revision, ALL, None)
        } else {
            rename(&mut account, "Lunch", "Mine")
        });
        device.line.loses.set(Loses::Everything);
        waits(create(&mut account, &device.calendar, "Swim"));
        device.line.loses.set(Loses::Nothing);
        device.server.has_no_route.set(true);
        assert_eq!(waits(account.retry_change(&id)), id);
        assert_eq!(sync(&mut account), SyncPhase::Idle);
        assert_eq!(states(&account), [WaitingState::Waiting]);
        // The others are not held up.
        assert_eq!(on_server(&device), ["Lunch", "Swim"]);
        drop(account);
        // The event is still in the file.
        let mut account = device.start_offline();
        account.discard_change(&id).unwrap();
        assert_eq!(titles(&account), ["Lunch", "Swim"]);
    }
}

#[test]
fn an_event_that_may_be_saved_is_not_made_twice() {
    let device = Device::new(false);
    let mut account = started(&device);
    device.line.loses.set(Loses::Answers);
    let id = waits(create(&mut account, &device.calendar, "Swim"));
    device.line.loses.set(Loses::Nothing);
    device.server.is_broken.set(true);
    for _ in 0..3 {
        assert_eq!(sync(&mut account), SyncPhase::Idle);
    }
    let kept = entry(&account);
    let reason = RefusalReason::Server;
    assert_eq!(kept.state, WaitingState::Refused { reason });
    // As long as nobody knows, nothing is made.
    let again = |account: &mut RealAccount| account.create_event(&kept.draft, Some(&id));
    device.line.loses.set(Loses::Everything);
    let unknown = again(&mut account);
    assert!(matches!(unknown, Err(CoreError::ServerUnreachable { .. })));
    assert_eq!(entry(&account).change, id);
    device.line.loses.set(Loses::Nothing);
    // It was saved, as the calendar says, although the event alone still cannot be read. The app shows it now and can keep what is in the editor.
    assert_eq!(again(&mut account), Ok(SaveResult::Conflict));
    assert!(entries(&account).is_empty());
    assert_eq!(titles(&account), ["Swim"]);
    assert_eq!(on_server(&device), ["Swim"]);
}

#[test]
fn an_event_that_is_gone_is_made_anew_although_it_alone_cannot_be_read() {
    let (device, lunch) = with_lunch();
    let mut account = started(&device);
    device.line.loses.set(Loses::Requests);
    let id = waits(rename(&mut account, "Lunch", "Mine"));
    device.line.loses.set(Loses::Nothing);
    device.server.is_broken.set(true);
    for _ in 0..3 {
        assert_eq!(sync(&mut account), SyncPhase::Idle);
    }
    let draft = entry(&account).draft;
    device.server.is_broken.set(false);
    device.other.delete(&device.calendar, &lunch);
    device.server.is_broken.set(true);
    assert_eq!(account.create_event(&draft, Some(&id)), SAVED);
    assert!(entries(&account).is_empty());
    assert_eq!(on_server(&device), ["Mine"]);
}

#[test]
fn an_event_that_was_not_saved_is_made_from_its_entry() {
    let device = Device::new(false);
    let mut account = started(&device);
    device.line.loses.set(Loses::Requests);
    let swim = draft(&device.calendar, "Swim");
    let id = waits(account.create_event_with_reminder(&swim, None, Some(0)));
    device.line.loses.set(Loses::Nothing);
    device.server.is_broken.set(true);
    for _ in 0..3 {
        assert_eq!(sync(&mut account), SyncPhase::Idle);
    }
    // The calendar does not have it.
    let draft = entry(&account).draft;
    assert_eq!(account.create_event(&draft, Some(&id)), SAVED);
    assert!(entries(&account).is_empty());
    assert_eq!(on_server(&device), ["Swim"]);
    let events = device.other.contents(&device.calendar);
    let stored = events.values().next().unwrap();
    assert!(stored.contains("TRIGGER:PT0S"));
    assert_eq!(stored.matches("BEGIN:VALARM").count(), 1);
}

#[test]
fn an_edit_of_a_new_event_that_may_be_saved_is_not_made_twice() {
    let device = Device::new(false);
    let mut account = started(&device);
    device.line.loses.set(Loses::Answers);
    waits(create(&mut account, &device.calendar, "Swim"));
    let edited = waits(rename(&mut account, "Swim", "Dive"));
    let kept = entries(&account).remove(1);
    let WaitingContent::ForEvent {
        draft: Some(draft), ..
    } = kept.content
    else {
        panic!("{kept:?}");
    };
    // The server gives an answer that cannot be used, also for the calendar.
    device.line.loses.set(Loses::Nothing);
    device.server.is_broken.set(true);
    let id = account.open.as_ref().unwrap().queue.waiting().next();
    let id = id.unwrap().id;
    for _ in 0..3 {
        account.open.as_mut().unwrap().count_try(id);
    }
    account.show_waiting();
    assert_eq!(states(&account).len(), 2);
    assert_eq!(titles(&account), nothing());
    let again = account.create_event(&draft, Some(&edited));
    assert_eq!(again, Ok(SaveResult::Conflict));
    // The edit is still there, and the event to save it over.
    let kept = entry(&account);
    assert_eq!(
        (kept.change.as_str(), kept.draft.title.as_str()),
        (edited.as_str(), "Dive")
    );
    // Until the next sync the app does not count on the server.
    waits(kept.save(&mut account));
    assert_eq!(sync(&mut account), SyncPhase::Idle);
    assert!(entries(&account).is_empty());
    assert_eq!(on_server(&device), ["Dive"]);
}

#[test]
fn only_answers_in_a_row_that_cannot_be_used_count() {
    let device = Device::new(false);
    let mut account = started(&device);
    device.line.loses.set(Loses::Requests);
    waits(create(&mut account, &device.calendar, "Swim"));
    for _ in 0..3 {
        device.line.loses.set(Loses::Nothing);
        device.server.is_broken.set(true);
        for _ in 0..2 {
            assert_eq!(sync(&mut account), SyncPhase::Idle);
            assert_eq!(states(&account), [WaitingState::Waiting]);
        }
        // The server says that it does not have it, and the next request is lost as well.
        device.server.is_broken.set(false);
        device.line.loses.set(Loses::Requests);
        assert_eq!(sync(&mut account), SyncPhase::Offline);
    }
    device.line.loses.set(Loses::Nothing);
    assert_eq!(sync(&mut account), SyncPhase::Idle);
    assert_eq!(on_server(&device), ["Swim"]);
}

#[test]
fn an_event_the_server_does_not_know_any_more_is_not_shown() {
    for is_deletion in [true, false] {
        let (device, lunch) = with_lunch();
        let mut account = started(&device);
        if is_deletion {
            device.line.loses.set(Loses::Answers);
            let opened = shown(&account, "Lunch");
            waits(account.delete_event(&opened.id, &opened.revision, ALL, None));
        } else {
            device.line.loses.set(Loses::Requests);
            waits(rename(&mut account, "Lunch", "Mine"));
        }
        device.server.erase(&device.calendar, &lunch);
        device.line.loses.set(Loses::Nothing);
        assert_eq!(sync(&mut account), SyncPhase::Idle);
        for _ in 0..2 {
            assert_eq!(titles(&account), nothing());
            assert_eq!(entries(&account).len(), usize::from(!is_deletion));
            drop(account);
            account = device.start_offline();
        }
        drop(account);
        if !is_deletion {
            let mut account = started(&device);
            let kept = entry(&account);
            assert_eq!((kept.state, kept.revision), (WaitingState::Conflict, None));
            assert_eq!(account.create_event(&kept.draft, Some(&kept.change)), SAVED);
            assert_eq!(on_server(&device), ["Mine"]);
        }
    }
}

#[test]
fn remembered_edits_must_be_stored_before_sending() {
    let (device, lunch) = with_lunch();
    device.sync_once();
    let mut account = device.start_offline();
    let old = waits(rename(&mut account, "Lunch", "Mine"));
    device
        .other
        .edit(&device.calendar, &lunch, &event("Theirs"));
    device.line.loses.set(Loses::Nothing);
    assert_eq!(sync(&mut account), SyncPhase::Idle);
    account.open.as_mut().unwrap().copy.fill_disk();
    let long = |draft: EventDraft| EventDraft {
        description: "x".repeat(99_999),
        ..draft
    };
    let swim = long(draft(&device.calendar, "Swim"));
    let refused = |result: Result<SaveResult>| {
        assert!(matches!(
            result,
            Ok(SaveResult::Refused {
                reason: RefusalReason::NotStored,
                ..
            })
        ));
    };
    refused(account.create_event(&swim, None));
    assert_eq!(on_server(&device), ["Theirs"]);
    account.show_state();
    assert_eq!(copy_state(&account), OfflineCopy::Failed);

    // Replacing a kept draft cannot hide the old one if the replacement does not fit.
    let mine = Kept {
        draft: long(entry(&account).draft),
        ..entry(&account)
    };
    refused(mine.save(&mut account));
    assert_eq!(entry(&account).change, old);
    assert!(entries(&account)[0].stored);
    device.line.loses.set(Loses::Requests);
    refused(account.create_event(&swim, None));
    assert_eq!(entries(&account).len(), 1);
    drop(account);
    let account = device.start_offline();
    assert_eq!(entry(&account).change, old);
    assert_eq!(entry(&account).state, WaitingState::Conflict);
}

#[test]
fn a_file_that_cannot_be_opened_may_have_changes() {
    let (device, _) = with_lunch();
    device.sync_once();
    let mut account = device.start_offline();
    waits(rename(&mut account, "Lunch", "Mine"));
    drop(account);
    let other_program = Store::open(&device.store_file()).unwrap();
    let mut account = device.start_offline();
    let unread = entries(&account);
    assert_eq!(unread.len(), 1);
    assert_eq!(
        (unread[0].state, unread[0].stored),
        (WaitingState::Unreadable, true)
    );
    let waiting = |count| Err(CoreError::WaitingChanges { count });
    assert_eq!(account.sign_out(false), waiting(1));
    let retried = account.retry_change(&unread[0].change_id);
    assert!(matches!(retried, Err(CoreError::InvalidInput { .. })));
    account.discard_change(&unread[0].change_id).unwrap();
    assert!(entries(&account).is_empty());
    // Signing out would delete the file.
    assert_eq!(account.sign_out(false), waiting(1));

    device.line.loses.set(Loses::Nothing);
    assert_eq!(sync(&mut account), SyncPhase::Idle);
    device.line.loses.set(Loses::Requests);
    assert!(matches!(
        create(&mut account, &device.calendar, "Swim"),
        Ok(SaveResult::Refused {
            reason: RefusalReason::NotStored,
            ..
        })
    ));
    assert_eq!(account.sign_out(false), waiting(1));
    drop((account, other_program));
    assert_eq!(entry(&device.start_offline()).draft.title, "Mine");
}

#[test]
fn a_damaged_change_is_named_and_the_next_one_stays() {
    let (device, _) = with_lunch();
    let mut account = started(&device);
    device.line.loses.set(Loses::Requests);
    let first = waits(rename(&mut account, "Lunch", "A"));
    let second = waits(rename(&mut account, "A", "B"));
    drop(account);
    let db = Connection::open(device.store_file()).unwrap();
    let damage = "UPDATE changes SET sealed = x'00' WHERE id = 1";
    assert_eq!(db.execute(damage, []), Ok(1));
    drop(db);
    let mut account = started(&device);
    let expected = [WaitingState::Unreadable, WaitingState::Conflict];
    assert_eq!(states(&account), expected);
    account.discard_change(&first).unwrap();
    let kept = entry(&account);
    assert_eq!(kept.change, second);
    assert_eq!(kept.save(&mut account), SAVED);
    drop(account);
    assert!(entries(&device.start_offline()).is_empty());
    assert_eq!(on_server(&device), ["B"]);
}

#[test]
fn changes_outlive_the_session() {
    for remember in [true, false] {
        let (device, _) = with_lunch();
        device.sync_once();
        let file = device.store_file();
        let mut account = device.start_offline();
        let id = waits(rename(&mut account, "Lunch", "Mine"));
        device.line.loses.set(Loses::Nothing);
        device.server.has_ended.set(true);
        assert_eq!(sync(&mut account), SyncPhase::Failed);
        assert_eq!(entry(&account).change, id);
        let created = create(&mut account, &device.calendar, "Swim");
        assert_eq!(created, Err(CoreError::SessionEnded));

        device.server.has_ended.set(false);
        assert_eq!(sign_in(&mut account, remember), Ok(SignInStep::Done));
        let kept = entries(&account);
        assert!(kept[0].change_id == id && kept[0].stored);
        assert_eq!(sync(&mut account), SyncPhase::Idle);
        assert!(entries(&account).is_empty());
        assert_eq!(on_server(&device), ["Mine"]);
        // Without the user's wish the file was only there for the change.
        assert_eq!(file.exists(), remember);
    }
}

#[test]
fn changes_stay_in_the_file_without_a_stored_session() {
    let (device, _) = with_lunch();
    device.sync_once();
    let file = device.store_file();
    let mut account = device.start_offline();
    waits(rename(&mut account, "Lunch", "Mine"));
    drop(account);
    device.line.loses.set(Loses::Nothing);
    *lock(&device.secrets.secret) = None;
    device.secrets.fails.store(true, Ordering::Relaxed);
    let mut account = device.start();
    assert_eq!(sign_in(&mut account, true), Ok(SignInStep::Done));
    // The first request is lost, so the file is still needed. A new change goes there as well.
    device.line.loses.set(Loses::Requests);
    assert_eq!(sync(&mut account), SyncPhase::Offline);
    assert_eq!(copy_state(&account), OfflineCopy::NotKept);
    waits(create(&mut account, &device.calendar, "Swim"));
    assert!(entries(&account).iter().all(|entry| entry.stored));
    assert_eq!(entries(&account).len(), 2);
    device.line.loses.set(Loses::Nothing);
    assert_eq!(sync(&mut account), SyncPhase::Idle);
    assert_eq!(on_server(&device), ["Mine", "Swim"]);
    assert!(!file.exists());
    // Now they are only in memory.
    device.line.loses.set(Loses::Requests);
    waits(create(&mut account, &device.calendar, "Run"));
    assert!(!entries(&account)[0].stored && !file.exists());
}

#[test]
fn a_locked_account_shows_that_something_waits_but_not_what() {
    let device = Device::new(true);
    device.other.add(&device.calendar, &event("Lunch"));
    device.sync_once();
    let mut account = device.start_offline();
    let id = waits(rename(&mut account, "Lunch", "Mine"));
    drop(account);
    device.set_admitted_at(now() - 8 * DAY);
    let mut account = device.start_offline();
    let is_hidden = |account: &RealAccount| {
        let entries = entries(account);
        assert_eq!((entries.len(), &entries[0].change_id), (1, &id));
        assert_eq!(entries[0].title, "");
        assert_eq!(entries[0].content, WaitingContent::Unknown);
        assert_eq!(copy_state(account), OfflineCopy::Locked);
    };
    is_hidden(&account);
    let unconfirmed = CoreError::AccessUnconfirmed;
    assert_eq!(account.retry_change(&id), Err(unconfirmed.clone()));
    assert_eq!(account.discard_change(&id), Err(unconfirmed));
    assert_eq!(
        account.sign_out(false),
        Err(CoreError::WaitingChanges { count: 1 })
    );
    device.line.loses.set(Loses::Nothing);
    device.server.has_ended.set(true);
    assert_eq!(sync(&mut account), SyncPhase::Failed);
    is_hidden(&account);
    device.server.has_ended.set(false);
    drop(account);
    assert!(entries(&started(&device)).is_empty());
    assert_eq!(on_server(&device), ["Mine"]);
}

#[test]
fn a_read_only_account_keeps_its_changes_until_it_can_write() {
    let device = Device::new(true);
    device.sync_once();
    let mut account = device.start_offline();
    waits(create(&mut account, &device.calendar, "Swim"));
    *device.server.billing.borrow_mut() = summary(true);
    device.line.loses.set(Loses::Nothing);
    assert_eq!(sync(&mut account), SyncPhase::Idle);
    assert_eq!(access(&account), Some(AccountAccess::ReadOnly));
    assert_eq!(states(&account), [WaitingState::Waiting]);
    assert_eq!(on_server(&device), nothing());
    *device.server.billing.borrow_mut() = summary(false);
    assert_eq!(sync(&mut account), SyncPhase::Idle);
    assert!(entries(&account).is_empty());
    assert_eq!(on_server(&device), ["Swim"]);
}

fn weekly(title: &str, hour: u32) -> String {
    let end = "T110000\r\nRRULE:FREQ=WEEKLY;BYDAY=TU";
    let series = event(title).replace("T110000", end);
    series.replace("T100000", &format!("T{hour:02}0000"))
}

#[test]
fn retry_does_not_repeat_a_refused_split() {
    check_refused_split(false);
    check_refused_split(true);
}

fn check_refused_split(hosted: bool) {
    let device = Device::new(hosted);
    device.other.add(&device.calendar, &weekly("Old", 10));
    device.sync_once();
    let mut account = device.start_offline();
    let third = occurrences(&account).remove(2);
    let id = waits(edit(
        &mut account,
        &third,
        EditScope::ThisAndFuture,
        None,
        |draft| draft.title = "New".into(),
    ));
    device.server.refuses.set(Some((403, "hosted_limit")));
    device.line.loses.set(Loses::Nothing);
    assert_eq!(sync(&mut account), SyncPhase::Idle);
    assert!(matches!(states(&account)[0], WaitingState::Refused { .. }));
    device.server.refuses.set(None);
    assert_eq!(account.retry_change(&id), Ok(SaveResult::Conflict));
    assert_eq!(on_server(&device), ["Old"]);
    assert_eq!(entry(&account).draft.title, "New");
}

#[test]
fn a_split_waits_as_one_change_and_does_not_cut_a_conflicting_series() {
    for conflict in [false, true] {
        let device = Device::new(false);
        let id = device.other.add(&device.calendar, &weekly("Old", 10));
        device.sync_once();
        let mut account = device.start_offline();
        let third = occurrences(&account).remove(2);
        waits(edit(
            &mut account,
            &third,
            EditScope::ThisAndFuture,
            None,
            |draft| {
                draft.title = "New".into();
            },
        ));
        drop(account);
        let mut account = device.start_offline();
        assert_eq!(entries(&account).len(), 1);
        let names: Vec<_> = occurrences(&account)
            .into_iter()
            .map(|one| one.title)
            .collect();
        assert_eq!(names, ["Old", "Old", "New", "New", "New"]);
        if conflict {
            waits(rename(&mut account, "New", "Edited"));
            device
                .other
                .edit(&device.calendar, &id, &weekly("Theirs", 9));
        }
        device.line.loses.set(Loses::Nothing);
        assert_eq!(sync(&mut account), SyncPhase::Idle);
        if conflict {
            assert_eq!(on_server(&device), ["Theirs"]);
            let kept = entry(&account);
            assert!(kept.occurrence_id.is_none());
            assert!(kept.revision.is_none());
            assert_eq!(kept.draft.title, "Edited");
        } else {
            assert_eq!(on_server(&device), ["New", "Old"]);
            assert!(entries(&account).is_empty());
        }
    }
}

/// The series is on Tuesdays from 2 June on.
#[test]
fn a_kept_change_of_a_series_has_one_of_the_two_schedules() {
    for (theirs, is_replaced) in [(weekly("Theirs", 10), false), (weekly("Weekly", 9), true)] {
        let device = Device::new(false);
        let series = device.other.add(&device.calendar, &weekly("Weekly", 10));
        device.sync_once();
        let mut account = device.start_offline();
        let mut series_days = occurrences(&account).into_iter();
        let third = series_days.nth(2).unwrap();
        let next_day = |draft: &mut EventDraft| {
            if let EventSpan::Timed { start, end, .. } = &mut draft.span {
                (start.date.day, end.date.day) = (17, 17);
            }
        };
        waits(edit(&mut account, &third, ALL, None, next_day));
        // While it waits, its ID leads to what is shown.
        let waiting = entry(&account);
        let now = details(&account, waiting.occurrence_id.as_deref().unwrap()).unwrap();
        assert_eq!(now.draft.span, waiting.draft.span);
        assert_eq!(Some(now.revision), waiting.revision);

        device.other.edit(&device.calendar, &series, &theirs);
        device.line.loses.set(Loses::Nothing);
        assert_eq!(sync(&mut account), SyncPhase::Idle);
        let kept = entry(&account);
        assert_eq!(kept.state, WaitingState::Conflict);
        assert_eq!(kept.is_replaced, is_replaced);
        assert_eq!(kept.save(&mut account), SAVED);
        let days: Vec<CivilDate> = occurrences(&account)
            .into_iter()
            .map(|one| match one.span {
                EventSpan::Timed { start, .. } => start.date,
                EventSpan::AllDay { first_day, .. } => first_day,
            })
            .collect();
        assert_eq!(days[0].day, if is_replaced { 2 } else { 3 });
        let title = if is_replaced { "Weekly" } else { "Theirs" };
        assert_eq!(on_server(&device), [title]);
    }
}

fn with_two_alarms(text: &str) -> String {
    text.replace(
        "END:VEVENT",
        "CATEGORIES:Work\r\nBEGIN:VALARM\r\nACTION:DISPLAY\r\nTRIGGER:-PT15M\r\nEND:VALARM\r\n\
         BEGIN:VALARM\r\nACTION:DISPLAY\r\nTRIGGER:-PT1H\r\nX-KEEP:hour\r\nEND:VALARM\r\nEND:VEVENT",
    )
}

#[test]
fn waiting_reminders_address_the_queued_revision() {
    let device = Device::new(false);
    device
        .other
        .add(&device.calendar, &with_two_alarms(&event("Lunch")));
    device.sync_once();
    let mut account = device.start_offline();
    let lunch = shown(&account, "Lunch");
    waits(edit(&mut account, &lunch, ALL, None, |draft| {
        draft.reminders.as_mut().unwrap().remove(0);
    }));
    let waiting = entry(&account);
    let revision = waiting.revision.as_deref().unwrap();
    let mut draft = waiting.draft;
    draft.title = "Dinner".into();
    waits(account.update_event(&lunch.id, revision, &draft, ALL, None));
    device.line.loses.set(Loses::Nothing);
    assert_eq!(sync(&mut account), SyncPhase::Idle);
    let events = device.other.contents(&device.calendar);
    let saved = events.values().next().unwrap();
    assert!(saved.contains("X-KEEP:hour"));
    assert!(!saved.contains("-PT15M"));
}

#[test]
fn a_reminder_conflict_still_allows_saving_the_other_edits() {
    for (mine, theirs, expected, reset) in [
        (Some(30), 15, 30, false),
        (Some(30), 45, 45, true),
        (None, 45, 45, false),
    ] {
        let device = Device::new(false);
        let original = with_two_alarms(&event("Lunch"));
        let uid = device.other.add(&device.calendar, &original);
        device.sync_once();
        let mut account = device.start_offline();
        let lunch = shown(&account, "Lunch");
        waits(edit(&mut account, &lunch, ALL, None, |draft| {
            let rows = draft.reminders.as_mut().unwrap();
            if let Some(value) = mine {
                rows[0].minutes = Some(value);
            } else {
                rows.remove(0);
            }
        }));
        waits(rename(&mut account, "Lunch", "Dinner"));
        let changed = original
            .replace("-PT15M", &format!("-PT{theirs}M"))
            .replace("END:VEVENT", "LOCATION:Office\r\nEND:VEVENT");
        device.other.edit(&device.calendar, &uid, &changed);
        device.line.loses.set(Loses::Nothing);
        assert_eq!(sync(&mut account), SyncPhase::Idle);
        let kept = entry(&account);
        assert_eq!(kept.is_replaced, reset);
        let revision = kept.revision.as_deref().unwrap();
        let save = account.update_event(&lunch.id, revision, &kept.draft, ALL, Some(&kept.change));
        assert_eq!(save, SAVED);
        let events = device.other.contents(&device.calendar);
        let saved = &events[&uid];
        assert!(saved.contains("SUMMARY:Dinner"));
        assert!(saved.contains("LOCATION:Office"));
        assert!(saved.contains("X-KEEP:hour"));
        assert!(saved.contains(&format!("TRIGGER:-PT{expected}M")));
        assert_eq!(saved.matches("BEGIN:VALARM").count(), 2);
    }
}

#[test]
fn a_kept_change_of_one_occurrence_follows_the_rule() {
    let device = Device::new(false);
    let labeled = with_two_alarms(&weekly("Weekly", 10));
    let series = device.other.add(&device.calendar, &labeled);
    device.sync_once();
    let mut account = device.start_offline();
    let second = occurrences(&account).remove(1);
    let mine = |draft: &mut EventDraft| {
        assert_eq!(draft.labels.as_ref().unwrap(), &["Work"]);
        draft.title = "Mine".to_owned();
        draft.labels = None;
        draft.reminders.as_mut().unwrap().remove(0);
    };
    waits(edit(&mut account, &second, ONE, None, mine));
    // It is an event of its own now.
    let id = entry(&account).occurrence_id.unwrap();
    assert_eq!(details(&account, &id).unwrap().draft.title, "Mine");
    let ended = labeled.replace("BYDAY=TU", "BYDAY=TU;COUNT=3");
    device.other.edit(&device.calendar, &series, &ended);
    device.line.loses.set(Loses::Nothing);
    assert_eq!(sync(&mut account), SyncPhase::Idle);
    let kept = entry(&account);
    assert_eq!(kept.occurrence_id.as_ref(), Some(&second.id));
    let now = details(&account, &second.id).unwrap();
    assert_eq!(kept.draft.repeat, now.draft.repeat);
    let save = |account: &mut RealAccount, kept: &Kept| {
        let revision = kept.revision.as_deref().unwrap();
        let replaces = Some(kept.change.as_str());
        account.update_event(&second.id, revision, &kept.draft, ONE, replaces)
    };
    // If write access goes away the detached copy has only the second
    // alarm, now at index zero. The server still has both.
    let set_access = |writable| {
        let mut view = lock(&account.view);
        let calendar = view.collections.get_mut(&device.calendar).unwrap();
        calendar.can_write = writable;
    };
    set_access(false);
    let copy = entry(&account);
    assert_eq!(copy.revision, None);
    let rows = copy.draft.reminders.unwrap();
    assert_eq!(rows.len(), 1);
    assert_eq!((rows[0].stored_row, rows[0].minutes), (Some(0), Some(60)));
    set_access(true);
    // Its day is deleted meanwhile.
    let shorter = labeled.replace("BYDAY=TU", "BYDAY=TU;COUNT=1");
    device.other.edit(&device.calendar, &series, &shorter);
    assert_eq!(sync(&mut account), SyncPhase::Idle);
    assert_eq!(save(&mut account, &kept), Err(CoreError::NotFound));
    let gone = entry(&account);
    assert_eq!((gone.revision, gone.draft.title.as_str()), (None, "Mine"));
    assert_eq!(gone.draft.labels.as_ref().unwrap(), &["Work"]);
    let rows = gone.draft.reminders.as_ref().unwrap();
    assert_eq!(
        (rows.len(), rows[0].stored_row, rows[0].minutes),
        (1, Some(0), Some(60))
    );
    let draft = EventDraft {
        repeat: RepeatRule::Never,
        ..gone.draft
    };
    assert_eq!(account.create_event(&draft, Some(&gone.change)), SAVED);
    assert_eq!(on_server(&device), ["Mine", "Weekly"]);
    let events = device.other.contents(&device.calendar);
    assert!(events.values().all(|text| text.contains("CATEGORIES:Work")));
    assert!(events.values().all(|text| text.contains("X-KEEP:hour")));
    let quarters = events.values().filter(|text| text.contains("-PT15M"));
    assert_eq!(quarters.count(), 1);
}

#[test]
fn disabling_the_cache_keeps_the_queue_and_reminder_mark_even_after_draining() {
    let (device, _) = with_lunch();
    let mut account = started(&device);
    device.line.loses.set(Loses::Requests);
    let id = waits(rename(&mut account, "Lunch", "Mine"));
    let mark = crate::reminders::Mark::new(now(), &TimeZone::system());
    account.open.as_mut().unwrap().copy.set_looked(mark, true);
    account.set_offline_copy(false).unwrap();
    assert_eq!(copy_state(&account), OfflineCopy::NotKept);
    assert_eq!(entry(&account).change, id);
    drop(account);
    {
        let (_, contents) = Store::open(&device.store_file()).unwrap();
        assert_eq!(contents.looked, Some(mark));
        assert!(contents.collections.is_empty());
        assert!(contents.stoken.is_none());
        assert_eq!(contents.changes.len(), 1);
    }
    let mut account = device.start_offline();
    assert!(calendars(&account).is_empty());
    assert_eq!(copy_state(&account), OfflineCopy::NotKept);
    assert_eq!(entries(&account)[0].change_id, id);
    device.line.loses.set(Loses::Nothing);
    assert_eq!(sync(&mut account), SyncPhase::Idle);
    assert_eq!(on_server(&device), ["Mine"]);
    assert!(entries(&account).is_empty());
    device.line.loses.set(Loses::Requests);
    let next = waits(create(&mut account, &device.calendar, "Again"));
    assert!(entries(&account)[0].stored);
    drop(account);
    let mut account = device.start_offline();
    assert_eq!(entries(&account)[0].change_id, next);
    device.line.loses.set(Loses::Nothing);
    assert_eq!(sync(&mut account), SyncPhase::Idle);
    assert_eq!(on_server(&device), ["Again", "Mine"]);
    account.set_offline_copy(true).unwrap();
    assert_eq!(copy_state(&account), OfflineCopy::Kept);
    drop(account);
    assert_eq!(titles(&device.start_offline()), ["Again", "Mine"]);
}

#[test]
fn remembering_after_a_key_store_failure_persists_the_live_queue() {
    let device = Device::new(false);
    *lock(&device.secrets.secret) = None;
    device.secrets.fails.store(true, Ordering::Relaxed);
    let mut account = device.start();
    assert_eq!(sign_in(&mut account, true), Ok(SignInStep::Done));
    assert_eq!(sync(&mut account), SyncPhase::Idle);
    device.line.loses.set(Loses::Everything);
    let first = waits(create(&mut account, &device.calendar, "Again"));
    assert!(!entries(&account)[0].stored);
    device.secrets.fails.store(false, Ordering::Relaxed);
    account.open.as_ref().unwrap().kept.save();
    account.remember_queue();
    assert!(entries(&account)[0].stored);
    drop(account);
    let mut account = device.start_offline();
    assert_eq!(entries(&account)[0].change_id, first);
    device.line.loses.set(Loses::Nothing);
    assert_eq!(sync(&mut account), SyncPhase::Idle);
    assert_eq!(create(&mut account, &device.calendar, "Lunch"), SAVED);
    assert_eq!(on_server(&device), ["Again", "Lunch"]);
    account.set_offline_copy(true).unwrap();
    drop(account);
    assert_eq!(titles(&device.start_offline()), ["Again", "Lunch"]);
}

#[test]
fn ended_session_deletes_only_after_review_and_a_successful_local_commit() {
    let (device, _) = with_lunch();
    device.sync_once();
    let file = device.store_file();
    let mut account = device.start_offline();
    waits(rename(&mut account, "Lunch", "Mine"));
    waits(create(&mut account, &device.calendar, "Swim"));
    let active = lock(&account.view).session.clone();
    assert!(account.kept_changes(&active).is_err());
    device.line.loses.set(Loses::Nothing);
    device.server.has_ended.set(true);
    assert_eq!(sync(&mut account), SyncPhase::Failed);
    let ended = lock(&account.view).session.clone();
    let review = account.kept_changes(&ended).unwrap().unwrap();
    assert_eq!((review.count, review.stored_count), (2, 2));
    assert!(review.ended_at_ms > 0);
    let mut stale = review.clone();
    stale.ended_at_ms -= 1;
    assert!(account.delete_kept_changes(&ended, &stale).is_err());
    assert!(account.delete_kept_changes(&active, &review).is_err());
    lock(&account.view).is_locked = true;
    assert!(account.delete_kept_changes(&ended, &review).is_err());
    lock(&account.view).is_locked = false;

    // Use the active writer. The account holds the database exclusively.
    let copy = &mut account.open.as_mut().unwrap().copy;
    assert!(copy.write_both(|db| db.put_change(999, &[0]), |_| Ok(())));
    assert!(account.delete_kept_changes(&ended, &review).is_err());
    assert_eq!(entries(&account).len(), 2);
    let copy = &mut account.open.as_mut().unwrap().copy;
    assert!(copy.write_both(|db| db.remove_change(999), |_| Ok(())));
    // Close the connection before checking that the attempted deletion rolled back.
    drop(account);
    assert_eq!(store::count_changes(&file), Ok(2));
    let mut account = device.start();
    assert_eq!(sync(&mut account), SyncPhase::Failed);
    let ended = lock(&account.view).session.clone();
    let review = account.kept_changes(&ended).unwrap().unwrap();
    assert_eq!(review.count, 2);
    account.delete_kept_changes(&ended, &review).unwrap();
    assert!(account.kept_changes(&ended).unwrap().is_none());
    assert!(entries(&account).is_empty());
    assert!(account.delete_kept_changes(&ended, &review).is_err());
    device.server.has_ended.set(false);
    assert_eq!(sign_in(&mut account, true), Ok(SignInStep::Done));
    assert_eq!(sync(&mut account), SyncPhase::Idle);
    assert_eq!(on_server(&device), ["Lunch"]);
    assert!(entries(&account).is_empty());
    drop(account);
    assert!(entries(&device.start_offline()).is_empty());
}

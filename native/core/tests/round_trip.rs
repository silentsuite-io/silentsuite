//! The whole way of an event between the app and another client, through the repo's own sync server.
//! The other client uses the web app's library. `round-trip.mjs` starts the server and this test.

use std::fs;
use std::io::{ErrorKind, Write};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant};

use futures_executor::block_on;
use serde_json::Value;
use silentsuite_core::*;

const BERLIN: &str = "Europe/Berlin";
const READER: &str = "reader@example.test";
const WRITER: &str = "writer@example.test";
const UNLUCKY: &str = "unlucky@example.test";
const RETURNER: &str = "returner@example.test";
const SUBSCRIBER: &str = "subscriber@example.test";
const TRAVELLER: &str = "traveller@example.test";
const COLLEAGUE: &str = "colleague@example.test";
const LISTER: &str = "lister@example.test";

fn setting(name: &str) -> String {
    std::env::var(name).unwrap_or_else(|_| panic!("run round-trip.mjs, which sets {name}"))
}

/// Runs the other client and returns what it printed.
fn other_client(user: &str, arguments: &[&str], event: &str) -> String {
    let script = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/second-client.mjs");
    let mut client = Command::new("node")
        .arg(script)
        .args(arguments)
        .env("SS_FIXTURE_USER", user)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .spawn()
        .unwrap();
    let mut input = client.stdin.take().unwrap();
    input.write_all(event.as_bytes()).unwrap();
    drop(input);
    let output = client.wait_with_output().unwrap();
    assert!(output.status.success(), "the other client failed");
    String::from_utf8(output.stdout).unwrap().trim().to_owned()
}

fn event(title: &str, more: &str) -> String {
    format!(
        "BEGIN:VCALENDAR\r\nVERSION:2.0\r\nBEGIN:VEVENT\r\nUID:round-trip\r\nSUMMARY:{title}\r\n\
         DTSTART;TZID=Europe/Berlin:20260602T100000\r\n\
         DTEND;TZID=Europe/Berlin:20260602T110000\r\n{more}END:VEVENT\r\nEND:VCALENDAR\r\n"
    )
}

fn wait_until(what: &str, is_so: impl Fn() -> bool) {
    // Shorter than the pause between two syncs, so a sync that fails first is not passed over.
    let end = Instant::now() + Duration::from_secs(20);
    while !is_so() {
        assert!(Instant::now() < end, "waited too long: {what}");
        thread::sleep(Duration::from_millis(50));
    }
}

/// The title of each event in the first week of June 2026, with its day.
fn week(client: &CoreClient) -> Vec<(i32, String)> {
    let first = CivilDate {
        year: 2026,
        month: 6,
        day: 1,
    };
    let days = block_on(client.days(first, 7, BERLIN.to_owned())).unwrap();
    days.into_iter()
        .flat_map(|day| {
            let events = day.occurrences.into_iter();
            events.map(move |event| (day.date.day, event.title))
        })
        .collect()
}

fn phase(client: &CoreClient) -> SyncPhase {
    block_on(client.sync_status()).unwrap().phase
}

fn sign_in(client: &CoreClient, user: &str, password: String) -> Result<SignInStep, CoreError> {
    sign_in_with(client, user, password, false)
}

fn sign_in_with(
    client: &CoreClient,
    user: &str,
    password: String,
    remember: bool,
) -> Result<SignInStep, CoreError> {
    let server = ServerChoice::SelfHosted {
        url: setting("SS_FIXTURE_SERVER"),
    };
    block_on(client.sign_in(server, user.to_owned(), password, remember))
}

fn open(folder: &Path, store: &Arc<Store>) -> Arc<CoreClient> {
    CoreClient::open(folder.to_str().unwrap().to_owned(), store.clone()).unwrap()
}

/// Outlives the app like the system's store does.
#[derive(Default)]
struct Store {
    secret: Mutex<Option<Vec<u8>>>,
    fails: AtomicBool,
}

impl Store {
    fn content(&self) -> Option<Vec<u8>> {
        self.secret.lock().unwrap().clone()
    }

    fn put(&self, secret: Option<Vec<u8>>) -> Result<(), SecretStoreError> {
        if self.fails.load(Ordering::Relaxed) {
            return Err(SecretStoreError::Failed);
        }
        *self.secret.lock().unwrap() = secret;
        Ok(())
    }
}

impl SecretStore for Store {
    fn load(&self) -> Result<Option<Vec<u8>>, SecretStoreError> {
        Ok(self.content())
    }

    fn save(&self, secret: Vec<u8>) -> Result<(), SecretStoreError> {
        self.put(Some(secret))
    }

    fn delete(&self) -> Result<(), SecretStoreError> {
        self.put(None)
    }
}

fn data_folder(user: &str) -> PathBuf {
    Path::new(&setting("SS_FIXTURE_WORK")).join(format!("app-{user}"))
}

/// The only file below `folder`.
fn only_file(folder: &Path) -> PathBuf {
    let entries: Vec<PathBuf> = fs::read_dir(folder)
        .unwrap()
        .map(|entry| entry.unwrap().path())
        .collect();
    assert_eq!(entries.len(), 1);
    if entries[0].is_dir() {
        only_file(&entries[0])
    } else {
        entries[0].clone()
    }
}

#[test]
#[ignore = "needs the server that round-trip.mjs starts"]
fn an_event_from_another_client_is_shown() {
    let password = setting("SS_FIXTURE_PASSWORD");
    let folder = data_folder(READER);
    let client = open(&folder, &Arc::default());

    // Before the account exists. Signing in must not create it, or signing up would fail.
    assert_eq!(
        sign_in(&client, READER, password.clone()),
        Err(CoreError::WrongCredentials)
    );
    other_client(READER, &["signup"], "");
    assert_eq!(
        sign_in(&client, READER, password.chars().rev().collect()),
        Err(CoreError::WrongCredentials)
    );

    let uid = other_client(READER, &["add"], &event("Müller 日本", ""));
    assert_eq!(
        sign_in(&client, READER, password.clone()),
        Ok(SignInStep::Done)
    );
    let first = [(2, "Müller 日本".to_owned())];
    wait_until("the first event", || week(&client) == first);
    wait_until("the end of the sync", || phase(&client) == SyncPhase::Idle);
    let calendars = block_on(client.calendars()).unwrap();
    assert_eq!(calendars.len(), 1);
    assert_eq!(calendars[0].name, "Fixture calendar");
    assert_eq!(calendars[0].color, "#3B82F6");
    assert!(calendars[0].can_write);

    let repeats = event("Daily", "RRULE:FREQ=DAILY;COUNT=3\r\n");
    other_client(READER, &["edit", &uid], &repeats);
    block_on(client.sync_now()).unwrap();
    let daily = [2, 3, 4].map(|day| (day, "Daily".to_owned()));
    wait_until("the changed event", || week(&client) == daily);

    other_client(READER, &["delete", &uid], "");
    block_on(client.sync_now()).unwrap();
    wait_until("the deletion", || week(&client).is_empty());

    other_client(READER, &["add"], &event("Last", ""));
    block_on(client.sign_out(false)).unwrap();
    assert_eq!(block_on(client.calendars()), Err(CoreError::NotSignedIn));
    drop(client);

    // The known keys outlive the sign-out. If the server came with another key, nothing would be
    // read, so another known key does the same.
    let pins = only_file(&folder);
    let known = fs::read_to_string(&pins).unwrap();
    let (uid, _) = known.split_once(' ').unwrap();
    fs::write(&pins, format!("{uid} another-key\n")).unwrap();
    let client = open(&folder, &Arc::default());
    assert_eq!(sign_in(&client, READER, password), Ok(SignInStep::Done));
    wait_until("the refusal", || phase(&client) == SyncPhase::Failed);
    assert_eq!(block_on(client.calendars()), Ok(Vec::new()));
    assert!(week(&client).is_empty());

    fs::write(&pins, known).unwrap();
    block_on(client.sync_now()).unwrap();
    let last = [(2, "Last".to_owned())];
    wait_until("the event with the right key", || week(&client) == last);
    block_on(client.sign_out(false)).unwrap();
}

#[test]
#[ignore = "needs the server that round-trip.mjs starts"]
fn encrypted_calendar_follows_its_control_and_private_audience() {
    const OWNER: &str = "internal-qa-replica-owner@example.test";
    const GUEST: &str = "internal-qa-replica-reader@example.test";
    const TITLE: &str = "Review the workshop agenda";
    let date = CivilDate {
        year: 2026,
        month: 3,
        day: 24,
    };
    other_client(OWNER, &["signup"], "");
    other_client(OWNER, &["add"], &event("Ordinary appointment", ""));
    other_client(OWNER, &["replica", "create"], "");
    let client = open(&data_folder(OWNER), &Arc::default());
    let login = sign_in(&client, OWNER, setting("SS_FIXTURE_PASSWORD"));
    assert_eq!(login, Ok(SignInStep::Done));
    let ordinary = [(2, "Ordinary appointment".to_owned())];
    wait_until("ordinary calendar sync", || week(&client) == ordinary);

    let refresh = || {
        wait_until("idle before discovery", || {
            phase(&client) == SyncPhase::Idle
        });
        // An own server need not offer the hosted calendar endpoint.
        let _ = block_on(client.calendar_connections()).unwrap();
    };
    let calendars = || block_on(client.calendars()).unwrap();
    let replica = || {
        calendars()
            .into_iter()
            .find(|c| c.provider.as_ref().is_some_and(|p| p.replica.is_some()))
    };
    let visits = || {
        let days = block_on(client.days(date, 1, BERLIN.to_owned())).unwrap();
        days.into_iter()
            .flat_map(|day| day.occurrences)
            .collect::<Vec<_>>()
    };
    refresh();
    wait_until("private replica and workshop", || {
        replica().is_some() && !visits().is_empty()
    });
    let check_proposals = |status: &ReplicaStatus, title: &str, paused: bool| {
        assert_eq!(status.proposals.len(), 2);
        for state in ["queued", "conflict"] {
            let proposal = status.proposals.iter().find(|p| p.state == state).unwrap();
            assert_eq!(proposal.title, title);
            assert_eq!(proposal.action, "update");
            assert_eq!(proposal.paused, paused);
            assert_eq!(proposal.occurrence, None);
            assert_eq!(proposal.changes.len(), 1);
            let change = &proposal.changes[0];
            assert_eq!(change.field, "SUMMARY");
            assert_eq!(change.proposed.as_deref(), Some("Revised workshop"));
            assert_eq!(proposal.review_id.is_some(), !paused && state == "conflict");
            if !paused && state == "conflict" {
                let provider = change.provider.as_ref().unwrap();
                assert_eq!(provider.value.as_deref(), Some(TITLE));
            } else {
                assert!(change.provider.is_none());
            }
        }
    };
    let calendar = replica().unwrap();
    assert!(!calendar.can_write);
    let status = calendar.provider.unwrap().replica.unwrap();
    assert_eq!(status.state, "active");
    assert_eq!(status.last_confirmed_exchange, None);
    check_proposals(&status, TITLE, false);
    let items = visits();
    assert_eq!(items.len(), 1);
    let visit = &items[0];
    assert_eq!(visit.calendar_id, calendar.id);
    assert_eq!(visit.title, TITLE);
    assert!(!visit.can_move);
    let details = block_on(client.event_details(visit.id.clone())).unwrap();
    assert!(!details.can_write);
    assert_eq!(details.draft.calendar_id, calendar.id);
    assert_eq!(details.draft.location, "Meeting room A");
    let mut draft = details.draft;
    draft.title = "Cannot edit this replica".to_owned();
    let edit = client.update_event(
        visit.id.clone(),
        details.revision,
        draft,
        EditScope::AllOccurrences,
        None,
    );
    assert!(matches!(
        block_on(edit),
        Err(CoreError::ReadOnly | CoreError::NotFound)
    ));

    let export = block_on(client.export_data(ListKind::Event, None)).unwrap();
    assert_eq!((export.count, export.skipped), (1, 0));
    let text = std::str::from_utf8(&export.files[0].bytes).unwrap();
    assert!(text.contains("Ordinary appointment"));
    assert!(!text.contains(TITLE));
    assert!(!text.contains("editable-event@example.invalid"));

    // The new exchange time proves we saw epoch 2 even if refresh cleared the old snapshot first.
    other_client(OWNER, &["replica", "advance"], "");
    refresh();
    wait_until("next replica epoch", || {
        replica()
            .and_then(|c| c.provider?.replica?.last_confirmed_exchange)
            .as_deref()
            == Some("2026-03-24T15:00:00Z")
    });
    // The old proposals remain paused, with only the component UID for a title.
    let next = replica().unwrap().provider.unwrap().replica.unwrap();
    check_proposals(&next, "editable-event@example.invalid", true);
    assert!(visits().is_empty());
    assert_eq!(
        block_on(client.event_details(visit.id.clone())),
        Err(CoreError::NotFound)
    );

    // A sent invitation alone invalidates privacy, even before anyone accepts.
    other_client(GUEST, &["signup"], "");
    other_client(OWNER, &["replica", "invite", GUEST], "");
    refresh();
    wait_until("invited replica excluded", || {
        let lists = calendars();
        lists.len() == 1 && lists[0].provider.is_none() && lists[0].name == "Fixture calendar"
    });
    assert!(visits().is_empty());
    assert_eq!(week(&client), ordinary);
    block_on(client.sign_out(false)).unwrap();
}

// Compare by SDK UID. Only the selected operation's state, its revision and the
// collection cursor can change. This also compares the exact control and ICS bytes.
fn assert_discarded(mut before: Value, after: &Value, state: &str) {
    assert_ne!(before["stoken"], after["stoken"]);
    before["stoken"] = after["stoken"].clone();
    let (uid, row) = before["rows"]
        .as_object_mut()
        .unwrap()
        .iter_mut()
        .find(|(_, row)| row["op"]["state"] == state)
        .unwrap();
    let revision = &after["rows"][uid.as_str()]["etag"];
    assert_ne!(row["etag"], *revision);
    row["etag"] = revision.clone();
    row["op"]["state"] = "discarded".into();
    assert_eq!(&before, after);
}

#[test]
#[ignore = "needs the server that round-trip.mjs starts"]
fn keep_provider_discards_only_the_reviewed_replica_operation() {
    const OWNER: &str = "internal-qa-replica-keep@example.test";
    other_client(OWNER, &["signup"], "");
    other_client(OWNER, &["replica", "review"], "");
    let snapshot = || -> Value {
        let text = other_client(OWNER, &["replica", "snapshot"], "");
        serde_json::from_str(&text).unwrap()
    };
    let mut before = snapshot();
    let client = open(&data_folder(OWNER), &Arc::default());
    let login = sign_in(&client, OWNER, setting("SS_FIXTURE_PASSWORD"));
    assert_eq!(login, Ok(SignInStep::Done));
    wait_until("initial sync", || phase(&client) == SyncPhase::Idle);
    let owner = block_on(client.session_state()).unwrap();
    let keep = |id: &str| block_on(client.keep_replica(owner.clone(), id.to_owned()));
    let proposals = || {
        block_on(client.calendars())
            .unwrap()
            .into_iter()
            .find_map(|c| Some(c.provider?.replica?.proposals))
            .unwrap_or_default()
    };
    let selection = |state: &str| {
        proposals()
            .into_iter()
            .find(|p| p.state == state)
            .and_then(|p| p.review_id)
    };
    // Only the first discovery is explicit. Each Keep must schedule its own fresh read.
    let _ = block_on(client.calendar_connections()).unwrap();
    wait_until("four proposals", || proposals().len() == 4);
    assert!(selection("queued").is_none());
    for state in ["conflict", "denied", "unsupported"] {
        assert!(selection(state).is_some());
    }

    // Cancelling the confirmation just closes it without submitting the handle.
    drop(selection("conflict").unwrap());
    assert_eq!(snapshot(), before);

    // Change the selected item, its control, then an unrelated item that only
    // invalidates the collection cursor. None may silently rebase the selection.
    for target in ["conflict", "control", "queued"] {
        let stale = selection("conflict").unwrap();
        other_client(OWNER, &["replica", "touch", target], "");
        let changed = snapshot();
        assert_ne!(before["stoken"], changed["stoken"]);
        assert_eq!(keep(&stale), Ok(ListStatus::Conflict));
        wait_until("new review after stale selection", || {
            selection("conflict").is_some_and(|id| id != stale)
        });
        assert_eq!(keep(&stale), Err(CoreError::AccessUnconfirmed));
        assert_eq!(snapshot(), changed);
        before = changed;
    }

    let id = selection("conflict").unwrap();
    assert_eq!(keep(&id), Ok(ListStatus::Done));
    wait_until("confirmed discard", || {
        proposals().len() == 3 && selection("conflict").is_none()
    });
    let saved = snapshot();
    assert_discarded(before, &saved, "conflict");
    assert_eq!(keep(&id), Err(CoreError::AccessUnconfirmed));
    assert_eq!(snapshot(), saved);

    // The proxy forwards the transaction but closes the connection before its answer.
    let denied = selection("denied").unwrap();
    let lost = Lost::answers();
    let result = keep(&denied);
    drop(lost);
    assert_eq!(result, Ok(ListStatus::Unconfirmed));
    wait_until("unanswered discard reconciled", || {
        proposals().len() == 2 && selection("denied").is_none()
    });
    let reconciled = snapshot();
    assert_discarded(saved, &reconciled, "denied");
    assert_eq!(keep(&denied), Err(CoreError::AccessUnconfirmed));
    assert_eq!(snapshot(), reconciled);

    wait_until("current unsupported selection", || {
        selection("unsupported").is_some()
    });
    let mut wrong = owner.clone();
    let SessionState::SignedIn { username, .. } = &mut wrong else {
        panic!("expected signed-in owner");
    };
    *username = "internal-qa-other@example.test".into();
    let request = client.keep_replica(wrong, selection("unsupported").unwrap());
    assert_eq!(block_on(request), Err(CoreError::AccessUnconfirmed));
    assert_eq!(snapshot(), reconciled);
    block_on(client.sign_out(false)).unwrap();
}

fn conflict_row(snapshot: &Value) -> &Value {
    snapshot["rows"]
        .as_object()
        .unwrap()
        .values()
        .find(|row| row["op"]["state"] == "conflict")
        .unwrap()
}

// Remove exactly one new SDK UID, then compare every remaining record as for Keep.
fn assert_replaced(before: Value, mut after: Value) {
    const OLD: &str = "44444444-4444-4444-8444-444444444444";
    const CURRENT: &str = "33333333-3333-4333-8333-333333333333";
    let conflict = conflict_row(&before);
    let old = before["rows"].as_object().unwrap();
    let rows = after["rows"].as_object_mut().unwrap();
    let uid = rows.keys().find(|id| !old.contains_key(*id)).unwrap();
    let uid = uid.clone();
    let added = rows.remove(&uid).unwrap();
    assert_eq!(added["header"], conflict["header"]);

    let mut expected = conflict["op"].clone();
    assert!(expected["predecessorOpUid"].is_string());
    assert_eq!(expected["baseProviderVersion"], OLD);
    assert_eq!(expected["changes"][0]["before"], "Old agenda");
    expected["state"] = "queued".into();
    expected["predecessorOpUid"] = Value::Null;
    expected["baseProviderVersion"] = CURRENT.into();
    // The provider already has the requested LOCATION. Only SUMMARY needs a write.
    expected["changes"] = serde_json::json!([{
        "field": "SUMMARY", "before": "Review the workshop agenda", "after": "My workshop"
    }]);
    assert_eq!(added["op"], expected);
    assert_discarded(before, &after, "conflict");
}

#[test]
#[ignore = "needs the server that round-trip.mjs starts"]
fn apply_mine_replaces_the_reviewed_replica_operation_once() {
    const APPLY: &str = "internal-qa-replica-apply@example.test";
    const LOST: &str = "internal-qa-replica-lost@example.test";
    for (user, expected) in [(APPLY, ListStatus::Done), (LOST, ListStatus::Unconfirmed)] {
        other_client(user, &["signup"], "");
        other_client(user, &["replica", "review", "apply"], "");
        let snapshot = |replaced: bool| -> Value {
            let args: &[&str] = if replaced {
                &["replica", "snapshot", "replaced"]
            } else {
                &["replica", "snapshot"]
            };
            serde_json::from_str(&other_client(user, args, "")).unwrap()
        };
        let client = open(&data_folder(user), &Arc::default());
        let login = sign_in(&client, user, setting("SS_FIXTURE_PASSWORD"));
        assert_eq!(login, Ok(SignInStep::Done));
        wait_until("initial sync", || phase(&client) == SyncPhase::Idle);
        let owner = block_on(client.session_state()).unwrap();
        let apply = |id: &str| block_on(client.apply_replica(owner.clone(), id.to_owned()));
        let proposals = || {
            block_on(client.calendars())
                .unwrap()
                .into_iter()
                .find_map(|c| Some(c.provider?.replica?.proposals))
                .unwrap_or_default()
        };
        let selection = || {
            proposals()
                .into_iter()
                .find(|p| p.state == "conflict" && p.can_apply)
                .and_then(|p| p.review_id)
        };
        let _ = block_on(client.calendar_connections()).unwrap();
        wait_until("reviewable conflict", || selection().is_some());
        let shown = proposals();
        assert_eq!(shown.len(), 4);
        for proposal in &shown {
            assert_eq!(proposal.can_apply, proposal.state == "conflict");
        }

        // Even an event revision with identical ICS and provider version invalidates the review.
        let stale = selection().unwrap();
        let mut original = snapshot(false);
        other_client(user, &["replica", "touch", "event"], "");
        let before = snapshot(false);
        let event = conflict_row(&before)["op"]["eventUid"].as_str().unwrap();
        let revision = &before["rows"][event]["etag"];
        assert_ne!(original["rows"][event]["etag"], *revision);
        assert_ne!(original["stoken"], before["stoken"]);
        original["rows"][event]["etag"] = revision.clone();
        original["stoken"] = before["stoken"].clone();
        assert_eq!(original, before);
        assert_eq!(apply(&stale), Ok(ListStatus::Conflict));
        wait_until("review the changed event", || {
            selection().is_some_and(|id| id != stale)
        });
        assert_eq!(apply(&stale), Err(CoreError::AccessUnconfirmed));
        assert_eq!(snapshot(false), before);

        // A split write would lose the answer to its first transaction. Both
        // changes must already be visible when the client reconciles that loss.
        let id = selection().unwrap();
        let lost = (expected == ListStatus::Unconfirmed).then(Lost::answers);
        let result = apply(&id);
        drop(lost);
        assert_eq!(result, Ok(expected));
        wait_until("replacement discovered without replay", || {
            let current = proposals();
            current.len() == 4
                && current.iter().filter(|p| p.state == "queued").count() == 2
                && current
                    .iter()
                    .all(|p| !p.can_apply && p.state != "conflict")
        });
        let saved = snapshot(true);
        assert_replaced(before, saved.clone());
        assert_eq!(apply(&id), Err(CoreError::AccessUnconfirmed));
        assert!(block_on(client.waiting_changes()).unwrap().is_empty());
        block_on(client.sync_now()).unwrap();
        wait_until("sync after apply", || phase(&client) == SyncPhase::Idle);
        assert_eq!(snapshot(true), saved);
        block_on(client.sign_out(false)).unwrap();
    }
}

/// The app of a second user, who makes changes.
struct Writer {
    client: Arc<CoreClient>,
    calendar: String,
}

impl Writer {
    fn occurrence(&self, title: &str, on: i32) -> Occurrence {
        let first = CivilDate {
            year: 2026,
            month: 6,
            day: on,
        };
        let days = block_on(self.client.days(first, 1, BERLIN.to_owned())).unwrap();
        let mut events = days[0].occurrences.iter();
        events.find(|event| event.title == title).unwrap().clone()
    }

    fn open(&self, title: &str, on: i32) -> EventDetails {
        let id = self.occurrence(title, on).id;
        block_on(self.client.event_details(id)).unwrap()
    }

    fn create(&self, title: &str, day: i32) -> SaveResult {
        let draft = draft(&self.calendar, title, day);
        block_on(self.client.create_event(draft, None)).unwrap()
    }

    /// Saves what the editor opened under another title.
    fn rename(&self, opened: &EventDetails, title: &str, scope: EditScope) -> SaveResult {
        let draft = EventDraft {
            title: title.to_owned(),
            ..opened.draft.clone()
        };
        let (id, revision) = (opened.occurrence_id.clone(), opened.revision.clone());
        block_on(self.client.update_event(id, revision, draft, scope, None)).unwrap()
    }

    /// The next sync does the same by itself, so it can be done already.
    fn retry(&self, change_id: &str) {
        let retried = block_on(self.client.retry_change(change_id.to_owned()));
        let is_done = matches!(retried, Ok(SaveResult::Saved) | Err(CoreError::NotFound));
        assert!(is_done, "{retried:?}");
    }

    /// A whole sync. After a lost answer the app only sends again once the server has answered.
    fn sync(&self) {
        block_on(self.client.sync_now()).unwrap();
        wait_until("the sync", || {
            let phase = phase(&self.client);
            if phase == SyncPhase::Offline {
                // One that began without a connection.
                block_on(self.client.sync_now()).unwrap();
            }
            phase == SyncPhase::Idle
        });
    }

    fn waiting(&self) -> Vec<String> {
        let saves = block_on(self.client.waiting_changes()).unwrap();
        saves.into_iter().map(|save| save.title).collect()
    }

    fn sync_until(&self, what: &str, is_so: impl Fn() -> bool) {
        block_on(self.client.sync_now()).unwrap();
        wait_until(what, is_so);
    }

    fn shows(&self, expected: &[(i32, &str)]) -> bool {
        let expected = expected
            .iter()
            .map(|(day, title)| (*day, (*title).to_owned()));
        week(&self.client) == expected.collect::<Vec<_>>()
    }
}

/// An hour in the morning, before the other client's events.
fn draft(calendar: &str, title: &str, day: i32) -> EventDraft {
    let at = |hour| CivilDateTime {
        date: CivilDate {
            year: 2026,
            month: 6,
            day,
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
            start: at(8),
            end: at(9),
            zone: Some(BERLIN.to_owned()),
        },
        repeat: RepeatRule::Never,
    }
}

/// What the other client finds on the server.
fn stored() -> Vec<Value> {
    serde_json::from_str(&other_client(WRITER, &["show"], "")).unwrap()
}

/// The only stored event with this line.
fn stored_with(line: &str) -> Value {
    let mut found = stored().into_iter().filter(|event| {
        let mut lines = event["content"].as_str().unwrap().split("\r\n");
        lines.any(|stored| stored == line)
    });
    let event = found
        .next()
        .unwrap_or_else(|| panic!("nothing with {line}"));
    assert!(found.next().is_none(), "more than one with {line}");
    event
}

/// The only thing in the other client's `tasks` or `contacts`, as it is stored.
fn only_stored(list: &str) -> Value {
    let stored = other_client(LISTER, &[list, "show"], "");
    let stored: Vec<Value> = serde_json::from_str(&stored).unwrap();
    assert_eq!(stored.len(), 1);
    stored[0].clone()
}

fn has_line(stored: &Value, line: &str) -> bool {
    let mut lines = stored["content"].as_str().unwrap().split("\r\n");
    lines.any(|stored| stored == line)
}

fn check_private_links(client: &CoreClient, link: NoteContactLink) {
    let owner = block_on(client.session_state()).unwrap();
    let read = || block_on(client.note_links(owner.clone())).unwrap();
    let set = |active| block_on(client.set_note_link(owner.clone(), link.clone(), active));
    let peer = || other_client(LISTER, &["links"], "");
    assert!(read().is_empty());
    assert_eq!(set(true), Ok(ListStatus::Done));
    assert_eq!(read(), vec![link.clone()]);
    assert_eq!(peer(), "1 true");
    assert_eq!(set(true), Ok(ListStatus::Done));
    assert_eq!(peer(), "1 true");
    assert_eq!(set(false), Ok(ListStatus::Done));
    assert!(read().is_empty());
    assert_eq!(peer(), "2 false");

    // Use two ordinary notebooks. The imported one has an attachment,
    // which correctly prevents moving a note out of that notebook.
    let book = |name: &str| {
        let request = client.create_list(ListKind::Note, name.into(), "#975310".into());
        let created = block_on(request).unwrap();
        assert_eq!(created.status, ListStatus::Done);
        wait_until("link test notebook", || {
            phase(client) == SyncPhase::Idle
                && block_on(client.notebooks())
                    .unwrap()
                    .iter()
                    .any(|b| b.id == created.id)
        });
        created.id
    };
    let source = book("Source");
    let target = book("Target");
    let draft = NoteDraft {
        notebook_id: source,
        title: "Linked".to_owned(),
        text: "Body".to_owned(),
    };
    let saved = block_on(client.create_note(draft, None)).unwrap();
    assert_eq!(saved.result, SaveResult::Saved);
    let note = saved.current.unwrap();
    let mut moving = NoteContactLink {
        note_id: note.note_id.clone(),
        contact_id: link.contact_id.clone(),
    };
    wait_until("idle before move", || phase(client) == SyncPhase::Idle);
    // A v2 unlink must override this older link even at a lower counter.
    other_client(
        LISTER,
        &["legacy-link", &moving.note_id, &moving.contact_id],
        "",
    );
    assert_eq!(read(), vec![moving.clone()]);
    let result = block_on(client.move_note(note.note_id, note.revision, target)).unwrap();
    let MoveResult::Saved { item_id } = result.outcome else {
        panic!("linked note did not move");
    };
    assert!(result.links_confirmed);
    assert_ne!(moving.note_id, item_id);
    moving.note_id = item_id;
    assert_eq!(read(), vec![moving.clone()]);
    let request = client.set_note_link(owner.clone(), moving, false);
    assert_eq!(block_on(request), Ok(ListStatus::Done));
    assert!(read().is_empty());
}

#[test]
#[ignore = "needs the server that round-trip.mjs starts"]
fn tasks_and_contacts_go_both_ways() {
    let today = CivilDate {
        year: 2026,
        month: 6,
        day: 2,
    };
    other_client(LISTER, &["signup"], "");
    for list in ["tasks", "contacts", "notes"] {
        other_client(LISTER, &[list, "make"], "");
    }
    let task = "BEGIN:VCALENDAR\r\nVERSION:2.0\r\nBEGIN:VTODO\r\nUID:one\r\nSUMMARY:Milk\r\n\
                X-OTHER;X-A=1:kept\r\nDUE;TZID=Europe/Berlin:20300602T160517\r\n\
                BEGIN:VALARM\r\nACTION:DISPLAY\r\nTRIGGER;RELATED=END:-PT37M\r\n\
                DESCRIPTION:Remember milk\r\nX-ALARM:kept\r\nEND:VALARM\r\nEND:VTODO\r\nEND:VCALENDAR\r\n";
    let task = other_client(LISTER, &["tasks", "add"], task);
    let body = "# Café\n\n- [ ] Milk\n";
    other_client(LISTER, &["notes", "add"], body);
    other_client(LISTER, &["notes", "add", "attachment"], "Not a note");
    let folder = data_folder(LISTER);
    let secrets = Arc::default();
    let client = open(&folder, &secrets);
    let password = setting("SS_FIXTURE_PASSWORD");
    let signed_in = sign_in_with(&client, LISTER, password, true);
    assert_eq!(signed_in, Ok(SignInStep::Done));

    let tasks = || block_on(client.tasks(String::new(), today, BERLIN.to_owned())).unwrap();
    wait_until("the task", || tasks().iter().any(|one| one.title == "Milk"));
    let lists = block_on(client.task_lists()).unwrap();
    assert_eq!((lists.len(), lists[0].name.as_str()), (1, "Fixture tasks"));
    let notes = |query: &str| {
        let books = block_on(client.notebooks()).unwrap();
        let ids = books.into_iter().map(|one| one.id).collect();
        block_on(client.notes(query.to_owned(), ids)).unwrap()
    };
    wait_until("the notebook", || !notes("").is_empty());
    let visible = notes("");
    assert_eq!(visible.len(), 1);
    assert_eq!(visible[0].title, "fixture");
    assert_eq!(notes("CAFE"), visible);
    let note = block_on(client.note_details(visible[0].id.clone())).unwrap();
    assert_eq!(note.draft.text, body);
    assert_eq!(note.revision, visible[0].revision);
    let exported = block_on(client.export_data(ListKind::Note, None)).unwrap();
    assert_eq!((exported.count, exported.skipped), (1, 0));
    assert_eq!(exported.files.len(), 1);
    assert!(exported.files[0].bytes.ends_with(body.as_bytes()));
    let list = Some(lists[0].id.clone());
    let exported = block_on(client.export_data(ListKind::Task, list)).unwrap();
    assert_eq!((exported.count, exported.skipped), (1, 0));
    let calendar = std::str::from_utf8(&exported.files[0].bytes).unwrap();
    assert!(calendar.contains("X-OTHER;X-A=1:kept"));
    let mut renamed = note.draft;
    renamed.title = "A new title".to_owned();
    let result = block_on(client.update_note(note.note_id, note.revision, renamed, None));
    assert_eq!(result.unwrap().result, SaveResult::Saved);
    let stored = other_client(LISTER, &["notes", "show"], "");
    let stored: Vec<Value> = serde_json::from_str(&stored).unwrap();
    assert_eq!(stored.len(), 2);
    let saved = stored.iter().find(|item| item["content"] == body).unwrap();
    assert_eq!(saved["meta"]["name"], "A new title");
    assert_eq!(saved["meta"]["other"]["kept"], true);
    let foreign = stored
        .iter()
        .find(|item| item["meta"]["type"] == "attachment");
    let uid = foreign.unwrap()["uid"].as_str().unwrap();
    let id = format!("{}/{}", visible[0].notebook_id, uid);
    assert_eq!(block_on(client.note_details(id)), Err(CoreError::NotFound));
    // The calendar is still there, and only that.
    assert_eq!(block_on(client.calendars()).unwrap().len(), 1);
    let details = block_on(client.task_details(tasks()[0].id.clone())).unwrap();
    let mut draft = details.draft;
    assert_eq!(draft.reminder, TaskReminder::Before { minutes: 37 });
    draft.reminder = TaskReminder::Before { minutes: 60 };
    let edit = client.update_task(details.task_id, details.revision, draft, None);
    assert_eq!(block_on(edit), Ok(SaveResult::Saved));
    let shown = tasks().remove(0);
    let done = client.set_task_done(shown.id.clone(), shown.revision, true);
    assert_eq!(block_on(done), Ok(SaveResult::Saved));
    let stored = only_stored("tasks");
    assert_eq!(stored["uid"], *task);
    for line in [
        "SUMMARY:Milk",
        "STATUS:COMPLETED",
        "X-OTHER;X-A=1:kept",
        "DUE;TZID=Europe/Berlin:20300602T160517",
        "TRIGGER;RELATED=END:-PT1H",
        "DESCRIPTION:Remember milk",
        "X-ALARM:kept",
    ] {
        assert!(has_line(&stored, line), "{stored}");
    }
    assert!(!has_line(&stored, "TRIGGER;RELATED=END:-PT37M"));
    let changed = stored["content"]
        .as_str()
        .unwrap()
        .replace("Milk", "Brot; 日本");
    other_client(LISTER, &["tasks", "edit", &task], &changed);
    block_on(client.sync_now()).unwrap();
    wait_until("the other title", || tasks()[0].title == "Brot; 日本");
    let shown = tasks().remove(0);
    assert_eq!(shown.progress, TaskProgress::Completed);
    let deleted = client.delete_task(shown.id, shown.revision, None);
    assert_eq!(block_on(deleted), Ok(SaveResult::Saved));
    assert_eq!(other_client(LISTER, &["tasks", "show"], ""), "[]");

    let book = block_on(client.address_books()).unwrap()[0].id.clone();
    let draft = ContactDraft {
        book_id: book,
        shown_name: String::new(),
        prefix: String::new(),
        given: "Zoë".to_owned(),
        middle: String::new(),
        family: "Müller; 日本".to_owned(),
        suffix: String::new(),
        company: String::new(),
        departments: Vec::new(),
        job_title: String::new(),
        notes: String::new(),
        phones: vec![ContactRow {
            stored_row: None,
            kind: "cell".to_owned(),
            value: "+49 30 1".to_owned(),
        }],
        emails: Vec::new(),
        addresses: Vec::new(),
        more: Vec::new(),
        born: None,
        labels: vec!["Brass ensemble".into()],
        favorite: false,
    };
    let jpeg = include_bytes!("../src/fake/photo.jpg").to_vec();
    let photo = PhotoEdit::Replace { jpeg: jpeg.clone() };
    let created = client.create_contact(draft, photo, None);
    assert_eq!(block_on(created), Ok(SaveResult::Saved));
    let stored = only_stored("contacts");
    assert_eq!(stored["meta"]["name"], stored["uid"]);
    assert!(has_line(&stored, "TEL;TYPE=cell:+49 30 1"), "{stored}");
    let uid = stored["uid"].as_str().unwrap();
    let changed = stored["content"].as_str().unwrap();
    let changed = changed.replace("END:VCARD", "NOTE:Theirs\r\nEND:VCARD");
    other_client(LISTER, &["contacts", "edit", uid], &changed);
    block_on(client.sync_now()).unwrap();
    let contacts = || block_on(client.contacts("muller".to_owned())).unwrap();
    let details = || block_on(client.contact_details(contacts()[0].id.clone())).unwrap();
    wait_until("the note", || details().draft.notes == "Theirs");
    let shown = details();
    let photo = block_on(client.contact_photo(shown.contact_id.clone()));
    assert_eq!(photo, Ok(Some(jpeg)));
    wait_until("idle before linking", || phase(&client) == SyncPhase::Idle);
    let link = NoteContactLink {
        note_id: visible[0].id.clone(),
        contact_id: shown.contact_id.clone(),
    };
    check_private_links(&client, link);
    let deleted = client.delete_contact(shown.contact_id, shown.revision, None);
    assert_eq!(block_on(deleted), Ok(SaveResult::Saved));
    assert_eq!(other_client(LISTER, &["contacts", "show"], ""), "[]");
    wait_until("the complete list", || phase(&client) == SyncPhase::Idle);
    drop(client);
    let client = open(&folder, &secrets);
    // The opening view is idle too. Wait for the worker to load.
    wait_until("the stored session", || {
        block_on(client.session_state()) != Ok(SessionState::Opening)
    });
    assert_eq!(remembered(&client), Some(true));
    block_on(client.sync_now()).unwrap();
    wait_until("the restored account", || phase(&client) == SyncPhase::Idle);
    let owner = block_on(client.session_state()).unwrap();
    let sharing = block_on(client.sharing_lists(owner.clone())).unwrap();
    let book = sharing
        .iter()
        .find(|row| row.list_id == lists[0].id)
        .unwrap();
    assert_eq!(book.role, SharingRole::Admin);
    let members = client.sharing_members(owner.clone(), book.list_id.clone());
    assert!(block_on(members).unwrap().is_empty());
    assert!(block_on(client.sent_invitations(owner)).unwrap().is_empty());
    let expired = check_invitations(&client);
    let last = block_on(client.list_controls(lists[0].id.clone())).unwrap();
    assert_eq!(last.delete_block, Some(ListBlock::LastOne));
    let create = client.create_list(ListKind::Note, "Ideas".into(), "#975310".into());
    let created = block_on(create).unwrap();
    assert_eq!(created.status, ListStatus::Done);
    let id = created.id;
    let books = || block_on(client.notebooks()).unwrap();
    let controls = || block_on(client.list_controls(id.clone())).unwrap();
    wait_until("the new notebook", || {
        books().iter().any(|book| book.id == id) && controls().can_edit
    });
    let original = block_on(client.list_controls(visible[0].notebook_id.clone())).unwrap();
    assert_eq!(original.delete_block, Some(ListBlock::Unreadable));
    let change = client.change_list(
        id.clone(),
        controls().revision,
        Some("Plans".into()),
        Some("#112233".into()),
    );
    assert_eq!(block_on(change).unwrap().status, ListStatus::Done);
    wait_until("the renamed notebook", || {
        books()
            .iter()
            .any(|book| book.id == id && book.name == "Plans" && book.color == "#112233")
            && controls().can_edit
    });
    let delete = client.delete_list(id.clone(), controls().revision);
    assert_eq!(block_on(delete).unwrap().status, ListStatus::Done);
    wait_until("the removed notebook", || {
        books().iter().all(|book| book.id != id)
    });
    // A rename can be newer than the last item in the notebook.
    let create = client.create_list(ListKind::Note, "Ideas".into(), "#975310".into());
    let id = block_on(create).unwrap().id;
    let controls = || block_on(client.list_controls(id.clone())).unwrap();
    wait_until("another notebook", || {
        books().iter().any(|book| book.id == id) && controls().can_edit
    });
    let draft = NoteDraft {
        notebook_id: id.clone(),
        title: "Plan".into(),
        text: "One".into(),
    };
    let saved = block_on(client.create_note(draft, None)).unwrap();
    assert_eq!(saved.result, SaveResult::Saved);
    wait_until("the saved note", || {
        controls().count == 1 && controls().can_edit
    });
    let change = client.change_list(id.clone(), controls().revision, Some("Later".into()), None);
    assert_eq!(block_on(change).unwrap().status, ListStatus::Done);
    wait_until("renamed after saving", || {
        books()
            .iter()
            .any(|book| book.id == id && book.name == "Later")
            && controls().can_edit
    });
    let delete = client.delete_list(id.clone(), controls().revision);
    assert_eq!(block_on(delete).unwrap().status, ListStatus::Done);
    wait_until("the removed populated notebook", || {
        books().iter().all(|book| book.id != id)
    });
    let details = block_on(client.account_details()).unwrap();
    let expected = other_client(LISTER, &["fingerprint"], "");
    assert!(!expected.is_empty() && details.fingerprint.as_deref() == Some(expected.as_str()));
    assert!(details.plan.is_none() && details.storage_percent.is_none());
    let settings = block_on(client.settings()).unwrap();
    assert!(settings.loaded && !settings.unsent);
    let first = client.change_setting("firstDayOfWeek".into(), "sunday".into());
    assert!(block_on(first).unwrap().unsent);
    assert_eq!(block_on(client.send_settings()), Ok(ListStatus::Done));
    let hour = client.change_setting("dayStartHour".into(), "6".into());
    assert!(block_on(hour).unwrap().unsent);
    assert_eq!(block_on(client.send_settings()), Ok(ListStatus::Done));
    block_on(client.sign_out(false)).unwrap();
    drop(client);
    // A fresh device with no cached preferences reads both edits.
    let second = open(&folder.join("second"), &Arc::default());
    let password = setting("SS_FIXTURE_PASSWORD");
    assert_eq!(sign_in(&second, LISTER, password), Ok(SignInStep::Done));
    wait_until("the second account sync", || {
        phase(&second) == SyncPhase::Idle
    });
    let next = block_on(second.session_state()).unwrap();
    assert!(block_on(second.send_invite(next, expired)).is_err());
    let settings = block_on(second.settings()).unwrap();
    assert!(settings.loaded && !settings.unsent);
    assert_eq!(settings.first_day_of_week, "sunday");
    assert_eq!(settings.day_start_hour, 6);
    // The contact is gone and this device has no local history. Only the
    // account's encrypted suggestion index can still supply its label.
    block_on(second.refresh_label_suggestions()).unwrap();
    let matches = second.label_suggestions("BRASS".into(), vec![]);
    assert_eq!(block_on(matches).unwrap(), ["Brass ensemble"]);
    block_on(second.sign_out(false)).unwrap();
}

fn check_invitations(client: &CoreClient) -> String {
    let owner = block_on(client.session_state()).unwrap();
    let recipient = "invited@example.test";
    other_client(recipient, &["signup"], "");
    let fingerprint = other_client(recipient, &["fingerprint"], "");
    let lists = block_on(client.sharing_lists(owner.clone())).unwrap();
    let ids: Vec<_> = lists.iter().map(|list| list.list_id.clone()).collect();
    assert!(ids.len() >= 3);
    let prepare = |targets, name: &str| {
        let request =
            client.prepare_invite(owner.clone(), targets, name.to_owned(), SharingRole::Reader);
        block_on(request)
    };
    let pair = || ids[..2].to_vec();
    assert!(prepare(pair(), LISTER).is_err());
    assert!(prepare(vec![ids[0].clone(); 2], recipient).is_err());
    let missing = prepare(pair(), "missing@example.test");
    assert_eq!(missing, Err(CoreError::NotFound));
    let first = prepare(pair(), recipient).unwrap();
    assert_eq!(first.fingerprint, fingerprint);
    let replacement = prepare(pair(), recipient).unwrap();
    assert_ne!(first.check_id, replacement.check_id);
    assert!(block_on(client.send_invite(owner.clone(), first.check_id)).is_err());
    assert!(block_on(client.sent_invitations(owner.clone()))
        .unwrap()
        .is_empty());
    block_on(client.discard_invite(replacement.check_id.clone())).unwrap();
    assert!(block_on(client.send_invite(owner.clone(), replacement.check_id)).is_err());
    let check = prepare(pair(), recipient).unwrap();
    let send = || block_on(client.send_invite(owner.clone(), check.check_id.clone()));
    let results = send().unwrap();
    assert_eq!(results.len(), 2);
    assert!(results.iter().all(|row| row.status == ListStatus::Done));
    assert!(send().is_err());
    let sent = block_on(client.sent_invitations(owner.clone())).unwrap();
    assert_eq!(sent.len(), 2);
    for id in pair() {
        assert!(sent.iter().any(|row| row.list_id == id
            && row.username == recipient
            && row.role == SharingRole::Reader));
    }
    assert!(prepare(pair(), recipient).is_err());
    let single = || prepare(vec![ids[2].clone()], recipient).unwrap().check_id;
    let send_one = || block_on(client.send_invite(owner.clone(), single())).unwrap();
    assert_eq!(send_one()[0].status, ListStatus::Done);
    let cancel = |row| block_on(client.cancel_invitation(owner.clone(), row));
    let sent = block_on(client.sent_invitations(owner.clone())).unwrap();
    let third = sent.iter().find(|row| row.list_id == ids[2]).unwrap();
    let mut stale = third.clone();
    stale.role = SharingRole::Admin;
    assert_eq!(cancel(stale), Ok(ListStatus::Conflict));
    assert_eq!(cancel(third.clone()), Ok(ListStatus::Done));
    assert_eq!(cancel(third.clone()), Ok(ListStatus::Conflict));
    check_received(client, recipient, &pair());
    single()
}

fn check_received(client: &CoreClient, recipient: &str, ids: &[String]) {
    let peer = open(&data_folder(recipient), &Arc::default());
    let login = sign_in(&peer, recipient, setting("SS_FIXTURE_PASSWORD"));
    assert_eq!(login, Ok(SignInStep::Done));
    wait_until("recipient sync", || phase(&peer) == SyncPhase::Idle);
    let owner = block_on(peer.session_state()).unwrap();
    let inbox = || block_on(peer.received_invitations(owner.clone())).unwrap();
    let answer = |row: &ReceivedInvitation, accept| {
        block_on(peer.answer_invitation(owner.clone(), row.check_id.clone(), accept))
    };
    let mixed = Path::new(&setting("SS_FIXTURE_WORK")).join("mixed-inbox");
    fs::write(&mixed, []).unwrap();
    let rows = inbox();
    assert_eq!(rows.len(), 6);
    assert!(rows[..2]
        .iter()
        .all(|row| row.kind.is_some() && row.problem.is_none()));
    assert_eq!(rows[2].problem, Some(InvitationProblem::Unreadable));
    assert_eq!(rows[3].problem, Some(InvitationProblem::MissingIdentity));
    for row in &rows[4..] {
        assert_eq!(row.problem, Some(InvitationProblem::Ambiguous));
        assert!(answer(row, false).is_err());
    }
    assert!(answer(&rows[3], true).is_err());
    assert_eq!(answer(&rows[2], false), Ok(ListStatus::Done));
    let stale = inbox();
    let current = inbox();
    assert_eq!(current.len(), 6);
    assert!(answer(&stale[0], true).is_err());
    let sender = other_client(LISTER, &["fingerprint"], "");
    for row in &current[..2] {
        assert_eq!(row.sender, LISTER);
        assert_eq!(row.fingerprint, sender);
        assert_eq!(row.role, SharingRole::Reader);
        assert!(row.kind.is_some());
    }
    assert_eq!(answer(&current[0], false), Ok(ListStatus::Done));
    assert!(answer(&current[0], true).is_err());
    assert_eq!(answer(&current[1], true), Ok(ListStatus::Done));
    assert!(answer(&current[1], true).is_err());
    fs::remove_file(mixed).unwrap();
    wait_until("accepted list", || phase(&peer) == SyncPhase::Idle);
    assert!(inbox().is_empty());
    let lists = block_on(peer.sharing_lists(owner.clone())).unwrap();
    let mut shared = lists.iter().filter(|row| ids.contains(&row.list_id));
    let accepted = shared.next().unwrap();
    assert_eq!(Some(accepted.kind), current[1].kind);
    assert_eq!(accepted.role, SharingRole::Reader);
    assert!(shared.next().is_none());
    let admin = block_on(client.session_state()).unwrap();
    let id = accepted.list_id.clone();
    let members = || block_on(client.sharing_members(admin.clone(), id.clone())).unwrap();
    let change =
        |member, role| block_on(client.change_member(admin.clone(), id.clone(), member, role));
    let reader = members().pop().unwrap();
    assert_eq!(reader.username, recipient);
    assert_eq!(reader.role, SharingRole::Reader);
    let edit = Some(SharingRole::Editor);
    assert_eq!(change(reader.clone(), edit), Ok(ListStatus::Done));
    assert_eq!(change(reader.clone(), None), Ok(ListStatus::Conflict));
    let editor = members().pop().unwrap();
    assert_eq!(editor.role, SharingRole::Editor);
    let leave = |row| block_on(peer.leave_list(owner.clone(), row));
    assert_eq!(leave(accepted.clone()), Ok(ListStatus::Conflict));
    let read = Some(SharingRole::Reader);
    assert_eq!(change(editor, read), Ok(ListStatus::Done));
    assert_eq!(leave(accepted.clone()), Ok(ListStatus::Done));
    wait_until("left list", || phase(&peer) == SyncPhase::Idle);
    let remaining = block_on(peer.sharing_lists(owner.clone())).unwrap();
    assert!(remaining.iter().all(|list| list.list_id != id));
    assert!(members().is_empty());

    // A second share exercises removal from the administering account.
    let offer = client.prepare_invite(
        admin.clone(),
        vec![id.clone()],
        recipient.into(),
        SharingRole::Reader,
    );
    let check = block_on(offer).unwrap();
    let send = client.send_invite(admin.clone(), check.check_id);
    assert_eq!(block_on(send).unwrap()[0].status, ListStatus::Done);
    assert_eq!(answer(&inbox()[0], true), Ok(ListStatus::Done));
    wait_until("shared again", || phase(&peer) == SyncPhase::Idle);
    assert_eq!(change(reader, None), Ok(ListStatus::Done));
    assert!(members().is_empty());
    block_on(peer.sync_now()).unwrap();
    wait_until("removed member", || phase(&peer) == SyncPhase::Idle);
    let remaining = block_on(peer.sharing_lists(owner.clone())).unwrap();
    assert!(remaining.iter().all(|list| list.list_id != id));
    check_two_factor_settings(&peer, recipient);
    block_on(peer.sign_out(false)).unwrap();
}

fn check_two_factor_settings(peer: &CoreClient, recipient: &str) {
    let owner = block_on(peer.session_state()).unwrap();
    let read = || {
        block_on(peer.two_factor_status(owner.clone()))
            .unwrap()
            .unwrap()
    };
    assert!(read().enrollment_available);
    let start = || block_on(peer.start_two_factor(owner.clone())).unwrap();
    let cancelled = start();
    let id = cancelled.setup_id;
    block_on(peer.cancel_two_factor_setup(id.clone())).unwrap();
    assert!(block_on(peer.confirm_two_factor_setup(owner.clone(), id, "123456".into())).is_err());
    let setup = start();
    let code = other_client(recipient, &["fixture-code"], &setup.secret);
    let confirm = peer.confirm_two_factor_setup(owner.clone(), setup.setup_id, code);
    let TwoFactorChange::Enabled { recovery_codes } = block_on(confirm).unwrap() else {
        panic!("setup was not confirmed");
    };
    assert_eq!(recovery_codes.len(), 10);
    assert!(read().enabled);
    let method = TwoFactorMethod::RecoveryCode;
    let renew = peer.renew_recovery_codes(owner.clone(), method, recovery_codes[0].clone());
    let TwoFactorChange::Enabled {
        recovery_codes: fresh,
    } = block_on(renew).unwrap()
    else {
        panic!("replacement was not confirmed");
    };
    assert_eq!(fresh.len(), 10);
    assert!(fresh != recovery_codes);
    let turn_off = peer.turn_off_two_factor(owner.clone(), method, fresh[0].clone());
    assert!(matches!(block_on(turn_off), Ok(TwoFactorChange::Disabled)));
    assert!(!read().enabled);
}

fn change_id(result: SaveResult) -> String {
    match result {
        SaveResult::Waiting { change_id } => change_id,
        other => panic!("{other:?}"),
    }
}

/// While this is there, changes get no answer, see `round-trip.mjs`.
struct Lost(PathBuf);

impl Lost {
    fn answers() -> Self {
        Self::losing("answer")
    }

    fn requests() -> Self {
        Self::losing("request")
    }

    fn everything() -> Self {
        Self::losing("everything")
    }

    fn losing(what: &str) -> Self {
        let file = Path::new(&setting("SS_FIXTURE_WORK")).join("lose");
        fs::write(&file, what).unwrap();
        Self(file)
    }
}

impl Drop for Lost {
    fn drop(&mut self) {
        fs::remove_file(&self.0).unwrap();
    }
}

#[test]
#[ignore = "needs the server that round-trip.mjs starts"]
fn changes_reach_the_other_client() {
    const ONE: EditScope = EditScope::ThisOccurrence;
    const ALL: EditScope = EditScope::AllOccurrences;
    let password = setting("SS_FIXTURE_PASSWORD");
    let client = open(&data_folder(WRITER), &Arc::default());
    other_client(WRITER, &["signup"], "");
    assert_eq!(
        sign_in(&client, WRITER, password.clone()),
        Ok(SignInStep::Done)
    );
    wait_until("the first sync", || phase(&client) == SyncPhase::Idle);
    let calendar = block_on(client.calendars()).unwrap()[0].id.clone();
    let app = Writer { client, calendar };

    // A new event.
    assert_eq!(app.create("Arzt; 日本", 2), SaveResult::Saved);
    assert!(app.shows(&[(2, "Arzt; 日本")]));
    let new = stored_with("SUMMARY:Arzt\\; 日本");
    assert_eq!(new["meta"]["name"], new["uid"]);
    stored_with("DTSTART;TZID=Europe/Berlin:20260602T080000");

    // A change keeps what the app does not know.
    let series = "X-OTHER;X-A=1:kept\r\nRRULE:FREQ=DAILY;COUNT=3\r\n\
                  BEGIN:VALARM\r\nACTION:DISPLAY\r\nX-MORE:kept\r\nEND:VALARM\r\n";
    let uid = other_client(WRITER, &["add"], &event("Daily", series));
    let daily = [(2, "Arzt; 日本"), (2, "Daily"), (3, "Daily"), (4, "Daily")];
    app.sync_until("the series", || app.shows(&daily));
    let opened = app.open("Daily", 3);
    assert_eq!(app.rename(&opened, "Class", ALL), SaveResult::Saved);
    let changed = stored_with("SUMMARY:Class");
    assert_eq!(changed["uid"], *uid);
    let content = changed["content"].as_str().unwrap();
    assert!(content.contains("\r\nX-OTHER;X-A=1:kept\r\n"));
    assert!(content.contains("\r\nX-MORE:kept\r\nEND:VALARM\r\n"));
    assert_eq!(changed["meta"]["name"], "fixture");
    assert_eq!(changed["meta"]["other"]["kept"], true);

    // The editor's version is out of date now, which shows before the server is asked.
    assert_eq!(app.rename(&opened, "Old", ALL), SaveResult::Conflict);

    // One occurrence leaves the series, both in one step.
    let opened = app.open("Class", 3);
    assert_eq!(app.rename(&opened, "Moved", ONE), SaveResult::Saved);
    let split = [(2, "Arzt; 日本"), (2, "Class"), (3, "Moved"), (4, "Class")];
    assert!(app.shows(&split));
    assert_eq!(stored().len(), 3);
    stored_with("SUMMARY:Moved");
    let series = stored_with("EXDATE;TZID=Europe/Berlin:20260603T100000");
    assert_eq!(series["uid"], *uid);

    // If the series changed meanwhile, neither of the two is saved.
    let opened = app.open("Class", 4);
    let theirs = event("Theirs", "RRULE:FREQ=DAILY;COUNT=3\r\n");
    other_client(WRITER, &["edit", &uid], &theirs);
    assert_eq!(app.rename(&opened, "Mine", ONE), SaveResult::Conflict);
    assert_eq!(stored().len(), 3);
    assert_eq!(stored_with("SUMMARY:Theirs")["uid"], *uid);
    let theirs = [
        (2, "Arzt; 日本"),
        (2, "Theirs"),
        (3, "Moved"),
        (3, "Theirs"),
        (4, "Theirs"),
    ];
    let sorted = |mut events: Vec<(i32, String)>| {
        events.sort();
        events
    };
    let expected = sorted(theirs.map(|(day, title)| (day, title.to_owned())).into());
    app.sync_until("the other version", || {
        sorted(week(&app.client)) == expected
    });

    for (title, day) in [("Theirs", 3), ("Moved", 3), ("Arzt; 日本", 2)] {
        let event = app.occurrence(title, day);
        let deleted = app.client.delete_event(event.id, event.revision, ALL, None);
        assert_eq!(block_on(deleted), Ok(SaveResult::Saved));
    }
    assert!(app.shows(&[]));
    assert!(stored().is_empty());

    // A second client must see exactly one master on each side of the cut.
    other_client(
        WRITER,
        &["add"],
        &event("Earlier", "RRULE:FREQ=DAILY;COUNT=4\r\n"),
    );
    app.sync_until("four dates", || {
        app.shows(&[
            (2, "Earlier"),
            (3, "Earlier"),
            (4, "Earlier"),
            (5, "Earlier"),
        ])
    });
    let later = EditScope::ThisAndFuture;
    assert_eq!(
        app.rename(&app.open("Earlier", 4), "Later", later),
        SaveResult::Saved
    );
    assert_eq!(stored().len(), 2);
    let earlier = stored_with("SUMMARY:Earlier");
    assert!(earlier["content"]
        .as_str()
        .unwrap()
        .contains("UNTIL=20260604T075959Z"));
    let new_series = stored_with("SUMMARY:Later");
    assert!(new_series["content"].as_str().unwrap().contains("COUNT=2"));
    let last = app.occurrence("Later", 5);
    assert_eq!(
        block_on(app.client.delete_event(last.id, last.revision, later, None)),
        Ok(SaveResult::Saved)
    );
    assert!(app.shows(&[(2, "Earlier"), (3, "Earlier"), (4, "Later")]));
    for (title, day) in [("Earlier", 2), ("Later", 4)] {
        let first = app.occurrence(title, day);
        assert_eq!(
            block_on(app.client.delete_event(first.id, first.revision, ALL, None)),
            Ok(SaveResult::Saved)
        );
    }
    assert!(stored().is_empty());

    dates_without_a_rule_are_read_only(&app);

    // The access token is too old. The session is renewed and the change saved, once.
    assert_eq!(other_client(WRITER, &["renewals"], ""), "0");
    other_client(WRITER, &["expire"], "");
    assert_eq!(app.create("Renewed", 1), SaveResult::Saved);
    stored_with("SUMMARY:Renewed");
    assert_eq!(other_client(WRITER, &["renewals"], ""), "1");

    unanswered_changes_are_sorted_out(&app);
    two_factor_ends_the_session(&app, password);

    // Calendars that this user can only read: one of someone else, and one the web app fills.
    other_client(WRITER, &["share"], "");
    other_client(WRITER, &["birthdays", "active"], "");
    let calendars = || block_on(app.client.calendars()).unwrap();
    app.sync_until("the other calendars", || calendars().len() == 3);
    for calendar in calendars() {
        let is_own = calendar.name == "Fixture calendar";
        assert_eq!(calendar.can_write, is_own, "{}", calendar.name);
        if !is_own {
            let refused = app.client.create_event(draft(&calendar.id, "No", 1), None);
            assert_eq!(block_on(refused), Err(CoreError::ReadOnly));
        }
    }
    let has_birthdays = || calendars().iter().any(|one| one.name == "Birthdays");
    let owner = block_on(app.client.session_state()).unwrap();
    let enabled = || block_on(app.client.birthdays(owner.clone())).unwrap();
    assert!(enabled());
    other_client(WRITER, &["birthdays", "retired"], "");
    assert!(!enabled());
    app.sync_until("the end of the birthdays", || !has_birthdays());
    assert_eq!(calendars().len(), 2);
    other_client(WRITER, &["birthdays", "active"], "");
    app.sync_until("the birthdays again", has_birthdays);
    assert!(enabled());
    check_birthday_writes(&app, &owner);
    block_on(app.client.sign_out(false)).unwrap();
}

fn check_birthday_writes(app: &Writer, owner: &SessionState) {
    use BirthdayAction::*;
    use BirthdayProgress::*;
    assert_eq!(remembered(&app.client), Some(true));
    let step = |action| {
        wait_until("idle before the birthday step", || {
            phase(&app.client) == SyncPhase::Idle
        });
        assert!(app.waiting().is_empty());
        block_on(app.client.set_birthdays(owner.clone(), action))
            .unwrap_or_else(|error| panic!("birthday {action:?} failed: {error:?}"))
    };
    let generated = || -> Vec<Value> {
        serde_json::from_str(&other_client(WRITER, &["generated", "show"], "")).unwrap()
    };
    // Clear the timer from the preceding marker change before seeding the book.
    assert_eq!(step(Refresh), Done);
    other_client(WRITER, &["contacts", "make"], "");
    let card = "BEGIN:VCARD\r\nVERSION:3.0\r\nFN:Robin\r\nPHOTO;ENCODING=b;TYPE=JPEG:/9j/2Q==\r\nBDAY:1980-02-29\r\nEND:VCARD\r\n";
    let person = other_client(WRITER, &["contacts", "add"], card);
    let own = other_client(WRITER, &["generated", "add"], &event("Keep", ""));
    assert_eq!(step(Refresh), More);
    assert_eq!(step(Refresh), Done);
    let rows = generated();
    assert_eq!(rows.len(), 2);
    let birthday = rows.iter().find(|r| r["uid"] != own).unwrap();
    let text = birthday["content"].as_str().unwrap();
    assert!(text.contains("SUMMARY:🎂 Robin"));
    assert!(text.contains("BYMONTHDAY=-1"));
    assert!(!text.contains("1980"));
    let changed = card.replace("Robin", "Sam").replace("02-29", "06-03");
    other_client(WRITER, &["contacts", "edit", &person], &changed);
    // No change to Settings. Ordinary sync should refresh an enabled calendar.
    app.sync_until("the contact's new birthday", || {
        week(&app.client).contains(&(3, "🎂 Sam".to_owned()))
    });
    let link = app.occurrence("🎂 Sam", 3).birthday_of.unwrap();
    assert!(link.ends_with(&format!("/{person}")));
    assert!(generated().iter().any(|r| r["uid"] == birthday["uid"]
        && r["content"].as_str().unwrap().contains("SUMMARY:🎂 Sam")));
    assert_eq!(step(Disable), More);
    assert_eq!(step(Disable), More);
    assert_eq!(step(Disable), Done);
    assert_eq!(step(Refresh), Done);
    assert!(!block_on(app.client.birthdays(owner.clone())).unwrap());
    assert_eq!(generated().len(), 1);
    assert_eq!(generated()[0]["uid"], own);
    assert_eq!(step(Enable), More);
    assert_eq!(step(Refresh), More);
    assert_eq!(step(Refresh), Done);
    assert!(block_on(app.client.birthdays(owner.clone())).unwrap());
}

fn dates_without_a_rule_are_read_only(app: &Writer) {
    let content = event("Extra date", "RDATE;TZID=Europe/Berlin:20260605T100000\r\n");
    let uid = other_client(WRITER, &["add"], &content);
    app.sync_until("the first date", || app.shows(&[(2, "Extra date")]));
    let opened = app.open("Extra date", 2);
    let client = &app.client;
    for scope in [EditScope::ThisOccurrence, EditScope::AllOccurrences] {
        let id = opened.occurrence_id.clone();
        let rev = opened.revision.clone();
        let mut moved = opened.draft.clone();
        moved.span = draft(&app.calendar, "Extra date", 2).span;
        let update = client.update_event(id.clone(), rev.clone(), moved, scope, None);
        assert!(matches!(
            block_on(update),
            Err(CoreError::Unsupported { .. })
        ));
        let delete = client.delete_event(id, rev, scope, None);
        assert!(matches!(
            block_on(delete),
            Err(CoreError::Unsupported { .. })
        ));
    }
    assert_eq!(stored_with("SUMMARY:Extra date")["content"], content);
    other_client(WRITER, &["delete", &uid], "");
    app.sync_until("the deletion", || app.shows(&[]));
}

/// Starts and ends with one event on the first day.
fn unanswered_changes_are_sorted_out(app: &Writer) {
    const ALL: EditScope = EditScope::AllOccurrences;

    // Saved, but the app does not know. It finds the event and does not save it twice.
    let lost = Lost::answers();
    let save = change_id(app.create("Two", 2));
    app.retry(&save);
    assert!(app.waiting().is_empty());
    // Without the user, the next sync finds it.
    change_id(app.create("Three", 3));
    wait_until("the end of the doubt", || {
        // One to send it, one to look for it.
        block_on(app.client.sync_now()).unwrap();
        app.waiting().is_empty()
    });
    drop(lost);
    app.sync();
    assert!(app.shows(&[(1, "Renewed"), (2, "Two"), (3, "Three")]));
    assert_eq!(stored().len(), 3);

    // Not saved.
    let lost = Lost::requests();
    let save = change_id(app.rename(&app.open("Two", 2), "Second", ALL));
    let retried = block_on(app.client.retry_change(save.clone())).unwrap();
    assert_eq!(change_id(retried), save);
    assert_eq!(app.waiting(), ["Second"]);
    // The user sees it all the same.
    assert!(app.occurrence("Second", 2).waiting);
    assert_eq!(
        block_on(app.client.sign_out(false)),
        Err(CoreError::WaitingChanges { count: 1 })
    );
    drop(lost);
    app.retry(&save);
    stored_with("SUMMARY:Second");
    app.sync();

    // Not saved, and then someone else changed the event.
    let lost = Lost::requests();
    let opened = app.open("Three", 3);
    let save = change_id(app.rename(&opened, "Third", ALL));
    let uid = stored_with("SUMMARY:Three")["uid"]
        .as_str()
        .unwrap()
        .to_owned();
    other_client(WRITER, &["edit", &uid], &event("Theirs", ""));
    drop(lost);
    app.sync();
    // What the user typed stays until the user no longer needs it.
    let kept = block_on(app.client.waiting_changes()).unwrap();
    assert_eq!(kept[0].state, WaitingState::Conflict);
    let WaitingContent::ForEvent {
        occurrence_id: Some(id),
        revision: Some(revision),
        scope: ALL,
        draft: Some(typed),
        schedule_replaced,
    } = kept[0].content.clone()
    else {
        panic!("{kept:?}");
    };
    assert_eq!(
        (typed.title.as_str(), &id),
        ("Third", &opened.occurrence_id)
    );
    // The other client moved it, and the user did not.
    assert_eq!(typed.span, app.open("Theirs", 2).draft.span);
    assert!(!schedule_replaced);
    assert!(app.shows(&[(1, "Renewed"), (2, "Second"), (2, "Theirs")]));

    // As long as the event is there, the kept text cannot become a second one.
    let replaces = Some(save.clone());
    let another = app.client.create_event(typed.clone(), replaces.clone());
    assert_eq!(block_on(another), Ok(SaveResult::Conflict));
    // An answer that saves nothing leaves the kept text alone.
    let old = app
        .client
        .update_event(id.clone(), opened.revision, typed, ALL, replaces.clone());
    assert_eq!(block_on(old), Ok(SaveResult::Conflict));
    assert_eq!(app.waiting(), ["Third"]);
    let now = block_on(app.client.event_details(id.clone())).unwrap();
    assert_eq!(now.revision, revision);
    let saved = app
        .client
        .update_event(id, revision, now.draft, ALL, replaces);
    assert_eq!(block_on(saved), Ok(SaveResult::Saved));
    assert!(app.waiting().is_empty());
    let gone = app.client.discard_change(save);
    assert_eq!(block_on(gone), Err(CoreError::NotFound));
    stored_with("SUMMARY:Theirs");

    one_occurrence_is_kept_while_the_rule_changes(app);
    for title in ["Second", "Theirs"] {
        let event = app.occurrence(title, 2);
        let deleted = app.client.delete_event(event.id, event.revision, ALL, None);
        assert_eq!(block_on(deleted), Ok(SaveResult::Saved));
    }
}

fn one_occurrence_is_kept_while_the_rule_changes(app: &Writer) {
    const ONE: EditScope = EditScope::ThisOccurrence;
    let has_daily = |on: i32| week(&app.client).contains(&(on, "Daily".to_owned()));
    let series = |days: i32| event("Daily", &format!("RRULE:FREQ=DAILY;COUNT={days}\r\n"));

    let uid = other_client(WRITER, &["add"], &series(3));
    app.sync_until("the series", || has_daily(4));
    let lost = Lost::requests();
    let save = change_id(app.rename(&app.open("Daily", 3), "Once", ONE));
    other_client(WRITER, &["edit", &uid], &series(4));
    drop(lost);
    app.sync();
    assert!(has_daily(5));

    let kept = block_on(app.client.waiting_changes()).unwrap();
    let WaitingContent::ForEvent {
        occurrence_id: Some(id),
        revision: Some(revision),
        scope: ONE,
        draft: Some(typed),
        ..
    } = kept[0].content.clone()
    else {
        panic!("{kept:?}");
    };
    // The app offers to change only this one if the rule is the one the series has now.
    let now = block_on(app.client.event_details(id.clone())).unwrap();
    assert_eq!(typed.repeat, now.draft.repeat);
    // If it changes between the two calls, it does not count.
    let typed = EventDraft {
        repeat: RepeatRule::Never,
        ..typed
    };
    let saved = app
        .client
        .update_event(id, revision, typed, ONE, Some(save));
    assert_eq!(block_on(saved), Ok(SaveResult::Saved));
    assert!(app.waiting().is_empty());
    stored_with("SUMMARY:Once");
    assert!([2, 4, 5].into_iter().all(has_daily) && !has_daily(3));
    for (title, on) in [("Once", 3), ("Daily", 2)] {
        let event = app.occurrence(title, on);
        let deleted =
            app.client
                .delete_event(event.id, event.revision, EditScope::AllOccurrences, None);
        assert_eq!(block_on(deleted), Ok(SaveResult::Saved));
    }
}

/// A change without an answer outlives the end of the session.
fn two_factor_ends_the_session(app: &Writer, password: String) {
    app.sync();
    let status = || {
        let owner = block_on(app.client.session_state()).unwrap();
        block_on(app.client.two_factor_status(owner))
    };
    let before = status().unwrap().unwrap();
    assert!(!before.enabled && before.enrollment_available);
    let lost = Lost::requests();
    change_id(app.create("Waiting", 5));
    let codes = other_client(WRITER, &["two-factor"], "");
    drop(lost);
    let session = || block_on(app.client.session_state()).unwrap();
    app.sync_until("the end of the session", || {
        matches!(session(), SessionState::Ended { .. })
    });
    assert!(app.shows(&[(1, "Renewed"), (5, "Waiting")]));
    let refused = app.client.create_event(draft(&app.calendar, "No", 1), None);
    assert_eq!(block_on(refused), Err(CoreError::SessionEnded));

    assert_eq!(
        sign_in_with(&app.client, WRITER, password, true),
        Ok(SignInStep::TwoFactorNeeded)
    );
    let confirm =
        |method, code: &str| block_on(app.client.confirm_two_factor(method, code.to_owned()));
    assert_eq!(
        confirm(TwoFactorMethod::RecoveryCode, "0000-0000-0000-0000"),
        Err(CoreError::WrongTwoFactorCode)
    );
    let code = codes.lines().next().unwrap();
    assert_eq!(confirm(TwoFactorMethod::RecoveryCode, code), Ok(()));
    wait_until("the sync", || phase(&app.client) == SyncPhase::Idle);
    let enabled = status().unwrap().unwrap();
    assert!(enabled.enabled && !enabled.enrollment_available);
    assert_eq!(enabled.recovery_codes_remaining, 9);
    assert!(app.waiting().is_empty());
    stored_with("SUMMARY:Waiting");
}

/// Titles of what the server has of this user.
fn titles_of(user: &str) -> Vec<String> {
    let events: Vec<Value> = serde_json::from_str(&other_client(user, &["show"], "")).unwrap();
    let title = |event: &Value| {
        let mut lines = event["content"].as_str().unwrap().split("\r\n");
        let title = lines.find_map(|line| line.strip_prefix("SUMMARY:"));
        title.unwrap().to_owned()
    };
    let mut titles: Vec<String> = events.iter().map(title).collect();
    titles.sort();
    titles
}

/// In the files of the app and their names.
fn nothing_can_be_read(folder: &Path, words: &[&str]) {
    for entry in fs::read_dir(folder).unwrap() {
        let path = entry.unwrap().path();
        if path.is_dir() {
            nothing_can_be_read(&path, words);
            continue;
        }
        let mut content = match fs::read(&path) {
            // The app that was just closed is deleting its log.
            Err(error) if error.kind() == ErrorKind::NotFound => continue,
            content => content.unwrap(),
        };
        content.extend(path.file_name().unwrap().as_encoded_bytes());
        for word in words
            .iter()
            .chain(&[TRAVELLER, "SUMMARY", "Fixture calendar"])
        {
            let mut parts = content.windows(word.len());
            assert!(
                !parts.any(|part| part == word.as_bytes()),
                "{} can be read",
                path.display()
            );
        }
    }
}

#[test]
#[ignore = "needs the server that round-trip.mjs starts"]
fn changes_made_on_the_way_are_sent_at_home() {
    const ALL: EditScope = EditScope::AllOccurrences;
    let password = || setting("SS_FIXTURE_PASSWORD");
    for user in [TRAVELLER, COLLEAGUE] {
        other_client(user, &["signup"], "");
    }
    let uid = other_client(TRAVELLER, &["add"], &event("Here", ""));
    let store = Arc::<Store>::default();
    let start = |store: &Arc<Store>| {
        let client = open(&data_folder(TRAVELLER), store);
        let is_opening = || block_on(client.session_state()) == Ok(SessionState::Opening);
        wait_until("the account", || !is_opening());
        let calendars = block_on(client.calendars()).unwrap_or_default();
        let calendar = calendars.first().map(|one| one.id.clone());
        Writer {
            calendar: calendar.unwrap_or_default(),
            client,
        }
    };
    let app = start(&store);
    let signed_in = sign_in_with(&app.client, TRAVELLER, password(), true);
    assert_eq!(signed_in, Ok(SignInStep::Done));
    app.sync();
    block_on(app.client.set_offline_copy(true)).unwrap();
    drop(app);

    // Without a connection, and after another start.
    let lost = Lost::everything();
    let app = start(&store);
    assert!(app.shows(&[(2, "Here")]));
    let first = change_id(app.create("New", 3));
    let second = change_id(app.rename(&app.open("Here", 2), "There", ALL));
    let same = change_id(app.rename(&app.open("There", 2), "Away", ALL));
    assert!(first != second && second == same);
    drop(app);
    nothing_can_be_read(&data_folder(TRAVELLER), &["There", "Away", &password()]);
    let app = start(&store);
    let changes = block_on(app.client.waiting_changes()).unwrap();
    assert!(changes.iter().all(|change| change.stored));
    assert_eq!(app.waiting(), ["New", "Away"]);
    assert!(app.shows(&[(2, "Away"), (3, "New")]));
    drop(app);

    // Someone else signs in on this device. The changes are not theirs.
    let other = start(&Arc::default());
    drop(lost);
    let refused = sign_in(&other.client, COLLEAGUE, password());
    assert_eq!(refused, Err(CoreError::WaitingChanges { count: 2 }));
    drop(other);

    let app = start(&store);
    app.sync();
    assert!(app.waiting().is_empty());
    assert_eq!(titles_of(TRAVELLER), ["Away", "New"]);

    // A lost request and an edit after it, a restart, and someone else was faster.
    let lost = Lost::requests();
    let first = change_id(app.rename(&app.open("Away", 2), "Mine", ALL));
    let second = change_id(app.rename(&app.open("Mine", 2), "Mine too", ALL));
    drop(app);
    other_client(TRAVELLER, &["edit", &uid], &event("Theirs", ""));
    drop(lost);
    let app = start(&store);
    app.sync();
    let changes = block_on(app.client.waiting_changes()).unwrap();
    let kept: Vec<_> = changes
        .iter()
        .map(|change| (change.change_id.as_str(), change.state))
        .collect();
    let conflict = WaitingState::Conflict;
    assert_eq!(kept, [(&*first, conflict), (&*second, conflict)]);
    assert!(app.shows(&[(2, "Theirs"), (3, "New")]));

    // Only the known keys stay on the device.
    assert_eq!(block_on(app.client.sign_out(true)), Ok(()));
    assert_eq!(store.content(), None);
    let left = fs::read_dir(data_folder(TRAVELLER)).unwrap();
    let left: Vec<_> = left.map(|entry| entry.unwrap().file_name()).collect();
    assert_eq!(left, ["collection-keys"]);
    assert_eq!(titles_of(TRAVELLER), ["New", "Theirs"]);
}

#[test]
#[ignore = "needs the server that round-trip.mjs starts"]
fn a_damaged_event_does_not_hide_the_others() {
    other_client(UNLUCKY, &["signup"], "");
    let damaged = other_client(UNLUCKY, &["add"], &event("Damaged", ""));
    other_client(UNLUCKY, &["add"], &event("Whole", ""));
    other_client(UNLUCKY, &["damage", &damaged], "");
    let client = open(&data_folder(UNLUCKY), &Arc::default());
    let signed_in = sign_in(&client, UNLUCKY, setting("SS_FIXTURE_PASSWORD"));
    assert_eq!(signed_in, Ok(SignInStep::Done));
    let whole = [(2, "Whole".to_owned())];
    wait_until("the other event", || week(&client) == whole);
    wait_until("the end of the sync", || phase(&client) == SyncPhase::Idle);
    let calendar = block_on(client.calendars()).unwrap()[0].id.clone();
    let saved = block_on(client.create_event(draft(&calendar, "New", 1), None));
    assert_eq!(saved, Ok(SaveResult::Saved));
    block_on(client.sign_out(false)).unwrap();
}

/// `None` when signed out, else whether the session is stored.
fn remembered(client: &CoreClient) -> Option<bool> {
    match block_on(client.session_state()).unwrap() {
        SessionState::SignedIn { remembered, .. } => Some(remembered),
        SessionState::SignedOut => None,
        other => panic!("{other:?}"),
    }
}

/// Starts the app again.
fn reopen(store: &Arc<Store>) -> Arc<CoreClient> {
    let client = open(&data_folder(RETURNER), store);
    let is_opening = || block_on(client.session_state()) == Ok(SessionState::Opening);
    wait_until("the stored session", || !is_opening());
    client
}

#[test]
#[ignore = "needs the server that round-trip.mjs starts"]
fn a_session_outlives_the_app_if_the_user_wants() {
    let password = || setting("SS_FIXTURE_PASSWORD");
    let store = Arc::<Store>::default();
    other_client(RETURNER, &["signup"], "");
    other_client(RETURNER, &["add"], &event("Here", ""));
    let here = [(2, "Here".to_owned())];

    let client = reopen(&store);
    assert_eq!(remembered(&client), None);
    let signed_in = sign_in_with(&client, RETURNER, password(), true);
    assert_eq!(signed_in, Ok(SignInStep::Done));
    assert_eq!(remembered(&client), Some(true));
    // Two clients must not use the folder at the same time, and this one goes on with its step.
    let shows_it = |client: &CoreClient| {
        let phase = phase(client);
        let failed = matches!(phase, SyncPhase::Offline | SyncPhase::Failed);
        assert!(!failed, "the sync ended with {phase:?}");
        week(client) == here && phase == SyncPhase::Idle
    };
    wait_until("the first sync", || shows_it(&client));
    let status = block_on(client.sync_status()).unwrap();
    assert_eq!(status.copy_state, OfflineCopy::NotKept);
    block_on(client.set_offline_copy(true)).unwrap();
    drop(client);

    // After the first time the access token is too old, so each start needs what the one before
    // stored when it renewed the session.
    for _ in 0..3 {
        let client = reopen(&store);
        assert_eq!(remembered(&client), Some(true));
        wait_until("the event", || shows_it(&client));
        drop(client);
        other_client(RETURNER, &["expire"], "");
    }

    // Without a connection the app shows what it has read before.
    let lost = Lost::everything();
    let client = reopen(&store);
    assert_eq!(week(&client), here);
    wait_until("the failed sync", || phase(&client) == SyncPhase::Offline);
    assert_eq!(week(&client), here);
    let status = block_on(client.sync_status()).unwrap();
    assert_eq!(status.copy_state, OfflineCopy::Kept);
    assert!(status.last_synced.is_some());
    drop(lost);
    block_on(client.sync_now()).unwrap();
    wait_until("the sync", || shows_it(&client));
    drop(client);

    // Neither is the session deleted, nor can the server be asked to end it.
    let client = reopen(&store);
    wait_until("the event", || shows_it(&client));
    store.fails.store(true, Ordering::Relaxed);
    let lost = Lost::everything();
    let refused = block_on(client.sign_out(false));
    assert_eq!(refused, Err(CoreError::SessionStillStored));
    assert_eq!(remembered(&client), Some(true));
    drop(lost);
    // One of the two is enough. What is left does not work any more.
    block_on(client.sign_out(false)).unwrap();
    assert_eq!(remembered(&client), None);
    drop(client);
    assert!(store.content().is_some());
    let client = reopen(&store);
    assert_eq!(remembered(&client), None);

    // The store does not take the new session.
    let signed_in = sign_in_with(&client, RETURNER, password(), true);
    assert_eq!(signed_in, Ok(SignInStep::Done));
    assert_eq!(remembered(&client), Some(false));
    store.fails.store(false, Ordering::Relaxed);
    block_on(client.sign_out(false)).unwrap();
    assert_eq!(store.content(), None);

    // Without the wish to stay, nothing is stored.
    assert_eq!(sign_in(&client, RETURNER, password()), Ok(SignInStep::Done));
    assert_eq!(remembered(&client), Some(false));
    assert_eq!(store.content(), None);
    block_on(client.sign_out(false)).unwrap();
    drop(client);
    assert_eq!(remembered(&reopen(&store)), None);
    let pins = only_file(&data_folder(RETURNER));
    assert!(pins.starts_with(data_folder(RETURNER).join("collection-keys")));
}

/// What the hosted service's Billing says from now on.
fn billing_says(state: &str) {
    static REVISION: AtomicU32 = AtomicU32::new(100);
    let revision = REVISION.fetch_add(1, Ordering::Relaxed);
    let file = Path::new(&setting("SS_FIXTURE_WORK")).join("billing-state.json");
    let state = format!(r#"{{"revision":{revision},"states":["{state}"]}}"#);
    fs::write(file, state).unwrap();
}

fn access(client: &CoreClient) -> Option<AccountAccess> {
    match block_on(client.session_state()).unwrap() {
        SessionState::SignedIn { access, hosted, .. } => {
            assert!(hosted);
            Some(access)
        }
        _ => None,
    }
}

#[test]
#[ignore = "needs the server that round-trip.mjs starts"]
fn a_hosted_account_may_do_what_billing_says() {
    use AccountAccess::{ReadOnly, ReadWrite, Unconfirmed};

    other_client(SUBSCRIBER, &["signup"], "");
    other_client(SUBSCRIBER, &["add"], &event("Here", ""));
    let store = Arc::<Store>::default();
    let start = || {
        let folder = data_folder(SUBSCRIBER).to_str().unwrap().to_owned();
        let (hosted, billing) = (setting("SS_FIXTURE_HOSTED"), setting("SS_FIXTURE_BILLING"));
        let client = CoreClient::open_for_tests(folder, store.clone(), &hosted, &billing).unwrap();
        let is_opening = || block_on(client.session_state()) == Ok(SessionState::Opening);
        wait_until("the stored session", || !is_opening());
        client
    };
    let sign_in = |client: &CoreClient| {
        let password = setting("SS_FIXTURE_PASSWORD");
        block_on(client.sign_in(ServerChoice::Hosted, SUBSCRIBER.to_owned(), password, true))
    };
    let add = |client: &CoreClient| {
        let calendar = block_on(client.calendars()).unwrap()[0].id.clone();
        block_on(client.create_event(draft(&calendar, "New", 1), None))
    };
    let shows = |client: &CoreClient, titles: usize| {
        week(client).len() == titles && phase(client) == SyncPhase::Idle
    };

    billing_says("incomplete");
    let client = start();
    assert_eq!(sign_in(&client), Err(CoreError::NoHostedAccess));
    assert_eq!(
        block_on(client.session_state()),
        Ok(SessionState::SignedOut)
    );
    assert_eq!(store.content(), None);

    billing_says("unavailable");
    assert_eq!(sign_in(&client), Ok(SignInStep::Done));
    assert_eq!(access(&client), Some(Unconfirmed));
    wait_until("the event", || shows(&client, 1));
    assert_eq!(add(&client), Err(CoreError::AccessUnconfirmed));
    billing_says("active");
    block_on(client.sync_now()).unwrap();
    wait_until("the access", || access(&client) == Some(ReadWrite));
    wait_until("the sync", || shows(&client, 1));
    assert_eq!(add(&client), Ok(SaveResult::Saved));
    drop(client);

    // It was admitted before, so it goes on without Billing.
    billing_says("unavailable");
    let client = start();
    wait_until("the old access", || access(&client) == Some(ReadWrite));
    wait_until("both events", || shows(&client, 2));
    drop(client);

    billing_says("trialEnded");
    let client = start();
    wait_until("the end of the trial", || access(&client) == Some(ReadOnly));
    wait_until("both events", || shows(&client, 2));
    assert_eq!(add(&client), Err(CoreError::ReadOnly));
    drop(client);

    billing_says("missing");
    let client = start();
    let has_ended = || {
        let state = block_on(client.session_state());
        matches!(state, Ok(SessionState::Ended { .. }))
    };
    wait_until("the end of the access", has_ended);
    assert_eq!(sign_in(&client), Err(CoreError::NoHostedAccess));
    assert!(has_ended());
    billing_says("active");
    assert_eq!(sign_in(&client), Ok(SignInStep::Done));
    assert_eq!(access(&client), Some(ReadWrite));
    block_on(client.sign_out(false)).unwrap();
    assert_eq!(store.content(), None);
}

#[test]
#[ignore = "needs the server that round-trip.mjs starts"]
fn file_import_asks_again_and_consumes_each_choice_once() {
    const USER: &str = "import@example.test";
    other_client(USER, &["signup"], "");
    for list in ["tasks", "contacts", "notes"] {
        other_client(USER, &[list, "make"], "");
    }
    let client = open(&data_folder(USER), &Arc::default());
    let password = setting("SS_FIXTURE_PASSWORD");
    assert_eq!(
        sign_in_with(&client, USER, password, true),
        Ok(SignInStep::Done)
    );
    wait_until("all four lists", || {
        phase(&client) == SyncPhase::Idle && !block_on(client.notebooks()).unwrap().is_empty()
    });
    let enabled = client.set_device_value("import.markdown".into(), Some("true".into()));
    block_on(enabled).unwrap();
    let calendar = block_on(client.calendars()).unwrap().remove(0).id;
    let tasks = block_on(client.task_lists()).unwrap().remove(0).id;
    let contacts = block_on(client.address_books()).unwrap().remove(0).id;
    let notes = block_on(client.notebooks()).unwrap().remove(0).id;
    let task = "BEGIN:VCALENDAR\r\nVERSION:2.0\r\nBEGIN:VTODO\r\nUID:t1\r\nSUMMARY:Milk\r\n\
                END:VTODO\r\nEND:VCALENDAR\r\n";
    let card = "BEGIN:VCARD\r\nVERSION:3.0\r\nUID:c1\r\nFN:Milk\r\nEND:VCARD\r\n";
    let event = event("Milk", "RRULE:FREQ=DAILY;COUNT=3\r\n");
    for (kind, id, name, input, list) in [
        (ListKind::Event, calendar, "a.ics", event.as_str(), ""),
        (ListKind::Task, tasks.clone(), "b.ics", task, "tasks"),
        (ListKind::Contact, contacts, "c.vcf", card, "contacts"),
        (ListKind::Note, notes, "d.md", "Milk", "notes"),
    ] {
        let preview = |word| {
            let file = ImportFile {
                name: name.into(),
                bytes: input.replace("Milk", word).into_bytes(),
                modified_ms: None,
            };
            block_on(client.preview_import(kind, id.clone(), vec![file], false)).unwrap()
        };
        let save = |preview: ImportPreview, choice| {
            let result = block_on(client.import_step(preview.id.clone(), Some(choice))).unwrap();
            assert!(result.done);
            assert_eq!((result.pending, result.refused), (0, 0));
            assert!(block_on(client.import_step(preview.id, Some(choice))).is_err());
            (result.saved, result.skipped)
        };
        let new = preview("Milk");
        assert_eq!(new.matches, 0);
        assert_eq!(save(new, DuplicateChoice::Skip), (1, 0));
        let cancelled = preview("Cancelled");
        assert_eq!(cancelled.matches, 1);
        block_on(client.cancel_import(cancelled.id.clone())).unwrap();
        let retry = client.import_step(cancelled.id, Some(DuplicateChoice::Update));
        assert!(block_on(retry).is_err());
        assert_eq!(save(preview("Skipped"), DuplicateChoice::Skip), (0, 1));
        assert_eq!(save(preview("Tea"), DuplicateChoice::Update), (1, 0));
        assert_eq!(save(preview("Copy"), DuplicateChoice::AddCopies), (1, 0));
        let args = if list.is_empty() {
            vec!["show"]
        } else {
            vec![list, "show"]
        };
        let stored: Vec<Value> = serde_json::from_str(&other_client(USER, &args, "")).unwrap();
        assert_eq!(stored.len(), 2);
        for expected in ["Tea", "Copy"] {
            assert!(stored
                .iter()
                .any(|item| item["content"].as_str().unwrap().contains(expected)));
        }
        if kind == ListKind::Note {
            let ambiguous = preview("Ambiguous");
            assert_eq!(ambiguous.ambiguous, 1);
            assert_eq!(save(ambiguous, DuplicateChoice::Update), (0, 1));
        } else {
            let controls = || block_on(client.list_controls(id.clone())).unwrap();
            let clear = |revision| block_on(client.clear_list(id.clone(), revision)).unwrap();
            let before = controls();
            assert_eq!(before.count, 2);
            assert_eq!(clear("stale".into()).status, ListStatus::Conflict);
            assert_eq!(controls().count, 2);
            let result = clear(before.revision);
            assert_eq!(result.status, ListStatus::Done);
            assert_eq!(result.deleted, 2);
            assert!(result.next_revision.is_none());
            assert_eq!(controls().count, 0);
            let after: Vec<Value> = serde_json::from_str(&other_client(USER, &args, "")).unwrap();
            assert!(after.is_empty());
            block_on(client.sync_now()).unwrap();
            wait_until("sync after clearing", || phase(&client) == SyncPhase::Idle);
        }
    }

    // Force a sync after the first acknowledged batch. Only the original
    // confirmation may authorize the last task, even with a new sync cursor.
    block_on(client.sync_now()).unwrap();
    wait_until("sync before task import", || {
        phase(&client) == SyncPhase::Idle
    });
    let csv = ImportFile {
        name: "tasks.csv".into(),
        bytes: format!("CONTENT,DATE\nTask,daily\n{}", "Task,\n".repeat(20)).into_bytes(),
        modified_ms: None,
    };
    let plan = client.preview_import(ListKind::Task, tasks.clone(), vec![csv], false);
    let plan = block_on(plan).unwrap();
    assert_eq!(plan.incomplete, 1);
    let mut choice = Some(DuplicateChoice::Skip);
    for _ in 0..50 {
        let step = block_on(client.import_step(plan.id.clone(), choice.take())).unwrap();
        if step.done {
            assert_eq!(step.saved, 21);
            break;
        }
    }
    let before = block_on(client.list_controls(tasks.clone())).unwrap();
    assert_eq!(before.count, 21);
    let mut revision = Some(before.revision);
    let mut batches = Vec::new();
    for _ in 0..50 {
        let Some(token) = revision.take() else { break };
        let step = block_on(client.clear_list(tasks.clone(), token)).unwrap();
        assert_eq!(step.status, ListStatus::Done);
        revision = step.next_revision;
        if step.deleted > 0 {
            batches.push(step.deleted);
            if batches.len() == 1 {
                block_on(client.sync_now()).unwrap();
            }
        }
    }
    assert!(revision.is_none());
    assert_eq!(batches, [20, 1]);
    let stored = other_client(USER, &["tasks", "show"], "");
    assert!(serde_json::from_str::<Vec<Value>>(&stored)
        .unwrap()
        .is_empty());
}

#[test]
#[ignore = "needs the server that round-trip.mjs starts"]
fn registration_is_explicit_and_only_on_own_servers() {
    let email = "Internal-QA-Desktop-Signup@Example.test";
    let client = open(&data_folder(email), &Arc::default());
    let password = format!("Aa1{}", setting("SS_FIXTURE_PASSWORD"));
    let register =
        |url| block_on(client.create_account(url, email.to_owned(), password.clone(), false));
    let server = setting("SS_FIXTURE_SERVER");
    assert_eq!(register(server.clone()), Ok(Registration::SignedIn));
    assert_eq!(remembered(&client), Some(false));
    assert!(matches!(
        register(server),
        Err(CoreError::AccessUnconfirmed)
    ));
    block_on(client.sign_out(false)).unwrap();
    let canonical = email.to_ascii_lowercase();
    assert_eq!(sign_in(&client, &canonical, password), Ok(SignInStep::Done));
    block_on(client.sign_out(false)).unwrap();
}

//! The whole way of an event from another client to the app, through the repo's own sync server.
//! The other client uses the web app's library. `round-trip.mjs` starts the server and this test.

use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::Arc;
use std::thread;
use std::time::{Duration, Instant};

use futures_executor::block_on;
use silentsuite_core::*;

const BERLIN: &str = "Europe/Berlin";

fn setting(name: &str) -> String {
    std::env::var(name).unwrap_or_else(|_| panic!("run round-trip.mjs, which sets {name}"))
}

/// Runs the other client and returns what it printed.
fn other_client(arguments: &[&str], event: &str) -> String {
    let script = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/second-client.mjs");
    let mut client = Command::new("node")
        .arg(script)
        .args(arguments)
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

fn sign_in(client: &CoreClient, password: String) -> Result<SignInStep, CoreError> {
    let server = ServerChoice::SelfHosted {
        url: setting("SS_FIXTURE_SERVER"),
    };
    block_on(client.sign_in(server, setting("SS_FIXTURE_USER"), password, false))
}

fn open(folder: &Path) -> Arc<CoreClient> {
    CoreClient::open(folder.to_str().unwrap().to_owned()).unwrap()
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
    let folder = std::env::temp_dir().join(format!("round-trip-{}", std::process::id()));
    let client = open(&folder);

    // Before the account exists. Signing in must not create it, or signing up would fail.
    assert_eq!(
        sign_in(&client, password.clone()),
        Err(CoreError::WrongCredentials)
    );
    other_client(&["signup"], "");
    assert_eq!(
        sign_in(&client, password.chars().rev().collect()),
        Err(CoreError::WrongCredentials)
    );

    let uid = other_client(&["add"], &event("Müller 日本", ""));
    assert_eq!(sign_in(&client, password.clone()), Ok(SignInStep::Done));
    let first = [(2, "Müller 日本".to_owned())];
    wait_until("the first event", || week(&client) == first);
    wait_until("the end of the sync", || phase(&client) == SyncPhase::Idle);
    let calendars = block_on(client.calendars()).unwrap();
    assert_eq!(calendars.len(), 1);
    assert_eq!(calendars[0].name, "Fixture calendar");
    assert_eq!(calendars[0].color, "#3B82F6");
    assert!(calendars[0].can_write);

    let repeats = event("Daily", "RRULE:FREQ=DAILY;COUNT=3\r\n");
    other_client(&["edit", &uid], &repeats);
    block_on(client.sync_now()).unwrap();
    let daily = [2, 3, 4].map(|day| (day, "Daily".to_owned()));
    wait_until("the changed event", || week(&client) == daily);

    other_client(&["delete", &uid], "");
    block_on(client.sync_now()).unwrap();
    wait_until("the deletion", || week(&client).is_empty());

    other_client(&["add"], &event("Last", ""));
    block_on(client.sign_out(false)).unwrap();
    assert_eq!(block_on(client.calendars()), Err(CoreError::NotSignedIn));
    drop(client);

    // The known keys outlive the sign-out. If the server came with another key, nothing would be
    // read, so another known key does the same.
    let pins = only_file(&folder);
    let known = fs::read_to_string(&pins).unwrap();
    let (uid, _) = known.split_once(' ').unwrap();
    fs::write(&pins, format!("{uid} another-key\n")).unwrap();
    let client = open(&folder);
    assert_eq!(sign_in(&client, password), Ok(SignInStep::Done));
    wait_until("the refusal", || phase(&client) == SyncPhase::Failed);
    assert_eq!(block_on(client.calendars()), Ok(Vec::new()));
    assert!(week(&client).is_empty());

    fs::write(&pins, known).unwrap();
    block_on(client.sync_now()).unwrap();
    let last = [(2, "Last".to_owned())];
    wait_until("the event with the right key", || week(&client) == last);
    block_on(client.sign_out(false)).unwrap();
    fs::remove_dir_all(&folder).unwrap();
}

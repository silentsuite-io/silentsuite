//! An app that is killed in the middle: nothing it has reported is lost, and nothing is there twice.
//!
//! The app runs in a process of its own, which is this test again. It asks the test for everything
//! that outlives it, the server and the stored session, and says when it writes to the disk. So the
//! test can end it at each of these steps. A power cut is something else.

use std::io::{BufRead, BufReader, Write};
use std::net::{TcpListener, TcpStream};
use std::process::{Child, Command, Stdio};
use std::result::Result;
use std::sync::{mpsc, Mutex};
use std::{env, fs, thread};

use serde::{Deserialize, Serialize};

use super::offline_tests::*;
use super::queue_tests::{create, entries, on_server, rename, shown, ALL};
use super::*;
use crate::sign_in::tests::PASSWORD;
use crate::store::tests::AT_COMMIT;
use crate::test_server::Loses;
use crate::transport::{Answer, NoAnswer, Request};
use crate::SecretStoreError;

const PORT: &str = "SS_KILL_TEST_PORT";
const FOLDER: &str = "SS_KILL_TEST_FOLDER";
const WORK: &str = "SS_KILL_TEST_WORK";
const PASS: &str = "SS_KILL_TEST_PASSWORD";

/// What the app asks for or says. It goes on after the answer.
#[derive(Debug, Serialize, Deserialize)]
enum Said {
    /// Before and after each time it writes.
    Disk,
    Load,
    Save(Vec<u8>),
    Delete,
    Request(String, Vec<u8>),
    /// The first sync is over.
    Begins,
    /// So many steps of the work are done, as the user knows.
    Done(usize),
    /// The connection is there again.
    Connected,
}

#[derive(Serialize, Deserialize)]
enum Heard {
    Fine,
    Secret(Option<Vec<u8>>),
    /// The status and the content, or whether the request was sent.
    Answer(Result<(u16, Vec<u8>), bool>),
}

fn write_line(mut stream: &TcpStream, what: &impl Serialize) -> std::io::Result<()> {
    let mut line = serde_json::to_vec(what).unwrap();
    line.push(b'\n');
    stream.write_all(&line)
}

fn read_line<T: for<'a> Deserialize<'a>>(stream: &mut BufReader<TcpStream>) -> Option<T> {
    let mut line = String::new();
    stream.read_line(&mut line).ok()?;
    serde_json::from_str(&line).ok()
}

/// The way from the app to the test.
struct Outside(Mutex<BufReader<TcpStream>>);

impl Outside {
    fn say(&self, what: &Said) -> Heard {
        let mut stream = lock(&self.0);
        write_line(stream.get_ref(), what).unwrap();
        read_line(&mut stream).unwrap()
    }
}

impl SecretStore for Outside {
    fn load(&self) -> Result<Option<Vec<u8>>, SecretStoreError> {
        match self.say(&Said::Load) {
            Heard::Secret(secret) => Ok(secret),
            _ => Err(SecretStoreError::Failed),
        }
    }

    fn save(&self, secret: Vec<u8>) -> Result<(), SecretStoreError> {
        self.say(&Said::Save(secret));
        Ok(())
    }

    fn delete(&self) -> Result<(), SecretStoreError> {
        self.say(&Said::Delete);
        Ok(())
    }
}

struct Network(Arc<Outside>);

impl Http for Network {
    fn send(&self, request: &Request) -> Result<Answer, NoAnswer> {
        let said = Said::Request(request.url.to_string(), request.body.to_vec());
        match self.0.say(&said) {
            Heard::Answer(Ok((status, body))) => Ok(Answer {
                status,
                body,
                retry_after: None,
            }),
            Heard::Answer(Err(true)) => Err(NoAnswer::Unanswered),
            _ => Err(NoAnswer::NotSent),
        }
    }
}

#[test]
#[ignore = "this is the app that the other tests start"]
fn app() {
    let port: u16 = env::var(PORT).unwrap().parse().unwrap();
    let stream = TcpStream::connect(("127.0.0.1", port)).unwrap();
    let outside = Arc::new(Outside(Mutex::new(BufReader::new(stream))));
    let disk = outside.clone();
    AT_COMMIT.set(Some(Box::new(move || {
        disk.say(&Said::Disk);
    })));
    let (changes, _changes) = mpsc::channel();
    let account = RealAccount::new(
        Rc::new(Network(outside.clone())),
        env::var_os(FOLDER).unwrap().into(),
        Hosted::default(),
        outside.clone(),
        SharedView::default(),
        changes,
    );
    let mut account = account.unwrap();
    account.load();
    sync(&mut account);
    outside.say(&Said::Begins);
    let done = |steps| {
        outside.say(&Said::Done(steps));
    };
    match env::var(WORK).unwrap().as_str() {
        "edit" => {
            let calendar = calendar_of(&account);
            for (at, edit) in EDITS.iter().enumerate() {
                let result = edit(&mut account, &calendar);
                let is_kept = matches!(result, Ok(SaveResult::Saved | SaveResult::Waiting { .. }));
                assert!(is_kept, "{result:?}");
                done(at + 1);
            }
            outside.say(&Said::Connected);
            assert_eq!(sync(&mut account), SyncPhase::Idle);
        }
        "replace" => {
            let result = save_kept(&mut account);
            let is_kept = matches!(result, Ok(SaveResult::Saved | SaveResult::Waiting { .. }));
            assert!(is_kept, "{result:?}");
            done(1);
            outside.say(&Said::Connected);
            assert_eq!(sync(&mut account), SyncPhase::Idle);
        }
        "sign out" => {
            account.sign_out(true).unwrap();
            done(1);
            let server = ServerChoice::SelfHosted {
                url: "https://sync.example.com".to_owned(),
            };
            let step = account.sign_in(&server, "ada", env::var(PASS).unwrap(), true);
            assert_eq!(step, Ok(SignInStep::Done));
            done(2);
            assert_eq!(sync(&mut account), SyncPhase::Idle);
        }
        _ => {
            let calendar = calendar_of(&account);
            for at in 1.. {
                let result = create(&mut account, &calendar, &format!("Typed {at:04}"));
                assert!(matches!(result, Ok(SaveResult::Waiting { .. })));
                done(at);
            }
        }
    }
}

fn calendar_of(account: &RealAccount) -> String {
    let calendars = lock(&account.view).calendars().unwrap();
    calendars[0].id.clone()
}

type Edit = fn(&mut RealAccount, &str) -> crate::Result<SaveResult>;

static EDITS: [Edit; 4] = [
    |account, calendar| create(account, calendar, "Swimming"),
    |account, _| rename(account, "Lunch break", "Brunch at two"),
    |account, _| rename(account, "Brunch at two", "Dinner at six"),
    |account, _| {
        let old = shown(account, "Old meeting");
        account.delete_event(&old.id, &old.revision, ALL, None)
    },
];

/// What there is after each of them.
static STATES: [&[&str]; 5] = [
    &["Lunch break", "Old meeting"],
    &["Lunch break", "Old meeting", "Swimming"],
    &["Brunch at two", "Old meeting", "Swimming"],
    &["Dinner at six", "Old meeting", "Swimming"],
    &["Dinner at six", "Swimming"],
];

fn save_kept(account: &mut RealAccount) -> crate::Result<SaveResult> {
    let entry = entries(account).remove(0);
    let WaitingContent::ForEvent {
        occurrence_id: Some(id),
        revision: Some(revision),
        draft: Some(draft),
        ..
    } = entry.content
    else {
        panic!("{entry:?}");
    };
    account.update_event(&id, &revision, &draft, ALL, Some(&entry.change_id))
}

#[derive(Clone, Copy, Debug)]
enum Kill {
    /// Counted from the start.
    Before(usize),
    /// The app does not hear the answer to this one.
    After(usize),
    /// So long after the work has begun.
    Later(Duration),
}

/// How far the app came.
#[derive(Debug, Default)]
struct Ran {
    has_begun: bool,
    done: usize,
    /// Whether it had asked to sign in.
    signed_in_again: bool,
    /// The kill came too late.
    is_finished: bool,
}

/// The connection is as given from the first edit until the app says that it is there again.
fn run(device: &Device, work: &str, loses: Loses, kill: Kill) -> Ran {
    device.line.loses.set(Loses::Nothing);
    let listener = TcpListener::bind(("127.0.0.1", 0)).unwrap();
    let child = Command::new(env::current_exe().unwrap())
        .args(["account::kill_tests::app", "--exact", "--ignored"])
        .env(PORT, listener.local_addr().unwrap().port().to_string())
        .env(FOLDER, device.folder())
        .env(WORK, work)
        .env(PASS, PASSWORD.as_str())
        .stdout(Stdio::null())
        .spawn()
        .unwrap();
    let child = Arc::new(Mutex::new(child));
    let end = |child: &Mutex<Child>| {
        let mut child = lock(child);
        // An error means that it has ended by itself.
        let _ = child.kill();
        child.wait().unwrap().success()
    };
    let mut stream = BufReader::new(listener.accept().unwrap().0);
    let mut ran = Ran::default();
    let mut timer = None;
    let mut step = 0;
    while let Some(said) = read_line::<Said>(&mut stream) {
        step += 1;
        if matches!(kill, Kill::Before(at) if at == step) {
            break;
        }
        let heard = hear(device, loses, &said, &mut ran);
        if matches!(kill, Kill::After(at) if at == step) {
            break;
        }
        if let (Kill::Later(time), Said::Begins) = (kill, &said) {
            let child = child.clone();
            timer = Some(thread::spawn(move || {
                thread::sleep(time);
                end(&child);
            }));
        }
        if write_line(stream.get_ref(), &heard).is_err() {
            break;
        }
    }
    let was_killed = match kill {
        Kill::Before(at) | Kill::After(at) => at == step,
        Kill::Later(_) => true,
    };
    if was_killed {
        end(&child);
    } else {
        assert!(lock(&child).wait().unwrap().success(), "the app failed");
        ran.is_finished = true;
    }
    if let Some(timer) = timer {
        timer.join().unwrap();
    }
    device.line.loses.set(Loses::Nothing);
    ran
}

fn hear(device: &Device, loses: Loses, said: &Said, ran: &mut Ran) -> Heard {
    let secret = &device.secrets.secret;
    match said {
        Said::Disk => {}
        Said::Load => return Heard::Secret(lock(secret).clone()),
        Said::Save(new) => *lock(secret) = Some(new.clone()),
        Said::Delete => *lock(secret) = None,
        Said::Request(url, body) => {
            ran.signed_in_again |= url.contains("/login");
            let answer = device.line.send(&Request {
                method: crate::transport::Method::Post,
                url: url.parse().unwrap(),
                authorization: None,
                body,
                json: false,
                timeout: Duration::ZERO,
            });
            return Heard::Answer(match answer {
                Ok(answer) => Ok((answer.status, answer.body)),
                Err(error) => Err(error == NoAnswer::Unanswered),
            });
        }
        Said::Begins => {
            ran.has_begun = true;
            device.line.loses.set(loses);
        }
        Said::Done(steps) => ran.done = *steps,
        Said::Connected => device.line.loses.set(Loses::Nothing),
    }
    Heard::Fine
}

/// Kills the app at each step, before the step and after it, until it comes to its end.
fn at_each_step(mut run: impl FnMut(Kill) -> bool) {
    for at in 1..200 {
        let is_finished = run(Kill::Before(at));
        run(Kill::After(at));
        if is_finished {
            assert!(at > 15, "the app says less than it does");
            return;
        }
    }
    panic!("the app does not come to its end");
}

/// Nothing in the files can be read.
fn check_files(folder: &std::path::Path) {
    for entry in fs::read_dir(folder).unwrap() {
        let path = entry.unwrap().path();
        if path.is_dir() {
            check_files(&path);
            continue;
        }
        let content = fs::read(&path).unwrap();
        let words = STATES.iter().copied().flatten().copied();
        for word in words.chain([
            "SUMMARY",
            "BEGIN:VEVENT",
            "Theirs",
            "grant-",
            PASSWORD.as_str(),
        ]) {
            let mut parts = content.windows(word.len());
            let is_there = parts.any(|part| part == word.as_bytes());
            assert!(!is_there, "{} can be read", path.display());
        }
    }
}

fn new_device() -> Device {
    let device = Device::new(false);
    for title in STATES[0] {
        device.other.add(&device.calendar, &event(title));
    }
    device.server.page.set(1);
    device
}

/// What the app shows without a connection and what is there after the next sync.
fn start_again(device: &Device) -> (Vec<String>, RealAccount) {
    check_files(device.folder());
    device.server.page.set(usize::MAX);
    let account = device.start_offline();
    let before = titles(&account);
    drop(account);
    device.line.loses.set(Loses::Nothing);
    let mut account = device.start();
    assert_eq!(sync(&mut account), SyncPhase::Idle);
    (before, account)
}

fn edits_are_kept(loses: Loses) {
    at_each_step(|kill| {
        let device = new_device();
        let ran = run(&device, "edit", loses, kill);
        let (before, account) = start_again(&device);
        assert!(entries(&account).is_empty(), "{kill:?}, {ran:?}");
        let after = titles(&account);
        assert_eq!(after, on_server(&device), "{kill:?}, {ran:?}");
        // The next edit can be there although the user has not heard of it.
        let expected = &STATES[ran.done..(ran.done + 2).min(STATES.len())];
        assert!(
            expected.contains(&strings(&after).as_slice()),
            "{kill:?}, {ran:?}: {after:?}"
        );
        if ran.has_begun {
            assert_eq!(before, after, "{kill:?}, {ran:?}");
        }
        ran.is_finished
    });
}

fn strings(titles: &[String]) -> Vec<&str> {
    titles.iter().map(String::as_str).collect()
}

#[test]
fn edits_survive_a_kill_at_each_step() {
    edits_are_kept(Loses::Nothing);
}

#[test]
fn edits_without_a_connection_survive_a_kill_at_each_step() {
    edits_are_kept(Loses::Everything);
}

#[test]
fn edits_without_an_answer_survive_a_kill_at_each_step() {
    edits_are_kept(Loses::Answers);
}

#[test]
fn a_kept_change_or_the_one_that_replaces_it_survives() {
    for loses in [Loses::Nothing, Loses::Everything, Loses::Answers] {
        at_each_step(|kill| {
            let device = Device::new(false);
            let lunch = device.other.add(&device.calendar, &event("Lunch break"));
            device.sync_once();
            let mut account = device.start_offline();
            rename(&mut account, "Lunch break", "Brunch at two").unwrap();
            drop(account);
            device
                .other
                .edit(&device.calendar, &lunch, &event("Theirs"));
            device.sync_once();

            let ran = run(&device, "replace", loses, kill);
            let (_, account) = start_again(&device);
            let left = entries(&account);
            let after = titles(&account);
            assert_eq!(after, on_server(&device), "{kill:?}, {ran:?}");
            if after == ["Brunch at two"] {
                assert!(left.is_empty(), "{kill:?}, {ran:?}");
            } else {
                assert!(
                    ran.done == 0 && after == ["Theirs"],
                    "{kill:?}, {ran:?}: {after:?}"
                );
                assert_eq!(left.len(), 1, "{kill:?}, {ran:?}");
                assert_eq!(left[0].title, "Brunch at two");
            }
            ran.is_finished
        });
    }
}

#[test]
fn a_sign_out_that_is_killed_brings_nothing_back() {
    at_each_step(|kill| {
        let device = new_device();
        let ran = run(&device, "sign out", Loses::Nothing, kill);
        let account = device.start_offline();
        let is_out = is_signed_out(&account);
        // Until the wish to sign out was stored the user is still signed in, with everything.
        assert!(
            is_out || ran.done == 0 || ran.signed_in_again,
            "{kill:?}, {ran:?}"
        );
        assert!(!is_out || ran.done < 2, "{kill:?}, {ran:?}");
        drop(account);
        if is_out {
            assert_eq!(*lock(&device.secrets.secret), None, "{kill:?}, {ran:?}");
            let left = fs::read_dir(device.folder()).unwrap();
            let left: Vec<_> = left.map(|entry| entry.unwrap().file_name()).collect();
            assert!(
                left.iter().all(|name| name == "collection-keys"),
                "{kill:?}: {left:?}"
            );
        } else {
            let (_, account) = start_again(&device);
            assert_eq!(titles(&account), STATES[0], "{kill:?}, {ran:?}");
        }
        ran.is_finished
    });
}

#[test]
fn typed_events_survive_a_kill_at_any_moment() {
    let mut most = 0;
    for at in 0..50 {
        let device = Device::new(false);
        let time = Duration::from_millis(at * 10);
        let ran = run(&device, "type", Loses::Everything, Kill::Later(time));
        check_files(device.folder());
        let account = device.start_offline();
        let shown = entries(&account);
        let titles = shown.iter().map(|entry| entry.title.clone());
        let titles: Vec<String> = titles.collect();
        drop(account);
        let expected = (1..=titles.len()).map(|at| format!("Typed {at:04}"));
        assert_eq!(titles, expected.collect::<Vec<_>>());
        let is_known = titles.len() == ran.done || titles.len() == ran.done + 1;
        assert!(is_known, "{} of {} are there", titles.len(), ran.done);
        most = most.max(ran.done);
    }
    assert!(most > 5, "it is killed before it writes");
}

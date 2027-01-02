//! Starting with what is on this device, and what stays there.

use std::fs;
use std::sync::atomic::Ordering;
use std::sync::mpsc;

use rusqlite::Connection;

use super::tests::Store as Secrets;
use super::*;
use crate::admission::tests::{admission, json, summary};
use crate::reminders::Mark;
use crate::sign_in::tests::PASSWORD;
use crate::store::Store;
use crate::test_server::{signed_in, Line, Loses, Other, TestServer};

const BERLIN: &str = "Europe/Berlin";
const DAY: i64 = 24 * 60 * 60 * 1000;

/// What outlives the app: a server with a calendar, and this device with a stored session.
pub(super) struct Device {
    pub(super) server: Rc<TestServer>,
    pub(super) line: Rc<Line>,
    pub(super) other: Other,
    pub(super) secrets: Arc<Secrets>,
    pub(super) calendar: String,
}

impl Device {
    pub(super) fn new(is_hosted: bool) -> Self {
        // The offline fixtures model an account that opted in earlier.
        let device = Self::without_copy(is_hosted);
        device.start().set_offline_copy(true).unwrap();
        device
    }

    fn without_copy(is_hosted: bool) -> Self {
        etebase::init().unwrap();
        let server = TestServer::new();
        let other = Other::new(&server);
        let device = Self {
            calendar: other.add_calendar("Home"),
            line: Rc::new(Line::new(server.clone())),
            secrets: Arc::default(),
            server,
            other,
        };
        let secret = signed_in(is_hosted).to_secret();
        *lock(&device.secrets.secret) = Some(secret);
        if is_hosted {
            device.set_admitted_at(now());
        }
        device
    }

    pub(super) fn set_admitted_at(&self, at: i64) {
        let mut secret = lock(&self.secrets.secret);
        let mut signed_in =
            SignedIn::from_secret(secret.as_ref().unwrap(), &Hosted::default()).unwrap();
        signed_in.admission = Some(admission(false));
        signed_in.admitted_at = Some(at);
        *secret = Some(signed_in.to_secret());
    }

    fn admitted_at(&self) -> Option<i64> {
        let secret = lock(&self.secrets.secret).clone().unwrap();
        let signed_in = SignedIn::from_secret(&secret, &Hosted::default());
        signed_in.unwrap().admitted_at
    }

    pub(super) fn start(&self) -> RealAccount {
        let (changes, _) = mpsc::channel();
        let folder = self.folder().to_owned();
        let (hosted, view) = (Hosted::default(), SharedView::default());
        let secrets = self.secrets.clone();
        let account = RealAccount::new(self.line.clone(), folder, hosted, secrets, view, changes);
        let mut account = account.unwrap();
        account.load();
        account
    }

    pub(super) fn start_offline(&self) -> RealAccount {
        self.line.loses.set(Loses::Everything);
        self.start()
    }

    /// Starts, reads everything and stops.
    pub(super) fn sync_once(&self) {
        self.line.loses.set(Loses::Nothing);
        assert_eq!(sync(&mut self.start()), SyncPhase::Idle);
    }

    pub(super) fn folder(&self) -> &std::path::Path {
        &self.secrets.folder.0
    }

    pub(super) fn store_file(&self) -> PathBuf {
        only_file(&self.folder().join("offline")).with_extension("db")
    }
}

fn only_file(folder: &std::path::Path) -> PathBuf {
    let entries = fs::read_dir(folder).unwrap();
    let mut paths: Vec<PathBuf> = entries.map(|entry| entry.unwrap().path()).collect();
    paths.sort();
    if paths[0].is_dir() {
        assert_eq!(paths.len(), 1);
        only_file(&paths[0])
    } else {
        paths.remove(0)
    }
}

/// Until the sync ends in some way.
pub(super) fn sync(account: &mut RealAccount) -> SyncPhase {
    account.sync_now().unwrap();
    finish_sync(account)
}

pub(super) fn finish_sync(account: &mut RealAccount) -> SyncPhase {
    for _ in 0..100 {
        account.step();
        account.show_state();
        let phase = lock(&account.view).sync.phase;
        if phase != SyncPhase::Syncing {
            return phase;
        }
    }
    panic!("the sync does not end");
}

pub(super) fn event(title: &str) -> String {
    format!(
        "BEGIN:VCALENDAR\r\nVERSION:2.0\r\nBEGIN:VEVENT\r\nUID:{title}\r\nSUMMARY:{title}\r\n\
         DTSTART;TZID=Europe/Berlin:20260602T100000\r\n\
         DTEND;TZID=Europe/Berlin:20260602T110000\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n"
    )
}

/// Of the events of a week.
pub(super) fn titles(account: &RealAccount) -> Vec<String> {
    let first = CivilDate {
        year: 2026,
        month: 6,
        day: 1,
    };
    let days = lock(&account.view).days(first, 7, BERLIN).unwrap();
    let events = days.into_iter().flat_map(|day| day.occurrences);
    let mut titles: Vec<String> = events.map(|event| event.title).collect();
    titles.sort();
    titles
}

pub(super) fn nothing() -> [String; 0] {
    []
}

pub(super) fn calendars(account: &RealAccount) -> Vec<String> {
    let calendars = lock(&account.view).calendars().unwrap();
    calendars.into_iter().map(|one| one.name).collect()
}

pub(super) fn copy_state(account: &RealAccount) -> OfflineCopy {
    lock(&account.view).sync.copy_state
}

pub(super) fn access(account: &RealAccount) -> Option<AccountAccess> {
    match lock(&account.view).session {
        SessionState::SignedIn { access, .. } => Some(access),
        _ => None,
    }
}

pub(super) fn is_signed_out(account: &RealAccount) -> bool {
    lock(&account.view).session == SessionState::SignedOut
}

/// Of an event that is not here.
fn error_for(account: &RealAccount, calendar: &str) -> CoreError {
    let id = format!("{calendar}/event");
    let details = lock(&account.view).event_details(&id, &TimeZone::UTC);
    details.unwrap_err()
}

pub(super) fn sign_in(account: &mut RealAccount, remember: bool) -> Result<SignInStep> {
    let server = ServerChoice::SelfHosted {
        url: "https://sync.example.com".to_owned(),
    };
    account.sign_in(&server, "ada", PASSWORD.clone(), remember)
}

#[test]
fn the_app_opens_without_a_connection() {
    let device = Device::new(false);
    let lunch = device.other.add(&device.calendar, &event("Lunch"));
    let mut account = device.start();
    assert_eq!(calendars(&account), nothing());
    assert_eq!(copy_state(&account), OfflineCopy::Kept);
    assert_eq!(sync(&mut account), SyncPhase::Idle);
    assert_eq!(titles(&account), ["Lunch"]);
    drop(account);

    let mut account = device.start_offline();
    let is_open = |account: &RealAccount| {
        let view = lock(&account.view);
        assert!(view.sync.last_synced.is_some());
        assert!(view.calendars().unwrap()[0].can_write);
        assert!(matches!(
            view.session,
            SessionState::SignedIn {
                remembered: true,
                ..
            }
        ));
        drop(view);
        assert_eq!(calendars(account), ["Home"]);
        assert_eq!(titles(account), ["Lunch"]);
        assert_eq!(copy_state(account), OfflineCopy::Kept);
    };
    is_open(&account);
    // Everything was read before, so this one does not exist.
    assert_eq!(error_for(&account, &device.calendar), CoreError::NotFound);
    assert_eq!(sync(&mut account), SyncPhase::Offline);
    is_open(&account);
    drop(account);

    // From then on only what is new is read.
    device.other.add(&device.calendar, &event("Dinner"));
    device.other.delete(&device.calendar, &lunch);
    device.server.asked.borrow_mut().clear();
    device.sync_once();
    let asked = device.server.asked.borrow().clone();
    assert_eq!(asked.len(), 2);
    assert!(asked.iter().all(|path| path.contains("stoken=")));
    assert_eq!(titles(&device.start_offline()), ["Dinner"]);
}

#[test]
fn an_app_that_ends_in_the_middle_goes_on_there() {
    let device = Device::new(false);
    for title in ["A", "B", "C", "D", "E"] {
        device.other.add(&device.calendar, &event(title));
    }
    device.server.page.set(2);
    let mut account = device.start();
    // Only the list of calendars.
    account.step();
    drop(account);
    let account = device.start_offline();
    assert_eq!(calendars(&account), ["Home"]);
    let unread = |account: &RealAccount| {
        let error = error_for(account, &device.calendar);
        matches!(error, CoreError::ServerUnreachable { .. })
    };
    assert!(unread(&account));
    drop(account);

    device.line.loses.set(Loses::Nothing);
    let mut account = device.start();
    account.step();
    account.step();
    drop(account);
    let account = device.start_offline();
    assert_eq!(titles(&account), ["A", "B"]);
    assert!(unread(&account));
    drop(account);

    device.server.asked.borrow_mut().clear();
    device.sync_once();
    // The list and the two pages that are left.
    assert_eq!(device.server.asked.borrow().len(), 3);
    let account = device.start_offline();
    assert_eq!(titles(&account), ["A", "B", "C", "D", "E"]);
    assert!(!unread(&account));
}

#[test]
fn a_saved_event_is_there_without_another_sync() {
    let device = Device::new(false);
    device.other.add(&device.calendar, &event("Lunch"));
    let mut account = device.start();
    sync(&mut account);
    let id = lock(&account.view).collections[&device.calendar]
        .items
        .keys()
        .next()
        .map(|item| format!("{}/{item}", device.calendar))
        .unwrap();
    let opened = lock(&account.view).event_details(&id, &TimeZone::UTC);
    let opened = opened.unwrap();
    let draft = EventDraft {
        title: "Dinner".to_owned(),
        ..opened.draft
    };
    let all = EditScope::AllOccurrences;
    let saved = account.update_event(&id, &opened.revision, &draft, all, None);
    assert_eq!(saved, Ok(SaveResult::Saved));
    drop(account);
    assert_eq!(titles(&device.start_offline()), ["Dinner"]);
}

#[test]
fn a_calendar_with_another_key_is_not_opened() {
    let device = Device::new(false);
    device.other.add(&device.calendar, &event("Lunch"));
    device.sync_once();
    let pins = only_file(&device.folder().join("collection-keys"));
    let known = fs::read_to_string(&pins).unwrap();
    let another = format!("{} another-key\n", device.calendar);
    // No key at all is no better. Only the server's list can bring one.
    for wrong in [another.as_str(), ""] {
        fs::write(&pins, wrong).unwrap();
        let account = device.start_offline();
        assert_eq!(calendars(&account), nothing());
        let error = error_for(&account, &device.calendar);
        assert!(matches!(error, CoreError::ServerUnreachable { .. }));
        drop(account);
        assert_eq!(fs::read_to_string(&pins).unwrap(), wrong);
        fs::write(&pins, &known).unwrap();
        device.sync_once();
        assert_eq!(titles(&device.start_offline()), ["Lunch"]);
    }
}

#[test]
fn a_damaged_record_is_read_again() {
    let device = Device::new(false);
    let work = device.other.add_calendar("Work");
    device.other.add(&device.calendar, &event("Lunch"));
    device.other.add(&work, &event("Meeting"));
    device.sync_once();
    let both = ["Lunch", "Meeting"];
    for damage in [
        // The record of the other event. Its key fits only there.
        "UPDATE items SET record =
             (SELECT record FROM items WHERE collection <> ?1) WHERE collection = ?1",
        "UPDATE items SET record = x'00' WHERE collection = ?1",
        // Under another name it could stand for something else.
        "UPDATE items SET uid = 'other' WHERE collection = ?1",
    ] {
        let db = Connection::open(device.store_file()).unwrap();
        assert_eq!(db.execute(damage, [&work]), Ok(1));
        drop(db);
        let account = device.start_offline();
        assert_eq!(calendars(&account), ["Home", "Work"]);
        assert_eq!(titles(&account), ["Lunch"]);
        assert_eq!(error_for(&account, &device.calendar), CoreError::NotFound);
        let unread = error_for(&account, &work);
        assert!(matches!(unread, CoreError::ServerUnreachable { .. }));
        drop(account);
        device.sync_once();
        assert_eq!(titles(&device.start_offline()), both);
    }

    let db = Connection::open(device.store_file()).unwrap();
    let damage = "UPDATE collections SET record = x'00' WHERE uid = ?1";
    assert_eq!(db.execute(damage, [&work]), Ok(1));
    drop(db);
    let account = device.start_offline();
    assert_eq!(calendars(&account), ["Home"]);
    let unread = error_for(&account, &work);
    assert!(matches!(unread, CoreError::ServerUnreachable { .. }));
    drop(account);
    device.sync_once();
    assert_eq!(titles(&device.start_offline()), both);
}

#[test]
fn what_the_server_has_forgotten_is_read_anew() {
    let device = Device::new(false);
    let lunch = device.other.add(&device.calendar, &event("Lunch"));
    device.other.add(&device.calendar, &event("Dinner"));
    let work = device.other.add_calendar("Work");
    device.sync_once();
    device.other.delete(&device.calendar, &lunch);
    device.server.remove(&work);
    device.server.forget();
    device.sync_once();
    let account = device.start_offline();
    assert_eq!(titles(&account), ["Dinner"]);
    assert_eq!(calendars(&account), ["Home"]);
}

#[test]
fn a_copy_that_cannot_be_written_does_not_stop_the_sync() {
    let device = Device::new(false);
    device.other.add(&device.calendar, &event("Lunch"));
    device.sync_once();
    // Another program has the file open.
    let other_program = Store::open(&device.store_file()).unwrap();
    let mut account = device.start();
    assert_eq!(copy_state(&account), OfflineCopy::Failed);
    assert_eq!(titles(&account), nothing());
    assert_eq!(sync(&mut account), SyncPhase::Idle);
    assert_eq!(titles(&account), ["Lunch"]);
    assert_eq!(copy_state(&account), OfflineCopy::Failed);
    drop((account, other_program));
    assert_eq!(titles(&device.start_offline()), ["Lunch"]);

    device.line.loses.set(Loses::Nothing);
    let mut account = device.start();
    account.open.as_mut().unwrap().copy.fill_disk();
    let long = format!("X-LONG:{}\r\nSUMMARY", "x".repeat(99_999));
    let long = event("Dinner").replace("SUMMARY", &long);
    let dinner = device.other.add(&device.calendar, &long);
    assert_eq!(sync(&mut account), SyncPhase::Idle);
    assert_eq!(titles(&account), ["Dinner", "Lunch"]);
    assert_eq!(copy_state(&account), OfflineCopy::Failed);
    // Nothing that follows may be stored either, or the long one would never be read again.
    device.other.delete(&device.calendar, &dinner);
    device.other.add(&device.calendar, &event("Late"));
    assert_eq!(sync(&mut account), SyncPhase::Idle);
    drop(account);
    assert_eq!(titles(&device.start_offline()), ["Lunch"]);
    device.sync_once();
    assert_eq!(titles(&device.start_offline()), ["Late", "Lunch"]);
}

#[test]
fn nothing_is_kept_without_a_stored_session() {
    let device = Device::new(false);
    device.other.add(&device.calendar, &event("Lunch"));
    device.sync_once();
    let file = device.store_file();
    *lock(&device.secrets.secret) = None;
    let mut account = device.start();
    assert!(is_signed_out(&account) && file.exists());
    assert_eq!(sign_in(&mut account, false), Ok(SignInStep::Done));
    assert!(!file.exists());
    sync(&mut account);
    assert_eq!(copy_state(&account), OfflineCopy::NotKept);
    assert_eq!(titles(&account), ["Lunch"]);
    assert!(!file.exists());
    account.sign_out(false).unwrap();

    // The store does not take the session, although the user wants it.
    device.secrets.fails.store(true, Ordering::Relaxed);
    assert_eq!(sign_in(&mut account, true), Ok(SignInStep::Done));
    sync(&mut account);
    assert_eq!(copy_state(&account), OfflineCopy::NotKept);
    assert!(!file.exists());
}

#[test]
fn a_refused_session_leaves_nothing_to_read_in_the_file() {
    let device = Device::new(false);
    device.other.add(&device.calendar, &event("Lunch"));
    let mut account = device.start();
    sync(&mut account);
    device.server.has_ended.set(true);
    assert_eq!(sync(&mut account), SyncPhase::Failed);
    assert_eq!(access(&account), None);
    // Until the app is closed it can be read.
    assert_eq!(titles(&account), ["Lunch"]);
    assert_eq!(copy_state(&account), OfflineCopy::NotKept);
    drop(account);
    let db = Connection::open(device.store_file()).unwrap();
    let left = "SELECT (SELECT count(*) FROM items) + (SELECT count(*) FROM collections)";
    assert_eq!(db.query_row(left, [], |row| row.get(0)), Ok(0));
    drop(db);
    let mut account = device.start_offline();
    assert_eq!(calendars(&account), nothing());

    // The same account goes on.
    device.line.loses.set(Loses::Nothing);
    assert_eq!(sync(&mut account), SyncPhase::Failed);
    device.server.has_ended.set(false);
    assert_eq!(sign_in(&mut account, true), Ok(SignInStep::Done));
    assert_eq!(sync(&mut account), SyncPhase::Idle);
    drop(account);
    assert_eq!(titles(&device.start_offline()), ["Lunch"]);
}

#[test]
fn a_sign_out_leaves_only_the_known_keys() {
    let device = Device::new(false);
    let mut account = device.start();
    sync(&mut account);
    account.sign_out(false).unwrap();
    assert!(is_signed_out(&account));
    assert_eq!(*lock(&device.secrets.secret), None);
    let left = fs::read_dir(device.folder()).unwrap();
    let left: Vec<PathBuf> = left.map(|entry| entry.unwrap().path()).collect();
    assert_eq!(left, [device.folder().join("collection-keys")]);
}

#[test]
fn a_session_that_cannot_be_deleted_is_deleted_later() {
    let device = Device::new(false);
    device.sync_once();
    let file = device.store_file();
    let mut account = device.start();
    let fail = |fails| device.secrets.fails.store(fails, Ordering::Relaxed);

    // Nothing was deleted, so the user stays signed in.
    fail(true);
    device.line.loses.set(Loses::Everything);
    let refused = account.sign_out(false);
    assert_eq!(refused, Err(CoreError::SessionStillStored));
    assert_eq!(calendars(&account), ["Home"]);
    drop(account);
    fail(false);
    assert_eq!(calendars(&device.start()), ["Home"]);

    // The server ends the session. Its key is still in the store, but the file is gone.
    device.line.loses.set(Loses::Nothing);
    let mut account = device.start();
    fail(true);
    account.sign_out(false).unwrap();
    assert!(!file.exists() && Wipes::is_marked(&file));
    drop(account);
    assert!(is_signed_out(&device.start()));
    assert!(lock(&device.secrets.secret).is_some());

    // The user signs in while the store is still locked. The file of this sign-in would be deleted
    // with the old session.
    let mut account = device.start();
    assert_eq!(sign_in(&mut account, true), Ok(SignInStep::Done));
    assert_eq!(copy_state(&account), OfflineCopy::NotKept);
    assert!(Wipes::is_marked(&file));
    // A later renewal saves the new session over the old one.
    fail(false);
    account.open.as_ref().unwrap().kept.save();
    assert!(!Wipes::is_marked(&file));
    drop(account);
    // The sign-out cleared the previous opt-in with the old session.
    assert_eq!(copy_state(&device.start()), OfflineCopy::NotKept);

    // Or the next start deletes the old one.
    Wipes::begin(&file);
    let account = device.start();
    assert!(is_signed_out(&account) && !file.exists());
    assert_eq!(*lock(&device.secrets.secret), None);
    assert!(!Wipes::is_marked(&file));
}

#[test]
fn a_sign_in_replaces_the_session_of_an_interrupted_sign_out() {
    let device = Device::new(false);
    device.sync_once();
    let file = device.store_file();
    // Locked at the start, and open when the user signs in.
    Wipes::begin(&file);
    device.secrets.fails.store(true, Ordering::Relaxed);
    let mut account = device.start();
    assert!(is_signed_out(&account));
    device.secrets.fails.store(false, Ordering::Relaxed);
    assert_eq!(sign_in(&mut account, true), Ok(SignInStep::Done));
    // The session is remembered again, but the old opt-in was wiped.
    assert_eq!(copy_state(&account), OfflineCopy::NotKept);
    assert!(!Wipes::is_marked(&file));
    drop(account);
    let mut account = device.start();
    assert!(!is_signed_out(&account));
    assert_eq!(copy_state(&account), OfflineCopy::NotKept);
    account.set_offline_copy(true).unwrap();
    drop(account);
    assert_eq!(copy_state(&device.start()), OfflineCopy::Kept);
}

#[test]
fn changes_of_another_account_are_not_lost_by_a_sign_in() {
    let device = Device::new(false);
    device.sync_once();
    let own = device.store_file();
    *lock(&device.secrets.secret) = None;
    let another = own.with_file_name("another.db");
    let (mut store, _) = Store::open(&another).unwrap();
    store.write(|copy| copy.put_change(1, b"sealed")).unwrap();
    drop(store);

    let mut account = device.start();
    let waiting = Err(CoreError::WaitingChanges { count: 1 });
    assert_eq!(sign_in(&mut account, true), waiting);
    assert!(is_signed_out(&account) && another.exists());
    // Only if the user wants that.
    assert_eq!(account.sign_out(false), Ok(()));
    assert!(another.exists());
    assert_eq!(account.sign_out(true), Ok(()));
    assert!(!another.exists() && !own.exists());

    // Without changes nothing asks for it.
    drop(Store::open(&another).unwrap());
    assert_eq!(sign_in(&mut account, true), Ok(SignInStep::Done));
    assert!(!another.exists() && own.exists());
}

#[test]
fn a_hosted_account_is_open_for_seven_days_without_billing() {
    use AccountAccess::{ReadWrite, Unconfirmed};
    let device = Device::new(true);
    device.other.add(&device.calendar, &event("Lunch"));
    device.sync_once();
    device.set_admitted_at(now() - 7 * DAY + 60_000);
    let account = device.start_offline();
    assert_eq!(access(&account), Some(ReadWrite));
    assert_eq!(titles(&account), ["Lunch"]);
    drop(account);

    let is_closed = |account: &mut RealAccount| {
        assert_eq!(copy_state(account), OfflineCopy::Locked);
        assert_eq!(access(account), Some(Unconfirmed));
        assert_eq!(calendars(account), nothing());
        assert_eq!(titles(account), nothing());
        let error = error_for(account, &device.calendar);
        assert!(matches!(error, CoreError::ServerUnreachable { .. }));
        let id = format!("{}/event", device.calendar);
        let deleted = account.delete_event(&id, "one", EditScope::AllOccurrences, None);
        assert_eq!(deleted, Err(CoreError::AccessUnconfirmed));
    };
    let is_open = |account: &RealAccount| {
        assert_eq!(copy_state(account), OfflineCopy::Kept);
        assert_eq!(access(account), Some(ReadWrite));
        assert_eq!(titles(account), ["Lunch"]);
    };
    // Setting the clock back does not help either.
    for at in [now() - 7 * DAY, now() + DAY] {
        device.set_admitted_at(at);
        *device.server.billing.borrow_mut() = json(503, "");
        let mut account = device.start_offline();
        is_closed(&mut account);
        assert_eq!(sync(&mut account), SyncPhase::Offline);
        is_closed(&mut account);

        // The sync server says that it is the same account. Billing does not answer.
        device.line.loses.set(Loses::Nothing);
        assert_eq!(sync(&mut account), SyncPhase::Idle);
        is_open(&account);
        assert_eq!(device.admitted_at(), Some(at));
        drop(account);
        is_closed(&mut device.start_offline());

        *device.server.billing.borrow_mut() = summary(false);
        device.sync_once();
        assert!(device.admitted_at().unwrap() > now() - DAY);
        is_open(&device.start_offline());
    }
}

#[test]
fn an_app_that_runs_for_seven_days_without_a_connection_closes_the_account() {
    let device = Device::new(true);
    device.other.add(&device.calendar, &event("Lunch"));
    let mut account = device.start();
    assert_eq!(sync(&mut account), SyncPhase::Idle);
    let next_check = |account: &mut RealAccount| {
        account.open.as_mut().unwrap().next_check = Some(NextCheck::now());
        account.step();
        account.show_state();
    };
    let kept = account.open.as_ref().unwrap().kept.clone();
    kept.signed_in.borrow_mut().admitted_at = Some(now() - 8 * DAY);
    account.show_state();
    assert_eq!(titles(&account), ["Lunch"]);
    device.line.loses.set(Loses::Everything);
    next_check(&mut account);
    assert_eq!(copy_state(&account), OfflineCopy::Locked);
    assert_eq!(titles(&account), nothing());

    // The end of the session opens nothing.
    device.line.loses.set(Loses::Nothing);
    device.server.has_ended.set(true);
    next_check(&mut account);
    assert_eq!(access(&account), None);
    assert_eq!(copy_state(&account), OfflineCopy::Locked);
    assert_eq!(titles(&account), nothing());
}

#[test]
fn a_pause_of_billing_does_not_make_the_seven_days_longer() {
    let device = Device::new(true);
    device.other.add(&device.calendar, &event("Lunch"));
    let mut account = device.start();
    assert_eq!(sync(&mut account), SyncPhase::Idle);
    let check = |account: &mut RealAccount, pause: Option<NextCheck>| {
        let open = account.open.as_mut().unwrap();
        open.billing_wait.set(pause);
        open.next_check = Some(NextCheck::now());
        let asked = device.server.asked.borrow().len();
        account.step();
        account.show_state();
        device.server.asked.borrow().len() - asked
    };
    let kept = account.open.as_ref().unwrap().kept.clone();
    kept.signed_in.borrow_mut().admitted_at = Some(now() - 8 * DAY);
    let pause = NextCheck {
        is_fixed: true,
        ..NextCheck::after(Duration::from_secs(90))
    };
    assert_eq!(check(&mut account, Some(pause)), 0);
    assert_eq!(copy_state(&account), OfflineCopy::Locked);
    assert_eq!(titles(&account), nothing());
    assert!(check(&mut account, None) > 0);
    assert_eq!(copy_state(&account), OfflineCopy::Kept);
    assert_eq!(titles(&account), ["Lunch"]);
}

#[test]
fn an_account_that_billing_never_admitted_stays_readable_while_the_app_runs() {
    let device = Device::new(true);
    device.other.add(&device.calendar, &event("Lunch"));
    *lock(&device.secrets.secret) = None;
    *device.server.billing.borrow_mut() = json(503, "");
    let mut account = device.start();
    let step = account.sign_in(&ServerChoice::Hosted, "ada", PASSWORD.clone(), true);
    assert_eq!(step, Ok(SignInStep::Done));
    sync(&mut account);
    device.line.loses.set(Loses::Everything);
    account.open.as_mut().unwrap().next_check = Some(NextCheck::now());
    account.step();
    account.show_state();
    assert_eq!(access(&account), Some(AccountAccess::Unconfirmed));
    assert_eq!(copy_state(&account), OfflineCopy::Kept);
    assert_eq!(titles(&account), ["Lunch"]);
}

/// Measured in a release build, see `native-core.yml`.
#[test]
#[ignore = "takes long in a debug build"]
fn the_app_starts_fast_with_many_events() {
    let device = Device::new(false);
    let events = (0..10_000).map(|at| {
        // Over ten years, and each tenth is a series.
        let date = format!(
            "20{:02}{:02}{:02}T",
            20 + at / 1000,
            1 + at % 12,
            1 + at % 28
        );
        let rule = if at % 10 == 0 {
            "\r\nRRULE:FREQ=WEEKLY"
        } else {
            ""
        };
        let event = event(&format!("Event {at}"));
        let event = event.replace("20260602T", &date);
        let event = event.replace("T110000", &format!("T110000{rule}"));
        let alarm = "BEGIN:VALARM\r\nACTION:DISPLAY\r\nTRIGGER:-PT15M\r\nEND:VALARM\r\n";
        event.replace("END:VEVENT", &format!("{alarm}END:VEVENT"))
    });
    device.other.add_all(&device.calendar, events);
    let book = device.other.add_collection(Kind::Contact, "Friends");
    let contacts = (0..2_000).map(|at| {
        format!(
            "BEGIN:VCARD\r\nVERSION:3.0\r\nUID:{at}\r\nFN:Contact {at}\r\nN:{at};Contact;;;\r\n\
             TEL;TYPE=CELL:+49 30 {at}\r\nEMAIL;TYPE=HOME:{at}@example.com\r\nNOTE:Synthetic\r\n\
             END:VCARD\r\n"
        )
    });
    device.other.add_all(&book, contacts);
    device.sync_once();
    let start = Instant::now();
    let account = device.start_offline();
    let opened = start.elapsed();
    let shown = titles(&account);
    let all = start.elapsed();
    assert!(shown.len() > 500);
    println!("10,000 events: open after {opened:?}, a week shown after {all:?}");
    let contacts = lock(&account.view).contacts("").unwrap();
    assert_eq!(contacts.len(), 2_000);
    let all = start.elapsed();
    println!("and 2,000 contacts shown after {all:?}");
    assert!(all < Duration::from_secs(3));

    // One look for reminders, and the one after some weeks.
    let host = TimeZone::get(BERLIN).unwrap();
    let now = 1_780_387_200_000; // 2026-06-02T08:00:00Z
    let look = |passed: i64| {
        let start = Instant::now();
        let mark = Mark::new(now - passed, &host);
        lock(&account.view).due_reminders(mark, now, &host, (&host, BERLIN));
        start.elapsed()
    };
    let (minute, weeks) = (look(60_000), look(42 * DAY));
    println!("a look for reminders after a minute {minute:?}, after six weeks {weeks:?}");
    assert!(minute < Duration::from_millis(100));
}

#[test]
fn device_choices_are_sealed_survive_restart_and_go_at_sign_out() {
    let device = Device::new(false);
    let mut account = device.start();
    assert_eq!(sync(&mut account), SyncPhase::Idle);
    let key = "default.event";
    let value = "a-private-calendar-id";
    let file = account
        .opened()
        .unwrap()
        .copy
        .file()
        .with_extension("device");
    account
        .set_device_value(key.into(), Some(value.into()))
        .unwrap();
    let text = std::fs::read_to_string(&file).unwrap();
    assert!(!text.contains(key) && !text.contains(value));
    drop(account);
    let mut account = device.start_offline();
    assert_eq!(account.device_value(key).unwrap().as_deref(), Some(value));
    account.set_device_value(key.into(), None).unwrap();
    assert_eq!(account.device_value(key).unwrap(), None);
    std::fs::write(&file, "broken").unwrap();
    assert!(account.set_device_value(key.into(), None).is_err());
    assert_eq!(std::fs::read_to_string(&file).unwrap(), "broken");
    account.sign_out(false).unwrap();
    assert!(!file.exists());
}

#[test]
fn device_choices_are_there_before_anything_is_asked() {
    let device = Device::new(false);
    device.sync_once();
    let key = "hidden.event";
    let mut account = device.start();
    account
        .set_device_value(key.into(), Some("[]".into()))
        .unwrap();
    drop(account);
    let mut account = device.start_offline();
    let known = |account: &RealAccount, key: &str| lock(&account.view).device_value(key);
    assert_eq!(known(&account, key), Some(Some("[]".to_owned())));
    assert_eq!(known(&account, "default.event"), Some(None));
    account.set_device_value(key.into(), None).unwrap();
    assert_eq!(known(&account, key), Some(None));
    lock(&account.view).is_locked = true;
    assert_eq!(known(&account, key), None);
    lock(&account.view).is_locked = false;
    account.sign_out(false).unwrap();
    assert_eq!(known(&account, key), None);
}

#[test]
fn kept_settings_are_there_before_anything_is_asked() {
    let device = Device::new(false);
    device.sync_once();
    let mut account = device.start();
    let change = account.change_setting("defaultReminder", "60".into());
    assert!(change.unwrap().unsent);
    drop(account);
    let account = device.start_offline();
    let kept = || lock(&account.view).kept_settings();
    let now = kept().unwrap();
    assert_eq!(now.settings.default_reminder, "60");
    assert_eq!(now.chosen, ["defaultReminder"]);
    lock(&account.view).is_locked = true;
    assert_eq!(kept(), Err(CoreError::AccessUnconfirmed));
}

#[test]
fn a_refill_keeps_earlier_items_when_a_later_page_advances_the_cursor() {
    for unreadable in [true, false] {
        let device = Device::new(false);
        device.other.add(&device.calendar, &event("Earlier"));
        let id = device.other.add(&device.calendar, &event("Old"));
        let mut account = device.start();
        account.set_offline_copy(false).unwrap();
        assert_eq!(sync(&mut account), SyncPhase::Idle);
        let open = account.open.as_mut().unwrap();
        let list = open.collections.get_mut(&device.calendar).unwrap();
        if unreadable {
            list.items.remove(&id);
            list.unreadable.insert(id.clone());
        } else {
            list.unseen.insert(id.clone());
        }
        account.set_offline_copy(true).unwrap();
        device.other.edit(&device.calendar, &id, &event("Later"));
        assert_eq!(sync(&mut account), SyncPhase::Idle);
        drop(account);
        assert_eq!(titles(&device.start_offline()), ["Earlier", "Later"]);
    }
}

#[test]
fn fresh_accounts_need_an_explicit_opt_in_but_legacy_copies_survive() {
    let device = Device::without_copy(false);
    device.other.add(&device.calendar, &event("Lunch"));
    device.sync_once();
    let mut account = device.start_offline();
    assert_eq!(copy_state(&account), OfflineCopy::NotKept);
    assert!(titles(&account).is_empty());
    device.line.loses.set(Loses::Nothing);
    assert_eq!(sync(&mut account), SyncPhase::Idle);
    account.set_offline_copy(true).unwrap();
    drop(account);
    // Previous versions had the records but no choice.
    let db = Connection::open(device.store_file()).unwrap();
    db.execute("DELETE FROM info WHERE name = 'keep copy'", [])
        .unwrap();
    drop(db);
    let account = device.start_offline();
    assert_eq!(copy_state(&account), OfflineCopy::Kept);
    assert_eq!(titles(&account), ["Lunch"]);
}

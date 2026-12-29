use std::sync::mpsc;
use std::thread::{self, ThreadId};
use std::time::Duration;

use futures_executor::block_on;

use super::*;

const MONTH: i32 = 42;
const BERLIN: &str = "Europe/Berlin";
const ALL: EditScope = EditScope::AllOccurrences;

fn day(year: i32, month: i32, day: i32) -> CivilDate {
    CivilDate { year, month, day }
}

fn at(date: CivilDate, hour: i32, minute: i32) -> CivilDateTime {
    CivilDateTime {
        date,
        hour,
        minute,
        second: 0,
    }
}

/// June 2026: the grid starts on Monday, 1 June.
fn client() -> Arc<CoreClient> {
    CoreClient::fake(day(2026, 6, 17)).unwrap()
}

fn month(client: &CoreClient) -> Vec<DayEvents> {
    block_on(client.days(day(2026, 6, 1), MONTH, BERLIN.to_owned())).unwrap()
}

fn titled(client: &CoreClient, title: &str) -> Vec<(CivilDate, Occurrence)> {
    month(client)
        .into_iter()
        .flat_map(|day| {
            let date = day.date;
            day.occurrences.into_iter().map(move |event| (date, event))
        })
        .filter(|(_, event)| event.title == title)
        .collect()
}

fn days_of(client: &CoreClient, title: &str) -> Vec<(i32, i32)> {
    titled(client, title)
        .iter()
        .map(|(date, _)| (date.month, date.day))
        .collect()
}

fn draft(title: &str, date: CivilDate) -> EventDraft {
    EventDraft {
        labels: None,
        reminders: None,
        calendar_id: "personal".to_owned(),
        title: title.to_owned(),
        location: String::new(),
        description: String::new(),
        span: EventSpan::Timed {
            start: at(date, 10, 0),
            end: at(date, 11, 0),
            zone: Some(BERLIN.to_owned()),
        },
        repeat: RepeatRule::Never,
    }
}

#[test]
fn a_month_has_every_day_with_its_events_in_order() {
    let client = client();
    let days = month(&client);
    assert_eq!(days.len(), 42);
    assert_eq!(days[41].date, day(2026, 7, 12));
    assert_eq!(
        days_of(&client, "Stand-up")[..4],
        [(6, 1), (6, 3), (6, 5), (6, 8)]
    );
    assert_eq!(days_of(&client, "Planning"), [(6, 9), (6, 23), (7, 7)]);
    assert_eq!(days_of(&client, "日本語レッスン").len(), 6);
    assert_eq!(days_of(&client, "Zahnarzt Müller"), [(6, 11)]);
    assert_eq!(days_of(&client, "🎂 Zoë"), [(6, 17)]);
    // An event over several days is in each of them, before the timed ones.
    assert_eq!(days_of(&client, "Lisbon").len(), 5);
    assert_eq!(days[18].occurrences[0].title, "Lisbon");
    // Past midnight is the next day too.
    assert_eq!(days_of(&client, "Late train"), [(6, 19), (6, 20)]);
}

#[test]
fn times_are_shown_in_the_display_zone() {
    let client = client();
    let days =
        block_on(client.days(day(2026, 6, 1), MONTH, "America/New_York".to_owned())).unwrap();
    let train = &days[18].occurrences.last().unwrap();
    assert_eq!(train.title, "Late train");
    assert_eq!(
        train.span,
        EventSpan::Timed {
            start: at(day(2026, 6, 19), 16, 40),
            end: at(day(2026, 6, 19), 19, 10),
            zone: Some("America/New_York".to_owned()),
        }
    );
    let unknown = block_on(client.days(day(2026, 6, 1), 1, "Nowhere/City".to_owned()));
    assert!(matches!(unknown, Err(CoreError::InvalidInput { .. })));
}

#[test]
fn one_occurrence_or_all_can_be_changed() {
    let client = client();
    let second = titled(&client, "Planning")[1].1.clone();
    assert!(second.repeats);

    let mut details = block_on(client.event_details(second.id.clone())).unwrap();
    details.draft.title = "Planning, short".to_owned();
    let saved = block_on(client.update_event(
        second.id.clone(),
        details.revision.clone(),
        details.draft.clone(),
        EditScope::ThisOccurrence,
        None,
    ));
    assert_eq!(saved, Ok(SaveResult::Saved));
    assert_eq!(days_of(&client, "Planning"), [(6, 9), (7, 7)]);
    assert_eq!(days_of(&client, "Planning, short"), [(6, 23)]);

    // The first read is out of date now.
    let stale = block_on(client.update_event(
        second.id.clone(),
        details.revision,
        details.draft,
        EditScope::AllOccurrences,
        None,
    ));
    assert_eq!(stale, Ok(SaveResult::Conflict));

    // Moving the third occurrence by a day moves the series.
    let third = titled(&client, "Planning")[1].1.clone();
    let mut details = block_on(client.event_details(third.id.clone())).unwrap();
    details.draft.span = EventSpan::Timed {
        start: at(day(2026, 7, 8), 14, 0),
        end: at(day(2026, 7, 8), 15, 30),
        zone: Some(BERLIN.to_owned()),
    };
    let saved = block_on(client.update_event(
        third.id,
        details.revision,
        details.draft,
        EditScope::AllOccurrences,
        None,
    ));
    assert_eq!(saved, Ok(SaveResult::Saved));
    assert_eq!(days_of(&client, "Planning"), [(6, 10), (7, 8)]);

    let first = titled(&client, "Planning")[0].1.clone();
    let one = EditScope::ThisOccurrence;
    let deleted = block_on(client.delete_event(first.id.clone(), first.revision, one, None));
    assert_eq!(deleted, Ok(SaveResult::Saved));
    assert_eq!(days_of(&client, "Planning"), [(7, 8)]);
    let last = titled(&client, "Planning")[0].1.clone();
    let deleted = block_on(client.delete_event(last.id, last.revision, ALL, None));
    assert_eq!(deleted, Ok(SaveResult::Saved));
    assert!(days_of(&client, "Planning").is_empty());
    assert_eq!(
        block_on(client.event_details(first.id)),
        Err(CoreError::NotFound)
    );
}

#[test]
fn one_weekday_moves_without_colliding_with_its_neighbours() {
    let client = client();
    let before = days_of(&client, "Stand-up");
    let second = titled(&client, "Stand-up")[1].1.clone();
    let mut details = block_on(client.event_details(second.id.clone())).unwrap();
    details.draft.span = draft("", day(2026, 6, 5)).span;
    let saved = block_on(client.update_event(
        second.id,
        details.revision,
        details.draft,
        EditScope::AllOccurrences,
        None,
    ));
    let Ok(SaveResult::Refused { reason, .. }) = saved else {
        panic!("{saved:?}");
    };
    assert_eq!(reason, RefusalReason::RepeatDaysFixed);
    assert_eq!(days_of(&client, "Stand-up"), before);
    let second = titled(&client, "Stand-up")[1].1.clone();
    let mut details = block_on(client.event_details(second.id.clone())).unwrap();
    details.draft.span = draft("", day(2026, 6, 4)).span;
    let saved = block_on(client.update_event(
        second.id,
        details.revision,
        details.draft,
        EditScope::AllOccurrences,
        None,
    ));
    assert_eq!(saved, Ok(SaveResult::Saved));
    assert_eq!(
        &days_of(&client, "Stand-up")[..4],
        &[(6, 1), (6, 4), (6, 5), (6, 8)]
    );
}

#[test]
fn months_without_the_day_are_left_out() {
    let client = client();
    let mut event = draft("Rent", day(2026, 1, 31));
    event.repeat = RepeatRule::Every {
        frequency: RepeatFrequency::Monthly,
        interval: 1,
        weekdays: Vec::new(),
        ends: RepeatEnd::OnDate {
            last_day: day(2026, 7, 31),
        },
    };
    assert_eq!(
        block_on(client.create_event(event, None)),
        Ok(SaveResult::Saved)
    );
    let days = block_on(client.days(day(2026, 1, 1), 365, BERLIN.to_owned())).unwrap();
    let rent: Vec<i32> = days
        .iter()
        .filter(|day| day.occurrences.iter().any(|event| event.title == "Rent"))
        .map(|day| day.date.month)
        .collect();
    assert_eq!(rent, [1, 3, 5, 7]);
}

#[test]
fn a_save_reports_what_became_of_it() {
    let client = client();
    let date = day(2026, 6, 2);
    let create = |title| block_on(client.create_event(draft(title, date), None)).unwrap();
    assert_eq!(create("conflict"), SaveResult::Conflict);
    assert!(matches!(create("refused"), SaveResult::Refused { .. }));
    assert!(days_of(&client, "conflict").is_empty());

    let SaveResult::Waiting { change_id } = create("unconfirmed") else {
        panic!("expected a waiting change");
    };
    assert_eq!(block_on(client.sync_status()).unwrap().waiting_changes, 1);
    assert_eq!(
        block_on(client.sign_out(false)),
        Err(CoreError::WaitingChanges { count: 1 })
    );
    let waiting = WaitingChange {
        change_id: change_id.clone(),
        state: WaitingState::Waiting,
        waiting_reason: None,
        stored: true,
        title: "unconfirmed".to_owned(),
        content: WaitingContent::ForEvent {
            occurrence_id: None,
            revision: None,
            scope: EditScope::AllOccurrences,
            draft: Some(draft("unconfirmed", date)),
            schedule_replaced: false,
        },
    };
    assert_eq!(block_on(client.waiting_changes()), Ok(vec![waiting]));
    let retried = block_on(client.retry_change(change_id.clone()));
    assert_eq!(retried, Ok(SaveResult::Saved));
    assert_eq!(block_on(client.waiting_changes()), Ok(Vec::new()));
    assert_eq!(days_of(&client, "unconfirmed"), [(6, 2)]);
    assert_eq!(
        block_on(client.retry_change(change_id)),
        Err(CoreError::NotFound)
    );

    // What the user typed stays until the user no longer needs it.
    let SaveResult::Waiting { change_id } = create("unconfirmed conflict") else {
        panic!("expected a waiting change");
    };
    for _ in 0..2 {
        let retried = block_on(client.retry_change(change_id.clone()));
        assert_eq!(retried, Ok(SaveResult::Conflict));
        let kept = block_on(client.waiting_changes()).unwrap();
        let WaitingContent::ForEvent { draft: typed, .. } = &kept[0].content else {
            panic!("{kept:?}");
        };
        assert_eq!(*typed, Some(draft("unconfirmed conflict", date)));
    }
    assert_eq!(block_on(client.discard_change(change_id.clone())), Ok(()));
    assert_eq!(block_on(client.waiting_changes()), Ok(Vec::new()));
    assert_eq!(block_on(client.sync_status()).unwrap().waiting_changes, 0);
    assert_eq!(
        block_on(client.discard_change(change_id)),
        Err(CoreError::NotFound)
    );
}

#[test]
fn the_core_refuses_changes_to_a_read_only_calendar() {
    let client = client();
    let closed = titled(&client, "Office closed")[0].1.clone();
    let details = block_on(client.event_details(closed.id.clone())).unwrap();
    assert!(!details.can_write);
    let edit = client.update_event(
        closed.id.clone(),
        closed.revision.clone(),
        details.draft,
        EditScope::AllOccurrences,
        None,
    );
    assert_eq!(block_on(edit), Err(CoreError::ReadOnly));
    let delete = client.delete_event(closed.id, closed.revision, ALL, None);
    assert_eq!(block_on(delete), Err(CoreError::ReadOnly));
    let mut event = draft("New", day(2026, 6, 2));
    event.calendar_id = "holidays".to_owned();
    assert_eq!(
        block_on(client.create_event(event, None)),
        Err(CoreError::ReadOnly)
    );
}

#[test]
fn signing_in_takes_a_second_step_with_two_factor() {
    let client = client();
    block_on(client.sign_out(false)).unwrap();
    assert_eq!(
        block_on(client.session_state()),
        Ok(SessionState::SignedOut)
    );
    assert_eq!(block_on(client.calendars()), Err(CoreError::NotSignedIn));

    // The fake takes any password but an empty one and `wrong`.
    let password = std::process::id().to_string();
    let sign_in = |server: ServerChoice, username: &str, password: String| {
        block_on(client.sign_in(server, username.to_owned(), password, true))
    };
    let own = |url: &str| ServerChoice::SelfHosted {
        url: url.to_owned(),
    };
    assert!(matches!(
        sign_in(own("http://sync.example.com"), "ana", password.clone()),
        Err(CoreError::InvalidServer { .. })
    ));
    assert_eq!(
        sign_in(ServerChoice::Hosted, "ana", String::new()),
        Err(CoreError::WrongCredentials)
    );
    let confirm = |code: &str| {
        block_on(client.confirm_two_factor(TwoFactorMethod::AuthenticatorCode, code.to_owned()))
    };
    assert_eq!(confirm("123456"), Err(CoreError::NoSignInWaiting));
    assert_eq!(
        sign_in(own("https://sync.example.com/"), "two-factor", password),
        Ok(SignInStep::TwoFactorNeeded)
    );
    assert_eq!(confirm("000000"), Err(CoreError::WrongTwoFactorCode));
    assert_eq!(
        block_on(client.session_state()),
        Ok(SessionState::SignedOut)
    );
    assert_eq!(confirm("123456"), Ok(()));
    assert_eq!(
        block_on(client.session_state()),
        Ok(SessionState::SignedIn {
            username: "two-factor".to_owned(),
            server_url: "https://sync.example.com".to_owned(),
            hosted: false,
            access: AccountAccess::ReadWrite,
            remembered: true,
        })
    );
    assert_eq!(block_on(client.calendars()).unwrap().len(), 4);
}

struct Recorder(mpsc::Sender<(CoreChange, ThreadId)>, Arc<CoreClient>);

impl ChangeListener for Recorder {
    fn changed(&self, change: CoreChange) {
        // Asking the core from here must not lock up.
        block_on(self.1.sync_status()).unwrap();
        let _ = self.0.send((change, thread::current().id()));
    }
}

#[test]
fn the_trial_link_belongs_only_to_the_displayed_session() {
    let client = client();
    block_on(client.sign_out(false)).unwrap();
    let password = std::process::id().to_string();
    let login = client.sign_in(ServerChoice::Hosted, "trial".to_owned(), password, false);
    assert_eq!(block_on(login), Ok(SignInStep::Done));
    let owner = block_on(client.session_state()).unwrap();
    let read = || block_on(client.trial_countdown(owner.clone())).unwrap();
    assert_eq!(read().unwrap().days_left, 3);
    let account = block_on(client.account_details()).unwrap();
    assert_eq!(account.trial_days_left, Some(3));
    block_on(client.sign_out(false)).unwrap();
    assert!(read().is_none());
}

#[test]
fn a_hosted_account_can_be_without_access() {
    let client = client();
    block_on(client.sign_out(false)).unwrap();
    let sign_in = |name: &str| {
        let password = std::process::id().to_string();
        block_on(client.sign_in(ServerChoice::Hosted, name.to_owned(), password, false))
    };
    assert_eq!(sign_in("no-access"), Err(CoreError::NoHostedAccess));
    for (name, refusal) in [
        ("read-only", CoreError::ReadOnly),
        ("unconfirmed", CoreError::AccessUnconfirmed),
    ] {
        assert_eq!(sign_in(name), Ok(SignInStep::Done));
        let calendars = block_on(client.calendars()).unwrap();
        assert!(calendars.iter().all(|calendar| !calendar.can_write));
        let saved = client.create_event(draft("New", day(2026, 6, 2)), None);
        assert_eq!(block_on(saved), Err(refusal));
        block_on(client.sign_out(false)).unwrap();
    }
}

#[test]
fn a_listener_hears_a_sync_from_another_thread() {
    let client = client();
    let (sender, heard) = mpsc::channel();
    client.set_listener(Arc::new(Recorder(sender, client.clone())));
    let next = || heard.recv_timeout(Duration::from_secs(10)).unwrap();

    block_on(client.sync_now()).unwrap();
    let (change, on) = next();
    assert_eq!(change, CoreChange::Sync);
    assert_ne!(on, thread::current().id());
    assert_eq!(next().0, CoreChange::Sync);
    assert_eq!(
        block_on(client.sync_status()).unwrap().phase,
        SyncPhase::Idle
    );

    client.clear_listener();
    block_on(client.create_event(draft("Quiet", day(2026, 6, 2)), None)).unwrap();
    assert!(heard.recv_timeout(Duration::from_millis(200)).is_err());
}

/// Waits until the listener has heard exactly these.
fn hears(heard: &mpsc::Receiver<(CoreChange, ThreadId)>, expected: &[CoreChange]) {
    for change in expected {
        let next = heard.recv_timeout(Duration::from_secs(20)).unwrap();
        assert_eq!(next.0, *change);
    }
}

#[test]
fn a_sync_can_find_that_a_change_was_saved() {
    let client = client();
    let (sender, heard) = mpsc::channel();
    client.set_listener(Arc::new(Recorder(sender, client.clone())));
    let title = "unconfirmed found";
    let created = block_on(client.create_event(draft(title, day(2026, 6, 2)), None));
    let Ok(SaveResult::Waiting { change_id }) = created else {
        panic!("expected a waiting change");
    };
    hears(&heard, EVENT_CHANGES);
    assert!(titled(&client, title)[0].1.waiting);
    assert_eq!(block_on(client.waiting_changes()).unwrap().len(), 1);

    hears(&heard, EVENT_CHANGES);
    assert!(!titled(&client, title)[0].1.waiting);
    assert_eq!(block_on(client.waiting_changes()), Ok(Vec::new()));
    assert_eq!(block_on(client.sync_status()).unwrap().waiting_changes, 0);
    let retried = block_on(client.retry_change(change_id));
    assert_eq!(retried, Err(CoreError::NotFound));
}

#[test]
fn reminders_are_given_once() {
    let client = client();
    let (sender, heard) = mpsc::channel();
    client.set_listener(Arc::new(Recorder(sender, client.clone())));
    let take = || block_on(client.take_due_reminders(BERLIN.to_owned())).unwrap();
    assert_eq!(take(), []);
    hears(&heard, &[CoreChange::Reminders]);
    let due = take();
    let titles: Vec<&str> = due.iter().map(|one| one.title.as_str()).collect();
    assert_eq!(titles, ["Stand-up", "Send the offer"]);
    assert_eq!(take(), []);

    let ReminderTarget::ForEvent { occurrence_id } = &due[0].target else {
        panic!("expected an event");
    };
    let event = block_on(client.event_details(occurrence_id.clone())).unwrap();
    let EventSpan::Timed { start, zone, .. } = event.draft.span else {
        panic!("expected a time");
    };
    assert_eq!(due[0].when, Some(TaskDate::Timed { at: start, zone }));
    let ReminderTarget::ForTask { task_id } = &due[1].target else {
        panic!("expected a task");
    };
    let task = block_on(client.task_details(task_id.clone())).unwrap();
    assert_eq!(due[1].when, task.draft.due);

    block_on(client.sign_out(false)).unwrap();
    let signed_out = block_on(client.take_due_reminders(BERLIN.to_owned()));
    assert_eq!(signed_out, Err(CoreError::NotSignedIn));
}

#[test]
fn after_a_conflict_the_other_version_arrives() {
    let client = client();
    let (sender, heard) = mpsc::channel();
    client.set_listener(Arc::new(Recorder(sender, client.clone())));
    let id = titled(&client, "Planning")[1].1.id.clone();
    let read = || block_on(client.event_details(id.clone())).unwrap();
    let save = |title: &str, opened: &EventDetails| {
        let mut draft = opened.draft.clone();
        draft.title = title.to_owned();
        let revision = opened.revision.clone();
        let saved = client.update_event(id.clone(), revision, draft, ALL, None);
        block_on(saved)
    };
    let opened = read();
    // The second time brings no second version.
    for _ in 0..2 {
        assert_eq!(save("conflict", &opened), Ok(SaveResult::Conflict));
        hears(&heard, EVENT_CHANGES);
    }
    assert_eq!(read(), opened);

    hears(&heard, &[CoreChange::Events]);
    let other = read();
    assert_ne!(other.revision, opened.revision);
    assert_eq!(other.draft.title, "Planning");
    assert_eq!(other.draft.location, "Changed elsewhere");
    assert_eq!(save("Mine", &opened), Ok(SaveResult::Conflict));
    assert_eq!(save("Mine", &other), Ok(SaveResult::Saved));
}

#[test]
fn changes_without_an_answer_outlive_the_session() {
    let client = client();
    let (sender, heard) = mpsc::channel();
    client.set_listener(Arc::new(Recorder(sender, client.clone())));
    let create = |title| block_on(client.create_event(draft(title, day(2026, 6, 2)), None));
    let Ok(SaveResult::Waiting { change_id }) = create("unconfirmed") else {
        panic!("expected a waiting change");
    };
    hears(&heard, EVENT_CHANGES);
    assert_eq!(create("Kept"), Ok(SaveResult::Saved));
    hears(&heard, EVENT_CHANGES);
    assert_eq!(create("ended"), Err(CoreError::SessionEnded));
    hears(&heard, ACCOUNT_CHANGES);

    let ended = SessionState::Ended {
        username: "demo@example.com".to_owned(),
        server_url: "https://sync.example.com".to_owned(),
        hosted: false,
    };
    assert_eq!(block_on(client.session_state()), Ok(ended.clone()));
    // Everything can still be read, and nothing changed.
    let calendars = block_on(client.calendars()).unwrap();
    assert!(calendars.iter().all(|calendar| !calendar.can_write));
    assert!(days_of(&client, "ended").is_empty());
    let kept = titled(&client, "Kept")[0].1.id.clone();
    assert!(!block_on(client.event_details(kept)).unwrap().can_write);
    assert_eq!(create("New"), Err(CoreError::SessionEnded));
    let waiting = block_on(client.waiting_changes()).unwrap();
    assert_eq!(waiting.len(), 1);
    let retried = block_on(client.retry_change(change_id.clone()));
    assert_eq!(retried, Err(CoreError::SessionEnded));

    let sign_in = |name: &str| {
        let server = ServerChoice::SelfHosted {
            url: "https://sync.example.com".to_owned(),
        };
        let password = std::process::id().to_string();
        block_on(client.sign_in(server, name.to_owned(), password, false))
    };
    let refused = sign_in("someone-else");
    assert_eq!(refused, Err(CoreError::WaitingChanges { count: 1 }));
    assert_eq!(block_on(client.session_state()), Ok(ended));
    assert_eq!(sign_in("demo@example.com"), Ok(SignInStep::Done));
    assert_eq!(block_on(client.waiting_changes()), Ok(waiting));
    assert_eq!(days_of(&client, "Kept"), [(6, 2)]);
    let retried = block_on(client.retry_change(change_id));
    assert_eq!(retried, Ok(SaveResult::Saved));
}

/// Answers `load` when the test lets it.
struct SlowStore {
    answer: Mutex<mpsc::Receiver<std::result::Result<Option<Vec<u8>>, SecretStoreError>>>,
    deleted: mpsc::Sender<()>,
}

impl SecretStore for SlowStore {
    fn load(&self) -> std::result::Result<Option<Vec<u8>>, SecretStoreError> {
        lock(&self.answer).recv().unwrap()
    }

    fn save(&self, _: Vec<u8>) -> std::result::Result<(), SecretStoreError> {
        panic!("nobody signed in");
    }

    fn delete(&self) -> std::result::Result<(), SecretStoreError> {
        self.deleted.send(()).unwrap();
        Ok(())
    }
}

#[test]
fn the_core_opens_before_the_stored_session_is_read() {
    let unreadable = [
        Ok(None),
        Ok(Some(vec![1, 2, 3])),
        Err(SecretStoreError::Failed),
    ];
    for (number, stored) in unreadable.into_iter().enumerate() {
        let (answer, waiting) = mpsc::channel();
        let (deleted, deletions) = mpsc::channel();
        let store = SlowStore {
            answer: Mutex::new(waiting),
            deleted,
        };
        let folder = std::env::temp_dir().join(format!("core-{}-{number}", std::process::id()));
        let client =
            CoreClient::open(folder.to_str().unwrap().to_owned(), Arc::new(store)).unwrap();
        let state = || block_on(client.session_state()).unwrap();
        assert_eq!(state(), SessionState::Opening);
        assert_eq!(block_on(client.calendars()), Err(CoreError::NotSignedIn));

        let (sender, heard) = mpsc::channel();
        client.set_listener(Arc::new(Failing(sender)));
        answer.send(stored).unwrap();
        let change = heard.recv_timeout(Duration::from_secs(10));
        assert_eq!(change, Ok(CoreChange::Session));
        assert_eq!(state(), SessionState::SignedOut);
        // What cannot be read stays, even when a sign-in is called off.
        block_on(client.sign_out(false)).unwrap();
        assert!(deletions.try_recv().is_err());
    }
}

struct Failing(mpsc::Sender<CoreChange>);

impl ChangeListener for Failing {
    fn changed(&self, change: CoreChange) {
        let _ = self.0.send(change);
        panic!("a listener failed on purpose");
    }
}

#[test]
fn a_failing_listener_still_hears_the_next_change() {
    let client = client();
    let (sender, heard) = mpsc::channel();
    client.set_listener(Arc::new(Failing(sender)));
    block_on(client.create_event(draft("New", day(2026, 6, 2)), None)).unwrap();
    for change in [CoreChange::Events, CoreChange::Sync] {
        assert_eq!(heard.recv_timeout(Duration::from_secs(10)), Ok(change));
    }
}

#[test]
fn a_panic_ends_only_the_call_it_happened_in() {
    let client = client();
    let failed: Result<()> = block_on(client.run(|_| panic!("on purpose")));
    assert!(matches!(failed, Err(CoreError::Internal { .. })));
    let saved = block_on(client.create_event(draft("New", day(2026, 6, 2)), None));
    assert_eq!(saved, Ok(SaveResult::Saved));
}

#[test]
fn a_client_can_be_made_and_dropped_many_times() {
    for _ in 0..200 {
        assert_eq!(block_on(client().calendars()).unwrap().len(), 4);
    }
}

#[test]
fn impossible_input_is_an_error() {
    assert!(CoreClient::fake(day(2026, 2, 30)).is_err());
    let client = client();
    assert!(block_on(client.days(day(2026, 6, 1), 0, BERLIN.to_owned())).is_err());
    let mut event = draft("Backwards", day(2026, 6, 2));
    event.span = EventSpan::AllDay {
        first_day: day(2026, 6, 2),
        last_day: day(2026, 6, 1),
    };
    assert!(block_on(client.create_event(event, None)).is_err());
    let mut event = draft("Over", day(2026, 6, 2));
    event.repeat = RepeatRule::Every {
        frequency: RepeatFrequency::Daily,
        interval: 1,
        weekdays: Vec::new(),
        ends: RepeatEnd::OnDate {
            last_day: day(2026, 6, 1),
        },
    };
    assert!(block_on(client.create_event(event, None)).is_err());
    assert!(!device_zone().is_empty());
}

#[test]
fn an_ended_notice_is_only_for_the_matching_read_only_login() {
    let client = client();
    block_on(client.sign_out(false)).unwrap();
    let mut previous = None;
    for (name, expected) in [
        ("trial-ended", Some(EndedNotice::Trial)),
        ("access-ended", Some(EndedNotice::Access)),
        ("read-only", None),
        ("trial", None),
    ] {
        let password = std::process::id().to_string();
        let login = client.sign_in(ServerChoice::Hosted, name.to_owned(), password, false);
        assert_eq!(block_on(login), Ok(SignInStep::Done));
        let owner = block_on(client.session_state()).unwrap();
        if let Some(old) = previous {
            assert_eq!(block_on(client.ended_notice(old)), Ok(None));
        }
        assert_eq!(block_on(client.ended_notice(owner.clone())), Ok(expected));
        block_on(client.sign_out(false)).unwrap();
        assert_eq!(block_on(client.ended_notice(owner.clone())), Ok(None));
        previous = Some(owner);
    }
}

#[test]
fn planning_is_opt_in_and_only_places_open_non_repeating_tasks() {
    let client = client();
    let owner = block_on(client.session_state()).unwrap();
    let today = day(2026, 6, 17);
    let tasks = block_on(client.tasks(String::new(), today, BERLIN.to_owned())).unwrap();
    let plan = |title: &str, action, start, minutes| {
        let task = tasks.iter().find(|t| t.title == title).unwrap();
        let slot = TaskPlacement {
            calendar_id: "personal".to_owned(),
            start,
            zone: BERLIN.to_owned(),
            minutes,
            action,
        };
        block_on(client.plan_task(owner.clone(), task.id.clone(), task.revision.clone(), slot))
    };
    let complete = PlannedTaskAction::Complete;
    let start = at(today, 9, 0);
    assert!(plan("Tax return", complete, start, 30).is_err());
    block_on(client.set_device_value("calendar.planning".to_owned(), Some("true".to_owned())))
        .unwrap();
    for title in [
        "Water the plants",
        "Order coffee",
        "Bake bread",
        "Sell the old bike",
    ] {
        assert!(plan(title, complete, start, 30).is_err());
        assert!(titled(&client, title).is_empty());
    }
    for minutes in [4, 1441] {
        assert!(plan("Tax return", complete, start, minutes).is_err());
    }
    for date in [day(2026, 3, 29), day(2026, 10, 25)] {
        assert!(plan("Tax return", complete, at(date, 2, 30), 30).is_err());
    }
    let (sender, heard) = mpsc::channel();
    client.set_listener(Arc::new(Recorder(sender, client.clone())));
    let saved = plan("Tax return", complete, start, 30).unwrap();
    let changes = [CoreChange::Events, CoreChange::Tasks, CoreChange::Sync];
    hears(&heard, &changes);
    assert_eq!(saved.event, SaveResult::Saved);
    assert_eq!(saved.task, Some(SaveResult::Saved));
    assert_eq!(titled(&client, "Tax return").len(), 1);
    let id = tasks.iter().find(|t| t.title == "Tax return").unwrap();
    let changed = block_on(client.task_details(id.id.clone())).unwrap();
    assert_eq!(changed.draft.progress, TaskProgress::Completed);
}

#[test]
fn sharing_reads_belong_to_one_account_and_distinguish_incoming_lists() {
    let client = client();
    let owner = block_on(client.session_state()).unwrap();
    let lists = block_on(client.sharing_lists(owner.clone())).unwrap();
    assert_eq!(lists.len(), 11);
    for list in lists {
        let members = block_on(client.sharing_members(owner.clone(), list.list_id));
        match list.role {
            SharingRole::Admin => assert_eq!(members, Ok(Vec::new())),
            SharingRole::Reader => assert_eq!(members, Err(CoreError::ReadOnly)),
            SharingRole::Editor => panic!("unexpected editor in demo"),
        }
    }
    assert_eq!(block_on(client.sent_invitations(owner.clone())), Ok(vec![]));
    block_on(client.sign_out(false)).unwrap();
    assert!(block_on(client.sharing_lists(owner.clone())).is_err());
    assert!(block_on(client.sharing_members(owner.clone(), "work".into())).is_err());
    assert!(block_on(client.sent_invitations(owner)).is_err());
}

#[test]
fn two_factor_status_is_bound_to_the_displayed_session() {
    let client = client();
    let owner = block_on(client.session_state()).unwrap();
    let status = || block_on(client.two_factor_status(owner.clone()));
    let initial = status().unwrap().unwrap();
    assert!(!initial.enabled);
    assert_eq!(initial.recovery_codes_remaining, 0);
    block_on(client.sign_out(false)).unwrap();
    assert!(status().is_err());
}

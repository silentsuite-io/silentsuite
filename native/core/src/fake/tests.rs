use std::sync::Arc;
use std::time::{Duration, Instant};

use futures_executor::block_on;

use crate::contact::fit;
use crate::contact::rows::numbered;
use crate::types::*;
use crate::CoreClient;

const ALL: EditScope = EditScope::AllOccurrences;
const ONE: EditScope = EditScope::ThisOccurrence;
const BERLIN: &str = "Europe/Berlin";
const SAVED: crate::Result<SaveResult> = Ok(SaveResult::Saved);

fn june(day: i32) -> CivilDate {
    CivilDate {
        year: 2026,
        month: 6,
        day,
    }
}

/// An app that is signed in on the made-up hosted service. The first of June is a Monday.
struct App(Arc<CoreClient>);

#[test]
fn connected_calendar_examples_do_not_need_a_provider() {
    let list = |name| block_on(App::new(name, true).0.calendar_connections());
    let connected = list("connected").unwrap().unwrap();
    assert_eq!(connected.sources.len(), 1);
    let source = &connected.sources[0];
    assert!(source.stale && source.pending == 2);
    assert_eq!(source.label.as_deref(), Some("Studio"));
    let app = App::new("connected", true);
    let calendars = block_on(app.0.calendars()).unwrap();
    let mut providers = calendars.iter().filter(|c| c.provider.is_some());
    let studio = providers.next().unwrap();
    assert_eq!(studio.name, "Studio");
    assert!(!studio.can_write);
    assert_eq!(studio.provider.as_ref().unwrap().pending, 2);
    assert!(providers.next().is_none());
    let visits = app.events("Studio visit");
    assert_eq!(visits.len(), 1);
    let visit = &visits[0].1;
    assert!(!visit.can_move);
    let details = app.details(&visit.id).unwrap();
    assert_eq!(details.draft.calendar_id, studio.id);
    assert!(!details.can_write);
    let export = block_on(app.0.export_data(ListKind::Event, None)).unwrap();
    let calendar = std::str::from_utf8(&export.files[0].bytes).unwrap();
    assert!(calendar.contains("Stand-up"));
    assert!(!calendar.contains("Studio visit"));
    assert!(list("read-only").unwrap().unwrap().sources.is_empty());
    assert!(matches!(
        list("offline"),
        Err(CoreError::ServerUnreachable { .. })
    ));
}

#[test]
fn mirrored_calendars_are_separate_from_hosted_sources() {
    let client = CoreClient::fake(june(17)).unwrap();
    block_on(client.sign_out(false)).unwrap();
    let server = ServerChoice::SelfHosted {
        url: "https://sync.example.com/Team/".to_owned(),
    };
    let password = std::process::id().to_string();
    let step = client.sign_in(server, "replica".to_owned(), password, true);
    assert_eq!(block_on(step), Ok(SignInStep::Done));
    let sources = block_on(client.calendar_connections()).unwrap().unwrap();
    assert!(sources.sources.is_empty());
    let calendars = block_on(client.calendars()).unwrap();
    let mirrors: Vec<_> = calendars.iter().filter(|c| c.provider.is_some()).collect();
    assert_eq!(mirrors.len(), 2);
    assert!(mirrors.iter().all(|c| !c.can_write));
    let status = |i: usize| {
        let source = mirrors[i].provider.as_ref().unwrap();
        source.replica.as_ref().unwrap()
    };
    assert_eq!(status(0).state, "active");
    assert_eq!(status(1).state, "paused");
    assert!(status(1).proposals[0].review_id.is_none());
    let id = status(0).proposals[0].review_id.clone().unwrap();
    let owner = block_on(client.session_state()).unwrap();
    let apply = client.apply_replica(owner.clone(), id.clone());
    assert_eq!(block_on(apply), Ok(ListStatus::Done));
    let keep = client.keep_replica(owner, id);
    assert_eq!(block_on(keep), Err(CoreError::AccessUnconfirmed));
    let queued = block_on(client.calendars())
        .unwrap()
        .into_iter()
        .find_map(|c| c.provider?.replica)
        .unwrap();
    assert_eq!(queued.proposals[0].state, "queued");
    assert!(queued.proposals[0].review_id.is_none());
    assert!(!queued.proposals[0].can_apply);
}

#[test]
fn self_hosted_demo_can_go_offline() {
    let client = CoreClient::fake(june(17)).unwrap();
    assert_eq!(block_on(client.check_server()), Ok(true));
    block_on(client.sign_out(false)).unwrap();
    let server = ServerChoice::SelfHosted {
        url: "https://sync.example.com/Team/".to_owned(),
    };
    let password = std::process::id().to_string();
    let step = client.sign_in(server, "offline".to_owned(), password, false);
    assert_eq!(block_on(step), Ok(SignInStep::Done));
    assert_eq!(block_on(client.check_server()), Ok(false));
}

#[test]
fn create_with_an_optional_reminder_and_edit_in_demo() {
    let app = App::new("ada", true);
    let save = |title, minutes| {
        let draft = event(title, 2);
        block_on(app.0.create_event_with_reminder(draft, None, minutes))
    };
    let bad = save("Bad", Some(-1));
    assert!(matches!(bad, Err(CoreError::InvalidInput { .. })));
    assert!(app.events("Bad").is_empty());
    assert_eq!(save("Swim", Some(15)), SAVED);
    assert_eq!(save("Quiet", None), SAVED);
    let rename = |draft: &mut EventDraft| draft.title = "Dive".to_owned();
    assert_eq!(app.edit("Swim", 2, ALL, rename), SAVED);
    let reminder = |title| {
        let events = app.events(title);
        let (id, _) = super::events::read_id(&events[0].1.id).unwrap();
        let read = app.0.read(
            move |account| match &account.opened(id)?.content {
                super::Content::Event(event) => {
                    Ok(event.draft.reminders.as_ref().and_then(|r| r[0].minutes))
                }
                _ => unreachable!(),
            },
            |_| unreachable!(),
        );
        block_on(read).unwrap()
    };
    assert_eq!(reminder("Dive"), Some(15));
    assert_eq!(reminder("Quiet"), None);
}

#[test]
fn search_opens_the_next_planning_meeting() {
    let app = App::new("ada", true);
    let search = |text: &str| {
        app.0
            .search_events(text.to_owned(), june(17), BERLIN.to_owned())
    };
    let found = block_on(search("Room 2")).unwrap();
    let next = app
        .events("Planning")
        .into_iter()
        .find(|(day, _)| *day >= 17);
    assert_eq!(found, [next.unwrap().1]);
    assert_eq!(
        block_on(search("muller")).unwrap()[0].title,
        "Zahnarzt Müller"
    );
}

impl App {
    fn new(username: &str, remember: bool) -> Self {
        let client = CoreClient::fake(june(17)).unwrap();
        block_on(client.sign_out(false)).unwrap();
        let password = std::process::id().to_string();
        let hosted = ServerChoice::Hosted;
        let step = client.sign_in(hosted, username.to_owned(), password, remember);
        assert_eq!(block_on(step), Ok(SignInStep::Done));
        Self(client)
    }

    fn waiting(&self) -> Vec<WaitingChange> {
        block_on(self.0.waiting_changes()).unwrap()
    }

    fn entry(&self, title: &str) -> WaitingChange {
        let mut waiting = self.waiting().into_iter();
        waiting.find(|change| change.title == title).unwrap()
    }

    /// The events with this title in June and the days they begin on.
    fn events(&self, title: &str) -> Vec<(i32, Occurrence)> {
        let days = block_on(self.0.days(june(1), 30, BERLIN.to_owned())).unwrap();
        let mut found = Vec::new();
        for day in days {
            for event in day.occurrences {
                if event.title == title {
                    found.push((day.date.day, event));
                }
            }
        }
        found
    }

    fn days_of(&self, title: &str) -> Vec<i32> {
        let events = self.events(title);
        events.into_iter().map(|(day, _)| day).collect()
    }

    fn details(&self, id: &str) -> crate::Result<EventDetails> {
        block_on(self.0.event_details(id.to_owned()))
    }

    fn create(&self, title: &str, day: i32) -> crate::Result<SaveResult> {
        block_on(self.0.create_event(event(title, day), None))
    }

    /// Changes the occurrence on that day.
    fn edit(
        &self,
        title: &str,
        day: i32,
        scope: EditScope,
        edit: impl FnOnce(&mut EventDraft),
    ) -> crate::Result<SaveResult> {
        let mut events = self.events(title).into_iter();
        let (_, event) = events.find(|(on, _)| *on == day).unwrap();
        let mut draft = self.details(&event.id)?.draft;
        edit(&mut draft);
        block_on(
            self.0
                .update_event(event.id, event.revision, draft, scope, None),
        )
    }

    fn retry(&self, change_id: &str) -> crate::Result<SaveResult> {
        block_on(self.0.retry_change(change_id.to_owned()))
    }

    fn tasks(&self) -> Vec<TaskEntry> {
        block_on(self.0.tasks(String::new(), june(17), BERLIN.to_owned())).unwrap()
    }

    fn task(&self, title: &str) -> TaskEntry {
        let mut tasks = self.tasks().into_iter();
        tasks.find(|task| task.title == title).unwrap()
    }

    fn contacts(&self, search: &str) -> Vec<ContactEntry> {
        block_on(self.0.contacts(search.to_owned())).unwrap()
    }

    fn contact(&self, name: &str) -> ContactDetails {
        let id = self.contacts(name)[0].id.clone();
        block_on(self.0.contact_details(id)).unwrap()
    }

    fn until(&self, what: &str, is_so: impl Fn() -> bool) {
        let end = Instant::now() + Duration::from_secs(20);
        while !is_so() {
            assert!(Instant::now() < end, "no {what}");
            std::thread::sleep(Duration::from_millis(50));
        }
    }
}

fn event(title: &str, day: i32) -> EventDraft {
    let at = |hour| CivilDateTime {
        date: june(day),
        hour,
        minute: 0,
        second: 0,
    };
    EventDraft {
        labels: None,
        reminders: None,
        calendar_id: "personal".to_owned(),
        title: title.to_owned(),
        location: String::new(),
        description: String::new(),
        span: EventSpan::Timed {
            start: at(9),
            end: at(10),
            zone: Some(BERLIN.to_owned()),
        },
        repeat: RepeatRule::Never,
    }
}

fn weekly(day: i32) -> EventDraft {
    EventDraft {
        repeat: RepeatRule::Every {
            frequency: RepeatFrequency::Weekly,
            interval: 1,
            weekdays: Vec::new(),
            ends: RepeatEnd::Forever,
        },
        ..event("Weekly", day)
    }
}

fn change_id(result: crate::Result<SaveResult>) -> String {
    match result {
        Ok(SaveResult::Waiting { change_id }) => change_id,
        other => panic!("{other:?}"),
    }
}

fn start(draft: &EventDraft) -> (i32, i32) {
    match &draft.span {
        EventSpan::Timed { start, .. } => (start.date.day, start.hour),
        EventSpan::AllDay { first_day, .. } => (first_day.day, 0),
    }
}

#[test]
fn without_a_connection_every_change_waits_and_is_shown() {
    let app = App::new("offline", true);
    let sync = block_on(app.0.sync_status()).unwrap();
    assert_eq!(sync.phase, SyncPhase::Offline);
    let id = change_id(app.create("Swim", 2));
    let (_, shown) = app.events("Swim").remove(0);
    assert!(shown.waiting);
    assert_eq!(
        app.retry(&id),
        Ok(SaveResult::Waiting {
            change_id: id.clone()
        })
    );

    // Nothing was sent, so an edit goes into the same entry.
    let edited = app.edit("Swim", 2, ALL, |draft| draft.title = "Swimming".to_owned());
    assert_eq!(change_id(edited), id);
    let entry = app.entry("Swimming");
    assert!(entry.stored && entry.state == WaitingState::Waiting);
    let expected = WaitingContent::ForEvent {
        occurrence_id: None,
        revision: None,
        scope: ALL,
        draft: Some(event("Swimming", 2)),
        schedule_replaced: false,
    };
    assert_eq!(entry.content, expected);

    // Two occurrences are two entries.
    let first = change_id(app.edit("Stand-up", 1, ONE, |draft| draft.title = "A".to_owned()));
    let second = change_id(app.edit("Stand-up", 3, ONE, |draft| draft.title = "B".to_owned()));
    assert_ne!(first, second);
    let again = app.edit("B", 3, ONE, |draft| draft.title = "C".to_owned());
    assert_eq!(change_id(again), second);
    assert_eq!(app.waiting().len(), 3);
    let discarded = block_on(app.0.discard_change(first));
    assert_eq!(discarded, Err(CoreError::WaitingChanges { count: 1 }));

    // What the server never had is simply gone.
    let (_, shown) = app.events("Swimming").remove(0);
    let deleted = app.0.delete_event(shown.id, shown.revision, ALL, None);
    assert_eq!(block_on(deleted), SAVED);
    assert_eq!(app.waiting().len(), 2);
    assert!(app.days_of("Swimming").is_empty());
}

#[test]
fn a_connection_gives_each_change_the_result_of_its_title() {
    let app = App::new("offline", true);
    app.create("Swim", 2).unwrap();
    app.create("plan limit", 3).unwrap();
    app.create("unconfirmed", 4).unwrap();
    let conflict = app.edit("Lisbon", 19, ALL, |draft| {
        draft.title = "conflict".to_owned()
    });
    let conflict = change_id(conflict);
    app.create("online", 5).unwrap();
    app.until("connection", || app.waiting().len() == 3);
    let reason = RefusalReason::PlanLimit;
    assert_eq!(
        app.entry("plan limit").state,
        WaitingState::Refused { reason }
    );
    assert!(app.days_of("plan limit").is_empty());
    assert_eq!(app.entry("unconfirmed").state, WaitingState::Waiting);
    assert_eq!(app.entry("conflict").state, WaitingState::Conflict);
    assert!(!app.events("Lisbon")[0].1.waiting);
    assert!(!app.events("Swim")[0].1.waiting);
    assert_eq!(app.retry(&conflict), Ok(SaveResult::Conflict));
    app.until("other version", || {
        app.events("Lisbon")[0].1.location == "Changed elsewhere"
    });
}

#[test]
fn a_change_goes_out_only_after_the_one_it_is_based_on() {
    let app = App::new("ada", true);
    let first = change_id(app.create("unconfirmed", 2));
    // That one may be on the server, so this one cannot go into it.
    let second = change_id(app.edit("unconfirmed", 2, ALL, |draft| {
        draft.title = "Swim".to_owned();
    }));
    assert_ne!(first, second);
    let open = app.events("Swim").remove(0).1;
    let discarded = block_on(app.0.discard_change(first));
    assert_eq!(discarded, Err(CoreError::WaitingChanges { count: 1 }));
    assert_eq!(app.retry(&second), SAVED);
    assert!(app.waiting().is_empty());
    // An editor that was open meanwhile can still save.
    let now = app.events("Swim").remove(0).1;
    assert_eq!((now.revision, now.waiting), (open.revision, false));

    // Nothing of the new event was saved, so both are one new event.
    let first = change_id(app.create("unconfirmed refused", 3));
    let second = change_id(app.edit("unconfirmed refused", 3, ALL, |draft| {
        draft.title = "Run".to_owned();
    }));
    assert!(matches!(app.retry(&first), Ok(SaveResult::Refused { .. })));
    assert_eq!(app.retry(&second), Err(CoreError::NotFound));
    let entry = app.waiting().remove(0);
    assert_eq!(
        (entry.change_id, entry.title),
        (first.clone(), "Run".to_owned())
    );
    assert_eq!(app.retry(&first), SAVED);
    assert_eq!(app.days_of("Run"), [3]);

    // If the older one fails, so does the newer one. Without the older one it is a conflict.
    let first = app.edit("Lisbon", 19, ALL, |draft| {
        draft.title = "unconfirmed refused".to_owned();
    });
    let first = change_id(first);
    let second = change_id(app.edit("unconfirmed refused", 19, ALL, |draft| {
        draft.title = "Porto".to_owned();
    }));
    assert!(matches!(app.retry(&second), Ok(SaveResult::Refused { .. })));
    assert_eq!(app.waiting().len(), 2);
    assert_eq!(app.days_of("Lisbon")[0], 19);
    assert_eq!(block_on(app.0.discard_change(first)), Ok(()));
    let left = app.waiting().remove(0);
    assert_eq!(
        (left.change_id, left.state),
        (second, WaitingState::Conflict)
    );
}

#[test]
fn a_late_conflict_keeps_nobody_waiting() {
    let app = App::new("ada", true);
    let id = change_id(app.create("unconfirmed conflict late", 2));
    let began = Instant::now();
    std::thread::scope(|scope| {
        let retry = scope.spawn(|| app.retry(&id));
        std::thread::sleep(Duration::from_millis(200));
        assert_eq!(app.create("Swim", 3), SAVED);
        assert!(began.elapsed() < Duration::from_secs(3));
        assert_eq!(retry.join().unwrap(), Ok(SaveResult::Conflict));
    });
    assert!(began.elapsed() >= Duration::from_secs(4));
}

#[test]
fn a_kept_draft_fits_what_is_there_now() {
    let app = App::new("kept", true);
    let entries = app.waiting();
    assert_eq!(entries.len(), 9);
    let sync = block_on(app.0.sync_status()).unwrap();
    assert_eq!(sync.waiting_changes, 9);
    assert!(entries.iter().all(|entry| entry.stored));
    let event = |title: &str| match app.entry(title) {
        WaitingChange {
            change_id,
            content:
                WaitingContent::ForEvent {
                    occurrence_id,
                    scope,
                    draft,
                    schedule_replaced,
                    ..
                },
            ..
        } => (change_id, occurrence_id, scope, draft, schedule_replaced),
        other => panic!("{other:?}"),
    };
    let save = |id: String, draft: EventDraft, scope, replaces: String| {
        let revision = app.details(&id).unwrap().revision;
        let replaces = Some(replaces);
        block_on(app.0.update_event(id, revision, draft, scope, replaces))
    };

    // Another client changed the rule. With the old one only the whole series could be saved.
    let (change, id, scope, draft, _) = event("Stand-up with Zoë");
    let (id, mut draft) = (id.unwrap(), draft.unwrap());
    assert_eq!(scope, ONE);
    assert_eq!(draft.repeat, app.details(&id).unwrap().draft.repeat);
    draft.repeat = RepeatRule::Never;
    assert_eq!(save(id, draft, scope, change), SAVED);
    assert_eq!(app.days_of("Stand-up with Zoë"), [3]);
    assert_eq!(app.days_of("Stand-up"), [1, 8, 10, 15, 17, 22, 24, 29]);

    // Another client moved the series by a day, and the user had moved it by an hour.
    assert_eq!(app.days_of("Planning"), [10, 24]);
    let (change, id, scope, draft, is_replaced) = event("Planning and review");
    assert!(is_replaced);
    let (id, draft) = (id.unwrap(), draft.unwrap());
    assert_eq!((scope, start(&draft)), (ALL, (24, 14)));
    // As long as the series is there, it cannot become a second one.
    let another = app.0.create_event(draft.clone(), Some(change.clone()));
    assert_eq!(block_on(another), Ok(SaveResult::Conflict));
    assert_eq!(save(id, draft, scope, change), SAVED);
    assert_eq!(app.days_of("Planning and review"), [10, 24]);

    let (_, id, _, draft, _) = event("Lisbon");
    assert_eq!(draft, None);
    assert!(app.details(&id.unwrap()).is_ok());
    let (change, id, _, _, _) = event("Dinner with the neighbours");
    assert_eq!(id, None);
    assert_eq!(app.retry(&change), SAVED);

    let states = |title: &str| app.entry(title).state;
    assert_eq!(states("Buy flowers"), WaitingState::Waiting);
    assert_eq!(states(""), WaitingState::Unreadable);
    let reason = RefusalReason::Server;
    assert_eq!(states("Tax return"), WaitingState::Refused { reason });
}

#[test]
fn a_kept_contact_follows_its_rows() {
    let app = App::new("kept", true);
    let entry = app.entry("Ada Lovelace");
    let WaitingContent::ForContact {
        contact_id: Some(id),
        revision: Some(revision),
        draft: Some(draft),
        photo: PhotoEdit::Keep,
        photo_lost: false,
    } = entry.content
    else {
        panic!("not a contact with a revision");
    };
    let row = |stored_row, kind: &str, number: i32| ContactRow {
        stored_row,
        kind: kind.to_owned(),
        value: format!("+49 30 23125 {number}"),
    };
    // On the server there is a new one first, and the old ones are the other way round.
    let expected = [
        row(Some(2), "cell", 199),
        row(Some(1), "work", 102),
        row(Some(0), "home", 107),
    ];
    assert_eq!(draft.phones, expected);
    let replaces = Some(entry.change_id);
    let saved = app
        .0
        .update_contact(id, revision, draft, PhotoEdit::Keep, replaces);
    assert_eq!(block_on(saved), SAVED);
    assert_eq!(app.waiting().len(), 8);
    let now = app.contact("Ada Lovelace").draft.phones;
    let values: Vec<&str> = now.iter().map(|row| row.value.as_str()).collect();
    assert_eq!(
        values,
        ["+49 30 23125 107", "+49 30 23125 102", "+49 30 23125 199"]
    );
}

#[test]
fn only_what_the_user_changed_comes_back_as_a_new_row() {
    let row = |kind: &str, number: i32| ContactRow {
        stored_row: None,
        kind: kind.to_owned(),
        value: format!("+49 30 23125 {number}"),
    };
    let draft = App::new("ada", true).contact("Ada").draft;
    let with = |phones: Vec<ContactRow>| {
        numbered(&ContactDraft {
            phones,
            ..draft.clone()
        })
    };
    let base = with(vec![row("home", 101), row("work", 102), row("cell", 103)]);
    // The user changes the second one, and another client the first one. It deletes the second one.
    let mut typed = base.clone();
    typed.phones[1].value = "+49 30 23125 199".to_owned();
    let now = with(vec![row("cell", 103), row("home", 111)]);
    fit(&mut typed, &base, &now);
    let expected = [
        row("work", 199),
        now.phones[0].clone(),
        now.phones[1].clone(),
    ];
    assert_eq!(typed.phones, expected);
}

#[test]
fn an_edit_of_a_waiting_contact_keeps_its_photo_and_rows() {
    let app = App::new("offline", true);
    let save = |edit: &dyn Fn(&mut ContactDraft), photo| {
        let mut opened = app.contact("Ada");
        edit(&mut opened.draft);
        let id = opened.contact_id;
        block_on(
            app.0
                .update_contact(id, opened.revision, opened.draft, photo, None),
        )
    };
    let jpeg = vec![0xff, 0xd8, 0xff, 1];
    let replace = PhotoEdit::Replace { jpeg: jpeg.clone() };
    let first = change_id(save(&|draft| drop(draft.phones.remove(0)), replace.clone()));
    let second = save(
        &|draft| draft.phones[0].kind = "home".to_owned(),
        PhotoEdit::Keep,
    );
    assert_eq!(change_id(second), first);
    let id = app.contacts("Ada")[0].id.clone();
    let photo = block_on(app.0.contact_photo(id.clone()));
    assert_eq!(photo, Ok(Some(jpeg)));

    // It fails, and the server still has both rows. The edited one was the second.
    let refused = change_id(save(
        &|draft| draft.shown_name = "refused".to_owned(),
        PhotoEdit::Keep,
    ));
    assert_eq!(refused, first);
    app.create("online", 2).unwrap();
    app.until("connection", || {
        app.waiting().len() == 1 && app.entry("refused").state != WaitingState::Waiting
    });
    let WaitingContent::ForContact {
        contact_id,
        draft,
        photo,
        ..
    } = app.entry("refused").content
    else {
        panic!("not a contact");
    };
    assert_eq!((contact_id, photo), (Some(id), replace));
    let phones = draft.unwrap().phones;
    assert_eq!(phones.len(), 1);
    assert_eq!(
        (phones[0].stored_row, phones[0].kind.as_str()),
        (Some(1), "home")
    );
}

#[test]
fn a_photo_moves_along_to_another_address_book() {
    let app = App::new("kept", true);
    let entry = app.entry("Front Desk");
    let WaitingContent::ForContact {
        contact_id: Some(id),
        revision: None,
        draft: Some(mut draft),
        photo,
        photo_lost: false,
    } = entry.content
    else {
        panic!("not a contact without a revision");
    };
    let shown = block_on(app.0.contact_photo(id)).unwrap();
    let jpeg = shown.clone().unwrap();
    assert_eq!(photo, PhotoEdit::Replace { jpeg });
    assert_eq!(draft.phones[0].stored_row, None);
    let books = block_on(app.0.address_books()).unwrap();
    let is_writable = |id: &str| books.iter().any(|book| book.id == id && book.can_write);
    assert!(!is_writable(&draft.book_id) && is_writable("contacts"));
    draft.book_id = "contacts".to_owned();
    let saved = app.0.create_contact(draft, photo, Some(entry.change_id));
    assert_eq!(block_on(saved), SAVED);
    let found = block_on(app.0.contacts("front desk".to_owned())).unwrap();
    let moved = found.iter().find(|one| one.book_id == "contacts").unwrap();
    assert_eq!(block_on(app.0.contact_photo(moved.id.clone())), Ok(shown));
}

#[test]
fn a_kept_draft_is_replaced_only_when_the_new_one_is_taken() {
    let app = App::new("ada", true);
    let waiting = change_id(app.create("unconfirmed conflict", 2));
    let create = |title: &str, replaces: &str| {
        let replaces = Some(replaces.to_owned());
        block_on(app.0.create_event(event(title, 2), replaces))
    };
    assert!(matches!(
        create("Swim", &waiting),
        Err(CoreError::InvalidInput { .. })
    ));
    assert_eq!(create("Swim", "change-0"), Err(CoreError::NotFound));
    assert_eq!(app.retry(&waiting), Ok(SaveResult::Conflict));
    assert!(matches!(
        create("refused", &waiting),
        Ok(SaveResult::Refused { .. })
    ));
    assert_eq!(app.waiting().len(), 1);
    let newer = change_id(create("unconfirmed", &waiting));
    assert_eq!(app.waiting()[0].change_id, newer);
    assert_eq!(app.waiting().len(), 1);
}

#[test]
fn a_locked_copy_shows_that_something_waits_but_not_what() {
    let app = App::new("locked", true);
    let copy = || block_on(app.0.sync_status()).unwrap().copy_state;
    assert_eq!(copy(), OfflineCopy::Locked);
    assert_eq!(block_on(app.0.notebooks()), Ok(Vec::new()));
    let notes = app
        .0
        .notes(String::new(), vec!["personal-notes".to_owned()]);
    assert_eq!(block_on(notes), Ok(Vec::new()));
    assert!(matches!(
        block_on(app.0.note_details("1".to_owned())),
        Err(CoreError::ServerUnreachable { .. })
    ));
    assert_eq!(block_on(app.0.calendars()), Ok(Vec::new()));
    assert_eq!(block_on(app.0.task_lists()), Ok(Vec::new()));
    assert!(app.contacts("").is_empty() && app.tasks().is_empty());
    assert!(matches!(
        app.details("1/2026-06-01"),
        Err(CoreError::ServerUnreachable { .. })
    ));
    let entry = app.waiting().remove(0);
    assert_eq!(
        (entry.title.as_str(), entry.content),
        ("", WaitingContent::Unknown)
    );
    let refused = Err(CoreError::AccessUnconfirmed);
    assert_eq!(app.create("Swim", 2), refused);
    assert_eq!(app.retry(&entry.change_id), refused);
    let discarded = block_on(app.0.discard_change(entry.change_id.clone()));
    assert_eq!(discarded, Err(CoreError::AccessUnconfirmed));

    block_on(app.0.sync_now()).unwrap();
    app.until("confirmation", || copy() == OfflineCopy::NotKept);
    assert_eq!(block_on(app.0.calendars()).unwrap().len(), 4);
    let entry = app.entry("Dinner with the neighbours");
    assert_eq!(app.retry(&entry.change_id), SAVED);

    // The same in an app that is open for a week.
    assert_eq!(app.create("locked", 2), refused);
    assert_eq!(copy(), OfflineCopy::Locked);
    assert_eq!(block_on(app.0.sign_out(false)), Ok(()));
}

#[test]
fn an_account_can_close_some_time_after_a_save() {
    let app = App::new("ada", true);
    let copy = || block_on(app.0.sync_status()).unwrap().copy_state;
    block_on(app.0.set_offline_copy(true)).unwrap();
    assert_eq!(app.create("locked later", 2), SAVED);
    assert_eq!(copy(), OfflineCopy::Kept);
    app.until("lock", || copy() == OfflineCopy::Locked);
    block_on(app.0.sync_now()).unwrap();
    app.until("confirmation", || copy() == OfflineCopy::Kept);

    assert_eq!(app.create("ended later", 2), SAVED);
    let state = || block_on(app.0.session_state()).unwrap();
    let has_ended = || matches!(state(), SessionState::Ended { .. });
    assert!(!has_ended());
    app.until("end", has_ended);

    let app = App::new("ada", true);
    let copy = || block_on(app.0.sync_status()).unwrap().copy_state;
    let has_ended = || {
        let state = block_on(app.0.session_state()).unwrap();
        matches!(state, SessionState::Ended { .. })
    };
    assert_eq!(app.create("locked and ended later", 2), SAVED);
    app.until("lock", || copy() == OfflineCopy::Locked);
    assert!(!has_ended());
    app.until("end", has_ended);
    assert_eq!(copy(), OfflineCopy::Locked);
}

#[test]
fn a_change_says_whether_it_is_stored() {
    for (username, remember, state) in [
        ("ada", false, OfflineCopy::NotKept),
        ("full-disk", true, OfflineCopy::Failed),
    ] {
        let app = App::new(username, remember);
        let sync = block_on(app.0.sync_status()).unwrap();
        assert_eq!(sync.copy_state, state);
        if remember {
            assert!(matches!(
                app.create("unconfirmed", 2),
                Ok(SaveResult::Refused {
                    reason: RefusalReason::NotStored,
                    ..
                })
            ));
        } else {
            app.create("unconfirmed", 2).unwrap();
            assert!(!app.entry("unconfirmed").stored);
        }
        let unreadable = app.waiting();
        let mut unreadable = unreadable.iter().filter(|entry| entry.title.is_empty());
        assert!(unreadable.all(|entry| entry.stored));
    }
}

#[test]
fn tasks_are_under_headings_and_can_be_done() {
    let app = App::new("ada", true);
    let tasks = app.tasks();
    let shown: Vec<(TaskGroup, &str)> = tasks
        .iter()
        .map(|task| (task.group, task.title.as_str()))
        .collect();
    let expected = [
        (TaskGroup::Overdue, "Tax return"),
        (TaskGroup::Today, "Water the plants"),
        (TaskGroup::Today, "Send the offer"),
        (TaskGroup::NextDays, "Order coffee"),
        (TaskGroup::NextDays, "Prepare the planning"),
        (TaskGroup::NextDays, "From another app"),
        (TaskGroup::Later, "Pass verlängern"),
        (TaskGroup::NoDate, "読書リスト 📚"),
        (TaskGroup::Completed, "Bake bread"),
        (TaskGroup::Cancelled, "Sell the old bike"),
    ];
    assert_eq!(shown, expected);
    let found = |search: &str| -> Vec<String> {
        let tasks = app.0.tasks(search.to_owned(), june(17), BERLIN.to_owned());
        let tasks = block_on(tasks).unwrap().into_iter();
        tasks.map(|task| task.title).collect()
    };
    assert_eq!(found(" PASS verlangern"), ["Pass verlängern"]);
    assert_eq!(found("money"), ["Tax return"]);
    assert!(found("nowhere").is_empty());
    // Read-only list, and one that cannot be changed safely.
    assert!(!app.task("Order coffee").can_write);
    assert!(!app.task("From another app").can_write);

    let done = |done| {
        let task = app.task("Tax return");
        block_on(app.0.set_task_done(task.id, task.revision, done))
    };
    assert_eq!(done(true), SAVED);
    let id = app.task("Tax return").id;
    let details = || block_on(app.0.task_details(id.clone())).unwrap();
    assert_eq!(app.task("Tax return").group, TaskGroup::Completed);
    assert_eq!(details().draft.percent, 100);
    assert_eq!(done(false), SAVED);
    let mut opened = details();
    assert_eq!(opened.draft.progress, TaskProgress::NeedsAction);
    assert_eq!(opened.draft.percent, 0);
    assert_eq!(opened.draft.priority, Some(TaskPriority::High));

    opened.draft.percent = 100;
    let save = |edit: &dyn Fn(&mut TaskDraft)| {
        let mut draft = opened.draft.clone();
        edit(&mut draft);
        let revision = details().revision;
        block_on(app.0.update_task(id.clone(), revision, draft, None))
    };
    assert_eq!(save(&|_| {}), SAVED);
    assert_eq!(details().draft.percent, 99);
    assert!(matches!(
        save(&|draft| draft.percent = 101),
        Err(CoreError::InvalidInput { .. })
    ));
    assert!(matches!(
        save(&|draft| draft.list_id = "work-tasks".to_owned()),
        Err(CoreError::Unsupported { .. })
    ));
    let stale = app.0.delete_task(id.clone(), "1".to_owned(), None);
    assert_eq!(block_on(stale), Ok(SaveResult::Conflict));
    let deleted = app.0.delete_task(id.clone(), details().revision, None);
    assert_eq!(block_on(deleted), SAVED);
    assert_eq!(block_on(app.0.task_details(id)), Err(CoreError::NotFound));
}

#[test]
fn contacts_are_found_and_changed() {
    let app = App::new("ada", true);
    let names = |search: &str| -> Vec<String> {
        let found = app.contacts(search).into_iter();
        found.map(|contact| contact.name).collect()
    };
    let all = [
        "Beispiel Sanitär GmbH",
        "Old Card",
        "Choir",
        "Front Desk",
        "Dr. Grace Hopper",
        "Ada Lovelace",
        "Zoë Müller",
        "山田 太郎",
    ];
    assert_eq!(names(""), all);
    assert_eq!(names("ENGINES"), ["Ada Lovelace"]);
    assert_eq!(names("friends"), ["Ada Lovelace"]);
    assert_eq!(names("23125 103"), ["Zoë Müller"]);
    let grace = app.contacts("Grace").remove(0);
    assert_eq!(grace.given, "Grace");
    assert_eq!(grace.family, "Hopper");
    let fixed: Vec<ContactEntry> = app.contacts("");
    let fixed = fixed.iter().filter(|contact| !contact.can_write);
    let fixed: Vec<&str> = fixed.map(|contact| contact.name.as_str()).collect();
    assert_eq!(fixed, ["Old Card", "Front Desk"]);

    let ada = app.contacts("Ada").remove(0);
    assert!(ada.has_photo && ada.favorite);
    let photo = block_on(app.0.contact_photo(ada.id.clone())).unwrap();
    assert!(photo.unwrap().starts_with(&[0xff, 0xd8, 0xff]));
    let less = app.0.set_contact_favorite(ada.id, ada.revision, false);
    assert_eq!(block_on(less), SAVED);

    // A label from another app stays, but nobody can write a new one.
    let opened = app.contact("Zoë");
    let save = |edit: &dyn Fn(&mut ContactDraft), photo| {
        let now = app.contact("Zoë");
        let mut draft = opened.draft.clone();
        edit(&mut draft);
        block_on(
            app.0
                .update_contact(now.contact_id, now.revision, draft, photo, None),
        )
    };
    assert_eq!(opened.draft.phones[0].kind, "Boat");
    assert_eq!(
        save(&|draft| draft.suffix = "MSc".to_owned(), PhotoEdit::Keep),
        SAVED
    );
    let row = |kind: &str, stored_row| ContactRow {
        stored_row,
        kind: kind.to_owned(),
        value: "+49 30 23125 108".to_owned(),
    };
    let is_invalid = |result| matches!(result, Err(CoreError::InvalidInput { .. }));
    for wrong in [
        row("Boat", None),
        row("home", Some(1)),
        row("home", Some(-1)),
    ] {
        let saved = save(&|draft| draft.phones.push(wrong.clone()), PhotoEdit::Keep);
        assert!(is_invalid(saved));
    }
    let png = PhotoEdit::Replace {
        jpeg: b"\x89PNG".to_vec(),
    };
    assert!(is_invalid(save(&|_| {}, png)));
    let nameless = save(
        &|draft| {
            for name in [&mut draft.shown_name, &mut draft.given, &mut draft.family] {
                name.clear();
            }
        },
        PhotoEdit::Keep,
    );
    assert!(is_invalid(nameless));
    let family = save(&|draft| draft.shown_name.clear(), PhotoEdit::Keep);
    assert_eq!(family, SAVED);
    assert_eq!(app.contacts("Zoë")[0].name, "Zoë Müller");
}

/// Two schedules are never put together: the draft has either the user's or the other client's.
#[test]
fn a_kept_draft_has_the_schedule_of_the_user_or_of_the_server() {
    let kept = |typed: i32, change: &dyn Fn(&mut EventDraft)| {
        let app = App::new("ada", true);
        assert_eq!(block_on(app.0.create_event(weekly(1), None)), SAVED);
        let kept = app.edit("Weekly", 22, ALL, |draft| {
            move_to(draft, typed);
            draft.title = "unconfirmed conflict".to_owned();
        });
        let kept = change_id(kept);
        assert_eq!(app.retry(&kept), Ok(SaveResult::Conflict));
        assert_eq!(app.edit("Weekly", 1, ALL, change), SAVED);
        let (id, revision, draft, is_replaced) = match app.entry("unconfirmed conflict").content {
            WaitingContent::ForEvent {
                occurrence_id: Some(id),
                revision: Some(revision),
                draft: Some(draft),
                schedule_replaced,
                ..
            } => (id, revision, draft, schedule_replaced),
            other => panic!("{other:?}"),
        };
        let shown = start(&app.details(&id).unwrap().draft).0;
        let days = (shown, start(&draft).0);
        let draft = EventDraft {
            title: "Saved".to_owned(),
            ..draft
        };
        let saved = app.0.update_event(id, revision, draft, ALL, Some(kept));
        assert_eq!(block_on(saved), SAVED);
        (days, is_replaced, app.days_of("Saved"))
    };
    let until = |last_day| {
        move |draft: &mut EventDraft| {
            if let RepeatRule::Every { ends, .. } = &mut draft.repeat {
                *ends = RepeatEnd::OnDate {
                    last_day: june(last_day),
                };
            }
        }
    };
    // Only the user changed it.
    let place = |draft: &mut EventDraft| draft.location = "Room 1".to_owned();
    assert_eq!(kept(23, &place), ((22, 23), false, vec![2, 9, 16, 23, 30]));
    // Only the other client did.
    assert_eq!(kept(22, &until(8)), ((8, 8), false, vec![1, 8]));
    let next_day = |draft: &mut EventDraft| move_to(draft, 2);
    assert_eq!(
        kept(22, &next_day),
        ((23, 23), false, vec![2, 9, 16, 23, 30])
    );
    // Both did, in another way and in the same way.
    assert_eq!(kept(23, &until(8)), ((8, 8), true, vec![1, 8]));
    assert_eq!(
        kept(24, &next_day),
        ((23, 23), true, vec![2, 9, 16, 23, 30])
    );
    assert_eq!(
        kept(23, &next_day),
        ((23, 23), false, vec![2, 9, 16, 23, 30])
    );
}

fn move_to(draft: &mut EventDraft, day: i32) {
    let EventSpan::Timed { start, end, .. } = &mut draft.span else {
        panic!("not all day");
    };
    start.date = june(day);
    end.date = june(day);
}

#[test]
fn a_rule_can_have_its_next_day_many_years_later() {
    let app = App::new("ada", true);
    let mut draft = weekly(1);
    draft.repeat = RepeatRule::Every {
        frequency: RepeatFrequency::Yearly,
        interval: 90,
        weekdays: Vec::new(),
        ends: RepeatEnd::Forever,
    };
    assert_eq!(block_on(app.0.create_event(draft, None)), SAVED);
    let (_, first) = app.events("Weekly").remove(0);
    let deleted = app.0.delete_event(first.id, first.revision, ONE, None);
    assert_eq!(block_on(deleted), SAVED);
    assert!(app.days_of("Weekly").is_empty());
}

#[test]
fn notes_are_scoped_sorted_and_searchable_in_their_original_text() {
    let app = App::new("ada", true);
    let books = block_on(app.0.notebooks()).unwrap();
    let ids: Vec<_> = books.into_iter().map(|one| one.id).collect();
    assert_eq!(ids.len(), 2);
    let notes = |text: &str, ids| block_on(app.0.notes(text.to_owned(), ids)).unwrap();
    assert!(notes("", Vec::new()).is_empty());
    let all = notes("", ids.clone());
    assert_eq!(all.len(), 6);
    assert_eq!(all[0].title, "Lisbon in December");
    assert_eq!(all[1].title, "Planning");
    assert_eq!(notes("  zoe  ", ids.clone()), [all[0].clone()]);
    assert_eq!(notes("griess", ids), [all[2].clone()]);
    assert!(notes("Lisbon", vec![all[1].notebook_id.clone()]).is_empty());
    let opened = block_on(app.0.note_details(all[0].id.clone())).unwrap();
    assert!(opened.draft.text.contains("Zoë"));
    assert_eq!(opened.revision, all[0].revision);
}

#[test]
fn saving_a_note_returns_the_revision_for_the_next_edit() {
    let app = App::new("ada", true);
    let mut draft = NoteDraft {
        notebook_id: "personal-notes".to_owned(),
        title: "Coffee".to_owned(),
        text: "# Keep this".to_owned(),
    };
    let first = block_on(app.0.create_note(draft.clone(), None)).unwrap();
    let first = first.current.unwrap();
    let id = first.note_id;
    draft.title = "Morning".to_owned();
    let edit = app
        .0
        .update_note(id.clone(), first.revision.clone(), draft, None);
    let saved = block_on(edit).unwrap().current.unwrap();
    assert_eq!(saved.draft.title, "Morning");
    assert_ne!(saved.revision, first.revision);
    let stale = block_on(app.0.delete_note(id.clone(), first.revision, None));
    assert_eq!(stale, Ok(SaveResult::Conflict));
    assert_eq!(block_on(app.0.delete_note(id, saved.revision, None)), SAVED);
}

#[test]
fn a_kept_note_only_offers_a_copy() {
    let app = App::new("ada", true);
    let books = vec!["personal-notes".to_owned()];
    let notes = block_on(app.0.notes("Lisbon".to_owned(), books)).unwrap();
    let id = notes[0].id.clone();
    let opened = block_on(app.0.note_details(id.clone())).unwrap();
    let mut draft = opened.draft;
    draft.title = "unconfirmed conflict".to_owned();
    let update = app.0.update_note(id, opened.revision, draft, None);
    let kept = change_id(Ok(block_on(update).unwrap().result));
    assert_eq!(app.retry(&kept), Ok(SaveResult::Conflict));
    let entry = app.entry("unconfirmed conflict");
    let WaitingContent::ForNote {
        revision: None,
        draft: Some(draft),
        ..
    } = entry.content
    else {
        panic!("a conflict must not offer a revision")
    };
    let copy = app.0.create_note(draft.with_title(true), Some(kept));
    let saved = block_on(copy).unwrap().current.unwrap();
    assert_eq!(saved.draft.title, "unconfirmed conflict (conflicted copy)");
}

#[test]
fn shared_list_and_read_only_account_have_distinct_menu_hints() {
    let member = App::new("ada", true);
    let list = block_on(member.0.list_controls("holidays".into())).unwrap();
    assert!(!list.can_edit);
    assert_eq!(list.delete_block, Some(ListBlock::NotAdmin));

    let read = App::new("read-only", true);
    let list = block_on(read.0.list_controls("holidays".into())).unwrap();
    assert!(!list.can_edit);
    assert_eq!(list.delete_block, Some(ListBlock::ReadOnly));
}

#[test]
fn list_edits_use_the_open_menu_revision_for_each_kind() {
    let app = App::new("ada", true);
    let client = &app.0;
    for kind in [
        ListKind::Event,
        ListKind::Task,
        ListKind::Contact,
        ListKind::Note,
    ] {
        let created = client.create_list(kind, " New ".into(), "#123456".into());
        let created = block_on(created).unwrap();
        assert_eq!(created.status, ListStatus::Done);
        let id = created.id;
        let old = block_on(client.list_controls(id.clone())).unwrap();
        assert!(old.can_edit);
        let rename = client.change_list(id.clone(), old.revision.clone(), Some("Two".into()), None);
        assert_eq!(block_on(rename).unwrap().status, ListStatus::Done);
        let stale = client.delete_list(id.clone(), old.revision);
        assert_eq!(block_on(stale).unwrap().status, ListStatus::Conflict);
        let current = block_on(client.list_controls(id.clone())).unwrap();
        let delete = client.delete_list(id.clone(), current.revision);
        assert_eq!(block_on(delete).unwrap().status, ListStatus::Done);
        assert!(block_on(client.list_controls(id)).is_err());
    }
    let invalid = client.create_list(ListKind::Note, " ".into(), "#123456".into());
    assert!(block_on(invalid).is_err());
}

#[test]
fn desktop_settings_validate_before_saving_and_keep_the_pending_indicator() {
    let app = App::new("ada", true);
    let read = || block_on(app.0.settings()).unwrap();
    let change = |key: &str, value: &str| block_on(app.0.change_setting(key.into(), value.into()));
    assert_eq!(read().first_day_of_week, "monday");
    assert!(change("dayStartHour", "23").is_err());
    assert!(change("defaultTimezone", "not-a-zone").is_err());
    assert!(!read().unsent);
    assert!(block_on(app.0.kept_settings()).unwrap().chosen.is_empty());
    assert!(change("firstDayOfWeek", "sunday").unwrap().unsent);
    let kept = block_on(app.0.kept_settings()).unwrap();
    assert_eq!(kept.chosen, ["firstDayOfWeek"]);
    assert_eq!(kept.settings.first_day_of_week, "sunday");
    assert_eq!(read().first_day_of_week, "sunday");
    assert_eq!(block_on(app.0.send_settings()), Ok(ListStatus::Done));
    assert!(!read().unsent);
    assert!(block_on(app.0.time_zones())
        .unwrap()
        .contains(&BERLIN.into()));
}

#[test]
fn export_is_available_read_only_but_not_while_locked() {
    let read = App::new("read-only", true);
    for kind in [
        ListKind::Event,
        ListKind::Task,
        ListKind::Contact,
        ListKind::Note,
    ] {
        let data = block_on(read.0.export_data(kind, None)).unwrap();
        assert!(data.count > 0);
        assert!(!data.files.is_empty());
    }
    let locked = App::new("locked", true);
    assert!(block_on(locked.0.export_data(ListKind::Event, None)).is_err());
}

#[test]
fn the_copy_switch_requires_a_remembered_session_and_keeps_waiting_edits() {
    let temporary = App::new("ada", false);
    assert!(block_on(temporary.0.set_offline_copy(true)).is_err());

    let app = App::new("ada", true);
    block_on(app.0.set_offline_copy(false)).unwrap();
    let state = || block_on(app.0.sync_status()).unwrap().copy_state;
    assert_eq!(state(), OfflineCopy::NotKept);
    app.create("unconfirmed", 2).unwrap();
    let entry = app.entry("unconfirmed");
    assert!(entry.stored);
    block_on(app.0.set_offline_copy(true)).unwrap();
    assert_eq!(state(), OfflineCopy::Kept);
    assert_eq!(app.entry("unconfirmed").change_id, entry.change_id);
}

#[test]
fn notebook_setup_requires_the_current_self_hosted_session() {
    let app = App::new("ada", true);
    let client = &app.0;
    let setup = |session| block_on(client.ensure_first_notebook(session, "Personal Notes".into()));
    let hosted = block_on(client.session_state()).unwrap();
    assert!(matches!(setup(hosted), Err(CoreError::ReadOnly)));
    block_on(client.sign_out(false)).unwrap();
    let server = ServerChoice::SelfHosted {
        url: "https://sync.example.com/Team/".to_owned(),
    };
    let password = std::process::id().to_string();
    let step = client.sign_in(server, "welcome".to_owned(), password, true);
    assert_eq!(block_on(step), Ok(SignInStep::Done));
    let session = block_on(client.session_state()).unwrap();
    let mut stale = session.clone();
    if let SessionState::SignedIn { username, .. } = &mut stale {
        *username = "different".into();
    }
    assert!(matches!(setup(stale), Err(CoreError::SessionEnded)));
    assert!(block_on(client.notebooks()).unwrap().is_empty());
    let id = setup(session.clone()).unwrap().id;
    assert_eq!(setup(session).unwrap().id, id);
    assert_eq!(block_on(client.notebooks()).unwrap().len(), 1);
}

#[test]
fn free_list_sample_changes_only_the_chosen_calendar() {
    let client = App::new("free", true).0;
    let owner = block_on(client.session_state()).unwrap();
    let account = block_on(client.account_details()).unwrap();
    assert_eq!(account.plan.as_deref(), Some("free"));
    let before = block_on(client.free_lists(owner.clone())).unwrap();
    let work = before.lists.iter().find(|row| row.name == "Work").unwrap();
    assert!(!work.selected);
    let select =
        |name: &str| block_on(client.choose_free_list(owner.clone(), before.revision, name.into()));
    assert_eq!(select(&work.id), Ok(ListStatus::Done));
    assert_eq!(select("personal"), Ok(ListStatus::Conflict));
    let after = block_on(client.free_lists(owner.clone())).unwrap();
    assert!(after.revision > before.revision);
    for calendar in block_on(client.calendars()).unwrap() {
        assert_eq!(calendar.can_write, calendar.id == work.id);
    }
    block_on(client.sign_out(false)).unwrap();
    assert!(select("personal").is_err());
}

#[test]
fn free_note_choices_are_scoped_and_revision_checked() {
    let client = App::new("free", true).0;
    let owner = block_on(client.session_state()).unwrap();
    let get = || block_on(client.free_notes(owner.clone())).unwrap();
    let before = get();
    assert_eq!(before.notes.len(), 12);
    assert!(!before
        .notes
        .iter()
        .any(|n| n.selected || n.title == "Planning"));
    let select = |previous, ids| {
        block_on(client.choose_free_notes(owner.clone(), before.revision, previous, ids))
    };
    let mut ids: Vec<_> = before.notes.iter().map(|n| n.id.clone()).collect();
    assert_eq!(select(None, ids.clone()), Ok(ListStatus::Conflict));
    ids.truncate(10);
    assert_eq!(select(None, vec!["other".into()]), Ok(ListStatus::Conflict));
    assert_eq!(select(None, ids), Ok(ListStatus::Done));
    assert_eq!(select(None, vec![]), Ok(ListStatus::Conflict));
    let after = get();
    assert_eq!(after.notes.iter().filter(|n| n.selected).count(), 10);
    assert_eq!(select(after.note_revision, vec![]), Ok(ListStatus::Done));
    assert!(!get().notes.iter().any(|n| n.selected));
}

#[test]
fn ended_notice_distinguishes_temporary_changes_and_requires_the_same_login() {
    for remember in [true, false] {
        let app = App::new("ada", remember);
        app.create("waiting for plan", 2).unwrap();
        assert_eq!(app.create("ended", 3), Err(CoreError::SessionEnded));
        let session = block_on(app.0.session_state()).unwrap();
        let notice = block_on(app.0.kept_changes(session.clone())).unwrap();
        let review = notice.unwrap();
        assert_eq!(review.count, 1);
        assert_eq!(review.stored_count, i32::from(remember));
        let wrong = SessionState::Ended {
            username: "other".to_owned(),
            server_url: "https://sync.example.com".to_owned(),
            hosted: true,
        };
        assert!(block_on(app.0.delete_kept_changes(wrong, review.clone())).is_err());
        block_on(app.0.delete_kept_changes(session.clone(), review)).unwrap();
        assert_eq!(block_on(app.0.kept_changes(session)), Ok(None));
    }
}

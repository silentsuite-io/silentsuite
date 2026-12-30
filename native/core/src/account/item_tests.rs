//! Tasks and contacts, from the server to the apps and back.

use rusqlite::Connection;

use super::offline_tests::*;
use super::queue_tests::*;
use super::*;
use crate::contact::Contact;
use crate::task::Task;
use crate::test_server::Loses;

const TODAY: CivilDate = CivilDate {
    year: 2026,
    month: 6,
    day: 2,
};
const KEEP: PhotoEdit = PhotoEdit::Keep;
const CONFLICT: Result<SaveResult> = Ok(SaveResult::Conflict);
/// The shortest thing that is taken for a JPEG, and in base64.
const JPEG: [u8; 6] = [0xff, 0xd8, 0xff, 0xe0, 1, 2];
const JPEG_TEXT: &str = "/9j/4AEC";

/// A device with a task list and an address book, and what is in them.
struct Lists {
    device: Device,
    list: String,
    book: String,
    task: String,
    contact: String,
}

fn task(lines: &str) -> String {
    format!(
        "BEGIN:VCALENDAR\r\nVERSION:2.0\r\nBEGIN:VTODO\r\nUID:1\r\n{lines}\r\nX-KEPT:yes\r\n\
         END:VTODO\r\nEND:VCALENDAR\r\n"
    )
}

fn contact(lines: &[&str]) -> String {
    let lines: String = lines.iter().map(|line| format!("{line}\r\n")).collect();
    format!("BEGIN:VCARD\r\nVERSION:3.0\r\nUID:1\r\n{lines}X-KEPT:yes\r\nEND:VCARD\r\n")
}

/// With two numbers that have something that is not shown.
fn ada(first: &str, second: &str) -> String {
    contact(&["N:Lovelace;Ada;;;", "FN:Ada Lovelace", first, second])
}

const HOME: &str = "TEL;TYPE=HOME;X-A=1:111";
const WORK: &str = "TEL;TYPE=WORK;X-B=2:222";

fn lists() -> Lists {
    lists_for(false)
}

fn lists_for(hosted: bool) -> Lists {
    let device = Device::new(hosted);
    let list = device.other.add_collection(Kind::Task, "Errands");
    let book = device.other.add_collection(Kind::Contact, "Friends");
    let milk = task("SUMMARY:Milk\r\nLOCATION:Market");
    let task = device.other.add(&list, &milk);
    let contact = device.other.add(&book, &ada(HOME, WORK));
    Lists {
        device,
        list,
        book,
        task,
        contact,
    }
}

impl Lists {
    fn task_id(&self) -> String {
        format!("{}/{}", self.list, self.task)
    }

    fn contact_id(&self) -> String {
        format!("{}/{}", self.book, self.contact)
    }

    fn task_text(&self) -> String {
        self.device.other.contents(&self.list)[&self.task].clone()
    }

    fn contact_text(&self) -> String {
        self.device.other.contents(&self.book)[&self.contact].clone()
    }

    /// Changes the contact while there is no connection.
    fn change(&self, account: &mut RealAccount, edit: impl FnOnce(&mut ContactDraft)) -> String {
        let opened = contact_now(account, &self.contact_id()).unwrap();
        let mut draft = opened.draft;
        edit(&mut draft);
        let id = &opened.contact_id;
        waits(account.update_contact(id, &opened.revision, draft, &KEEP, None))
    }

    /// Another client was faster, and the core finds out.
    fn overtake(&self, account: &mut RealAccount, content: &str) {
        self.device.other.edit(&self.book, &self.contact, content);
        self.device.line.loses.set(Loses::Nothing);
        assert_eq!(sync(account), SyncPhase::Idle);
    }

    /// As an app does it: with what is kept and nothing changed.
    fn save_kept(&self, account: &mut RealAccount, kept: KeptContact) {
        let revision = kept.revision.unwrap();
        let (draft, photo) = (kept.draft.unwrap(), kept.photo);
        let id = self.contact_id();
        let replaces = Some(kept.change.as_str());
        let saved = account.update_contact(&id, &revision, draft, &photo, replaces);
        assert_eq!(saved, SAVED);
        assert!(entries(account)
            .iter()
            .all(|one| one.change_id != kept.change));
    }
}

fn tasks(account: &RealAccount, search: &str) -> Vec<TaskEntry> {
    let view = lock(&account.view);
    view.tasks(search, TODAY, "Europe/Berlin").unwrap()
}

fn contacts(account: &RealAccount, search: &str) -> Vec<ContactEntry> {
    lock(&account.view).contacts(search).unwrap()
}

fn task_now(account: &RealAccount, id: &str) -> Result<TaskDetails> {
    lock(&account.view).task_details(id)
}

fn contact_now(account: &RealAccount, id: &str) -> Result<ContactDetails> {
    lock(&account.view).contact_details(id)
}

fn new_task(list: &str, title: &str) -> TaskDraft {
    TaskDraft {
        title: title.to_owned(),
        ..Task::read(&task("SUMMARY:x")).unwrap().draft(list)
    }
}

fn new_contact(book: &str, name: &str) -> ContactDraft {
    let content = contact(&[&format!("FN:{name}")]);
    Contact::read(&content).unwrap().draft(book)
}

struct KeptContact {
    change: String,
    contact_id: Option<String>,
    revision: Option<String>,
    draft: Option<ContactDraft>,
    photo: PhotoEdit,
    photo_lost: bool,
}

fn kept_contacts(account: &RealAccount) -> Vec<KeptContact> {
    let kept = |entry: WaitingChange| {
        let WaitingContent::ForContact {
            contact_id,
            revision,
            draft,
            photo,
            photo_lost,
        } = entry.content
        else {
            panic!("not a contact");
        };
        KeptContact {
            change: entry.change_id,
            contact_id,
            revision,
            draft,
            photo,
            photo_lost,
        }
    };
    entries(account).into_iter().map(kept).collect()
}

/// Place, kind and number.
fn numbers(draft: &ContactDraft) -> Vec<(Option<i32>, &str, &str)> {
    let rows = draft.phones.iter();
    rows.map(|row| (row.stored_row, row.kind.as_str(), row.value.as_str()))
        .collect()
}

fn add_number(draft: &mut ContactDraft, value: &str) {
    draft.phones.push(ContactRow {
        stored_row: None,
        kind: "cell".to_owned(),
        value: value.to_owned(),
    });
}

#[test]
fn tasks_and_contacts_are_read_beside_the_events() {
    let lists = lists();
    lists
        .device
        .other
        .add(&lists.device.calendar, &event("Lunch"));
    // Something that is not for this list.
    lists.device.other.add(&lists.list, &event("Lunch"));
    let is_shown = |account: &RealAccount| {
        let view = lock(&account.view);
        assert_eq!(view.lists(Kind::Task, "").unwrap()[0].id, lists.list);
        assert_eq!(view.lists(Kind::Contact, "").unwrap()[0].name, "Friends");
        drop(view);
        assert_eq!(calendars(account), ["Home"]);
        assert_eq!(titles(account), ["Lunch"]);
        let shown = tasks(account, "");
        assert_eq!(shown.len(), 1);
        let entry = &shown[0];
        assert_eq!((entry.id.clone(), entry.can_write), (lists.task_id(), true));
        assert_eq!(tasks(account, "milky").len(), 0);
        assert_eq!(tasks(account, " MARKÉT").len(), 1);
        let shown = contacts(account, "lovelace");
        assert_eq!(shown.len(), 1);
        assert_eq!(shown[0].id, lists.contact_id());
        assert_eq!((shown[0].phone.as_str(), shown[0].can_write), ("111", true));
        assert_eq!(contacts(account, "333").len(), 0);
    };
    is_shown(&started(&lists.device));
    is_shown(&lists.device.start_offline());
}

#[test]
fn what_is_not_text_is_shown_and_not_changed() {
    let lists = lists();
    let add = |collection: &str, content: String| {
        let (before, after) = content.rsplit_once("Broken").unwrap();
        let content = [before.as_bytes(), b"Br\xf6ken", after.as_bytes()].concat();
        lists.device.other.add(collection, &content);
    };
    add(&lists.device.calendar, event("Broken"));
    add(&lists.list, task("SUMMARY:Broken"));
    let account = started(&lists.device);
    let broken = "Br\u{fffd}ken";
    let opened = shown(&account, broken);
    assert!(!details(&account, &opened.id).unwrap().can_write);
    let found = tasks(&account, "ken");
    assert_eq!(
        (found[0].title.as_str(), found[0].can_write),
        (broken, false)
    );
}

#[test]
fn changes_of_tasks_reach_the_server() {
    let lists = lists();
    let mut account = started(&lists.device);
    let id = lists.task_id();
    let opened = task_now(&account, &id).unwrap();
    assert_eq!(account.set_task_done(&id, &opened.revision, true), SAVED);
    let text = lists.task_text();
    assert!(text.contains("STATUS:COMPLETED\r\n") && text.contains("X-KEPT:yes\r\n"));
    // That was the version before.
    let late = account.set_task_done(&id, &opened.revision, false);
    assert_eq!(late, CONFLICT);

    // Without a connection all of it becomes one change.
    lists.device.line.loses.set(Loses::Everything);
    let done = task_now(&account, &id).unwrap();
    assert_eq!(done.draft.percent, 100);
    let first = waits(account.set_task_done(&id, &done.revision, false));
    let opened = task_now(&account, &id).unwrap();
    let draft = TaskDraft {
        title: "Bread".to_owned(),
        ..opened.draft
    };
    let second = account.update_task(&id, &opened.revision, draft.clone(), None);
    assert_eq!(waits(second), first);
    let new = waits(account.create_task(new_task(&lists.list, "Tea"), None));
    drop(account);
    let account = lists.device.start_offline();
    let shown = tasks(&account, "");
    let shown: Vec<_> = shown
        .iter()
        .map(|one| (one.title.as_str(), one.waiting))
        .collect();
    assert_eq!(shown, [("Bread", true), ("Tea", true)]);
    let waiting = entries(&account);
    let ids = [&waiting[0].change_id, &waiting[1].change_id];
    assert_eq!(ids, [&first, &new]);
    let expected = WaitingContent::ForTask {
        task_id: Some(id.clone()),
        revision: Some(task_now(&account, &id).unwrap().revision),
        draft: Some(draft),
    };
    assert_eq!(waiting[0].content, expected);
    drop(account);

    let mut account = started(&lists.device);
    assert!(entries(&account).is_empty());
    let text = lists.task_text();
    assert!(text.contains("SUMMARY:Bread\r\n") && text.contains("STATUS:NEEDS-ACTION\r\n"));
    assert_eq!(lists.device.other.contents(&lists.list).len(), 2);
    let opened = task_now(&account, &id).unwrap();
    assert_eq!(account.delete_task(&id, &opened.revision, None), SAVED);
    assert_eq!(task_now(&account, &id), Err(CoreError::NotFound));
    assert_eq!(lists.device.other.contents(&lists.list).len(), 1);
}

#[test]
fn changes_of_contacts_reach_the_server() {
    let lists = lists();
    let mut account = started(&lists.device);
    let id = lists.contact_id();
    let opened = contact_now(&account, &id).unwrap();
    let saved = account.set_contact_favorite(&id, &opened.revision, true);
    assert_eq!(saved, SAVED);
    let mut opened = contact_now(&account, &id).unwrap();
    assert!(opened.draft.favorite);
    opened.draft.phones[1].value = "333".to_owned();
    let photo = PhotoEdit::Replace {
        jpeg: JPEG.to_vec(),
    };
    let saved = account.update_contact(&id, &opened.revision, opened.draft, &photo, None);
    assert_eq!(saved, SAVED);
    let text = lists.contact_text();
    for line in [HOME, "TEL;TYPE=WORK;X-B=2:333", "X-KEPT:yes"] {
        assert!(text.contains(&format!("{line}\r\n")), "{text}");
    }
    let shown = lock(&account.view).contact_photo(&id);
    assert_eq!(shown, Ok(Some(JPEG.to_vec())));

    lists.device.line.loses.set(Loses::Everything);
    let new = new_contact(&lists.book, "Grace");
    waits(account.create_contact(new, &KEEP, None));
    let opened = contact_now(&account, &id).unwrap();
    waits(account.delete_contact(&id, &opened.revision, None));
    assert_eq!(contacts(&account, "")[0].name, "Grace");
    drop(account);
    let account = started(&lists.device);
    assert!(entries(&account).is_empty());
    assert_eq!(contacts(&account, "").len(), 1);
    assert_eq!(lists.device.other.contents(&lists.book).len(), 1);
}

#[test]
fn what_cannot_be_changed_is_refused() {
    let lists = lists();
    let (list, book) = (&lists.list, &lists.book);
    let group = contact(&["FN:Team", "X-ADDRESSBOOKSERVER-KIND:group"]);
    let group = lists.device.other.add(book, &group);
    let work = lists.device.other.add_collection(Kind::Task, "Work");
    let mut account = started(&lists.device);
    let is_unsupported =
        |result: Result<SaveResult>| matches!(result, Err(CoreError::Unsupported { .. }));

    let id = format!("{book}/{group}");
    let opened = contact_now(&account, &id).unwrap();
    assert!(opened.can_write && contacts(&account, "team")[0].is_group);
    let revision = opened.revision.as_str();
    assert_eq!(account.set_contact_favorite(&id, revision, true), SAVED);
    assert!(contacts(&account, "team")[0].is_group);
    let current = contact_now(&account, &id).unwrap();
    assert_eq!(account.delete_contact(&id, &current.revision, None), SAVED);
    let id = lists.task_id();
    let opened = task_now(&account, &id).unwrap();
    let moved = new_task(&work, "Milk");
    assert!(is_unsupported(account.update_task(
        &id,
        &opened.revision,
        moved,
        None
    )));

    // An ID or a list of another kind.
    let gone = Err(CoreError::NotFound);
    let contact = lists.contact_id();
    assert_eq!(task_now(&account, &contact), Err(CoreError::NotFound));
    assert_eq!(account.delete_task(&contact, "1", None), gone);
    assert_eq!(account.delete_contact(&id, &opened.revision, None), gone);
    assert_eq!(account.create_task(new_task(book, "A"), None), gone);
    assert_eq!(
        account.create_contact(new_contact(list, "A"), &KEEP, None),
        gone
    );
    let calendar = &lists.device.calendar;
    assert_eq!(account.create_task(new_task(calendar, "A"), None), gone);
    assert!(entries(&account).is_empty());
}

#[test]
fn a_kept_task_takes_over_what_the_other_client_did() {
    let lists = lists();
    lists.device.sync_once();
    let mut account = lists.device.start_offline();
    let id = lists.task_id();
    let opened = task_now(&account, &id).unwrap();
    let draft = TaskDraft {
        title: "Mine".to_owned(),
        ..opened.draft
    };
    waits(account.update_task(&id, &opened.revision, draft, None));
    let theirs = task("SUMMARY:Milk\r\nLOCATION:Mill\r\nPRIORITY:1");
    lists.device.other.edit(&lists.list, &lists.task, &theirs);
    drop(account);
    let mut account = started(&lists.device);
    let entry = entries(&account).remove(0);
    assert_eq!(entry.state, WaitingState::Conflict);
    let WaitingContent::ForTask {
        revision: Some(revision),
        draft: Some(draft),
        ..
    } = entry.content
    else {
        panic!("{:?}", entry.content);
    };
    assert_eq!(
        (draft.title.as_str(), draft.place.as_str()),
        ("Mine", "Mill")
    );
    assert_eq!(draft.priority, Some(TaskPriority::Urgent));
    // It is still there, so it cannot become a second one.
    let kept = Some(entry.change_id.as_str());
    assert_eq!(account.create_task(draft.clone(), kept), CONFLICT);
    assert_eq!(account.update_task(&id, &revision, draft, kept), SAVED);
    assert!(entries(&account).is_empty());
    assert!(lists.task_text().contains("PRIORITY:1\r\n"));
}

#[test]
fn a_kept_task_that_was_deleted_can_be_made_anew() {
    let lists = lists();
    let alarm =
        "BEGIN:VALARM\r\nACTION:AUDIO\r\nTRIGGER;RELATED=END:-PT5M\r\nX-KEEP:yes\r\nEND:VALARM";
    let original = task(&format!("SUMMARY:Milk\r\nDUE:20260601T090000Z\r\n{alarm}"));
    lists.device.other.edit(&lists.list, &lists.task, &original);
    lists.device.sync_once();
    let mut account = lists.device.start_offline();
    let id = lists.task_id();
    let opened = task_now(&account, &id).unwrap();
    waits(account.set_task_done(&id, &opened.revision, true));
    lists.device.other.delete(&lists.list, &lists.task);
    drop(account);
    let mut account = started(&lists.device);
    assert_eq!(tasks(&account, "").len(), 0);
    let entry = entries(&account).remove(0);
    let WaitingContent::ForTask {
        task_id,
        revision: None,
        draft: Some(draft),
    } = entry.content
    else {
        panic!("{:?}", entry.content);
    };
    assert_eq!(task_id, Some(id));
    assert_eq!(draft.reminder, TaskReminder::Imported);
    let kept = Some(entry.change_id.as_str());
    assert_eq!(account.create_task(draft, kept), SAVED);
    let saved = lists.device.other.contents(&lists.list);
    assert!(saved.values().any(|text| text.contains(alarm)));
    assert!(entries(&account).is_empty());
    assert_eq!(tasks(&account, "")[0].progress, TaskProgress::Completed);
}

#[test]
fn a_kept_contact_finds_its_rows_again() {
    let lists = lists();
    lists.device.sync_once();
    let mut account = lists.device.start_offline();
    // One entry of two edits. Its rows are other ones after the first.
    let first = lists.change(&mut account, |draft| {
        draft.phones.remove(0);
        add_number(draft, "444");
    });
    let second = lists.change(&mut account, |draft| {
        assert_eq!(
            numbers(draft),
            [(Some(0), "work", "222"), (Some(1), "cell", "444")]
        );
        draft.phones[0].value = "223".to_owned();
        draft.phones[1].value = "445".to_owned();
    });
    assert_eq!(first, second);
    // The other client has changed the order and added one.
    let more = format!("{WORK}\r\nTEL;TYPE=CELL:555");
    lists.overtake(&mut account, &ada(&more, HOME));
    let kept = kept_contacts(&account).remove(0);
    assert_eq!(
        numbers(kept.draft.as_ref().unwrap()),
        [
            (Some(0), "work", "223"),
            (None, "cell", "445"),
            (Some(1), "cell", "555")
        ]
    );
    lists.save_kept(&mut account, kept);
    let text = lists.contact_text();
    for line in ["TEL;TYPE=WORK;X-B=2:223", "TEL;TYPE=CELL:555"] {
        assert!(text.contains(&format!("{line}\r\n")), "{text}");
    }
    // The user had deleted it.
    assert!(text.contains(":445\r\n") && !text.contains(":111\r\n"));
}

#[test]
fn a_kept_contact_does_not_bring_back_what_the_other_client_deleted() {
    let lists = lists();
    lists.device.sync_once();
    let mut account = lists.device.start_offline();
    lists.change(&mut account, |draft| draft.job_title = "Poet".to_owned());
    lists.overtake(&mut account, &ada(WORK, "NOTE:Theirs"));
    let kept = kept_contacts(&account).remove(0);
    let draft = kept.draft.as_ref().unwrap();
    assert_eq!(numbers(draft), [(Some(0), "work", "222")]);
    assert_eq!(draft.notes, "Theirs");
    lists.save_kept(&mut account, kept);
    let text = lists.contact_text();
    assert!(text.contains("TITLE:Poet\r\n") && !text.contains(":111\r\n"));
}

/// Two entries, because the first may have reached the server.
#[test]
fn the_rows_of_a_chain_are_found_again_after_each_failure() {
    let lists = lists();
    let mut account = started(&lists.device);
    lists.device.line.loses.set(Loses::Requests);
    lists.change(&mut account, |draft| {
        draft.phones.remove(0);
    });
    lists.change(&mut account, |draft| {
        draft.phones[0].value = "223".to_owned();
        add_number(draft, "444");
    });
    assert_eq!(states(&account), [WaitingState::Waiting; 2]);
    let refuses = &lists.device.server.refuses;
    refuses.set(Some((403, "hosted_limit")));
    let expected = [(Some(1), "work", "223"), (None, "cell", "444")];
    let is_kept = |account: &RealAccount| {
        let kept = kept_contacts(account);
        assert_eq!(kept.len(), 2);
        assert_eq!(numbers(kept[0].draft.as_ref().unwrap())[0].0, Some(1));
        assert_eq!(numbers(kept[1].draft.as_ref().unwrap()), expected);
        kept
    };
    lists.device.line.loses.set(Loses::Nothing);
    assert_eq!(sync(&mut account), SyncPhase::Idle);
    let kept = is_kept(&account);
    // The same again.
    let retried = account.retry_change(&kept[1].change);
    assert!(matches!(retried, Ok(SaveResult::Refused { .. })));
    is_kept(&account);
    // Also after a restart, and without the first one.
    drop(account);
    let mut account = started(&lists.device);
    let kept = is_kept(&account);
    refuses.set(None);
    account.discard_change(&kept[0].change).unwrap();
    let kept = kept_contacts(&account).remove(0);
    assert_eq!(numbers(kept.draft.as_ref().unwrap()), expected);
    lists.save_kept(&mut account, kept);
    let text = lists.contact_text();
    assert!(text.contains("TEL;TYPE=WORK;X-B=2:223\r\n") && !text.contains(":111\r\n"));
}

/// After the first one was saved, the second goes on from that.
#[test]
fn the_rows_of_a_chain_are_found_again_after_the_first_was_saved() {
    let lists = lists();
    let mut account = started(&lists.device);
    lists.device.line.loses.set(Loses::Requests);
    lists.change(&mut account, |draft| {
        draft.phones.remove(0);
    });
    lists.change(&mut account, |draft| {
        draft.phones[0].value = "223".to_owned();
    });
    let refuses = &lists.device.server.refuses;
    refuses.set(Some((403, "hosted_limit")));
    lists.device.line.loses.set(Loses::Nothing);
    assert_eq!(sync(&mut account), SyncPhase::Idle);
    refuses.set(None);
    let kept = kept_contacts(&account);
    assert_eq!(account.retry_change(&kept[0].change), SAVED);
    let kept = kept_contacts(&account).remove(0);
    let expected = [(Some(0), "work", "223")];
    assert_eq!(numbers(kept.draft.as_ref().unwrap()), expected);
    assert_eq!(account.retry_change(&kept.change), SAVED);
    assert!(entries(&account).is_empty());
    assert!(lists.contact_text().contains("TEL;TYPE=WORK;X-B=2:223\r\n"));
}

#[test]
fn a_kept_contact_that_was_deleted_can_be_made_anew() {
    let lists = lists();
    let custom = "item1.TEL:333\r\nitem1.X-ABLabel:Boat\r\nLABEL;TYPE=home:Main Street\\nTown";
    let content = ada(custom, HOME);
    lists
        .device
        .other
        .edit(&lists.book, &lists.contact, &content);
    lists.device.sync_once();
    let mut account = lists.device.start_offline();
    lists.change(&mut account, |draft| draft.job_title = "Poet".to_owned());
    lists.device.other.delete(&lists.book, &lists.contact);
    drop(account);
    let mut account = started(&lists.device);
    let kept = kept_contacts(&account).remove(0);
    assert_eq!(
        (kept.contact_id, kept.revision),
        (Some(lists.contact_id()), None)
    );
    let draft = kept.draft.unwrap();
    // No new row can have this label by itself.
    assert_eq!(
        numbers(&draft),
        [(None, "Boat", "333"), (None, "home", "111")]
    );
    let invalid = account.create_contact(draft.clone(), &kept.photo, None);
    assert!(matches!(invalid, Err(CoreError::InvalidInput { .. })));
    let saved = account.create_contact(draft, &kept.photo, Some(&kept.change));
    assert_eq!(saved, SAVED);
    assert!(entries(&account).is_empty());
    let restored = contacts(&account, "lovelace");
    assert_eq!(restored.len(), 1);
    let opened = contact_now(&account, &restored[0].id).unwrap();
    assert_eq!(opened.draft.more[0].value, "Main Street\nTown");
}

#[test]
fn a_new_photo_is_kept_and_an_old_one_is_not_brought_back() {
    let photo = format!("PHOTO;ENCODING=b;TYPE=JPEG:{JPEG_TEXT}");
    let new = PhotoEdit::Replace {
        jpeg: [&JPEG[..], &[3, 4, 5]].concat(),
    };
    for (before, edit, theirs) in [
        // The photo of the other client stays, or that there is none.
        (photo.as_str(), PhotoEdit::Keep, HOME),
        (HOME, PhotoEdit::Keep, photo.as_str()),
        (photo.as_str(), PhotoEdit::Remove, photo.as_str()),
        (HOME, new, photo.as_str()),
    ] {
        let lists = lists();
        let (book, contact) = (&lists.book, &lists.contact);
        lists.device.other.edit(book, contact, &ada(before, WORK));
        lists.device.sync_once();
        let mut account = lists.device.start_offline();
        let opened = contact_now(&account, &lists.contact_id()).unwrap();
        let draft = ContactDraft {
            job_title: "Poet".to_owned(),
            ..opened.draft
        };
        let id = &opened.contact_id;
        waits(account.update_contact(id, &opened.revision, draft, &edit, None));
        assert_eq!(kept_contacts(&account)[0].photo, edit);
        lists.overtake(&mut account, &ada(theirs, WORK));
        let kept = kept_contacts(&account).remove(0);
        assert_eq!(kept.photo, edit);
        lists.save_kept(&mut account, kept);
        let expected = match edit {
            PhotoEdit::Keep if theirs == HOME => None,
            PhotoEdit::Keep => Some(JPEG.to_vec()),
            PhotoEdit::Remove => None,
            PhotoEdit::Replace { jpeg } => Some(jpeg),
        };
        let shown = lock(&account.view).contact_photo(&lists.contact_id());
        assert_eq!(shown, Ok(expected));
    }
}

#[test]
fn a_new_contact_says_that_its_picture_is_lost() {
    let good = format!("PHOTO;ENCODING=b;TYPE=JPEG:{JPEG_TEXT}");
    let linked = "PHOTO;VALUE=URI:https://example.org/ada.jpg";
    let other = "PHOTO;ENCODING=b;TYPE=PNG:iVBORw0KGgo=";
    for (before, is_lost) in [
        (HOME, false),
        (good.as_str(), false),
        (linked, true),
        (other, true),
    ] {
        let lists = lists();
        let (book, contact) = (&lists.book, &lists.contact);
        lists.device.other.edit(book, contact, &ada(before, WORK));
        lists.device.sync_once();
        let mut account = lists.device.start_offline();
        lists.change(&mut account, |draft| draft.job_title = "Poet".to_owned());
        assert!(!kept_contacts(&account)[0].photo_lost);
        lists.device.other.delete(book, contact);
        lists.device.line.loses.set(Loses::Nothing);
        sync(&mut account);
        let kept = kept_contacts(&account).remove(0);
        assert_eq!(
            (kept.revision, kept.photo_lost),
            (None, is_lost),
            "{before}"
        );
        assert_eq!(kept.photo != KEEP, before == good);
        // As long as it was not read, nobody knows.
        let mut view = lock(&account.view);
        (view.behind, view.collections) = (None, BTreeMap::new());
        drop(view);
        assert!(!kept_contacts(&account)[0].photo_lost);
    }
}

/// The app before this one knew only calendars. Its file has all it needs but the other lists.
#[test]
fn a_file_of_the_first_version_gets_the_other_lists() {
    let lists = lists();
    let device = &lists.device;
    device.other.add(&device.calendar, &event("Lunch"));
    device.sync_once();
    let mut account = device.start_offline();
    waits(create(&mut account, &device.calendar, "Swim"));
    drop(account);
    let db = Connection::open(device.store_file()).unwrap();
    for id in [&lists.list, &lists.book] {
        db.execute("DELETE FROM collections WHERE uid = ?1", [id])
            .unwrap();
        db.execute("DELETE FROM items WHERE collection = ?1", [id])
            .unwrap();
    }
    db.pragma_update(None, "user_version", 1).unwrap();
    drop(db);

    let mut account = device.start_offline();
    assert_eq!(titles(&account), ["Lunch", "Swim"]);
    assert_eq!(tasks(&account, "").len(), 0);
    device.line.loses.set(Loses::Nothing);
    assert_eq!(sync(&mut account), SyncPhase::Idle);
    assert_eq!(titles(&account), ["Lunch", "Swim"]);
    let shown = (tasks(&account, "").len(), contacts(&account, "").len());
    assert_eq!((shown, states(&account)), ((1, 1), Vec::new()));
}

#[test]
fn a_list_rename_allows_an_edit_but_a_deleted_list_refuses_a_creation() {
    let lists = lists();
    let mut account = started(&lists.device);
    let id = lists.task_id();
    let opened = task_now(&account, &id).unwrap();
    let other = &lists.device.other;
    other.change_list(&lists.list, Some("Shopping"));
    assert_eq!(account.set_task_done(&id, &opened.revision, true), SAVED);
    assert!(lists.task_text().contains("STATUS:COMPLETED"));
    other.change_list(&lists.list, None);
    let save = account.create_task(new_task(&lists.list, "Tea"), None);
    assert!(matches!(
        save,
        Ok(SaveResult::Refused {
            reason: RefusalReason::NotWritable,
            ..
        })
    ));
    assert_eq!(other.contents(&lists.list).len(), 1);
}

#[test]
fn renaming_a_list_does_not_allow_overwriting_a_changed_task() {
    let lists = lists();
    let mut account = started(&lists.device);
    let id = lists.task_id();
    let opened = task_now(&account, &id).unwrap();
    let other = &lists.device.other;
    other.change_list(&lists.list, Some("Shopping"));
    other.edit(&lists.list, &lists.task, &task("SUMMARY:Theirs"));
    assert_eq!(account.delete_task(&id, &opened.revision, None), CONFLICT);
    assert!(lists.task_text().contains("SUMMARY:Theirs"));
}

#[test]
fn an_offline_delete_after_a_rename_survives_a_lost_confirmation() {
    let lists = lists();
    let mut account = started(&lists.device);
    let id = lists.task_id();
    let opened = task_now(&account, &id).unwrap();
    lists.device.line.loses.set(Loses::Everything);
    let waiting = waits(account.delete_task(&id, &opened.revision, None));
    lists
        .device
        .other
        .change_list(&lists.list, Some("Shopping"));
    lists.device.line.loses.set(Loses::Confirmation);
    assert_eq!(waits(account.retry_change(&waiting)), waiting);
    lists.device.line.loses.set(Loses::Nothing);
    assert_eq!(account.retry_change(&waiting), SAVED);
    assert!(lists.device.other.contents(&lists.list).is_empty());
}

fn markdown(book: &str) -> NoteDraft {
    NoteDraft {
        notebook_id: book.to_owned(),
        title: "Coffee".to_owned(),
        text: "# Café\n\nThree cups.\n".to_owned(),
    }
}

#[test]
fn offline_note_creation_and_title_edit_survive_restart_as_one_change() {
    let device = Device::new(false);
    let book = device.other.add_collection(Kind::Note, "Ideas");
    let mut account = started(&device);
    device.line.loses.set(Loses::Everything);
    let mut draft = markdown(&book);
    let made = account.create_note(draft.clone(), None).unwrap();
    let first = waits(Ok(made.result));
    let opened = made.current.unwrap();
    let id = opened.note_id;
    draft.title = "Morning".to_owned();
    let save = account.update_note(&id, &opened.revision, draft.clone(), None);
    assert_eq!(waits(Ok(save.unwrap().result)), first);
    drop(account);
    let account = device.start_offline();
    let current = lock(&account.view).note_details(&id).unwrap();
    assert_eq!(current.draft, draft);
    assert_eq!(entries(&account).len(), 1);
    drop(account);
    let mut account = started(&device);
    assert!(entries(&account).is_empty());
    let saved = lock(&account.view).note_details(&id).unwrap();
    assert_eq!(saved.draft, draft);
    let contents = device.other.contents(&book);
    assert_eq!(contents.len(), 1);
    assert_eq!(contents.values().next(), Some(&draft.text));
    assert_eq!(account.delete_note(&id, &saved.revision, None), SAVED);
    assert!(device.other.contents(&book).is_empty());
}

#[test]
fn another_title_is_a_conflict_even_with_the_same_markdown() {
    let device = Device::new(false);
    let book = device.other.add_collection(Kind::Note, "Ideas");
    let mut account = started(&device);
    let mut draft = markdown(&book);
    let made = account.create_note(draft.clone(), None).unwrap();
    assert_eq!(made.result, SaveResult::Saved);
    let opened = made.current.unwrap();
    let id = opened.note_id;
    let (_, uid) = id.split_once('/').unwrap();
    device.other.change(&book, uid, |item| {
        let mut meta = item.meta().unwrap();
        meta.set_name(Some("Theirs"));
        item.set_meta(&meta).unwrap();
    });
    draft.title = "Mine".to_owned();
    let save = account.update_note(&id, &opened.revision, draft, None);
    assert_eq!(save.unwrap(), NoteSave::conflict());
    assert_eq!(sync(&mut account), SyncPhase::Idle);
    let latest = lock(&account.view).note_details(&id).unwrap();
    assert_eq!(latest.draft.title, "Theirs");
    assert_eq!(account.delete_note(&id, &opened.revision, None), CONFLICT);
}

#[test]
fn hosted_notes_stay_read_only_until_selection_is_known() {
    let device = Device::new(true);
    let book = device.other.add_collection(Kind::Note, "Ideas");
    let mut account = started(&device);
    let save = account.create_note(markdown(&book), None);
    assert_eq!(save, Err(CoreError::ReadOnly));
}

#[test]
fn a_kept_rename_never_overwrites_new_text_and_a_lost_copy_answer_is_safe() {
    let device = Device::new(false);
    let book = device.other.add_collection(Kind::Note, "Ideas");
    let mut account = started(&device);
    let mut draft = markdown(&book);
    let made = account.create_note(draft.clone(), None).unwrap();
    let opened = made.current.unwrap();
    let id = opened.note_id;
    device.line.loses.set(Loses::Everything);
    draft.title = "Morning".to_owned();
    let save = account.update_note(&id, &opened.revision, draft.clone(), None);
    let change = waits(Ok(save.unwrap().result));
    let (_, uid) = id.split_once('/').unwrap();
    device.other.edit(&book, uid, "New paragraphs");
    device.line.loses.set(Loses::Nothing);
    assert_eq!(sync(&mut account), SyncPhase::Idle);
    let entry = entries(&account).remove(0);
    assert_eq!(entry.state, WaitingState::Conflict);
    assert_eq!(
        entry.content,
        WaitingContent::ForNote {
            note_id: Some(id.clone()),
            revision: None,
            draft: Some(draft.clone()),
        }
    );
    let current = lock(&account.view).note_details(&id).unwrap();
    let kept = Some(change.as_str());
    let saved = account.update_note(&id, &current.revision, draft.clone(), kept);
    assert_eq!(saved.unwrap(), NoteSave::conflict());
    assert_eq!(account.delete_note(&id, &current.revision, kept), CONFLICT);
    device.line.loses.set(Loses::Answers);
    let copy = draft.with_title(true);
    let saved = account.create_note(copy.clone(), kept).unwrap();
    let waiting = waits(Ok(saved.result));
    assert_ne!(saved.current.unwrap().note_id, id);
    assert_eq!(account.create_note(copy, kept), Err(CoreError::NotFound));
    drop(account);
    let account = started(&device);
    assert!(!entries(&account).iter().any(|one| one.change_id == waiting));
    let contents = device.other.contents(&book);
    assert_eq!(contents.len(), 2);
    assert_eq!(contents[uid], "New paragraphs");
    assert!(contents.values().any(|text| text == &opened.draft.text));
}

#[test]
fn all_four_kinds_survive_a_restart_without_cached_lists() {
    let device = Device::new(false);
    let list = device.other.add_collection(Kind::Task, "Tasks");
    let book = device.other.add_collection(Kind::Contact, "Contacts");
    let notes = device.other.add_collection(Kind::Note, "Ideas");
    let mut account = started(&device);
    // Lose the answer to the first upload. The others cannot leave the device.
    device.line.loses.set(Loses::Answers);
    waits(create(&mut account, &device.calendar, "Lunch"));
    device.line.loses.set(Loses::Everything);
    waits(account.create_task(new_task(&list, "Tea"), None));
    waits(account.create_contact(new_contact(&book, "Ada"), &KEEP, None));
    let note = account.create_note(markdown(&notes), None).unwrap();
    waits(Ok(note.result));
    account.set_offline_copy(false).unwrap();
    drop(account);

    let account = device.start_offline();
    assert!(calendars(&account).is_empty());
    let pending = entries(&account);
    assert_eq!(pending.len(), 4);
    assert!(pending.iter().all(|change| change.stored));
    drop(account);

    let account = started(&device);
    assert!(entries(&account).is_empty());
    assert_eq!(on_server(&device), ["Lunch"]);
    for id in [&list, &book, &notes] {
        assert_eq!(device.other.contents(id).len(), 1);
    }
}

#[test]
fn moving_a_saved_note_keeps_its_metadata_and_body_across_restart() {
    let device = Device::new(false);
    let from = device.other.add_collection(Kind::Note, "Ideas");
    let to = device.other.add_collection(Kind::Note, "Coffee");
    let draft = markdown(&from);
    let uid = device.other.add(&from, &draft.text);
    let meta = rmp_serde::to_vec_named(&serde_json::json!({
        "name": draft.title, "mtime": 1234, "extra": {"mode": 9, "values": [true, null]}
    }))
    .unwrap();
    device
        .other
        .change(&from, &uid, |item| item.set_meta_raw(&meta).unwrap());
    let mut account = started(&device);
    let id = crate::view::items::item_id(&from, &uid);
    let current = lock(&account.view).note_details(&id).unwrap();
    assert_eq!(current.draft, draft);
    assert_eq!(
        account.move_note(&id, "stale", &to),
        Ok(MoveResult::Conflict)
    );
    assert!(device.other.contents(&to).is_empty());
    let answer = account.move_note(&id, &current.revision, &to).unwrap();
    let MoveResult::Saved { item_id } = answer else {
        panic!("{answer:?}");
    };
    assert!(device.other.contents(&from).is_empty());
    drop(account);
    let account = started(&device);
    let copy = lock(&account.view).note_details(&item_id).unwrap();
    assert_eq!(copy.draft.notebook_id, to);
    assert_eq!(copy.draft.title, draft.title);
    assert_eq!(copy.draft.text, draft.text);
    let (_, key) = crate::view::items::read_item_id(&item_id).unwrap();
    let saved = &account.opened().unwrap().collections[&to].items[key];
    assert_eq!(saved.meta_raw().unwrap(), meta);
    assert!(entries(&account).is_empty());
}

#[test]
fn unanswered_notebook_copy_leaves_source_until_a_fresh_user_decision() {
    let device = Device::new(false);
    let from = device.other.add_collection(Kind::Note, "Ideas");
    let to = device.other.add_collection(Kind::Note, "Coffee");
    let uid = device.other.add(&from, "Keep this");
    let mut account = started(&device);
    let id = crate::view::items::item_id(&from, &uid);
    let current = lock(&account.view).note_details(&id).unwrap();
    device.line.loses.set(Loses::Answers);
    assert!(matches!(
        account.move_note(&id, &current.revision, &to),
        Ok(MoveResult::CopyPending { .. })
    ));
    drop(account);
    let account = started(&device);
    assert!(entries(&account).is_empty());
    for book in [from, to] {
        let notes = device.other.contents(&book);
        assert_eq!(notes.len(), 1);
        assert_eq!(notes.values().next().unwrap(), "Keep this");
    }
}

#[test]
fn retrying_an_unsent_move_keeps_the_raw_note_and_import_stays_opt_in() {
    let device = Device::new(false);
    let from = device.other.add_collection(Kind::Note, "Ideas");
    let to = device.other.add_collection(Kind::Note, "Coffee");
    let uid = device.other.add(&from, "Original");
    let meta = rmp_serde::to_vec_named(&serde_json::json!({
        "name": "", "mtime": 123.5, "extra": ["kept"]
    }))
    .unwrap();
    device
        .other
        .change(&from, &uid, |item| item.set_meta_raw(&meta).unwrap());
    let mut account = started(&device);
    assert!(matches!(
        account.check_import(ListKind::Note, &to),
        Err(CoreError::InvalidInput { .. })
    ));
    let id = crate::view::items::item_id(&from, &uid);
    let current = lock(&account.view).note_details(&id).unwrap();
    let line = device.line.clone();
    let go_offline = move || line.loses.set(Loses::Everything);
    *device.line.before_save.borrow_mut() = Some(Box::new(go_offline));
    let moved = account.move_note(&id, &current.revision, &to).unwrap();
    let MoveResult::CopyPending { item_id } = moved else {
        panic!("{moved:?}");
    };
    assert!(device.other.contents(&to).is_empty());
    drop(account);
    let account = started(&device);
    let (_, key) = crate::view::items::read_item_id(&item_id).unwrap();
    let saved = &account.opened().unwrap().collections[&to].items[key];
    assert_eq!(saved.meta_raw().unwrap(), meta);
    assert_eq!(device.other.contents(&from).len(), 1);
    assert_eq!(device.other.contents(&to).len(), 1);
    assert!(entries(&account).is_empty());
}

#[test]
fn first_notebook_checks_the_server_even_before_the_next_sync() {
    use crate::lists::ListEdit::FirstNotebook;

    let device = Device::new(false);
    let mut account = started(&device);
    let session = lock(&account.view).session.clone();
    let setup = |name: &str| FirstNotebook(session.clone(), name.to_owned());
    let first = account.edit_list(setup("Note personali")).unwrap();
    assert_eq!(first.status, ListStatus::Done);
    let retry = account.edit_list(setup("Personal Notes")).unwrap();
    assert_eq!(retry.id, first.id);
    assert_eq!(sync(&mut account), SyncPhase::Idle);
    let books = lock(&account.view).lists(Kind::Note, "Notes").unwrap();
    assert_eq!(books.len(), 1);
    assert_eq!(books[0].name, "Note personali");
    assert_eq!(books[0].color, "#F59E0B");
}

#[test]
fn first_notebook_does_not_replace_a_peer_book_or_create_after_a_failed_read() {
    use crate::lists::ListEdit::FirstNotebook;

    let device = Device::new(false);
    let mut account = started(&device);
    let session = lock(&account.view).session.clone();
    let setup = || FirstNotebook(session.clone(), "Personal Notes".to_owned());
    device.line.loses.set(Loses::Everything);
    assert!(account.edit_list(setup()).is_err());
    drop(account);
    let mut account = started(&device);
    let books = lock(&account.view).lists(Kind::Note, "Notes").unwrap();
    assert!(books.is_empty());
    let peer = device.other.add_collection(Kind::Note, "Work");
    assert_eq!(account.edit_list(setup()).unwrap().id, peer);
    assert_eq!(sync(&mut account), SyncPhase::Idle);
    let books = lock(&account.view).lists(Kind::Note, "Notes").unwrap();
    assert_eq!(books.len(), 1);
    assert_eq!(books[0].name, "Work");
}

#[test]
fn task_move_preserves_identity_and_untouched_fields() {
    for edit in [false, true] {
        let data = lists();
        let other = &data.device.other;
        let to = other.add_collection(Kind::Task, "Home");
        data.device.server.set_token(&data.list);
        let before = data.task_text();
        let mut account = started(&data.device);
        let id = data.task_id();
        let current = task_now(&account, &id).unwrap();
        assert!(!current.has_relations);
        let mut draft = current.draft;
        draft.list_id = to.clone();
        if edit {
            draft.title = "Coffee".to_owned();
        }
        assert_eq!(
            account.move_task(&id, "stale", draft.clone()),
            Ok(MoveResult::Conflict)
        );
        let answer = account
            .move_task(&id, &current.revision, draft.clone())
            .unwrap();
        let MoveResult::Saved { item_id } = answer else {
            panic!("{answer:?}");
        };
        assert_eq!(lock(&account.view).sync.phase, SyncPhase::Syncing);
        assert_eq!(finish_sync(&mut account), SyncPhase::Idle);
        assert!(other.contents(&data.list).is_empty());
        let target = other.contents(&to);
        let text = target.values().next().unwrap();
        if edit {
            assert!(text.contains("SUMMARY:Coffee"));
            assert!(text.contains("X-KEPT:yes"));
            assert!(text.contains("UID:1"));
        } else {
            assert_eq!(text, &before);
        }
        drop(account);
        let reopened = started(&data.device);
        assert_eq!(task_now(&reopened, &item_id).unwrap().draft, draft);
    }
}

#[test]
fn linked_tasks_stay_together_even_if_the_child_arrives_after_review() {
    for late in [false, true] {
        let data = lists();
        let other = &data.device.other;
        let to = other.add_collection(Kind::Task, "Home");
        let child = task("SUMMARY:Child\r\nRELATED-TO;RELTYPE=PARENT:1").replace("UID:1", "UID:2");
        data.device.server.set_token(&data.list);
        let id = data.task_id();
        if late {
            let mut account = started(&data.device);
            let current = task_now(&account, &id).unwrap();
            let mut draft = current.draft;
            draft.list_id = to.clone();
            let server = data.device.server.clone();
            let source = data.list.clone();
            *data.device.line.before_save.borrow_mut() = Some(Box::new(move || {
                let peer = crate::test_server::Other::new(&server);
                peer.add(&source, &child);
                server.set_token(&source);
            }));
            assert!(matches!(
                account.move_task(&id, &current.revision, draft),
                Ok(MoveResult::CheckBoth { .. })
            ));
            assert_eq!(other.contents(&to).len(), 1);
        } else {
            let uid = other.add(&data.list, &child);
            let mut account = started(&data.device);
            for item in [id, format!("{}/{uid}", data.list)] {
                let current = task_now(&account, &item).unwrap();
                assert!(current.has_relations);
                let mut draft = current.draft;
                draft.list_id = to.clone();
                assert!(matches!(
                    account.move_task(&item, &current.revision, draft),
                    Err(CoreError::Unsupported { .. })
                ));
            }
            assert!(other.contents(&to).is_empty());
        }
        assert_eq!(other.contents(&data.list).len(), 2);
    }
}

#[test]
fn task_move_after_restart_only_removes_from_an_unchanged_list() {
    for linked in [false, true] {
        let data = lists();
        let to = data.device.other.add_collection(Kind::Task, "Home");
        data.device.server.set_token(&data.list);
        let mut account = started(&data.device);
        let id = data.task_id();
        let current = task_now(&account, &id).unwrap();
        let mut draft = current.draft;
        draft.list_id = to.clone();
        let line = data.device.line.clone();
        *data.device.line.before_save.borrow_mut() = Some(Box::new(move || {
            let next = line.clone();
            let lose = move || next.loses.set(Loses::Requests);
            *line.before_save.borrow_mut() = Some(Box::new(lose));
        }));
        assert!(matches!(
            account.move_task(&id, &current.revision, draft),
            Ok(MoveResult::RemovalPending { .. })
        ));
        drop(account);
        if linked {
            let child = task("SUMMARY:Child\r\nRELATED-TO:1").replace("UID:1", "UID:2");
            data.device.other.add(&data.list, &child);
            data.device.server.set_token(&data.list);
        }
        let reopened = started(&data.device);
        if !linked {
            assert!(entries(&reopened).is_empty());
        }
        let remaining = data.device.other.contents(&data.list);
        assert_eq!(remaining.len(), if linked { 2 } else { 0 });
        assert_eq!(data.device.other.contents(&to).len(), 1);
    }
}

fn placement(data: &Lists, action: PlannedTaskAction) -> TaskPlacement {
    TaskPlacement {
        calendar_id: data.device.calendar.clone(),
        start: CivilDateTime {
            date: TODAY,
            hour: 10,
            minute: 30,
            second: 0,
        },
        zone: "Europe/Berlin".to_owned(),
        minutes: 45,
        action,
    }
}

fn planning(data: &Lists) -> (crate::Account, SessionState, String) {
    let mut account = data.device.start();
    assert_eq!(sync(&mut account), SyncPhase::Idle);
    let owner = lock(&account.view).session.clone();
    let revision = task_now(&account, &data.task_id()).unwrap().revision;
    account
        .set_device_value("calendar.planning".to_owned(), Some("true".to_owned()))
        .unwrap();
    (crate::Account::Real(Box::new(account)), owner, revision)
}

#[test]
fn placing_a_task_copies_its_fields_and_changes_only_the_original_revision() {
    let data = lists();
    let text = task(
        "SUMMARY:Milk\r\nLOCATION:Market\r\nDESCRIPTION:Two\r\nURL:https://example.org\r\nCATEGORIES:Food",
    );
    data.device.other.edit(&data.list, &data.task, &text);
    let (mut account, owner, revision) = planning(&data);
    let slot = placement(&data, PlannedTaskAction::Label);
    let id = data.task_id();
    assert!(account
        .plan_task(&SessionState::SignedOut, &id, &revision, slot.clone())
        .is_err());
    let stale = account.plan_task(&owner, &id, "old", slot.clone()).unwrap();
    assert_eq!(stale.event, SaveResult::Conflict);
    assert!(data.device.other.contents(&data.device.calendar).is_empty());
    let result = account.plan_task(&owner, &id, &revision, slot).unwrap();
    assert_eq!(result.event, SaveResult::Saved);
    assert_eq!(result.task, Some(SaveResult::Saved));
    assert!(data.task_text().contains("CATEGORIES:Food,Scheduled"));
    assert!(data.task_text().contains("X-KEPT:yes"));
    let events = data.device.other.contents(&data.device.calendar);
    assert_eq!(events.len(), 1);
    let event = events.values().next().unwrap();
    assert!(event.contains("SUMMARY:Milk"));
    assert!(event.contains("LOCATION:Market"));
    assert!(event.contains("CATEGORIES:Food"));
    assert!(event.contains("DESCRIPTION:Two\\n\\nhttps://example.org"));
    assert!(event.contains("DTEND;TZID=Europe/Berlin:20260602T111500"));
}

#[test]
fn two_placements_can_delete_from_the_same_task_list() {
    let data = lists();
    let other = &data.device.other;
    let second = task("SUMMARY:Bread").replace("UID:1", "UID:2");
    let uid = other.add(&data.list, &second);
    let (mut account, owner, _) = planning(&data);
    for id in [data.task_id(), format!("{}/{uid}", data.list)] {
        let crate::Account::Real(real) = &account else {
            unreachable!()
        };
        let revision = task_now(real, &id).unwrap().revision;
        let slot = placement(&data, PlannedTaskAction::Delete);
        let result = account.plan_task(&owner, &id, &revision, slot).unwrap();
        assert_eq!(result.event, SaveResult::Saved);
        assert_eq!(result.task, Some(SaveResult::Saved));
        let crate::Account::Real(real) = &mut account else {
            unreachable!()
        };
        assert_eq!(lock(&real.view).sync.phase, SyncPhase::Syncing);
        assert_eq!(finish_sync(real), SyncPhase::Idle);
    }
    assert!(other.contents(&data.list).is_empty());
    assert_eq!(other.contents(&data.device.calendar).len(), 2);
}

#[test]
fn an_unseen_task_change_blocks_placement_before_the_event_write() {
    let data = lists();
    let (mut account, owner, revision) = planning(&data);
    let other = &data.device.other;
    other.add(&data.list, &task("SUMMARY:Bread").replace("UID:1", "UID:2"));
    let slot = placement(&data, PlannedTaskAction::Delete);
    let reply = account.plan_task(&owner, &data.task_id(), &revision, slot);
    assert_eq!(reply, Err(CoreError::AccessUnconfirmed));
    assert!(other.contents(&data.device.calendar).is_empty());
    assert_eq!(other.contents(&data.list).len(), 2);
}

#[test]
fn a_lost_event_reply_never_queues_the_requested_task_deletion() {
    let data = lists();
    let before = data.task_text();
    let (mut account, owner, revision) = planning(&data);
    let slot = placement(&data, PlannedTaskAction::Delete);
    data.device.line.loses.set(Loses::Answers);
    let result = account
        .plan_task(&owner, &data.task_id(), &revision, slot)
        .unwrap();
    assert!(matches!(result.event, SaveResult::Waiting { .. }));
    assert_eq!(result.task, None);
    drop(account);
    data.device.line.loses.set(Loses::Nothing);
    data.device.sync_once();
    assert_eq!(data.device.other.contents(&data.device.calendar).len(), 1);
    assert_eq!(data.task_text(), before);
}

#[test]
fn planning_does_not_remove_a_task_changed_during_event_creation() {
    let data = lists();
    let (mut account, owner, revision) = planning(&data);
    let slot = placement(&data, PlannedTaskAction::Delete);
    let server = data.device.server.clone();
    let (list, uid) = (data.list.clone(), data.task.clone());
    *data.device.line.before_save.borrow_mut() = Some(Box::new(move || {
        let peer = crate::test_server::Other::new(&server);
        peer.edit(&list, &uid, &task("SUMMARY:Bread"));
    }));
    let result = account
        .plan_task(&owner, &data.task_id(), &revision, slot)
        .unwrap();
    assert_eq!(result.event, SaveResult::Saved);
    assert_eq!(result.task, Some(SaveResult::Conflict));
    assert!(data.task_text().contains("SUMMARY:Bread"));
}

#[test]
fn planning_accepts_a_writable_share_but_not_a_read_only_calendar() {
    for access in [0, 2] {
        let data = lists();
        data.device.server.set_access(&data.device.calendar, access);
        let (mut account, owner, revision) = planning(&data);
        let slot = placement(&data, PlannedTaskAction::Complete);
        let before = data.task_text();
        let reply = account.plan_task(&owner, &data.task_id(), &revision, slot);
        let events = data.device.other.contents(&data.device.calendar);
        if access == 0 {
            assert_eq!(reply, Err(CoreError::ReadOnly));
            assert!(events.is_empty());
            assert_eq!(data.task_text(), before);
        } else {
            let result = reply.unwrap();
            assert_eq!(result.event, SaveResult::Saved);
            assert_eq!(result.task, Some(SaveResult::Saved));
            assert_eq!(events.len(), 1);
            assert!(data.task_text().contains("STATUS:COMPLETED"));
        }
    }
}

#[test]
fn hosted_planning_accepts_writable_shares_but_imports_remain_personal() {
    use crate::admission::Plan;

    for (premium, shared_task, selected) in [
        (true, false, false),
        (true, true, false),
        (false, true, true),
        (false, false, true),
        (false, true, false),
        (false, false, false),
    ] {
        let data = lists_for(true);
        let (shared, own) = if shared_task {
            (&data.list, &data.device.calendar)
        } else {
            (&data.device.calendar, &data.list)
        };
        let server = &data.device.server;
        server.set_access(shared, 2);
        let (mut account, _, revision) = planning(&data);
        let crate::Account::Real(real) = &mut account else {
            unreachable!()
        };
        let mut admission = crate::admission::tests::admission(false);
        admission.plan = if premium { Plan::Premium } else { Plan::Free };
        real.opened().unwrap().kept.set_admission(Some(admission));
        server.premium.set(premium);
        let editable = if selected {
            vec![own, shared]
        } else {
            vec![own]
        };
        *server.selection.borrow_mut() = Ok(crate::transport::Answer {
            status: 200,
            body: serde_json::to_vec(&serde_json::json!({
                "revision": 8, "ownedCollections": [own], "incomingCollections": [shared],
                "editableCollections": editable,
            }))
            .unwrap(),
            retry_after: None,
        });
        assert_eq!(real.import_destinations().unwrap(), vec![own.clone()]);
        let owner = lock(&real.view).session.clone();
        let slot = placement(&data, PlannedTaskAction::Complete);
        let before = data.task_text();
        let reply = account.plan_task(&owner, &data.task_id(), &revision, slot);
        let events = data.device.other.contents(&data.device.calendar);
        if premium || selected {
            let result = reply.unwrap();
            assert_eq!(result.event, SaveResult::Saved);
            assert_eq!(result.task, Some(SaveResult::Saved));
            assert_eq!(events.len(), 1);
        } else {
            assert_eq!(reply, Err(CoreError::ReadOnly));
            assert!(events.is_empty());
            assert_eq!(data.task_text(), before);
        }
    }
}

#[test]
fn a_newly_read_only_task_stays_intact_after_the_event_is_saved() {
    let data = lists();
    let before = data.task_text();
    let (mut account, owner, revision) = planning(&data);
    let slot = placement(&data, PlannedTaskAction::Delete);
    let server = data.device.server.clone();
    let list = data.list.clone();
    *data.device.line.before_save.borrow_mut() = Some(Box::new(move || {
        server.set_access(&list, 0);
    }));
    let result = account
        .plan_task(&owner, &data.task_id(), &revision, slot)
        .unwrap();
    assert_eq!(result.event, SaveResult::Saved);
    assert!(!matches!(result.task, Some(SaveResult::Saved)));
    assert_eq!(data.device.other.contents(&data.device.calendar).len(), 1);
    assert_eq!(data.task_text(), before);
}

#[test]
fn isolated_recurrence_properties_block_task_placement() {
    for line in ["EXDATE:20260603T100000Z", "RECURRENCE-ID:20260602T100000Z"] {
        let data = lists();
        let text = task(&format!(
            "SUMMARY:Milk\r\nDTSTART:20260602T100000Z\r\n{line}"
        ));
        data.device.other.edit(&data.list, &data.task, &text);
        let (mut account, owner, revision) = planning(&data);
        let slot = placement(&data, PlannedTaskAction::Complete);
        assert!(account
            .plan_task(&owner, &data.task_id(), &revision, slot)
            .is_err());
        assert!(data.device.other.contents(&data.device.calendar).is_empty());
        assert_eq!(data.task_text(), text);
    }
}

#[test]
fn planning_keeps_the_elapsed_minutes_over_a_clock_change() {
    let data = lists();
    let (mut account, owner, revision) = planning(&data);
    let mut slot = placement(&data, PlannedTaskAction::Delete);
    slot.start.hour = 1;
    slot.start.date.month = 10;
    slot.start.date.day = 25;
    // Ending at either 02:15 cannot be represented unambiguously in a TZID event.
    assert!(account
        .plan_task(&owner, &data.task_id(), &revision, slot.clone())
        .is_err());
    assert!(data.device.other.contents(&data.device.calendar).is_empty());
    slot.start.date.month = 3;
    slot.start.date.day = 29;
    let result = account
        .plan_task(&owner, &data.task_id(), &revision, slot)
        .unwrap();
    assert_eq!(result.event, SaveResult::Saved);
    assert_eq!(result.task, Some(SaveResult::Saved));
    let events = data.device.other.contents(&data.device.calendar);
    assert_eq!(events.len(), 1);
    let event = events.values().next().unwrap();
    assert!(event.contains("DTSTART;TZID=Europe/Berlin:20260329T013000"));
    assert!(event.contains("DTEND;TZID=Europe/Berlin:20260329T031500"));
    assert!(data.device.other.contents(&data.list).is_empty());
}

#[test]
fn incomplete_membership_never_looks_like_a_private_calendar() {
    use serde_json::json;

    let device = Device::new(false);
    device.server.set_access(&device.calendar, 1);
    let mut account = started(&device);
    let owner = lock(&account.view).session.clone();
    let mut members = |body| {
        *device.server.members.borrow_mut() = crate::sign_in::tests::encoded(200, &body);
        account.sharing_members(&owner, &device.calendar)
    };
    let admin = json!({"username": "ada", "accessLevel": 1});
    let reader = json!({"username": "sam", "accessLevel": 0});
    for body in [
        json!({"data": [], "done": true}),
        json!({"data": [reader], "done": true}),
        json!({"data": [{"username": "ada", "accessLevel": 2}], "done": true}),
        json!({"data": [admin], "done": false, "iterator": null}),
        json!({"data": [admin], "done": false, "iterator": "again"}),
    ] {
        assert!(members(body).is_err());
    }
    let complete = members(json!({"data": [admin, reader], "done": true})).unwrap();
    assert_eq!(complete.len(), 1);
    assert_eq!(complete[0].username, "sam");
    assert_eq!(complete[0].role, SharingRole::Reader);
}

#[test]
fn incomplete_invitation_pages_are_not_an_empty_sent_list() {
    use serde_json::json;

    let device = Device::new(false);
    let mut account = started(&device);
    let owner = lock(&account.view).session.clone();
    let mut sent = |body| {
        *device.server.outgoing.borrow_mut() = crate::sign_in::tests::encoded(200, &body);
        account.sent_invitations(&owner)
    };
    assert!(sent(json!({"data": [], "done": false, "iterator": null})).is_err());
    assert!(sent(json!({"data": [], "done": false, "iterator": "again"})).is_err());
    let rows = sent(json!({"data": [], "done": true})).unwrap();
    assert!(rows.is_empty());
}

#[test]
fn a_free_or_unconfirmed_hosted_plan_cannot_prepare_an_invitation() {
    use crate::admission::Plan;

    let device = Device::new(true);
    let mut account = started(&device);
    let owner = lock(&account.view).session.clone();
    for (plan, proven) in [(Plan::Free, true), (Plan::Premium, false)] {
        let open = account.open.as_mut().unwrap();
        let mut admission = crate::admission::tests::admission(false);
        admission.plan = plan;
        open.kept.set_admission(Some(admission));
        open.is_proven = proven;
        assert_eq!(account.sharing_write(&owner, false).is_ok(), proven);
        assert!(account.sharing_write(&owner, true).is_err());
        let result = account.prepare_invite(
            owner.clone(),
            vec![device.calendar.clone()],
            "sam".into(),
            SharingRole::Reader,
        );
        assert!(matches!(
            result,
            Err(CoreError::ReadOnly | CoreError::AccessUnconfirmed)
        ));
        assert!(account.opened().unwrap().pending_invite.is_none());
    }
}

#[test]
fn an_unreadable_security_status_never_means_protection_is_off() {
    use serde_json::json;

    let device = Device::new(false);
    let mut account = started(&device);
    let owner = lock(&account.view).session.clone();
    let answer = |body| crate::sign_in::tests::encoded(200, &body);
    let before = device.server.asked.borrow().len();
    assert!(account.two_factor_status(&SessionState::SignedOut).is_err());
    assert_eq!(device.server.asked.borrow().len(), before);
    assert_eq!(account.two_factor_status(&owner), Ok(None));
    *device.server.protection.borrow_mut() = answer(json!({"enabled": false}));
    assert!(account.two_factor_status(&owner).is_err());
    *device.server.protection.borrow_mut() = answer(json!({
        "enabled": true, "methods": ["totp"], "recoveryCodesRemaining": 0,
        "enrollmentAvailable": false
    }));
    let status = account.two_factor_status(&owner).unwrap().unwrap();
    assert!(status.enabled);
    assert_eq!(status.recovery_codes_remaining, 0);
}

#[test]
fn a_rejected_factor_is_not_renewed_or_replayed() {
    use crate::sign_in::tests::encoded;
    use serde_json::json;
    let device = Device::new(false);
    let mut account = started(&device);
    let owner = lock(&account.view).session.clone();
    let server = &device.server;
    *server.protection.borrow_mut() = encoded(
        200,
        &json!({
            "secret": "EXAMPLE", "enrollmentToken": "pending"
        }),
    );
    let setup = account.start_two_factor(owner.clone()).unwrap();
    let id = setup.setup_id;
    let confirm = |account: &mut RealAccount, id| {
        account.confirm_two_factor_setup(owner.clone(), id, "123456".to_owned())
    };
    let before = server.asked.borrow().len();
    assert!(confirm(&mut account, "other".to_owned()).is_err());
    assert_eq!(server.asked.borrow().len(), before);
    *server.protection.borrow_mut() = encoded(401, &json!({"code": "mfa_invalid_code"}));
    assert!(matches!(
        confirm(&mut account, id.clone()),
        Err(CoreError::WrongTwoFactorCode)
    ));
    assert_eq!(server.asked.borrow().len(), before + 1);
    assert_eq!(lock(&account.view).session, owner);
    *server.protection.borrow_mut() = Err(crate::transport::NoAnswer::Unanswered);
    assert!(matches!(
        confirm(&mut account, id.clone()),
        Ok(TwoFactorChange::Unconfirmed)
    ));
    assert!(confirm(&mut account, id).is_err());
    assert_eq!(server.asked.borrow().len(), before + 2);
    let reset = || {
        account.change_two_factor(
            owner.clone(),
            TwoFactorMethod::AuthenticatorCode,
            "123456".to_owned(),
            false,
        )
    };
    *server.protection.borrow_mut() = encoded(200, &json!({"recoveryCodes": []}));
    assert!(matches!(reset(), Ok(TwoFactorChange::Unconfirmed)));
    assert_eq!(server.asked.borrow().len(), before + 4);
}

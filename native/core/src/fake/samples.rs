//! What the made-up accounts begin with.

use std::collections::BTreeMap;
use std::time::SystemTime;

use jiff::civil::Date;

use super::contacts::FakeContact;
use super::events::{move_span, occurrence_id, FakeEvent};
use super::tasks::FakeTask;
use super::waiting::Change;
use super::{Content, FakeAccount, Item};
use crate::contact::rows::numbered;
use crate::days::*;
use crate::types::*;
use crate::Result;

const ZONE: &str = "Europe/Berlin";
const PHOTO: &[u8] = include_bytes!("photo.jpg");

impl FakeAccount {
    pub(super) fn fill(&mut self) -> Result<()> {
        self.calendars = [
            ("personal", "Personal", "#10B981", true),
            ("work", "Work", "#3B82F6", true),
            ("family", "Familie", "#F59E0B", true),
            ("holidays", "Team holidays", "#8B5CF6", false),
        ]
        .map(|(id, name, color, can_write)| Calendar {
            provider: None,
            id: id.to_owned(),
            name: name.to_owned(),
            color: color.to_owned(),
            can_write,
        })
        .to_vec();
        self.task_lists = vec![
            list("tasks", "Personal", "#10B981", true),
            list("shared-tasks", "Shared", "#8B5CF6", false),
            list("work-tasks", "Work", "#3B82F6", true),
        ];
        self.address_books = vec![
            list("contacts", "Personal", "#10B981", true),
            list("team", "Team", "#8B5CF6", false),
        ];
        self.notebooks = vec![
            list("personal-notes", "Personal Notes", "#F59E0B", true),
            list("work-notes", "Work", "#3B82F6", true),
        ];
        self.last_synced = Some(SystemTime::now());

        let mut appointments = events(self.monday()?)?;
        for calendar in self
            .calendars()?
            .iter()
            .filter(|c| c.provider.as_ref().is_some_and(|p| p.replica.is_none()))
        {
            appointments.push(sample(
                &calendar.id,
                "Studio visit",
                "",
                timed(self.today, (10, 30), (11, 0)),
                RepeatRule::Never,
            ));
        }
        for draft in appointments {
            self.add(Content::Event(FakeEvent {
                draft,
                changed: BTreeMap::new(),
            }));
        }
        for task in tasks(self.today)? {
            self.add(Content::Task(task));
        }
        for contact in contacts() {
            self.add(Content::Contact(contact));
        }
        self.add_notes()?;
        Ok(())
    }

    /// The first day of the month's grid.
    fn monday(&self) -> Result<Date> {
        let month = self.today.first_of_month();
        add_days(month, -i64::from(month.weekday().to_monday_zero_offset()))
    }

    fn add(&mut self, content: Content) {
        let (id, revision) = (self.number(), 1);
        self.items.insert(id, Item { revision, content });
    }

    fn titled(&self, title: &str) -> Result<u32> {
        let mut items = self.items.iter();
        let found = items.find(|(_, item)| item.content.title() == title);
        found.map(|(id, _)| *id).ok_or(CoreError::NotFound)
    }

    /// The name of an occurrence `days` after the first Monday, and its details.
    fn occurrence(&self, title: &str, days: i64) -> Result<EventDetails> {
        let day = add_days(self.monday()?, days)?;
        self.event_details(&occurrence_id(self.titled(title)?, day))
    }

    /// An entry of each kind. They are made in the way the user would have made them, and then
    /// another client changes what is on the server.
    pub(super) fn keep_samples(&mut self) -> Result<()> {
        const ALL: EditScope = EditScope::AllOccurrences;
        let conflict = WaitingState::Conflict;
        self.is_online = false;

        // One occurrence. The series has another rule now than the user saw.
        let mut opened = self.occurrence("Stand-up", 2)?;
        opened.draft.title = "Stand-up with Zoë".to_owned();
        let one = EditScope::ThisOccurrence;
        let (id, revision) = (opened.occurrence_id, opened.revision);
        let kept = self.update_event(&id, &revision, opened.draft, one, None)?;
        self.fail_sample(&kept, conflict);
        self.edit_event("Stand-up", |draft| {
            if let RepeatRule::Every { weekdays, .. } = &mut draft.repeat {
                weekdays.pop();
            }
            Ok(())
        })?;

        // A series that the user wanted an hour later, and that takes place a day later now.
        let mut opened = self.occurrence("Planning", 22)?;
        opened.draft.title = "Planning and review".to_owned();
        if let EventSpan::Timed { start, end, .. } = &mut opened.draft.span {
            start.hour += 1;
            end.hour += 1;
        }
        let (id, revision) = (opened.occurrence_id, opened.revision);
        let kept = self.update_event(&id, &revision, opened.draft, ALL, None)?;
        self.fail_sample(&kept, conflict);
        self.edit_event("Planning", |draft| {
            draft.span = move_span(&draft.span, 1)?;
            Ok(())
        })?;

        // An event that was to be deleted.
        let opened = self.occurrence("Lisbon", 18)?;
        let kept = self.delete_event(&opened.occurrence_id, &opened.revision, ALL, None)?;
        self.fail_sample(&kept, conflict);
        self.edit_event("Lisbon", |draft| {
            draft.location = "Hotel Beira".to_owned();
            Ok(())
        })?;

        let kept = self.keep_new_event()?;
        let reason = RefusalReason::PlanLimit;
        self.fail_sample(&kept, WaitingState::Refused { reason });

        let id = self.titled("Tax return")?.to_string();
        let mut opened = self.task_details(&id)?;
        opened.draft.percent = 80;
        let kept = self.update_task(&id, &opened.revision, opened.draft, None)?;
        let reason = RefusalReason::Server;
        self.fail_sample(&kept, WaitingState::Refused { reason });

        // A contact whose rows are in another order now, with one more.
        let number = self.titled("Ada Lovelace")?;
        let id = number.to_string();
        let mut opened = self.contact_details(&id)?;
        opened.draft.phones[0].value = "+49 30 23125 199".to_owned();
        let photo = PhotoEdit::Keep;
        let kept = self.update_contact(&id, &opened.revision, opened.draft, photo, None)?;
        self.fail_sample(&kept, conflict);
        let revision = self.number();
        if let Some(Item {
            revision: before,
            content: Content::Contact(contact),
        }) = self.items.get_mut(&number)
        {
            *before = revision;
            contact.draft.phones.reverse();
            contact
                .draft
                .phones
                .insert(0, row("home", "+49 30 23125 107"));
            contact.draft = numbered(&contact.draft);
        }

        // A contact with a photo, in an address book that the user could still change then.
        self.set_writable("team", true);
        let number = self.titled("Front Desk")?;
        if let Some(Item {
            content: Content::Contact(contact),
            ..
        }) = self.items.get_mut(&number)
        {
            contact.photo = Some(PHOTO.to_vec());
        }
        let id = number.to_string();
        let mut opened = self.contact_details(&id)?;
        opened.draft.job_title = "Reception".to_owned();
        let photo = PhotoEdit::Keep;
        let kept = self.update_contact(&id, &opened.revision, opened.draft, photo, None)?;
        let reason = RefusalReason::NotWritable;
        self.fail_sample(&kept, WaitingState::Refused { reason });
        self.set_writable("team", false);

        let draft = task("tasks", "Buy flowers", None);
        self.create_task(draft, None)?;
        self.keep_unreadable();
        self.is_online = true;
        for change in &mut self.changes {
            change.was_sent = true;
        }
        Ok(())
    }

    fn set_writable(&mut self, book_id: &str, can_write: bool) {
        let mut books = self.address_books.iter_mut();
        if let Some(book) = books.find(|book| book.id == book_id) {
            book.can_write = can_write;
        }
    }

    fn fail_sample(&mut self, kept: &SaveResult, state: WaitingState) {
        if let SaveResult::Waiting { change_id } = kept {
            self.fail(change_id, state);
        }
    }

    fn edit_event(
        &mut self,
        title: &str,
        edit: impl FnOnce(&mut EventDraft) -> Result<()>,
    ) -> Result<()> {
        let id = self.titled(title)?;
        let revision = self.number();
        if let Some(Item {
            revision: before,
            content: Content::Event(event),
        }) = self.items.get_mut(&id)
        {
            *before = revision;
            edit(&mut event.draft)?;
        }
        Ok(())
    }

    /// Without a connection.
    pub(super) fn keep_new_event(&mut self) -> Result<SaveResult> {
        let span = timed(add_days(self.monday()?, 12)?, (19, 0), (22, 0));
        let draft = sample(
            "personal",
            "Dinner with the neighbours",
            "",
            span,
            RepeatRule::Never,
        );
        let was_online = std::mem::replace(&mut self.is_online, false);
        let kept = self.create_event_with_reminder(draft, None, None);
        self.is_online = was_online;
        kept
    }

    pub(super) fn keep_unreadable(&mut self) {
        let change_id = format!("change-{}", self.number());
        self.changes.push(Change {
            // No item has this number.
            item: 0,
            after: None,
            base: None,
            edited: None,
            was_sent: false,
            based_on: None,
            shown: WaitingChange {
                change_id,
                state: WaitingState::Unreadable,
                waiting_reason: None,
                stored: true,
                title: String::new(),
                content: WaitingContent::Unknown,
            },
        });
    }
}

fn list(id: &str, name: &str, color: &str, can_write: bool) -> ItemList {
    ItemList {
        id: id.to_owned(),
        name: name.to_owned(),
        color: color.to_owned(),
        can_write,
    }
}

fn events(monday: Date) -> Result<Vec<EventDraft>> {
    let every = |frequency, interval, weekdays: &[Weekday], ends| RepeatRule::Every {
        frequency,
        interval,
        weekdays: weekdays.to_vec(),
        ends,
    };
    let forever = RepeatEnd::Forever;
    let once = RepeatRule::Never;

    Ok(vec![
        sample(
            "work",
            "Stand-up",
            "",
            timed(monday, (9, 30), (9, 45)),
            every(
                RepeatFrequency::Weekly,
                1,
                &[Weekday::Monday, Weekday::Wednesday, Weekday::Friday],
                forever,
            ),
        ),
        sample(
            "work",
            "Planning",
            "Room 2",
            timed(add_days(monday, 8)?, (14, 0), (15, 30)),
            every(RepeatFrequency::Weekly, 2, &[], forever),
        ),
        sample(
            "personal",
            "Zahnarzt Müller",
            "Hauptstraße 12",
            timed(add_days(monday, 10)?, (11, 15), (12, 0)),
            once.clone(),
        ),
        sample(
            "personal",
            "日本語レッスン",
            "",
            timed(add_days(monday, 3)?, (18, 0), (19, 0)),
            every(
                RepeatFrequency::Weekly,
                1,
                &[],
                RepeatEnd::AfterCount { count: 6 },
            ),
        ),
        sample(
            "personal",
            "Late train",
            "",
            EventSpan::Timed {
                start: clock(add_days(monday, 18)?, (22, 40)),
                end: clock(add_days(monday, 19)?, (1, 10)),
                zone: Some(ZONE.to_owned()),
            },
            once.clone(),
        ),
        sample(
            "family",
            "🎂 Zoë",
            "",
            all_day(add_days(monday, 16)?, 1)?,
            every(RepeatFrequency::Yearly, 1, &[], forever),
        ),
        sample(
            "family",
            "Lisbon",
            "",
            all_day(add_days(monday, 18)?, 5)?,
            once.clone(),
        ),
        sample(
            "holidays",
            "Office closed",
            "",
            all_day(add_days(monday, 25)?, 2)?,
            once,
        ),
    ])
}

fn sample(
    calendar_id: &str,
    title: &str,
    location: &str,
    span: EventSpan,
    repeat: RepeatRule,
) -> EventDraft {
    EventDraft {
        labels: None,
        reminders: None,
        calendar_id: calendar_id.to_owned(),
        title: title.to_owned(),
        location: location.to_owned(),
        description: String::new(),
        span,
        repeat,
    }
}

fn timed(day: Date, start: (i32, i32), end: (i32, i32)) -> EventSpan {
    EventSpan::Timed {
        start: clock(day, start),
        end: clock(day, end),
        zone: Some(ZONE.to_owned()),
    }
}

fn clock(day: Date, (hour, minute): (i32, i32)) -> CivilDateTime {
    CivilDateTime {
        date: civil(day),
        hour,
        minute,
        second: 0,
    }
}

fn all_day(first: Date, days: i64) -> Result<EventSpan> {
    Ok(EventSpan::AllDay {
        first_day: civil(first),
        last_day: civil(add_days(first, days - 1)?),
    })
}

fn tasks(today: Date) -> Result<Vec<FakeTask>> {
    let on = |days: i64| -> Result<Option<TaskDate>> {
        let on = civil(add_days(today, days)?);
        Ok(Some(TaskDate::Day { on }))
    };
    let four = Some(TaskDate::Timed {
        at: clock(today, (16, 0)),
        zone: Some(ZONE.to_owned()),
    });
    let mut tax = task("tasks", "Tax return", on(-3)?);
    tax.priority = Some(TaskPriority::High);
    tax.progress = TaskProgress::InProgress;
    tax.percent = 40;
    tax.labels = vec!["Money".to_owned(), "Zuhause".to_owned()];
    tax.notes = "The papers are in the blue folder.".to_owned();
    tax.start = on(-20)?;
    let mut offer = task("work-tasks", "Send the offer", four);
    offer.priority = Some(TaskPriority::Urgent);
    let mut room = task("work-tasks", "Prepare the planning", on(3)?);
    room.priority = Some(TaskPriority::Medium);
    room.place = "Room 2".to_owned();
    let mut passport = task("tasks", "Pass verlängern", on(40)?);
    passport.priority = Some(TaskPriority::Low);
    let mut books = task("tasks", "読書リスト 📚", None);
    books.link = "https://example.org/books".to_owned();
    let mut bread = task("tasks", "Bake bread", on(-1)?);
    bread.progress = TaskProgress::Completed;
    bread.percent = 100;
    let mut bike = task("tasks", "Sell the old bike", None);
    bike.progress = TaskProgress::Cancelled;

    let one = |draft| FakeTask {
        draft,
        repeats: false,
        can_change: true,
    };
    let mut tasks: Vec<FakeTask> = [tax, offer, room, passport, books, bread, bike]
        .map(one)
        .to_vec();
    tasks.push(FakeTask {
        repeats: true,
        ..one(task("tasks", "Water the plants", on(0)?))
    });
    tasks.push(one(task("shared-tasks", "Order coffee", on(1)?)));
    tasks.push(FakeTask {
        can_change: false,
        ..one(task("tasks", "From another app", on(5)?))
    });
    Ok(tasks)
}

fn task(list_id: &str, title: &str, due: Option<TaskDate>) -> TaskDraft {
    TaskDraft {
        list_id: list_id.to_owned(),
        title: title.to_owned(),
        notes: String::new(),
        place: String::new(),
        link: String::new(),
        start: None,
        due,
        priority: None,
        progress: TaskProgress::NeedsAction,
        percent: 0,
        labels: Vec::new(),
        reminder: TaskReminder::Off,
    }
}

fn contacts() -> Vec<FakeContact> {
    let mut ada = person("contacts", "Ada", "Lovelace");
    ada.company = "Analytical Engines".to_owned();
    ada.job_title = "Mathematician".to_owned();
    ada.phones = vec![
        row("cell", "+49 30 23125 101"),
        row("work", "+49 30 23125 102"),
    ];
    ada.emails = vec![
        row("home", "ada@example.org"),
        row("work", "lovelace@example.com"),
    ];
    ada.addresses = vec![AddressRow {
        stored_row: None,
        kind: "home".to_owned(),
        po_box: String::new(),
        second_line: String::new(),
        street: "Beispielweg 1".to_owned(),
        city: "Berlin".to_owned(),
        region: String::new(),
        postal_code: "10115".to_owned(),
        country: "Germany".to_owned(),
    }];
    ada.born = Some(Birthday::Date {
        year: Some(1815),
        month: 12,
        day: 10,
    });
    ada.labels = vec!["Friends".to_owned()];
    ada.favorite = true;
    let mut zoe = person("contacts", "Zoë", "Müller");
    // A label that the user wrote in another app.
    zoe.phones = vec![row("Boat", "+49 30 23125 103")];
    zoe.born = Some(Birthday::Date {
        year: None,
        month: 2,
        day: 29,
    });
    let mut taro = person("contacts", "太郎", "山田");
    taro.shown_name = "山田 太郎".to_owned();
    taro.emails = vec![row("other", "taro@example.org")];
    let mut grace = person("contacts", "Grace", "Hopper");
    grace.prefix = "Dr.".to_owned();
    grace.shown_name = "Dr. Grace Hopper".to_owned();
    grace.born = Some(Birthday::Text {
        words: "in winter".to_owned(),
    });
    grace.notes = "Prefers letters.".to_owned();
    let mut plumber = person("contacts", "", "");
    plumber.company = "Beispiel Sanitär GmbH".to_owned();
    plumber.shown_name.clone_from(&plumber.company);
    plumber.phones = vec![row("work", "+49 30 23125 104")];
    let mut choir = person("contacts", "", "");
    choir.shown_name = "Choir".to_owned();
    choir.more.push(ContactField {
        stored_row: Some(0),
        field: "kind".into(),
        value: "group".into(),
        kind: String::new(),
    });
    let mut desk = person("team", "Front", "Desk");
    desk.phones = vec![row("main", "+49 30 23125 105")];

    let one = |draft: ContactDraft| FakeContact {
        draft: numbered(&draft),
        photo: None,
        is_group: false,
        can_change: true,
    };
    let mut contacts: Vec<FakeContact> = [zoe, taro, grace, plumber, desk].map(one).to_vec();
    contacts.push(FakeContact {
        photo: Some(PHOTO.to_vec()),
        ..one(ada)
    });
    contacts.push(FakeContact {
        is_group: true,
        ..one(choir)
    });
    contacts.push(FakeContact {
        can_change: false,
        ..one(person("contacts", "Old", "Card"))
    });
    contacts
}

fn person(book_id: &str, given: &str, family: &str) -> ContactDraft {
    ContactDraft {
        book_id: book_id.to_owned(),
        shown_name: format!("{given} {family}").trim().to_owned(),
        prefix: String::new(),
        given: given.to_owned(),
        middle: String::new(),
        family: family.to_owned(),
        suffix: String::new(),
        company: String::new(),
        departments: Vec::new(),
        job_title: String::new(),
        notes: String::new(),
        phones: Vec::new(),
        emails: Vec::new(),
        addresses: Vec::new(),
        more: Vec::new(),
        born: None,
        labels: Vec::new(),
        favorite: false,
    }
}

fn row(kind: &str, value: &str) -> ContactRow {
    ContactRow {
        stored_row: None,
        kind: kind.to_owned(),
        value: value.to_owned(),
    }
}

impl FakeAccount {
    fn add_notes(&mut self) -> Result<()> {
        let now = time_zone(ZONE)?
            .to_zoned_datetime(date_time(clock(self.today, (10, 5)))?)
            .map_err(|_| invalid("the date is out of range"))?
            .timestamp()
            .as_millisecond();
        let free = self.free_sample();
        let mut add = |book: &str, title: &str, text: &str, hours: i64| {
            let draft = NoteDraft {
                notebook_id: book.to_owned(),
                title: title.to_owned(),
                text: text.to_owned(),
            };
            self.add(Content::Note(draft, now - hours * 3_600_000));
        };
        let personal = "personal-notes";
        let work = "work-notes";
        add(personal, "Lisbon in December", TRIP, 2);
        add(
            personal,
            "Grießnockerl",
            "Zwei Eier, 80 g Grieß, 40 g Butter, Muskat.\n\nEine halbe Stunde ruhen lassen, dann 15 Minuten ziehen lassen.\n",
            26,
        );
        add(
            personal,
            "読書メモ",
            "走ることについて語るときに僕の語ること\n\n- 三章まで読んだ\n",
            24 * 9,
        );
        add(personal, "Empty page", "", 24 * 30);
        if free {
            for i in 1..=8 {
                add(personal, &format!("Travel journal {i}"), "", 24 * (30 + i));
            }
        }
        add(
            work,
            "Planning",
            "## Agenda\n\n- Offer\n- Room 2 or the big one?\n- Holidays: _office closed_ on two days\n",
            20,
        );
        add(
            work,
            "A long title that says what this note is about, so that the list and the title field have to cut it off somewhere",
            "One line only.\n",
            24 * 400,
        );
        Ok(())
    }
}

const TRIP: &str = r#"# Lisbon in December

Five days, **two of them** by the sea. Ask _Zoë_ about the ~~old~~ new tram pass.

## To pack

- [x] Passport
- [ ] Rain jacket
- [ ] Charger
  - the small one is enough

## Plan

1. Friday: late train, then the hotel
2. Saturday: Alfama on foot
3. Sunday: Sintra

> The best view is from the miradouro behind the church.

| Day | Place | Cost |
| --- | --- | ---: |
| Sat | Castle | 15 € |
| Sun | Palace | 20 € |

---

More at [example.org](https://example.org/lisbon), code for the door: `4711`.

```
23:58  Berlin
08:12  Lisbon
```
"#;

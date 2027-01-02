//! The shared core of the SilentSuite desktop apps. The interface is provisional.
//!
//! An app holds one [`CoreClient`] and draws what it returns. No call blocks: each hands its work
//! to the core's own thread and is awaited. A [`ChangeListener`] says when to read again.

mod account;
mod admission;
mod birthdays;
mod contact;
mod copy;
mod days;
mod event;
mod export;
mod fake;
mod files;
mod holidays;
mod ical;
mod import;
mod kind;
mod labels;
mod lists;
mod markdown;
mod note;
mod pins;
mod preferences;
mod queue;
#[allow(dead_code)] // A part is for ending a series, which the interface cannot ask for yet.
mod recurrence;
mod reminders;
mod report;
mod server;
mod sign_in;
mod store;
mod task;
mod transport;
mod types;
mod vcard;
mod view;
mod wipe;
mod zones;

use std::panic::{catch_unwind, AssertUnwindSafe};
use std::path::PathBuf;
use std::rc::Rc;
use std::sync::mpsc::{self, Receiver, RecvTimeoutError, Sender};
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};
use std::thread;
use std::time::{Duration, Instant};

use account::RealAccount;
pub use event::edit::switch_reminder;
use fake::FakeAccount;
use futures_channel::oneshot;
pub use holidays::{holiday_places, public_holidays, HolidayPlace};
use jiff::tz::TimeZone;
use kind::Kind;
pub use labels::label_style;
pub use lists::contact_avatar_style;
use lists::ListEdit;
pub use markdown::{note_blocks, NoteAlignment, NotePart};
use server::Hosted;
use transport::HttpClient;
pub use types::*;
use url::Url;
use view::{SharedView, View};

uniffi::setup_scaffolding!();

type Result<T> = std::result::Result<T, CoreError>;
type Job = Box<dyn FnOnce(&mut Worker) + Send>;
type Read = Box<dyn FnOnce(&View) + Send>;
type Listener = Arc<Mutex<Option<Arc<dyn ChangeListener>>>>;

const ACCOUNT_CHANGES: &[CoreChange] = &[
    CoreChange::Session,
    CoreChange::Calendars,
    CoreChange::Events,
    CoreChange::Tasks,
    CoreChange::Contacts,
    CoreChange::Notes,
    CoreChange::Sync,
];
const EVENT_CHANGES: &[CoreChange] = &[CoreChange::Events, CoreChange::Sync];
/// How long the made-up account takes for a late answer.
const LATE: Duration = Duration::from_secs(4);

/// Called on a thread of the core, never on the caller's. It may call the core. What it throws is dropped.
#[uniffi::export(rust, foreign)]
pub trait ChangeListener: Send + Sync {
    fn changed(&self, change: CoreChange);
}

/// Where the app keeps the session, in the system's protected store and never in a plain file. It is
/// one secret, whose content only the core understands. The core calls it on its own thread, where a
/// call may wait for the user.
#[uniffi::export(rust, foreign)]
pub trait SecretStore: Send + Sync {
    /// Nothing if nothing is stored. If it throws, the app starts signed out, and what is stored
    /// stays until the next sign-in replaces it.
    fn load(&self) -> std::result::Result<Option<Vec<u8>>, SecretStoreError>;

    /// Replaces what is stored. Called after a sign-in with `remember`, and each time the session is
    /// renewed, which makes the stored one useless. If it throws, the session goes on until the app
    /// ends, and the user has to sign in at the next start.
    fn save(&self, secret: Vec<u8>) -> std::result::Result<(), SecretStoreError>;

    /// Called when the user signs out, and after a sign-in without `remember`. Nothing stored is no
    /// error. If it throws at sign-out, the server is asked to end the session, which makes the
    /// stored one useless. If that fails too, or if an older session is stored that was never
    /// replaced, `sign_out` throws `SessionStillStored`.
    fn delete(&self) -> std::result::Result<(), SecretStoreError>;
}

/// Work that was started goes on when the app stops waiting for it.
#[derive(uniffi::Object)]
pub struct CoreClient {
    jobs: Sender<Job>,
    /// Reads of the real account, on a thread of their own because the core's thread can wait for
    /// the server.
    reads: Option<Sender<Read>>,
    listener: Listener,
}

/// Lives on the core's thread. Etebase objects cannot leave the thread they are used on, so the
/// account stays here and only plain values cross to the apps.
struct Worker {
    account: Account,
    changes: Sender<CoreChange>,
}

enum Account {
    Fake(Box<FakeAccount>),
    /// It tells of its changes itself.
    Real(Box<RealAccount>),
}

#[uniffi::export]
impl CoreClient {
    /// A signed-in account with made-up calendars around `today`, kept in memory only. It never
    /// uses the network.
    ///
    /// To try the other cases: signing in takes any name, the password `wrong` is refused, and the
    /// name `two-factor` needs the code `123456`. These names are such accounts on the hosted service:
    /// - `no-access`, `read-only`, `unconfirmed`
    /// - `offline`: every change waits.
    /// - `free`: local sample plan choices.
    /// - `trial`: a fixed sample with three trial days left.
    /// - `connected`: a connected calendar with two pending updates.
    /// - `kept`: there is an entry of each kind in `waiting_changes`.
    /// - `locked`: `OfflineCopy::Locked` until `sync_now`.
    /// - `full-disk`: `OfflineCopy::Failed`.
    ///
    /// Without `remember` it is `OfflineCopy::NotKept`.
    ///
    /// Three seconds after the first `take_due_reminders` two reminders are due, one for an event and
    /// one for a task.
    ///
    /// Saving an event, a task or a contact with one of these titles gives that result. Deleting
    /// always works.
    /// - `waiting for plan`: the edit stays pending because of a plan limit.
    /// - `refused`, `read only`, `plan limit`, `not stored`: refused for that reason.
    /// - `conflict`: if it is not new, the other version is there two seconds later.
    /// - `unconfirmed`: `retry_change` saves it.
    /// - `unconfirmed conflict`, `unconfirmed conflict late`: `retry_change` finds a conflict. The
    ///   second one takes four seconds for it.
    /// - `unconfirmed refused`: the first `retry_change` is refused, the second one saves it.
    /// - `unconfirmed found`: a sync finds five seconds later that it was saved.
    /// - `ended`: the session ends, and nothing is saved.
    /// - `locked`: the account becomes `OfflineCopy::Locked`, and nothing is saved.
    /// - `ended later`, `locked later`: it is saved, and three seconds later the same happens.
    /// - `locked and ended later`: `locked later`, and eight seconds after that the session ends.
    /// - `online`, in the account `offline`: a second later there is a connection, and everything
    ///   that waits gets the result of its title.
    #[uniffi::constructor]
    pub fn fake(today: CivilDate) -> Result<Arc<Self>> {
        Self::start(None, move |_| {
            FakeAccount::new(today).map(|account| Account::Fake(Box::new(account)))
        })
    }

    /// The real core. It returns before the stored session is read, with the state `Opening`. Calls
    /// that need the core's thread, such as `sign_in`, wait until then.
    ///
    /// `data_folder` is this app's own folder for data of this user on this device. Only one
    /// client may use it at a time, so the app must not run twice.
    #[uniffi::constructor]
    pub fn open(data_folder: String, secrets: Arc<dyn SecretStore>) -> Result<Arc<Self>> {
        Self::open_at(data_folder, secrets, Hosted::default())
    }

    pub async fn session_state(&self) -> Result<SessionState> {
        self.read(
            |fake| Ok(fake.session.clone()),
            |view| Ok(view.session.clone()),
        )
        .await
    }

    /// Never creates an account. With `remember` false the session is not stored and ends with the
    /// app. A sign-in that waits for a code is dropped by the next `sign_in` or `sign_out`.
    ///
    /// On the hosted service this and `confirm_two_factor` throw `NoHostedAccess` if the account
    /// may not be used, for example because its sign-up was never finished.
    ///
    /// The password is an argument, not a record field, because generated C# records print
    /// their fields.
    pub async fn sign_in(
        &self,
        server: ServerChoice,
        username: String,
        password: String,
        remember: bool,
    ) -> Result<SignInStep> {
        self.run(move |worker| {
            let account = match &mut worker.account {
                Account::Fake(account) => account,
                Account::Real(account) => {
                    return account.sign_in(&server, &username, password, remember)
                }
            };
            let step = account.sign_in(server, username, &password, remember);
            worker.tell_fake_changes();
            step
        })
        .await
    }

    /// Only after the user explicitly chooses to register on their own server.
    /// Servers requiring an installation grant must use their own web page.
    pub async fn create_account(
        &self,
        url: String,
        email: String,
        password: String,
        remember: bool,
    ) -> Result<Registration> {
        self.run(move |worker| match &mut worker.account {
            Account::Real(account) => account.create_account(url, &email, &password, remember),
            Account::Fake(_) => Err(CoreError::Unsupported {
                detail: "registration requires a real server".to_owned(),
            }),
        })
        .await
    }

    /// After a wrong code the sign-in still waits, so the user can try again.
    pub async fn confirm_two_factor(&self, method: TwoFactorMethod, code: String) -> Result<()> {
        self.run(move |worker| {
            match &mut worker.account {
                Account::Fake(account) => account.confirm_two_factor(method, &code)?,
                Account::Real(account) => return account.confirm_two_factor(method, &code),
            }
            worker.tell_fake_changes();
            Ok(())
        })
        .await
    }

    /// Removes the account's data from this device. Fails with `WaitingChanges` while there are
    /// changes the server has not confirmed, unless `discard_waiting_changes` is true.
    pub async fn sign_out(&self, discard_waiting_changes: bool) -> Result<()> {
        self.run(move |worker| {
            match &mut worker.account {
                Account::Fake(account) => account.sign_out(discard_waiting_changes)?,
                Account::Real(account) => return account.sign_out(discard_waiting_changes),
            }
            worker.tell_fake_changes();
            Ok(())
        })
        .await
    }

    pub async fn calendars(&self) -> Result<Vec<Calendar>> {
        self.read(|fake| fake.calendars(), |view| view.calendars())
            .await
    }

    /// What takes place on `day_count` days from `first_day` on, seen in `display_zone` (see
    /// `device_zone`). One entry for each day, also for an empty one. This one call serves the
    /// month grid (42 days), the week and the agenda.
    pub async fn days(
        &self,
        first_day: CivilDate,
        day_count: i32,
        display_zone: String,
    ) -> Result<Vec<DayEvents>> {
        let zone = display_zone.clone();
        self.read(
            move |fake| fake.days(first_day, day_count, &zone),
            move |view| view.days(first_day, day_count, &display_zone),
        )
        .await
    }

    /// One result per matching event in start order. Filter by the calendars shown on this device.
    pub async fn search_events(
        &self,
        search: String,
        today: CivilDate,
        display_zone: String,
    ) -> Result<Vec<Occurrence>> {
        self.read(
            {
                let (search, display_zone) = (search.clone(), display_zone.clone());
                move |fake| fake.search_events(&search, today, &display_zone)
            },
            move |view| view.search_events(&search, today, &display_zone),
        )
        .await
    }

    /// For the editor. The draft has the dates of this occurrence, not of the first one.
    pub async fn event_details(&self, occurrence_id: String) -> Result<EventDetails> {
        let id = occurrence_id.clone();
        self.read(
            move |fake| fake.event_details(&id),
            move |view| view.event_details(&occurrence_id, &TimeZone::system()),
        )
        .await
    }

    /// `replaces` is for saving a kept draft: the entry of `waiting_changes` it came from. That entry
    /// goes together with the `Saved` or `Waiting` of this call and stays after any other answer.
    /// `NotFound` if there is no such entry, and `InvalidInput` for one that is still `Waiting`; then
    /// nothing is saved. All calls that change something take it like this.
    ///
    /// If the entry is about a whole event that still exists and can be changed, the answer is
    /// `Conflict`. Read `waiting_changes` again. The same if the server turns out to have saved the
    /// entry; then it is gone, and the event is shown. While it is not known whether the server has
    /// it, the answer is `ServerUnreachable`; nothing is saved and the entry stays. `create_task` and
    /// `create_contact` do the same.
    pub async fn create_event(
        &self,
        draft: EventDraft,
        replaces: Option<String>,
    ) -> Result<SaveResult> {
        self.create_event_with_reminder(draft, replaces, None).await
    }

    /// Minutes before the start, from 0 to 525600. For all-day events, -1439 through
    /// -1 mean minutes after midnight. Pass the editor's final choice, including
    /// `None` for no alarm. When retrying a kept draft with alarms, pass `None`
    /// to keep them. A new offset cannot overwrite existing alarms.
    pub async fn create_event_with_reminder(
        &self,
        draft: EventDraft,
        replaces: Option<String>,
        minutes: Option<i32>,
    ) -> Result<SaveResult> {
        self.save(move |account| match account {
            Account::Fake(account) => {
                account.create_event_with_reminder(draft, replaces.as_deref(), minutes)
            }
            Account::Real(account) => {
                account.create_event_with_reminder(&draft, replaces.as_deref(), minutes)
            }
        })
        .await
    }

    /// Move the entire event or series to another calendar on this server.
    /// This needs a connection, no pending edits and the revision originally opened.
    pub async fn move_event(
        &self,
        occurrence_id: String,
        revision: String,
        draft: EventDraft,
    ) -> Result<MoveResult> {
        self.save(move |account| match account {
            Account::Fake(account) => account.move_event(&occurrence_id, &revision, draft),
            Account::Real(account) => account.move_event(&occurrence_id, &revision, draft),
        })
        .await
    }

    /// Saves the draft over the revision the editor read. What the user did not change stays as it
    /// is stored.
    ///
    /// With `AllOccurrences`, a move within the week can change one named weekday without
    /// shifting its neighbours. Moving a single monthly date or numbered weekday within
    /// its month follows that position in later months, including excluded dates.
    /// A collision, a change in order or an unsupported pattern
    /// returns `RepeatDaysFixed`. A whole-week move shifts every slot. Individual overrides
    /// keep their own time and text.
    ///
    /// With `ThisOccurrence`, the repeat rule cannot change, and the occurrence becomes an event of
    /// its own. With `replaces` as well, the rule in the draft is ignored. `Unsupported` for one
    /// occurrence of an event with guests, and for moving an event to another calendar.
    /// Events with RDATE but no RRULE return `Unsupported` in both scopes because only their first
    /// date is shown. With both RDATE and RRULE, changing the repeat rule returns `Unsupported`
    /// to protect the extra dates.
    pub async fn update_event(
        &self,
        occurrence_id: String,
        revision: String,
        draft: EventDraft,
        scope: EditScope,
        replaces: Option<String>,
    ) -> Result<SaveResult> {
        let id = occurrence_id;
        self.save(move |account| match account {
            Account::Fake(account) => {
                account.update_event(&id, &revision, draft, scope, replaces.as_deref())
            }
            Account::Real(account) => {
                account.update_event(&id, &revision, &draft, scope, replaces.as_deref())
            }
        })
        .await
    }

    /// Events with RDATE but no RRULE return `Unsupported` in both scopes.
    pub async fn delete_event(
        &self,
        occurrence_id: String,
        revision: String,
        scope: EditScope,
        replaces: Option<String>,
    ) -> Result<SaveResult> {
        let id = occurrence_id;
        self.save(move |account| match account {
            Account::Fake(account) => {
                account.delete_event(&id, &revision, scope, replaces.as_deref())
            }
            Account::Real(account) => {
                account.delete_event(&id, &revision, scope, replaces.as_deref())
            }
        })
        .await
    }

    /// None means this server has not confirmed support for calendar connections.
    pub async fn calendar_connections(&self) -> Result<Option<CalendarConnections>> {
        self.save(|account| match account {
            Account::Real(account) => {
                account.discover_replicas();
                account.calendar_connections()
            }
            Account::Fake(account) => account.calendar_connections(),
        })
        .await
    }

    /// Discard the reviewed proposal in the private mirror. Never edit the provider event.
    pub async fn keep_replica(
        &self,
        session: SessionState,
        review_id: String,
    ) -> Result<ListStatus> {
        self.save(move |account| match account {
            Account::Real(a) => a.resolve_replica(&session, &review_id, false),
            Account::Fake(a) => a.resolve_replica(&session, &review_id, false),
        })
        .await
    }

    /// Queue the reviewed differences in the private mirror, retiring the old proposal atomically.
    pub async fn apply_replica(
        &self,
        session: SessionState,
        review_id: String,
    ) -> Result<ListStatus> {
        self.save(move |account| match account {
            Account::Real(a) => a.resolve_replica(&session, &review_id, true),
            Account::Fake(a) => a.resolve_replica(&session, &review_id, true),
        })
        .await
    }

    pub async fn check_server(&self) -> Result<bool> {
        self.save(|account| match account {
            Account::Real(account) => account.check_server(),
            Account::Fake(account) => account.check_server(),
        })
        .await
    }

    /// Local display only. Refresh on Session, Sync, foreground and the returned deadline.
    pub async fn trial_countdown(&self, session: SessionState) -> Result<Option<TrialCountdown>> {
        let owner = session.clone();
        self.read(
            move |fake| Ok(fake.trial_countdown().filter(|_| fake.session == owner)),
            move |view| Ok(view.trial_countdown().filter(|_| view.session == session)),
        )
        .await
    }

    /// Display only. An absent notice never implies a change in permissions.
    pub async fn ended_notice(&self, session: SessionState) -> Result<Option<EndedNotice>> {
        if !matches!(
            session,
            SessionState::SignedIn {
                hosted: true,
                access: AccountAccess::ReadOnly,
                ..
            }
        ) {
            return Ok(None);
        }
        let owner = session.clone();
        self.read(
            move |fake| Ok(fake.ended_notice().filter(|_| fake.session == owner)),
            move |view| {
                Ok(view
                    .ended
                    .filter(|_| !view.is_locked && view.session == session))
            },
        )
        .await
    }

    /// Only a complete, fresh calendar and membership listing can establish On or Off.
    /// On any error the setting remains unknown and its switch must stay disabled.
    pub async fn birthdays(&self, session: SessionState) -> Result<bool> {
        self.save(move |account| match account {
            Account::Real(account) => account.birthday_status(&session),
            Account::Fake(_) => Err(CoreError::AccessUnconfirmed),
        })
        .await
    }

    /// One confirmed batch at a time. After Enable returns More, continue with
    /// Refresh, which never creates a calendar. Never repeat an uncertain write.
    pub async fn set_birthdays(
        &self,
        session: SessionState,
        action: BirthdayAction,
    ) -> Result<BirthdayProgress> {
        self.save(move |account| match account {
            Account::Real(a) => a.set_birthdays(&session, action),
            Account::Fake(_) => Err(CoreError::AccessUnconfirmed),
        })
        .await
    }

    /// None means this server did not confirm support for two-factor settings.
    pub async fn two_factor_status(
        &self,
        session: SessionState,
    ) -> Result<Option<TwoFactorStatus>> {
        self.save(move |account| match account {
            Account::Real(a) => a.two_factor_status(&session),
            Account::Fake(a) => a.two_factor_status(&session),
        })
        .await
    }

    pub async fn start_two_factor(&self, session: SessionState) -> Result<TwoFactorSetup> {
        self.save(move |account| match account {
            Account::Real(a) => a.start_two_factor(session),
            Account::Fake(_) => Err(event::edit::unsupported(
                "two-factor setup requires a server",
            )),
        })
        .await
    }

    pub async fn confirm_two_factor_setup(
        &self,
        session: SessionState,
        setup_id: String,
        code: String,
    ) -> Result<TwoFactorChange> {
        self.save(move |account| match account {
            Account::Real(a) => a.confirm_two_factor_setup(session, setup_id, code),
            Account::Fake(_) => Err(event::edit::unsupported(
                "two-factor setup requires a server",
            )),
        })
        .await
    }

    pub async fn renew_recovery_codes(
        &self,
        session: SessionState,
        method: TwoFactorMethod,
        code: String,
    ) -> Result<TwoFactorChange> {
        self.save(move |account| match account {
            Account::Real(a) => a.change_two_factor(session, method, code, false),
            Account::Fake(_) => Err(event::edit::unsupported(
                "two-factor setup requires a server",
            )),
        })
        .await
    }

    pub async fn turn_off_two_factor(
        &self,
        session: SessionState,
        method: TwoFactorMethod,
        code: String,
    ) -> Result<TwoFactorChange> {
        self.save(move |account| match account {
            Account::Real(a) => a.change_two_factor(session, method, code, true),
            Account::Fake(_) => Err(event::edit::unsupported(
                "two-factor setup requires a server",
            )),
        })
        .await
    }

    pub async fn cancel_two_factor_setup(&self, setup_id: String) -> Result<()> {
        self.save(move |account| {
            if let Account::Real(a) = account {
                a.cancel_two_factor_setup(&setup_id);
            }
            Ok(())
        })
        .await
    }

    pub async fn account_details(&self) -> Result<DesktopAccount> {
        self.save(|account| match account {
            Account::Real(account) => account.account_details(),
            Account::Fake(account) => {
                account.device()?;
                Ok(DesktopAccount {
                    fingerprint: None,
                    plan: account.free_sample().then(|| "free".to_owned()),
                    storage_percent: account.free_sample().then_some(82),
                    trial_days_left: account.trial_countdown().map(|t| t.days_left),
                })
            }
        })
        .await
    }

    /// Confirmed list choices for Settings, scoped to the displayed login.
    pub async fn free_lists(&self, session: SessionState) -> Result<FreeLists> {
        self.save(move |account| match account {
            Account::Real(account) => account.free_lists(&session),
            Account::Fake(account) => account.free_lists(&session),
        })
        .await
    }

    /// Refresh the choices once sync is idle again. Never repeat an unconfirmed change.
    pub async fn choose_free_list(
        &self,
        session: SessionState,
        revision: u64,
        id: String,
    ) -> Result<ListStatus> {
        self.save(move |account| match account {
            Account::Real(account) => account.choose_free_list(&session, revision, &id),
            Account::Fake(account) => account.choose_free_list(&session, revision, &id),
        })
        .await
    }

    /// Only the selected personal notebook participates in the ten-note choice.
    pub async fn free_notes(&self, session: SessionState) -> Result<FreeNotes> {
        self.save(move |account| match account {
            Account::Real(account) => account.free_notes(&session),
            Account::Fake(account) => account.free_notes(&session),
        })
        .await
    }

    /// Send only the reviewed choice. Reload after any response, never replay.
    pub async fn choose_free_notes(
        &self,
        session: SessionState,
        revision: u64,
        previous: Option<String>,
        ids: Vec<String>,
    ) -> Result<ListStatus> {
        self.save(move |account| match account {
            Account::Real(account) => account.choose_free_notes(&session, revision, previous, ids),
            Account::Fake(account) => account.choose_free_notes(&session, revision, previous, ids),
        })
        .await
    }

    pub async fn time_zones(&self) -> Result<Vec<String>> {
        let mut names: Vec<_> = jiff::tz::db()
            .available()
            .map(|name| name.to_string())
            .filter(|name| !matches!(name.as_str(), "localtime" | "posixrules"))
            .collect();
        names.sort();
        Ok(names)
    }

    /// Keep a local copy of synced records for this remembered account. Turning
    /// it off preserves unsent changes and how far reminders have been checked.
    pub async fn set_offline_copy(&self, keep: bool) -> Result<()> {
        self.save(move |account| match account {
            Account::Fake(account) => account.set_offline_copy(keep),
            Account::Real(account) => account.set_offline_copy(keep),
        })
        .await
    }

    /// Refresh once when opening a label editor. Typing only reads local data.
    pub async fn refresh_label_suggestions(&self) -> Result<()> {
        self.save(|account| match account {
            Account::Fake(_) => Ok(()),
            Account::Real(account) => account.refresh_label_suggestions(),
        })
        .await
    }

    /// The same suggestions across events, tasks and contacts. Exclude chosen
    /// labels before limiting this list to eight.
    pub async fn label_suggestions(
        &self,
        text: String,
        chosen: Vec<String>,
    ) -> Result<Vec<String>> {
        self.read(
            {
                let (text, chosen) = (text.clone(), chosen.clone());
                move |fake| fake.label_suggestions(&text, &chosen)
            },
            move |view| view.label_suggestions(&text, &chosen),
        )
        .await
    }

    pub async fn settings(&self) -> Result<DesktopSettings> {
        self.save(|account| match account {
            Account::Fake(account) => account.settings(),
            Account::Real(account) => account.settings(),
        })
        .await
    }

    pub async fn change_setting(&self, key: String, value: String) -> Result<DesktopSettings> {
        self.save(move |account| match account {
            Account::Fake(account) => account.change_setting(&key, value),
            Account::Real(account) => account.change_setting(&key, value),
        })
        .await
    }

    pub async fn send_settings(&self) -> Result<ListStatus> {
        self.save(|account| match account {
            Account::Fake(account) => account.send_settings(),
            Account::Real(account) => account.send_settings(),
        })
        .await
    }

    /// Local to this account and device. An unremembered session keeps choices in memory.
    pub async fn device_value(&self, name: String) -> Result<Option<String>> {
        // The lists of an app wait for some of them, and the other thread can wait for the server.
        let wanted = name.clone();
        let known = self.read(|_| Ok(None), move |view| Ok(view.device_value(&wanted)));
        if let Some(value) = known.await? {
            return Ok(value);
        }
        self.save(move |account| match account {
            Account::Fake(account) => Ok(account.device()?.get(&name).cloned()),
            Account::Real(account) => account.device_value(&name),
        })
        .await
    }

    pub async fn set_device_value(&self, name: String, value: Option<String>) -> Result<()> {
        if name.is_empty()
            || name.starts_with("core.")
            || name.len() > 128
            || value.as_ref().is_some_and(|v| v.len() > 65536)
        {
            return Err(days::invalid("invalid device preference"));
        }
        self.save(move |account| match account {
            Account::Fake(account) => {
                set_choice(account.device()?, name, value);
                Ok(())
            }
            Account::Real(account) => account.set_device_value(name, value),
        })
        .await
    }

    /// One ICS or VCF, or Markdown files by notebook. None selects all lists of
    /// this kind. Notes need a connection. Resolve waiting changes before export.
    pub async fn export_data(&self, kind: ListKind, list_id: Option<String>) -> Result<ExportData> {
        self.save(move |account| match account {
            Account::Fake(account) => account.export_data(kind, list_id.as_deref()),
            Account::Real(account) => account.export_data(kind, list_id.as_deref()),
        })
        .await
    }

    /// Only after the first complete sync of an empty, remembered account.
    pub async fn first_import(&self) -> Result<bool> {
        self.save(|account| match account {
            Account::Real(account) => account.first_import(),
            Account::Fake(account) => Ok(account.first_import()),
        })
        .await
    }

    /// Writable calendar, task list and address book IDs for file imports.
    pub async fn import_destinations(&self) -> Result<Vec<String>> {
        self.save(|account| match account {
            Account::Real(account) => account.import_destinations(),
            Account::Fake(account) => Ok(account.import_destinations()),
        })
        .await
    }

    pub async fn preview_import(
        &self,
        kind: ListKind,
        list_id: String,
        files: Vec<ImportFile>,
        restore: bool,
    ) -> Result<ImportPreview> {
        self.save(move |account| match account {
            Account::Real(account) => account.preview_import(kind, list_id, files, restore),
            Account::Fake(_) => Err(CoreError::Unsupported {
                detail: "import needs a sync server".to_owned(),
            }),
        })
        .await
    }

    pub async fn import_step(
        &self,
        id: String,
        choice: Option<DuplicateChoice>,
    ) -> Result<ImportProgress> {
        self.save(move |account| match account {
            Account::Real(account) => account.import_step(&id, choice),
            Account::Fake(_) => Err(CoreError::NotFound),
        })
        .await
    }

    pub async fn cancel_import(&self, id: String) -> Result<()> {
        self.save(move |account| match account {
            Account::Real(account) => account.cancel_import(&id),
            Account::Fake(_) => Ok(()),
        })
        .await
    }

    /// The local inventory. Read sent invitations once, then members for each
    /// administered list separately so individual failures remain visible.
    pub async fn sharing_lists(&self, session: SessionState) -> Result<Vec<SharingList>> {
        self.save(move |account| match account {
            Account::Real(account) => account.sharing_lists(&session),
            Account::Fake(account) => account.sharing_lists(&session),
        })
        .await
    }

    pub async fn sharing_members(
        &self,
        session: SessionState,
        list_id: String,
    ) -> Result<Vec<SharingMember>> {
        self.save(move |account| match account {
            Account::Real(account) => account.sharing_members(&session, &list_id),
            Account::Fake(account) => account.sharing_members(&session, &list_id),
        })
        .await
    }

    pub async fn sent_invitations(&self, session: SessionState) -> Result<Vec<SentInvitation>> {
        self.save(move |account| match account {
            Account::Real(account) => account.sent_invitations(&session),
            Account::Fake(account) => account.sent_invitations(&session),
        })
        .await
    }

    pub async fn received_invitations(
        &self,
        session: SessionState,
    ) -> Result<Vec<ReceivedInvitation>> {
        self.save(move |account| match account {
            Account::Real(a) => a.received_invitations(session),
            Account::Fake(_) => Ok(Vec::new()),
        })
        .await
    }

    /// The check is valid once, for the current snapshot and signed-in recipient.
    pub async fn answer_invitation(
        &self,
        session: SessionState,
        check_id: String,
        accept: bool,
    ) -> Result<ListStatus> {
        self.save(move |account| match account {
            Account::Real(a) => a.answer_invitation(session, check_id, accept),
            Account::Fake(_) => Err(event::edit::unsupported("sharing requires a server")),
        })
        .await
    }

    pub async fn cancel_invitation(
        &self,
        session: SessionState,
        sent: SentInvitation,
    ) -> Result<ListStatus> {
        self.save(move |account| match account {
            Account::Real(a) => a.cancel_invitation(session, sent),
            Account::Fake(_) => Err(event::edit::unsupported("sharing requires a server")),
        })
        .await
    }

    /// A missing new role removes the reviewed member.
    pub async fn change_member(
        &self,
        session: SessionState,
        list_id: String,
        member: SharingMember,
        new_role: Option<SharingRole>,
    ) -> Result<ListStatus> {
        self.save(move |account| match account {
            Account::Real(a) => a.change_member(session, list_id, member, new_role),
            Account::Fake(_) => Err(event::edit::unsupported("sharing requires a server")),
        })
        .await
    }

    pub async fn leave_list(&self, session: SessionState, list: SharingList) -> Result<ListStatus> {
        self.save(move |account| match account {
            Account::Real(a) => a.leave_list(session, list),
            Account::Fake(_) => Err(event::edit::unsupported("sharing requires a server")),
        })
        .await
    }

    /// Replaces any prior confirmation. Editing the form requires a fresh check.
    pub async fn prepare_invite(
        &self,
        session: SessionState,
        list_ids: Vec<String>,
        username: String,
        role: SharingRole,
    ) -> Result<InviteCheck> {
        self.save(move |account| match account {
            Account::Real(a) => a.prepare_invite(session, list_ids, username, role),
            Account::Fake(_) => Err(event::edit::unsupported("sharing requires a server")),
        })
        .await
    }

    pub async fn discard_invite(&self, check_id: String) -> Result<()> {
        self.save(move |account| {
            if let Account::Real(a) = account {
                a.discard_invite(&check_id);
            }
            Ok(())
        })
        .await
    }

    /// The one-use check already binds the recipient, role and complete set of lists.
    pub async fn send_invite(
        &self,
        session: SessionState,
        check_id: String,
    ) -> Result<Vec<ListOutcome>> {
        self.save(move |account| match account {
            Account::Real(a) => a.send_invite(session, check_id),
            Account::Fake(_) => Err(event::edit::unsupported("sharing requires a server")),
        })
        .await
    }

    pub async fn list_controls(&self, id: String) -> Result<ListControls> {
        self.save(move |account| match account {
            Account::Fake(account) => account.list_controls(&id),
            Account::Real(account) => account.list_controls(&id),
        })
        .await
    }

    /// On opening Notes with no notebooks, check the server before creating one.
    /// On an unconfirmed outcome, sync and wait for an explicit retry.
    pub async fn ensure_first_notebook(
        &self,
        session: SessionState,
        name: String,
    ) -> Result<ListOutcome> {
        self.edit_list(ListEdit::FirstNotebook(session, name.trim().to_owned()))
            .await
    }

    pub async fn create_list(
        &self,
        kind: ListKind,
        name: String,
        color: String,
    ) -> Result<ListOutcome> {
        self.edit_list(ListEdit::Create(kind, name.trim().to_owned(), color))
            .await
    }

    pub async fn change_list(
        &self,
        id: String,
        revision: String,
        name: Option<String>,
        color: Option<String>,
    ) -> Result<ListOutcome> {
        let name = name.map(|value| value.trim().to_owned());
        self.edit_list(ListEdit::Change(id, revision, name, color))
            .await
    }

    pub async fn delete_list(&self, id: String, revision: String) -> Result<ListOutcome> {
        self.edit_list(ListEdit::Delete(id, revision)).await
    }

    /// Confirm the count and revision from list_controls before the first call.
    /// Stop after any error or missing next_revision. Never retry an unknown result.
    pub async fn clear_list(&self, id: String, revision: String) -> Result<ClearBatch> {
        self.save(move |account| match account {
            Account::Real(account) => account.clear_list(&id, &revision),
            Account::Fake(_) => Err(CoreError::Unsupported {
                detail: "clearing a list needs a sync server".to_owned(),
            }),
        })
        .await
    }

    pub async fn notebooks(&self) -> Result<Vec<ItemList>> {
        self.read(
            |fake| fake.notebooks(),
            |view| view.lists(Kind::Note, "Notes"),
        )
        .await
    }

    /// Most recently edited first. Pass the visible notebook IDs, or none for an empty list.
    pub async fn notes(&self, search: String, notebook_ids: Vec<String>) -> Result<Vec<NoteEntry>> {
        let query = lists::folded(search.trim());
        let ids = notebook_ids.clone();
        let text = query.clone();
        self.read(
            move |fake| fake.notes(&text, &ids),
            move |view| view.notes(&query, &notebook_ids),
        )
        .await
    }

    pub async fn note_links(&self, session: SessionState) -> Result<Vec<NoteContactLink>> {
        self.save(move |account| match account {
            Account::Real(a) => a.note_links(&session),
            Account::Fake(_) => Err(CoreError::AccessUnconfirmed),
        })
        .await
    }

    pub async fn set_note_link(
        &self,
        session: SessionState,
        link: NoteContactLink,
        active: bool,
    ) -> Result<ListStatus> {
        self.save(move |account| match account {
            Account::Real(a) => a.set_note_link(&session, link, active),
            Account::Fake(_) => Err(CoreError::AccessUnconfirmed),
        })
        .await
    }

    pub async fn note_details(&self, note_id: String) -> Result<NoteDetails> {
        let id = note_id.clone();
        self.read(
            move |fake| fake.note_details(&id),
            move |view| view.note_details(&note_id),
        )
        .await
    }

    /// Finish saving the editor first. Move only the exact saved revision.
    pub async fn move_note(
        &self,
        note_id: String,
        revision: String,
        notebook_id: String,
    ) -> Result<NoteMoveResult> {
        self.save(move |account| {
            let outcome = match account {
                Account::Fake(a) => a.move_note(&note_id, &revision, &notebook_id),
                Account::Real(a) => a.move_note(&note_id, &revision, &notebook_id),
            }?;
            let links_confirmed = match (account, &outcome) {
                (Account::Real(a), MoveResult::Saved { item_id }) => {
                    contained(|| a.remap_note_links(&note_id, item_id)) == Some(Ok(true))
                }
                (_, MoveResult::RemovalPending { .. } | MoveResult::CheckBoth { .. }) => false,
                _ => true,
            };
            Ok(NoteMoveResult {
                outcome,
                links_confirmed,
            })
        })
        .await
    }

    /// Provide a kept change ID only to save the draft as a separate copy.
    pub async fn create_note(
        &self,
        draft: NoteDraft,
        replaces: Option<String>,
    ) -> Result<NoteSave> {
        let draft = draft.with_title(replaces.is_some());
        self.save(move |account| match account {
            Account::Fake(account) => account.create_note(draft, replaces.as_deref()),
            Account::Real(account) => account.create_note(draft, replaces.as_deref()),
        })
        .await
    }

    pub async fn update_note(
        &self,
        note_id: String,
        revision: String,
        draft: NoteDraft,
        replaces: Option<String>,
    ) -> Result<NoteSave> {
        let id = note_id;
        let draft = draft.with_title(false);
        self.save(move |account| match account {
            Account::Fake(account) => {
                account.update_note(&id, &revision, draft, replaces.as_deref())
            }
            Account::Real(account) => {
                account.update_note(&id, &revision, draft, replaces.as_deref())
            }
        })
        .await
    }

    pub async fn delete_note(
        &self,
        note_id: String,
        revision: String,
        replaces: Option<String>,
    ) -> Result<SaveResult> {
        let id = note_id;
        self.save(move |account| match account {
            Account::Fake(account) => account.delete_note(&id, &revision, replaces.as_deref()),
            Account::Real(account) => account.delete_note(&id, &revision, replaces.as_deref()),
        })
        .await
    }

    /// By name.
    pub async fn task_lists(&self) -> Result<Vec<ItemList>> {
        self.read(
            |fake| fake.task_lists(),
            |view| view.lists(Kind::Task, "Tasks"),
        )
        .await
    }

    /// By group, then by due date and priority. `today` and `display_zone` decide which group a task
    /// is in. `search` looks in titles, notes, places and labels; an empty one finds all.
    pub async fn tasks(
        &self,
        search: String,
        today: CivilDate,
        display_zone: String,
    ) -> Result<Vec<TaskEntry>> {
        self.read(
            {
                let (search, display_zone) = (search.clone(), display_zone.clone());
                move |fake| fake.tasks(&search, today, &display_zone)
            },
            move |view| view.tasks(&search, today, &display_zone),
        )
        .await
    }

    pub async fn task_details(&self, task_id: String) -> Result<TaskDetails> {
        let id = task_id.clone();
        self.read(
            move |fake| fake.task_details(&id),
            move |view| view.task_details(&task_id),
        )
        .await
    }

    pub async fn create_task(
        &self,
        draft: TaskDraft,
        replaces: Option<String>,
    ) -> Result<SaveResult> {
        self.save(move |account| match account {
            Account::Fake(account) => account.create_task(draft, replaces.as_deref()),
            Account::Real(account) => account.create_task(draft, replaces.as_deref()),
        })
        .await
    }

    /// Place one open task on the calendar. No follow-up is attached to a queued event.
    pub async fn plan_task(
        &self,
        session: SessionState,
        task_id: String,
        revision: String,
        placement: TaskPlacement,
    ) -> Result<TaskPlacementResult> {
        self.save(move |account| account.plan_task(&session, &task_id, &revision, placement))
            .await
    }

    /// Move an unlinked task, including edits, to another owned list on this server.
    pub async fn move_task(
        &self,
        task_id: String,
        revision: String,
        draft: TaskDraft,
    ) -> Result<MoveResult> {
        self.save(move |account| match account {
            Account::Fake(account) => account.move_task(&task_id, &revision, draft),
            Account::Real(account) => account.move_task(&task_id, &revision, draft),
        })
        .await
    }

    /// A date the user did not change keeps its time and zone. `Unsupported` for moving a task to
    /// another list.
    pub async fn update_task(
        &self,
        task_id: String,
        revision: String,
        draft: TaskDraft,
        replaces: Option<String>,
    ) -> Result<SaveResult> {
        let id = task_id;
        self.save(move |account| match account {
            Account::Fake(account) => {
                account.update_task(&id, &revision, draft, replaces.as_deref())
            }
            Account::Real(account) => {
                account.update_task(&id, &revision, draft, replaces.as_deref())
            }
        })
        .await
    }

    /// The box in the list. Taking it back makes the task `NeedsAction` with 0 percent.
    pub async fn set_task_done(
        &self,
        task_id: String,
        revision: String,
        done: bool,
    ) -> Result<SaveResult> {
        self.save(move |account| match account {
            Account::Fake(account) => account.set_task_done(&task_id, &revision, done),
            Account::Real(account) => account.set_task_done(&task_id, &revision, done),
        })
        .await
    }

    pub async fn delete_task(
        &self,
        task_id: String,
        revision: String,
        replaces: Option<String>,
    ) -> Result<SaveResult> {
        let id = task_id;
        self.save(move |account| match account {
            Account::Fake(account) => account.delete_task(&id, &revision, replaces.as_deref()),
            Account::Real(account) => account.delete_task(&id, &revision, replaces.as_deref()),
        })
        .await
    }

    /// By name.
    pub async fn address_books(&self) -> Result<Vec<ItemList>> {
        self.read(
            |fake| fake.address_books(),
            |view| view.lists(Kind::Contact, "Contacts"),
        )
        .await
    }

    /// By family name, then by given name. `search` looks in names, companies, phone numbers, email
    /// addresses and labels; an empty one finds all.
    pub async fn contacts(&self, search: String) -> Result<Vec<ContactEntry>> {
        let typed = search.clone();
        self.read(
            move |fake| fake.contacts(&typed),
            move |view| view.contacts(&search),
        )
        .await
    }

    pub async fn contact_details(&self, contact_id: String) -> Result<ContactDetails> {
        let id = contact_id.clone();
        self.read(
            move |fake| fake.contact_details(&id),
            move |view| view.contact_details(&contact_id),
        )
        .await
    }

    /// `None` without a photo, and for one that is only linked.
    pub async fn contact_photo(&self, contact_id: String) -> Result<Option<Vec<u8>>> {
        let id = contact_id.clone();
        self.read(
            move |fake| fake.contact_photo(&id),
            move |view| view.contact_photo(&contact_id),
        )
        .await
    }

    /// `InvalidInput` without any name and company.
    pub async fn create_contact(
        &self,
        draft: ContactDraft,
        photo: PhotoEdit,
        replaces: Option<String>,
    ) -> Result<SaveResult> {
        self.save(move |account| match account {
            Account::Fake(account) => account.create_contact(draft, photo, replaces.as_deref()),
            Account::Real(account) => account.create_contact(draft, &photo, replaces.as_deref()),
        })
        .await
    }

    /// What the draft does not show stays in the card. `Unsupported` for moving a contact to another
    /// address book.
    pub async fn update_contact(
        &self,
        contact_id: String,
        revision: String,
        draft: ContactDraft,
        photo: PhotoEdit,
        replaces: Option<String>,
    ) -> Result<SaveResult> {
        let id = contact_id;
        self.save(move |account| match account {
            Account::Fake(account) => {
                account.update_contact(&id, &revision, draft, photo, replaces.as_deref())
            }
            Account::Real(account) => {
                account.update_contact(&id, &revision, draft, &photo, replaces.as_deref())
            }
        })
        .await
    }

    pub async fn set_contact_favorite(
        &self,
        contact_id: String,
        revision: String,
        favorite: bool,
    ) -> Result<SaveResult> {
        let id = contact_id;
        self.save(move |account| match account {
            Account::Fake(account) => account.set_contact_favorite(&id, &revision, favorite),
            Account::Real(account) => account.set_contact_favorite(&id, &revision, favorite),
        })
        .await
    }

    pub async fn delete_contact(
        &self,
        contact_id: String,
        revision: String,
        replaces: Option<String>,
    ) -> Result<SaveResult> {
        let id = contact_id;
        self.save(move |account| match account {
            Account::Fake(account) => account.delete_contact(&id, &revision, replaces.as_deref()),
            Account::Real(account) => account.delete_contact(&id, &revision, replaces.as_deref()),
        })
        .await
    }

    /// The changes that the server has not confirmed or not taken, oldest first. An entry stays until
    /// nothing is left to do for it, see `WaitingChange::change_id`.
    ///
    /// Each sync sends those that wait. They are stored, see `WaitingChange::stored`, so closing the app
    /// or signing in again loses none of them. A kept draft fits the event, task or contact as it
    /// is shown now. Read again after `CoreChange::Events`, `Tasks`, `Contacts` and `Sync`
    /// because a sync may change just the reason an edit is waiting.
    pub async fn waiting_changes(&self) -> Result<Vec<WaitingChange>> {
        self.read(
            |fake| fake.waiting_changes(),
            |view| Ok(view.waiting_changes()),
        )
        .await
    }

    /// Finds out whether the server has the change and sends it, and what it is based on, if not.
    /// Without a connection the answer is `Waiting`. A conflict stays a conflict: open the current
    /// version and save with `replaces`. After any answer but `Saved` the entry stays. `InvalidInput` for
    /// one that is `Unreadable`. A refused series split requires fresh review and returns `Conflict`.
    pub async fn retry_change(&self, change_id: String) -> Result<SaveResult> {
        if self.reads.is_none() {
            let id = change_id.clone();
            let is_late = self.run(move |worker| Ok(worker.answers_late(&id)));
            if is_late.await? {
                // Not on the core's thread, which goes on meanwhile.
                let (over, wait) = oneshot::channel();
                start("core-fake-late", move || {
                    thread::sleep(LATE);
                    let _ = over.send(());
                })?;
                let _ = wait.await;
            }
        }
        self.save(move |account| match account {
            Account::Fake(account) => account.retry_change(&change_id),
            Account::Real(account) => account.retry_change(&change_id),
        })
        .await
    }

    /// Forgets one of the `waiting_changes` and its draft, once the user no longer needs them. It
    /// changes nothing on the server. `WaitingChanges` if other waiting changes are based on it; then
    /// nothing is removed. Entries based on one that had failed become a `Conflict`.
    pub async fn discard_change(&self, change_id: String) -> Result<()> {
        self.run(move |worker| {
            match &mut worker.account {
                Account::Fake(account) => account.discard_change(&change_id)?,
                Account::Real(account) => account.discard_change(&change_id)?,
            }
            worker.tell_fake_changes();
            Ok(())
        })
        .await
    }

    /// What is due now, the oldest first. Each is given once, so show them all. The core looks for the
    /// next ones after the first call in a run, and says `CoreChange::Reminders` when there are some.
    ///
    /// Call it at the start and after that change, but only while the user wants reminders. When they
    /// turn them on, call it once and drop what it gives. It gives what fell due while the app was
    /// closed or the device slept, if that is less than an hour ago or still ahead. `Locked`: nothing
    /// until the account is confirmed. After a sign-in nothing until the first sync is through. If the
    /// time cannot be stored, some can come again after the next start.
    pub async fn take_due_reminders(&self, display_zone: String) -> Result<Vec<Reminder>> {
        self.run(move |worker| match &mut worker.account {
            Account::Fake(account) => account.take_due_reminders(&display_zone),
            Account::Real(account) => account.take_due_reminders(&display_zone),
        })
        .await
    }

    pub async fn sync_status(&self) -> Result<SyncStatus> {
        self.read(|fake| Ok(fake.sync_status()), |view| Ok(view.sync.clone()))
            .await
    }

    /// Only counts and the time this device detected the end of the session.
    pub async fn kept_changes(&self, session: SessionState) -> Result<Option<KeptChanges>> {
        self.run(move |worker| match &worker.account {
            Account::Fake(account) => account.kept_changes(&session),
            Account::Real(account) => account.kept_changes(&session),
        })
        .await
    }

    /// After explicit confirmation. Does not sign out or contact the server.
    pub async fn delete_kept_changes(
        &self,
        session: SessionState,
        review: KeptChanges,
    ) -> Result<()> {
        self.run(move |worker| {
            match &mut worker.account {
                Account::Fake(account) => account.delete_kept_changes(&session, &review)?,
                Account::Real(account) => account.delete_kept_changes(&session, &review)?,
            }
            worker.tell_fake_changes();
            Ok(())
        })
        .await
    }

    /// Local, opt-in report preview. No request is sent or recorded.
    pub async fn report_details(&self, session: SessionState) -> Result<String> {
        if !matches!(session, SessionState::SignedIn { .. }) {
            return Err(CoreError::NotSignedIn);
        }
        let owner = session.clone();
        self.read(
            move |fake| {
                let sync = fake.sync_status();
                if fake.session != owner || sync.copy_state == OfflineCopy::Locked {
                    return Err(CoreError::AccessUnconfirmed);
                }
                let changes = fake.waiting_changes()?;
                let queue = changes.iter().map(|c| (c.state, c.waiting_reason));
                Ok(report::details(&sync, queue))
            },
            move |view| view.report_details(&session),
        )
        .await
    }

    /// Starts a sync and returns before it is done. The listener hears how it goes. A hosted account
    /// that cannot make changes is checked again as well, in case the user has just paid.
    pub async fn sync_now(&self) -> Result<()> {
        let jobs = self.jobs.clone();
        self.run(move |worker| {
            let account = match &mut worker.account {
                Account::Fake(account) => account,
                Account::Real(account) => return account.sync_now(),
            };
            if !account.begin_sync()? {
                return Ok(());
            }
            worker.tell_fake_changes();
            start("core-fake-sync", move || {
                thread::sleep(Duration::from_millis(300));
                let _ = jobs.send(Box::new(Worker::end_fake_sync));
            })
        })
        .await
    }

    /// Replaces the previous listener. The core keeps it until `clear_listener`.
    pub fn set_listener(&self, listener: Arc<dyn ChangeListener>) {
        *lock(&self.listener) = Some(listener);
    }

    pub fn clear_listener(&self) {
        *lock(&self.listener) = None;
    }
}

impl CoreClient {
    /// `open` with a hosted service of the tests. Not part of the interface for the apps.
    #[doc(hidden)]
    pub fn open_for_tests(
        data_folder: String,
        secrets: Arc<dyn SecretStore>,
        hosted_sync: &str,
        billing: &str,
    ) -> Result<Arc<Self>> {
        let url = |address| {
            Url::parse(address).map_err(|_| CoreError::InvalidServer {
                detail: "not a web address".to_owned(),
            })
        };
        let hosted = Hosted {
            sync: url(hosted_sync)?,
            billing: url(billing)?,
        };
        Self::open_at(data_folder, secrets, hosted)
    }

    fn open_at(
        data_folder: String,
        secrets: Arc<dyn SecretStore>,
        hosted: Hosted,
    ) -> Result<Arc<Self>> {
        let view = SharedView::default();
        lock(&view).session = SessionState::Opening;
        let shown = view.clone();
        let (reads, waiting_reads) = mpsc::channel::<Read>();
        start("core-reads", move || {
            for read in waiting_reads {
                contained(|| read(&lock(&shown)));
            }
        })?;
        Self::start(Some(reads), move |changes| {
            let http = HttpClient::new(false).map_err(|detail| CoreError::Internal { detail })?;
            let folder = PathBuf::from(data_folder);
            RealAccount::new(
                Rc::new(http),
                folder,
                hosted,
                secrets,
                view,
                changes.clone(),
            )
            .map(|account| Account::Real(Box::new(account)))
        })
    }

    /// `open` runs on the core's thread, which the account never leaves.
    fn start(
        reads: Option<Sender<Read>>,
        open: impl FnOnce(&Sender<CoreChange>) -> Result<Account> + Send + 'static,
    ) -> Result<Arc<Self>> {
        let listener = Listener::default();
        let (changes, changes_made) = mpsc::channel();
        let (jobs, waiting_jobs) = mpsc::channel::<Job>();
        let (opened, is_open) = mpsc::channel();
        let told = listener.clone();
        // Two threads: a listener may wait for an answer from the core.
        start("core-changes", move || tell(&told, &changes_made))?;
        start("core", move || match open(&changes) {
            Ok(account) => {
                let _ = opened.send(Ok(()));
                Worker { account, changes }.work(&waiting_jobs);
            }
            Err(error) => {
                let _ = opened.send(Err(error));
            }
        })?;
        is_open.recv().map_err(|_| stopped())??;
        Ok(Arc::new(Self {
            jobs,
            reads,
            listener,
        }))
    }

    async fn read<T: Send + 'static>(
        &self,
        fake: impl FnOnce(&FakeAccount) -> Result<T> + Send + 'static,
        real: impl FnOnce(&View) -> Result<T> + Send + 'static,
    ) -> Result<T> {
        let Some(reads) = &self.reads else {
            return self
                .run(move |worker| match &worker.account {
                    Account::Fake(account) => fake(account),
                    Account::Real(_) => Err(stopped()),
                })
                .await;
        };
        let (reply, answer) = oneshot::channel();
        reads
            .send(Box::new(move |view: &View| {
                let _ = reply.send(real(view));
            }))
            .map_err(|_| stopped())?;
        answer.await.map_err(|_| stopped())?
    }

    async fn run<T: Send + 'static>(
        &self,
        work: impl FnOnce(&mut Worker) -> Result<T> + Send + 'static,
    ) -> Result<T> {
        let (reply, answer) = oneshot::channel();
        self.jobs
            .send(Box::new(move |worker: &mut Worker| {
                let result = contained(|| work(worker)).unwrap_or_else(|| {
                    Err(CoreError::Internal {
                        detail: "the core failed on this call".to_owned(),
                    })
                });
                // The caller may have stopped waiting.
                let _ = reply.send(result);
            }))
            .map_err(|_| stopped())?;
        answer.await.map_err(|_| stopped())?
    }

    async fn edit_list(&self, edit: ListEdit) -> Result<ListOutcome> {
        edit.validate()?;
        self.save(move |account| match account {
            Account::Fake(account) => account.edit_list(edit),
            Account::Real(account) => account.edit_list(edit),
        })
        .await
    }

    async fn save<T: Send + 'static>(
        &self,
        change: impl FnOnce(&mut Account) -> Result<T> + Send + 'static,
    ) -> Result<T> {
        self.run(move |worker| {
            let result = change(&mut worker.account);
            worker.tell_fake_changes();
            result
        })
        .await
    }
}

fn set_choice(
    choices: &mut std::collections::BTreeMap<String, String>,
    name: String,
    value: Option<String>,
) {
    if let Some(value) = value {
        choices.insert(name, value);
    } else {
        choices.remove(&name);
    }
}

impl Worker {
    /// Does what the apps ask for, and in between what the account has to do.
    fn work(&mut self, jobs: &Receiver<Job>) {
        if let Account::Real(account) = &mut self.account {
            account.load();
        }
        loop {
            let (due, look) = match &self.account {
                Account::Fake(account) => (account.due(), None),
                Account::Real(account) => (account.due(), account.next_look()),
            };
            let job = match due.into_iter().chain(look).min() {
                None => jobs.recv().map_err(|_| RecvTimeoutError::Disconnected),
                // A job that waits already comes first, even when the time is over.
                Some(due) => jobs.recv_timeout(due.saturating_duration_since(Instant::now())),
            };
            if let Account::Real(account) = &mut self.account {
                account.look();
            }
            match job {
                Ok(job) => job(self),
                // It was only time to look for reminders.
                Err(RecvTimeoutError::Timeout) if due.is_none_or(|due| due > Instant::now()) => {}
                Err(RecvTimeoutError::Timeout) => match &mut self.account {
                    Account::Fake(account) => {
                        account.step();
                        self.tell_fake_changes();
                    }
                    Account::Real(account) => account.step(),
                },
                Err(RecvTimeoutError::Disconnected) => return,
            }
            if let Account::Real(account) = &mut self.account {
                account.remember_queue();
                account.show_state();
            }
        }
    }

    fn end_fake_sync(&mut self) {
        if let Account::Fake(account) = &mut self.account {
            account.end_sync();
        }
        self.tell_fake_changes();
    }

    fn answers_late(&self, change_id: &str) -> bool {
        matches!(&self.account, Account::Fake(account) if account.answers_late(change_id))
    }

    fn tell_fake_changes(&mut self) {
        if let Account::Fake(account) = &mut self.account {
            let changes = std::mem::take(&mut account.changed);
            self.changed(changes);
        }
    }

    fn changed(&self, changes: &[CoreChange]) {
        for change in changes {
            let _ = self.changes.send(*change);
        }
    }
}

fn start(name: &str, work: impl FnOnce() + Send + 'static) -> Result<()> {
    thread::Builder::new()
        .name(name.to_owned())
        .spawn(work)
        .map(drop)
        .map_err(|error| CoreError::Internal {
            detail: format!("cannot start a thread: {error}"),
        })
}

fn tell(listener: &Listener, changes: &Receiver<CoreChange>) {
    for change in changes {
        // The lock is not held during the call, so the listener can replace itself.
        let current = lock(listener).clone();
        if let Some(current) = current {
            // UniFFI turns an exception in the app's listener into a panic here. It must not end
            // the thread, or every later change would go unheard.
            contained(|| current.changed(change));
        }
    }
}

/// `None` after a panic. etebase-rs panics on some data that is cut short instead of returning an
/// error, and such data must not end the thread that all calls depend on. The text of a panic goes to
/// the standard error output and has only lengths and places in the code.
fn contained<T>(work: impl FnOnce() -> T) -> Option<T> {
    catch_unwind(AssertUnwindSafe(work)).ok()
}

fn stopped() -> CoreError {
    CoreError::Internal {
        detail: "the core has stopped".to_owned(),
    }
}

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(PoisonError::into_inner)
}

/// What is on this device of the preferences.
#[derive(Clone, Debug, PartialEq, uniffi::Record)]
pub struct KeptSettings {
    pub settings: DesktopSettings,
    /// The ones somebody chose, by their names in `change_setting`. The others are the web app's
    /// defaults, and an app can follow the system there.
    pub chosen: Vec<String>,
}

#[uniffi::export]
impl CoreClient {
    /// Does not ask the server, which `settings` does, and does not wait for it either.
    pub async fn kept_settings(&self) -> Result<KeptSettings> {
        self.read(|fake| fake.kept_settings(), |view| view.kept_settings())
            .await
    }
}

/// The IANA name of this device's time zone now, or `UTC` if it has none.
#[uniffi::export]
pub fn device_zone() -> String {
    let zone = reminders::device_zone_now();
    zone.iana_name().unwrap_or("UTC").to_owned()
}

#[cfg(test)]
mod test_server;
#[cfg(test)]
mod tests;

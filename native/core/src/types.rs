//! The values that cross into the apps.
//!
//! Names avoid two C# traps: a field named like its own type, and an error field named `message`.
//!
//! Those with `Serialize` are stored in waiting changes, see `queue.rs`. Their names are a part of that
//! format.

use std::time::SystemTime;

use serde::{Deserialize, Serialize};

#[derive(
    Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize, uniffi::Record,
)]
pub struct CivilDate {
    pub year: i32,
    /// 1 to 12.
    pub month: i32,
    /// 1 to 31.
    pub day: i32,
}

/// A wall clock reading. The value that holds it says in which time zone.
#[derive(
    Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize, uniffi::Record,
)]
pub struct CivilDateTime {
    pub date: CivilDate,
    pub hour: i32,
    pub minute: i32,
    pub second: i32,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, uniffi::Enum)]
pub enum EventSpan {
    /// Both days are included: a one-day event has the same first and last day.
    AllDay {
        first_day: CivilDate,
        last_day: CivilDate,
    },
    /// `start` and `end` are wall clock times in `zone`, an IANA name. Without a zone the event
    /// is at that wall clock time wherever the user is.
    Timed {
        start: CivilDateTime,
        end: CivilDateTime,
        zone: Option<String>,
    },
}

#[derive(Clone, Debug, PartialEq, Eq, uniffi::Record)]
pub struct ReplicaStatus {
    pub state: String,
    pub last_confirmed_exchange: Option<String>,
    /// Open changes reported by the mirror.
    pub proposals: Vec<ReplicaProposal>,
}

#[derive(Clone, Debug, PartialEq, Eq, uniffi::Record)]
pub struct ReplicaProposal {
    /// Single-use reference to this exact private snapshot, absent for paused or queued changes.
    pub review_id: Option<String>,
    /// True only when the exact current event and all changed fields were reviewed.
    pub can_apply: bool,
    pub title: String,
    pub action: String,
    pub state: String,
    pub paused: bool,
    pub occurrence: Option<String>,
    pub changes: Vec<ReplicaField>,
}

#[derive(Clone, Debug, PartialEq, Eq, uniffi::Record)]
pub struct ReplicaField {
    pub field: String,
    pub proposed: Option<String>,
    /// Omitted if the current component cannot be compared safely.
    pub provider: Option<ReplicaValue>,
}

#[derive(Clone, Debug, PartialEq, Eq, uniffi::Record)]
pub struct ReplicaValue {
    /// None means this property is absent in the confirmed event.
    pub value: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq, uniffi::Record)]
pub struct ProviderStatus {
    pub replica: Option<ReplicaStatus>,
    pub stale: bool,
    pub pending: u32,
}

#[derive(Clone, Debug, PartialEq, Eq, uniffi::Record)]
pub struct Calendar {
    /// Present only on a connected provider snapshot, always view-only here.
    pub provider: Option<ProviderStatus>,
    pub id: String,
    pub name: String,
    /// Always `#RRGGBB`.
    pub color: String,
    /// False for a calendar shared for reading only, and while the account cannot be changed. The
    /// core refuses the edit in any case; this is for the buttons.
    pub can_write: bool,
}

/// One appearance of an event. A repeating event has one for each time it takes place.
#[derive(Clone, Debug, PartialEq, Eq, uniffi::Record)]
pub struct Occurrence {
    /// Opaque. Stays the same while the event does.
    pub id: String,
    /// The stored version this was read from. Pass it back with an edit or a delete.
    pub revision: String,
    pub calendar_id: String,
    pub title: String,
    pub location: String,
    /// The start of the description for the agenda, up to 200 characters.
    pub notes_start: String,
    pub labels: Vec<String>,
    /// Only an explicitly chosen zone. A plain UTC instant has none.
    pub own_zone: Option<String>,
    /// Local contact ID for a matching event in a generated Birthdays calendar.
    pub birthday_of: Option<String>,
    /// Only positive-length blocks within one day, with no pending edit or guests.
    pub can_move: bool,
    /// Timed spans are in the zone the caller asked for.
    pub span: EventSpan,
    pub repeats: bool,
    /// Shows a change that the server has not confirmed.
    pub waiting: bool,
}

#[derive(Clone, Debug, PartialEq, Eq, uniffi::Record)]
pub struct DayEvents {
    pub date: CivilDate,
    /// All-day events first, then by start time. An event over several days is in each of them.
    pub occurrences: Vec<Occurrence>,
}

/// A stored row is indexed within the opened event. An alarm without a
/// minute offset can be shown, but only its originating client can edit it.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, uniffi::Record)]
pub struct ReminderRow {
    pub stored_row: Option<i32>,
    pub minutes: Option<i32>,
}

/// What the event editor shows and saves.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, uniffi::Record)]
pub struct EventDraft {
    pub calendar_id: String,
    pub title: String,
    pub location: String,
    pub description: String,
    /// In the event's own zone, not the display zone.
    pub span: EventSpan,
    pub repeat: RepeatRule,
    /// Absent in older drafts. None preserves stored labels, Some([]) clears them.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub labels: Option<Vec<String>>,
    /// None preserves every alarm. An empty list clears editable reminders.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reminders: Option<Vec<ReminderRow>>,
}

#[derive(Clone, Debug, PartialEq, Eq, uniffi::Record)]
pub struct EventDetails {
    /// Number of changed slots from here, or None when a split is unavailable.
    pub future_changes: Option<u32>,
    pub occurrence_id: String,
    pub revision: String,
    pub repeats: bool,
    pub can_write: bool,
    pub draft: EventDraft,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, uniffi::Enum)]
pub enum RepeatRule {
    Never,
    Every {
        frequency: RepeatFrequency,
        /// 1 is every day, week, month or year; 2 is every other one.
        interval: i32,
        /// Weekly rules only. Empty means the weekday of the start.
        weekdays: Vec<Weekday>,
        ends: RepeatEnd,
    },
    /// The original rule fixes the days. Only interval and end are editable.
    /// Use Every to replace it, never Pattern to create a new rule.
    Pattern {
        frequency: RepeatFrequency,
        interval: i32,
        ends: RepeatEnd,
    },
    /// The event repeats in a way the editor cannot show. Saving this value keeps the stored rule.
    Custom,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, uniffi::Enum)]
pub enum RepeatFrequency {
    Daily,
    Weekly,
    Monthly,
    Yearly,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, uniffi::Enum)]
pub enum RepeatEnd {
    Forever,
    AfterCount {
        count: i32,
    },
    /// The last day an occurrence can start on. `InvalidInput` if the series then has no occurrence.
    OnDate {
        last_day: CivilDate,
    },
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, uniffi::Enum)]
pub enum Weekday {
    Monday,
    Tuesday,
    Wednesday,
    Thursday,
    Friday,
    Saturday,
    Sunday,
}

/// ThisAndFuture starts at an unchanged occurrence after the first.
/// For the first occurrence use AllOccurrences.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, uniffi::Enum)]
pub enum EditScope {
    ThisOccurrence,
    AllOccurrences,
    ThisAndFuture,
}

#[derive(Clone, Debug, PartialEq, Eq, uniffi::Enum)]
pub enum ServerChoice {
    Hosted,
    SelfHosted { url: String },
}

#[derive(Clone, Debug, PartialEq, Eq, uniffi::Enum)]
pub enum SessionState {
    /// The stored session is being read, which can wait for the user to unlock something. The
    /// listener hears `Session` when it is over.
    Opening,
    SignedOut,
    SignedIn {
        username: String,
        server_url: String,
        hosted: bool,
        access: AccountAccess,
        /// Whether the session is still there when the app starts again. If the user asked for
        /// that and this is false, the `SecretStore` did not take it. This can change at any time,
        /// because a renewed session is stored again.
        remembered: bool,
    },
    /// The server no longer accepts this session, or the hosted service no longer admits the
    /// account; then signing in again throws `NoHostedAccess`. What is on this device can be read;
    /// sign in again to sync and to make changes.
    Ended {
        username: String,
        server_url: String,
        hosted: bool,
    },
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, uniffi::Enum)]
pub enum AccountAccess {
    ReadWrite,
    /// The account can be read but not changed, for example after a hosted trial ended.
    ReadOnly,
    /// The hosted service has not confirmed the account, and no earlier answer counts any more. No
    /// changes until then.
    Unconfirmed,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, uniffi::Enum)]
pub enum SignInStep {
    Done,
    /// Ask for a code and pass it to `confirm_two_factor`.
    TwoFactorNeeded,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, uniffi::Enum)]
pub enum TwoFactorMethod {
    AuthenticatorCode,
    RecoveryCode,
}

#[derive(Clone, Debug, uniffi::Record)]
pub struct NoteMoveResult {
    pub outcome: MoveResult,
    /// False after a successful move means the user should check contact links.
    pub links_confirmed: bool,
}

/// A move involves two lists. A partial result must not be retried as
/// another creation. Show both lists and let the next sync settle it.
#[derive(Clone, Debug, PartialEq, Eq, uniffi::Enum)]
pub enum MoveResult {
    Saved {
        item_id: String,
    },
    /// The original stays. The copy may still arrive.
    CopyPending {
        item_id: String,
    },
    /// The copy was confirmed and the guarded source deletion is queued.
    RemovalPending {
        item_id: String,
    },
    /// The copy was confirmed but removal could not be confirmed.
    CheckBoth {
        item_id: String,
    },
    Conflict,
    Refused {
        reason: RefusalReason,
    },
}

/// What became of a change. Close the editor on `Saved` and `Waiting`, and keep it open with what the
/// user typed on everything else.
#[derive(Clone, Debug, PartialEq, Eq, uniffi::Enum)]
pub enum SaveResult {
    Saved,
    /// The core keeps the change until the server has confirmed it, see
    /// `CoreClient::waiting_changes`. Do not save again: that could make a second event. The entry
    /// can be an older one that took in this change.
    Waiting {
        change_id: String,
    },
    /// It changed since the editor read it. Nothing was saved, and `waiting_changes` does not have
    /// this change. Older entries stay.
    Conflict,
    /// The change cannot be made. Nothing was saved, and `waiting_changes` does not have this change.
    /// `detail` is for a bug report.
    Refused {
        reason: RefusalReason,
        detail: String,
    },
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, uniffi::Enum)]
pub enum RefusalReason {
    /// The server answered no.
    Server,
    /// Moving this weekday would collide with another slot, change the order of the series,
    /// or require editing a pattern the editor cannot show.
    /// The user can change the repeat days instead, or move only this occurrence.
    RepeatDaysFixed,
    /// The calendar or list was made read-only, or is gone.
    NotWritable,
    /// The hosted plan does not allow it.
    PlanLimit,
    /// The change was not sent because it could not be stored on this device.
    NotStored,
}

/// Local notice for the login that just ended. The date is not a deletion deadline.
#[derive(Clone, Debug, PartialEq, Eq, uniffi::Record)]
pub struct KeptChanges {
    pub count: i32,
    pub stored_count: i32,
    pub ended_at_ms: i64,
}

/// A change the server has not confirmed, or has not taken, with what the user typed.
#[derive(Clone, Debug, PartialEq, Eq, uniffi::Record)]
pub struct WaitingChange {
    /// Stays the same while the entry exists. The entry is gone when nothing is left to do for it:
    /// saved, replaced, undone, discarded, or taken in by the entry it was based on.
    pub change_id: String,
    pub state: WaitingState,
    /// Why an ordinary pending edit could not be sent yet. It remains eligible for sync.
    pub waiting_reason: Option<RefusalReason>,
    /// False means that it is lost when the app closes. Ask before quitting only for these.
    pub stored: bool,
    /// Of what was changed or deleted. Empty while `OfflineCopy` is `Locked`.
    pub title: String,
    pub content: WaitingContent,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, uniffi::Enum)]
pub enum WaitingState {
    /// Not sent yet, or no answer came.
    Waiting,
    /// It was changed on the server meanwhile. Open the current version with the kept draft and save
    /// it with `replaces`.
    Conflict,
    /// `CoreClient::retry_change` sends it again, except for series splits.
    Refused { reason: RefusalReason },
    /// What is stored on this device cannot be read. It has no draft.
    Unreadable,
}

/// What the user typed. Without a draft it is a deletion, and without an ID something new.
#[derive(Clone, Debug, PartialEq, Eq, uniffi::Enum)]
pub enum WaitingContent {
    /// With `ThisOccurrence` the draft has the series' current repeat rule, the same as
    /// `event_details`. If that says `NotFound`, the occurrence is gone: set `Never` and save the
    /// draft as a new event.
    ///
    /// The scope is `AllOccurrences` for a new event, for one that does not repeat, and for a whole
    /// series. Then `occurrence_id` names an occurrence that exists now, and the time and rule in the
    /// draft fit it. Open the editor with both. `NotFound` means that the event is gone. Then, and if it
    /// cannot be changed any more, the draft is the series the user left, for `create_event`.
    ///
    /// `revision` is the version that both fit. Pass this one to `update_event` or `delete_event`, not
    /// the one from `event_details`, and read `waiting_changes` again after a `Conflict`. `None` if the
    /// event is new, gone, not read yet or cannot be changed; `event_details` says which.
    ///
    /// `schedule_replaced`: the user had chosen different times, reminders or repeat rule, or the
    /// draft of a new event lacks days that were deleted or changed on their own. Say so in the editor.
    ForEvent {
        occurrence_id: Option<String>,
        revision: Option<String>,
        scope: EditScope,
        draft: Option<EventDraft>,
        schedule_replaced: bool,
    },
    /// `revision` is the version that the draft fits, with what the user did not change taken from there.
    /// Pass this one to `update_task` or `delete_task`, not the one from `task_details`, and read
    /// `waiting_changes` again after a `Conflict`. `None` if the task is new, gone or not read yet;
    /// `task_details` says which.
    ForTask {
        task_id: Option<String>,
        revision: Option<String>,
        draft: Option<TaskDraft>,
    },
    /// `revision` is the version that the rows of the draft fit. Pass this one to `update_contact` or
    /// `delete_contact`, not the one from `contact_details`, and read `waiting_changes` again after a
    /// `Conflict`. `None` if the contact is new, gone or not read yet; `contact_details` says which.
    /// Rows another client has added are in the draft too; leaving one out deletes it.
    ///
    /// `photo_lost`: it can only become a new contact, and its picture cannot be saved there. Say so in
    /// the editor.
    ForContact {
        contact_id: Option<String>,
        revision: Option<String>,
        draft: Option<ContactDraft>,
        photo: PhotoEdit,
        photo_lost: bool,
    },
    /// Only waiting edits have a revision. A conflict can only be saved as a copy.
    ForNote {
        note_id: Option<String>,
        revision: Option<String>,
        draft: Option<NoteDraft>,
    },
    /// It cannot be read, or `OfflineCopy` is `Locked`.
    Unknown,
}

/// A list of tasks or an address book.
#[derive(Clone, Debug, PartialEq, Eq, uniffi::Record)]
pub struct ItemList {
    pub id: String,
    pub name: String,
    /// Always `#RRGGBB`.
    pub color: String,
    /// As `Calendar::can_write`.
    pub can_write: bool,
}

#[derive(Clone, Debug, PartialEq, Eq, uniffi::Enum)]
pub enum TaskDate {
    Day {
        on: CivilDate,
    },
    /// Without a zone it is that wall clock time wherever the user is.
    Timed {
        at: CivilDateTime,
        zone: Option<String>,
    },
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, uniffi::Enum)]
pub enum TaskPriority {
    Low,
    Medium,
    High,
    Urgent,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, uniffi::Enum)]
pub enum TaskProgress {
    NeedsAction,
    InProgress,
    Completed,
    Cancelled,
}

/// The headings of the task list, in their order.
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, uniffi::Enum)]
pub enum TaskGroup {
    Overdue,
    Today,
    /// The six days after today.
    NextDays,
    Later,
    NoDate,
    Completed,
    Cancelled,
}

/// One line of the task list. A repeating task has one line, not one for each time.
#[derive(Clone, Debug, PartialEq, Eq, uniffi::Record)]
pub struct TaskEntry {
    /// Opaque. Stays the same while the task does.
    pub id: String,
    /// See `Occurrence::revision`.
    pub revision: String,
    pub list_id: String,
    pub title: String,
    /// In the display zone, as `Occurrence::span`.
    pub due: Option<TaskDate>,
    pub priority: Option<TaskPriority>,
    pub progress: TaskProgress,
    pub group: TaskGroup,
    pub labels: Vec<String>,
    pub repeats: bool,
    /// False in a read-only list, and for a single task that cannot be changed safely.
    pub can_write: bool,
    /// See `Occurrence::waiting`.
    pub waiting: bool,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, uniffi::Enum)]
pub enum TaskReminder {
    Off,
    /// Whole minutes before the due time. Zero means at the due time.
    Before {
        minutes: i32,
    },
    /// Keep the stored alarms unchanged.
    Imported,
}

/// What the task editor shows and saves.
#[derive(Clone, Debug, PartialEq, Eq, uniffi::Record)]
pub struct TaskDraft {
    pub list_id: String,
    pub title: String,
    pub notes: String,
    pub place: String,
    pub link: String,
    pub start: Option<TaskDate>,
    pub due: Option<TaskDate>,
    pub priority: Option<TaskPriority>,
    pub progress: TaskProgress,
    /// 0 to 100. The core makes it 100 for `Completed`, and at most 99 for everything else.
    pub percent: i32,
    pub labels: Vec<String>,
    pub reminder: TaskReminder,
}

#[derive(Clone, Debug, PartialEq, Eq, uniffi::Record)]
pub struct TaskDetails {
    pub task_id: String,
    pub revision: String,
    pub can_write: bool,
    /// The rule cannot be changed. Marking the task as done ends all of it, as in the web app.
    pub repeats: bool,
    /// Another client linked this task to a parent or child. Keep them together.
    pub has_relations: bool,
    pub draft: TaskDraft,
}

#[derive(uniffi::Record)]
pub struct AvatarStyle {
    pub initials: String,
    pub background: String,
}

/// One line of the contact list.
#[derive(Clone, Debug, PartialEq, Eq, uniffi::Record)]
pub struct ContactEntry {
    /// Opaque. Stays the same while the contact does.
    pub id: String,
    /// See `Occurrence::revision`.
    pub revision: String,
    pub book_id: String,
    pub name: String,
    pub given: String,
    pub family: String,
    pub company: String,
    /// The first one, or empty. So is `phone`.
    pub email: String,
    pub phone: String,
    pub labels: Vec<String>,
    pub favorite: bool,
    /// Whether `contact_photo` has one. A photo that is only linked is never loaded and does not count.
    pub has_photo: bool,
    /// A group of contacts, which can only be shown.
    pub is_group: bool,
    /// False in a read-only address book, and for a single card that cannot be changed safely.
    pub can_write: bool,
    /// See `Occurrence::waiting`.
    pub waiting: bool,
}

/// A phone number or an email address.
#[derive(Clone, Debug, PartialEq, Eq, uniffi::Record)]
pub struct ContactRow {
    /// The place in `ContactDetails::draft` that this row came from. Keep it when the user edits the
    /// row, so that its parts that are not shown stay. `None` for a row the user added. A place that
    /// no row names is a row the user deleted.
    pub stored_row: Option<i32>,
    /// For a phone `cell`, `home`, `work`, `voice`, `fax`, `home,fax`, `work,fax`, `pager`, `text`,
    /// `video`, `textphone`, `callback`, `main`, `car`, `msg`, `bbs`, `modem`, `isdn`, `pcs` or `other`;
    /// for an email or postal address `home`, `work` or `other`. New rows take one of these. Any other
    /// value is a label from the card: show it as it is and hand it back unchanged.
    pub kind: String,
    pub value: String,
}

#[derive(Clone, Debug, PartialEq, Eq, uniffi::Record)]
pub struct AddressRow {
    /// See `ContactRow::stored_row`.
    pub stored_row: Option<i32>,
    /// See `ContactRow::kind`.
    pub kind: String,
    pub po_box: String,
    pub second_line: String,
    pub street: String,
    pub city: String,
    pub region: String,
    pub postal_code: String,
    pub country: String,
}

#[derive(Clone, Debug, PartialEq, Eq, uniffi::Enum)]
pub enum Birthday {
    Date {
        year: Option<i32>,
        month: i32,
        day: i32,
    },
    /// Some cards have a text here, which can only be shown or removed.
    Text { words: String },
}

/// A property keeps its original spelling and parameters when edited in place.
#[derive(Clone, Debug, PartialEq, Eq, uniffi::Record)]
pub struct ContactField {
    pub stored_row: Option<i32>,
    /// Stable field key shared with the web client.
    pub field: String,
    pub kind: String,
    pub value: String,
}

/// What the contact editor shows and saves.
#[derive(Clone, Debug, PartialEq, Eq, uniffi::Record)]
pub struct ContactDraft {
    pub book_id: String,
    /// The name in the list. If it is empty, the core makes it of the given and family name, or the
    /// company.
    pub shown_name: String,
    pub prefix: String,
    pub given: String,
    pub middle: String,
    pub family: String,
    pub suffix: String,
    pub company: String,
    pub departments: Vec<String>,
    pub job_title: String,
    pub notes: String,
    pub phones: Vec<ContactRow>,
    pub emails: Vec<ContactRow>,
    pub addresses: Vec<AddressRow>,
    pub more: Vec<ContactField>,
    pub born: Option<Birthday>,
    pub labels: Vec<String>,
    pub favorite: bool,
}

#[derive(Clone, Debug, PartialEq, Eq, uniffi::Record)]
pub struct OtherContactField {
    pub name: String,
    pub value: String,
}

#[derive(Clone, Debug, PartialEq, Eq, uniffi::Record)]
pub struct ContactDetails {
    pub contact_id: String,
    pub revision: String,
    pub can_write: bool,
    pub draft: ContactDraft,
    pub other_fields: Vec<OtherContactField>,
}

#[derive(Clone, Debug, PartialEq, Eq, uniffi::Enum)]
pub enum PhotoEdit {
    Keep,
    Remove,
    /// At most 749,980 bytes. Scale it down to 256 pixels first, as the web app does.
    Replace {
        jpeg: Vec<u8>,
    },
}

/// Whether the account's data and waiting changes are kept on this device, encrypted.
#[derive(Clone, Copy, Debug, PartialEq, Eq, uniffi::Enum)]
pub enum OfflineCopy {
    Kept,
    /// Synced data stays in memory. A remembered account still stores its waiting changes.
    NotKept,
    /// The data is here, but the hosted service has not confirmed the account for more than seven
    /// days. Lists are empty and details answer `ServerUnreachable`, so say that a connection is
    /// needed. `waiting_changes` keeps its entries and IDs, without title and content. Saving, retrying
    /// and discarding answer `AccessUnconfirmed`; signing out works. It stays if the session ends.
    Locked,
    /// The file cannot be written or opened. Reading goes on, and new changes are not stored. If
    /// changes may wait in the file, there is an `Unreadable` entry.
    Failed,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, uniffi::Enum)]
pub enum SyncPhase {
    Idle,
    Syncing,
    /// The server cannot be reached. Changes wait on this device.
    Offline,
    Failed,
}

#[derive(Clone, Debug, PartialEq, Eq, uniffi::Record)]
pub struct SyncStatus {
    pub phase: SyncPhase,
    pub last_synced: Option<SystemTime>,
    /// As many as `CoreClient::waiting_changes` returns.
    pub waiting_changes: i32,
    pub copy_state: OfflineCopy,
}

/// Something to read again. It carries no data, and the order of two of them means nothing.
#[derive(Clone, Copy, Debug, PartialEq, Eq, uniffi::Enum)]
pub enum CoreChange {
    Session,
    Calendars,
    Events,
    /// The lists of tasks and what is in them.
    Tasks,
    /// The address books and what is in them.
    Contacts,
    Sync,
    /// Something is due, see `take_due_reminders`.
    Reminders,
    Notes,
}

/// To be shown now.
#[derive(Clone, Debug, PartialEq, Eq, uniffi::Record)]
pub struct Reminder {
    /// Names the notification. The same reminder has the same one if it is given again.
    pub id: String,
    pub title: String,
    /// When the event starts or the task is due. Nothing if there is no such time.
    pub when: Option<TaskDate>,
    pub target: ReminderTarget,
}

/// What a click opens.
#[derive(Clone, Debug, PartialEq, Eq, uniffi::Enum)]
pub enum ReminderTarget {
    ForEvent { occurrence_id: String },
    ForTask { task_id: String },
}

/// A call that throws changed nothing. `detail` is for a bug report, in English, and never holds
/// what the user typed; the apps show their own text for each case.
#[derive(Clone, Debug, PartialEq, Eq, uniffi::Error)]
pub enum CoreError {
    NotSignedIn,
    /// See `SessionState::Ended`.
    SessionEnded,
    WrongCredentials,
    WrongTwoFactorCode,
    /// There is no sign-in waiting for a code, or it waited too long. Start again with `sign_in`.
    NoSignInWaiting,
    /// The server takes no more attempts for now. It does not always say for how long.
    TooManyAttempts {
        retry_after_seconds: Option<u32>,
    },
    /// Not an address the app may connect to. Only HTTPS servers are accepted.
    InvalidServer {
        detail: String,
    },
    /// Also after a sign-in or a start, for something whose list was not read yet. It may exist.
    ServerUnreachable {
        detail: String,
    },
    /// The hosted service does not admit this account, for example because its sign-up was never
    /// finished or its access was withdrawn.
    NoHostedAccess,
    /// The calendar or the account can be read but not changed.
    ReadOnly,
    /// See `AccountAccess::Unconfirmed`.
    AccessUnconfirmed,
    /// It does not exist. For an event, a task or a contact: its list was read, and it is not in there.
    NotFound,
    /// Signing out now would lose changes the server does not have.
    WaitingChanges {
        count: i32,
    },
    /// The user is still signed in: the `SecretStore` did not delete the session, and the server
    /// could not be asked to end it, or cannot end what is stored because that is an older session.
    /// Trying again can help.
    SessionStillStored,
    InvalidInput {
        detail: String,
    },
    Unsupported {
        detail: String,
    },
    Internal {
        detail: String,
    },
}

impl std::fmt::Display for CoreError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{self:?}")
    }
}

impl std::error::Error for CoreError {}

/// The only thing a [`SecretStore`](crate::SecretStore) can say went wrong. Whatever else it throws
/// counts as this, and its text is dropped.
#[derive(Clone, Copy, Debug, PartialEq, Eq, uniffi::Error)]
pub enum SecretStoreError {
    Failed,
}

impl std::fmt::Display for SecretStoreError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{self:?}")
    }
}

impl std::error::Error for SecretStoreError {}

impl From<uniffi::UnexpectedUniFFICallbackError> for SecretStoreError {
    fn from(_: uniffi::UnexpectedUniFFICallbackError) -> Self {
        Self::Failed
    }
}

#[derive(Clone, Debug, PartialEq, Eq, uniffi::Record)]
pub struct NoteEntry {
    pub id: String,
    pub revision: String,
    pub notebook_id: String,
    pub title: String,
    pub excerpt: String,
    /// Milliseconds since 1970, including dates before the epoch.
    pub edited_ms: i64,
    pub can_write: bool,
    pub waiting: bool,
}

#[derive(Clone, Debug, PartialEq, Eq, uniffi::Record)]
pub struct NoteDraft {
    pub notebook_id: String,
    pub title: String,
    pub text: String,
}

#[derive(Clone, Debug, PartialEq, Eq, uniffi::Record)]
pub struct NoteDetails {
    pub note_id: String,
    pub revision: String,
    pub can_write: bool,
    pub draft: NoteDraft,
}

/// Captured on the worker before another edit or sync can change the revision.
#[derive(Clone, Debug, PartialEq, Eq, uniffi::Record)]
pub struct NoteSave {
    pub result: SaveResult,
    pub current: Option<NoteDetails>,
}

impl NoteSave {
    pub(crate) fn new(
        result: SaveResult,
        read: impl FnOnce() -> crate::Result<NoteDetails>,
    ) -> Self {
        let current = match result {
            SaveResult::Saved | SaveResult::Waiting { .. } => read().ok(),
            _ => None,
        };
        Self { result, current }
    }

    pub(crate) fn conflict() -> Self {
        Self {
            result: SaveResult::Conflict,
            current: None,
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, uniffi::Enum)]
pub enum ListKind {
    Event,
    Task,
    Contact,
    Note,
}

#[derive(uniffi::Record)]
pub struct ImportFile {
    pub name: String,
    pub bytes: Vec<u8>,
    pub modified_ms: Option<i64>,
}

#[derive(uniffi::Record)]
pub struct ImportPreview {
    pub id: String,
    pub titles: Vec<String>,
    /// Todoist tasks with details that cannot be kept, counted once per task.
    pub incomplete: u32,
    pub skipped: u32,
    pub matches: u32,
    pub ambiguous: u32,
}

#[derive(Clone, Default, uniffi::Record)]
pub struct ImportProgress {
    pub saved: u32,
    pub skipped: u32,
    pub pending: u32,
    pub refused: u32,
    pub done: bool,
}

#[derive(Clone, Copy, PartialEq, Eq, uniffi::Enum)]
pub enum DuplicateChoice {
    Skip,
    AddCopies,
    Update,
}

#[derive(uniffi::Record)]
pub struct ExportFile {
    /// Single notebook directory component. Never a path.
    pub folder: Option<String>,
    pub name: String,
    pub bytes: Vec<u8>,
}

#[derive(uniffi::Record)]
pub struct ExportData {
    pub suggested_name: String,
    /// Also includes notebooks without notes.
    pub folders: Vec<String>,
    pub files: Vec<ExportFile>,
    /// Successfully included items, not occurrences or files.
    pub count: u32,
    pub skipped: u32,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, uniffi::Enum)]
pub enum ListBlock {
    LastOne,
    NotAdmin,
    Generated,
    WaitingChanges,
    NotLoaded,
    Unreadable,
    ReadOnly,
}

#[derive(Clone, Debug, uniffi::Record)]
pub struct ListControls {
    /// Save this when opening the menu. A change to the contents also invalidates it.
    pub revision: String,
    pub count: u32,
    pub can_edit: bool,
    pub delete_block: Option<ListBlock>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, uniffi::Enum)]
pub enum ListStatus {
    Done,
    Conflict,
    /// Sync and look for the returned ID. Do not repeat the operation.
    Unconfirmed,
    Refused,
}

#[derive(Clone, Debug, uniffi::Record)]
pub struct ListOutcome {
    pub id: String,
    pub status: ListStatus,
}

#[derive(Clone, Debug, PartialEq, uniffi::Record)]
pub struct DesktopSettings {
    pub time_format: String,
    pub first_day_of_week: String,
    pub default_reminder: String,
    pub default_timezone: String,
    pub date_format: String,
    pub day_start_hour: u32,
    pub day_end_hour: u32,
    pub tasks_completed_expanded: bool,
    pub tasks_cancelled_expanded: bool,
    pub unsent: bool,
    /// Whether this read reached the server. Offline values remain usable.
    pub loaded: bool,
}

/// The client knows the list names and types. Only the server knows which
/// lists share an allowance. All incoming lists share a single allowance.
#[derive(Clone, Debug, uniffi::Record)]
pub struct PlanList {
    pub id: String,
    pub name: String,
    /// All incoming shares compete for one slot, even when their type is hidden.
    pub owned_kind: Option<ListKind>,
    /// Selection never gives extra permissions to a read-only member.
    pub selected: bool,
}

#[derive(Clone, Debug, uniffi::Record)]
pub struct FreeLists {
    pub revision: u64,
    pub lists: Vec<PlanList>,
    /// With pending work only this list can be chosen. None means no exception.
    pub limited_to: Option<String>,
}

#[derive(Clone, Debug, uniffi::Record)]
pub struct PlanNote {
    /// Opaque selection key. Never compare with a desktop NoteEntry ID.
    pub id: String,
    pub title: String,
    pub selected: bool,
}

#[derive(Clone, Debug, uniffi::Record)]
pub struct FreeNotes {
    pub revision: u64,
    pub note_revision: Option<String>,
    /// Empty when no choice is needed.
    pub notes: Vec<PlanNote>,
}

/// What the latest account summary explicitly says has ended.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, uniffi::Enum)]
pub enum EndedNotice {
    Trial,
    Access,
}

/// Display only. Re-read locally at the next day boundary or expiry.
#[derive(Clone, Debug, PartialEq, Eq, uniffi::Record)]
pub struct TrialCountdown {
    pub days_left: u32,
    pub refresh_after_ms: u32,
}

/// Informational only. The session remains authoritative for access.
#[derive(Clone, uniffi::Record)]
pub struct DesktopAccount {
    pub fingerprint: Option<String>,
    pub plan: Option<String>,
    pub storage_percent: Option<u32>,
    pub trial_days_left: Option<u32>,
}

/// Snapshot used by Settings. Provider calendars are separate from encrypted collections.
#[derive(Clone, Deserialize, uniffi::Record)]
#[serde(rename_all = "camelCase")]
pub struct CalendarConnections {
    pub enabled: bool,
    #[serde(default)]
    pub premium_required: bool,
    pub sources: Vec<CalendarConnection>,
}

#[derive(Clone, Deserialize, uniffi::Record)]
#[serde(rename_all = "camelCase")]
pub struct CalendarConnection {
    pub source_id: String,
    pub epoch: u64,
    pub revision: u64,
    pub state: String,
    pub label: Option<String>,
    pub stale: bool,
    pub pending: u32,
    pub at_capacity: bool,
    pub last_success: Option<String>,
    pub valid_until: Option<String>,
    pub next_poll: Option<String>,
    pub capabilities: Vec<String>,
    pub rights: Vec<String>,
    pub progress: Option<ConnectionProgress>,
    pub sync_issue: Option<String>,
    pub overflow: Option<ConnectionOverflow>,
}

#[derive(Clone, Deserialize, uniffi::Record)]
pub struct ConnectionProgress {
    pub done: u32,
    pub total: u32,
}

#[derive(Clone, Deserialize, uniffi::Record)]
#[serde(rename_all = "camelCase")]
pub struct ConnectionOverflow {
    pub listed: Option<u32>,
    pub oversized: u32,
    pub excess: u32,
    pub file_label: Option<String>,
    pub blocked: bool,
}

/// Shared by the label editor and all the places that show a label.
#[derive(uniffi::Record)]
pub struct LabelStyle {
    pub key: String,
    pub background: String,
    pub foreground: String,
}

#[derive(uniffi::Record)]
pub struct ClearBatch {
    pub status: ListStatus,
    pub deleted: u32,
    /// Only present when another batch is needed under the same confirmation.
    pub next_revision: Option<String>,
}

/// What happens to the original task after the server confirms the calendar event.
#[derive(Clone, Copy, Debug, PartialEq, Eq, uniffi::Enum)]
pub enum PlannedTaskAction {
    Label,
    Complete,
    Delete,
}

#[derive(Clone, uniffi::Record)]
pub struct TaskPlacement {
    pub calendar_id: String,
    pub start: CivilDateTime,
    pub zone: String,
    pub minutes: i32,
    pub action: PlannedTaskAction,
}

#[derive(Debug, PartialEq, Eq, uniffi::Record)]
pub struct TaskPlacementResult {
    /// Never repeat a placement after Saved or Waiting, even if the task was not changed.
    pub event: SaveResult,
    /// None when the task was not attempted or its result could not be confirmed.
    pub task: Option<SaveResult>,
}

/// Access to one collection, independent of the account's current plan.
#[derive(Clone, Copy, Debug, PartialEq, Eq, uniffi::Enum)]
pub enum SharingRole {
    Admin,
    Editor,
    Reader,
}

#[derive(Clone, Debug, PartialEq, Eq, uniffi::Record)]
pub struct SharingList {
    pub list_id: String,
    pub name: String,
    pub kind: ListKind,
    pub role: SharingRole,
    pub managed: bool,
}

#[derive(Clone, Debug, PartialEq, Eq, uniffi::Record)]
pub struct SharingMember {
    pub username: String,
    pub role: SharingRole,
}

#[derive(Clone, Debug, PartialEq, Eq, uniffi::Record)]
pub struct SentInvitation {
    pub invitation_id: String,
    pub list_id: String,
    pub username: String,
    pub role: SharingRole,
}

/// Only this opaque confirmation and the recipient's display fingerprint cross the UI boundary.
#[derive(Clone, Debug, PartialEq, Eq, uniffi::Record)]
pub struct InviteCheck {
    pub check_id: String,
    pub fingerprint: String,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, uniffi::Enum)]
pub enum InvitationProblem {
    /// There is no unique, addressable invitation. No action is available.
    Ambiguous,
    MissingIdentity,
    Unreadable,
}

#[derive(Clone, Debug, PartialEq, Eq, uniffi::Record)]
pub struct ReceivedInvitation {
    pub problem: Option<InvitationProblem>,
    pub check_id: String,
    pub sender: String,
    pub fingerprint: String,
    pub role: SharingRole,
    /// An unrecognized type can be declined but never accepted.
    pub kind: Option<ListKind>,
}

/// Display only. Never persist codes or infer that protection is off after a failed read.
#[derive(Clone, Debug, PartialEq, Eq, Deserialize, uniffi::Record)]
#[serde(rename_all = "camelCase")]
pub struct TwoFactorStatus {
    pub enabled: bool,
    pub recovery_codes_remaining: u32,
    pub enrollment_available: bool,
}

/// Only for the setup screen. Do not log, persist or include in screenshots.
#[derive(Clone, uniffi::Record)]
pub struct TwoFactorSetup {
    pub setup_id: String,
    pub secret: String,
}

/// A lost reply can mean the server changed the codes. Never repeat the write.
#[derive(Clone, uniffi::Enum)]
pub enum TwoFactorChange {
    Enabled { recovery_codes: Vec<String> },
    Disabled,
    Unconfirmed,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, uniffi::Enum)]
pub enum BirthdayAction {
    Enable,
    Refresh,
    Disable,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, uniffi::Enum)]
pub enum BirthdayProgress {
    Done,
    More,
    Changed,
    Refused,
    Unconfirmed,
}

/// Only visible, saved endpoints in the current account are returned.
#[derive(Clone, Debug, PartialEq, Eq, uniffi::Record)]
pub struct NoteContactLink {
    pub note_id: String,
    pub contact_id: String,
}

/// Registration is separate from ordinary sign-in. Never replay a request
/// whose result is unconfirmed. Offer sign-in with the chosen address.
#[derive(Clone, Copy, Debug, PartialEq, Eq, uniffi::Enum)]
pub enum Registration {
    SignedIn,
    SignInRequired,
    Restricted,
    Refused,
    NotSent,
    Unconfirmed,
}

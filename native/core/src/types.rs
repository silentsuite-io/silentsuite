//! The values that cross into the apps.
//!
//! Names avoid two C# traps: a field named like its own type, and an error field named `message`.

use std::time::SystemTime;

#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Hash, uniffi::Record)]
pub struct CivilDate {
    pub year: i32,
    /// 1 to 12.
    pub month: i32,
    /// 1 to 31.
    pub day: i32,
}

/// A wall clock reading. The value that holds it says in which time zone.
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Hash, uniffi::Record)]
pub struct CivilDateTime {
    pub date: CivilDate,
    pub hour: i32,
    pub minute: i32,
    pub second: i32,
}

#[derive(Clone, Debug, PartialEq, Eq, uniffi::Enum)]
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
pub struct Calendar {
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
    /// Timed spans are in the zone the caller asked for.
    pub span: EventSpan,
    pub repeats: bool,
}

#[derive(Clone, Debug, PartialEq, Eq, uniffi::Record)]
pub struct DayEvents {
    pub date: CivilDate,
    /// All-day events first, then by start time. An event over several days is in each of them.
    pub occurrences: Vec<Occurrence>,
}

/// What the event editor shows and saves.
#[derive(Clone, Debug, PartialEq, Eq, uniffi::Record)]
pub struct EventDraft {
    pub calendar_id: String,
    pub title: String,
    pub location: String,
    pub description: String,
    /// In the event's own zone, not the display zone.
    pub span: EventSpan,
    pub repeat: RepeatRule,
}

#[derive(Clone, Debug, PartialEq, Eq, uniffi::Record)]
pub struct EventDetails {
    pub occurrence_id: String,
    pub revision: String,
    pub repeats: bool,
    pub can_write: bool,
    pub draft: EventDraft,
}

#[derive(Clone, Debug, PartialEq, Eq, uniffi::Enum)]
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
    /// The event repeats in a way the editor cannot show. Saving this value keeps the stored rule.
    Custom,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, uniffi::Enum)]
pub enum RepeatFrequency {
    Daily,
    Weekly,
    Monthly,
    Yearly,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, uniffi::Enum)]
pub enum RepeatEnd {
    Forever,
    AfterCount {
        count: i32,
    },
    /// The last day an occurrence can start on. Not before the series starts, or it is `InvalidInput`.
    OnDate {
        last_day: CivilDate,
    },
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, uniffi::Enum)]
pub enum Weekday {
    Monday,
    Tuesday,
    Wednesday,
    Thursday,
    Friday,
    Saturday,
    Sunday,
}

/// Which occurrences of a repeating event an edit or a delete applies to. An event that does not
/// repeat has one occurrence, so both mean the same.
#[derive(Clone, Copy, Debug, PartialEq, Eq, uniffi::Enum)]
pub enum EditScope {
    ThisOccurrence,
    AllOccurrences,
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
    /// The hosted service has not confirmed the account yet, or could not be asked. No changes until
    /// then. Each start of the app begins like this for a moment.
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

/// What became of a change. Keep the editor open with what the user typed unless it is `Saved`.
#[derive(Clone, Debug, PartialEq, Eq, uniffi::Enum)]
pub enum SaveResult {
    Saved,
    /// The event changed since the editor read it. Nothing was saved.
    Conflict,
    /// The change cannot be made. Nothing was saved. `detail` is for a bug report.
    Refused {
        reason: RefusalReason,
        detail: String,
    },
    /// The change was sent and no answer came, so it may be saved. Do not save again: that could
    /// make a second event. Pass `save_id` to `retry_save`. The core keeps the change, also if the
    /// editor is closed, see `CoreClient::unconfirmed_saves`.
    Unconfirmed {
        save_id: String,
    },
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, uniffi::Enum)]
pub enum RefusalReason {
    /// The server answered no.
    Server,
    /// An occurrence was moved to another day with `AllOccurrences`, but the series repeats on
    /// several weekdays, or in a way the editor cannot show, so its days would not move along.
    /// The user can change the repeat days instead, or move only this occurrence.
    RepeatDaysFixed,
}

#[derive(Clone, Debug, PartialEq, Eq, uniffi::Record)]
pub struct UnconfirmedSave {
    pub save_id: String,
    /// Of the event that was changed or deleted.
    pub title: String,
    /// What the user typed. `None` if the event or an occurrence was deleted.
    pub draft: Option<EventDraft>,
    /// What was changed or deleted, for `event_details`, which says `NotFound` if it is gone by now.
    /// `None` for a new event.
    pub occurrence_id: Option<String>,
    /// As the app passed it, and `AllOccurrences` for a new event. With `ThisOccurrence` the draft
    /// still has the repeat rule of the series, so a new event made from it needs `Never`.
    pub scope: EditScope,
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
    /// Changes made on this device that the server has not confirmed, as many as
    /// `unconfirmed_saves` returns.
    pub waiting_changes: i32,
}

/// Something to read again. It carries no data, and the order of two of them means nothing.
#[derive(Clone, Copy, Debug, PartialEq, Eq, uniffi::Enum)]
pub enum CoreChange {
    Session,
    Calendars,
    Events,
    Sync,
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
    /// Also after a sign-in or a start, for an event whose calendar was not read yet. It may exist.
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
    /// It does not exist. For an event: its calendar was read, and it is not in there.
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

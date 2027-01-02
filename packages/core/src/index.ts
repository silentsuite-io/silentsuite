// @silentsuite/core - Etebase SDK integration and data models

// Etebase client
export {
  signUp,
  logIn,
  restoreSession,
  saveSession,
  getAccountFingerprint,
  changePassword,
  confirmPasswordChange,
  signAccountDeletion,
  signLoginEmailChange,
  signMfaAction,
  signCloudBackupConnect,
  isMfaRequiredError,
  encodeMfaRequest,
  decodeMfaResponse,
  encodeLoginEmailChangeRequest,
  logout,
  refreshSession,
  sessionRefreshToken,
  setSessionRenewer,
  setRequestTransport,
} from './etebase/client.js';
export type { LoginEmailChangeSignature, MfaFactor, LogInOptions, RenewedSession } from './etebase/client.js';
export { cloudBackupTargetDigest } from './etebase/cloud-backup-proof.js';
export type { CloudBackupTarget } from './etebase/cloud-backup-proof.js';

// Etebase constants
export {
  COLLECTION_TYPE_CALENDAR,
  COLLECTION_TYPE_TASKS,
  COLLECTION_TYPE_CONTACTS,
  COLLECTION_TYPE_NOTES,
  COLLECTION_TYPE_PREFERENCES,
  COLLECTION_TYPE_LABEL_INDEX,
  COLLECTION_TYPE_NOTE_CONTACT_LINKS,
  COLLECTION_TYPE_SHARING_APPROVALS,
} from './etebase/constants.js';
export type { CollectionType } from './etebase/constants.js';

// Etebase types
export type {
  SyncStatus,
  ChangeType,
  SyncChangeEvent,
  CollectionAccessLevel,
  SyncEngineOptions,
  ItemMeta,
} from './etebase/types.js';

// Collection manager
export {
  createCollection,
  listCollections,
  getCollection,
  updateCollectionMeta,
  deleteCollection,
  createItem,
  prepareItem,
  listItems,
  listItemRevisions,
  updateItem,
  deleteItem,
  savedRevisionOf,
  fetchItemFresh,
  updateItemIfUnchanged,
  prepareScopedCalendarItems,
  commitScopedCalendarItems,
  reconcileScopedCalendarItems,
  deleteItemIfUnchanged,
  deleteCollectionIfUnchanged,
  purgeDeletedItems,
} from './etebase/collections.js';
export { CollectionKeyPinError, collectionKeyFingerprints, admitCollections, setCollectionKeyPinStore } from './etebase/collection-key-pins.js';
export type { CollectionKeyPins, CollectionKeyPinStore } from './etebase/collection-key-pins.js';
export type { CollectionMeta, CollectionMetaUpdate, ConditionalDeleteResult, ConditionalUpdateResult, ItemListResponse, ScopedCalendarItems, UnavailableCollection } from './etebase/collections.js';

// Sharing / invitations
export {
  listIncomingInvitations,
  listOutgoingInvitations,
  acceptInvitation,
  rejectInvitation,
  cancelOutgoingInvitation,
  fetchUserProfile,
  inviteToCollection,
  getPublicKeyFingerprint,
  snapshotInvitation,
  invitationCollectionType,
  isSupportedInvitationType,
  listCollectionMembers,
  removeCollectionMember,
  leaveCollection,
  leaveUnavailableCollection,
  modifyCollectionMemberAccess,
} from './etebase/sharing.js';
export type {
  SharingAccessLevel,
  ListSharingOptions,
  UserProfile,
  CollectionMember,
} from './etebase/sharing.js';

// Sync engine
export { SyncEngine, SyncListingTooLargeError, SyncPageDeferred, SyncReadTimeoutError, type AcceptedSyncPage, type SyncPageConsumer } from './etebase/sync.js';
export type { StokenAdvanceEvent } from './etebase/sync.js';

// Calendar event model
export {
  fromVEvent,
  serializeCalendarEvent,
  deserializeCalendarEvent,
  buildAlarmTrigger,
  parseAlarmTriggerMinutes,
  parseICalDateValue,
  splitRetainedRecurrenceDates,
  occurrenceEnd,
} from './models/calendar-event.js';
export type { CalendarEvent } from './models/calendar-event.js';

// Email invitations for one event
export {
  INVITATION_MARKER,
  MAX_INVITATION_GUESTS,
  normalizeMailbox,
  mailboxKey,
  distinctMailboxes,
  readInvitation,
  isInvitedEvent,
  canManageInvitation,
  withInvitation,
  invitationStamp,
  invitationTimeForm,
  assertInvitable,
  assertInvitationSendable,
  buildInvitationIcs,
  generateVTimezone,
  generateLastingVTimezone,
  overrideRecurrenceId,
  overrideBlockAt,
  occurrenceInvitation,
  allInvitedGuests,
  withOccurrenceOverride,
  invitationOverrides,
  plannedDeliveries,
  isGuestVisiblePatch,
  GUEST_VISIBLE_FIELDS,
  InvitationUnsupportedError,
  invitationSequence,
  overridesMovedWith,
  applyGuestChanges,
} from './models/event-invitation.js';
export type {
  InvitationState,
  InvitationRevision,
  InvitationMethod,
  InvitationIcsInput,
  InvitationOverride,
  InvitationDelivery,
} from './models/event-invitation.js';

// Task model
export {
  toVTodo,
  serializeTask,
  deserializeTask,
  taskICalDateFromProperty,
  taskFromVTodo,
  tasksFromFile,
} from './models/task.js';
export type { Task, TaskStatus, TaskICalDate, TaskICalDateKind } from './models/task.js';

// Contact model
export {
  toVCard,
  serializeContact,
  deserializeContact,
  isContactGroup,
} from './models/contact.js';
export type { Contact } from './models/contact.js';

// Note model (Etebase Markdown notes / etebase.md.note)
export {
  isMarkdownNoteItem,
  noteToItemMeta,
  noteFromEtebaseItem,
  serializeNote,
  deserializeNote,
} from './models/note.js';
export type { Note } from './models/note.js';

export { noteContactPairKey } from './models/note-contact-link.js';
export type { NoteContactPair, NoteContactRef } from './models/note-contact-link.js';
export { createNoteContactLinkTransport, exportPrivateLinks, importPrivateLinks } from './etebase/note-contact-links.js';

// Model types
export type { DateRange, Priority, SortOrder } from './models/types.js';

// Synced preferences model
export {
  DEFAULT_SYNCED_PREFERENCES,
  SYSTEM_TIMEZONE,
  createSyncedPreferences,
  getSyncedPreferenceValues,
  getSyncedPreferenceTimestamps,
  mergeSyncedPreferences,
  serializePreferences,
  deserializePreferences,
} from './models/preferences.js';
export type {
  SyncedPreferenceKey,
  TimeFormat,
  FirstDayOfWeek,
  DefaultReminder,
  DateFormat,
  DayBoundaryHour,
  SyncedPreferenceValues,
  SyncedPreferenceTimestamps,
  VersionedPreference,
  SyncedPreferencesV1,
} from './models/preferences.js';

// Synced label index model
export {
  createEmptyLabelIndex,
  recordLabelsUsed,
  mergeLabelIndexes,
  serializeLabelIndex,
  deserializeLabelIndex,
  suggestLabels,
} from './models/label-index.js';
export type {
  LabelIndexSource,
  SyncedLabelEntryV1,
  SyncedLabelIndexV1,
} from './models/label-index.js';

// iCal parser
export {
  parseVCalendar,
  generateVCalendar,
  parseVTodo,
} from './utils/ical-parser.js';
export type { VEvent, VAlarm, VTodo } from './utils/ical-parser.js';

// vCard parser
export {
  parseVCard,
} from './utils/vcard-parser.js';
export type { VCard, VCardName, VCardPhone, VCardEmail, VCardAddress } from './utils/vcard-parser.js';

// Todoist CSV parser
export { parseTodoistCsv, parseTodoistDate } from './utils/csv-parser.js';
export { isKnownTimeZone, partsInZone, resolveTimeZone, decodeTimeZone, zoneOffsetMs } from './utils/zoned-time.js';
export { parseICalDurationSeconds } from './utils/ical-duration.js';

// Recurrence expansion
export { nextTaskOccurrence } from './models/task-recurrence.js';
export {
  LONG_STRETCH_SECONDS,
  hasOtherTaskLinks,
  startTaskTimer,
  stopTaskTimer,
  taskAncestors,
  taskDescendants,
  taskParentUid,
  taskTimeRecord,
  taskTimerStretch,
  taskTimeTotal,
  taskTree,
  withTaskParent,
  withTaskTime,
} from './models/task-links.js';
export type { TaskTime, TaskTree } from './models/task-links.js';
export { untilDateBefore, untilTimeBefore, occurrenceWallClock } from './utils/recurrence.js';
export type { RecurrenceOptions } from './utils/recurrence.js';
export {
  isFloatingICalDateTime,
  recurrenceTimeZone,
  expandEventRecurrence,
  extraDates,
  isRepeating,
  movedExtraDates,
  gapWallClock,
  validStartWallClock,
  eventOccurrenceWallClock,
  recurrenceRuleFrom,
  movedSeriesTimes,
  recurrenceLastDay,
  recurrenceMovedWith,
  retimedRecurrenceRule,
  shiftRecurrenceExclusions,
  overridesWithout,
  overridesAfter,
  hasMismatchedRecurrenceId,
  fixedOverrideDates,
  conflictsWithFixedDates,
  overridesInSeries,
  overridesBefore,
  overridesInForm,
} from './models/calendar-event.js';
export type { StartForm } from './models/calendar-event.js';

// Generated Birthdays calendar (pure contract helpers; contracts/birthday-calendar)
export {
  BIRTHDAY_MARKER_TYPE,
  BIRTHDAY_EVENT_UID_PREFIX,
  BIRTHDAY_MAX_RERUNS,
  parseBirthdayMarker,
  birthdayMarkerContent,
  normalizeBirthday,
  birthdayFromVCard,
  birthdayEventUid,
  isGeneratedBirthdayUid,
  birthdayEventFields,
  birthdayEventContent,
  parseBirthdayEventFields,
  isCurrentBirthdayEvent,
  birthdayEventsFromSource,
  planBirthdayCalendar,
  decideAfterBirthdayRun,
} from './birthdays/birthday-calendar.js';
export type {
  BirthdayMarkerState,
  MonthDay,
  ContactBirthday,
  BirthdayEvent,
  BirthdayEventFields,
  BirthdaySnapshotItem,
  BirthdaySourceSnapshot,
  BirthdaySourceResult,
  BirthdayCalendarSnapshot,
  BirthdayCalendarPlan,
  BirthdayPlanResult,
  BirthdayPostCheck,
} from './birthdays/birthday-calendar.js';

export { WINDOWS_TO_IANA } from './utils/windows-zones.js';

export { EXTERNAL_CALDAV_TYPE, decodeUnfoldedCalendar, readReplicaRecord } from './etebase/external-caldav-wire.js';
export type { ReplicaRecord, TemporalValue } from './etebase/external-caldav-wire.js';
export { readReplicaCalendar, projectReplicaEvent, prepareReplicaIntent, reviewReplicaOperation, projectPendingUpdate, operationFrame } from './etebase/external-caldav-client.js';
export type { ReplicaEvent, ReplicaOperation, ReplicaSnapshot } from './etebase/external-caldav-client.js';

export { expandGridEventsForRange, expandEventsForRange, overriddenOccurrence, isDetachedCancellation } from './models/event-occurrences.js';
export type { DisplayEvent, DisplayEventExpansion } from './models/event-occurrences.js';
export { reminderOccurrences, checkOverdue, taskAlarms, cancelledReminderIds } from './models/reminders.js';
export type { ReminderOccurrence } from './models/reminders.js';

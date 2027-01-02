'use client'

import { addMonths } from '@/app/lib/date'
import { isConnectedId } from '@/app/lib/connected-calendar-id'
import { saveConnectedEvent } from './connected-calendars'
import { create } from 'zustand'

import type { CalendarEvent, SyncStatus, VAlarm } from '@silentsuite/core'
import { deserializeCalendarEvent, serializeCalendarEvent, fromVEvent, isInvitedEvent, isRepeating, movedExtraDates, movedSeriesTimes, overrideBlockAt, overrideRecurrenceId, overridesMovedWith, withOccurrenceOverride, eventOccurrenceWallClock, gapWallClock, occurrenceEnd, occurrenceWallClock, overridesAfter, overridesBefore, hasMismatchedRecurrenceId, fixedOverrideDates, conflictsWithFixedDates, overridesInSeries, overridesInForm, overridesWithout, recurrenceRuleFrom, recurrenceMovedWith, recurrenceTimeZone, retimedRecurrenceRule, shiftRecurrenceExclusions, splitRetainedRecurrenceDates, untilDateBefore, untilTimeBefore } from '@silentsuite/core'
import type { RecurrenceScope } from '@/app/(app)/calendar/components/RecurrenceScopeDialog'
import { overriddenOccurrence } from '@/app/(app)/calendar/lib/calendar-grid-events'
import { parseRemoteItems } from '@/app/lib/parse-remote-items'
import { getSafeErrorDetails } from '@/app/lib/privacy-safe-errors'
import type { ImportFacts } from '@/app/lib/import-report'
import { ImportIncompleteError } from '@/app/lib/import-outcome'
import { useEtebaseStore } from '@/app/stores/use-etebase-store'
import { useAuthStore } from '@/app/stores/use-auth-store'
import { showErrorToast } from '@/app/stores/use-toast-store'
import { useCalendarListStore } from '@/app/stores/use-calendar-list-store'
import { useLabelSuggestionsStore } from '@/app/stores/use-label-suggestions-store'
import { assertCurrentAccountEpoch, getAccountEpoch, isCurrentAccountEpoch } from '@/app/lib/account-epoch'
import { selectManagedBirthdayCalendarIds, useBirthdayMarkerStore } from '@/app/lib/birthday-calendar/markers'
import { hiddenCalendarIds } from '@/app/lib/birthday-calendar/shown'
import { canWriteCollection } from '@/app/lib/collection-access'
import { assertOfflineQueueAccountGuard, captureOfflineQueueAccountGuard, isOfflineQueueBoundaryCancellation } from '@/app/lib/offline-queue-account'
import type { OfflineQueueAccountGuard } from '@/app/lib/offline-queue'
import { foldForSearch } from '@/app/lib/note-search-fold'

type CalendarView = 'week' | 'month'

interface NewCalendarEvent {
  title: string
  description?: string
  location?: string
  startDate: Date
  endDate: Date
  allDay?: boolean
  recurrenceRule?: string | null
  exceptions?: Date[]
  alarms?: VAlarm[]
  categories?: string[]
  calendarId?: string
  timezone?: string
  vtimezones?: string[][]
  importError?: string
  unknownComponents?: string[][]
  /** True only for a floating DATE-TIME source (no TZID, no Z); kept so it is written back floating. */
  floating?: true
  /** Original wall clock of a DST-gap TZID DTSTART (YYYYMMDDTHHMMSS); kept so it is written back. */
  startWallClock?: string
  /** Provider imports only (#48): the series UID, retained lines (incl. the import source), its
   *  same-UID RECURRENCE-ID overrides, STATUS and TRANSP, all written in the one item. */
  uid?: string
  unknownProperties?: string[]
  overrides?: string[][]
  status?: string
  transp?: string
}

/** The saved SDK revision paired with the displayed event, kept outside the ICS. */
export type StoredCalendarEvent = CalendarEvent & { revision?: string | null }

function projectCalendarItem(item: { uid: string; content: string; collectionUid: string; revision: string | null }): StoredCalendarEvent {
  return {
    ...deserializeCalendarEvent(item.content),
    id: item.uid,
    calendarId: item.collectionUid,
    ...(item.revision ? { revision: item.revision } : {}),
  }
}

/**
 * What became of an edit or delete: `saved` once the server acknowledged it, `queued` while held for
 * offline replay, `conflict` when it was refused because the event changed elsewhere, else `failed`.
 */
export type CalendarSaveOutcome = 'saved' | 'queued' | 'conflict' | 'failed'

type ScopedCalendarSave = CalendarSaveOutcome | 'move-unconfirmed' | 'retry-online' | 'unconfirmed'

interface CalendarState {
  events: StoredCalendarEvent[]
  syncStatus: SyncStatus
  currentView: CalendarView
  currentDate: Date
  selectedEventId: string | null
  /** The open event as last shown, once another device deleted it: its editor keeps what was typed. */
  openEventDeleted: StoredCalendarEvent | null
  searchQuery: string
}

/**
 * A create that was not acknowledged and is not held in the offline queue. `unconfirmed` is false
 * only when nothing was sent; otherwise the event may or may not exist remotely.
 */
export class CalendarSaveError extends Error {
  constructor(readonly unconfirmed: boolean) {
    super(unconfirmed ? 'Event save not confirmed' : 'Event not saved')
    this.name = 'CalendarSaveError'
  }
}

interface CalendarActions {
  /**
   * Resolves once the server acknowledged the event, or once the create is held in the offline
   * queue; otherwise removes the temporary event and rejects with CalendarSaveError.
   */
  createEvent: (event: NewCalendarEvent) => Promise<StoredCalendarEvent>
  /**
   * Only a `saved` write may be followed by an invitation. The write replaces the revision the event
   * list shows, or exactly that of `opened`, so a change another device made since is never
   * overwritten. A write that did not happen puts the event back; with `opened` the caller says so.
   */
  updateEvent: (id: string, patch: Partial<CalendarEvent>, opened?: StoredCalendarEvent) => Promise<CalendarSaveOutcome>
  /** With `opened` (an event with guests) only that revision is deleted. */
  deleteEvent: (id: string, opened?: StoredCalendarEvent) => Promise<CalendarSaveOutcome>
  /** `openedMaster` with scope 'all', and always for one date of an invited series: as `opened` in updateEvent. */
  updateRecurringEvent: (
    id: string,
    patch: Partial<CalendarEvent>,
    scope: RecurrenceScope,
    instanceDate: Date,
    openedMaster?: StoredCalendarEvent,
  ) => Promise<ScopedCalendarSave | 'unsafe-split' | void>
  /**
   * `masterPatch` is merged into the series for scope 'this' (an invited series counts its revision
   * up with the removed date). `opened`: as in updateEvent and deleteEvent.
   */
  deleteRecurringEvent: (
    id: string,
    scope: RecurrenceScope,
    instanceDate: Date,
    opened?: StoredCalendarEvent,
    masterPatch?: Partial<CalendarEvent>,
  ) => Promise<CalendarSaveOutcome>
  setCurrentView: (view: CalendarView) => void
  setCurrentDate: (date: Date) => void
  setSelectedEvent: (id: string | null) => void
  navigateForward: () => void
  navigateBackward: () => void
  navigateToday: () => void
  /** Resolves the requested count only when every event was acknowledged; otherwise rejects with ImportIncompleteError. */
  /** `report` collects retry and failure facts for the screen's problem-report record. */
  importEvents: (newEvents: NewCalendarEvent[], report?: ImportFacts, current?: () => boolean) => Promise<number>
  syncFromRemote: (events: StoredCalendarEvent[]) => void
  setSearchQuery: (q: string) => void
  getFilteredEvents: () => CalendarEvent[]
}

function addDays(date: Date, days: number): Date {
  const result = new Date(date)
  result.setDate(result.getDate() + days)
  return result
}

/**
 * Apply an edit patch. A start-instant change that does not set `startWallClock` explicitly drops
 * any retained gap wall clock, so it never revives after later edits. An explicit key (including
 * undefined) wins; an absent or unchanged start keeps it.
 */
function mergeEventPatch(base: CalendarEvent, patch: Partial<CalendarEvent>): CalendarEvent {
  const merged: CalendarEvent = { ...base, ...patch }
  if (
    patch.startDate !== undefined
    && !('startWallClock' in patch)
    && patch.startDate.getTime() !== base.startDate.getTime()
  ) {
    delete merged.startWallClock
  }
  // A full import supplies its own exceptions, including when the new series has none.
  if ('overrides' in patch && 'overridesForm' in patch) return merged
  // Overrides follow a changed DTSTART form now, so the in-memory event holds them as written.
  return { ...merged, ...overridesInForm(base, merged) }
}

function readOverride(master: CalendarEvent, instanceDate: Date) {
  const block = overrideBlockAt(master, instanceDate)
  try {
    return block ? fromVEvent(block.join('\r\n')) : undefined
  } catch {
    return undefined
  }
}

// A moved date may have its own privacy or meeting links. Inherit only fields it didn't set.
function scopedProperties(master: CalendarEvent, extra?: string[], own?: CalendarEvent) {
  const keep = (line: string) => /^(CLASS|URL|CONFERENCE|X-GOOGLE-CONFERENCE)[;:]/i.test(line)
  const name = (line: string) => line.split(/[;:]/, 1)[0]!.toUpperCase()
  const fields = own?.unknownProperties?.filter(keep) ?? []
  const replaced = new Set([...fields, ...(extra ?? [])].map(name))
  const inherited = master.unknownProperties?.filter(line => keep(line) && !replaced.has(name(line))) ?? []
  return fields.length || inherited.length ? [...inherited, ...fields, ...(extra ?? [])] : extra
}

/**
 * A scoped copy (this / this and future) takes the selected occurrence as its DTSTART. Its wall
 * clock comes from the series itself; it is kept only when that wall time lies in a DST gap, and
 * the master's own retained wall clock never carries over.
 */
function withOccurrenceWallClock(base: CalendarEvent, master: CalendarEvent, instanceDate: Date): CalendarEvent {
  const intended = eventOccurrenceWallClock(master, instanceDate)
  const wall = intended ? gapWallClock(master.timezone, intended) : undefined
  const copy: CalendarEvent = { ...base }
  if (wall) copy.startWallClock = wall
  else delete copy.startWallClock
  return copy
}

/**
 * A scoped copy is a new item with a new UID. The series' retained raw lines (RECURRENCE-ID,
 * attendees and the like) and its overrides describe the original item, so the copy starts
 * without them except for privacy and links. A "this and future" split moves later RDATEs and
 * overrides separately. VTIMEZONE blocks still describe the copy's TZID and stay.
 */
const WITHOUT_RETAINED_CONTENT = {
  unknownProperties: undefined,
  unknownComponents: undefined,
  overrides: undefined,
  overridesForm: undefined,
} as const

/** Add an UNTIL value to an existing RRULE, replacing any existing UNTIL or COUNT */
function addUntilToRRule(rrule: string, until: string): string {
  const parts = rrule.split(';').filter(
    (p) => !p.startsWith('UNTIL=') && !p.startsWith('COUNT='),
  )
  parts.push(`UNTIL=${until}`)
  return parts.join(';')
}

/**
 * The UNTIL that ends `master` before the occurrence at `instanceDate`. All-day series take the
 * previous date (a DATE UNTIL). Zoned and UTC series take the UTC instant one second before the
 * occurrence; floating series take 23:59:59 on the previous day. A date-only UNTIL on a timed
 * series is read as that day's midnight and would also drop the previous day's occurrence.
 */
function untilBeforeOccurrence(master: CalendarEvent, instanceDate: Date): string {
  const timeZone = recurrenceTimeZone(master)
  if (master.allDay) return untilDateBefore(instanceDate, timeZone)
  // A floating series uses the occurrence's own wall-clock date, which a host DST gap can move.
  const wallClock = timeZone === undefined && master.recurrenceRule
    ? occurrenceWallClock(master.recurrenceRule, master.startDate, instanceDate)
    : undefined
  return untilTimeBefore(instanceDate, timeZone, wallClock)
}

/**
 * Creates still waiting for the server, keyed by the temporary local id. Each resolves to the
 * acknowledged item UID, or null when the create was not acknowledged (queued offline or failed).
 */
const savingCreates = new Map<string, Promise<string | null>>()
export function isPendingCalendarCreate(id: string): boolean {
  return savingCreates.has(id)
}

// Optimistic edits clear the revision for subsequent writes but still refer to a saved event.
const pendingSavedEdits = new WeakSet<CalendarEvent>()
function trackSavedEdit(before: StoredCalendarEvent, edited: CalendarEvent) {
  if (before.revision || pendingSavedEdits.has(before)) pendingSavedEdits.add(edited)
}

const confirmedCreates = new WeakMap<CalendarEvent, { revision: string; id: string; calendarId?: string; epoch: number }>()

/** Mark a create of `tempId` as pending; call the result once the local id was replaced. */
function trackCreate(tempId: string): (itemUid: string | null) => void {
  let settle!: (itemUid: string | null) => void
  savingCreates.set(tempId, new Promise((resolve) => { settle = resolve }))
  return (itemUid) => {
    savingCreates.delete(tempId)
    settle(itemUid)
  }
}

/**
 * The id to sync an edit or delete under. An event edited while its create is still in flight has
 * only a temporary id with no Etebase item behind it yet, so wait for the create and use the item
 * UID it was given (the temporary id if the create was not acknowledged). Without a pending create
 * this returns the id synchronously: the caller must not yield before capturing its account. After
 * a wait, the caller must still check that its account epoch is current before reading any account
 * state.
 */
function syncTargetId(id: string): string | Promise<string> {
  const saving = savingCreates.get(id)
  if (!saving) return id
  return saving.then((itemUid) => itemUid ?? id)
}

/** Filled in by syncEventToEtebase: what became of the write, and the revision it was saved at. */
interface WriteReport {
  outcome: CalendarSaveOutcome
  revision?: string
  /** The revision the write was made at, when known. */
  base?: string
}

/**
 * Sync a single event to Etebase (used by create/update helpers). An update replaces only
 * `expectedRevision`, or the one held here when it is null. With `quiet` the caller shows a failure,
 * so no toast is raised, and a move to another calendar is never queued.
 */
async function syncEventToEtebase(
  event: CalendarEvent,
  mode: 'create' | 'update',
  report: WriteReport,
  tempId?: string,
  sourceCalendarId?: string,
  expectedRevision: string | null = null,
  quiet = false,
): Promise<string | null> {
  const onSaved = (revision: string) => Object.assign(report, { outcome: 'saved', revision })
  const etebase = useEtebaseStore.getState()
  if (!etebase.account) {
    if (mode === 'update' && !quiet) showErrorToast('Failed to save event. Please try again.')
    return null
  }
  const guard = captureOfflineQueueAccountGuard(etebase)
  if (!guard) return null

  let content: string | undefined
  try {
    const { serializeCalendarEvent, savedRevisionOf } = await import('@silentsuite/core')
    assertOfflineQueueAccountGuard(guard, useEtebaseStore.getState())
    content = serializeCalendarEvent(event)
    if (mode === 'create') {
      return await etebase.createItem('calendar', content, tempId, event.calendarId, undefined, (item) => {
        const revision = savedRevisionOf(item)
        if (revision) onSaved(revision)
      })
    } else {
      // For updates of offline-created items, enqueue with tempId for compaction
      const itemInCache = etebase.itemCache.has(event.id)
      if (itemInCache) {
        const currentCollectionUid = etebase.itemCollectionMap.get(event.id) ?? sourceCalendarId
        if (event.calendarId && currentCollectionUid && event.calendarId !== currentCollectionUid) {
          // An offline move can try the queue below, which holds no revision.
          const atRevision = quiet || navigator.onLine
          const held = atRevision ? savedRevisionOf(etebase.itemCache.get(event.id)) : null
          if ((quiet && !held) || (held && (expectedRevision ?? held) !== held)) {
            report.outcome = 'conflict'
            if (!quiet) showErrorToast('Not saved: this event changed on another device.')
            return null
          }
          const movedItemUid = await etebase.moveItem('calendar', event.id, content, event.calendarId, currentCollectionUid, undefined,
            { onSaved, ...(held ? { sourceRevision: held, suppressErrorToast: quiet } : {}) })
          if (!movedItemUid && (quiet || held)) {
            // Not queued: a queued move does not hold the revision it was made at. Online, the move
            // may have been refused because the event changed, so it has to be read again first.
            if (navigator.onLine) report.outcome = 'conflict'
            return null
          }
          if (!movedItemUid) throw new Error(`Failed to move event ${event.id} to calendar ${event.calendarId}`)
          if (report.outcome !== 'saved') report.outcome = 'queued'
          return movedItemUid
        }
        const written = await etebase.updateItem('calendar', event.id, content, {
          onSaved, persistEncryptedOfflineContent: true, expectedRevision,
          ...(quiet ? { suppressErrorToast: true } : {}),
          onRefused: (reason) => { if (reason === 'changed') report.outcome = 'conflict' },
        })
        // A write whose saved revision is unknown is no more acknowledged than a queued one.
        if (written && report.outcome !== 'saved') report.outcome = 'queued'
        void useLabelSuggestionsStore.getState().recordUsage('calendar', event.categories ?? [])
        return event.id
      } else {
        const { enqueue } = await import('@/app/lib/offline-queue')
        assertOfflineQueueAccountGuard(guard, useEtebaseStore.getState())
        await enqueue({ type: 'update', collectionType: 'calendar', collectionUid: event.calendarId, content, tempId: event.id }, guard)
        assertOfflineQueueAccountGuard(guard, useEtebaseStore.getState())
        report.outcome = 'queued'
        return event.id
      }
    }
  } catch (err) {
    try { assertOfflineQueueAccountGuard(guard, useEtebaseStore.getState()) } catch { return null }
    const { enqueue, isOfflineError, isQueueStorageFailure, OfflineQueueRefusedError } = await import('@/app/lib/offline-queue')
    if (!isOfflineError(err)) {
      if (!quiet) showErrorToast('Failed to save event. Please try again.')
    } else if (mode === 'update' && content) {
      const latestEtebase = useEtebaseStore.getState()
      const sourceCollectionUid = latestEtebase.itemCollectionMap.get(event.id) ?? sourceCalendarId
      if (
        latestEtebase.itemCache.has(event.id)
        && sourceCollectionUid
        && event.calendarId
        && event.calendarId !== sourceCollectionUid
      ) {
        try {
          assertOfflineQueueAccountGuard(guard, latestEtebase)
          await enqueue({
            type: 'move',
            collectionType: 'calendar',
            collectionUid: sourceCollectionUid,
            targetCollectionUid: event.calendarId,
            content,
            itemUid: event.id,
          }, guard)
          assertOfflineQueueAccountGuard(guard, useEtebaseStore.getState())
          report.outcome = 'queued'
        } catch (queueError) {
          if (isOfflineQueueBoundaryCancellation(queueError)) return null
          if (!isQueueStorageFailure(queueError) && !(queueError instanceof OfflineQueueRefusedError)) throw queueError
          // A refused move must reach the same rollback as a storage failure.
          try { assertOfflineQueueAccountGuard(guard, useEtebaseStore.getState()) } catch { return null }
          console.error('[calendar-store] Failed to queue event move', getSafeErrorDetails(queueError))
          showErrorToast('Failed to save event. Please try again.')
          return null
        }
      }
    }
    try { assertOfflineQueueAccountGuard(guard, useEtebaseStore.getState()) } catch { return null }
    console.error(`[calendar-store] Failed to ${mode} event in Etebase`, getSafeErrorDetails(err))
    return null
  }
}

/**
 * Read the source calendar again after a refused write, so the editor's next opening shows what the
 * server holds.
 */
async function refreshSourceCalendar(guard: OfflineQueueAccountGuard, calendarId: string | undefined): Promise<void> {
  const live = useEtebaseStore.getState()
  if (live.syncEngine?.appliesSnapshots) {
    await live.syncEngine.refreshSnapshots(['etebase.vevent'])
    return
  }
  if (live.domainLoadState?.calendar === 'failed') await live.refreshCollection('calendar')
  else await live.refreshCollection('calendar', calendarId)
  assertOfflineQueueAccountGuard(guard, useEtebaseStore.getState())
  if (useEtebaseStore.getState().domainLoadState?.calendar !== 'loaded') return
  const items = await useEtebaseStore.getState().fetchAllItems('calendar', guard.accountEpoch)
  assertOfflineQueueAccountGuard(guard, useEtebaseStore.getState())
  if (useEtebaseStore.getState().domainLoadState.calendar === 'loaded') {
    useCalendarStore.getState().syncFromRemote(parseRemoteItems('calendar', items, projectCalendarItem))
  }
}

async function refreshAfterConflict(calendarId: string | undefined): Promise<void> {
  const guard = captureOfflineQueueAccountGuard(useEtebaseStore.getState())
  if (!guard) return
  try {
    await refreshSourceCalendar(guard, calendarId)
  } catch (err) {
    if (!isOfflineQueueBoundaryCancellation(err)) console.error('[calendar-store] Failed to read the calendar again', getSafeErrorDetails(err))
  }
}

/** The event to show again when a write does not happen, and the opened event it replaces, if any. */
interface OpenedWrite {
  opened?: StoredCalendarEvent
  before: StoredCalendarEvent
}

/** The latest write of each event still under way; a later edit and a delete wait for it. */
const savingEdits = new Map<string, Promise<WriteReport>>()
/** What a refused edit had replaced. A later edit can be based on one that was refused too. */
const refusedEdits = new WeakMap<CalendarEvent, StoredCalendarEvent>()

/** Attach a write's revision only to the projection that was actually sent. */
async function persistEventUpdate(event: CalendarEvent, targetId: string, sourceCalendarId?: string, write?: OpenedWrite): Promise<CalendarSaveOutcome> {
  const epoch = getAccountEpoch()
  const report: WriteReport = { outcome: 'failed' }
  let settle!: (report: WriteReport) => void
  const saving = new Promise<WriteReport>((resolve) => { settle = resolve })
  const earlier = savingEdits.get(targetId)
  savingEdits.set(targetId, saving)
  try {
    return await persistInTurn(event, targetId, sourceCalendarId, write, epoch, report, earlier)
  } finally {
    settle(report)
    if (savingEdits.get(targetId) === saving) savingEdits.delete(targetId)
  }
}

async function persistInTurn(
  event: CalendarEvent, targetId: string, sourceCalendarId: string | undefined, write: OpenedWrite | undefined,
  epoch: number, report: WriteReport, earlier: Promise<WriteReport> | undefined,
): Promise<CalendarSaveOutcome> {
  const shown = write?.opened ?? write?.before
  let expected = shown && (shown.revision ?? confirmedCreates.get(shown)?.revision)
  let syncedId: string | null = null
  // This edit was made on top of the earlier one and holds that edit too: it replaces the revision
  // that one was saved at, or was to replace, and is refused with it when the event had changed.
  const before = earlier && await earlier
  if (!isCurrentAccountEpoch(epoch)) return 'failed'
  if (before?.outcome === 'conflict') {
    report.outcome = 'conflict'
  } else {
    expected ??= before?.outcome === 'saved' ? before.revision : before?.base
    report.base = expected
    syncedId = await syncEventToEtebase({ ...event, id: targetId }, 'update', report, undefined, sourceCalendarId, expected ?? null, !!write?.opened)
  }
  if (!isCurrentAccountEpoch(epoch)) return 'failed'
  if (report.outcome === 'conflict' || report.outcome === 'failed') {
    if (write) {
      refusedEdits.set(event, write.before)
      let shownAgain = write.before
      for (let older = refusedEdits.get(shownAgain); older; older = refusedEdits.get(shownAgain)) shownAgain = older
      useCalendarStore.setState((state) => ({
        events: state.events.map((e) => (e.id === targetId && e.updated === event.updated ? { ...shownAgain, id: targetId } : e)),
      }))
    }
    if (report.outcome === 'conflict') await refreshAfterConflict(sourceCalendarId)
    return isCurrentAccountEpoch(epoch) ? report.outcome : 'failed'
  }
  if (!syncedId) return report.outcome
  const { revision } = report
  useCalendarStore.setState((state) => ({
    events: state.events.map((e) =>
      e.id === targetId ? { ...e, id: syncedId, ...(e.updated === event.updated ? { revision } : {}) } : e,
    ),
    selectedEventId: state.selectedEventId === targetId ? syncedId : state.selectedEventId,
  }))
  return report.outcome
}

/** Options for deleting exactly the opened revision; undefined (delete as it is now) when it is not known. */
function expectedDelete(opened: StoredCalendarEvent | undefined) {
  return opened?.revision ? { conditional: true, expectedRevision: opened.revision } : undefined
}

function deleteOutcome(deleted: 'remote' | 'queued' | false): CalendarSaveOutcome {
  return deleted === 'remote' ? 'saved' : deleted === 'queued' ? 'queued' : 'failed'
}

const MANAGED_CALENDAR_MESSAGE = 'Birthdays calendar events come from your contacts. Edit the contact instead.'

/** The current account's managed Birthdays calendars (generated, never user-written). */
function managedCalendarIds(): readonly string[] {
  return selectManagedBirthdayCalendarIds(
    useBirthdayMarkerStore.getState().snapshot, getAccountEpoch(), useEtebaseStore.getState().accountFingerprint)
}

/** Managed or hidden (retired, or not yet read this session) Birthdays calendars are never user-written. */
function assertUserWritableCalendar(calendarId: string | null | undefined): void {
  if (isConnectedId(calendarId)) throw new Error('Moving or importing events into a connected calendar is unavailable.')
  if (!calendarId) return
  // 'default' and 'all' are written to the account's first calendar: check that one as well.
  const resolved = calendarId === 'default' || calendarId === 'all'
    ? (useEtebaseStore.getState().collections?.calendar?.[0] as { uid?: unknown } | undefined)?.uid
    : undefined
  const managed = managedCalendarIds()
  const hidden = hiddenCalendarIds({ savedListOnly: true })
  for (const id of [calendarId, resolved]) {
    if (typeof id !== 'string') continue
    if (isConnectedId(id)) throw new Error('Moving or importing events into a connected calendar is unavailable.')
    if (managed.includes(id) || hidden.includes(id)) throw new Error(MANAGED_CALENDAR_MESSAGE)
  }
}

function defaultCalendarId(): string {
  const { calendars, defaultCalendarId } = useCalendarListStore.getState()
  const managed = managedCalendarIds()
  const hidden = hiddenCalendarIds({ savedListOnly: true })
  // A hidden or managed saved default falls back to the first shown ordinary calendar.
  const writable = calendars.filter((calendar) => !managed.includes(calendar.id) && !hidden.includes(calendar.id))
  if (writable.some((calendar) => calendar.id === defaultCalendarId)) return defaultCalendarId
  // Calendars exist but every one is managed: there is no ordinary target, so refuse rather
  // than fall back to a phantom id.
  if (calendars.length > 0 && writable.length === 0) {
    throw new Error(`There is no calendar to add events to. ${MANAGED_CALENDAR_MESSAGE}`)
  }
  // Prefer a calendar this account can write to over a read-only shared one.
  return (writable.find(canWriteCollection) ?? writable[0])?.id ?? 'default'
}

export const useCalendarStore = create<CalendarState & CalendarActions>()((set, get) => ({
  events: [],
  syncStatus: 'synced' as SyncStatus,
  currentView: 'week',
  currentDate: new Date(),
  selectedEventId: null,
  openEventDeleted: null,
  searchQuery: '',

  createEvent: async (newEvent: NewCalendarEvent) => {
    if (!useAuthStore.getState().canWrite()) throw new Error('Your subscription has ended. Upgrade to make changes.')
    if (isConnectedId((newEvent as CalendarEvent).id)) throw new Error('Copying a connected event is unavailable.')
    const tempId = crypto.randomUUID()
    const now = new Date()
    const event: CalendarEvent = {
      id: tempId,
      uid: tempId,
      title: newEvent.title,
      description: newEvent.description ?? '',
      location: newEvent.location ?? '',
      startDate: newEvent.startDate,
      endDate: newEvent.endDate,
      allDay: newEvent.allDay ?? false,
      recurrenceRule: newEvent.recurrenceRule ?? null,
      exceptions: newEvent.exceptions ?? [],
      alarms: newEvent.alarms ?? [],
      categories: newEvent.categories ?? [],
      calendarId: newEvent.calendarId ?? defaultCalendarId(),
      timezone: newEvent.timezone,
      ...(newEvent.floating === true ? { floating: true as const } : {}),
      ...(newEvent.startWallClock ? { startWallClock: newEvent.startWallClock } : {}),
      // An invitation's scheduling fields (ORGANIZER, ATTENDEE, SEQUENCE, DTSTAMP, marker).
      ...(newEvent.unknownProperties && isInvitedEvent(newEvent) ? { unknownProperties: [...newEvent.unknownProperties] } : {}),
      created: now,
      updated: now,
    }
    if (isConnectedId(event.calendarId)) {
      if (newEvent.uid || newEvent.unknownProperties || newEvent.overrides) {
        throw new Error('Copying an existing event into a connected calendar is unavailable.')
      }
      return saveConnectedEvent('create', event)
    }
    assertUserWritableCalendar(event.calendarId)

    // Optimistic local update
    set((state) => ({ events: [...state.events, event] }))
    // An unacknowledged temp event would vanish on the next refresh; the dialog keeps the input.
    const withdraw = (unconfirmed: boolean): never => {
      set((state) => {
        const remaining = state.events.filter((e) => e.id !== tempId)
        return remaining.length === state.events.length ? state : { events: remaining }
      })
      throw new CalendarSaveError(unconfirmed)
    }

    const etebase = useEtebaseStore.getState()
    if (!etebase.account) return withdraw(false)

    // Sync to Etebase (pass tempId for offline queue mapping)
    const settleCreate = trackCreate(tempId)
    const epoch = getAccountEpoch()
    let itemUid: string | null = null
    const report: WriteReport = { outcome: 'failed' }
    let revision: string | undefined
    let calendarId = event.calendarId
    try {
      itemUid = await syncEventToEtebase(event, 'create', report, tempId)
      revision = report.revision
      if (itemUid && isCurrentAccountEpoch(epoch)) {
        calendarId = useEtebaseStore.getState().itemCollectionMap.get(itemUid) ?? event.calendarId
        if (revision) confirmedCreates.set(event, { revision, id: itemUid, calendarId, epoch })
        void useLabelSuggestionsStore.getState().recordUsage('calendar', event.categories ?? [])
        set((state) => ({
          events: state.events.map((e) =>
            e.id === tempId ? { ...e, id: itemUid!, calendarId, ...(e === event ? { revision } : {}) } : e,
          ),
        }))
      }
    } finally {
      settleCreate(itemUid)
    }
    if (itemUid && isCurrentAccountEpoch(epoch)) return { ...event, id: itemUid, calendarId, revision }
    if (!isCurrentAccountEpoch(epoch)) throw new CalendarSaveError(true)

    // Not acknowledged. A create admitted to the offline queue is durable local custody awaiting
    // replay, so the temp event stays; anything else may or may not exist remotely.
    const guard = captureOfflineQueueAccountGuard(useEtebaseStore.getState())
    if (guard) {
      try {
        const { readOutstanding } = await import('@/app/lib/offline-queue')
        const outstanding = await readOutstanding({ collectionType: 'calendar', itemUid: tempId }, guard)
        if (outstanding.some((entry) => entry.type === 'create')) return event
      } catch {
        // An unreadable queue proves nothing: the create stays unconfirmed.
      }
    }
    return withdraw(true)
  },

  updateEvent: async (id: string, patch: Partial<CalendarEvent>, opened) => {
    if (!useAuthStore.getState().canWrite()) throw new Error('Your subscription has ended. Upgrade to make changes.')
    if (isConnectedId(id)) {
      if (!opened || opened.id !== id) throw new Error('Reopen the event before editing.')
      await saveConnectedEvent('update', opened, patch)
      return 'saved'
    }
    const { events } = get()
    const index = events.findIndex((e) => e.id === id)
    if (index === -1) return 'failed'
    assertUserWritableCalendar(events[index].calendarId)
    assertUserWritableCalendar(patch.calendarId)

    // Optimistic update
    const updated = { ...mergeEventPatch(events[index]!, patch), updated: new Date(), revision: undefined }
    const next = [...events]
    next[index] = updated
    trackSavedEdit(events[index]!, updated)
    set({ events: next })

    // Wait for a pending create (see syncTargetId); drop the sync if the account changed.
    const accountEpoch = getAccountEpoch()
    const target = syncTargetId(id)
    const targetId = typeof target === 'string' ? target : await target
    if (!isCurrentAccountEpoch(accountEpoch)) return 'failed'
    return persistEventUpdate(updated, targetId, events[index].calendarId, { opened, before: events[index]! })
  },

  deleteEvent: async (id: string, opened) => {
    if (!useAuthStore.getState().canWrite()) throw new Error('Your subscription has ended. Upgrade to make changes.')
    if (isConnectedId(id)) {
      if (!opened || opened.id !== id) throw new Error('Reopen the event before deleting.')
      await saveConnectedEvent('delete', opened)
      return 'saved'
    }
    const eventToDelete = get().events.find((e) => e.id === id)
    assertUserWritableCalendar(eventToDelete?.calendarId)
    // Optimistic update
    set((state) => ({ events: state.events.filter((e) => e.id !== id) }))
    // A delete that did not happen (a full disk, a server error) shows the event again, under the
    // id the delete was for once a pending create finished.
    const showEventAgain = (shownId: string) => {
      if (eventToDelete) set((state) => (state.events.some((e) => e.id === shownId) ? state : { events: [...state.events, { ...eventToDelete, id: shownId }] }))
    }
    // The queue did not take the delete: the event stays and the failure is said.
    const keepEvent = (queueError: unknown, shownId: string) => {
      console.error('[calendar-store] Failed to queue event deletion', getSafeErrorDetails(queueError))
      showEventAgain(shownId)
      showErrorToast('Failed to delete event. Please try again.')
    }

    // Wait for a pending create (see syncTargetId); drop the sync if the account changed.
    const accountEpoch = getAccountEpoch()
    const target = syncTargetId(id)
    const targetId = typeof target === 'string' ? target : await target
    if (!isCurrentAccountEpoch(accountEpoch)) return 'failed'
    // An edit made here just before is no other device's: the delete follows it.
    const saving = savingEdits.get(targetId)
    if (saving) {
      const result = await saving
      // A conflict refreshed the list. The delete was requested before the new version was shown.
      if (!isCurrentAccountEpoch(accountEpoch) || result.outcome === 'conflict') return 'failed'
      // A rejected local edit can put the event back before this delete.
      set((state) => ({ events: state.events.filter((e) => e.id !== targetId) }))
    }
    const expected = expectedDelete(opened)
    // Sync to Etebase
    const etebase = useEtebaseStore.getState()
    if (etebase.account) {
      const guard = captureOfflineQueueAccountGuard(etebase)
      if (!guard) return 'failed'
      const itemInCache = etebase.itemCache.has(targetId)
      if (itemInCache) {
        try {
          let changed = false
          const deleted = await etebase.deleteItem('calendar', targetId, expected ?? {
            expectedRevision: eventToDelete?.revision,
            onRefused: (reason) => { changed = reason === 'changed' },
          })
          // Neither sent nor queued; deleteItem, or the caller of a conditional delete, says why.
          if (deleted === false) {
            try { assertOfflineQueueAccountGuard(guard, useEtebaseStore.getState()) } catch { return 'failed' }
            showEventAgain(targetId)
            if (expected || changed) await refreshAfterConflict(eventToDelete?.calendarId)
          }
          return isCurrentAccountEpoch(accountEpoch) ? deleteOutcome(deleted) : 'failed'
        } catch (err) {
          // If the error is a network/offline error, enqueue for later replay.
          // Non-offline errors are logged and the optimistic removal stands.
          const { isOfflineError, enqueue } = await import('@/app/lib/offline-queue')
          try { assertOfflineQueueAccountGuard(guard, useEtebaseStore.getState()) } catch { return 'failed' }
          if (isOfflineError(err)) {
            try {
              await enqueue({ type: 'delete', collectionType: 'calendar', collectionUid: etebase.itemCollectionMap.get(targetId), itemUid: targetId }, guard)
              assertOfflineQueueAccountGuard(guard, useEtebaseStore.getState())
              return 'queued'
            } catch (queueError) {
              if (isOfflineQueueBoundaryCancellation(queueError)) return 'failed'
              throw queueError
            }
          } else {
            showErrorToast('Failed to delete event. Please try again.')
          }
          console.error('[calendar-store] Failed to delete event in Etebase', getSafeErrorDetails(err))
        }
      } else {
        // Item was created offline — enqueue delete with tempId for compaction
        const { enqueue } = await import('@/app/lib/offline-queue')
        try {
          assertOfflineQueueAccountGuard(guard, useEtebaseStore.getState())
          await enqueue({ type: 'delete', collectionType: 'calendar', collectionUid: eventToDelete?.calendarId, tempId: id }, guard)
          assertOfflineQueueAccountGuard(guard, useEtebaseStore.getState())
          return 'queued'
        } catch (queueError) {
          if (isOfflineQueueBoundaryCancellation(queueError)) return 'failed'
          try { assertOfflineQueueAccountGuard(guard, useEtebaseStore.getState()) } catch { return 'failed' }
          keepEvent(queueError, id)
        }
      }
    }
    return 'failed'
  },

  updateRecurringEvent: async (
    id: string,
    patch: Partial<CalendarEvent>,
    scope: RecurrenceScope,
    instanceDate: Date,
    openedMaster?: StoredCalendarEvent,
  ) => {
    if (!useAuthStore.getState().canWrite()) throw new Error('Your subscription has ended. Upgrade to make changes.')
    if (isConnectedId(id)) {
      if (scope === 'this_and_future') throw new Error('A connected series cannot be split across provider resources.')
      if (!openedMaster || openedMaster.id !== id) throw new Error('Reopen the series before editing.')
      await saveConnectedEvent('update', openedMaster, patch, scope === 'this' ? instanceDate : undefined)
      return 'saved'
    }
    const { events } = get()
    const current = events.find((e) => e.id === id)
    const master = scope === 'all' ? current : openedMaster ?? current
    if (!master || master.id !== id) return scope === 'all' ? undefined : 'failed'
    assertUserWritableCalendar(master.calendarId)
    if (scope !== 'all') assertUserWritableCalendar(patch.calendarId)

    const now = new Date()

    /** Save a scoped edit using the same source calendar for both writes. */
    const saveScopedEdit = async (updatedMaster: CalendarEvent, copy: CalendarEvent): Promise<ScopedCalendarSave> => {
      const etebase = useEtebaseStore.getState()
      if (!etebase.account) {
        const next = events.map((e) => e.id === id ? updatedMaster : e)
        set({ events: [...next, copy] })
        return 'saved'
      }
      if (!navigator.onLine) return 'retry-online'
      const guard = captureOfflineQueueAccountGuard(etebase)
      if (!guard) return 'failed'
      const assertGuard = () => assertOfflineQueueAccountGuard(guard, useEtebaseStore.getState())
      const refreshSource = (calendarId: string | undefined) => refreshSourceCalendar(guard, calendarId)
      try {
        let masterUid = id
        let revision = master.revision
        let sourceCalendarUid = master.calendarId
        if (!revision) {
          const pending = savingCreates.get(id)
          if (pending) await pending
          assertGuard()
          const committed = confirmedCreates.get(master)
          if (committed?.epoch === guard.accountEpoch) {
            masterUid = committed.id
            revision = committed.revision
            sourceCalendarUid = committed.calendarId
          }
        }
        if (!sourceCalendarUid || !revision || !isRepeating(master)) {
          await refreshSource(sourceCalendarUid)
          return 'failed'
        }
        const targetCalendarUid = patch.calendarId ?? sourceCalendarUid
        const result = await useEtebaseStore.getState().saveScopedCalendarEdit({
          masterUid,
          ...(masterUid !== id ? { tempUid: id } : {}),
          baseRevision: revision,
          sourceCalendarUid,
          targetCalendarUid,
          masterContent: serializeCalendarEvent(updatedMaster),
          copyContent: serializeCalendarEvent(copy),
          intent: JSON.stringify([scope, instanceDate.getTime(), patch]),
        })
        assertGuard()
        if (result.kind === 'conflict') {
          await refreshSource(sourceCalendarUid)
          return 'failed'
        }
        if (result.kind !== 'saved') return result.kind

        const savedMaster = projectCalendarItem(result.master)
        const savedCopy = projectCalendarItem(result.copy)
        set((state) => {
          const next = state.events.filter((e) => e.id !== savedCopy.id)
          const index = next.findIndex((e) => e.id === masterUid || e.id === id)
          if (index >= 0) next[index] = savedMaster
          else next.push(savedMaster)
          return { events: [...next, savedCopy] }
        })
        void useLabelSuggestionsStore.getState().recordUsage('calendar', savedCopy.categories ?? [])
        if (result.previousIntent) return 'failed'
        return result.moveUnconfirmed ? 'move-unconfirmed' : 'saved'
      } catch (err) {
        if (!isOfflineQueueBoundaryCancellation(err)) console.error('[calendar-store] Failed to save a recurring edit', getSafeErrorDetails(err))
        return 'failed'
      }
    }

    // An invited series keeps one UID for all its dates: an edit of one date is stored as a
    // same-UID override (RECURRENCE-ID), never split into a new event the guests do not know.
    if (scope === 'this' && isInvitedEvent(master)) {
      const slot = overriddenOccurrence(master, instanceDate) ?? withOccurrenceWallClock({
        ...master,
        recurrenceRule: null,
        exceptions: [],
        startDate: instanceDate,
        endDate: occurrenceEnd(master, instanceDate),
      }, master, instanceDate)
      // A date edited before keeps its own labels, reminders, retained lines and subcomponents
      // unless this edit changes them; the series' are only the starting point of a new one.
      const own = readOverride(master, instanceDate)
      const base = own
        ? { ...slot, categories: own.categories, unknownProperties: own.unknownProperties, unknownComponents: own.unknownComponents }
        : slot
      const edited = mergeEventPatch({ ...base, uid: master.uid, overrides: undefined, overridesForm: undefined }, patch)
      let overrideFields: Pick<CalendarEvent, 'overrides' | 'overridesForm'>
      try {
        overrideFields = withOccurrenceOverride(master, instanceDate, edited)
      } catch {
        return 'failed'
      }
      const masterIndex = events.findIndex((e) => e.id === id)
      if (masterIndex === -1) return 'failed'
      const updatedMaster = { ...master, ...overrideFields, updated: now, revision: undefined }
      const next = [...events]
      next[masterIndex] = updatedMaster
      trackSavedEdit(master, updatedMaster)
      set({ events: next })
      // Wait for a pending create (see syncTargetId); drop the sync if the account changed.
      const accountEpoch = getAccountEpoch()
      const target = syncTargetId(id)
      const targetId = typeof target === 'string' ? target : await target
      if (!isCurrentAccountEpoch(accountEpoch)) return 'failed'
      return persistEventUpdate(updatedMaster, targetId, master.calendarId, { opened: master, before: events[masterIndex]! })
    }

    switch (scope) {
      case 'this': {
        // Add EXDATE to master event, create standalone modified event
        const updatedMaster = {
          ...master,
          exceptions: [...master.exceptions, instanceDate],
          // The removed occurrence's override would otherwise stay in the item.
          ...overridesWithout(master, instanceDate),
          updated: now,
        }
        const newTempId = crypto.randomUUID()
        // An occurrence another client moved or changed keeps that override's time and fields.
        const overridden = overriddenOccurrence(master, instanceDate)
        const standaloneBase = overridden
          ? { ...overridden, id: newTempId, uid: newTempId, ...WITHOUT_RETAINED_CONTENT, recurrenceRule: null, exceptions: [] }
          : withOccurrenceWallClock({
            ...master,
            id: newTempId,
            uid: newTempId,
            ...WITHOUT_RETAINED_CONTENT,
            recurrenceRule: null,
            exceptions: [],
            startDate: instanceDate,
            // A day or week DURATION keeps its wall-clock length at this occurrence.
            endDate: occurrenceEnd(master, instanceDate),
          }, master, instanceDate)
        const standaloneEvent: StoredCalendarEvent = {
          ...mergeEventPatch(standaloneBase, patch),
          // A first invitation adds scheduling lines alongside the date's own fields.
          unknownProperties: scopedProperties(master, patch.unknownProperties, overridden ? readOverride(master, instanceDate) : undefined),
          revision: undefined,
          created: now,
          updated: now,
        }
        return saveScopedEdit(updatedMaster, standaloneEvent)
      }
      case 'this_and_future': {
        // Check the original IDs before retiming can hide an ambiguous imported slot.
        if (hasMismatchedRecurrenceId(master)) return 'unsafe-split'
        // End the master's RRULE just before instanceDate
        const until = untilBeforeOccurrence(master, instanceDate)
        // Retained RDATEs at or after the cut leave the original series with its RRULE.
        const retainedDates = splitRetainedRecurrenceDates(master, instanceDate)
        const fixedDates = fixedOverrideDates(master, instanceDate, retainedDates.fromInstants, patch.recurrenceRule !== undefined)
        if (fixedDates.size && (patch.recurrenceRule === null || (patch.allDay ?? master.allDay) !== master.allDay)) return 'unsafe-split'
        const earlierExclusions: Date[] = []
        const laterExclusions: Date[] = []
        for (const date of master.exceptions) {
          (date < instanceDate ? earlierExclusions : laterExclusions).push(date)
        }
        const updatedMaster = {
          ...master,
          recurrenceRule: master.recurrenceRule
            ? addUntilToRRule(master.recurrenceRule, until)
            : null,
          unknownProperties: retainedDates.before,
          exceptions: earlierExclusions,
          // Overrides of occurrences from the cut on leave the original with them.
          ...overridesBefore(master, instanceDate),
          updated: now,
        }

        // Create new recurring event from instanceDate with the patch applied
        const newTempId = crypto.randomUUID()
        const newRecurringBase = withOccurrenceWallClock({
          ...master,
          id: newTempId,
          uid: newTempId,
          ...WITHOUT_RETAINED_CONTENT,
          // The new series takes over the original's later retained RDATEs.
          unknownProperties: scopedProperties(master, retainedDates.from),
          // So do its later changed and cancelled dates, unless it no longer repeats.
          ...(patch.recurrenceRule === null ? {} : overridesAfter(master, instanceDate, newTempId)),
          // A COUNT keeps only the occurrences still to come, so the two series add up to the original.
          recurrenceRule: recurrenceRuleFrom(master, instanceDate),
          startDate: instanceDate,
          // A day or week DURATION keeps its wall-clock length at this occurrence.
          endDate: occurrenceEnd(master, instanceDate),
          exceptions: laterExclusions,
        }, master, instanceDate)
        const newRecurring: StoredCalendarEvent = {
          ...mergeEventPatch(newRecurringBase, patch),
          revision: undefined,
          created: now,
          updated: now,
        }

        const move = recurrenceMovedWith(newRecurringBase, newRecurring, instanceDate, updatedMaster)
        newRecurring.exceptions = patch.exceptions
          ?? shiftRecurrenceExclusions(master, newRecurringBase, newRecurring, laterExclusions, move)
        Object.assign(newRecurring, overridesMovedWith(newRecurringBase, newRecurring, move, fixedDates))
        if (move) Object.assign(newRecurring, movedSeriesTimes(newRecurring, move))
        else newRecurring.recurrenceRule = retimedRecurrenceRule(newRecurringBase, newRecurring)
        if (conflictsWithFixedDates(master, newRecurring, instanceDate, fixedDates)) return 'unsafe-split'
        if (patch.recurrenceRule && patch.recurrenceRule !== newRecurringBase.recurrenceRule && newRecurring.overrides?.length) {
          Object.assign(newRecurring, overridesInSeries(newRecurring, fixedDates))
        }
        // A shifted occurrence can land on an explicit RDATE with its own change.
        // Saving both under one slot would let a later single edit or deletion erase both.
        const changedSlots = new Set<number>()
        for (const block of newRecurring.overrides ?? []) {
          const slot = overrideRecurrenceId(newRecurring, block)?.getTime()
          if (slot === undefined) continue
          if (changedSlots.has(slot)) return 'unsafe-split'
          changedSlots.add(slot)
        }
        return saveScopedEdit(updatedMaster, newRecurring)
      }
      case 'all': {
        // Update the master event directly
        const masterIndex = events.findIndex((e) => e.id === id)
        const updated = { ...mergeEventPatch(master, patch), updated: now, revision: undefined }
        const move = recurrenceMovedWith(master, updated, instanceDate)
        if (!('exceptions' in patch)) {
          updated.exceptions = shiftRecurrenceExclusions(master, master, updated, master.exceptions, move)
        }
        // The changed and cancelled dates move with the series, as its EXDATEs do. Left at the old
        // slot they would replace nothing: the series' own date would show beside or despite them.
        Object.assign(updated, overridesMovedWith(master, updated, move))
        if (move) Object.assign(updated, movedSeriesTimes(updated, move))
        else updated.recurrenceRule = retimedRecurrenceRule(master, updated)
        if (!master.recurrenceRule && !updated.recurrenceRule) updated.unknownProperties = movedExtraDates(master, updated)
        const next = [...events]
        next[masterIndex] = updated
        trackSavedEdit(master, updated)
        set({ events: next })

        // Wait for a pending create (see syncTargetId); drop the sync if the account changed.
        const accountEpoch = getAccountEpoch()
        const target = syncTargetId(id)
        const targetId = typeof target === 'string' ? target : await target
        if (!isCurrentAccountEpoch(accountEpoch)) return
        const write = openedMaster || updated.calendarId !== master.calendarId
          ? { opened: openedMaster, before: master } : undefined
        return persistEventUpdate(updated, targetId, master.calendarId, write)
      }
    }
  },

  deleteRecurringEvent: async (
    id: string,
    scope: RecurrenceScope,
    instanceDate: Date,
    openedMaster?: StoredCalendarEvent,
    masterPatch?: Partial<CalendarEvent>,
  ) => {
    if (!useAuthStore.getState().canWrite()) throw new Error('Your subscription has ended. Upgrade to make changes.')
    if (isConnectedId(id)) {
      if (scope === 'this_and_future') throw new Error('A connected series cannot be split across provider resources.')
      if (!openedMaster || openedMaster.id !== id) throw new Error('Reopen the series before editing.')
      await saveConnectedEvent('delete', openedMaster, {}, scope === 'this' ? instanceDate : undefined)
      return 'saved'
    }
    const { events } = get()
    const master = events.find((e) => e.id === id)
    if (!master) return 'failed'
    assertUserWritableCalendar(master.calendarId)

    const now = new Date()

    switch (scope) {
      case 'this': {
        // Add EXDATE to master
        const masterIndex = events.findIndex((e) => e.id === id)
        const updatedMaster = {
          ...master,
          ...masterPatch,
          exceptions: [...master.exceptions, instanceDate],
          // The removed occurrence's override would otherwise stay in the item.
          ...overridesWithout(master, instanceDate),
          updated: now,
          revision: undefined,
        }
        const next = [...events]
        next[masterIndex] = updatedMaster
        set({ events: next })

        // Wait for a pending create (see syncTargetId); drop the sync if the account changed.
        const accountEpoch = getAccountEpoch()
        const target = syncTargetId(id)
        const targetId = typeof target === 'string' ? target : await target
        if (!isCurrentAccountEpoch(accountEpoch)) return 'failed'
        // Sync to Etebase
        return persistEventUpdate(updatedMaster, targetId, master.calendarId, { opened: openedMaster, before: master })
      }
      case 'this_and_future': {
        // End the master's RRULE just before instanceDate
        const until = untilBeforeOccurrence(master, instanceDate)
        const masterIndex = events.findIndex((e) => e.id === id)
        // Retained RDATEs at or after the cut leave the original series with its RRULE.
        const retainedDates = splitRetainedRecurrenceDates(master, instanceDate)
        const updatedMaster = {
          ...master,
          recurrenceRule: master.recurrenceRule
            ? addUntilToRRule(master.recurrenceRule, until)
            : null,
          unknownProperties: retainedDates.before,
          // Overrides of occurrences from the cut on leave the original with them.
          ...overridesBefore(master, instanceDate),
          updated: now,
          revision: undefined,
        }
        const next = [...events]
        next[masterIndex] = updatedMaster
        set({ events: next })

        // Wait for a pending create (see syncTargetId); drop the sync if the account changed.
        const accountEpoch = getAccountEpoch()
        const target = syncTargetId(id)
        const targetId = typeof target === 'string' ? target : await target
        if (!isCurrentAccountEpoch(accountEpoch)) return 'failed'
        // Sync to Etebase
        return persistEventUpdate(updatedMaster, targetId, master.calendarId, { opened: openedMaster, before: master })
      }
      case 'all':
        return get().deleteEvent(id, openedMaster)
    }
  },

  setCurrentView: (view: CalendarView) => set({ currentView: view }),
  setCurrentDate: (date: Date) => set({ currentDate: date }),
  setSelectedEvent: (id: string | null) => set({ selectedEventId: id, openEventDeleted: null }),

  navigateForward: () => {
    const { currentView, currentDate } = get()
    switch (currentView) {
      case 'week':
        set({ currentDate: addDays(currentDate, 7) })
        break
      case 'month':
        set({ currentDate: addMonths(currentDate, 1) })
        break
    }
  },

  navigateBackward: () => {
    const { currentView, currentDate } = get()
    switch (currentView) {
      case 'week':
        set({ currentDate: addDays(currentDate, -7) })
        break
      case 'month':
        set({ currentDate: addMonths(currentDate, -1) })
        break
    }
  },

  navigateToday: () => set({ currentDate: new Date() }),

  importEvents: async (newEvents: NewCalendarEvent[], facts?: ImportFacts, current?: () => boolean) => {
    if (!useAuthStore.getState().canWrite()) throw new Error('Your subscription has ended. Upgrade to make changes.')
    if (newEvents.length === 0) return 0
    const importEpoch = getAccountEpoch()
    for (const newEvent of newEvents) {
      if (isConnectedId((newEvent as CalendarEvent).id)) throw new Error('Copying a connected event is unavailable.')
      assertUserWritableCalendar(newEvent.calendarId ?? defaultCalendarId())
    }

    const now = new Date()
    const events: CalendarEvent[] = newEvents.map((ne) => {
      const tempId = crypto.randomUUID()
      return {
        id: tempId,
        uid: ne.uid ?? tempId,
        title: ne.title,
        description: ne.description ?? '',
        location: ne.location ?? '',
        startDate: ne.startDate,
        endDate: ne.endDate,
        allDay: ne.allDay ?? false,
        recurrenceRule: ne.recurrenceRule ?? null,
        exceptions: ne.exceptions ?? [],
        alarms: ne.alarms ?? [],
        categories: ne.categories ?? [],
        calendarId: ne.calendarId ?? defaultCalendarId(),
        timezone: ne.timezone,
        ...(ne.vtimezones?.length ? { vtimezones: ne.vtimezones } : {}),
        ...(ne.unknownComponents?.length ? { unknownComponents: ne.unknownComponents } : {}),
        ...(ne.floating === true ? { floating: true as const } : {}),
        ...(ne.startWallClock ? { startWallClock: ne.startWallClock } : {}),
        ...(ne.unknownProperties && ne.unknownProperties.length > 0 ? { unknownProperties: ne.unknownProperties } : {}),
        ...(ne.overrides && ne.overrides.length > 0 ? { overrides: ne.overrides } : {}),
        ...(ne.status ? { status: ne.status } : {}),
        ...(ne.transp ? { transp: ne.transp } : {}),
        created: now,
        updated: now,
      }
    })

    // Register before publishing so edits and deletes can wait for each assigned item id.
    const pending = new Map(events.map(event => [event.id, trackCreate(event.id)]))
    // Optimistic local update — add all at once
    set((state) => ({ events: [...state.events, ...events] }))

    // Batch sync to Etebase. Input positions the server acknowledged; the rest are rolled back.
    const acknowledged = new Set<number>()
    let uncertain = false
    const etebase = useEtebaseStore.getState()
    if (etebase.account) {
      try {
        const { serializeCalendarEvent, savedRevisionOf } = await import('@silentsuite/core')
        const imported = new Set(events)
        const groups = new Map<string | undefined, number[]>()
        events.forEach((event, position) => {
          const group = groups.get(event.calendarId)
          if (group) group.push(position)
          else groups.set(event.calendarId, [position])
        })

        for (const [targetCollectionUid, positions] of groups) {
          if (!isCurrentAccountEpoch(importEpoch)) break
          const validPositions: number[] = []
          const contents: Array<{ content: string; tempId: string }> = []
          for (const position of positions) {
            try {
              if (newEvents[position]?.importError) continue
              const event = events[position]!
              if (!Number.isFinite(event.startDate.getTime()) || !Number.isFinite(event.endDate.getTime())) continue
              contents.push({ content: serializeCalendarEvent(event), tempId: event.id })
              validPositions.push(position)
            } catch {
              // This event is definitely unsaved; valid siblings still reach the batch.
            }
          }
          if (contents.length === 0) continue
          const revisions = new Map<string, string>()
          let uids: Array<string | null>
          try {
            uids = await etebase.createItemsBatch('calendar', contents, targetCollectionUid, (tempId, item) => {
              const revision = savedRevisionOf(item)
              if (revision) revisions.set(tempId, revision)
            }, { report: facts, current })
          } catch {
            uncertain = true
            continue
          }
          if (uids.filter(Boolean).length < contents.length) uncertain = true
          if (!isCurrentAccountEpoch(importEpoch)) break
          // Each acknowledged event takes its item id for this concrete collection and keeps its own VEVENT UID.
          const itemIds = new Map<string, string>()
          validPositions.forEach((position, index) => {
            const itemUid = uids[index]
            if (!itemUid) return
            itemIds.set(events[position]!.id, itemUid)
            acknowledged.add(position)
          })
          if (itemIds.size === 0) continue
          set((state) => ({
            events: state.events.map((e) => {
              const itemUid = itemIds.get(e.id)
              return itemUid ? {
                ...e, id: itemUid,
                calendarId: useEtebaseStore.getState().itemCollectionMap.get(itemUid) ?? e.calendarId,
                ...(imported.has(e) ? { revision: revisions.get(e.id) } : {}),
              } : e
            }),
          }))
          for (const [tempId, uid] of itemIds) {
            pending.get(tempId)?.(uid)
            pending.delete(tempId)
          }
        }
      } catch (err) {
        console.error('[calendar-store] Failed to batch import events', getSafeErrorDetails(err))
      }
    }

    for (const settle of pending.values()) settle(null)
    assertCurrentAccountEpoch(importEpoch)
    if (acknowledged.size === events.length) return events.length
    const unsaved = events.map((_, position) => position).filter((position) => !acknowledged.has(position))
    // Unacknowledged temp events would vanish on the next refresh; the importer keeps their input.
    const tempIds = new Set(unsaved.map((position) => events[position]!.id))
    set((state) => {
      const remaining = state.events.filter((e) => !tempIds.has(e.id))
      return remaining.length === state.events.length ? state : { events: remaining }
    })
    throw new ImportIncompleteError(acknowledged.size, unsaved, uncertain)
  },

  syncFromRemote: (remoteEvents: StoredCalendarEvent[]) => {
    const { events, selectedEventId } = get()
    const open = selectedEventId ? events.find((e) => e.id === selectedEventId) : undefined
    // Only an event the server had: an offline draft gets its server id here instead.
    const deleted = open && (open.revision || pendingSavedEdits.has(open)) && !remoteEvents.some((e) => e.id === open.id) ? open : undefined
    set({ events: remoteEvents, syncStatus: 'synced', ...(deleted ? { openEventDeleted: deleted } : {}) })
  },

  setSearchQuery: (q: string) => set({ searchQuery: q }),

  getFilteredEvents: () => {
    const { events, searchQuery } = get()
    const q = foldForSearch(searchQuery.trim())
    if (!q) return events
    return events.filter((e) => {
      const title = foldForSearch(e.title ?? '')
      const desc = foldForSearch(e.description ?? '')
      const loc = foldForSearch(e.location ?? '')
      const cats = foldForSearch((e.categories ?? []).join(' '))
      return title.includes(q) || desc.includes(q) || loc.includes(q) || cats.includes(q)
    })
  },
}))

export type { CalendarView, NewCalendarEvent }

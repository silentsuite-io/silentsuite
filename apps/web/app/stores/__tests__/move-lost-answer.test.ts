// @vitest-environment node
// The pinned Etebase SDK and libsodium reject byte arrays from the jsdom realm, so this file runs in
// node like the web744 suites.
import 'fake-indexeddb/auto'
import { afterAll, afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import { _resetForTests as resetOfflineQueue, _setEncryptedQueuePersistenceAvailableForTests, getAll, holdQueueForSessionEnd, insertIfNoOutstanding, onEnqueue, replay, type EnqueuedEntry, type QueueEntry } from '@/app/lib/offline-queue'
import { isOfflineToastQuietFor } from '@/app/lib/offline-save-notice'
import { _resetForTests as resetDataCache } from '@/app/lib/data-cache'
import { useFreeSelection } from '@/app/lib/hosted-plan'
import { bumpAccountEpoch, getAccountEpoch } from '@/app/lib/account-epoch'
import { failCommits } from '@/app/lib/__tests__/idb-commit-failure'
import { installLocks } from '@/app/lib/__tests__/web-locks-test-utils'
import { deserializeTask, serializeCalendarEvent, type CalendarEvent } from '@silentsuite/core'
import { bindNoteContactLinkSync } from '@/app/lib/note-contact-links/trigger'

// Set before any module reads it (the sync store captures it at load); restored after the file.
const onLineDescriptor = vi.hoisted(() => {
  const original = Object.getOwnPropertyDescriptor(globalThis.navigator, 'onLine')
  Object.defineProperty(globalThis.navigator, 'onLine', { configurable: true, get: () => true })
  return original
})
afterAll(() => {
  if (onLineDescriptor) Object.defineProperty(globalThis.navigator, 'onLine', onLineDescriptor)
  else delete (globalThis.navigator as any).onLine
})

const toastMock = vi.hoisted(() => ({ showErrorToast: vi.fn() }))
vi.mock('@/app/stores/use-toast-store', () => toastMock)
vi.mock('@/app/stores/use-label-suggestions-store', () => ({
  useLabelSuggestionsStore: { getState: () => ({ recordUsage: vi.fn() }) },
}))

import { useEtebaseStore } from '../use-etebase-store'
import { markNoteObligation, resetNoteLifecycle, useNoteStore } from '../use-note-store'
import { useNotebookStore } from '../use-notebook-store'
import { useCalendarStore } from '../use-calendar-store'
import { useSyncStore } from '../use-sync-store'
import { useTaskStore } from '../use-task-store'
import { useTaskListStore } from '../use-task-list-store'
import { useAuthStore } from '../use-auth-store'
import { useExperimentalStore } from '../use-experimental-store'
import { useBirthdayMarkerStore } from '@/app/lib/birthday-calendar/markers'
import {
  EtebaseRequest,
  FINGERPRINT,
  ReferenceServer,
  deleteDatabase,
  installNoteAccount,
  makeSavedNote,
  queueGuard,
  respond,
} from './web744-sdk-fixture'

/**
 * A move creates the copy in the target and then deletes the source. When the server applies
 * that delete but its answer is lost (a 5xx from a proxy), the move keeps the copy and queues the
 * source delete, as an offline move does; only a definite refusal takes the copy back. Synthetic
 * data only.
 */

vi.setConfig({ testTimeout: 20_000 })

const BASE_TITLE = 'Base title'
const BASE_BODY = 'BASE BODY R0'
const NOTE_MOVE_FAILED = 'Failed to move note. Please try again.'
const NOTE_MOVE_UNCONFIRMED = 'Move not confirmed: the note may be in both notebooks. Check after the next sync.'
const EVENT_MOVE_UNCONFIRMED = 'Move not confirmed: the event may be in both calendars. Check after the next sync.'
const EVENT_RESTORED = 'Couldn\'t delete "Peer title" because it changed after you deleted it. It\'s been restored.'

/** What the server holds for one item: its text, 'deleted' for a tombstone, or 'absent'. */
async function serverState(account: any, collection: any, uid: string): Promise<string> {
  const response = await account.getCollectionManager().getItemManager(collection).list()
  const found = response.data.find((candidate: any) => candidate.uid === uid)
  if (!found) return 'absent'
  if (found.isDeleted) return 'deleted'
  return new TextDecoder().decode(await found.getContent())
}

async function liveTexts(account: any, collection: any): Promise<string[]> {
  const response = await account.getCollectionManager().getItemManager(collection).list()
  const live = response.data.filter((candidate: any) => !candidate.isDeleted)
  return Promise.all(live.map(async (candidate: any) => new TextDecoder().decode(await candidate.getContent())))
}

/** The items the server holds live in `collection`. */
async function liveItems(account: any, collection: any): Promise<any[]> {
  const response = await account.getCollectionManager().getItemManager(collection).list()
  return response.data.filter((candidate: any) => !candidate.isDeleted)
}

/** Another device deletes the item at the revision it holds. */
async function peerDeletes(account: any, collection: any, item: any) {
  const peer = item._clone()
  peer.delete()
  await account.getCollectionManager().getItemManager(collection).transaction([peer])
}

async function peerWrites(account: any, collection: any, item: any, body: string) {
  const peer = item._clone()
  await peer.setContent(body)
  await account.getCollectionManager().getItemManager(collection).transaction([peer])
}

/** A request path as the fixture matches it: no leading or trailing slash. */
const requestPath = (url: string) => new URL(url).pathname.split('/').filter(Boolean).map(decodeURIComponent).join('/')

const isWriteTo = (collection: any) => (method: string, path: string) => (
  method === 'post' && path.includes(collection.uid) && (path.endsWith('item/transaction') || path.endsWith('item/batch'))
)

const queued = (entries: QueueEntry[]) => entries.map((entry) => [entry.type, entry.collectionUid, entry.itemUid, entry.expectedEtag])

function calendarEvent(calendarId: string, title = 'Planning'): CalendarEvent {
  return {
    id: 'event-move',
    uid: 'vevent-move',
    title,
    description: '',
    location: '',
    startDate: new Date('2026-06-01T09:00:00Z'),
    endDate: new Date('2026-06-01T09:30:00Z'),
    allDay: false,
    recurrenceRule: null,
    exceptions: [],
    alarms: [],
    calendarId,
    created: new Date('2026-06-01T08:00:00Z'),
    updated: new Date('2026-06-01T08:00:00Z'),
  } as CalendarEvent
}

describe('a move whose answer is lost keeps the copy', () => {
  const originalRequest = EtebaseRequest.default
  const originalReplay = useSyncStore.getState().replayOfflineQueue
  let server: ReferenceServer
  let replayRuns: Promise<number>[]
  let queuedAtReplay: QueueEntry[][]
  let offlineToasts: EnqueuedEntry[]

  beforeEach(async () => {
    await resetOfflineQueue()
    await resetDataCache()
    await deleteDatabase('silentsuite-offline-queue')
    await deleteDatabase('silentsuite-data-cache')
    resetNoteLifecycle()
    toastMock.showErrorToast.mockReset()
    server = new ReferenceServer()
    EtebaseRequest.default = (url: string, options: unknown) => server.handle(url, options)
    useAuthStore.setState({ canWrite: () => true } as any)
    // Every queue replay a move starts is recorded with the queue it starts from.
    replayRuns = []
    queuedAtReplay = []
    useSyncStore.setState({
      replayOfflineQueue: () => {
        const run = getAll(queueGuard()).then((entries) => {
          queuedAtReplay.push(entries)
          return originalReplay()
        })
        replayRuns.push(run)
        return run
      },
    })
    // Each queued change the shared "Saved offline" toast would show, as OfflineToast.tsx decides it.
    offlineToasts = []
    onEnqueue((entry) => {
      if (!isOfflineToastQuietFor(entry)) offlineToasts.push(entry)
    })
  })

  afterEach(async () => {
    await Promise.allSettled(replayRuns)
    useSyncStore.setState({ replayOfflineQueue: originalReplay })
    EtebaseRequest.default = originalRequest
    resetNoteLifecycle()
    useEtebaseStore.setState(useEtebaseStore.getInitialState(), true)
    useNoteStore.setState({ notes: [] })
    useCalendarStore.setState({ events: [] })
    useTaskStore.setState({ tasks: [] })
    useBirthdayMarkerStore.setState({ snapshot: null } as any)
  })

  /** One replay started by the move, finished. */
  async function startedReplay() {
    await vi.waitFor(() => expect(replayRuns).toHaveLength(1))
    await Promise.all(replayRuns)
  }

  async function replayAll() {
    const guard = queueGuard()
    await replay((entry, checkpoint) => useEtebaseStore.getState().replayQueuedMutation(entry, guard, checkpoint), guard)
  }

  /**
   * The first write to `collection` (a transaction or a batch) after `skip` earlier ones is answered
   * with `status`, or fails as a lost connection for 'network'. With `applied`, the server applies
   * it first, as when a proxy loses the server's answer.
   */
  function answerFirstWrite(collection: any, status: number | 'network', applied: boolean, skip = 0): string[] {
    const sent: string[] = []
    let earlier = 0
    const matches = isWriteTo(collection)
    EtebaseRequest.default = async (url: string, options: any) => {
      const method = String(options?.method ?? 'get').toLowerCase()
      if (sent.length === 0 && matches(method, requestPath(url)) && earlier++ === skip) {
        sent.push(applied ? `applied ${(await server.handle(url, options)).status}` : 'not applied')
        if (status === 'network') throw new TypeError('Network request failed')
        return respond(status, { detail: `Answer ${status}` })
      }
      return server.handle(url, options)
    }
    return sent
  }

  function answerNormally() {
    EtebaseRequest.default = (url: string, options: unknown) => server.handle(url, options)
  }

  /** The statuses the server gave to writes to `collection`, in the order they were answered. */
  function recordWrites(collection: any): number[] {
    const statuses: number[] = []
    const matches = isWriteTo(collection)
    EtebaseRequest.default = async (url: string, options: any) => {
      const response = await server.handle(url, options)
      if (matches(String(options?.method ?? 'get').toLowerCase(), requestPath(url))) statuses.push(response.status)
      return response
    }
    return statuses
  }

  /** Another device deletes `target`, which this one has not synced yet: before the move, or after the move read it. */
  async function moveIntoDeleted(account: any, target: any, when: 'before' | 'after the read', move: () => Promise<unknown>) {
    const remove = async () => {
      const gone = await account.getCollectionManager().fetch(target.uid)
      gone.delete()
      server.replaceCollection(gone)
    }
    if (when === 'before') {
      await remove()
      return move()
    }
    const copy = server.holdNext(isWriteTo(target))
    const moving = move()
    await copy.arrived
    await remove()
    copy.release(false)
    return moving
  }

  async function shownNote() {
    const { account, collection, item } = await makeSavedNote(BASE_TITLE, BASE_BODY)
    server.seed(collection, [item])
    installNoteAccount(account, collection, item)
    useNotebookStore.setState({ lists: [{ id: collection.uid, name: 'Notebook', color: '#fff', visible: true, accessLevel: 2 }] } as any)
    const at = new Date(1000)
    useNoteStore.setState({
      notes: [{ id: item.uid, uid: item.uid, title: BASE_TITLE, content: BASE_BODY, notebookId: collection.uid, created_at: at, updated_at: at, revision: item.etag }],
    } as any)
    const target = await account.getCollectionManager().create('etebase.md.note', { name: 'Target', mtime: 1 }, '')
    target.encryptedCollection.__markSaved()
    server.seed(target, [])
    const { collections } = useEtebaseStore.getState()
    useEtebaseStore.setState({ collections: { ...collections, notes: [...collections.notes, target] } } as any)
    useNotebookStore.setState((state: any) => ({ lists: [...state.lists, { id: target.uid, name: 'Target', color: '#fff', visible: true, accessLevel: 2 }] }))
    return { account, collection, item, target }
  }

  async function shownEvent() {
    const { account } = await makeSavedNote('unused', '')
    const collectionManager = account.getCollectionManager()
    const source = await collectionManager.create('etebase.vevent', { name: 'Calendar', mtime: 1 }, '')
    source.encryptedCollection.__markSaved()
    const target = await collectionManager.create('etebase.vevent', { name: 'Target calendar', mtime: 1 }, '')
    target.encryptedCollection.__markSaved()
    const event = calendarEvent(source.uid)
    const content = serializeCalendarEvent(event)
    const item = await collectionManager.getItemManager(source).create({ mtime: 1 }, content)
    item.encryptedItem.__markSaved()
    server.seed(source, [item])
    server.seed(target, [])
    useEtebaseStore.setState(useEtebaseStore.getInitialState(), true)
    useEtebaseStore.setState({
      account,
      accountFingerprint: FINGERPRINT,
      collections: { calendar: [source, target], tasks: [], contacts: [], notes: [], preferences: [] },
      itemCache: new Map([[item.uid, item]]),
      itemTypeMap: new Map([[item.uid, 'calendar']]),
      itemCollectionMap: new Map([[item.uid, source.uid]]),
      domainLoadState: { calendar: 'loaded', tasks: 'loaded', contacts: 'loaded', notes: 'loaded', preferences: 'unknown' },
      isInitialized: true,
      syncEngine: null,
    } as any)
    // Neither calendar is a Birthdays calendar: its markers were read for this account.
    useBirthdayMarkerStore.setState({ snapshot: { epoch: getAccountEpoch(), fingerprint: FINGERPRINT, activeIds: [], retiredIds: [] } } as any)
    useCalendarStore.setState({ events: [{ ...event, id: item.uid }] })
    return { account, source, target, item, event, content }
  }

  describe('note moves', () => {
    /**
     * moveItem used to take the copy back at its own revision after any error that was not
     * offline, so a source delete applied on the server left the note in neither notebook.
     */
    it.each([502, 500, 504])('keeps the note in the target when the source delete lands but answers %i, and finishes the move at once', async (status) => {
      const { account, collection, item, target } = await shownNote()
      const sourceWrites = answerFirstWrite(collection, status, true)

      const moved = await useNoteStore.getState().moveNote(item.uid, target.uid)
      answerNormally()

      // Precondition: the source delete reached the server and was applied there.
      expect(sourceWrites).toEqual(['applied 200'])
      expect(await serverState(account, collection, item.uid)).toBe('deleted')
      // The note's text is still live, in the target notebook.
      expect(await liveTexts(account, target)).toEqual([BASE_BODY])
      expect(moved).not.toBeNull()
      expect(useNoteStore.getState().notes.map((note) => [note.id, note.notebookId])).toEqual([[moved, target.uid]])
      // The source delete was queued at the revision the move was authorized at and sent at once;
      // replay finds it already deleted and records it as done, with no toast.
      await startedReplay()
      expect(queued(queuedAtReplay[0]!)).toEqual([['delete', collection.uid, item.uid, item.etag]])
      expect(await getAll(queueGuard())).toEqual([])
      expect(toastMock.showErrorToast).not.toHaveBeenCalled()
    })

    it.each([503, 500])('keeps the copy when the source delete answers %i without landing, and deletes the source at once', async (status) => {
      const { account, collection, item, target } = await shownNote()
      const sourceWrites = answerFirstWrite(collection, status, false)

      const moved = await useNoteStore.getState().moveNote(item.uid, target.uid)
      answerNormally()

      expect(sourceWrites).toEqual(['not applied'])
      expect(await liveTexts(account, target)).toEqual([BASE_BODY])
      expect(moved).not.toBeNull()
      // No reconnect and no replay of the test's own: the move sends the queued delete itself.
      await startedReplay()
      expect(queued(queuedAtReplay[0]!)).toEqual([['delete', collection.uid, item.uid, item.etag]])
      expect(await serverState(account, collection, item.uid)).toBe('deleted')
      expect(await getAll(queueGuard())).toEqual([])
      expect(toastMock.showErrorToast).not.toHaveBeenCalled()
    })

    // The queued delete is sent at once while online, so "Saved offline, will sync when connected" would be wrong.
    it.each([
      [502, true],
      [503, false],
    ])('a source delete that answers %i (applied: %s) online shows no Saved offline toast', async (status, applied) => {
      const { collection, item, target } = await shownNote()
      const sourceWrites = answerFirstWrite(collection, status, applied)

      const moved = await useNoteStore.getState().moveNote(item.uid, target.uid)
      answerNormally()
      await startedReplay()

      // Preconditions: the move kept the copy and queued the source delete.
      expect(sourceWrites).toEqual([applied ? 'applied 200' : 'not applied'])
      expect(moved).not.toBeNull()
      expect(queued(queuedAtReplay[0]!)).toEqual([['delete', collection.uid, item.uid, item.etag]])
      expect(offlineToasts).toEqual([])
      // The move lets go of the note: a delete of it queued later shows the toast.
      expect(await insertIfNoOutstanding(
        { type: 'delete', collectionType: 'notes', collectionUid: collection.uid, itemUid: item.uid, expectedEtag: item.etag },
        queueGuard(),
      )).toBe(true)
      expect(offlineToasts).toEqual([{ type: 'delete', collectionType: 'notes', itemUid: item.uid }])
    })

    it('a source delete that loses its connection still shows the Saved offline toast', async () => {
      const { collection, item, target } = await shownNote()
      const sourceWrites = answerFirstWrite(collection, 'network', false)

      const moved = await useNoteStore.getState().moveNote(item.uid, target.uid)
      answerNormally()

      expect(sourceWrites).toEqual(['not applied'])
      expect(moved).not.toBeNull()
      expect(queued(await getAll(queueGuard()))).toEqual([['delete', collection.uid, item.uid, item.etag]])
      expect((await getAll(queueGuard())).map((entry) => entry.movedCopy)).toEqual([{ collectionUid: target.uid, itemUid: moved }])
      expect(replayRuns).toEqual([])
      expect(offlineToasts).toEqual([{ type: 'delete', collectionType: 'notes', itemUid: item.uid }])
    })

    it.each(['network', 502] as const)('a note copy whose answer is lost (%s) says the note may be in both notebooks', async (status) => {
      const { account, collection, item, target } = await shownNote()
      const copies = answerFirstWrite(target, status, true)

      const moved = await useNoteStore.getState().moveNote(item.uid, target.uid)
      answerNormally()

      expect(copies).toEqual(['applied 200'])
      expect(moved).toBeNull()
      expect(await liveTexts(account, target)).toEqual([BASE_BODY])
      expect(await serverState(account, collection, item.uid)).toBe(BASE_BODY)
      expect(await getAll(queueGuard())).toEqual([])
      // Not "Please try again": a second move would leave a second copy.
      expect(toastMock.showErrorToast.mock.calls).toEqual([[NOTE_MOVE_UNCONFIRMED, { stay: true }]])
    })

    it('a note copy the server refused is a plain failed move', async () => {
      const { account, item, target } = await shownNote()
      answerFirstWrite(target, 403, false)

      expect(await useNoteStore.getState().moveNote(item.uid, target.uid)).toBeNull()
      answerNormally()

      expect(await liveTexts(account, target)).toEqual([])
      expect(toastMock.showErrorToast.mock.calls).toEqual([[NOTE_MOVE_FAILED]])
    })

    it('a connection lost before the note copy is sent is a plain failed move', async () => {
      const { item, target } = await shownNote()
      const { hostedPlan } = useAuthStore.getState()
      useAuthStore.setState({ hostedPlan: 'free' } as any)
      useFreeSelection.setState({ epoch: getAccountEpoch(), notes: null, usage: {
        revision: 1, storagePercent: 0, editableCollections: [target.uid], ownedCollections: [target.uid], incomingCollections: [],
      } })
      onTestFinished(() => {
        useAuthStore.setState({ hostedPlan } as any)
        useFreeSelection.setState({ epoch: -1, usage: null, notes: null })
      })
      const writes = recordWrites(target)
      // The listing that counts the notes of a Free account comes before the copy is sent.
      const listing = server.holdNext((method, path) => method === 'get' && path.includes(target.uid) && path.endsWith('/item'))
      const moving = useNoteStore.getState().moveNote(item.uid, target.uid)
      await listing.arrived
      listing.release(true)

      expect(await moving).toBeNull()
      expect(writes).toEqual([])
      expect(toastMock.showErrorToast.mock.calls).toEqual([[NOTE_MOVE_FAILED]])
    })

    // A 409 (a source changed after the move was authorized) is web744-destructive.test.ts's own test.
    it.each([403, 404])('takes the copy back when the source delete is refused with %i', async (status) => {
      const { account, collection, item, target } = await shownNote()
      const sourceWrites = answerFirstWrite(collection, status, false)

      const moved = await useNoteStore.getState().moveNote(item.uid, target.uid)
      answerNormally()

      expect(sourceWrites).toEqual(['not applied'])
      expect(moved).toBeNull()
      expect(await liveTexts(account, target)).toEqual([])
      expect(await serverState(account, collection, item.uid)).toBe(BASE_BODY)
      expect(await getAll(queueGuard())).toEqual([])
      expect(replayRuns).toEqual([])
      expect(toastMock.showErrorToast.mock.calls).toEqual([[NOTE_MOVE_FAILED]])
    })

    it.each([
      [502, true],
      [502, false],
      [500, true],
    ])('an obligated note whose source delete answers %i (applied: %s) keeps both, queues nothing and says so', async (status, applied) => {
      const { account, collection, item, target } = await shownNote()
      // An owed reconciliation (#744 section 5): its source delete may never be queued.
      markNoteObligation(item.uid)
      const sourceWrites = answerFirstWrite(collection, status, applied)

      const moved = await useNoteStore.getState().moveNote(item.uid, target.uid)
      answerNormally()

      expect(sourceWrites).toEqual([applied ? 'applied 200' : 'not applied'])
      // The copy is not taken back: a duplicate is possible here, a loss is not.
      expect(await liveTexts(account, target)).toEqual([BASE_BODY])
      expect(await serverState(account, collection, item.uid)).toBe(applied ? 'deleted' : BASE_BODY)
      expect(moved).toBeNull()
      expect(await getAll(queueGuard())).toEqual([])
      expect(replayRuns).toEqual([])
      expect(toastMock.showErrorToast.mock.calls).toEqual([[NOTE_MOVE_UNCONFIRMED, { stay: true }]])
      expect(useNoteStore.getState().notes.map((note) => note.id)).toEqual([item.uid])
    })

    it('an obligated note whose source delete lands but loses its connection stays in the target', async () => {
      const { account, collection, item, target } = await shownNote()
      markNoteObligation(item.uid)
      const sourceWrites = answerFirstWrite(collection, 'network', true)

      const moved = await useNoteStore.getState().moveNote(item.uid, target.uid)
      answerNormally()

      // Precondition: the source delete reached the server and was applied there.
      expect(sourceWrites).toEqual(['applied 200'])
      expect(await serverState(account, collection, item.uid)).toBe('deleted')
      // Before, the copy was taken back and the note was in neither notebook.
      expect(await liveTexts(account, target)).toEqual([BASE_BODY])
      expect(moved).toBeNull()
      expect(await getAll(queueGuard())).toEqual([])
      expect(toastMock.showErrorToast.mock.calls).toEqual([[NOTE_MOVE_UNCONFIRMED, { stay: true }]])
    })

    // The queue refuses the source delete while another entry for the note waits, and the delete may have landed.
    it.each([true, false])('a note with a change already waiting whose source delete loses its connection (applied: %s) keeps both and says so', async (applied) => {
      const { account, collection, item, target } = await shownNote()
      expect(await insertIfNoOutstanding(
        { type: 'delete', collectionType: 'notes', collectionUid: collection.uid, itemUid: item.uid, expectedEtag: item.etag },
        queueGuard(),
      )).toBe(true)
      const sourceWrites = answerFirstWrite(collection, 'network', applied)

      const moved = await useNoteStore.getState().moveNote(item.uid, target.uid)
      answerNormally()

      expect(sourceWrites).toEqual([applied ? 'applied 200' : 'not applied'])
      expect(await serverState(account, collection, item.uid)).toBe(applied ? 'deleted' : BASE_BODY)
      // Before, the copy was taken back, and a delete that had landed left the note in neither notebook.
      expect(await liveTexts(account, target)).toEqual([BASE_BODY])
      expect(moved).toBeNull()
      const waiting = await getAll(queueGuard())
      expect(queued(waiting)).toEqual([['delete', collection.uid, item.uid, item.etag]])
      expect(waiting[0]!.movedCopy).toBeUndefined()
      expect(replayRuns).toEqual([])
      expect(toastMock.showErrorToast.mock.calls).toEqual([[NOTE_MOVE_UNCONFIRMED, { stay: true }]])
    })

    it.each([
      ['a 502 that did not land', 'server'],
      ['a network error', 'offline'],
    ])('a full disk while queuing the source delete after %s keeps both and says so', async (_label, answer) => {
      const { account, collection, item, target } = await shownNote()
      let sourceWrites: string[] = []
      let sourceDelete: { arrived: Promise<void>; release: (networkFailure: boolean) => void } | null = null
      if (answer === 'server') sourceWrites = answerFirstWrite(collection, 502, false)
      else sourceDelete = server.holdNext(isWriteTo(collection))
      const disk = failCommits('QuotaExceededError', { storeName: 'mutations' })

      try {
        const moving = useNoteStore.getState().moveNote(item.uid, target.uid)
        if (sourceDelete) {
          await sourceDelete.arrived
          sourceDelete.release(true)
        }
        expect(await moving).toBeNull()
      } finally {
        disk.restore()
        answerNormally()
      }

      // Preconditions: the source delete did not land, and the queue write met the full disk.
      if (answer === 'server') expect(sourceWrites).toEqual(['not applied'])
      expect(disk.log.map((failure) => failure.storeNames)).toEqual([['mutations']])
      expect(await liveTexts(account, target)).toEqual([BASE_BODY])
      expect(await serverState(account, collection, item.uid)).toBe(BASE_BODY)
      expect(await getAll(queueGuard())).toEqual([])
      expect(toastMock.showErrorToast.mock.calls).toEqual([[NOTE_MOVE_UNCONFIRMED, { stay: true }]])
    })

    it('a queue that refuses the source delete after a 502 keeps both and says so', async () => {
      const { account, collection, item, target } = await shownNote()
      const sourceWrites = answerFirstWrite(collection, 502, false)
      // This account's session ended on this device (in another tab): the queue refuses its writes.
      const uninstallLocks = installLocks()
      try {
        const hold = await holdQueueForSessionEnd(FINGERPRINT, 1000)
        expect(hold).not.toBeNull()
        hold!.release()

        expect(await useNoteStore.getState().moveNote(item.uid, target.uid)).toBeNull()
      } finally {
        uninstallLocks()
        answerNormally()
      }

      expect(sourceWrites).toEqual(['not applied'])
      expect(await liveTexts(account, target)).toEqual([BASE_BODY])
      expect(await serverState(account, collection, item.uid)).toBe(BASE_BODY)
      expect(await getAll(queueGuard())).toEqual([])
      expect(replayRuns).toEqual([])
      // Not "Please try again": a second move would leave a third copy.
      expect(toastMock.showErrorToast.mock.calls).toEqual([[NOTE_MOVE_UNCONFIRMED, { stay: true }]])
    })
  })

  describe('queued deletes on replay', () => {
    it('a queued source delete whose source is already deleted replays as done, with no toast', async () => {
      const { account, collection, item } = await shownNote()
      expect(await insertIfNoOutstanding(
        { type: 'delete', collectionType: 'notes', collectionUid: collection.uid, itemUid: item.uid, expectedEtag: item.etag },
        queueGuard(),
      )).toBe(true)
      await peerDeletes(account, collection, item)
      const statuses = recordWrites(collection)

      await replayAll()

      // Found deleted when read, so no delete is sent: a 409 and the read after it are not needed.
      expect(statuses).toEqual([])
      expect(await serverState(account, collection, item.uid)).toBe('deleted')
      expect(await getAll(queueGuard())).toEqual([])
      expect(toastMock.showErrorToast).not.toHaveBeenCalled()
    })

    it('a queued conditional delete whose item is deleted after replay read it finishes quietly', async () => {
      const { account, collection, item } = await shownNote()
      await insertIfNoOutstanding(
        { type: 'delete', collectionType: 'notes', collectionUid: collection.uid, itemUid: item.uid, expectedEtag: item.etag },
        queueGuard(),
      )
      const statuses = recordWrites(collection)
      const replayDelete = server.holdNext(isWriteTo(collection))

      const replaying = replayAll()
      await replayDelete.arrived
      // Another device's delete (or this move's own, answered late) lands between replay's read and its delete.
      await peerDeletes(account, collection, item)
      replayDelete.release(false)
      await replaying

      // Precondition: the peer delete landed and replay's own delete was answered 409.
      expect(statuses).toEqual([200, 409])
      expect(await serverState(account, collection, item.uid)).toBe('deleted')
      expect(toastMock.showErrorToast).not.toHaveBeenCalled()
      expect(await getAll(queueGuard())).toEqual([])
    })

    it('a queued conditional delete whose item changed after replay read it still says it was restored', async () => {
      const { account, collection, item } = await shownNote()
      await insertIfNoOutstanding(
        { type: 'delete', collectionType: 'notes', collectionUid: collection.uid, itemUid: item.uid, expectedEtag: item.etag },
        queueGuard(),
      )
      const statuses = recordWrites(collection)
      const replayDelete = server.holdNext(isWriteTo(collection))

      const replaying = replayAll()
      await replayDelete.arrived
      await peerWrites(account, collection, item, 'NEWER PEER BODY')
      replayDelete.release(false)
      await replaying

      expect(statuses).toEqual([200, 409])
      expect(await serverState(account, collection, item.uid)).toBe('NEWER PEER BODY')
      expect(toastMock.showErrorToast.mock.calls).toEqual([[`Couldn't delete "${BASE_TITLE}" because it changed after you deleted it. It's been restored.`]])
      expect(await getAll(queueGuard())).toEqual([])
    })
  })

  describe('a queued move delete checks its copy first', () => {
    let linkMoves: ReturnType<typeof vi.fn>

    beforeEach(() => {
      linkMoves = vi.fn()
      onTestFinished(bindNoteContactLinkSync({ refresh: vi.fn(), reset: vi.fn(), moved: linkMoves }))
    })

    /**
     * A note move whose source delete answers 503 without landing, and whose send at once loses its
     * connection: the copy is live in the target, and the source delete waits in the queue.
     */
    async function noteMoveWaiting() {
      const shown = await shownNote()
      const sourceWrites = answerFirstWrite(shown.collection, 503, false)
      const sendAtOnce = server.holdNext(isWriteTo(shown.collection))

      const moved = await useNoteStore.getState().moveNote(shown.item.uid, shown.target.uid)
      await sendAtOnce.arrived
      sendAtOnce.release(true)
      await startedReplay()
      answerNormally()

      // Preconditions: the copy and the original are both live, and the original's delete waits.
      expect(sourceWrites).toEqual(['not applied'])
      const [copy] = await liveItems(shown.account, shown.target)
      expect(copy?.uid).toBe(moved)
      expect(await serverState(shown.account, shown.collection, shown.item.uid)).toBe(BASE_BODY)
      expect(queued(await getAll(queueGuard()))).toEqual([['delete', shown.collection.uid, shown.item.uid, shown.item.etag]])
      // Links stay with the original while its delete waits.
      expect(linkMoves).not.toHaveBeenCalled()
      return { ...shown, copy }
    }

    /**
     * Reads of `collection` are answered with `answer` instead of reaching the server: a status, a
     * lost connection, or ('unlisted') an item list without any item. The statuses of writes to
     * `writes` are recorded.
     */
    function answerReadsOf(collection: any, answer: number | 'network' | 'unlisted', writes: any) {
      const reads: string[] = []
      const statuses: number[] = []
      const isWrite = isWriteTo(writes)
      EtebaseRequest.default = async (url: string, options: any) => {
        const method = String(options?.method ?? 'get').toLowerCase()
        const path = requestPath(url)
        const listing = path.endsWith(`${collection.uid}/item`)
        if (method === 'get' && path.includes(collection.uid) && (answer !== 'unlisted' || listing)) {
          reads.push(path)
          if (answer === 'network') throw new TypeError('Network request failed')
          if (answer === 'unlisted') return respond(200, { data: [], stoken: '1', done: true })
          return respond(answer, { detail: answer === 404 ? 'Not found.' : `Answer ${answer}` })
        }
        const response = await server.handle(url, options)
        if (isWrite(method, path)) statuses.push(response.status)
        return response
      }
      return { reads, statuses }
    }

    /** A queue record written straight into the queue database, as web744-destructive.test.ts does. */
    async function putRawQueueRecord(record: Record<string, unknown>) {
      await getAll(queueGuard())
      const db = await new Promise<IDBDatabase>((resolve, reject) => {
        const request = indexedDB.open('silentsuite-offline-queue')
        request.onsuccess = () => resolve(request.result)
        request.onerror = () => reject(request.error)
      })
      await new Promise<void>((resolve, reject) => {
        const tx = db.transaction('mutations', 'readwrite')
        tx.objectStore('mutations').put(record)
        tx.oncomplete = () => resolve()
        tx.onerror = () => reject(tx.error)
      })
      db.close()
    }

    const linkMove = (collection: any, item: any, target: any, copyUid: string) => ({
      epoch: getAccountEpoch(),
      source: { collectionUid: collection.uid, itemUid: item.uid },
      destination: { collectionUid: target.uid, itemUid: copyUid },
    })

    it('records the copy with the queued source delete, as ids only', async () => {
      const { collection, item, target, copy } = await noteMoveWaiting()

      expect(await getAll(queueGuard())).toEqual([{
        id: expect.any(String),
        type: 'delete',
        collectionType: 'notes',
        collectionUid: collection.uid,
        itemUid: item.uid,
        expectedEtag: item.etag,
        movedCopy: { collectionUid: target.uid, itemUid: copy.uid },
        createdAt: expect.any(Number),
        retryCount: 0,
        status: 'pending',
        accountFingerprint: FINGERPRINT,
      }])
    })

    it('records no copy with the queued take-back of a copy', async () => {
      const { account, collection, item, target } = await shownNote()
      await peerWrites(account, collection, item, 'NEWER PEER BODY')
      // The source delete answers 409, and the take-back of the copy then cannot reach the server.
      server.offlineAfterConflict = true
      expect(await useNoteStore.getState().moveNote(item.uid, target.uid)).toBeNull()
      server.offlineAfterConflict = false
      server.offline = false

      const [copy] = await liveItems(account, target)
      const entries = await getAll(queueGuard())
      expect(queued(entries)).toEqual([['delete', target.uid, copy.uid, copy.etag]])
      expect(entries[0]).not.toHaveProperty('movedCopy')
    })

    it('keeps the original when the copy was deleted before the queued delete is sent', async () => {
      const { account, collection, item, target, copy } = await noteMoveWaiting()
      // The user deletes the duplicate, here or on another device.
      await peerDeletes(account, target, copy)
      const statuses = recordWrites(collection)

      await replayAll()

      expect(statuses).toEqual([])
      expect(await serverState(account, collection, item.uid)).toBe(BASE_BODY)
      expect(await serverState(account, target, copy.uid)).toBe('deleted')
      expect(await getAll(queueGuard())).toEqual([])
      expect(toastMock.showErrorToast).not.toHaveBeenCalled()
      expect(linkMoves).not.toHaveBeenCalled()
    })

    it('keeps the original when the copy\'s notebook was deleted', async () => {
      const { account, collection, item, target } = await noteMoveWaiting()
      const gone = await account.getCollectionManager().fetch(target.uid)
      gone.delete()
      server.replaceCollection(gone)
      const statuses = recordWrites(collection)

      await replayAll()

      expect(statuses).toEqual([])
      expect(await serverState(account, collection, item.uid)).toBe(BASE_BODY)
      expect(await getAll(queueGuard())).toEqual([])
      expect(toastMock.showErrorToast).not.toHaveBeenCalled()
    })

    it.each([
      ['is not found (no longer shared)', 404],
      ['does not list the copy', 'unlisted'],
    ] as const)('keeps the original when the copy\'s notebook %s', async (_label, answer) => {
      const { account, collection, item, target } = await noteMoveWaiting()
      const { reads, statuses } = answerReadsOf(target, answer, collection)

      await replayAll()
      answerNormally()

      expect(reads).not.toEqual([])
      expect(statuses).toEqual([])
      expect(await serverState(account, collection, item.uid)).toBe(BASE_BODY)
      expect(await getAll(queueGuard())).toEqual([])
      expect(toastMock.showErrorToast).not.toHaveBeenCalled()
    })

    it.each([
      [503, 1],
      ['network', 0],
    ] as const)('sends no delete while the copy cannot be read (%s), and deletes the original once it can', async (answer, retries) => {
      const { account, collection, item, target, copy } = await noteMoveWaiting()
      const { reads, statuses } = answerReadsOf(target, answer, collection)

      await replayAll()
      answerNormally()

      expect(reads).not.toEqual([])
      expect(statuses).toEqual([])
      expect(await serverState(account, collection, item.uid)).toBe(BASE_BODY)
      // A server error counts a retry; a lost connection does not.
      expect((await getAll(queueGuard())).map((entry) => [entry.status, entry.retryCount])).toEqual([['pending', retries]])

      await replayAll()

      expect(await serverState(account, collection, item.uid)).toBe('deleted')
      expect(await serverState(account, target, copy.uid)).toBe(BASE_BODY)
      expect(await getAll(queueGuard())).toEqual([])
      expect(toastMock.showErrorToast).not.toHaveBeenCalled()
    })

    it('a queued delete without a recorded copy deletes the original at its revision, as before', async () => {
      const { account, collection, item, target } = await shownNote()
      // Queued by a build before this change: no copy is recorded, and none exists.
      expect(await insertIfNoOutstanding(
        { type: 'delete', collectionType: 'notes', collectionUid: collection.uid, itemUid: item.uid, expectedEtag: item.etag },
        queueGuard(),
      )).toBe(true)
      const statuses = recordWrites(collection)

      await replayAll()

      expect(statuses).toEqual([200])
      expect(await serverState(account, collection, item.uid)).toBe('deleted')
      expect(await liveItems(account, target)).toEqual([])
      expect(await getAll(queueGuard())).toEqual([])
    })

    // Records this app never writes, such as from a damaged or edited queue database.
    it.each([
      ['null', () => null],
      ['without ids', () => ({})],
      ['with an empty id', (target: any) => ({ collectionUid: target.uid, itemUid: '' })],
      ['with ids that are not text', () => ({ collectionUid: 1, itemUid: 2 })],
      ['naming the original itself', (_target: any, collection: any, item: any) => ({ collectionUid: collection.uid, itemUid: item.uid })],
    ])('keeps the original when the recorded copy is %s', async (_label, movedCopy) => {
      const { account, collection, item, target } = await shownNote()
      await putRawQueueRecord({
        id: 'odd-move-delete', type: 'delete', collectionType: 'notes', collectionUid: collection.uid, itemUid: item.uid,
        expectedEtag: item.etag, movedCopy: movedCopy(target, collection, item), createdAt: Date.now(), retryCount: 0,
        status: 'pending', accountFingerprint: FINGERPRINT,
      })
      const statuses = recordWrites(collection)

      await replayAll()

      expect(statuses).toEqual([])
      expect(await serverState(account, collection, item.uid)).toBe(BASE_BODY)
      expect(await getAll(queueGuard())).toEqual([])
      expect(toastMock.showErrorToast).not.toHaveBeenCalled()
      expect(linkMoves).not.toHaveBeenCalled()
    })

    it('sends no delete when the account changes while replay reads the copy', async () => {
      const { account, collection, item, target } = await noteMoveWaiting()
      const statuses = recordWrites(collection)
      const copyRead = server.holdNext((method, path) => method === 'get' && path.includes(target.uid))

      const replaying = replayAll()
      await copyRead.arrived
      bumpAccountEpoch()
      copyRead.release(false)
      await replaying

      expect(statuses).toEqual([])
      expect(await serverState(account, collection, item.uid)).toBe(BASE_BODY)
      expect((await getAll(queueGuard())).map((entry) => [entry.type, entry.status, entry.retryCount])).toEqual([['delete', 'pending', 0]])
      expect(linkMoves).not.toHaveBeenCalled()
    })

    it('keeps the original when a delete of the copy waits behind its own', async () => {
      const { account, collection, item, target, copy } = await noteMoveWaiting()
      // The user deletes the duplicate while the server still fails: that delete waits behind the original's.
      expect(await insertIfNoOutstanding(
        { type: 'delete', collectionType: 'notes', collectionUid: target.uid, itemUid: copy.uid, expectedEtag: copy.etag },
        queueGuard(),
      )).toBe(true)
      const statuses = recordWrites(collection)

      await replayAll()

      expect(statuses).toEqual([])
      expect(await serverState(account, collection, item.uid)).toBe(BASE_BODY)
      expect(await serverState(account, target, copy.uid)).toBe('deleted')
      expect(await getAll(queueGuard())).toEqual([])
      expect(toastMock.showErrorToast).not.toHaveBeenCalled()
      expect(linkMoves).not.toHaveBeenCalled()
    })

    it('keeps the original when a delete of the copy is queued while replay reads the copy', async () => {
      const { account, collection, item, target, copy } = await noteMoveWaiting()
      const statuses = recordWrites(collection)
      // The last read before the delete: the listing of the copy's notebook.
      const copyListing = server.holdNext((method, path) => method === 'get' && path.endsWith(`${target.uid}/item`))

      const replaying = replayAll()
      await copyListing.arrived
      // Another tab deletes the duplicate meanwhile: that delete waits behind the original's.
      expect(await insertIfNoOutstanding(
        { type: 'delete', collectionType: 'notes', collectionUid: target.uid, itemUid: copy.uid, expectedEtag: copy.etag },
        queueGuard(),
      )).toBe(true)
      copyListing.release(false)
      await replaying
      await replayAll()

      expect(statuses).toEqual([])
      expect(await serverState(account, collection, item.uid)).toBe(BASE_BODY)
      expect(await serverState(account, target, copy.uid)).toBe('deleted')
      expect(await getAll(queueGuard())).toEqual([])
      expect(toastMock.showErrorToast).not.toHaveBeenCalled()
      expect(linkMoves).not.toHaveBeenCalled()
    })

    it('keeps the original when a delete of the copy failed and waits for the user', async () => {
      const { account, collection, item, target, copy } = await noteMoveWaiting()
      // The user deleted the duplicate and that delete ran out of retries: it waits for Retry or Discard.
      await putRawQueueRecord({
        id: 'failed-copy-delete', type: 'delete', collectionType: 'notes', collectionUid: target.uid, itemUid: copy.uid,
        expectedEtag: copy.etag, createdAt: Date.now() + 1, retryCount: 3, status: 'failed', accountFingerprint: FINGERPRINT,
      })
      const statuses = recordWrites(collection)
      const recordingWrites = EtebaseRequest.default
      const copyReads: string[] = []
      EtebaseRequest.default = async (url: string, options: any) => {
        const path = requestPath(url)
        if (String(options?.method ?? 'get').toLowerCase() === 'get' && path.includes(target.uid)) copyReads.push(path)
        return recordingWrites(url, options)
      }

      await replayAll()

      // The waiting delete decides it: nothing of the copy's notebook is read.
      expect(copyReads).toEqual([])
      expect(statuses).toEqual([])
      expect(await serverState(account, collection, item.uid)).toBe(BASE_BODY)
      expect(await serverState(account, target, copy.uid)).toBe(BASE_BODY)
      expect((await getAll(queueGuard())).map((entry) => [entry.id, entry.status])).toEqual([['failed-copy-delete', 'failed']])
      expect(toastMock.showErrorToast).not.toHaveBeenCalled()
      expect(linkMoves).not.toHaveBeenCalled()
    })

    it('moves the note\'s links to the copy once replay deletes the original', async () => {
      const { account, collection, item, target } = await shownNote()
      const sourceWrites = answerFirstWrite(collection, 503, false)

      const moved = await useNoteStore.getState().moveNote(item.uid, target.uid)
      await startedReplay()
      answerNormally()

      expect(sourceWrites).toEqual(['not applied'])
      expect(await serverState(account, collection, item.uid)).toBe('deleted')
      expect(linkMoves).toHaveBeenCalledExactlyOnceWith(linkMove(collection, item, target, moved!))
    })

    it('moves the note\'s links to the copy when replay finds the original already deleted', async () => {
      const { account, collection, item, target } = await shownNote()
      const sourceWrites = answerFirstWrite(collection, 502, true)

      const moved = await useNoteStore.getState().moveNote(item.uid, target.uid)
      await startedReplay()
      answerNormally()

      expect(sourceWrites).toEqual(['applied 200'])
      expect(await serverState(account, collection, item.uid)).toBe('deleted')
      expect(linkMoves).toHaveBeenCalledExactlyOnceWith(linkMove(collection, item, target, moved!))
    })

    it('moves the note\'s links to the copy when the original is deleted after replay read it', async () => {
      const { account, collection, item, target, copy } = await noteMoveWaiting()
      const statuses = recordWrites(collection)
      const replayDelete = server.holdNext(isWriteTo(collection))

      const replaying = replayAll()
      await replayDelete.arrived
      // The move's own first delete, answered late, or another device's lands first.
      await peerDeletes(account, collection, item)
      replayDelete.release(false)
      await replaying

      expect(statuses).toEqual([200, 409])
      expect(await serverState(account, collection, item.uid)).toBe('deleted')
      expect(await getAll(queueGuard())).toEqual([])
      expect(linkMoves).toHaveBeenCalledExactlyOnceWith(linkMove(collection, item, target, copy.uid))
    })

    it('finishes a delete whose original is already deleted when the copy cannot be read, and moves no links', async () => {
      const { account, collection, item, target } = await noteMoveWaiting()
      await peerDeletes(account, collection, item)
      const { reads } = answerReadsOf(target, 503, collection)

      await replayAll()
      answerNormally()

      // The server already holds the end state: the copy read decides only the links.
      expect(reads).not.toEqual([])
      expect(await getAll(queueGuard())).toEqual([])
      expect(toastMock.showErrorToast).not.toHaveBeenCalled()
      expect(linkMoves).not.toHaveBeenCalled()
    })

    it('keeps a delete whose original is already deleted while the copy read loses its connection, and moves the links next time', async () => {
      const { account, collection, item, target, copy } = await noteMoveWaiting()
      await peerDeletes(account, collection, item)
      const { reads } = answerReadsOf(target, 'network', collection)

      await replayAll()
      answerNormally()

      expect(reads).not.toEqual([])
      expect((await getAll(queueGuard())).map((entry) => [entry.status, entry.retryCount])).toEqual([['pending', 0]])
      expect(linkMoves).not.toHaveBeenCalled()

      await replayAll()

      expect(await getAll(queueGuard())).toEqual([])
      expect(linkMoves).toHaveBeenCalledExactlyOnceWith(linkMove(collection, item, target, copy.uid))
    })

    it('moves no links when the original is already deleted and the copy is gone', async () => {
      const { account, collection, item, target, copy } = await noteMoveWaiting()
      await peerDeletes(account, collection, item)
      await peerDeletes(account, target, copy)

      await replayAll()

      expect(await getAll(queueGuard())).toEqual([])
      expect(toastMock.showErrorToast).not.toHaveBeenCalled()
      expect(linkMoves).not.toHaveBeenCalled()
    })

    it('moves no links when the original changed after replay read it', async () => {
      const { account, collection, item } = await noteMoveWaiting()
      const statuses = recordWrites(collection)
      const replayDelete = server.holdNext(isWriteTo(collection))

      const replaying = replayAll()
      await replayDelete.arrived
      await peerWrites(account, collection, item, 'NEWER PEER BODY')
      replayDelete.release(false)
      await replaying

      expect(statuses).toEqual([200, 409])
      expect(await serverState(account, collection, item.uid)).toBe('NEWER PEER BODY')
      expect(toastMock.showErrorToast.mock.calls).toEqual([[`Couldn't delete "${BASE_TITLE}" because it changed after you deleted it. It's been restored.`]])
      expect(linkMoves).not.toHaveBeenCalled()
    })

    it.each([false, true])('reports a committed calendar move only to an opted-in listener (%s)', async (enabled) => {
      onTestFinished(bindNoteContactLinkSync({ refresh: vi.fn(), reset: vi.fn(), moved: linkMoves, allDomains: () => enabled }))
      const { account, source, target, item } = await shownEvent()
      answerFirstWrite(source, 503, false)

      await useCalendarStore.getState().updateEvent(item.uid, { calendarId: target.uid })
      await startedReplay()
      answerNormally()

      expect(await serverState(account, source, item.uid)).toBe('deleted')
      if (!enabled) expect(linkMoves).not.toHaveBeenCalled()
      else expect(linkMoves).toHaveBeenCalledExactlyOnceWith({
        epoch: getAccountEpoch(), domain: 'calendar',
        source: { collectionUid: source.uid, itemUid: item.uid },
        destination: { collectionUid: target.uid, itemUid: expect.any(String) },
      })
    })
  })

  describe('calendar moves', () => {
    async function liveEventCount(account: any, collection: any): Promise<number> {
      return (await liveTexts(account, collection)).length
    }

    it.each(['before', 'after the read'] as const)('keeps the event when its new calendar was deleted elsewhere (%s)', async (when) => {
      const { account, source, target, item, content } = await shownEvent()

      await moveIntoDeleted(account, target, when, () => useCalendarStore.getState().updateEvent(item.uid, { calendarId: target.uid }))

      expect(await serverState(account, source, item.uid)).toBe(content)
      expect(await liveEventCount(account, target)).toBe(0)
      expect(useCalendarStore.getState().events.map((event) => [event.id, event.calendarId])).toEqual([[item.uid, source.uid]])
      expect(await getAll(queueGuard())).toEqual([])
      expect(toastMock.showErrorToast).toHaveBeenCalledWith('Failed to move event. Please try again.')
    })

    it('a single event move whose source delete lands but answers 502 keeps the event in the new calendar and sends the delete at once', async () => {
      const { account, source, target, item } = await shownEvent()
      const sourceWrites = answerFirstWrite(source, 502, true)

      await useCalendarStore.getState().updateEvent(item.uid, { calendarId: target.uid })
      answerNormally()

      expect(sourceWrites).toEqual(['applied 200'])
      expect(await serverState(account, source, item.uid)).toBe('deleted')
      // The new copy stays: before, it was deleted and the event was in neither calendar.
      expect(await liveEventCount(account, target)).toBe(1)
      const [shown] = useCalendarStore.getState().events
      expect([shown?.calendarId, shown?.id === item.uid]).toEqual([target.uid, false])
      await startedReplay()
      // Queued at the revision the move was asked at, as a note move's is.
      expect(queued(queuedAtReplay[0]!)).toEqual([['delete', source.uid, item.uid, item.etag]])
      expect(await getAll(queueGuard())).toEqual([])
      expect(toastMock.showErrorToast).not.toHaveBeenCalled()
      // Sent at once, not saved offline.
      expect(offlineToasts).toEqual([])
    })

    it('a single event move whose source delete answers 503 without landing deletes the source at once', async () => {
      const { account, source, target, item } = await shownEvent()
      const sourceWrites = answerFirstWrite(source, 503, false)

      await useCalendarStore.getState().updateEvent(item.uid, { calendarId: target.uid })
      answerNormally()

      expect(sourceWrites).toEqual(['not applied'])
      expect(await liveEventCount(account, target)).toBe(1)
      await startedReplay()
      const [copy] = await liveItems(account, target)
      expect(queuedAtReplay[0]!.map((entry) => entry.movedCopy)).toEqual([{ collectionUid: target.uid, itemUid: copy.uid }])
      expect(await serverState(account, source, item.uid)).toBe('deleted')
      expect(await getAll(queueGuard())).toEqual([])
      expect(toastMock.showErrorToast).not.toHaveBeenCalled()
    })

    it('a single event move whose source delete answers 503 keeps an edit made before the queued delete is sent', async () => {
      const { account, source, target, item, event } = await shownEvent()
      const sourceWrites = answerFirstWrite(source, 503, false)
      // The send at once loses its connection, so the delete stays queued and the event shows
      // in its old calendar again, where another device edits it.
      const sendAtOnce = server.holdNext(isWriteTo(source))

      await useCalendarStore.getState().updateEvent(item.uid, { calendarId: target.uid })
      await sendAtOnce.arrived
      sendAtOnce.release(true)
      await startedReplay()
      answerNormally()
      expect(sourceWrites).toEqual(['not applied'])
      expect(queued(await getAll(queueGuard()))).toEqual([['delete', source.uid, item.uid, item.etag]])
      const peerContent = serializeCalendarEvent({ ...event, title: 'Peer title' })
      await peerWrites(account, source, item, peerContent)

      await replayAll()

      // The edit stays: the event is in both calendars, and the user is told.
      expect(await serverState(account, source, item.uid)).toBe(peerContent)
      expect(await liveEventCount(account, target)).toBe(1)
      expect(await getAll(queueGuard())).toEqual([])
      expect(toastMock.showErrorToast.mock.calls).toEqual([[EVENT_RESTORED]])
    })

    it('a single event move whose source delete answers 503 keeps both when another tab\'s edit of the event waits', async () => {
      const { account, source, target, item, event } = await shownEvent()
      // Another tab edits the event while the connection is lost; this tab still shows the old text.
      const otherTabContent = serializeCalendarEvent({ ...event, title: 'Other tab title' })
      server.offline = true
      expect(await useEtebaseStore.getState().updateItem('calendar', item.uid, otherTabContent, { persistEncryptedOfflineContent: true })).toBe('queued')
      server.offline = false
      expect(queued(await getAll(queueGuard()))).toEqual([['update', source.uid, item.uid, item.etag]])
      const sourceWrites = answerFirstWrite(source, 503, false)

      await useCalendarStore.getState().updateEvent(item.uid, { calendarId: target.uid })
      answerNormally()

      // The source delete is not merged into the waiting edit: both stay, and the user is told.
      expect(sourceWrites).toEqual(['not applied'])
      expect(await liveTexts(account, target)).toEqual([expect.stringContaining('SUMMARY:Planning\r\n')])
      expect(queued(await getAll(queueGuard()))).toEqual([['update', source.uid, item.uid, item.etag]])
      expect(toastMock.showErrorToast.mock.calls[0]).toEqual([EVENT_MOVE_UNCONFIRMED, { stay: true }])
      expect(replayRuns).toEqual([])

      await replayAll()

      // The other tab's edit reaches the server; the copy holds what this tab showed.
      expect(await serverState(account, source, item.uid)).toBe(otherTabContent)
      expect(await liveTexts(account, target)).toEqual([expect.stringContaining('SUMMARY:Planning\r\n')])
      expect(await getAll(queueGuard())).toEqual([])
    })

    it('a single event move whose source delete answers 503 at an unknown revision keeps both and says so', async () => {
      const { account, source, target, item, content } = await shownEvent()
      // A cached item whose saved revision is not known: no revision to queue the delete at.
      item.encryptedItem.lastEtag = null
      const sourceWrites = answerFirstWrite(source, 503, false)

      await useCalendarStore.getState().updateEvent(item.uid, { calendarId: target.uid })
      answerNormally()

      expect(sourceWrites).toEqual(['not applied'])
      expect(await liveEventCount(account, target)).toBe(1)
      expect(await serverState(account, source, item.uid)).toBe(content)
      expect(await getAll(queueGuard())).toEqual([])
      expect(replayRuns).toEqual([])
      // The calendar store adds its own "Failed to save event" after a move that returns nothing;
      // that second message is a separate issue.
      expect(toastMock.showErrorToast.mock.calls[0]).toEqual([EVENT_MOVE_UNCONFIRMED, { stay: true }])
    })

    it.each([409, 403])('a single event move whose source delete is refused with %i deletes the copy as before', async (status) => {
      const { account, source, target, item, content } = await shownEvent()
      const sourceWrites = answerFirstWrite(source, status, false)

      await useCalendarStore.getState().updateEvent(item.uid, { calendarId: target.uid })
      answerNormally()

      expect(sourceWrites).toEqual(['not applied'])
      expect(await liveEventCount(account, target)).toBe(0)
      expect(await serverState(account, source, item.uid)).toBe(content)
      expect(await getAll(queueGuard())).toEqual([])
      expect(replayRuns).toEqual([])
    })

    it('a single event move whose source delete is refused and whose copy cannot be deleted says both may be there', async () => {
      const { account, source, target, item, content } = await shownEvent()
      let targetWrites = 0
      EtebaseRequest.default = async (url: string, options: any) => {
        const method = String(options?.method ?? 'get').toLowerCase()
        if (isWriteTo(source)(method, requestPath(url))) return respond(403, { detail: 'Answer 403' })
        if (isWriteTo(target)(method, requestPath(url)) && (targetWrites += 1) > 1) return respond(502, { detail: 'Answer 502' })
        return server.handle(url, options)
      }

      await useCalendarStore.getState().updateEvent(item.uid, { calendarId: target.uid })
      answerNormally()

      expect(targetWrites).toBe(2)
      const copies = await liveItems(account, target)
      expect(copies).toHaveLength(1)
      const [copy] = copies
      expect(queued(await getAll(queueGuard()))).toEqual([['delete', target.uid, copy.uid, copy.etag]])
      expect(await serverState(account, source, item.uid)).toBe(content)
      expect(toastMock.showErrorToast.mock.calls[0]).toEqual([EVENT_MOVE_UNCONFIRMED, { stay: true }])

      await replayAll()
      expect(await liveEventCount(account, target)).toBe(0)
      expect(await serverState(account, source, item.uid)).toBe(content)
    })

    // A scoped series edit saves both parts in the source calendar, then moves the new part.
    it.each([
      [502, true],
      ['network', true],
      ['network', false],
    ] as const)('a scoped series move whose source delete answers %s (applied: %s) keeps the new part in the target', async (answer, applied) => {
      const { account, source, target, item, event } = await shownEvent()
      // The first write to the source saves both parts; the second is the move's source delete.
      const sourceWrites = answerFirstWrite(source, answer, applied, 1)
      const copyContent = serializeCalendarEvent({ ...event, uid: 'vevent-move-part', title: 'Planning from June' })

      const result = await useEtebaseStore.getState().saveScopedCalendarEdit({
        masterUid: item.uid,
        baseRevision: item.etag,
        sourceCalendarUid: source.uid,
        targetCalendarUid: target.uid,
        masterContent: serializeCalendarEvent({ ...event, title: 'Planning until May' }),
        copyContent,
        intent: 'this-and-following',
      })
      answerNormally()

      expect(sourceWrites).toEqual([applied ? 'applied 200' : 'not applied'])
      // The new part stays in the target: before, a lost answer after a delete that landed took it
      // back there too, and that part of the series was in neither calendar.
      expect(await liveTexts(account, target)).toEqual([copyContent])
      if (result.kind !== 'saved') throw new Error(`scoped edit ${result.kind}`)
      expect(await serverState(account, source, result.copy.uid)).toBe(applied ? 'deleted' : copyContent)
      // Not confirmed: the caller keeps saying "The move could not be confirmed", which stays true.
      expect([result.moveUnconfirmed, result.copy.collectionUid]).toEqual([true, source.uid])
      expect(await getAll(queueGuard())).toEqual([])
      expect(replayRuns).toEqual([])
      expect(toastMock.showErrorToast).not.toHaveBeenCalled()
    })

    it('an offline single event move queues its source delete at the shown revision, so replay keeps a newer edit', async () => {
      const { account, source, target, item, event } = await shownEvent()
      // An offline-copy session whose collections were discovered: deleteProof records revisions.
      useEtebaseStore.setState({ offlineReplayBlocked: false })
      const sourceDelete = server.holdNext(isWriteTo(source))

      const saving = useCalendarStore.getState().updateEvent(item.uid, { calendarId: target.uid })
      await sourceDelete.arrived
      server.offline = true
      sourceDelete.release(true)
      await saving
      server.offline = false

      expect(queued(await getAll(queueGuard()))).toEqual([['delete', source.uid, item.uid, item.etag]])
      expect(useEtebaseStore.getState().itemCache.get(item.uid)?.isDeleted).toBe(false)
      const peerContent = serializeCalendarEvent({ ...event, title: 'Peer title' })
      await peerWrites(account, source, item, peerContent)

      await replayAll()

      expect(await serverState(account, source, item.uid)).toBe(peerContent)
      expect(await liveEventCount(account, target)).toBe(1)
      expect(await getAll(queueGuard())).toEqual([])
    })

    it('an offline single event move keeps the event when its copy was deleted', async () => {
      const { account, source, target, item, content } = await shownEvent()
      const sourceDelete = server.holdNext(isWriteTo(source))

      const saving = useCalendarStore.getState().updateEvent(item.uid, { calendarId: target.uid })
      await sourceDelete.arrived
      server.offline = true
      sourceDelete.release(true)
      await saving
      server.offline = false

      expect(queued(await getAll(queueGuard()))).toEqual([['delete', source.uid, item.uid, item.etag]])
      const [copy] = await liveItems(account, target)
      expect((await getAll(queueGuard())).map((entry) => entry.movedCopy)).toEqual([{ collectionUid: target.uid, itemUid: copy.uid }])
      await peerDeletes(account, target, copy)
      const statuses = recordWrites(source)

      await replayAll()

      expect(statuses).toEqual([])
      expect(await serverState(account, source, item.uid)).toBe(content)
      expect(await getAll(queueGuard())).toEqual([])
    })
  })

  describe('task moves', () => {
    const TASK_MOVE_UNCONFIRMED = 'Move not confirmed: the task may be in both task lists. Check after the next sync.'
    // A repeating task with a reminder and a property this app does not know.
    const CONTENT = [
      'BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//Other app//EN',
      'BEGIN:VTODO', 'UID:vtodo-move', 'SUMMARY:Water plants', 'STATUS:NEEDS-ACTION',
      'DTSTART;VALUE=DATE:20260601', 'DUE;VALUE=DATE:20260601', 'RRULE:FREQ=WEEKLY', 'X-OTHER-APP:kept',
      'BEGIN:VALARM', 'ACTION:DISPLAY', 'DESCRIPTION:Water plants', 'TRIGGER:-PT15M', 'END:VALARM',
      'END:VTODO', 'END:VCALENDAR',
    ].join('\r\n')

    async function shownTask(content = CONTENT) {
      const { account } = await makeSavedNote('unused', '')
      const collectionManager = account.getCollectionManager()
      const source = await collectionManager.create('etebase.vtodo', { name: 'Home', mtime: 1 }, '')
      source.encryptedCollection.__markSaved()
      const target = await collectionManager.create('etebase.vtodo', { name: 'Work', mtime: 1 }, '')
      target.encryptedCollection.__markSaved()
      const item = await collectionManager.getItemManager(source).create({ mtime: 1 }, content)
      item.encryptedItem.__markSaved()
      server.seed(source, [item])
      server.seed(target, [])
      useEtebaseStore.setState(useEtebaseStore.getInitialState(), true)
      useEtebaseStore.setState({
        account,
        accountFingerprint: FINGERPRINT,
        collections: { calendar: [], tasks: [source, target], contacts: [], notes: [], preferences: [] },
        itemCache: new Map([[item.uid, item]]),
        itemTypeMap: new Map([[item.uid, 'tasks']]),
        itemCollectionMap: new Map([[item.uid, source.uid]]),
        domainLoadState: { calendar: 'loaded', tasks: 'loaded', contacts: 'loaded', notes: 'loaded', preferences: 'unknown' },
        isInitialized: true,
        syncEngine: null,
      } as any)
      useTaskListStore.setState({ lists: [source, target].map((list, index) => (
        { id: list.uid, name: `List ${index}`, color: '#fff', visible: true, accessLevel: 2 })) })
      useTaskStore.setState({ tasks: [{ ...deserializeTask(content), id: item.uid, listId: source.uid }] })
      return { account, source, target, item }
    }

    const move = (item: any, target: any, patch?: { title: string }) => useTaskStore.getState().moveTask(item.uid, target.uid, patch)

    /** Nothing moved: the original is as it was, and the target holds no live copy. */
    async function expectUnmoved({ account, source, target, item }: Awaited<ReturnType<typeof shownTask>>, content = CONTENT) {
      expect(await serverState(account, source, item.uid)).toBe(content)
      expect(await liveTexts(account, target)).toEqual([])
      expect(useTaskStore.getState().tasks.map((task) => [task.id, task.listId])).toEqual([[item.uid, source.uid]])
    }

    it('moves a repeating task with its reminder and unknown fields unchanged', async () => {
      const { account, source, target, item } = await shownTask()

      expect(await move(item, target)).toBe('moved')

      expect(await liveTexts(account, target)).toEqual([CONTENT])
      expect(await serverState(account, source, item.uid)).toBe('deleted')
      const [copy] = await liveItems(account, target)
      expect(useTaskStore.getState().tasks.map((task) => [task.id, task.uid, task.listId])).toEqual([[copy.uid, 'vtodo-move', target.uid]])
      expect(toastMock.showErrorToast).not.toHaveBeenCalled()
    })

    it('moves the task together with edits made in the editor', async () => {
      const { account, target, item } = await shownTask()

      expect(await move(item, target, { title: 'Water all plants' })).toBe('moved')

      const [text] = await liveTexts(account, target)
      expect(text).toContain('SUMMARY:Water all plants')
      for (const line of ['RRULE:FREQ=WEEKLY', 'X-OTHER-APP:kept', 'TRIGGER:-PT15M', 'UID:vtodo-move']) expect(text).toContain(line)
      expect(useTaskStore.getState().tasks[0]?.title).toBe('Water all plants')
    })

    it.each(['before', 'after the read'] as const)('keeps the task when its new list was deleted elsewhere (%s)', async (when) => {
      const shown = await shownTask()

      expect(await moveIntoDeleted(shown.account, shown.target, when, () => move(shown.item, shown.target))).toBe('failed')

      await expectUnmoved(shown)
      expect(await getAll(queueGuard())).toEqual([])
    })

    it('keeps the task in its list when the copy is refused', async () => {
      const shown = await shownTask()
      answerFirstWrite(shown.target, 403, false)

      expect(await move(shown.item, shown.target)).toBe('failed')
      answerNormally()

      await expectUnmoved(shown)
    })

    it.each([[502, true], ['network', true], ['network', false]] as const)('says so when the copy is answered with %s (applied: %s), and keeps the original', async (answer, applied) => {
      const { account, source, target, item } = await shownTask()
      answerFirstWrite(target, answer, applied)

      expect(await move(item, target)).toBe('copy-unknown')
      answerNormally()

      expect(await serverState(account, source, item.uid)).toBe(CONTENT)
      expect(await liveTexts(account, target)).toEqual(applied ? [CONTENT] : [])
      expect(useTaskStore.getState().tasks.map((task) => task.id)).toEqual([item.uid])
    })

    it('takes the copy back when the delete of the original is refused', async () => {
      const shown = await shownTask()
      answerFirstWrite(shown.source, 403, false)

      expect(await move(shown.item, shown.target)).toBe('failed')
      answerNormally()

      await expectUnmoved(shown)
      expect(await getAll(queueGuard())).toEqual([])
    })

    it.each([403, 409])('says both may be there when the delete of the original is refused with %i and the copy cannot be taken back', async (status) => {
      const { account, source, target, item } = await shownTask()
      // The first write to the target saves the copy; the second would take it back.
      const sourceWrites: string[] = []
      const targetWrites: string[] = []
      EtebaseRequest.default = async (url: string, options: any) => {
        const method = String(options?.method ?? 'get').toLowerCase()
        if (isWriteTo(source)(method, requestPath(url))) {
          sourceWrites.push('refused')
          return respond(status, { detail: `Answer ${status}` })
        }
        if (isWriteTo(target)(method, requestPath(url)) && targetWrites.push('sent') > 1) return respond(502, { detail: 'Answer 502' })
        return server.handle(url, options)
      }
      const disk = failCommits('QuotaExceededError', { storeName: 'mutations' })
      onTestFinished(() => disk.restore())

      expect(await move(item, target)).toBe('kept-both')
      answerNormally()

      expect([sourceWrites.length, targetWrites.length]).toEqual([1, 2])
      expect(await liveTexts(account, target)).toEqual([CONTENT])
      expect(await serverState(account, source, item.uid)).toBe(CONTENT)
      expect(toastMock.showErrorToast.mock.calls).toEqual([[TASK_MOVE_UNCONFIRMED, { stay: true }]])
    })

    it('says both may be there when the copy changed before it could be taken back', async () => {
      const { account, source, target, item } = await shownTask()
      const changed = CONTENT.replace('Water plants', 'Water the garden')
      EtebaseRequest.default = async (url: string, options: any) => {
        if (!isWriteTo(source)(String(options?.method ?? 'get').toLowerCase(), requestPath(url))) return server.handle(url, options)
        // Another device edits the copy while the delete of the original is on its way.
        answerNormally()
        const [copy] = await liveItems(account, target)
        await peerWrites(account, target, copy, changed)
        return respond(403, { detail: 'Answer 403' })
      }

      expect(await move(item, target)).toBe('kept-both')

      expect(await liveTexts(account, target)).toEqual([changed])
      expect(await serverState(account, source, item.uid)).toBe(CONTENT)
      expect(toastMock.showErrorToast.mock.calls).toEqual([[TASK_MOVE_UNCONFIRMED, { stay: true }]])
    })

    it('says the task was not moved when the copy is taken back later', async () => {
      const { account, source, target, item } = await shownTask()
      let targetWrites = 0
      EtebaseRequest.default = async (url: string, options: any) => {
        const method = String(options?.method ?? 'get').toLowerCase()
        if (isWriteTo(source)(method, requestPath(url))) return respond(403, { detail: 'Answer 403' })
        if (isWriteTo(target)(method, requestPath(url)) && (targetWrites += 1) > 1) return respond(502, { detail: 'Answer 502' })
        return server.handle(url, options)
      }

      expect(await move(item, target)).toBe('failed')
      answerNormally()
      await replayAll()

      expect(await liveTexts(account, target)).toEqual([])
      expect(await serverState(account, source, item.uid)).toBe(CONTENT)
      expect(toastMock.showErrorToast).not.toHaveBeenCalled()
    })

    it.each([true, false])('finishes the move when the delete of the original gets no answer (applied: %s)', async (applied) => {
      const { account, source, target, item } = await shownTask()
      answerFirstWrite(source, 502, applied)

      expect(await move(item, target)).toBe('moved')
      answerNormally()
      await startedReplay()

      expect(await liveTexts(account, target)).toEqual([CONTENT])
      expect(await serverState(account, source, item.uid)).toBe('deleted')
      expect(useTaskStore.getState().tasks.map((task) => task.listId)).toEqual([target.uid])
    })

    it('keeps both and says so when the unanswered delete cannot be queued', async () => {
      const { account, source, target, item } = await shownTask()
      answerFirstWrite(source, 502, false)
      const disk = failCommits('QuotaExceededError', { storeName: 'mutations' })
      onTestFinished(() => disk.restore())

      expect(await move(item, target)).toBe('kept-both')
      answerNormally()

      expect(await liveTexts(account, target)).toEqual([CONTENT])
      expect(await serverState(account, source, item.uid)).toBe(CONTENT)
      expect(toastMock.showErrorToast).toHaveBeenCalledWith(TASK_MOVE_UNCONFIRMED, { stay: true })
    })

    it('does not move an original another device changed', async () => {
      const shown = await shownTask()
      const changed = CONTENT.replace('Water plants', 'Water the garden')
      await peerWrites(shown.account, shown.source, shown.item, changed)

      expect(await move(shown.item, shown.target)).toBe('failed')

      await expectUnmoved(shown, changed)
    })

    it('sends nothing while an edit of the task is not saved yet', async () => {
      const shown = await shownTask()
      const writes = recordWrites(shown.target)
      useTaskStore.setState((state) => ({ tasks: state.tasks.map((task) => ({ ...task, completed: true, status: 'completed' as const })) }))
      expect(await move(shown.item, shown.target)).toBe('failed')

      useTaskStore.setState({ tasks: [{ ...deserializeTask(CONTENT), id: shown.item.uid, listId: shown.source.uid }] })
      _setEncryptedQueuePersistenceAvailableForTests(true)
      onTestFinished(() => _setEncryptedQueuePersistenceAvailableForTests(false))
      await insertIfNoOutstanding({ type: 'update', collectionType: 'tasks', collectionUid: shown.source.uid, itemUid: shown.item.uid, content: CONTENT }, queueGuard())
      expect(await move(shown.item, shown.target)).toBe('failed')

      expect(writes).toEqual([])
      await expectUnmoved(shown)
    })

    it('sends nothing to or from a read-only list, or to a paused one', async () => {
      const shown = await shownTask()
      const writes = recordWrites(shown.target)
      const { lists } = useTaskListStore.getState()
      for (const readOnly of [0, 1]) {
        useTaskListStore.setState({ lists: lists.map((list, index) => (index === readOnly ? { ...list, accessLevel: 0 } : list)) })
        expect(await move(shown.item, shown.target)).toBe('failed')
      }
      useTaskListStore.setState({ lists })
      const { hostedPlan } = useAuthStore.getState()
      useAuthStore.setState({ hostedPlan: 'free' } as any)
      useFreeSelection.setState({ epoch: getAccountEpoch(), notes: null, usage: {
        revision: 1, storagePercent: 0, editableCollections: [shown.source.uid],
        ownedCollections: [shown.source.uid, shown.target.uid], incomingCollections: [],
      } })
      onTestFinished(() => {
        useAuthStore.setState({ hostedPlan } as any)
        useFreeSelection.setState({ epoch: -1, usage: null, notes: null })
      })
      expect(await move(shown.item, shown.target)).toBe('failed')

      expect(writes).toEqual([])
      await expectUnmoved(shown)
    })

    it('does not move a task that has a subtask, or the subtask', async () => {
      const shown = await shownTask()
      const [parent] = useTaskStore.getState().tasks
      const child = { ...parent!, id: 'child-item', uid: 'vtodo-child', unknownProperties: ['RELATED-TO;RELTYPE=PARENT:vtodo-move'] }
      useTaskStore.setState({ tasks: [parent!, child] })

      expect(await move(shown.item, shown.target)).toBe('linked')
      expect(await useTaskStore.getState().moveTask('child-item', shown.target.uid)).toBe('linked')

      useTaskStore.setState({ tasks: [parent!] })
      await expectUnmoved(shown)
    })

    it('moves a subtask alone and drops its parent in the same write while subtasks are on', async () => {
      const { account, source, target, item } = await shownTask(CONTENT.replace('X-OTHER-APP:kept', 'X-OTHER-APP:kept\r\nRELATED-TO;RELTYPE=PARENT:elsewhere'))
      useExperimentalStore.setState({ hydrated: true, subtasksAccounts: [FINGERPRINT] })
      onTestFinished(() => { useExperimentalStore.setState({ hydrated: false, subtasksAccounts: [] }) })

      expect(await move(item, target)).toBe('moved')

      const [text] = await liveTexts(account, target)
      expect(text).not.toContain('RELATED-TO')
      for (const line of ['RRULE:FREQ=WEEKLY', 'X-OTHER-APP:kept', 'UID:vtodo-move']) expect(text).toContain(line)
      expect(await serverState(account, source, item.uid)).toBe('deleted')
      expect(useTaskStore.getState().tasks[0]?.unknownProperties).not.toContain('RELATED-TO;RELTYPE=PARENT:elsewhere')
    })

    it('sends and queues nothing while the browser is offline', async () => {
      const shown = await shownTask()
      const online = Object.getOwnPropertyDescriptor(globalThis.navigator, 'onLine')!
      Object.defineProperty(globalThis.navigator, 'onLine', { configurable: true, get: () => false })
      onTestFinished(() => { Object.defineProperty(globalThis.navigator, 'onLine', online) })

      expect(await move(shown.item, shown.target)).toBe('offline')

      await expectUnmoved(shown)
      expect(await getAll(queueGuard())).toEqual([])
    })
  })
})

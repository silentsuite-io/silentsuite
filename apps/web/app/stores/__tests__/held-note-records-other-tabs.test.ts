// @vitest-environment node
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

/**
 * Tabs of one browser that hold text for the same note (#1113 D1 held records).
 * Each tab is a fresh module graph (vi.resetModules()), so each has its own page
 * memory, while all of them share IndexedDB (fake-indexeddb), the Etebase SDK
 * (CommonJS, outside Vitest's module graph), the server stub, an in-memory
 * BroadcastChannel, named Web Locks and one jsdom window for the leave prompt.
 * A tab's close() ends its page memory and database connections, as a closed
 * tab does. All data is synthetic.
 */
const harness = vi.hoisted(() => {
  const nodeProcess = (globalThis as any).process
  const { createRequire } = nodeProcess.getBuiltinModule('node:module')
  const path = nodeProcess.getBuiltinModule('node:path')
  const requireWeb = createRequire(path.resolve(__dirname, '../../../package.json'))
  // IndexedDB belongs to Node's global, as in the node-environment store tests.
  requireWeb('fake-indexeddb/auto')
  const { JSDOM } = requireWeb('jsdom')
  const jsdom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' })
  const window = jsdom.window
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'window')
  Object.defineProperty(globalThis, 'window', { configurable: true, writable: true, value: window })
  return {
    /** Whether leaving now would ask first: the leave listeners of every open tab see the event. */
    leaveAsks(): boolean {
      const event = new window.Event('beforeunload', { cancelable: true })
      window.dispatchEvent(event)
      return event.defaultPrevented
    },
    /** The browser shows the page again; `persisted` when it comes back from the back/forward cache. */
    pageShow(persisted: boolean) {
      const event = new window.Event('pageshow')
      Object.defineProperty(event, 'persisted', { value: persisted })
      window.dispatchEvent(event)
    },
    /** The user comes back to the tab: from another tab (it was hidden), or from another window (it was not). */
    comeBack(how: 'visible' | 'focus') {
      if (how === 'focus') window.dispatchEvent(new window.Event('focus'))
      else window.document.dispatchEvent(new window.Event('visibilitychange'))
    },
    /** What the page's visibility reads as from now on. */
    setVisibility(state: 'visible' | 'hidden') {
      Object.defineProperty(window.document, 'visibilityState', { configurable: true, value: state })
    },
    restore() {
      if (previous) Object.defineProperty(globalThis, 'window', previous)
      else delete (globalThis as any).window
      window.close()
    },
  }
})

const toastMock = vi.hoisted(() => ({ showErrorToast: vi.fn() }))
vi.mock('@/app/stores/use-toast-store', () => toastMock)
vi.mock('@/app/stores/use-label-suggestions-store', () => ({
  useLabelSuggestionsStore: { getState: () => ({ recordUsage: vi.fn() }) },
}))

import { _resetForTests as resetOfflineQueue, casStub, enqueue, getAll, holdQueueForSessionEnd } from '@/app/lib/offline-queue'
import { _resetKeptChangesForTests, deleteKeptChanges, KEPT_CHANGES_MS, keepChanges } from '@/app/lib/kept-changes'
import { _resetForTests as resetDataCache } from '@/app/lib/data-cache'
import {
  installBroadcastChannels,
  installNamedLocks,
  type BroadcastChannels,
  type NamedLocks,
} from '@/app/lib/__tests__/web-locks-test-utils'
import {
  EtebaseRequest,
  FINGERPRINT,
  ReferenceServer,
  deleteDatabase,
  makeSavedNote,
  memoryPinStore,
  queueGuard,
  serverText,
} from './web744-sdk-fixture'

vi.setConfig({ testTimeout: 30_000 })

const BASE_TITLE = 'Base title other tabs'
const BASE_BODY = 'BASE BODY R0 other tabs'
const PEER_BODY = 'OTHER DEVICE BODY other tabs'
const A_TITLE = 'PRIVATE TITLE TYPED IN A'
const A_BODY = 'PRIVATE A1 TEXT TYPED IN TAB A'
const B_BODY = `${A_BODY} PRIVATE B1 TEXT TYPED IN TAB B`
const A2_BODY = `${A_BODY} PRIVATE A2 MORE TEXT TYPED IN TAB A`
const A3_BODY = `${A2_BODY} PRIVATE A3 EVEN MORE IN TAB A`
const COPY_TITLE = `${A_TITLE} (conflicted copy)`
const NOTEBOOK = 'Notebook other tabs'
const PRIVATE_STRINGS = [A_TITLE, A_BODY, B_BODY, BASE_TITLE, BASE_BODY, PEER_BODY, NOTEBOOK, FINGERPRINT]
const LOCK_PREFIX = 'silentsuite-note-text-in-page/'
const HELD_RECORDS_CHANNEL = 'silentsuite-held-note-records'

async function readAllRecords(dbName: string, storeName: string): Promise<any[]> {
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open(dbName)
    request.onsuccess = () => resolve(request.result)
    request.onerror = () => reject(request.error)
  })
  try {
    if (!db.objectStoreNames.contains(storeName)) return []
    return await new Promise<any[]>((resolve, reject) => {
      const request = db.transaction(storeName, 'readonly').objectStore(storeName).getAll()
      request.onsuccess = () => resolve(request.result ?? [])
      request.onerror = () => reject(request.error)
    })
  } finally {
    db.close()
  }
}

/** The record's sealed payload, opened with the browser's stored key, as a tab would. */
async function openRecord(record: any): Promise<any | null> {
  const [key] = await readAllRecords('silentsuite-data-cache', 'crypto')
  if (!record?.sealed || !(key instanceof CryptoKey)) return null
  try {
    const plaintext = await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: Uint8Array.from(record.sealed.iv), additionalData: new TextEncoder().encode(`${FINGERPRINT}|notes|${record.itemUid}`) },
      key,
      Uint8Array.from(record.sealed.ct),
    )
    return JSON.parse(new TextDecoder().decode(plaintext))
  } catch {
    return null
  }
}

/** What the device holds for the note: each record's id, revision and the body it opens to. */
async function records(): Promise<{ id: string; rev: number | undefined; body: string | null; copy: unknown }[]> {
  const all = await getAll(queueGuard())
  return Promise.all(all.map(async (record) => {
    const opened = await openRecord(record)
    return { id: record.id, rev: record.rev, body: opened?.body?.content ?? null, copy: opened?.copy }
  }))
}

/** Lets lock grants, presence updates and channel messages run. */
async function tasks() {
  for (let i = 0; i < 10; i++) await new Promise((resolve) => setTimeout(resolve, 0))
}

function rowOf(collection: any, item: any, content: string) {
  const at = new Date(1000)
  return { id: item.uid, uid: item.uid, title: BASE_TITLE, content, notebookId: collection.uid, created_at: at, updated_at: at, revision: item.etag }
}

const openTabs: (() => Promise<void>)[] = []

/** A tab: a fresh module graph signed in to the same account, showing the server's row. */
async function openTab(account: any, collection: any, cachedItem: any) {
  vi.resetModules()
  const core = await import('@silentsuite/core')
  core.setCollectionKeyPinStore(memoryPinStore())
  const etebase = await import('../use-etebase-store')
  const notes = await import('../use-note-store')
  const notebooks = await import('../use-notebook-store')
  const auth = await import('../use-auth-store')
  const localOnly = await import('@/app/lib/local-only-changes')
  const queue = await import('@/app/lib/offline-queue')
  const cache = await import('@/app/lib/data-cache')
  const kept = await import('@/app/lib/kept-changes')
  const otherTabs = await import('@/app/lib/note-text-in-other-tabs')
  const epochs = await import('@/app/lib/account-epoch')
  etebase.useEtebaseStore.setState(etebase.useEtebaseStore.getInitialState(), true)
  etebase.useEtebaseStore.setState({
    account,
    accountFingerprint: FINGERPRINT,
    collections: { calendar: [], tasks: [], contacts: [], notes: [collection], preferences: [] },
    itemCache: new Map([[cachedItem.uid, cachedItem._clone()]]),
    itemTypeMap: new Map([[cachedItem.uid, 'notes']]),
    itemCollectionMap: new Map([[cachedItem.uid, collection.uid]]),
    domainLoadState: { calendar: 'loaded', tasks: 'loaded', contacts: 'loaded', notes: 'loaded', preferences: 'unknown' },
    isInitialized: true,
    syncEngine: null,
  } as any)
  auth.useAuthStore.setState({ canWrite: () => true } as any)
  notebooks.useNotebookStore.setState({ lists: [{ id: collection.uid, name: NOTEBOOK, color: '#fff', visible: true, accessLevel: 2 }] } as any)
  notes.useNoteStore.setState({ notes: [rowOf(collection, cachedItem, PEER_BODY)] } as any)
  let closed = false
  const close = async () => {
    if (closed) return
    closed = true
    // A record write still running (a failed test can leave one) ends first: one that ran on after the
    // connections closed would open the database again and block the next test's delete of it.
    await Promise.race([notes.settleNoteTextForCount(), new Promise((resolve) => setTimeout(resolve, 5000))])
    notes.resetNoteLifecycle()
    await queue._resetForTests()
    await cache._resetForTests()
    await kept._resetKeptChangesForTests()
    await tasks()
  }
  openTabs.push(close)
  const guard = { accountEpoch: epochs.getAccountEpoch(), accountFingerprint: FINGERPRINT }
  return { notes, etebase, localOnly, otherTabs, queue, epochs, guard, close }
}

type Tab = Awaited<ReturnType<typeof openTab>>

/** What decides a tab's leave prompt and its Log out: its page-only note ids and its own Log out count. */
async function beliefOf(tab: Tab) {
  const changes = await tab.localOnly.readLocalOnlyChanges(tab.localOnly.captureSignOutAccount())
  return { pageOnlyNoteIds: [...tab.notes.noteIdsWithTextOnlyInPage()], logOutCount: changes?.count ?? null }
}

/** The note-text locks held now (other tabs' Log out asks their holders). */
function noteTextLocks(locks: NamedLocks): string[] {
  return locks.held().filter((name) => name.startsWith(LOCK_PREFIX))
}

/** A refused save in `tab` of `draft` typed on `base`, held as the editor holds it, with its record write done. */
async function refusedSave(tab: Tab, id: string, draft: { title: string; content: string }, base: any, failed: 'changed' | 'unproved' = 'changed') {
  const reasons: unknown[] = []
  expect(await tab.notes.useNoteStore.getState().updateNote(id, draft, { base, onRefused: (reason) => reasons.push(reason) })).toBe(false)
  // Refused once; text reopened with a digest-only base is refused without a reason.
  expect(reasons).toEqual([failed === 'changed' ? 'changed' : undefined])
  tab.notes.holdNoteDraft(id, { draft, base, failed })
  await tab.notes.settleNoteTextForCount()
}

/** The banner's Discard in `tab`: it deletes the record at the revision it lists, then tells the page. */
async function discardInBanner(tab: Tab, id: string) {
  const [notice] = await getAll(queueGuard())
  expect(notice?.itemUid).toBe(id)
  expect(await casStub(notice!.id, notice!.rev, 'delete', queueGuard())).toBe(true)
  tab.notes.heldNoteRecordDiscarded(id, notice!.id)
  return notice!
}

describe('held note text in two tabs of one browser (#1113 D1)', () => {
  const originalRequest = EtebaseRequest.default
  let server: ReferenceServer
  let channels: BroadcastChannels
  let locks: NamedLocks

  beforeEach(async () => {
    await resetOfflineQueue()
    await resetDataCache()
    await _resetKeptChangesForTests()
    await deleteDatabase('silentsuite-offline-queue')
    await deleteDatabase('silentsuite-data-cache')
    await deleteDatabase('silentsuite-kept-changes')
    server = new ReferenceServer()
    EtebaseRequest.default = (url: string, options: unknown) => server.handle(url, options)
    channels = installBroadcastChannels()
    locks = installNamedLocks()
  })

  afterEach(async () => {
    vi.restoreAllMocks()
    for (const close of openTabs.splice(0)) await close()
    EtebaseRequest.default = originalRequest
    channels.restore()
    locks.restore()
  })

  afterAll(() => {
    harness.restore()
  })

  /** A note another device changed after tab A's text was typed: tab A's save of it is refused and held. */
  async function tabAHoldsText() {
    const { account, collection, item } = await makeSavedNote(BASE_TITLE, BASE_BODY)
    server.seed(collection, [item])
    const peerItem = item._clone()
    await peerItem.setContent(PEER_BODY)
    await account.getCollectionManager().getItemManager(collection).transaction([peerItem])
    const id = item.uid as string
    const A = await openTab(account, collection, peerItem)
    const baseA = { title: BASE_TITLE, content: BASE_BODY, revision: item.etag as string }
    await refusedSave(A, id, { title: A_TITLE, content: A_BODY }, baseA)
    expect((await records()).map((record) => record.body)).toEqual([A_BODY])
    return { account, collection, item, peerItem, id, A, baseA }
  }

  /**
   * Tab A's save was refused and held; tab B opens the note with A's held text, types more, and its
   * save is refused too, so the record holds B's text (TAB-8 steps 1 and 2).
   */
  async function twoTabsHoldText() {
    const setup = await tabAHoldsText()
    const { account, collection, peerItem, id } = setup
    const B = await openTab(account, collection, peerItem)
    await B.notes.reopenHeldNoteText()
    const reopened = B.notes.getHeldNoteDraft(id)
    expect(reopened?.draft).toEqual({ title: A_TITLE, content: A_BODY })
    // B's editor is open on the held text; B types more and its save is refused, as the editor does it.
    const typedB = { title: A_TITLE, content: B_BODY }
    B.notes.registerNoteEditor(id, {
      periodGen: () => 0,
      isClean: () => false,
      chainIdle: () => true,
      base: () => reopened!.base,
      flushAndWait: async () => {},
      draft: () => typedB,
    })
    await refusedSave(B, id, typedB, reopened!.base, 'unproved')
    const [held] = await records()
    expect(held?.body).toBe(B_BODY)
    // B counts its text as kept in the record.
    expect(await beliefOf(B)).toEqual({ pageOnlyNoteIds: [], logOutCount: 1 })
    return { ...setup, B, heldB: held! }
  }

  /** Tab B closes (its memory is gone); a new tab C opens the note and shows what the device holds for it. */
  async function closeAndReopenIn(closing: Tab[], account: any, collection: any, peerItem: any, id: string) {
    for (const tab of closing) await tab.close()
    const C = await openTab(account, collection, peerItem)
    await C.notes.reopenHeldNoteText()
    return C.notes.getHeldNoteDraft(id)?.draft.content ?? null
  }

  /** What the tab counts, and whether closing it now would ask. */
  async function expectOnlyInPage(tab: Tab, id: string) {
    for (let i = 0; i < 50 && tab.notes.countNoteTextOnlyInPage() === 0; i++) await tasks()
    expect(await beliefOf(tab)).toEqual({ pageOnlyNoteIds: [id], logOutCount: 1 })
    expect(harness.leaveAsks()).toBe(true)
  }

  describe('a tab never replaces or deletes the text another tab stored in the record', () => {
    it('Save as a copy in A copies A\'s text and keeps the record holding B\'s text, which a new tab reopens', async () => {
      const { account, collection, peerItem, id, A, B, heldB } = await twoTabsHoldText()

      const result = await A.notes.useNoteStore.getState().saveNoteCopy(id, A.notes.getHeldNoteDraft(id)!)
      await A.notes.settleNoteTextForCount()

      expect(result.kind).toBe('copied')
      const copies = (await account.getCollectionManager().getItemManager(collection).list()).data
        .filter((candidate: any) => !candidate.isDeleted && candidate.getMeta().name === COPY_TITLE)
      expect(await Promise.all(copies.map(async (copy: any) => new TextDecoder().decode(await copy.getContent())))).toEqual([A_BODY])
      expect((await records()).map((record) => [record.id, record.rev, record.body])).toEqual([[heldB.id, heldB.rev, B_BODY]])
      expect(await beliefOf(B)).toEqual({ pageOnlyNoteIds: [], logOutCount: 1 })
      expect(await closeAndReopenIn([A, B], account, collection, peerItem, id)).toBe(B_BODY)
    })

    it('A\'s next refused save leaves the record holding B\'s text and counts A\'s text as only in A\'s page', async () => {
      const { account, collection, peerItem, id, A, B, heldB, baseA } = await twoTabsHoldText()

      A.notes.holdNoteDraft(id, { draft: { title: A_TITLE, content: A2_BODY }, base: baseA, failed: 'changed' })
      await A.notes.settleNoteTextForCount()

      expect((await records()).map((record) => [record.id, record.rev, record.body])).toEqual([[heldB.id, heldB.rev, B_BODY]])
      expect([...A.notes.noteIdsWithTextOnlyInPage()]).toEqual([id])
      expect(await beliefOf(B)).toEqual({ pageOnlyNoteIds: [], logOutCount: 1 })
      // Later writes of A leave it too.
      A.notes.holdNoteDraft(id, { draft: { title: A_TITLE, content: A3_BODY }, base: baseA, failed: 'changed' })
      await A.notes.settleNoteTextForCount()
      expect((await records()).map((record) => record.body)).toEqual([B_BODY])
      expect(await closeAndReopenIn([B], account, collection, peerItem, id)).toBe(B_BODY)
    })

    it('A\'s text goes into a new record once B\'s record is gone', async () => {
      const { id, A, B, baseA } = await twoTabsHoldText()
      A.notes.holdNoteDraft(id, { draft: { title: A_TITLE, content: A2_BODY }, base: baseA, failed: 'changed' })
      await A.notes.settleNoteTextForCount()
      expect([...A.notes.noteIdsWithTextOnlyInPage()]).toEqual([id])

      // B saves its text as a copy: B's record is released and deleted.
      expect((await B.notes.useNoteStore.getState().saveNoteCopy(id, B.notes.getHeldNoteDraft(id)!)).kind).toBe('copied')
      await B.notes.settleNoteTextForCount()
      expect(await records()).toEqual([])
      A.notes.holdNoteDraft(id, { draft: { title: A_TITLE, content: A3_BODY }, base: baseA, failed: 'changed' })
      await A.notes.settleNoteTextForCount()

      expect((await records()).map((record) => record.body)).toEqual([A3_BODY])
      expect(A.notes.countNoteTextOnlyInPage()).toBe(0)
    })

    it('re-sends the same copy item when A\'s copy response is lost, so A\'s text is copied once', async () => {
      const { account, collection, id, A, heldB, baseA } = await twoTabsHoldText()
      A.notes.holdNoteDraft(id, { draft: { title: A_TITLE, content: A2_BODY }, base: baseA, failed: 'changed' })
      await A.notes.settleNoteTextForCount()
      let lose = true
      EtebaseRequest.default = async (url: string, options: any) => {
        const response = await server.handle(url, options)
        if (lose && String(options?.method).toLowerCase() === 'post' && url.includes('item/transaction')) {
          lose = false
          throw new TypeError('Network request failed')
        }
        return response
      }
      const liveCopies = async () => (await account.getCollectionManager().getItemManager(collection).list()).data
        .filter((candidate: any) => !candidate.isDeleted && candidate.getMeta().name === COPY_TITLE)

      expect(await A.notes.useNoteStore.getState().saveNoteCopy(id, A.notes.getHeldNoteDraft(id)!)).toEqual({ kind: 'failed', reason: 'unconfirmed' })
      expect(await liveCopies()).toHaveLength(1)
      const again = await A.notes.useNoteStore.getState().saveNoteCopy(id, A.notes.getHeldNoteDraft(id)!)

      expect(again.kind).toBe('copied')
      const copies = await liveCopies()
      expect(await Promise.all(copies.map(async (copy: any) => new TextDecoder().decode(await copy.getContent())))).toEqual([A2_BODY])
      expect((await records()).map((record) => [record.id, record.rev, record.body])).toEqual([[heldB.id, heldB.rev, B_BODY]])
    })
  })

  describe('a session end while the record holds another tab\'s text', () => {
    it('in A leaves B\'s text in the record and says A\'s text was not stored', async () => {
      const { id, A, B, heldB } = await twoTabsHoldText()
      await tasks()

      const read = A.notes.readNoteTextOnlyInPage()
      expect(read.map((entry) => [entry.id, entry.held.draft.content])).toEqual([[id, A_BODY]])
      expect(await A.notes.holdNoteTextOnlyInPage(read)).toBe(false)

      expect((await records()).map((record) => [record.id, record.rev, record.body])).toEqual([[heldB.id, heldB.rev, B_BODY]])
      expect([...A.notes.noteIdsWithTextOnlyInPage()]).toEqual([id])
      expect(await beliefOf(B)).toEqual({ pageOnlyNoteIds: [], logOutCount: 1 })
    })
  })

  describe('held text removed for good elsewhere reaches a tab still open', () => {
    /** A sign-in page: a fresh module graph with no account, which counts and deletes what this browser keeps. */
    async function openSignInPage() {
      vi.resetModules()
      // A tab's later import of core gets this graph's copy, which needs the store openTab sets.
      const core = await import('@silentsuite/core')
      core.setCollectionKeyPinStore(memoryPinStore())
      const kept = await import('@/app/lib/kept-changes')
      const queue = await import('@/app/lib/offline-queue')
      const cache = await import('@/app/lib/data-cache')
      const epochs = await import('@/app/lib/account-epoch')
      openTabs.push(async () => {
        await queue._resetForTests()
        await kept._resetKeptChangesForTests()
        await cache._resetForTests()
      })
      return { kept, queue, epoch: epochs.getAccountEpoch() }
    }
    type SignInPage = Awaited<ReturnType<typeof openSignInPage>>

    const deleteNow = async ({ kept }: SignInPage) => {
      await kept.refreshKeptChanges()
      expect(await kept.deleteKeptChangesNow(kept.useKeptChangesStore.getState().summary!.ids)).toBe(1)
    }
    const past30Days = ({ kept }: SignInPage) => kept.deleteExpiredKeptChanges(Date.now() + KEPT_CHANGES_MS + 1000)
    const anotherAccountOpens = ({ kept, epoch }: SignInPage) => kept.deleteOtherKeptChanges('synthetic-other-account', epoch)

    /** Another tab's session end: it keeps the queue's changes first when `keeps`, then clears the queue. */
    async function sessionEndsElsewhere(account: any, keeps: boolean) {
      const { queue } = await openSignInPage()
      const ended = await holdQueueForSessionEnd(FINGERPRINT, 1000)
      expect(ended).not.toBeNull()
      if (keeps) {
        expect((await keepChanges({ account, accountFingerprint: FINGERPRINT, current: () => true, hold: ended! })).kept).toBe(1)
      }
      await queue.clearAll(undefined, true)
      ended!.release()
      expect(await records()).toEqual([])
    }

    it.each([
      ['Delete now on the sign-in page', deleteNow],
      ['the 30-day delete as the app opens', past30Days],
      ['a sign-in as another account', ({ queue }: SignInPage) => queue.clearOtherAccounts('synthetic-other-account')],
      ['another account opening', anotherAccountOpens],
      ['a clear of the whole queue that keeps nothing', ({ queue }: SignInPage) => queue.clearAll()],
    ])('%s: text the tab stored after a session end', async (_name, remove) => {
      const { account, id, A, baseA } = await tabAHoldsText()
      await sessionEndsElsewhere(account, false)
      A.notes.holdNoteDraft(id, { draft: { title: A_TITLE, content: A2_BODY }, base: baseA, failed: 'changed' })
      await A.notes.settleNoteTextForCount()
      expect((await records()).map((record) => record.body)).toEqual([A2_BODY])
      await tasks()
      expect([...A.notes.noteIdsWithTextOnlyInPage()]).toEqual([])
      expect(harness.leaveAsks()).toBe(false)

      await remove(await openSignInPage())

      expect(await records()).toEqual([])
      await expectOnlyInPage(A, id)
    })

    it.each([
      ['Delete now on the sign-in page', deleteNow],
      ['the 30-day delete as the app opens', past30Days],
      ['another account opening', anotherAccountOpens],
    ])('%s: text a session end kept', async (_name, remove) => {
      const { account, id, A } = await tabAHoldsText()
      await sessionEndsElsewhere(account, true)
      await tasks()
      // Kept, the text is still on this device: the tab is told nothing.
      expect([...A.notes.noteIdsWithTextOnlyInPage()]).toEqual([])
      expect(harness.leaveAsks()).toBe(false)
      const page = await openSignInPage()
      expect((await page.kept.readKeptChangesSummary())?.count).toBe(1)

      await remove(page)

      expect(await page.kept.readKeptChangesSummary()).toBeNull()
      await expectOnlyInPage(A, id)
    })

    it('a session end that could not keep the queue', async () => {
      const { account, id, A } = await tabAHoldsText()
      expect([...A.notes.noteIdsWithTextOnlyInPage()]).toEqual([])

      await sessionEndsElsewhere(account, false)

      await expectOnlyInPage(A, id)
    })

    it('another account\'s session end, which keeps only that account\'s changes', async () => {
      const { account, id, A } = await tabAHoldsText()
      const { queue } = await openSignInPage()
      const ended = await holdQueueForSessionEnd('synthetic-other-account', 1000)
      expect((await keepChanges({ account, accountFingerprint: 'synthetic-other-account', current: () => true, hold: ended! })).kept).toBe(0)
      expect((await records()).map((record) => record.body)).toEqual([A_BODY])
      expect([...A.notes.noteIdsWithTextOnlyInPage()]).toEqual([])

      await queue.clearAll(undefined, true)
      ended!.release()

      expect(await records()).toEqual([])
      await expectOnlyInPage(A, id)
    })

    it('a sign-in as another account: text whose record the banner\'s Retry released for replay', async () => {
      const { id, A } = await tabAHoldsText()
      const [record] = await getAll(queueGuard())
      expect(await casStub(record!.id, record!.rev, { held: undefined, retryCount: 0 }, queueGuard())).toBe(true)
      expect([...A.notes.noteIdsWithTextOnlyInPage()]).toEqual([])

      await (await openSignInPage()).queue.clearOtherAccounts('synthetic-other-account')

      expect(await records()).toEqual([])
      await expectOnlyInPage(A, id)
    })

    /** Another tab's session end also deletes the stored envelope key; a tab still signed in puts its own back. */
    async function deleteStoredEnvelopeKey() {
      await new Promise<void>((resolve, reject) => {
        const request = indexedDB.open('silentsuite-data-cache')
        request.onerror = () => reject(request.error)
        request.onsuccess = () => {
          const tx = request.result.transaction('crypto', 'readwrite')
          tx.objectStore('crypto').clear()
          tx.oncomplete = () => { request.result.close(); resolve() }
          tx.onerror = () => reject(tx.error)
        }
      })
      expect(await readAllRecords('silentsuite-data-cache', 'crypto')).toEqual([])
    }

    it('text a tab stored after a session end is neither replaced nor deleted by another tab still signed in', async () => {
      const { account, collection, peerItem, id, A, baseA } = await tabAHoldsText()
      const B = await openTab(account, collection, peerItem)
      await B.notes.reopenHeldNoteText()
      const reopened = B.notes.getHeldNoteDraft(id)!
      await sessionEndsElsewhere(account, true)
      await deleteStoredEnvelopeKey()
      A.notes.holdNoteDraft(id, { draft: { title: A_TITLE, content: A2_BODY }, base: baseA, failed: 'changed' })
      await A.notes.settleNoteTextForCount()
      const stored = await records()
      expect(stored.map((record) => record.body)).toEqual([A2_BODY])
      const page = await openSignInPage()
      const counted = async () => (await page.queue.getNoteTextQueuedAfterSessionEnd()).map((record) => record.id)
      expect(await counted()).toEqual([stored[0]!.id])

      // B, which held the record the end removed, is refused with its own text, then copies it.
      B.notes.holdNoteDraft(id, { draft: { title: A_TITLE, content: B_BODY }, base: reopened.base, failed: 'unproved' })
      await B.notes.settleNoteTextForCount()
      expect([...B.notes.noteIdsWithTextOnlyInPage()]).toEqual([id])
      expect(await records()).toEqual(stored)
      expect((await B.notes.useNoteStore.getState().saveNoteCopy(id, B.notes.getHeldNoteDraft(id)!)).kind).toBe('copied')
      await B.notes.settleNoteTextForCount()

      expect(await records()).toEqual(stored)
      expect(await counted()).toEqual([stored[0]!.id])
      expect([...A.notes.noteIdsWithTextOnlyInPage()]).toEqual([])
    })

    it('text stored after a session end over another tab\'s, which reopened it, stays when that tab saves again', async () => {
      const { account, collection, peerItem, id, A, baseA } = await tabAHoldsText()
      await sessionEndsElsewhere(account, false)
      await deleteStoredEnvelopeKey()
      A.notes.holdNoteDraft(id, { draft: { title: A_TITLE, content: A2_BODY }, base: baseA, failed: 'changed' })
      await A.notes.settleNoteTextForCount()
      const B = await openTab(account, collection, peerItem)
      await B.notes.reopenHeldNoteText()
      expect(B.notes.getHeldNoteDraft(id)?.draft.content).toBe(A2_BODY)
      B.notes.holdNoteDraft(id, { draft: { title: A_TITLE, content: B_BODY }, base: B.notes.getHeldNoteDraft(id)!.base, failed: 'unproved' })
      await B.notes.settleNoteTextForCount()
      const stored = await records()
      expect(stored.map((record) => record.body)).toEqual([B_BODY])

      A.notes.holdNoteDraft(id, { draft: { title: A_TITLE, content: A3_BODY }, base: baseA, failed: 'changed' })
      await A.notes.settleNoteTextForCount()

      expect(await records()).toEqual(stored)
      expect((await (await openSignInPage()).queue.getNoteTextQueuedAfterSessionEnd()).map((record) => record.id)).toEqual([stored[0]!.id])
      expect([...A.notes.noteIdsWithTextOnlyInPage()]).toEqual([id])
      expect(B.notes.countNoteTextOnlyInPage()).toBe(0)
    })

    it('text a session end kept counts as kept again once a sign-in returns it, and the tab updates it in place', async () => {
      const { account, id, A, baseA } = await tabAHoldsText()
      const [before] = await records()
      await sessionEndsElsewhere(account, true)
      const page = await openSignInPage()
      await page.queue.reopenAfterSessionEnd(FINGERPRINT)
      expect((await page.kept.restoreKeptChanges({ account, accountFingerprint: FINGERPRINT, accountEpoch: page.epoch })).restored).toBe(1)
      await tasks()

      expect(await records()).toEqual([before])
      expect([...A.notes.noteIdsWithTextOnlyInPage()]).toEqual([])
      A.notes.holdNoteDraft(id, { draft: { title: A_TITLE, content: A2_BODY }, base: baseA, failed: 'changed' })
      await A.notes.settleNoteTextForCount()
      expect((await records()).map((record) => [record.id, record.rev, record.body])).toEqual([[before!.id, before!.rev! + 1, A2_BODY]])
      expect(A.notes.countNoteTextOnlyInPage()).toBe(0)
    })

    it('a removal that left the tab\'s record alone changes nothing in it', async () => {
      const { account, collection, peerItem, id, A } = await tabAHoldsText()
      const D = await openTab(account, collection, peerItem)

      D.otherTabs.postHeldRecordsRemoved()
      for (let i = 0; i < 5; i++) await tasks()
      expect([...A.notes.noteIdsWithTextOnlyInPage()]).toEqual([])

      // Control: the same message once the record is gone.
      const [record] = await getAll(queueGuard())
      expect(await casStub(record!.id, record!.rev, 'delete', queueGuard())).toBe(true)
      D.otherTabs.postHeldRecordsRemoved()
      await expectOnlyInPage(A, id)
    })

    it('a removal while the tab\'s record write runs leaves it counting the text as only in its page', async () => {
      const { id, A, baseA } = await tabAHoldsText()
      const page = await openSignInPage()
      const write = A.etebase.writeHeldNoteRecord
      let removed = false
      vi.spyOn(A.etebase, 'writeHeldNoteRecord').mockImplementation(async (...args) => {
        const written = await write(...args)
        // The text is in the record now; before the page sees the result, the record goes.
        expect((await records()).map((record) => record.body)).toEqual([A2_BODY])
        removed = true
        await page.queue.clearOtherAccounts('synthetic-other-account')
        for (let i = 0; i < 5; i++) await tasks()
        return written
      })

      A.notes.holdNoteDraft(id, { draft: { title: A_TITLE, content: A2_BODY }, base: baseA, failed: 'changed' })
      await A.notes.settleNoteTextForCount()

      expect(removed).toBe(true)
      expect(await records()).toEqual([])
      await expectOnlyInPage(A, id)
    })

    it('a removal between the tab\'s queue read and its reopen leaves it counting the text as only in its page', async () => {
      const { account, collection, peerItem, id, A } = await tabAHoldsText()
      await A.close()
      const B = await openTab(account, collection, peerItem)
      const page = await openSignInPage()
      const binding = `${FINGERPRINT}|notes|${id}`
      const decrypt = crypto.subtle.decrypt.bind(crypto.subtle)
      let removed = false
      vi.spyOn(crypto.subtle, 'decrypt').mockImplementation(async (params: any, key, data) => {
        if (!removed && params?.additionalData && new TextDecoder().decode(params.additionalData) === binding) {
          removed = true
          await page.queue.clearOtherAccounts('synthetic-other-account')
          for (let i = 0; i < 5; i++) await tasks()
        }
        return decrypt(params, key, data)
      })

      await B.notes.reopenHeldNoteText()

      expect(removed).toBe(true)
      expect(B.notes.getHeldNoteDraft(id)?.draft.content).toBe(A_BODY)
      await expectOnlyInPage(B, id)
    })
  })

  describe('a tab the user comes back to checks its records again', () => {
    afterEach(() => harness.setVisibility('visible'))

    /** Comes back to the tabs and lets their checks end. */
    async function comeBack(how: 'visible' | 'focus' = 'focus') {
      harness.comeBack(how)
      await new Promise((resolve) => setTimeout(resolve, 400))
      await tasks()
    }

    /** How many storage transactions `run` starts, in any tab. */
    async function transactionsDuring(run: () => Promise<void>): Promise<number> {
      const started = vi.spyOn(IDBDatabase.prototype, 'transaction')
      try {
        await run()
        return started.mock.calls.length
      } finally {
        started.mockRestore()
      }
    }

    it.each(['visible', 'focus'] as const)('a Discard whose message never came is found on return (%s)', async (how) => {
      const { id, A, B } = await twoTabsHoldText()
      await tasks()
      channels.silenceOpen()
      await discardInBanner(A, id)
      await A.close()
      await tasks()
      expect([...B.notes.noteIdsWithTextOnlyInPage()]).toEqual([])
      expect(harness.leaveAsks()).toBe(false)

      // Leaving the tab is not a return.
      if (how === 'visible') {
        harness.setVisibility('hidden')
        await comeBack(how)
        expect([...B.notes.noteIdsWithTextOnlyInPage()]).toEqual([])
        harness.setVisibility('visible')
      }
      await comeBack(how)

      expect(await beliefOf(B)).toEqual({ pageOnlyNoteIds: [id], logOutCount: 1 })
      expect(harness.leaveAsks()).toBe(true)
    })

    it('a Discard whose message never came, of text a reload reopened: Log out pressed right on return counts it', async () => {
      const { account, collection, peerItem, id, A } = await tabAHoldsText()
      await A.close()
      const B = await openTab(account, collection, peerItem)
      await B.notes.reopenHeldNoteText()
      expect(await beliefOf(B)).toEqual({ pageOnlyNoteIds: [], logOutCount: 1 })
      const [record] = await records()
      expect(await casStub(record!.id, record!.rev, 'delete', queueGuard())).toBe(true)

      // The press comes with the focus, before the check it starts has ended.
      harness.comeBack('focus')
      expect((await beliefOf(B)).logOutCount).toBe(1)
      // The check ends before the tab closes.
      await comeBack()
    })

    it('without BroadcastChannel, another tab\'s text stored over this tab\'s is found on return', async () => {
      channels.restore()
      const original = Object.getOwnPropertyDescriptor(globalThis, 'BroadcastChannel')
      delete (globalThis as { BroadcastChannel?: unknown }).BroadcastChannel
      try {
        const { id, A, B } = await twoTabsHoldText()
        expect([...A.notes.noteIdsWithTextOnlyInPage()]).toEqual([])

        await comeBack()

        expect([...A.notes.noteIdsWithTextOnlyInPage()]).toEqual([id])
        expect(B.notes.countNoteTextOnlyInPage()).toBe(0)
      } finally {
        if (original) Object.defineProperty(globalThis, 'BroadcastChannel', original)
        channels = installBroadcastChannels()
      }
    })

    it('a kept copy deleted on the sign-in page without a message is found on return, one still kept is not missed', async () => {
      const { account, id, A } = await tabAHoldsText()
      const keep = async (kept: number, now?: number) => {
        const ended = await holdQueueForSessionEnd(FINGERPRINT, 1000)
        expect((await keepChanges({ account, accountFingerprint: FINGERPRINT, current: () => true, now, hold: ended! })).kept).toBe(kept)
        return ended!
      }
      const ended = await keep(1)
      // Another change kept a minute earlier is listed first.
      await ended.reopen()
      ended.release()
      await enqueue({ type: 'delete', collectionType: 'tasks', collectionUid: 'synthetic-list', itemUid: 'synthetic-task' }, queueGuard())
      const earlier = await keep(1, Date.now() - 60_000)
      earlier.release()
      expect(await records()).toEqual([])

      // The session end kept the text: coming back asks nothing.
      await comeBack()
      expect([...A.notes.noteIdsWithTextOnlyInPage()]).toEqual([])
      expect(harness.leaveAsks()).toBe(false)

      channels.silenceOpen()
      await deleteKeptChanges()
      await comeBack()
      expect([...A.notes.noteIdsWithTextOnlyInPage()]).toEqual([id])
      expect(harness.leaveAsks()).toBe(true)
    })

    it('a Retry, and replay holding the record again, leave the same text kept on return', async () => {
      const { A } = await tabAHoldsText()
      const [record] = await getAll(queueGuard())
      expect(await casStub(record!.id, record!.rev, { held: undefined, retryCount: 0 }, queueGuard())).toBe(true)
      await comeBack()
      expect([...A.notes.noteIdsWithTextOnlyInPage()]).toEqual([])

      expect(await casStub(record!.id, record!.rev! + 1, { held: 'base-changed' }, queueGuard())).toBe(true)
      await comeBack()
      expect([...A.notes.noteIdsWithTextOnlyInPage()]).toEqual([])
      expect(harness.leaveAsks()).toBe(false)
    })

    it('a record replay sent to the server does not count as lost on return, in the tab that sent it and in another', async () => {
      const { account, collection, item } = await makeSavedNote(BASE_TITLE, BASE_BODY)
      server.seed(collection, [item])
      const id = item.uid as string
      const A = await openTab(account, collection, item)
      // A save that failed without a refusal: the server still has the text it was typed on.
      A.notes.holdNoteDraft(id, { draft: { title: A_TITLE, content: A_BODY }, base: { title: BASE_TITLE, content: BASE_BODY, revision: item.etag as string }, failed: 'error' })
      await A.notes.settleNoteTextForCount()
      const B = await openTab(account, collection, item)
      await B.notes.reopenHeldNoteText()
      const [record] = await getAll(queueGuard())
      expect(await casStub(record!.id, record!.rev, { held: undefined, retryCount: 0 }, queueGuard())).toBe(true)

      const etebaseOfA = A.etebase.useEtebaseStore.getState()
      const results = await A.queue.replay((entry, checkpoint) => etebaseOfA.replayQueuedMutation(entry, A.guard, checkpoint), A.guard)
      expect(results.map((result) => result.success)).toEqual([true])
      await tasks()
      expect(await records()).toEqual([])
      expect(await serverText(account, collection, id)).toBe(A_BODY)

      await comeBack()
      expect([...A.notes.noteIdsWithTextOnlyInPage()]).toEqual([])
      expect([...B.notes.noteIdsWithTextOnlyInPage()]).toEqual([])
      expect(harness.leaveAsks()).toBe(false)
    })

    it('reads nothing while no record holds this page\'s text, and once for several signs of one return', async () => {
      const { account, collection, peerItem, id, A } = await tabAHoldsText()
      const several = async () => {
        for (let i = 0; i < 5; i++) {
          harness.comeBack('visible')
          await new Promise((resolve) => setTimeout(resolve, 10))
          harness.comeBack('focus')
        }
        await comeBack()
      }
      const once = vi.spyOn(A.etebase, 'heldNoteTextStillKept')
      await several()
      expect(once).toHaveBeenCalledTimes(1)
      await comeBack()
      expect(once).toHaveBeenCalledTimes(2)

      // Text that is only in the page already: there is nothing to check.
      const [record] = await getAll(queueGuard())
      await A.notes.heldNoteRecordDiscarded(id, record!.id)
      expect([...A.notes.noteIdsWithTextOnlyInPage()]).toEqual([id])
      await tasks()
      const told = vi.spyOn(A.otherTabs, 'noteTextInPageChanged')
      expect(await transactionsDuring(several)).toBe(0)
      expect(told).not.toHaveBeenCalled()
      await A.close()

      expect(await casStub(record!.id, record!.rev, 'delete', queueGuard())).toBe(true)
      const B = await openTab(account, collection, peerItem)
      await B.notes.reopenHeldNoteText()
      expect(B.notes.getHeldNoteDraft(id)).toBeUndefined()
      expect(await transactionsDuring(several)).toBe(0)
    })

    /** Another tab's Discard whose message never comes. */
    async function discardUnheard() {
      const [record] = await getAll(queueGuard())
      expect(await casStub(record!.id, record!.rev, 'delete', queueGuard())).toBe(true)
    }

    it('a Discard whose message never came is found when the user returns before the text has reopened', async () => {
      const { account, collection, peerItem, id, A } = await tabAHoldsText()
      await A.close()
      const B = await openTab(account, collection, peerItem)
      const decrypt = crypto.subtle.decrypt.bind(crypto.subtle)
      let discarded = false
      vi.spyOn(crypto.subtle, 'decrypt').mockImplementation(async (params: any, key, data) => {
        if (!discarded && params?.additionalData && new TextDecoder().decode(params.additionalData) === `${FINGERPRINT}|notes|${id}`) {
          discarded = true
          await discardUnheard()
          await comeBack()
        }
        return decrypt(params, key, data)
      })

      await B.notes.reopenHeldNoteText()
      expect(discarded).toBe(true)
      await tasks()

      await expectOnlyInPage(B, id)
    })

    it('a Discard whose message never came is found when the user returns before the text\'s first write has ended', async () => {
      const { id, A } = await tabAHoldsText()
      const held = A.notes.getHeldNoteDraft(id)!
      A.notes.releaseHeldNoteDraft(id)
      await A.notes.settleNoteTextForCount()
      const write = A.etebase.writeHeldNoteRecord
      vi.spyOn(A.etebase, 'writeHeldNoteRecord').mockImplementationOnce(async (...args) => {
        const ref = await write(...args)
        await discardUnheard()
        await comeBack()
        return ref
      })

      A.notes.holdNoteDraft(id, held)
      await A.notes.settleNoteTextForCount()
      await tasks()

      await expectOnlyInPage(A, id)
    })

    it('a second return while the check of the first still runs starts one more check', async () => {
      const { id, A } = await tabAHoldsText()
      let end = () => {}
      const mayEnd = new Promise<void>((resolve) => { end = resolve })
      const stillKept = A.etebase.heldNoteTextStillKept
      vi.spyOn(A.etebase, 'heldNoteTextStillKept').mockImplementationOnce(async (...args) => {
        const kept = await stillKept(...args)
        await mayEnd
        return kept
      })
      await comeBack()
      await discardUnheard()
      await comeBack()
      end()
      await new Promise((resolve) => setTimeout(resolve, 400))
      await tasks()

      await expectOnlyInPage(A, id)
    })

    it('text another tab stored over this tab\'s unseen, then sent by a Retry here, does not pass for this tab\'s', async () => {
      channels.restore()
      const original = Object.getOwnPropertyDescriptor(globalThis, 'BroadcastChannel')
      delete (globalThis as { BroadcastChannel?: unknown }).BroadcastChannel
      try {
        const { account, collection, item } = await makeSavedNote(BASE_TITLE, BASE_BODY)
        server.seed(collection, [item])
        const id = item.uid as string
        const base = { title: BASE_TITLE, content: BASE_BODY, revision: item.etag as string }
        const A = await openTab(account, collection, item)
        A.notes.holdNoteDraft(id, { draft: { title: A_TITLE, content: A_BODY }, base, failed: 'error' })
        await A.notes.settleNoteTextForCount()
        const B = await openTab(account, collection, item)
        await B.notes.reopenHeldNoteText()
        B.notes.holdNoteDraft(id, { draft: { title: A_TITLE, content: B_BODY }, base: B.notes.getHeldNoteDraft(id)!.base, failed: 'error' })
        await B.notes.settleNoteTextForCount()
        const [record] = await getAll(queueGuard())
        expect(await casStub(record!.id, record!.rev, { held: undefined, retryCount: 0 }, queueGuard())).toBe(true)
        const etebaseOfA = A.etebase.useEtebaseStore.getState()
        await A.queue.replay((entry, checkpoint) => etebaseOfA.replayQueuedMutation(entry, A.guard, checkpoint), A.guard)
        expect(await serverText(account, collection, id)).toBe(B_BODY)

        await comeBack()

        expect([...A.notes.noteIdsWithTextOnlyInPage()]).toEqual([id])
        expect([...B.notes.noteIdsWithTextOnlyInPage()]).toEqual([])
      } finally {
        if (original) Object.defineProperty(globalThis, 'BroadcastChannel', original)
        channels = installBroadcastChannels()
      }
    })

    it('counts the text as only in the page while the server is asked, and asks once', async () => {
      const { id, A } = await tabAHoldsText()
      channels.silenceOpen()
      const [record] = await getAll(queueGuard())
      expect(await casStub(record!.id, record!.rev, 'delete', queueGuard())).toBe(true)
      let answer!: (read: any) => void
      const asked = vi.spyOn(A.etebase, 'readLiveNote').mockReturnValue(new Promise((resolve) => { answer = resolve }))
      await comeBack()
      expect([...A.notes.noteIdsWithTextOnlyInPage()]).toEqual([id])
      expect(harness.leaveAsks()).toBe(true)
      expect(noteTextLocks(locks)).toHaveLength(1)

      answer({ kind: 'note', title: A_TITLE, content: A_BODY, revision: 'synthetic-rev', updatedAt: new Date(0), item: {} })
      await tasks()
      expect([...A.notes.noteIdsWithTextOnlyInPage()]).toEqual([])
      expect(harness.leaveAsks()).toBe(false)
      // Another tab's Log out asks this tab no longer.
      expect(noteTextLocks(locks)).toEqual([])
      await comeBack()
      expect(asked).toHaveBeenCalledTimes(1)
      expect([...A.notes.noteIdsWithTextOnlyInPage()]).toEqual([])
    })

    it('newer text stored while the server is asked keeps its own record', async () => {
      const { id, A, baseA } = await tabAHoldsText()
      channels.silenceOpen()
      const [record] = await getAll(queueGuard())
      expect(await casStub(record!.id, record!.rev, 'delete', queueGuard())).toBe(true)
      let answer!: (read: any) => void
      vi.spyOn(A.etebase, 'readLiveNote').mockReturnValue(new Promise((resolve) => { answer = resolve }))
      await comeBack()
      A.notes.holdNoteDraft(id, { draft: { title: A_TITLE, content: A2_BODY }, base: baseA, failed: 'changed' })
      await A.notes.settleNoteTextForCount()
      expect((await records()).map((held) => held.body)).toEqual([A2_BODY])

      answer({ kind: 'note', title: A_TITLE, content: A_BODY, revision: 'synthetic-rev', updatedAt: new Date(0), item: {} })
      await tasks()

      expect([...A.notes.noteIdsWithTextOnlyInPage()]).toEqual([])
    })

    it('text stored in a new record while the old one is checked stays counted as kept', async () => {
      const { id, A, baseA } = await tabAHoldsText()
      channels.silenceOpen()
      const [record] = await getAll(queueGuard())
      expect(await casStub(record!.id, record!.rev, 'delete', queueGuard())).toBe(true)
      let answer!: (kept: boolean) => void
      vi.spyOn(A.etebase, 'heldNoteTextStillKept').mockReturnValueOnce(new Promise<boolean>((resolve) => { answer = resolve }))
      harness.comeBack('focus')
      await tasks()
      A.notes.holdNoteDraft(id, { draft: { title: A_TITLE, content: A2_BODY }, base: baseA, failed: 'changed' })
      await A.notes.settleNoteTextForCount()

      answer(false)
      await tasks()

      expect((await records()).map((held) => held.body)).toEqual([A2_BODY])
      expect([...A.notes.noteIdsWithTextOnlyInPage()]).toEqual([])
    })

    it('a check that fails counts the text as only in the page', async () => {
      const { id, A } = await tabAHoldsText()
      vi.spyOn(A.etebase, 'heldNoteTextStillKept').mockRejectedValue(new Error('synthetic storage failure'))

      await comeBack()

      expect([...A.notes.noteIdsWithTextOnlyInPage()]).toEqual([id])
    })

    it('a check that ends after the account changed does nothing', async () => {
      const { id, A } = await tabAHoldsText()
      let answer!: (kept: boolean) => void
      const asked = vi.spyOn(A.etebase, 'heldNoteTextStillKept').mockReturnValue(new Promise<boolean>((resolve) => { answer = resolve }))
      harness.comeBack('focus')
      await tasks()
      expect(asked).toHaveBeenCalledWith(id, expect.objectContaining({ rev: 1 }))

      A.epochs.bumpAccountEpoch()
      const told = vi.spyOn(A.otherTabs, 'noteTextInPageChanged')
      answer(false)
      await tasks()

      expect(told).not.toHaveBeenCalled()
    })

    it('a server read that ends after the account changed does nothing', async () => {
      const { id, A } = await tabAHoldsText()
      vi.spyOn(A.etebase, 'heldNoteTextStillKept').mockResolvedValue(false)
      let answer!: (read: any) => void
      const asked = vi.spyOn(A.etebase, 'readLiveNote').mockReturnValue(new Promise((resolve) => { answer = resolve }))
      harness.comeBack('focus')
      await tasks()
      expect(asked).toHaveBeenCalledWith(id, expect.any(String))

      A.epochs.bumpAccountEpoch()
      const told = vi.spyOn(A.otherTabs, 'noteTextInPageChanged')
      answer({ kind: 'note', title: A_TITLE, content: A_BODY, revision: 'synthetic-rev', updatedAt: new Date(0), item: {} })
      await tasks()

      expect(told).not.toHaveBeenCalled()
    })
  })

  describe('a tab still updates the record it holds', () => {
    it('after a reload, the banner\'s Retry and replay holding it again, a newer refused save updates it in place', async () => {
      const { account, collection, peerItem, id, A, baseA } = await tabAHoldsText()
      await A.close()
      const reloaded = await openTab(account, collection, peerItem)
      await reloaded.notes.reopenHeldNoteText()
      expect(reloaded.notes.getHeldNoteDraft(id)?.draft.content).toBe(A_BODY)
      // The banner's Retry, then replay finds the base changed again: the same plaintext, two revisions on.
      const [record] = await getAll(queueGuard())
      expect(await casStub(record!.id, record!.rev, { held: undefined, retryCount: 0 }, queueGuard())).toBe(true)
      expect(await casStub(record!.id, record!.rev! + 1, { held: 'base-changed' }, queueGuard())).toBe(true)

      reloaded.notes.holdNoteDraft(id, { draft: { title: A_TITLE, content: A2_BODY }, base: baseA, failed: 'changed' })
      await reloaded.notes.settleNoteTextForCount()

      expect((await records()).map((held) => [held.id, held.rev, held.body])).toEqual([[record!.id, record!.rev! + 3, A2_BODY]])
      expect(reloaded.notes.countNoteTextOnlyInPage()).toBe(0)

      // Retried and held again after that write too: the record now opens to the text this page wrote last.
      expect(await casStub(record!.id, record!.rev! + 3, { held: undefined, retryCount: 0 }, queueGuard())).toBe(true)
      expect(await casStub(record!.id, record!.rev! + 4, { held: 'base-changed' }, queueGuard())).toBe(true)
      reloaded.notes.holdNoteDraft(id, { draft: { title: A_TITLE, content: A3_BODY }, base: baseA, failed: 'changed' })
      await reloaded.notes.settleNoteTextForCount()

      expect((await records()).map((held) => [held.id, held.rev, held.body])).toEqual([[record!.id, record!.rev! + 6, A3_BODY]])
      expect(reloaded.notes.countNoteTextOnlyInPage()).toBe(0)
    })

    it('a record resealed under the current key on reopen still counts as this page\'s own', async () => {
      const { id, A, baseA } = await tabAHoldsText()
      // Another tab replaced the browser's stored key: this page still has the previous one in memory.
      const replacement = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt'])
      await new Promise<void>((resolve, reject) => {
        const request = indexedDB.open('silentsuite-data-cache')
        request.onerror = () => reject(request.error)
        request.onsuccess = () => {
          const tx = request.result.transaction('crypto', 'readwrite')
          tx.objectStore('crypto').put(replacement, 'envelope-key')
          tx.oncomplete = () => { request.result.close(); resolve() }
          tx.onerror = () => reject(tx.error)
        }
      })
      const [before] = await getAll(queueGuard())
      // The account is published again in this page: its held text reopens, resealed under the stored key.
      A.notes.resetNoteLifecycle()
      A.notes.useNoteStore.setState({ notes: [] })
      await A.notes.reopenHeldNoteText()
      const [resealed] = await getAll(queueGuard())
      expect(resealed!.rev).toBe(before!.rev! + 1)
      expect(resealed!.sealed!.ct).not.toEqual(before!.sealed!.ct)
      expect(await casStub(resealed!.id, resealed!.rev, { held: undefined, retryCount: 0 }, queueGuard())).toBe(true)
      expect(await casStub(resealed!.id, resealed!.rev! + 1, { held: 'base-changed' }, queueGuard())).toBe(true)

      A.notes.holdNoteDraft(id, { draft: { title: A_TITLE, content: A2_BODY }, base: baseA, failed: 'changed' })
      await A.notes.settleNoteTextForCount()

      expect((await records()).map((held) => [held.rev, held.body])).toEqual([[resealed!.rev! + 3, A2_BODY]])
      expect(A.notes.countNoteTextOnlyInPage()).toBe(0)
    })
  })

  describe('the record write fails closed (writeHeldNoteRecord)', () => {
    async function ownRecord() {
      const setup = await tabAHoldsText()
      const { A, id, collection, baseA } = setup
      const write = (content: string, known: any, copy?: any) => A.etebase.writeHeldNoteRecord(
        id, collection.uid, { title: A_TITLE, content }, baseA, copy, known, 'base-changed',
      )
      const [record] = await getAll(queueGuard())
      const reopened = await A.etebase.openHeldNoteRecords()
      if (reopened === 'not-ready') throw new Error('synthetic: the key is not ready')
      expect(reopened.map((held) => held.ref.id)).toEqual([record!.id])
      return { ...setup, write, known: reopened[0]!.ref, record: record! }
    }

    it('blocks when the record moved on and no longer opens', async () => {
      const { write, known, record } = await ownRecord()
      expect(await casStub(record.id, record.rev, { sealed: { iv: record.sealed!.iv, ct: [1, 2, 3, 4] } }, queueGuard())).toBe(true)

      expect(await write(A2_BODY, known)).toBe('blocked')
      expect((await getAll(queueGuard())).map((held) => [held.rev, held.sealed!.ct])).toEqual([[record.rev! + 1, [1, 2, 3, 4]]])
    })

    it('blocks when another write lands between reading the moved-on record and updating it', async () => {
      const { write, known, record, id } = await ownRecord()
      expect(await casStub(record.id, record.rev, { held: undefined, retryCount: 0 }, queueGuard())).toBe(true)
      expect(await casStub(record.id, record.rev! + 1, { held: 'base-changed' }, queueGuard())).toBe(true)
      const binding = `${FINGERPRINT}|notes|${id}`
      const decrypt = crypto.subtle.decrypt.bind(crypto.subtle)
      let landed = false
      vi.spyOn(crypto.subtle, 'decrypt').mockImplementation(async (params: any, key, data) => {
        const opened = await decrypt(params, key, data)
        if (!landed && params?.additionalData && new TextDecoder().decode(params.additionalData) === binding) {
          landed = true
          expect(await casStub(record.id, record.rev! + 2, { held: 'retry-exhausted' }, queueGuard())).toBe(true)
        }
        return opened
      })

      expect(await write(A2_BODY, known)).toBe('blocked')
      expect(landed).toBe(true)
      const [after] = await records()
      expect([after!.rev, after!.body]).toEqual([record.rev! + 3, A_BODY])
    })

    it.each([
      ['at the revision this page knows', false],
      ['after the banner\'s Retry and replay moved it on', true],
    ])('blocks an update of a record left from before a session end, %s', async (_name, movedOn) => {
      const { write, known, record } = await ownRecord()
      // The end comes in a later millisecond than that record: one in the same millisecond counts as after it.
      while (Date.now() <= record.createdAt) await new Promise((resolve) => setTimeout(resolve, 1))
      // Another tab's end recorded that the session ended, and its keep and both its clears failed: the record
      // and the key are still there, so the text seals and only the update itself can refuse it.
      const ended = await holdQueueForSessionEnd(FINGERPRINT, 1000)
      expect(ended).not.toBeNull()
      ended!.release()
      if (movedOn) {
        expect(await casStub(record.id, record.rev, { held: undefined, retryCount: 0 }, queueGuard())).toBe(true)
        expect(await casStub(record.id, record.rev! + 1, { held: 'base-changed' }, queueGuard())).toBe(true)
      }
      const before = await records()
      expect(before.map((held) => held.body)).toEqual([A_BODY])

      expect(await write(A2_BODY, known)).toBe('blocked')
      expect(await records()).toEqual(before)

      // The control: once the session starts again, the same write updates the record in place.
      await ended!.reopen()
      expect(await write(A2_BODY, known)).toMatchObject({ id: record.id, rev: before[0]!.rev! + 1 })
      expect((await records()).map((held) => held.body)).toEqual([A2_BODY])
    })

    it('never replaces a record another tab rewrote with the same text and its own copy item', async () => {
      const { write, known, record, account, collection, peerItem, id, baseA } = await ownRecord()
      const B = await openTab(account, collection, peerItem)
      const reopenedB = await B.etebase.openHeldNoteRecords()
      if (reopenedB === 'not-ready') throw new Error('synthetic: the key is not ready')
      const copyB = { uid: 'synthetic-copy-uid-b', item: 'AAAA', revision: 'synthetic-copy-rev-b', sent: ['synthetic-copy-rev-b'] }
      const writtenB = await B.etebase.writeHeldNoteRecord(
        id, collection.uid, { title: A_TITLE, content: A_BODY }, baseA, copyB, reopenedB[0]!.ref, 'base-changed',
      )
      expect(writtenB).toMatchObject({ id: record.id, rev: record.rev! + 1 })

      expect(await write(A_BODY, known)).toBe('other-tab')
      expect((await records()).map((held) => [held.rev, held.body, held.copy])).toEqual([[record.rev! + 1, A_BODY, copyB]])
    })
  })

  describe('another tab\'s record write reaches the other tabs', () => {
    /** Tab A holds its refused text in a record; tab B reopens it and types nothing. */
    async function bReopensText() {
      const setup = await tabAHoldsText()
      const B = await openTab(setup.account, setup.collection, setup.peerItem)
      await B.notes.reopenHeldNoteText()
      expect(B.notes.getHeldNoteDraft(setup.id)?.draft.content).toBe(A_BODY)
      expect([...B.notes.noteIdsWithTextOnlyInPage()]).toEqual([])
      const [record] = await getAll(queueGuard())
      return { ...setup, B, record: record! }
    }

    it('A counts its text as only in its page once B, which reopened it, stored its own text over it', async () => {
      const { id, A } = await twoTabsHoldText()
      await tasks()

      expect(await beliefOf(A)).toEqual({ pageOnlyNoteIds: [id], logOutCount: 1 })
      expect(harness.leaveAsks()).toBe(true)
    })

    it('B, which only reopened A\'s text, counts it as only in its page once A stored newer text', async () => {
      const { id, A, B, baseA, record } = await bReopensText()

      A.notes.holdNoteDraft(id, { draft: { title: A_TITLE, content: A2_BODY }, base: baseA, failed: 'changed' })
      await A.notes.settleNoteTextForCount()
      await tasks()

      expect((await records()).map((held) => [held.id, held.rev, held.body])).toEqual([[record.id, record.rev! + 1, A2_BODY]])
      expect([...B.notes.noteIdsWithTextOnlyInPage()]).toEqual([id])
      expect(A.notes.countNoteTextOnlyInPage()).toBe(0)
    })

    it('B, which only reopened A\'s text, counts it as only in its page once A\'s release deleted the record', async () => {
      const { id, A, B } = await bReopensText()

      // A's text no longer differs from the saved text (typed back), so A releases it and deletes the record.
      A.notes.releaseHeldNoteDraft(id)
      await A.notes.settleNoteTextForCount()
      await tasks()

      expect(await records()).toEqual([])
      expect(A.notes.getHeldNoteDraft(id)).toBeUndefined()
      expect([...B.notes.noteIdsWithTextOnlyInPage()]).toEqual([id])
    })

    it('a write message for the revision B holds, another record or another note changes nothing in B', async () => {
      const { account, collection, peerItem, id, B, record } = await bReopensText()
      const D = await openTab(account, collection, peerItem)

      D.otherTabs.postHeldRecordWritten(id, record.id, record.rev!)
      D.otherTabs.postHeldRecordWritten(id, 'synthetic-other-record', record.rev! + 5)
      D.otherTabs.postHeldRecordWritten('synthetic-other-note', record.id, record.rev! + 5)
      await tasks()
      expect([...B.notes.noteIdsWithTextOnlyInPage()]).toEqual([])

      // Control: the listener is live.
      D.otherTabs.postHeldRecordWritten(id, record.id, record.rev! + 1)
      await tasks()
      expect([...B.notes.noteIdsWithTextOnlyInPage()]).toEqual([id])
    })

    it('a write between B\'s queue read and its reopen leaves B counting the text as only in its page', async () => {
      const { account, collection, peerItem, id, A, baseA } = await tabAHoldsText()
      const B = await openTab(account, collection, peerItem)
      const binding = `${FINGERPRINT}|notes|${id}`
      const decrypt = crypto.subtle.decrypt.bind(crypto.subtle)
      let written = false
      vi.spyOn(crypto.subtle, 'decrypt').mockImplementation(async (params: any, key, data) => {
        if (!written && params?.additionalData && new TextDecoder().decode(params.additionalData) === binding) {
          // B has read the queue and now opens the record: A stores newer text there, and its message arrives.
          written = true
          A.notes.holdNoteDraft(id, { draft: { title: A_TITLE, content: A2_BODY }, base: baseA, failed: 'changed' })
          await A.notes.settleNoteTextForCount()
          await tasks()
        }
        return decrypt(params, key, data)
      })

      await B.notes.reopenHeldNoteText()

      expect(written).toBe(true)
      expect((await records()).map((held) => held.body)).toEqual([A2_BODY])
      expect(B.notes.getHeldNoteDraft(id)?.draft.content).toBe(A_BODY)
      expect([...B.notes.noteIdsWithTextOnlyInPage()]).toEqual([id])
    })

    it('a write in another tab while B\'s own write runs leaves B counting its text as only in its page', async () => {
      const { account, collection, peerItem, id, B } = await bReopensText()
      const reopened = B.notes.getHeldNoteDraft(id)!
      const write = B.etebase.writeHeldNoteRecord
      let overtaken = false
      vi.spyOn(B.etebase, 'writeHeldNoteRecord').mockImplementation(async (...args) => {
        const written = await write(...args)
        // B's text is in the record now; before B's page sees the result, tab D opens it and stores its own.
        const D = await openTab(account, collection, peerItem)
        await D.notes.reopenHeldNoteText()
        D.notes.holdNoteDraft(id, { draft: { title: A_TITLE, content: A3_BODY }, base: D.notes.getHeldNoteDraft(id)!.base, failed: 'unproved' })
        await D.notes.settleNoteTextForCount()
        await tasks()
        overtaken = true
        return written
      })

      B.notes.holdNoteDraft(id, { draft: { title: A_TITLE, content: B_BODY }, base: reopened.base, failed: 'unproved' })
      await B.notes.settleNoteTextForCount()

      expect(overtaken).toBe(true)
      expect((await records()).map((held) => held.body)).toEqual([A3_BODY])
      expect([...B.notes.noteIdsWithTextOnlyInPage()]).toEqual([id])
    })

    it('a page back from the back/forward cache checks its records again', async () => {
      const { id, A, B, baseA } = await bReopensText()
      // B's page is away: it hears nothing while A stores newer text.
      channels.silenceOpen()
      A.notes.holdNoteDraft(id, { draft: { title: A_TITLE, content: A2_BODY }, base: baseA, failed: 'changed' })
      await A.notes.settleNoteTextForCount()
      await tasks()
      expect([...B.notes.noteIdsWithTextOnlyInPage()]).toEqual([])

      harness.pageShow(false)
      await tasks()
      expect([...B.notes.noteIdsWithTextOnlyInPage()]).toEqual([])

      harness.pageShow(true)
      for (let i = 0; i < 50 && B.notes.countNoteTextOnlyInPage() === 0; i++) await tasks()
      expect([...B.notes.noteIdsWithTextOnlyInPage()]).toEqual([id])
      expect(A.notes.countNoteTextOnlyInPage()).toBe(0)
    })
  })

  describe('the banner\'s Discard reaches the other tabs', () => {
    it('B counts its text as only in its page once A discarded the record: Log out counts it and B takes its lock', async () => {
      const { id, A, B } = await twoTabsHoldText()
      await tasks()
      // A's own text counts as only in A since B stored its text over it: A holds its lock, B none.
      const before = noteTextLocks(locks)
      expect(before).toHaveLength(1)

      await discardInBanner(A, id)
      // The user closes A, whose own text the Discard left in its editor.
      await A.close()
      await tasks()

      expect(await records()).toEqual([])
      expect(await beliefOf(B)).toEqual({ pageOnlyNoteIds: [id], logOutCount: 1 })
      const after = noteTextLocks(locks)
      expect(after).toHaveLength(1)
      expect(after).not.toEqual(before)
    })

    it('A, which only wrote the record and never reopened it, hears B\'s Discard', async () => {
      const { id, A, B } = await twoTabsHoldText()

      await discardInBanner(B, id)
      await B.close()
      await tasks()

      expect(await beliefOf(A)).toEqual({ pageOnlyNoteIds: [id], logOutCount: 1 })
    })

    it('B\'s leave prompt asks once another tab\'s Discard reached it, and not before', async () => {
      const { account, collection, peerItem, id, A } = await twoTabsHoldText()
      // Only B is left with text; the Discard comes from a tab that holds none.
      await A.close()
      const D = await openTab(account, collection, peerItem)
      expect(harness.leaveAsks()).toBe(false)

      await discardInBanner(D, id)
      await tasks()

      expect(harness.leaveAsks()).toBe(true)
    })

    it('a Discard of another record or another note changes nothing in B', async () => {
      const { account, collection, peerItem, id, B, heldB } = await twoTabsHoldText()
      const D = await openTab(account, collection, peerItem)

      D.notes.heldNoteRecordDiscarded('synthetic-other-note', heldB.id)
      D.notes.heldNoteRecordDiscarded(id, 'synthetic-other-record')
      await tasks()
      expect([...B.notes.noteIdsWithTextOnlyInPage()]).toEqual([])

      // Control: the listener is live.
      D.notes.heldNoteRecordDiscarded(id, heldB.id)
      await tasks()
      expect([...B.notes.noteIdsWithTextOnlyInPage()]).toEqual([id])
    })

    it('a Discard between B\'s queue read and its reopen leaves B counting the text as only in its page', async () => {
      const { account, collection, peerItem, id, A } = await tabAHoldsText()
      const B = await openTab(account, collection, peerItem)
      const binding = `${FINGERPRINT}|notes|${id}`
      const decrypt = crypto.subtle.decrypt.bind(crypto.subtle)
      let discarded = false
      vi.spyOn(crypto.subtle, 'decrypt').mockImplementation(async (params: any, key, data) => {
        if (!discarded && params?.additionalData && new TextDecoder().decode(params.additionalData) === binding) {
          // B has read the queue and now opens the record: A's Discard lands, and its message arrives.
          discarded = true
          await discardInBanner(A, id)
          await tasks()
        }
        return decrypt(params, key, data)
      })

      await B.notes.reopenHeldNoteText()

      expect(discarded).toBe(true)
      expect(B.notes.getHeldNoteDraft(id)?.draft.content).toBe(A_BODY)
      expect(await records()).toEqual([])
      expect([...B.notes.noteIdsWithTextOnlyInPage()]).toEqual([id])
    })

    it('a Discard while B\'s record write runs leaves B counting the text as only in its page', async () => {
      const { account, collection, peerItem, id, A } = await tabAHoldsText()
      const B = await openTab(account, collection, peerItem)
      await B.notes.reopenHeldNoteText()
      const reopened = B.notes.getHeldNoteDraft(id)!
      const write = B.etebase.writeHeldNoteRecord
      let discarded = false
      vi.spyOn(B.etebase, 'writeHeldNoteRecord').mockImplementation(async (...args) => {
        const written = await write(...args)
        // B's text is in the record now; before B's page sees the result, A's banner deletes it.
        expect((await records()).map((record) => record.body)).toEqual([B_BODY])
        discarded = true
        await discardInBanner(A, id)
        await tasks()
        return written
      })

      B.notes.holdNoteDraft(id, { draft: { title: A_TITLE, content: B_BODY }, base: reopened.base, failed: 'unproved' })
      await B.notes.settleNoteTextForCount()

      expect(discarded).toBe(true)
      expect(await records()).toEqual([])
      expect([...B.notes.noteIdsWithTextOnlyInPage()]).toEqual([id])
    })

    it('posts note ids, record ids and revisions only: no text, title or account data', async () => {
      const { id, A, heldB } = await twoTabsHoldText()

      await discardInBanner(A, id)
      await tasks()

      const posted = channels.posted.filter((message) => message.name === HELD_RECORDS_CHANNEL)
      // A's record write, B's, then A's Discard.
      expect(posted.map((message) => message.data)).toEqual([
        { type: 'held-record-written', noteId: id, recordId: heldB.id, rev: 1 },
        { type: 'held-record-written', noteId: id, recordId: heldB.id, rev: heldB.rev },
        { type: 'held-record-discarded', noteId: id, recordId: heldB.id },
      ])
      const raw = JSON.stringify(channels.posted)
      for (const text of PRIVATE_STRINGS) expect(raw).not.toContain(text)
    })

    it('without BroadcastChannel, the Discard works in its own tab as before and other tabs are not told', async () => {
      channels.restore()
      const original = Object.getOwnPropertyDescriptor(globalThis, 'BroadcastChannel')
      delete (globalThis as { BroadcastChannel?: unknown }).BroadcastChannel
      try {
        const { id, A, B } = await twoTabsHoldText()

        await discardInBanner(A, id)
        await tasks()

        expect(A.notes.countNoteTextOnlyInPage()).toBe(1)
        expect([...B.notes.noteIdsWithTextOnlyInPage()]).toEqual([])
      } finally {
        if (original) Object.defineProperty(globalThis, 'BroadcastChannel', original)
        channels = installBroadcastChannels()
      }
    })
  })
})

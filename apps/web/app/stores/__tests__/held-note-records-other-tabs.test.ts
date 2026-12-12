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

import { _resetForTests as resetOfflineQueue, casStub, getAll } from '@/app/lib/offline-queue'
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
    await tasks()
  }
  openTabs.push(close)
  return { notes, etebase, localOnly, close }
}

type Tab = Awaited<ReturnType<typeof openTab>>

/** What decides a tab's leave prompt and its Log out: its page-only note ids and its own Log out count. */
async function beliefOf(tab: Tab) {
  const changes = await tab.localOnly.readLocalOnlyChanges(tab.localOnly.captureSignOutAccount())
  return { pageOnlyNoteIds: [...tab.notes.noteIdsWithTextOnlyInPage()], logOutCount: changes?.count ?? null }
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

describe('held note text in two tabs of one browser (#1113 D1)', () => {
  const originalRequest = EtebaseRequest.default
  let server: ReferenceServer
  let channels: BroadcastChannels
  let locks: NamedLocks

  beforeEach(async () => {
    await resetOfflineQueue()
    await resetDataCache()
    await deleteDatabase('silentsuite-offline-queue')
    await deleteDatabase('silentsuite-data-cache')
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
    // Each tab counts its own text as kept in the record.
    expect(await beliefOf(B)).toEqual({ pageOnlyNoteIds: [], logOutCount: 1 })
    expect(setup.A.notes.countNoteTextOnlyInPage()).toBe(0)
    return { ...setup, B, heldB: held! }
  }

  /** Tab B closes (its memory is gone); a new tab C opens the note and shows what the device holds for it. */
  async function closeAndReopenIn(closing: Tab[], account: any, collection: any, peerItem: any, id: string) {
    for (const tab of closing) await tab.close()
    const C = await openTab(account, collection, peerItem)
    await C.notes.reopenHeldNoteText()
    return C.notes.getHeldNoteDraft(id)?.draft.content ?? null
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
})

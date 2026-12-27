// @vitest-environment node
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

/**
 * An offline note edit that replay held because this account can no longer edit the note's
 * notebook, in two tabs of one browser. Each tab is a fresh module graph (vi.resetModules()),
 * so each has its own page memory, while all of them share IndexedDB (fake-indexeddb), the
 * Etebase SDK (CommonJS, outside Vitest's module graph), the server stub, an in-memory
 * BroadcastChannel, named Web Locks and one jsdom window, as in
 * held-note-records-other-tabs.test.ts. All data is synthetic.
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
    /** The user comes back to the tabs from another window. */
    comeBack() {
      window.dispatchEvent(new window.Event('focus'))
    },
    restore() {
      if (previous) Object.defineProperty(globalThis, 'window', previous)
      else delete (globalThis as any).window
      window.close()
    },
  }
})

const toastMock = vi.hoisted(() => ({ showErrorToast: vi.fn(), showWarningToast: vi.fn() }))
vi.mock('@/app/stores/use-toast-store', () => toastMock)
vi.mock('@/app/stores/use-label-suggestions-store', () => ({
  useLabelSuggestionsStore: { getState: () => ({ recordUsage: vi.fn() }) },
}))

import { _resetForTests as resetOfflineQueue, casStub, getAll } from '@/app/lib/offline-queue'
import { _resetKeptChangesForTests } from '@/app/lib/kept-changes'
import { _resetForTests as resetDataCache } from '@/app/lib/data-cache'
import {
  installBroadcastChannels,
  installNamedLocks,
  type BroadcastChannels,
  type NamedLocks,
} from '@/app/lib/__tests__/web-locks-test-utils'
import { EtebaseRequest, FINGERPRINT, deleteDatabase, makeSavedNote, memoryPinStore, queueGuard, serverText } from './web744-sdk-fixture'
import { SharingServer, openRecordPayload } from './read-only-sharing-server'

vi.setConfig({ testTimeout: 30_000 })

const BASE_TITLE = 'Base title read-only tabs'
const BASE_BODY = 'BASE BODY read-only tabs'
const DRAFT_TITLE = 'PRIVATE TITLE TYPED OFFLINE'
const DRAFT_BODY = 'PRIVATE TEXT TYPED OFFLINE IN TAB A'
const A2_BODY = `${DRAFT_BODY} PRIVATE A2 MORE TYPED IN TAB A`
const B2_BODY = `${DRAFT_BODY} PRIVATE B2 MORE TYPED IN TAB B`
const SHARED = 'Shared notebook read-only tabs'
const OWN = 'Own notebook read-only tabs'
const PRIVATE_STRINGS = [DRAFT_TITLE, DRAFT_BODY, A2_BODY, B2_BODY, BASE_TITLE, BASE_BODY, SHARED, OWN, FINGERPRINT]
const HELD_RECORDS_CHANNEL = 'silentsuite-held-note-records'

/** What the device holds for the note: each record's id, revision, how it is held and the body it opens to. */
async function records(): Promise<{ id: string; rev: number | undefined; held: unknown; body: string | null }[]> {
  const all = await getAll(queueGuard())
  return Promise.all(all.map(async (record) => {
    const opened = await openRecordPayload(record, FINGERPRINT)
    return { id: record.id, rev: record.rev, held: record.held, body: opened?.body?.content ?? null }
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

// What navigator.onLine says in every tab.
let online = true

/** A tab: a fresh module graph signed in to the same account, showing the server's row in a writable shared notebook. */
async function openTab(account: any, shared: any, own: any, cachedItem: any) {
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
  const epochs = await import('@/app/lib/account-epoch')
  etebase.useEtebaseStore.setState(etebase.useEtebaseStore.getInitialState(), true)
  etebase.useEtebaseStore.setState({
    account,
    accountFingerprint: FINGERPRINT,
    collections: { calendar: [], tasks: [], contacts: [], notes: [shared, own], preferences: [] },
    itemCache: new Map([[cachedItem.uid, cachedItem._clone()]]),
    itemTypeMap: new Map([[cachedItem.uid, 'notes']]),
    itemCollectionMap: new Map([[cachedItem.uid, shared.uid]]),
    domainLoadState: { calendar: 'loaded', tasks: 'loaded', contacts: 'loaded', notes: 'loaded', preferences: 'unknown' },
    isInitialized: true,
    syncEngine: null,
  } as any)
  auth.useAuthStore.setState({ canWrite: () => true } as any)
  const listNotebooks = (sharedAccess: number) => notebooks.useNotebookStore.setState({
    activeListId: 'all',
    lists: [
      { id: shared.uid, name: SHARED, color: '#fff', visible: true, accessLevel: sharedAccess },
      { id: own.uid, name: OWN, color: '#fff', visible: true, accessLevel: 2 },
    ],
  } as any)
  listNotebooks(2)
  notes.useNoteStore.setState({ notes: [rowOf(shared, cachedItem, BASE_BODY)] } as any)
  let closed = false
  const close = async () => {
    if (closed) return
    closed = true
    // A record write or a notebook list read still running ends first: one that ran on after the
    // connections closed would open the database again and block the next test's delete of it.
    await Promise.race([notes.settleNoteTextForCount(), new Promise((resolve) => setTimeout(resolve, 5000))])
    await Promise.race([etebase._settleDeletedNotebookReconcileForTests(), new Promise((resolve) => setTimeout(resolve, 5000))])
    notes.resetNoteLifecycle()
    await etebase._resetDeletedNotebooksForTests()
    await queue._resetForTests()
    await cache._resetForTests()
    await kept._resetKeptChangesForTests()
    await tasks()
  }
  openTabs.push(close)
  const guard = { accountEpoch: epochs.getAccountEpoch(), accountFingerprint: FINGERPRINT }
  return { notes, etebase, notebooks, localOnly, queue, guard, listNotebooks, close }
}

type Tab = Awaited<ReturnType<typeof openTab>>

/** What decides a tab's leave prompt and its Log out: its page-only note ids and its own Log out count. */
async function beliefOf(tab: Tab) {
  const changes = await tab.localOnly.readLocalOnlyChanges(tab.localOnly.captureSignOutAccount())
  return { pageOnlyNoteIds: [...tab.notes.noteIdsWithTextOnlyInPage()], logOutCount: changes?.count ?? null }
}

/** This tab runs replay, as the sync store does once it is online. */
async function replayIn(tab: Tab) {
  const results = await tab.queue.replay(
    (queued, checkpoint) => tab.etebase.useEtebaseStore.getState().replayQueuedMutation(queued, tab.guard, checkpoint),
    tab.guard,
  )
  return results.map((result) => ({ success: result.success, error: result.error ?? null }))
}

/** A save in `tab` that the list refuses as read-only, with nothing sent, held as the editor holds it. */
async function readOnlySave(tab: Tab, id: string, draft: { title: string; content: string }, base: any) {
  const reasons: unknown[] = []
  expect(await tab.notes.useNoteStore.getState().updateNote(id, draft, { base, onRefused: (reason) => reasons.push(reason) })).toBe(false)
  expect(reasons).toEqual(['read-only'])
  tab.notes.holdNoteDraft(id, { draft, base, failed: 'read-only' })
  await tab.notes.settleNoteTextForCount()
}

describe('an offline note edit held as read-only, in two tabs of one browser', () => {
  const originalRequest = EtebaseRequest.default
  const onLineDescriptor = Object.getOwnPropertyDescriptor(globalThis.navigator, 'onLine')
  let server: SharingServer
  let channels: BroadcastChannels
  let locks: NamedLocks

  beforeEach(async () => {
    await resetOfflineQueue()
    await resetDataCache()
    await _resetKeptChangesForTests()
    await deleteDatabase('silentsuite-offline-queue')
    await deleteDatabase('silentsuite-data-cache')
    await deleteDatabase('silentsuite-kept-changes')
    server = new SharingServer()
    EtebaseRequest.default = (url: string, options: unknown) => server.handle(url, options)
    online = true
    Object.defineProperty(globalThis.navigator, 'onLine', { configurable: true, get: () => online })
    channels = installBroadcastChannels()
    locks = installNamedLocks()
  })

  afterEach(async () => {
    vi.restoreAllMocks()
    online = true
    for (const close of openTabs.splice(0)) await close()
    EtebaseRequest.default = originalRequest
    if (onLineDescriptor) Object.defineProperty(globalThis.navigator, 'onLine', onLineDescriptor)
    else delete (globalThis.navigator as any).onLine
    channels.restore()
    locks.restore()
  })

  afterAll(() => {
    harness.restore()
  })

  /**
   * A note in a shared notebook, open in tabs A and B after their page starts, and the member's notebook.
   * With `aOnNotes` false, tab A shows another page: it has no Notes page start.
   */
  async function twoTabsOnSharedNote(aOnNotes = true) {
    const { account, collection: shared, item } = await makeSavedNote(BASE_TITLE, BASE_BODY)
    server.seed(shared, [item])
    const own = await account.getCollectionManager().create('etebase.md.note', { name: OWN, mtime: 1 }, '')
    own.encryptedCollection.__markSaved()
    server.seed(own, [])
    const id = item.uid as string
    // Replay's dynamic imports resolve in the module graph opened last: A, which runs it, opens last.
    const B = await openTab(account, shared, own, item)
    await B.notes.reopenHeldNoteText()
    const A = await openTab(account, shared, own, item)
    if (aOnNotes) await A.notes.reopenHeldNoteText()
    const base = { title: BASE_TITLE, content: BASE_BODY, revision: item.etag as string }
    return { account, shared, own, item, id, A, B, base }
  }

  /**
   * Tab A saves an edit while offline (queued as a v1 record), the owner makes the notebook read-only,
   * and A's replay holds the edit as the note's held text; both tabs have taken it in.
   */
  async function bothTabsHoldReplayedText(aOnNotes = true) {
    const setup = await twoTabsOnSharedNote(aOnNotes)
    const { id, A, B, base, shared } = setup
    server.offline = true
    expect(await A.notes.useNoteStore.getState().updateNote(id, { title: DRAFT_TITLE, content: DRAFT_BODY }, { base })).toBe(true)
    server.offline = false
    const [queued] = await getAll(queueGuard())
    expect(await openRecordPayload(queued, FINGERPRINT)).toMatchObject({ v: 1, body: { content: DRAFT_BODY } })
    server.readOnly.add(shared.uid)

    expect(await replayIn(A)).toEqual([{ success: false, error: expect.any(String) }])

    expect(server.writes().map((request) => request.status)).toEqual([403])
    const held = { draft: { title: DRAFT_TITLE, content: DRAFT_BODY }, failed: 'read-only' }
    expect(A.notes.getHeldNoteDraft(id)).toMatchObject(held)
    await vi.waitFor(() => expect(B.notes.getHeldNoteDraft(id)).toMatchObject(held))
    const [record] = await records()
    expect(record).toEqual({ id: queued!.id, rev: (queued!.rev as number) + 1, held: 'retry-exhausted', body: DRAFT_BODY })
    // A's replay read the notebook list again: A's list shows it read-only.
    await A.etebase._settleDeletedNotebookReconcileForTests()
    expect(A.notebooks.useNotebookStore.getState().lists.find((list) => list.id === shared.uid)?.accessLevel).toBe(0)
    return { ...setup, record: record! }
  }

  it('T11: replay in one tab brings the held text back in the other tab too, told by note and record id only', async () => {
    const { id, A, B, record } = await bothTabsHoldReplayedText()

    const told = channels.posted.filter((message) => message.name === HELD_RECORDS_CHANNEL).map((message) => message.data)
    expect(told).toEqual([{ type: 'held-record-read-only', noteId: id, recordId: record.id }])
    for (const text of PRIVATE_STRINGS) expect(JSON.stringify(channels.posted)).not.toContain(text)
    // Only that note's editor reopens in each tab; the page-start generation stays.
    expect(A.notes.useNoteStore.getState().heldTextReopenedNotes).toEqual({ [id]: 1 })
    expect(B.notes.useNoteStore.getState().heldTextReopenedNotes).toEqual({ [id]: 1 })
  })

  it('T11: each tab counts the text as kept in the rewritten record, also when the user comes back to it', async () => {
    const { A, B } = await bothTabsHoldReplayedText()

    expect(await beliefOf(A)).toEqual({ pageOnlyNoteIds: [], logOutCount: 1 })
    expect(await beliefOf(B)).toEqual({ pageOnlyNoteIds: [], logOutCount: 1 })
    expect(harness.leaveAsks()).toBe(false)

    // Coming back reads the record again and compares it with what each tab took in: still the same text.
    harness.comeBack()
    await new Promise((resolve) => setTimeout(resolve, 400))
    await tasks()
    expect(await beliefOf(A)).toEqual({ pageOnlyNoteIds: [], logOutCount: 1 })
    expect(await beliefOf(B)).toEqual({ pageOnlyNoteIds: [], logOutCount: 1 })
    expect(harness.leaveAsks()).toBe(false)
  })

  it('T11: after a Retry that replay holds again, each tab still counts the text as kept, and its next edit is stored in the record', async () => {
    const { id, A, B, record } = await bothTabsHoldReplayedText()

    // The banner's Retry while the notebook is still read-only: replay holds the record again at once.
    expect(await casStub(record.id, record.rev, { held: undefined, retryCount: 0 }, queueGuard())).toBe(true)
    expect(await replayIn(A)).toEqual([{ success: false, error: expect.any(String) }])
    const [again] = await records()
    expect(again).toEqual({ id: record.id, rev: record.rev! + 2, held: 'retry-exhausted', body: DRAFT_BODY })

    // Coming back compares the record's text with what each tab took in: the same, at a later revision.
    harness.comeBack()
    await new Promise((resolve) => setTimeout(resolve, 400))
    await tasks()
    expect(await beliefOf(A)).toEqual({ pageOnlyNoteIds: [], logOutCount: 1 })
    expect(await beliefOf(B)).toEqual({ pageOnlyNoteIds: [], logOutCount: 1 })

    // A types more: its text goes into that record, at its current revision.
    await readOnlySave(A, id, { title: DRAFT_TITLE, content: A2_BODY }, A.notes.getHeldNoteDraft(id)!.base)
    expect(await records()).toEqual([{ id: record.id, rev: record.rev! + 3, held: 'retry-exhausted', body: A2_BODY }])
    expect(await beliefOf(A)).toEqual({ pageOnlyNoteIds: [], logOutCount: 1 })
  })

  it('T11: a tab that took the text in on another page hears the other tab store newer text in the record', async () => {
    const { id, A, B, record } = await bothTabsHoldReplayedText(false)
    expect(await beliefOf(A)).toEqual({ pageOnlyNoteIds: [], logOutCount: 1 })

    // B types more on the text; its save is refused as read-only and stored in the record.
    B.listNotebooks(0)
    await readOnlySave(B, id, { title: DRAFT_TITLE, content: B2_BODY }, B.notes.getHeldNoteDraft(id)!.base)
    expect(await records()).toEqual([{ id: record.id, rev: record.rev! + 1, held: 'retry-exhausted', body: B2_BODY }])
    await tasks()

    // A no longer counts its text as kept in the record: closing A asks first, and its Log out counts the note.
    expect(await beliefOf(A)).toEqual({ pageOnlyNoteIds: [id], logOutCount: 1 })
    expect(harness.leaveAsks()).toBe(true)
  })

  /**
   * What an open editor of the note does once the list shows the notebook writable again
   * (page.tsx): it saves its held text from the held record's base, and releases it once saved.
   */
  async function editorResends(tab: Tab, id: string): Promise<boolean> {
    const held = tab.notes.getHeldNoteDraft(id)!
    const saved = await tab.notes.useNoteStore.getState().updateNote(id, held.draft, { base: held.base })
    if (saved) tab.notes.releaseHeldNoteDraft(id)
    await tab.notes.settleNoteTextForCount()
    return saved
  }

  /**
   * The first write of the shared note waits until a second one has gone out, then lands first, and the
   * second after it. Bounded: if no second write comes within two seconds, the first goes on alone.
   */
  function secondWriteBeforeFirstLands(shared: any) {
    const isWrite = (url: string, options: any) => String(options?.method ?? 'get').toLowerCase() === 'post' && url.includes(shared.uid) && url.includes('item/transaction')
    let releaseFirst!: () => void
    const firstMayLand = new Promise<void>((resolve) => { releaseFirst = resolve })
    let firstLanded!: () => void
    const firstDone = new Promise<void>((resolve) => { firstLanded = resolve })
    const bound = setTimeout(releaseFirst, 2000)
    const order: string[] = []
    let writes = 0
    EtebaseRequest.default = async (url: string, options: any) => {
      if (!isWrite(url, options)) return server.handle(url, options)
      writes += 1
      if (writes === 1) {
        await firstMayLand
        try {
          return await server.handle(url, options)
        } finally {
          order.push('first landed')
          firstLanded()
        }
      }
      if (writes === 2) {
        order.push('second went out')
        clearTimeout(bound)
        releaseFirst()
        await firstDone
      }
      return server.handle(url, options)
    }
    return order
  }

  describe('T16: both tabs send the text they took in once the notebook is writable again', () => {
    async function writableInBoth() {
      const setup = await bothTabsHoldReplayedText()
      const { shared, A, B } = setup
      server.readOnly.delete(shared.uid)
      A.listNotebooks(2)
      B.listNotebooks(2)
      return { ...setup, writesBefore: server.writes().length }
    }

    /** Neither tab holds the text any more, nor counts it as only in its page, and the record is gone. */
    async function nothingLeft(A: Tab, B: Tab, id: string) {
      return {
        held: [A.notes.getHeldNoteDraft(id), B.notes.getHeldNoteDraft(id)],
        onlyInPage: [[...A.notes.noteIdsWithTextOnlyInPage()], [...B.notes.noteIdsWithTextOnlyInPage()]],
        kept: await records(),
      }
    }
    const NOTHING_LEFT = { held: [undefined, undefined], onlyInPage: [[], []], kept: [] }

    it('the other tab\'s write goes out before the first lands: the server refuses it, and that tab finds the text saved', async () => {
      const { account, shared, item, id, A, B, writesBefore } = await writableInBoth()
      const order = secondWriteBeforeFirstLands(shared)

      // Both tabs' editors send it at once, as the list turns writable in each.
      const saved = await Promise.all([editorResends(A, id), editorResends(B, id)])
      await tasks()

      // The second write is conditional on the same revision as the first, so the server refuses it, and
      // that tab finds the server already holding exactly its text: its save ends accepted too.
      expect(order).toEqual(['second went out', 'first landed'])
      expect(saved).toEqual([true, true])
      expect(server.writes().slice(writesBefore).map((request) => request.status)).toEqual([200, 409])
      expect(await serverText(account, shared, item.uid)).toBe(DRAFT_BODY)
      expect(await nothingLeft(A, B, id)).toEqual(NOTHING_LEFT)
    })

    it('the other tab sends after the first write landed: it finds the text saved and writes nothing', async () => {
      const { account, shared, item, id, A, B, writesBefore } = await writableInBoth()

      const saved = [await editorResends(A, id), await editorResends(B, id)]
      await tasks()

      expect(saved).toEqual([true, true])
      expect(server.writes().slice(writesBefore).map((request) => request.status)).toEqual([200])
      expect(await serverText(account, shared, item.uid)).toBe(DRAFT_BODY)
      expect(await nothingLeft(A, B, id)).toEqual(NOTHING_LEFT)
    })
  })

  /** The notebook is writable again for this member, and `tabs` list it so. */
  function writeAccessBack(shared: any, ...tabs: Tab[]) {
    server.readOnly.delete(shared.uid)
    for (const tab of tabs) tab.listNotebooks(2)
  }

  it('T17: a Discard in this tab, then write access back: neither tab\'s editor sends the discarded text', async () => {
    const { account, shared, item, id, A, B, record } = await bothTabsHoldReplayedText()

    // The banner's Discard in A deletes the record at its revision and tells the page, which tells B.
    expect(await casStub(record.id, record.rev!, 'delete', queueGuard())).toBe(true)
    A.notes.heldNoteRecordDiscarded(id, record.id)
    await tasks()
    writeAccessBack(shared, A, B)
    const writesBefore = server.writes().length

    const sent = [await editorResends(A, id), await editorResends(B, id)]

    // Nothing was sent, the server keeps its text, and the text came back into no record.
    expect(server.writes().slice(writesBefore)).toEqual([])
    expect(await serverText(account, shared, item.uid)).toBe(BASE_BODY)
    expect(sent).toEqual([false, false])
    expect(await records()).toEqual([])
    // Each editor keeps the text, which is only in its page, as after any Discard.
    expect(A.notes.getHeldNoteDraft(id)?.draft.content).toBe(DRAFT_BODY)
    expect(B.notes.getHeldNoteDraft(id)?.draft.content).toBe(DRAFT_BODY)
    expect([[...A.notes.noteIdsWithTextOnlyInPage()], [...B.notes.noteIdsWithTextOnlyInPage()]]).toEqual([[id], [id]])
  })

  it('T17: a Discard in another tab, then write access back: this tab\'s editor sends nothing', async () => {
    const { account, shared, item, id, A, B, record } = await bothTabsHoldReplayedText()

    // The banner's Discard in B; A hears of it only through the channel.
    expect(await casStub(record.id, record.rev!, 'delete', queueGuard())).toBe(true)
    B.notes.heldNoteRecordDiscarded(id, record.id)
    await tasks()
    writeAccessBack(shared, A)
    const writesBefore = server.writes().length

    const sent = await editorResends(A, id)

    expect(server.writes().slice(writesBefore)).toEqual([])
    expect(await serverText(account, shared, item.uid)).toBe(BASE_BODY)
    expect(sent).toBe(false)
    expect(await records()).toEqual([])
  })

  it('T17: a Discard this tab was never told of, then write access back: the editor reads the record again and sends nothing', async () => {
    const { account, shared, item, id, A, record } = await bothTabsHoldReplayedText()

    // Another tab's Discard whose message never came (a browser without BroadcastChannel, or a tab
    // closed before it told): the record is gone, and A still counts its text as kept there.
    expect(await casStub(record.id, record.rev!, 'delete', queueGuard())).toBe(true)
    expect([...A.notes.noteIdsWithTextOnlyInPage()]).toEqual([])
    writeAccessBack(shared, A)
    const writesBefore = server.writes().length

    const sent = await editorResends(A, id)

    expect(server.writes().slice(writesBefore)).toEqual([])
    expect(await serverText(account, shared, item.uid)).toBe(BASE_BODY)
    expect(sent).toBe(false)
    // The text is only in A's page now, and in no record.
    expect([...A.notes.noteIdsWithTextOnlyInPage()]).toEqual([id])
    expect(await records()).toEqual([])
  })

  it('T17: tab B holds newer text than tab A, and A\'s editor sends first: B\'s text ends up on the server', async () => {
    const { account, shared, item, id, A, B, record } = await bothTabsHoldReplayedText()

    // B types more on the text it took in; its save is refused as read-only and stored in the record.
    B.listNotebooks(0)
    await readOnlySave(B, id, { title: DRAFT_TITLE, content: B2_BODY }, B.notes.getHeldNoteDraft(id)!.base)
    expect(await records()).toEqual([{ id: record.id, rev: record.rev! + 1, held: 'retry-exhausted', body: B2_BODY }])
    await tasks()
    const writesBefore = server.writes().length

    // A's list shows the notebook writable first, so its editor sends first: A's older text goes nowhere.
    writeAccessBack(shared, A)
    const sentFromA = await editorResends(A, id)
    // Then B's list does.
    B.listNotebooks(2)
    const sentFromB = await editorResends(B, id)

    // B's newer text is saved, in the one write sent.
    expect(await serverText(account, shared, item.uid)).toBe(B2_BODY)
    expect(server.writes().slice(writesBefore).map((request) => request.status)).toEqual([200])
    expect([sentFromA, sentFromB]).toEqual([false, true])
    expect(await records()).toEqual([])
  })

  it('T17: another tab storing the same text in the record again does not stop this tab\'s editor sending it', async () => {
    const { account, shared, item, id, A, B, record } = await bothTabsHoldReplayedText()

    // B's save of the text it took in is refused again (its list was behind): B stores that same text again.
    B.listNotebooks(0)
    await readOnlySave(B, id, { title: DRAFT_TITLE, content: DRAFT_BODY }, B.notes.getHeldNoteDraft(id)!.base)
    expect(await records()).toEqual([{ id: record.id, rev: record.rev! + 1, held: 'retry-exhausted', body: DRAFT_BODY }])
    await tasks()
    writeAccessBack(shared, A)
    const writesBefore = server.writes().length

    expect(await editorResends(A, id)).toBe(true)

    expect(server.writes().slice(writesBefore).map((request) => request.status)).toEqual([200])
    expect(await serverText(account, shared, item.uid)).toBe(DRAFT_BODY)
  })

  it('T17: a copy another tab stored in the record stays there when this tab saves the same text while read-only: a reload re-sends that copy, not a second one', async () => {
    const { account, shared, own, item, id, A, B } = await bothTabsHoldReplayedText()
    const liveCopies = async () => (await account.getCollectionManager().getItemManager(own).list()).data
      .filter((candidate: any) => !candidate.isDeleted)
    const storedCopyUid = async () => {
      const all = await getAll(queueGuard())
      expect(all).toHaveLength(1)
      return (await openRecordPayload(all[0], FINGERPRINT))?.copy?.uid ?? null
    }

    // B saves the text as a copy in the member's own notebook: the copy lands, but its response is lost.
    let lose = true
    EtebaseRequest.default = async (url: string, options: any) => {
      const response = await server.handle(url, options)
      if (lose && String(options?.method).toLowerCase() === 'post' && url.includes(own.uid) && url.includes('item/transaction')) {
        lose = false
        throw new TypeError('Network request failed')
      }
      return response
    }
    expect(await B.notes.useNoteStore.getState().saveNoteCopy(id, B.notes.getHeldNoteDraft(id)!, own.uid)).toEqual({ kind: 'failed', reason: 'unconfirmed' })
    await B.notes.settleNoteTextForCount()
    await tasks()
    expect(lose).toBe(false)
    expect(await liveCopies()).toHaveLength(1)
    const copyUid = await storedCopyUid()
    expect(copyUid).toEqual(expect.any(String))

    // A, whose list still shows the notebook read-only, saves the same text, as its editor does when it closes.
    const draft = { title: DRAFT_TITLE, content: DRAFT_BODY }
    const base = A.notes.getHeldNoteDraft(id)!.base
    let refused: string | undefined
    let notSent = false
    expect(await A.notes.useNoteStore.getState().updateNote(id, draft, {
      base,
      onRefused: (reason) => { refused = reason ?? 'unproved' },
      onNotSent: () => { notSent = true },
    })).toBe(false)
    if (!notSent) A.notes.holdNoteDraft(id, { draft, base, failed: (refused ?? 'error') as any })
    await A.notes.settleNoteTextForCount()
    await tasks()

    // The record still holds B's copy; A's text counts as only in A's page.
    expect(await storedCopyUid()).toBe(copyUid)
    expect([...A.notes.noteIdsWithTextOnlyInPage()]).toEqual([id])

    // After a reload, the copy retry sends B's stored item again: one copy on the server.
    await A.close()
    await B.close()
    const C = await openTab(account, shared, own, item)
    await C.notes.reopenHeldNoteText()
    const held = C.notes.getHeldNoteDraft(id)!
    expect(held.copy).toBe('unconfirmed')
    expect((await C.notes.useNoteStore.getState().saveNoteCopy(id, held, own.uid)).kind).toBe('copied')
    const copies = await liveCopies()
    expect(copies.map((copy: any) => copy.uid)).toEqual([copyUid])
  })

  /**
   * What an editor opening on the note's held text does (page.tsx, the effect that saves held text on
   * open): text held after a failed save is sent again from the held record's base; refused text, a
   * running copy and text whose copy may be on the server wait for an edit (read-only-refusal.test.tsx,
   * U4 and U7). Resolves whether it was sent and saved.
   */
  async function editorOpens(tab: Tab, id: string): Promise<boolean> {
    const held = tab.notes.getHeldNoteDraft(id)!
    if (tab.notes.isNoteRefusal(held.failed) || held.copy === 'running') return false
    if (held.copy && tab.notes.noteCopyMayHaveLanded(id)) return false
    return editorResends(tab, id)
  }

  it('T17: a copy that may be on the server in a notebook no longer offered keeps its text from saving on open after a reload, once the record no longer carries that copy', async () => {
    const { account, shared, own, item, id, A, B } = await bothTabsHoldReplayedText()
    const liveCopies = async () => (await account.getCollectionManager().getItemManager(own).list()).data
      .filter((candidate: any) => !candidate.isDeleted)
    const storedCopyUids = async () => Promise.all((await getAll(queueGuard()))
      .map(async (record) => (await openRecordPayload(record, FINGERPRINT))?.copy?.uid ?? null))
    const hideOwn = (tab: Tab) => tab.notebooks.useNotebookStore.setState((state: any) => ({
      lists: state.lists.map((list: any) => (list.id === own.uid ? { ...list, visible: false } : list)),
    }) as any)

    // A saves the text as a copy in the member's own notebook: the copy lands, but its response is lost.
    let lose = true
    EtebaseRequest.default = async (url: string, options: any) => {
      const response = await server.handle(url, options)
      if (lose && String(options?.method).toLowerCase() === 'post' && url.includes(own.uid) && url.includes('item/transaction')) {
        lose = false
        throw new TypeError('Network request failed')
      }
      return response
    }
    expect(await A.notes.useNoteStore.getState().saveNoteCopy(id, A.notes.getHeldNoteDraft(id)!, own.uid)).toEqual({ kind: 'failed', reason: 'unconfirmed' })
    await A.notes.settleNoteTextForCount()
    await tasks()
    expect(lose).toBe(false)
    const copies = await liveCopies()
    expect(copies).toHaveLength(1)
    expect(await serverText(account, own, copies[0].uid)).toBe(DRAFT_BODY)
    expect(await storedCopyUids()).toEqual([copies[0].uid])

    // The user hides that notebook and lists a third one, the only one the editor now offers for a
    // copy. Offline, A saves the text as a copy there: nothing is sent.
    const third = await account.getCollectionManager().create('etebase.md.note', { name: 'Third notebook read-only tabs', mtime: 1 }, '')
    third.encryptedCollection.__markSaved()
    server.seed(third, [])
    A.etebase.useEtebaseStore.setState((state: any) => ({ collections: { ...state.collections, notes: [...state.collections.notes, third] } }) as any)
    hideOwn(A)
    A.notebooks.useNotebookStore.setState((state: any) => ({
      lists: [...state.lists, { id: third.uid, name: 'Third notebook read-only tabs', color: '#fff', visible: true, accessLevel: 2 }],
    }) as any)
    const writesBeforeOffline = server.writes().length
    online = false
    expect(await A.notes.useNoteStore.getState().saveNoteCopy(id, A.notes.getHeldNoteDraft(id)!, third.uid)).toEqual({ kind: 'failed', reason: 'offline' })
    await A.notes.settleNoteTextForCount()
    await tasks()
    online = true
    expect(server.writes()).toHaveLength(writesBeforeOffline)
    // Precondition: A still knows the copy may be on the server, and its record no longer carries it.
    expect(A.notes.noteCopyMayHaveLanded(id)).toBe(true)
    expect(await storedCopyUids()).toEqual([null])

    // A reload, with that notebook still hidden, and write access back.
    await A.close()
    await B.close()
    const C = await openTab(account, shared, own, item)
    hideOwn(C)
    await C.notes.reopenHeldNoteText()
    expect(C.notes.getHeldNoteDraft(id)?.draft).toEqual({ title: DRAFT_TITLE, content: DRAFT_BODY })
    server.readOnly.delete(shared.uid)
    const writesBefore = server.writes().length

    const sent = await editorOpens(C, id)

    // Nothing is sent to the shared notebook: the text waits for an edit, and stays only in the copy and in the record.
    expect(server.writes().slice(writesBefore)).toEqual([])
    expect(await serverText(account, shared, item.uid)).toBe(BASE_BODY)
    expect(sent).toBe(false)
    expect(C.notes.isNoteRefusal(C.notes.getHeldNoteDraft(id)?.failed)).toBe(true)
    expect((await liveCopies()).map((copy: any) => copy.uid)).toEqual([copies[0].uid])
  })

  it('T17: once one tab\'s editor saved the text, the other tab\'s editor finds it saved and writes nothing', async () => {
    const { account, shared, item, id, A, B } = await bothTabsHoldReplayedText()
    writeAccessBack(shared, A, B)
    const writesBefore = server.writes().length

    expect(await editorResends(A, id)).toBe(true)
    await tasks()
    expect(await editorResends(B, id)).toBe(true)

    expect(server.writes().slice(writesBefore).map((request) => request.status)).toEqual([200])
    expect(await serverText(account, shared, item.uid)).toBe(DRAFT_BODY)
    expect([B.notes.getHeldNoteDraft(id), [...B.notes.noteIdsWithTextOnlyInPage()]]).toEqual([undefined, []])
    expect(await records()).toEqual([])
  })

  it('T17: closing the editor on discarded text while the list still shows the notebook read-only puts it back in no record', async () => {
    const { id, A, record } = await bothTabsHoldReplayedText()
    expect(await casStub(record.id, record.rev!, 'delete', queueGuard())).toBe(true)
    A.notes.heldNoteRecordDiscarded(id, record.id)
    await tasks()

    // The closing editor's save: the store sends nothing and refuses nothing, so the editor holds nothing again.
    const held = A.notes.getHeldNoteDraft(id)!
    const told: string[] = []
    const saved = await A.notes.useNoteStore.getState().updateNote(id, held.draft, {
      base: held.base,
      onRefused: (reason) => told.push(`refused:${reason}`),
      onNotSent: (checked) => told.push(`not sent, checked: ${checked}`),
    })
    await A.notes.settleNoteTextForCount()

    // Nothing was read either: the notebook takes no writes from this account.
    expect(told).toEqual(['not sent, checked: false'])
    expect(saved).toBe(false)
    expect(await records()).toEqual([])
    expect(server.writes().map((request) => request.status)).toEqual([403])
  })

  it('T17: after a Discard, an edit saves, and the discarded text typed back later saves too', async () => {
    const { account, shared, item, id, A, record } = await bothTabsHoldReplayedText()
    expect(await casStub(record.id, record.rev!, 'delete', queueGuard())).toBe(true)
    A.notes.heldNoteRecordDiscarded(id, record.id)
    await tasks()
    writeAccessBack(shared, A)
    const writesBefore = server.writes().length

    // The user edits the text in A: the save goes out as usual.
    const held = A.notes.getHeldNoteDraft(id)!
    let savedAt = ''
    const edited = { title: DRAFT_TITLE, content: A2_BODY }
    expect(await A.notes.useNoteStore.getState().updateNote(id, edited, { base: held.base, onSaved: (etag) => { savedAt = etag } })).toBe(true)
    A.notes.releaseHeldNoteDraft(id)
    // Then types back to the text that was discarded: that is the user's own edit too.
    const back = { title: DRAFT_TITLE, content: DRAFT_BODY }
    expect(await A.notes.useNoteStore.getState().updateNote(id, back, { base: { ...edited, revision: savedAt } })).toBe(true)

    expect(server.writes().slice(writesBefore).map((request) => request.status)).toEqual([200, 200])
    expect(await serverText(account, shared, item.uid)).toBe(DRAFT_BODY)
  })

  it('T17: another tab storing newer text while this tab\'s own write of its text runs: this tab\'s editor sends nothing', async () => {
    const { account, shared, own, item, id, B } = await bothTabsHoldReplayedText()
    const write = B.etebase.writeHeldNoteRecord
    let overtaken = false
    vi.spyOn(B.etebase, 'writeHeldNoteRecord').mockImplementation(async (...args) => {
      const written = await write(...args)
      // B's text is in the record now; before B's page sees the result, tab C opens it and stores newer text.
      const C = await openTab(account, shared, own, item)
      C.listNotebooks(0)
      await C.notes.reopenHeldNoteText()
      await readOnlySave(C, id, { title: DRAFT_TITLE, content: A2_BODY }, C.notes.getHeldNoteDraft(id)!.base)
      await tasks()
      overtaken = true
      return written
    })
    B.listNotebooks(0)
    await readOnlySave(B, id, { title: DRAFT_TITLE, content: B2_BODY }, B.notes.getHeldNoteDraft(id)!.base)
    expect(overtaken).toBe(true)
    expect((await records()).map((held) => held.body)).toEqual([A2_BODY])
    writeAccessBack(shared, B)
    const writesBefore = server.writes().length

    const sent = await editorResends(B, id)

    expect(server.writes().slice(writesBefore)).toEqual([])
    expect(await serverText(account, shared, item.uid)).toBe(BASE_BODY)
    expect(sent).toBe(false)
  })

  /**
   * What an editor's save does with the store's answer (page.tsx): text not accepted is held again,
   * unless the store sent nothing for it.
   */
  async function editorSaves(tab: Tab, id: string, draft: { title: string; content: string }, base: any) {
    const told: string[] = []
    let refusedWith: string | undefined
    let notSent = false
    const saved = await tab.notes.useNoteStore.getState().updateNote(id, draft, {
      base,
      onRefused: (reason) => {
        refusedWith = reason ?? 'unproved'
        told.push(`refused:${refusedWith}`)
      },
      onNotSent: (checked, retry) => {
        notSent = true
        told.push(retry ?? `not sent, checked: ${checked}`)
      },
    })
    if (saved) tab.notes.releaseHeldNoteDraft(id)
    else if (!notSent) tab.notes.holdNoteDraft(id, { draft, base, failed: (refusedWith as any) ?? 'error' })
    await tab.notes.settleNoteTextForCount()
    return { saved, told }
  }

  it('T17: after a Discard, an edit held again and then typed back to the discarded text keeps that last text', async () => {
    const { shared, id, A, record } = await bothTabsHoldReplayedText()
    expect(await casStub(record.id, record.rev!, 'delete', queueGuard())).toBe(true)
    A.notes.heldNoteRecordDiscarded(id, record.id)
    await tasks()
    // A's list shows the notebook writable while the server still refuses: each save is refused as read-only.
    A.listNotebooks(2)
    expect(server.readOnly.has(shared.uid)).toBe(true)
    const base = A.notes.getHeldNoteDraft(id)!.base

    expect((await editorSaves(A, id, { title: DRAFT_TITLE, content: A2_BODY }, base)).told).toEqual(['refused:read-only'])
    expect((await editorSaves(A, id, { title: DRAFT_TITLE, content: DRAFT_BODY }, base)).told).toEqual(['refused:read-only'])

    // The text typed last is the one held, here and in its record.
    expect(A.notes.getHeldNoteDraft(id)?.draft.content).toBe(DRAFT_BODY)
    expect((await records()).map((held) => held.body)).toEqual([DRAFT_BODY])
  })

  it('T17: a Discard that lands while the editor\'s save of that text runs, and the save then fails: the text goes back into no record', async () => {
    const { shared, id, A, record } = await bothTabsHoldReplayedText()
    // The server takes no write while reading the notebook back writable, so the save is sent and fails.
    server.readOnly.delete(shared.uid)
    server.writeDenied.add(shared.uid)
    A.listNotebooks(2)
    server.onRefusedWrite = async () => {
      // The banner's Discard in A lands while the write is on its way.
      expect(await casStub(record.id, record.rev!, 'delete', queueGuard())).toBe(true)
      A.notes.heldNoteRecordDiscarded(id, record.id)
      await tasks()
    }
    const held = A.notes.getHeldNoteDraft(id)!

    const { saved } = await editorSaves(A, id, held.draft, held.base)

    expect(saved).toBe(false)
    expect(server.writes().map((request) => request.status)).toEqual([403, 403])
    expect(await records()).toEqual([])
    expect(A.notes.getHeldNoteDraft(id)?.draft.content).toBe(DRAFT_BODY)
  })

  it('T17: a read that fails after a Discard concludes nothing: the next save reads again', async () => {
    const { account, shared, item, id, A, record } = await bothTabsHoldReplayedText()
    expect(await casStub(record.id, record.rev!, 'delete', queueGuard())).toBe(true)
    A.notes.heldNoteRecordDiscarded(id, record.id)
    await tasks()
    writeAccessBack(shared, A)
    const held = A.notes.getHeldNoteDraft(id)!

    server.offline = true
    const offline = await editorSaves(A, id, held.draft, held.base)
    server.offline = false
    const online = await editorSaves(A, id, held.draft, held.base)

    expect([offline.told, online.told]).toEqual([['not sent, checked: false'], ['not sent, checked: true']])
    expect(await serverText(account, shared, item.uid)).toBe(BASE_BODY)
    expect(await records()).toEqual([])
  })

  it('T17: a note that changed on the server since the discarded text\'s base is refused as changed, and the text goes into no record', async () => {
    const { account, shared, item, id, A, record } = await bothTabsHoldReplayedText()
    expect(await casStub(record.id, record.rev!, 'delete', queueGuard())).toBe(true)
    A.notes.heldNoteRecordDiscarded(id, record.id)
    await tasks()
    writeAccessBack(shared, A)
    // Another device saves the note.
    const peer = await account.getCollectionManager().getItemManager(shared).fetch(item.uid)
    await peer.setContent('PEER BODY read-only tabs')
    await account.getCollectionManager().getItemManager(shared).transaction([peer])
    const writesBefore = server.writes().length
    const held = A.notes.getHeldNoteDraft(id)!

    const { told } = await editorSaves(A, id, held.draft, held.base)

    expect(told).toEqual(['refused:changed'])
    expect(server.writes().slice(writesBefore)).toEqual([])
    expect(await serverText(account, shared, item.uid)).toBe('PEER BODY read-only tabs')
    expect(await records()).toEqual([])
  })

  it('T17: a Discard this tab was never told of, of a record it could not read again: the editor reads it again and sends nothing', async () => {
    const { account, shared, item, id, A, record } = await bothTabsHoldReplayedText()
    // A's check on coming back fails to read the record: A no longer counts its text as kept there.
    vi.spyOn(A.etebase, 'heldNoteTextStillKept').mockRejectedValueOnce(new Error('read failed'))
    harness.comeBack()
    await new Promise((resolve) => setTimeout(resolve, 400))
    await tasks()
    expect([...A.notes.noteIdsWithTextOnlyInPage()]).toEqual([id])
    // Another tab's Discard whose message never came: the record is gone.
    expect(await casStub(record.id, record.rev!, 'delete', queueGuard())).toBe(true)
    writeAccessBack(shared, A)
    const writesBefore = server.writes().length

    const sent = await editorResends(A, id)

    expect(server.writes().slice(writesBefore)).toEqual([])
    expect(await serverText(account, shared, item.uid)).toBe(BASE_BODY)
    expect(sent).toBe(false)
    expect(await records()).toEqual([])
  })

  it('T17: a Discard of a record this tab could not read again lets go of its text too', async () => {
    const { account, shared, item, id, A, B, record } = await bothTabsHoldReplayedText()
    // A's check on coming back fails to read the record: A no longer counts its text as kept there.
    vi.spyOn(A.etebase, 'heldNoteTextStillKept').mockRejectedValueOnce(new Error('read failed'))
    harness.comeBack()
    await new Promise((resolve) => setTimeout(resolve, 400))
    await tasks()
    expect([...A.notes.noteIdsWithTextOnlyInPage()]).toEqual([id])
    // The banner's Discard in B; A hears of it.
    expect(await casStub(record.id, record.rev!, 'delete', queueGuard())).toBe(true)
    B.notes.heldNoteRecordDiscarded(id, record.id)
    await tasks()
    writeAccessBack(shared, A)
    const writesBefore = server.writes().length

    const sent = await editorResends(A, id)

    expect(server.writes().slice(writesBefore)).toEqual([])
    expect(await serverText(account, shared, item.uid)).toBe(BASE_BODY)
    expect(sent).toBe(false)
  })

  it('T17: a Discard this tab was never told of, found when the user comes back to it: the editor sends nothing', async () => {
    const { account, shared, item, id, A, record } = await bothTabsHoldReplayedText()
    // Another tab's Discard whose message never came; the user then comes back to A.
    expect(await casStub(record.id, record.rev!, 'delete', queueGuard())).toBe(true)
    harness.comeBack()
    await new Promise((resolve) => setTimeout(resolve, 400))
    await tasks()
    expect([...A.notes.noteIdsWithTextOnlyInPage()]).toEqual([id])
    writeAccessBack(shared, A)
    const writesBefore = server.writes().length

    const sent = await editorResends(A, id)

    expect(server.writes().slice(writesBefore)).toEqual([])
    expect(await serverText(account, shared, item.uid)).toBe(BASE_BODY)
    expect(sent).toBe(false)
  })

  it('T17: a Discard this tab was never told of, then an offline Save as a copy before the user comes back: the new record holds the text as unconfirmed, and the editor sends nothing', async () => {
    const { account, shared, own, item, id, A, record } = await bothTabsHoldReplayedText()
    // Another tab's Discard whose message never came: the record is gone.
    expect(await casStub(record.id, record.rev!, 'delete', queueGuard())).toBe(true)

    // Before any check on coming back, A saves the text as a copy while offline: nothing is sent, and
    // the text is held again.
    online = false
    expect(await A.notes.useNoteStore.getState().saveNoteCopy(id, A.notes.getHeldNoteDraft(id)!, own.uid)).toEqual({ kind: 'failed', reason: 'offline' })
    await A.notes.settleNoteTextForCount()
    await tasks()
    online = true
    // Precondition: its write found the record gone and made a new one.
    const recreated = await records()
    expect(recreated).toEqual([{ id: expect.any(String), rev: expect.any(Number), held: expect.any(String), body: DRAFT_BODY }])
    expect(recreated[0]!.id).not.toBe(record.id)

    // The user comes back to A, and write access is back.
    harness.comeBack()
    await new Promise((resolve) => setTimeout(resolve, 400))
    await tasks()
    writeAccessBack(shared, A)
    const writesBefore = server.writes().length

    const sent = await editorResends(A, id)

    expect(server.writes().slice(writesBefore)).toEqual([])
    expect(await serverText(account, shared, item.uid)).toBe(BASE_BODY)
    expect(sent).toBe(false)
    // The new record holds the text as unconfirmed: a reload reopens it as a refusal.
    expect(await records()).toEqual([{ id: recreated[0]!.id, rev: expect.any(Number), held: 'base-changed', body: DRAFT_BODY }])
  })

  it('T17: a Discard of a record holding another tab\'s text leaves this tab\'s newer text to be sent', async () => {
    const { account, shared, item, id, A, B, record } = await bothTabsHoldReplayedText()
    // A types more; its text goes into the record, and B is told.
    await readOnlySave(A, id, { title: DRAFT_TITLE, content: A2_BODY }, A.notes.getHeldNoteDraft(id)!.base)
    await tasks()
    // B types more on the text it took in: the record keeps A's text, and B's is only in its page.
    B.listNotebooks(0)
    await readOnlySave(B, id, { title: DRAFT_TITLE, content: B2_BODY }, B.notes.getHeldNoteDraft(id)!.base)
    expect((await records()).map((held) => held.body)).toEqual([A2_BODY])
    // The banner's Discard in A deletes A's text, which B never stored.
    const [current] = await records()
    expect(await casStub(current!.id, current!.rev!, 'delete', queueGuard())).toBe(true)
    A.notes.heldNoteRecordDiscarded(id, record.id)
    await tasks()
    writeAccessBack(shared, B)
    const writesBefore = server.writes().length

    expect(await editorResends(B, id)).toBe(true)

    expect(server.writes().slice(writesBefore).map((request) => request.status)).toEqual([200])
    expect(await serverText(account, shared, item.uid)).toBe(B2_BODY)
  })

  it('T17: a note deleted on the server since the discarded text\'s base is refused as changed', async () => {
    const { account, shared, item, id, A, record } = await bothTabsHoldReplayedText()
    expect(await casStub(record.id, record.rev!, 'delete', queueGuard())).toBe(true)
    A.notes.heldNoteRecordDiscarded(id, record.id)
    await tasks()
    writeAccessBack(shared, A)
    // Another device deletes the note.
    const peer = await account.getCollectionManager().getItemManager(shared).fetch(item.uid)
    peer.delete()
    await account.getCollectionManager().getItemManager(shared).transaction([peer])
    const writesBefore = server.writes().length
    const held = A.notes.getHeldNoteDraft(id)!

    const { told } = await editorSaves(A, id, held.draft, held.base)

    expect(told).toEqual(['refused:changed'])
    expect(server.writes().slice(writesBefore)).toEqual([])
    expect(await records()).toEqual([])
  })

  it('T17: a session end keeps discarded text this page still holds as unconfirmed: after the next sign-in it reopens as a refusal', async () => {
    const { account, shared, own, item, id, A, B, record } = await bothTabsHoldReplayedText()
    expect(await casStub(record.id, record.rev!, 'delete', queueGuard())).toBe(true)
    A.notes.heldNoteRecordDiscarded(id, record.id)
    await tasks()

    // A session end without Log out keeps the text still only in A's page, in a record held as unconfirmed.
    expect(await A.notes.holdNoteTextOnlyInPage(A.notes.readNoteTextOnlyInPage())).toBe(true)
    expect(await records()).toEqual([{ id: expect.any(String), rev: 1, held: 'base-changed', body: DRAFT_BODY }])
    // A's own page keeps the text as it was: a page whose session end stays goes on as before.
    expect(A.notes.getHeldNoteDraft(id)).toMatchObject({ draft: { title: DRAFT_TITLE, content: DRAFT_BODY }, failed: 'read-only' })

    // After signing in again, a page start reopens it as text it could not confirm: a refusal, which no
    // editor saves on its own (page.tsx saves held text on open only when its save failed).
    await A.close()
    await B.close()
    const C = await openTab(account, shared, own, item)
    await C.notes.reopenHeldNoteText()
    const reopened = C.notes.getHeldNoteDraft(id)
    expect(reopened).toMatchObject({ draft: { title: DRAFT_TITLE, content: DRAFT_BODY }, failed: 'unproved' })
    expect(C.notes.isNoteRefusal(reopened?.failed)).toBe(true)
  })

  it('T17: a session end waits for the record write again that a Discard landing during its own write starts', async () => {
    const { id, A, B, record } = await bothTabsHoldReplayedText()
    // A's check on coming back fails to read the record: A no longer counts its text as kept, so a session end writes it.
    vi.spyOn(A.etebase, 'heldNoteTextStillKept').mockRejectedValueOnce(new Error('read failed'))
    harness.comeBack()
    await new Promise((resolve) => setTimeout(resolve, 400))
    await tasks()
    expect([...A.notes.noteIdsWithTextOnlyInPage()]).toEqual([id])
    const write = A.etebase.writeHeldNoteRecord
    let rewritten = false
    vi.spyOn(A.etebase, 'writeHeldNoteRecord').mockImplementationOnce(async (...args) => {
      // B's banner Discard lands during the session end's write, after A chose how to hold its text.
      expect(await casStub(record.id, record.rev!, 'delete', queueGuard())).toBe(true)
      B.notes.heldNoteRecordDiscarded(id, record.id)
      await tasks()
      return write(...args)
    }).mockImplementationOnce(async (...args) => {
      const written = await write(...args)
      rewritten = true
      return written
    })

    expect(await A.notes.holdNoteTextOnlyInPage(A.notes.readNoteTextOnlyInPage())).toBe(true)
    // The session end ends only after the record is written again as unconfirmed: the reset after it cannot cut that off.
    expect(rewritten).toBe(true)
    expect(await records()).toEqual([{ id: expect.any(String), rev: expect.any(Number), held: 'base-changed', body: DRAFT_BODY }])
  })

  it('T17: a failed Save as a copy of discarded text keeps it as unconfirmed: after a reload it reopens as a refusal', async () => {
    const { account, shared, own, item, id, A, B, record } = await bothTabsHoldReplayedText()
    expect(await casStub(record.id, record.rev!, 'delete', queueGuard())).toBe(true)
    A.notes.heldNoteRecordDiscarded(id, record.id)
    await tasks()

    // Save as a copy into a notebook this account does not list: no copy is made, and the text is held again.
    const held = A.notes.getHeldNoteDraft(id)!
    expect(await A.notes.useNoteStore.getState().saveNoteCopy(id, { draft: held.draft, base: held.base, failed: 'error' }, 'not-a-notebook')).toMatchObject({ kind: 'failed' })
    await A.notes.settleNoteTextForCount()
    expect(await records()).toEqual([{ id: expect.any(String), rev: 1, held: 'base-changed', body: DRAFT_BODY }])
    // Nothing was sent besides the replay's refused write.
    expect(server.writes().map((request) => request.status)).toEqual([403])

    await A.close()
    await B.close()
    const C = await openTab(account, shared, own, item)
    await C.notes.reopenHeldNoteText()
    expect(C.notes.isNoteRefusal(C.notes.getHeldNoteDraft(id)?.failed)).toBe(true)
  })

  it('T17: a Discard in another tab while this tab writes the same text into its record: the record ends held as unconfirmed', async () => {
    const { id, A, B, record } = await bothTabsHoldReplayedText()
    const write = A.etebase.writeHeldNoteRecord
    let pageOnlyBeforeRewrite: string[] | null = null
    vi.spyOn(A.etebase, 'writeHeldNoteRecord').mockImplementationOnce(async (...args) => {
      // B's banner Discard lands after A chose how to hold its text, before A's write reaches the record.
      expect(await casStub(record.id, record.rev!, 'delete', queueGuard())).toBe(true)
      B.notes.heldNoteRecordDiscarded(id, record.id)
      await tasks()
      return write(...args)
    }).mockImplementationOnce(async (...args) => {
      // Until the record is written again, the text counts as only in A's page (its leave prompt asks).
      pageOnlyBeforeRewrite = [...A.notes.noteIdsWithTextOnlyInPage()]
      return write(...args)
    })
    // A's save of the same text is refused again as read-only, and A holds that text again.
    const held = A.notes.getHeldNoteDraft(id)!
    await readOnlySave(A, id, held.draft, held.base)
    await A.notes.settleNoteTextForCount()
    await tasks()
    await A.notes.settleNoteTextForCount()

    // The record A wrote holds the discarded text as unconfirmed: it reopens as a refusal, never saved on its own.
    expect(await records()).toEqual([{ id: expect.any(String), rev: expect.any(Number), held: 'base-changed', body: DRAFT_BODY }])
    expect(pageOnlyBeforeRewrite).toEqual([id])
  })

  it('T17: a Discard in another tab of the record this tab just made, before this tab read its ID: the text is kept as unconfirmed, and the editor sends nothing', async () => {
    const { account, shared, own, item, id, A, B, base } = await twoTabsOnSharedNote()
    const draft = { title: DRAFT_TITLE, content: DRAFT_BODY }
    // B's read right after its write stored a new record: A's banner Discard of that record lands first, and A tells B,
    // which cannot know it is the record it just made.
    const read = B.queue.readOutstanding
    const discarded: string[] = []
    vi.spyOn(B.queue, 'readOutstanding').mockImplementation(async (...args) => {
      const [record, ...more] = await records()
      if (discarded.length === 0 && record?.body === DRAFT_BODY && more.length === 0) {
        expect(await casStub(record.id, record.rev!, 'delete', queueGuard())).toBe(true)
        A.notes.heldNoteRecordDiscarded(id, record.id)
        await tasks()
        discarded.push(record.id)
      }
      return read(...args)
    })

    // B saves its typed text as a copy while offline: nothing is sent, and the text is held.
    online = false
    expect(await B.notes.useNoteStore.getState().saveNoteCopy(id, { draft, base, failed: 'error' }, own.uid)).toEqual({ kind: 'failed', reason: 'offline' })
    await B.notes.settleNoteTextForCount()
    await tasks()
    online = true
    // Precondition: the Discard deleted the record B's first write made.
    expect(discarded).toHaveLength(1)
    const writesBefore = server.writes().length

    const sent = await editorResends(B, id)

    expect(server.writes().slice(writesBefore)).toEqual([])
    expect(await serverText(account, shared, item.uid)).toBe(BASE_BODY)
    expect(sent).toBe(false)
    // The record written after it holds the text as unconfirmed: a reload reopens it as a refusal.
    expect(await records()).toEqual([{ id: expect.any(String), rev: expect.any(Number), held: 'base-changed', body: DRAFT_BODY }])
  })

  it('T17: a Discard in another tab heard only after this tab replaced the record it deleted: the new record ends held as unconfirmed', async () => {
    const { id, A, B, record } = await bothTabsHoldReplayedText()
    const write = A.etebase.writeHeldNoteRecord
    vi.spyOn(A.etebase, 'writeHeldNoteRecord').mockImplementationOnce(async (...args) => {
      // B deletes the record before A's write reaches it; B's message comes only after A's write ends.
      expect(await casStub(record.id, record.rev!, 'delete', queueGuard())).toBe(true)
      const written = await write(...args)
      B.notes.heldNoteRecordDiscarded(id, record.id)
      return written
    })
    // A's save of the same text is refused again as read-only, and A holds that text again: a new record.
    const held = A.notes.getHeldNoteDraft(id)!
    await readOnlySave(A, id, held.draft, held.base)
    await tasks()
    await A.notes.settleNoteTextForCount()

    expect(await records()).toEqual([{ id: expect.any(String), rev: expect.any(Number), held: 'base-changed', body: DRAFT_BODY }])
  })

  /** A's next write of `draft` finds its record deleted by B and makes a new one; B's message comes after it. */
  function deleteThenTellAfterWrite(A: Tab, B: Tab, id: string, record: { id: string; rev?: number }) {
    const write = A.etebase.writeHeldNoteRecord
    vi.spyOn(A.etebase, 'writeHeldNoteRecord').mockImplementationOnce(async (...args) => {
      expect(await casStub(record.id, record.rev!, 'delete', queueGuard())).toBe(true)
      const written = await write(...args)
      // Precondition: the write made a new record.
      expect(written && typeof written === 'object' && written.id !== record.id).toBe(true)
      B.notes.heldNoteRecordDiscarded(id, record.id)
      return written
    })
  }

  it('T17: a late Discard of a replaced record this tab could not read again lets go of its text too', async () => {
    const { id, A, B, record } = await bothTabsHoldReplayedText()
    // A's check on coming back fails to read the record: A no longer knows what it holds.
    vi.spyOn(A.etebase, 'heldNoteTextStillKept').mockRejectedValueOnce(new Error('read failed'))
    harness.comeBack()
    await new Promise((resolve) => setTimeout(resolve, 400))
    await tasks()
    expect([...A.notes.noteIdsWithTextOnlyInPage()]).toEqual([id])
    deleteThenTellAfterWrite(A, B, id, record)
    const held = A.notes.getHeldNoteDraft(id)!
    await readOnlySave(A, id, held.draft, held.base)
    await tasks()
    await A.notes.settleNoteTextForCount()

    expect(await records()).toEqual([{ id: expect.any(String), rev: expect.any(Number), held: 'base-changed', body: DRAFT_BODY }])
  })

  it('T17: a late Discard of a replaced record this tab could not read again leaves newer text on its way to be sent', async () => {
    const { account, shared, item, id, A, B, record } = await bothTabsHoldReplayedText()
    // A's check on coming back fails to read the record: A no longer knows what it holds.
    vi.spyOn(A.etebase, 'heldNoteTextStillKept').mockRejectedValueOnce(new Error('read failed'))
    harness.comeBack()
    await new Promise((resolve) => setTimeout(resolve, 400))
    await tasks()
    expect([...A.notes.noteIdsWithTextOnlyInPage()]).toEqual([id])
    const write = A.etebase.writeHeldNoteRecord
    vi.spyOn(A.etebase, 'writeHeldNoteRecord').mockImplementationOnce(async (...args) => {
      // B deletes the record before A's write of the same text reaches it, so that write makes a new record.
      expect(await casStub(record.id, record.rev!, 'delete', queueGuard())).toBe(true)
      const written = await write(...args)
      expect(written && typeof written === 'object' && written.id !== record.id).toBe(true)
      return written
    }).mockImplementationOnce(async (...args) => {
      // B's message comes while A's newer text is on its way into the new record.
      B.notes.heldNoteRecordDiscarded(id, record.id)
      await tasks()
      return write(...args)
    })
    const held = A.notes.getHeldNoteDraft(id)!
    await readOnlySave(A, id, held.draft, held.base)
    await tasks()
    await A.notes.settleNoteTextForCount()
    await readOnlySave(A, id, { title: DRAFT_TITLE, content: A2_BODY }, held.base)
    await tasks()
    await A.notes.settleNoteTextForCount()
    // The discarded record could not have held the newer text: it stays held as a failed save.
    expect(await records()).toEqual([{ id: expect.any(String), rev: expect.any(Number), held: 'retry-exhausted', body: A2_BODY }])

    writeAccessBack(shared, A)
    const writesBefore = server.writes().length
    expect(await editorResends(A, id)).toBe(true)
    expect(server.writes().slice(writesBefore).map((request) => request.status)).toEqual([200])
    expect(await serverText(account, shared, item.uid)).toBe(A2_BODY)
  })

  it('T17: a late Discard of a replaced record heard after a second write of the same text lets go of it too', async () => {
    const { id, A, B, record } = await bothTabsHoldReplayedText()
    const write = A.etebase.writeHeldNoteRecord
    let toldAfterSecondWrite = false
    vi.spyOn(A.etebase, 'writeHeldNoteRecord').mockImplementationOnce(async (...args) => {
      // B deletes the record before A's first write reaches it, so that write makes a new record.
      expect(await casStub(record.id, record.rev!, 'delete', queueGuard())).toBe(true)
      const written = await write(...args)
      expect(written && typeof written === 'object' && written.id !== record.id).toBe(true)
      return written
    }).mockImplementationOnce(async (...args) => {
      // A writes the same text to its new record again (the first write found the record that held it
      // gone, so it lets go of the text and writes it again as unconfirmed); B's message comes only after that.
      const written = await write(...args)
      expect(written && typeof written === 'object' && written.id !== record.id).toBe(true)
      B.notes.heldNoteRecordDiscarded(id, record.id)
      toldAfterSecondWrite = true
      return written
    })
    const held = A.notes.getHeldNoteDraft(id)!
    await readOnlySave(A, id, held.draft, held.base)
    await tasks()
    await A.notes.settleNoteTextForCount()
    expect(toldAfterSecondWrite).toBe(true)
    // A save of the same text, as A's editor sends it, sends nothing (its list shows the notebook
    // read-only, so nothing is read either) and is not held again.
    expect(await editorSaves(A, id, held.draft, held.base)).toEqual({ saved: false, told: ['not sent, checked: false'] })
    await tasks()
    await A.notes.settleNoteTextForCount()

    expect(await records()).toEqual([{ id: expect.any(String), rev: expect.any(Number), held: 'base-changed', body: DRAFT_BODY }])
  })

  it('T17: a late Discard of a replaced record heard after newer text and then the replaced text again lets go of the replaced text too', async () => {
    const { id, A, B, record } = await bothTabsHoldReplayedText()
    // A's first write finds the record gone and makes a new one; B's message is not heard yet.
    deleteThenTellAfterWrite(A, B, id, record)
    const held = A.notes.getHeldNoteDraft(id)!
    await readOnlySave(A, id, { title: DRAFT_TITLE, content: A2_BODY }, held.base)
    await tasks()
    await A.notes.settleNoteTextForCount()
    // A types the replaced text again: the new record still remembers which record it replaced.
    await readOnlySave(A, id, held.draft, held.base)
    await tasks()
    await A.notes.settleNoteTextForCount()
    const writesBefore = server.writes().length

    // The record's Discard is heard only now: it held this text, so the text is let go of.
    B.notes.heldNoteRecordDiscarded(id, record.id)
    await tasks()
    await A.notes.settleNoteTextForCount()

    expect(await records()).toEqual([{ id: expect.any(String), rev: expect.any(Number), held: 'base-changed', body: DRAFT_BODY }])
    // A save of that text, as A's editor sends it, sends nothing to the shared notebook.
    expect(await editorSaves(A, id, held.draft, held.base)).toEqual({ saved: false, told: ['not sent, checked: false'] })
    await tasks()
    await A.notes.settleNoteTextForCount()
    expect(server.writes().slice(writesBefore)).toEqual([])
    expect(await records()).toEqual([{ id: expect.any(String), rev: expect.any(Number), held: 'base-changed', body: DRAFT_BODY }])
  })

  it('T17: a late Discard of a replaced record that held older text leaves this tab\'s newer text to be sent', async () => {
    const { account, shared, item, id, A, B, record } = await bothTabsHoldReplayedText()
    deleteThenTellAfterWrite(A, B, id, record)
    // A types more (its list shows the notebook read-only, so the save is refused): its newer text goes into a new record.
    await readOnlySave(A, id, { title: DRAFT_TITLE, content: A2_BODY }, A.notes.getHeldNoteDraft(id)!.base)
    await tasks()
    await A.notes.settleNoteTextForCount()
    expect(await records()).toEqual([{ id: expect.any(String), rev: expect.any(Number), held: 'retry-exhausted', body: A2_BODY }])

    // The Discard deleted the older text only: once write access is back, A's editor sends its newer text.
    writeAccessBack(shared, A)
    const writesBefore = server.writes().length
    expect(await editorResends(A, id)).toBe(true)
    expect(server.writes().slice(writesBefore).map((request) => request.status)).toEqual([200])
    expect(await serverText(account, shared, item.uid)).toBe(A2_BODY)
  })

  it('sends nothing if Discard arrives while checking the record', async () => {
    const { shared, id, A, B, record } = await bothTabsHoldReplayedText()
    writeAccessBack(shared, A)
    const probe = vi.spyOn(A.etebase, 'heldNoteTextKeptState').mockImplementationOnce(async () => {
      expect(await casStub(record.id, record.rev!, 'delete', queueGuard())).toBe(true)
      B.notes.heldNoteRecordDiscarded(id, record.id)
      await tasks()
      return 'gone' as const
    })
    const before = server.writes().length
    expect(await editorResends(A, id)).toBe(false)
    expect(probe).toHaveBeenCalledOnce()
    expect(server.writes().slice(before)).toEqual([])
  })

  it('keeps the newer edit when a failed offline copy detects another write before notification', async () => {
    const { account, shared, own, item, id, A, B } = await bothTabsHoldReplayedText()
    channels.silenceOpen()
    B.listNotebooks(0)
    await readOnlySave(B, id, { title: DRAFT_TITLE, content: B2_BODY }, B.notes.getHeldNoteDraft(id)!.base)
    online = false
    expect(await A.notes.useNoteStore.getState().saveNoteCopy(id, A.notes.getHeldNoteDraft(id)!, own.uid)).toEqual({ kind: 'failed', reason: 'offline' })
    await A.notes.settleNoteTextForCount()
    online = true
    writeAccessBack(shared, A, B)
    const before = server.writes().length
    expect(await editorResends(A, id)).toBe(false)
    expect(server.writes().slice(before)).toEqual([])
    expect(await editorResends(B, id)).toBe(true)
    expect(await serverText(account, shared, item.uid)).toBe(B2_BODY)
  })

  it('T17: a reload that read the record before another tab\'s Discard deleted it sends nothing for that text', async () => {
    const { account, shared, own, item, id, B, base } = await twoTabsOnSharedNote()
    const draft = { title: DRAFT_TITLE, content: DRAFT_BODY }
    const ref = await B.etebase.writeHeldNoteRecord(id, shared.uid, draft, base, undefined, undefined, 'retry-exhausted')
    if (!ref || typeof ref !== 'object') throw new Error('precondition: the held record was written')

    // Tab C loads; while its page start reads the records, B's banner discards the one it read.
    const C = await openTab(account, shared, own, item)
    const open = C.etebase.openHeldNoteRecords
    vi.spyOn(C.etebase, 'openHeldNoteRecords').mockImplementationOnce(async (only) => {
      const opened = await open(only)
      expect(await casStub(ref.id, ref.rev, 'delete', queueGuard())).toBe(true)
      B.notes.heldNoteRecordDiscarded(id, ref.id)
      await tasks()
      return opened
    })
    await C.notes.reopenHeldNoteText()
    // Precondition: C's page start took the text in, as text whose save the server did not confirm.
    expect(C.notes.getHeldNoteDraft(id)).toMatchObject({ draft, failed: 'error' })
    const writesBefore = server.writes().length

    // The editor that opens on it saves it at once, as for any text whose save failed.
    const sent = await editorResends(C, id)

    expect(server.writes().slice(writesBefore)).toEqual([])
    expect(await serverText(account, shared, item.uid)).toBe(BASE_BODY)
    expect(sent).toBe(false)
  })

  it('T15: text one tab stores in the record after both took it in is never replaced by the other tab\'s', async () => {
    const { account, shared, own, item, id, A, B, record } = await bothTabsHoldReplayedText()

    // A types more on the text; its save is refused as read-only and stored in the record.
    await readOnlySave(A, id, { title: DRAFT_TITLE, content: A2_BODY }, A.notes.getHeldNoteDraft(id)!.base)
    expect(await records()).toEqual([{ id: record.id, rev: record.rev! + 1, held: 'retry-exhausted', body: A2_BODY }])
    await tasks()
    // B is told: the record no longer holds B's text.
    expect([...B.notes.noteIdsWithTextOnlyInPage()]).toEqual([id])

    // B types more on the text it took in; its list shows the notebook read-only too, as its next sync does.
    B.listNotebooks(0)
    await readOnlySave(B, id, { title: DRAFT_TITLE, content: B2_BODY }, B.notes.getHeldNoteDraft(id)!.base)

    // The record keeps A's text, and B's text counts as only in B's page.
    expect(await records()).toEqual([{ id: record.id, rev: record.rev! + 1, held: 'retry-exhausted', body: A2_BODY }])
    expect(await beliefOf(B)).toEqual({ pageOnlyNoteIds: [id], logOutCount: 1 })
    expect(await beliefOf(A)).toEqual({ pageOnlyNoteIds: [], logOutCount: 1 })
    expect(harness.leaveAsks()).toBe(true)
    // Nothing reached the server.
    expect(server.writes().map((request) => request.status)).toEqual([403])

    // A new tab, once A and B are closed, reopens A's text.
    await A.close()
    await B.close()
    const C = await openTab(account, shared, own, item)
    await C.notes.reopenHeldNoteText()
    expect(C.notes.getHeldNoteDraft(id)?.draft.content).toBe(A2_BODY)
  })

  it('T11: a tab told of another tab\'s held record reopens that record as it is now, and only that one', async () => {
    const { shared, id, B, base } = await twoTabsOnSharedNote()
    const draft = { title: DRAFT_TITLE, content: DRAFT_BODY }
    // Another tab's replay held the note's edit as read-only text; its message has not come yet.
    const ref = await B.etebase.writeHeldNoteRecord(id, shared.uid, draft, base, undefined, undefined, 'retry-exhausted')
    if (!ref || typeof ref !== 'object') throw new Error('precondition: the held record was written')
    const gen = B.notes.useNoteStore.getState().heldTextReopenGen
    const otherTab = new BroadcastChannel(HELD_RECORDS_CHANNEL)
    try {
      otherTab.postMessage({ type: 'held-record-read-only', noteId: id, recordId: 'another-record-id' })
      otherTab.postMessage({ type: 'held-record-read-only', noteId: 'another-note-uid', recordId: ref.id })
      otherTab.postMessage({ type: 'held-record-read-only', noteId: id, recordId: '' })
      await new Promise((resolve) => setTimeout(resolve, 200))
      expect(B.notes.getHeldNoteDraft(id)).toBeUndefined()
      expect(B.notes.useNoteStore.getState().heldTextReopenedNotes).toEqual({})

      // The replaying tab may have stored its text in the record again since it posted.
      expect(await casStub(ref.id, ref.rev, { retryCount: 0 }, queueGuard())).toBe(true)
      otherTab.postMessage({ type: 'held-record-read-only', noteId: id, recordId: ref.id })
      await vi.waitFor(() => expect(B.notes.getHeldNoteDraft(id)).toMatchObject({ draft, failed: 'read-only' }))
      expect(B.notes.useNoteStore.getState().heldTextReopenedNotes).toEqual({ [id]: 1 })
      expect(B.notes.useNoteStore.getState().heldTextReopenGen).toBe(gen)
      // Taken in at the record's revision now: B counts its text as kept there.
      expect(await beliefOf(B)).toEqual({ pageOnlyNoteIds: [], logOutCount: 1 })
    } finally {
      otherTab.close()
    }
  })

  /**
   * Tab B is told of a record held as read-only; `meanwhile` runs after B's open read the record and
   * before B takes it in, as another tab's change can land then.
   */
  async function takeInWith(B: Tab, id: string, recordId: string, meanwhile: () => Promise<void>) {
    const open = B.etebase.openHeldNoteRecords
    let ran = false
    vi.spyOn(B.etebase, 'openHeldNoteRecords').mockImplementationOnce(async (only) => {
      const opened = await open(only)
      await meanwhile()
      ran = true
      return opened
    })
    const otherTab = new BroadcastChannel(HELD_RECORDS_CHANNEL)
    try {
      otherTab.postMessage({ type: 'held-record-read-only', noteId: id, recordId })
      await vi.waitFor(() => expect(ran).toBe(true))
      await tasks()
    } finally {
      otherTab.close()
    }
  }

  it('T11: held records another tab removes for good while a tab takes the text in count as gone there once it ends', async () => {
    const { shared, id, B, base } = await twoTabsOnSharedNote()
    const draft = { title: DRAFT_TITLE, content: DRAFT_BODY }
    const ref = await B.etebase.writeHeldNoteRecord(id, shared.uid, draft, base, undefined, undefined, 'retry-exhausted')
    if (!ref || typeof ref !== 'object') throw new Error('precondition: the held record was written')

    await takeInWith(B, id, ref.id, async () => {
      expect(await casStub(ref.id, ref.rev, 'delete', queueGuard())).toBe(true)
      const otherTab = new BroadcastChannel(HELD_RECORDS_CHANNEL)
      otherTab.postMessage({ type: 'held-records-removed' })
      otherTab.close()
      await tasks()
    })

    // B took the text in, then read its records again: the record is gone, so the text is only in B's page.
    expect(B.notes.getHeldNoteDraft(id)).toMatchObject({ draft, failed: 'read-only' })
    await vi.waitFor(() => expect([...B.notes.noteIdsWithTextOnlyInPage()]).toEqual([id]))
    expect(harness.leaveAsks()).toBe(true)
  })

  it('T11: a record another tab discards while a tab takes it in is not counted as holding that tab\'s typing', async () => {
    const { shared, id, B, base } = await twoTabsOnSharedNote()
    const draft = { title: DRAFT_TITLE, content: DRAFT_BODY }
    const ref = await B.etebase.writeHeldNoteRecord(id, shared.uid, draft, base, undefined, undefined, 'retry-exhausted')
    if (!ref || typeof ref !== 'object') throw new Error('precondition: the held record was written')
    // B's editor has typing on exactly the record's text (typed on it, then back to it).
    const lineage: { base: any } = { base: { title: DRAFT_TITLE, content: DRAFT_BODY, revision: null } }
    let rebased = false
    const unregister = B.notes.registerNoteEditor(id, {
      periodGen: () => 0,
      isClean: () => false,
      chainIdle: () => true,
      base: () => lineage.base,
      draft: () => draft,
      rebase: (from, to) => {
        if (lineage.base !== from) return false
        lineage.base = to
        rebased = true
        return true
      },
      flushAndWait: async () => {},
    })
    try {
      await takeInWith(B, id, ref.id, async () => {
        expect(await casStub(ref.id, ref.rev, 'delete', queueGuard())).toBe(true)
        const otherTab = new BroadcastChannel(HELD_RECORDS_CHANNEL)
        otherTab.postMessage({ type: 'held-record-discarded', noteId: id, recordId: ref.id })
        otherTab.close()
        await tasks()
      })

      // Precondition: B took the record in for its typing (its lineage goes on from the record's base).
      expect(rebased).toBe(true)
      // The record is gone: B's typing is only in its page.
      expect([...B.notes.noteIdsWithTextOnlyInPage()]).toEqual([id])
      expect(harness.leaveAsks()).toBe(true)
    } finally {
      unregister()
    }
  })

  it('T11: a record a save its text went into deletes while a tab takes it in brings nothing back there', async () => {
    const { shared, id, B, base } = await twoTabsOnSharedNote()
    const draft = { title: DRAFT_TITLE, content: DRAFT_BODY }
    const ref = await B.etebase.writeHeldNoteRecord(id, shared.uid, draft, base, undefined, undefined, 'retry-exhausted')
    if (!ref || typeof ref !== 'object') throw new Error('precondition: the held record was written')
    const gen = B.notes.useNoteStore.getState().heldTextReopenGen

    // After B's open read the record, a save in this tab landed and deleted it, as the store does.
    await takeInWith(B, id, ref.id, async () => {
      expect(await casStub(ref.id, ref.rev, 'delete', queueGuard())).toBe(true)
      B.notes.heldNoteRecordDiscarded(id, ref.id)
    })

    expect(B.notes.getHeldNoteDraft(id)).toBeUndefined()
    expect(B.notes.useNoteStore.getState().heldTextReopenedNotes).toEqual({})
    expect(B.notes.useNoteStore.getState().heldTextReopenGen).toBe(gen)
    expect([...B.notes.noteIdsWithTextOnlyInPage()]).toEqual([])
  })

  it('T11: a message naming a record held for another reason changes nothing', async () => {
    const { shared, id, B, base } = await twoTabsOnSharedNote()
    const draft = { title: DRAFT_TITLE, content: DRAFT_BODY }
    // Text refused because the note changed elsewhere: its reason is kept.
    const ref = await B.etebase.writeHeldNoteRecord(id, shared.uid, draft, base, undefined, undefined, 'base-changed')
    if (!ref || typeof ref !== 'object') throw new Error('precondition: the held record was written')
    const otherTab = new BroadcastChannel(HELD_RECORDS_CHANNEL)
    try {
      otherTab.postMessage({ type: 'held-record-read-only', noteId: id, recordId: ref.id })
      await new Promise((resolve) => setTimeout(resolve, 300))
    } finally {
      otherTab.close()
    }
    expect(B.notes.getHeldNoteDraft(id)).toBeUndefined()
    expect(B.notes.useNoteStore.getState().heldTextReopenedNotes).toEqual({})
  })

  describe('a save of held text that is discarded or replaced while the save runs', () => {
    const NOT_SENT = { saved: false, told: ['not sent, checked: true'], writes: [], onServer: BASE_BODY }
    const DISCARDED = { ...NOT_SENT, kept: [] }
    const SENT = { saved: true, told: [], writes: [200], onServer: DRAFT_BODY, kept: [] }

    type Held = Awaited<ReturnType<typeof bothTabsHoldReplayedText>>

    /** The editor in `tab` saves the note's held text: what it was told, what was sent, and what is kept where. */
    async function editorSavesHeldText({ account, shared, item, id }: Held, tab: Tab) {
      const held = tab.notes.getHeldNoteDraft(id)!
      const writesBefore = server.writes().length
      const result = await editorSaves(tab, id, held.draft, held.base)
      await tasks()
      return {
        ...result,
        writes: server.writes().slice(writesBefore).map((request) => request.status),
        onServer: await serverText(account, shared, item.uid),
        kept: (await records()).map((record) => record.body),
      }
    }

    /** Another tab's Discard whose message never comes: the record is deleted, and nothing tells this tab. */
    async function discardUntold(record: Held['record']) {
      const [now] = await records()
      expect(now?.id).toBe(record.id)
      expect(await casStub(record.id, now!.rev!, 'delete', queueGuard())).toBe(true)
    }

    /** A Discard in `tab`, which tells its page, and that page the other tabs. */
    async function discardIn(tab: Tab, id: string, record: Held['record']) {
      await discardUntold(record)
      tab.notes.heldNoteRecordDiscarded(id, record.id)
      await tasks()
    }

    /** `tab` stores `content` in the note's held record: its save is refused while its list shows the notebook read-only. */
    async function storeIn(tab: Tab, id: string, content: string) {
      tab.listNotebooks(0)
      await readOnlySave(tab, id, { title: DRAFT_TITLE, content }, tab.notes.getHeldNoteDraft(id)!.base)
      await tasks()
    }

    /** Runs `meanwhile` once, as the next read of the shared notebook goes out. */
    function duringNotebookRead(shared: any, meanwhile: () => Promise<void>) {
      const ran: string[] = []
      EtebaseRequest.default = async (url: string, options: any) => {
        if (ran.length === 0 && String(options?.method ?? 'get').toLowerCase() === 'get' && url.includes(shared.uid)) {
          ran.push('during the notebook read')
          await meanwhile()
        }
        return server.handle(url, options)
      }
      return ran
    }

    /** Holds back every message between the tabs open now until `deliver` is called. */
    function holdMessages() {
      const waiting: (() => void)[] = []
      for (const channel of channels.open() as any[]) {
        if (channel.name !== HELD_RECORDS_CHANNEL) continue
        const deliver = channel.deliver.bind(channel)
        channel.deliver = (data: unknown) => { waiting.push(() => deliver(data)) }
      }
      return { waiting, deliver: () => { for (const run of waiting.splice(0)) run() } }
    }

    /** Counts the saves of `tab` that reach the Etebase store. */
    function savesStarted(tab: Tab) {
      const started = vi.fn(tab.etebase.useEtebaseStore.getState().updateItem)
      tab.etebase.useEtebaseStore.setState({ updateItem: started } as any)
      return started
    }

    for (const where of ['this tab', 'another tab'] as const) {
      it(`a Discard in ${where} that lands after the record was read as still holding the text: no save is started`, async () => {
        const setup = await bothTabsHoldReplayedText()
        const { shared, id, A, B, record } = setup
        writeAccessBack(shared, A)
        const read = A.etebase.heldNoteTextKeptState
        const trigger: string[] = []
        vi.spyOn(A.etebase, 'heldNoteTextKeptState').mockImplementationOnce(async (...args) => {
          const state = await read(...args)
          await discardIn(where === 'this tab' ? A : B, id, record)
          trigger.push(`read as ${state}, then Discard`)
          return state
        })
        const started = savesStarted(A)

        expect(await editorSavesHeldText(setup, A)).toEqual(DISCARDED)

        expect(trigger).toEqual(['read as kept, then Discard'])
        expect(started).not.toHaveBeenCalled()
      })
    }

    it('a Discard that lands while the record is read, and the read finds it gone: no save is started', async () => {
      const setup = await bothTabsHoldReplayedText()
      const { shared, id, A, record } = setup
      writeAccessBack(shared, A)
      const read = A.etebase.heldNoteTextKeptState
      const trigger: string[] = []
      vi.spyOn(A.etebase, 'heldNoteTextKeptState').mockImplementationOnce(async (...args) => {
        await discardIn(A, id, record)
        const state = await read(...args)
        trigger.push(`Discard, then read as ${state}`)
        return state
      })
      const started = savesStarted(A)

      expect(await editorSavesHeldText(setup, A)).toEqual(DISCARDED)

      expect(trigger).toEqual(['Discard, then read as gone'])
      expect(started).not.toHaveBeenCalled()
    })

    it('a Discard that lands while this tab opens the record another tab stored the same text in: no save is started', async () => {
      const setup = await bothTabsHoldReplayedText()
      const { shared, id, A, B, record } = setup
      await storeIn(B, id, DRAFT_BODY)
      writeAccessBack(shared, A)
      const open = A.etebase.openHeldNoteRecords
      const trigger: string[] = []
      vi.spyOn(A.etebase, 'openHeldNoteRecords').mockImplementationOnce(async (...args) => {
        const opened = await open(...args)
        await discardIn(A, id, record)
        trigger.push(`opened ${opened === 'not-ready' ? opened : opened.length}, then Discard`)
        return opened
      })
      const started = savesStarted(A)

      expect(await editorSavesHeldText(setup, A)).toEqual(DISCARDED)

      expect(trigger).toEqual(['opened 1, then Discard'])
      expect(started).not.toHaveBeenCalled()
    })

    for (const goesThrough of [true, false]) {
      it(`a Discard pressed while this tab opens the record another tab stored the same text in, that ${goesThrough ? 'ends later: nothing is sent' : 'does not go through: the text is sent once'}`, async () => {
        const setup = await bothTabsHoldReplayedText()
        const { shared, id, A, B, record } = setup
        await storeIn(B, id, DRAFT_BODY)
        writeAccessBack(shared, A)
        const open = A.etebase.openHeldNoteRecords
        let discarding: Promise<boolean> | undefined
        vi.spyOn(A.etebase, 'openHeldNoteRecords').mockImplementationOnce(async (...args) => {
          const opened = await open(...args)
          discarding = A.notes.discardHeldNoteRecord(id, record.id, async () => {
            // The delete ends only after the save has read the record.
            await new Promise((resolve) => setTimeout(resolve, 30))
            const [now] = await records()
            return goesThrough && await casStub(record.id, now!.rev!, 'delete', queueGuard())
          })
          return opened
        })

        expect(await editorSavesHeldText(setup, A)).toEqual(goesThrough ? DISCARDED : SENT)

        expect(await discarding).toBe(goesThrough)
      })
    }

    for (const discarded of [true, false]) {
      it(`pauses while all record checks fail, then ${discarded ? 'honours a missed Discard' : 'saves the kept text'}`, async () => {
        const setup = await bothTabsHoldReplayedText()
        const { shared, A, record } = setup
        if (discarded) await discardUntold(record)
        writeAccessBack(shared, A)
        const read = vi.spyOn(A.etebase, 'heldNoteTextKeptState').mockResolvedValue('unknown')
        const open = vi.spyOn(A.etebase, 'openHeldNoteRecords').mockResolvedValue('not-ready')

        expect(await editorSavesHeldText(setup, A)).toEqual({
          ...NOT_SENT, told: ['retry'], kept: discarded ? [] : [DRAFT_BODY],
        })
        read.mockRestore()
        open.mockRestore()
        expect(await editorSavesHeldText(setup, A)).toEqual(discarded ? DISCARDED : SENT)
      })
    }

    it('pauses if the record was readable at first but cannot be checked before dispatch', async () => {
      const setup = await bothTabsHoldReplayedText()
      const { shared, A, record } = setup
      writeAccessBack(shared, A)
      const check = A.etebase.heldNoteTextKeptState
      const read = vi.spyOn(A.etebase, 'heldNoteTextKeptState').mockImplementationOnce(async (...args) => {
        const kept = await check(...args)
        await discardUntold(record)
        return kept
      }).mockRejectedValue(new Error('read failed'))

      expect(await editorSavesHeldText(setup, A)).toEqual({ ...DISCARDED, told: ['retry'] })
      read.mockRestore()
      expect(await editorSavesHeldText(setup, A)).toEqual(DISCARDED)
    })

    it('a Discard this tab was never told of, and one failed read of the record as the save starts: nothing is sent', async () => {
      const setup = await bothTabsHoldReplayedText()
      const { shared, A, record } = setup
      await discardUntold(record)
      writeAccessBack(shared, A)
      vi.spyOn(A.etebase, 'heldNoteTextKeptState').mockRejectedValueOnce(new Error('read failed'))

      expect(await editorSavesHeldText(setup, A)).toEqual(DISCARDED)
    })

    it('newer text another tab stored after this tab\'s last write was blocked: text typed here since stays in this page and is sent', async () => {
      const setup = await bothTabsHoldReplayedText()
      const { account, shared, item, id, A, B } = setup
      const write = vi.spyOn(A.etebase, 'writeHeldNoteRecord').mockResolvedValue('blocked')
      const held = A.notes.getHeldNoteDraft(id)!
      await readOnlySave(A, id, held.draft, held.base)
      expect(write).toHaveBeenCalled()
      write.mockRestore()
      await storeIn(B, id, B2_BODY)
      A.listNotebooks(0)
      await readOnlySave(A, id, { title: DRAFT_TITLE, content: A2_BODY }, held.base)

      expect([...A.notes.noteIdsWithTextOnlyInPage()]).toEqual([id])
      expect((await records()).map((kept) => kept.body)).toEqual([B2_BODY])
      writeAccessBack(shared, A)
      expect(await editorResends(A, id)).toBe(true)
      expect(await serverText(account, shared, item.uid)).toBe(A2_BODY)
      expect((await records()).map((kept) => kept.body)).toEqual([B2_BODY])
    })

    it('newer text another tab stores while this tab opens the record that tab stored the same text in: no save is started', async () => {
      const setup = await bothTabsHoldReplayedText()
      const { shared, id, A, B } = setup
      await storeIn(B, id, DRAFT_BODY)
      writeAccessBack(shared, A)
      const open = A.etebase.openHeldNoteRecords
      const trigger: string[] = []
      vi.spyOn(A.etebase, 'openHeldNoteRecords').mockImplementationOnce(async (...args) => {
        const opened = await open(...args)
        await storeIn(B, id, B2_BODY)
        trigger.push(`opened with the same text: ${opened !== 'not-ready' && opened[0]?.draft.content === DRAFT_BODY}, then newer text stored`)
        return opened
      })
      const started = savesStarted(A)

      expect(await editorSavesHeldText(setup, A)).toEqual({ ...NOT_SENT, kept: [B2_BODY] })

      expect(trigger).toEqual(['opened with the same text: true, then newer text stored'])
      expect(started).not.toHaveBeenCalled()
    })

    it('a Discard that lands while the save reads the notebook, before its write: nothing is sent', async () => {
      const setup = await bothTabsHoldReplayedText()
      const { shared, id, A, record } = setup
      writeAccessBack(shared, A)
      const trigger = duringNotebookRead(shared, () => discardIn(A, id, record))

      expect(await editorSavesHeldText(setup, A)).toEqual(DISCARDED)

      expect(trigger).toEqual(['during the notebook read'])
    })

    it('a Discard this tab is never told of that lands while the save reads the notebook: nothing is sent', async () => {
      const setup = await bothTabsHoldReplayedText()
      const { shared, A, record } = setup
      writeAccessBack(shared, A)
      const trigger = duringNotebookRead(shared, () => discardUntold(record))

      expect(await editorSavesHeldText(setup, A)).toEqual(DISCARDED)

      expect(trigger).toEqual(['during the notebook read'])
    })

    it('newer text this tab is never told of that another tab stores while the save reads the notebook: nothing is sent', async () => {
      const setup = await bothTabsHoldReplayedText()
      const { shared, id, A, B } = setup
      writeAccessBack(shared, A)
      const messages = holdMessages()
      const trigger = duringNotebookRead(shared, () => storeIn(B, id, B2_BODY))

      expect(await editorSavesHeldText(setup, A)).toEqual({ ...NOT_SENT, kept: [B2_BODY] })

      expect(trigger).toEqual(['during the notebook read'])
      expect(messages.waiting.length).toBeGreaterThan(0)
    })

    it('a Discard that lands while the save reads the notebook, then newer text held here from another editor\'s failed save: the discarded text is not sent, and only the newer text is kept', async () => {
      const setup = await bothTabsHoldReplayedText()
      const { shared, id, A, record } = setup
      writeAccessBack(shared, A)
      const base = A.notes.getHeldNoteDraft(id)!.base
      const trigger = duringNotebookRead(shared, async () => {
        await discardIn(A, id, record)
        // page.tsx: an editor of the note opened again while this save runs holds its text once its own save failed.
        A.notes.holdNoteDraft(id, { draft: { title: DRAFT_TITLE, content: A2_BODY }, base, failed: 'error' })
        await tasks()
      })

      expect(await editorSavesHeldText(setup, A)).toEqual({ ...NOT_SENT, kept: [A2_BODY] })

      expect(trigger).toEqual(['during the notebook read'])
      expect(A.notes.getHeldNoteDraft(id)?.draft.content).toBe(A2_BODY)
    })

    it('the same text another tab stores again while the save reads the notebook does not stop the save', async () => {
      const setup = await bothTabsHoldReplayedText()
      const { shared, id, A, B } = setup
      writeAccessBack(shared, A)
      const trigger = duringNotebookRead(shared, () => storeIn(B, id, DRAFT_BODY))

      expect(await editorSavesHeldText(setup, A)).toEqual(SENT)

      expect(trigger).toEqual(['during the notebook read'])
    })

    /** Tab A holds text in a record, typed on a known revision, and its list shows the notebook writable again. */
    async function heldForAnOfflineSave() {
      const { id, A, base } = await twoTabsOnSharedNote()
      const draft = { title: DRAFT_TITLE, content: DRAFT_BODY }
      A.listNotebooks(0)
      await readOnlySave(A, id, draft, base)
      const [record] = await records()
      expect(record).toMatchObject({ held: 'retry-exhausted', body: DRAFT_BODY })
      A.listNotebooks(2)
      return { id, A, base, draft, record: record! }
    }

    it('without a Discard, an offline save of the held text waits in the record it already has', async () => {
      const { id, A, base, draft, record } = await heldForAnOfflineSave()
      server.offline = true

      expect((await editorSaves(A, id, draft, base)).saved).toBe(false)

      expect((await records()).map(({ id: recordId, body }) => [recordId, body])).toEqual([[record.id, DRAFT_BODY]])
    })

    it('a Discard that lands while an offline save of the text enters the queue: nothing is queued', async () => {
      const { id, A, base, draft, record } = await heldForAnOfflineSave()
      const insert = A.queue.insertIfNoOutstanding
      const trigger: string[] = []
      vi.spyOn(A.queue, 'insertIfNoOutstanding').mockImplementationOnce(async (...args: any[]) => {
        await discardIn(A, id, record)
        trigger.push('Discard, then the queue write')
        return (insert as any)(...args)
      })
      server.offline = true

      expect(await editorSaves(A, id, draft, base)).toEqual({ saved: false, told: ['not sent, checked: false'] })

      expect(trigger).toEqual(['Discard, then the queue write'])
      expect(await records()).toEqual([])
    })

    it('a Discard this tab is never told of that lands before an offline save enters the queue: nothing is queued', async () => {
      const { id, A, base, draft, record } = await heldForAnOfflineSave()
      const trigger: string[] = []
      server.offline = true
      EtebaseRequest.default = async (url: string, options: any) => {
        if (trigger.length === 0) {
          trigger.push('Discard, then the request fails')
          await discardUntold(record)
        }
        return server.handle(url, options)
      }

      expect(await editorSaves(A, id, draft, base)).toEqual({ saved: false, told: ['not sent, checked: false'] })

      expect(trigger).toEqual(['Discard, then the request fails'])
      expect(await records()).toEqual([])
    })

    it('a Discard this tab is never told of that lands after the record was read again, as an offline save enters the queue: nothing is queued', async () => {
      const { id, A, base, draft, record } = await heldForAnOfflineSave()
      const insert = A.queue.insertIfNoOutstanding
      const trigger: string[] = []
      vi.spyOn(A.queue, 'insertIfNoOutstanding').mockImplementationOnce(async (...args: any[]) => {
        await discardUntold(record)
        trigger.push('Discard, then the queue write')
        return (insert as any)(...args)
      })
      server.offline = true

      expect(await editorSaves(A, id, draft, base)).toEqual({ saved: false, told: ['not sent, checked: false'] })

      expect(trigger).toEqual(['Discard, then the queue write'])
      expect(await records()).toEqual([])
      // Text typed after it is another text: an offline save of it waits in the queue as usual.
      const newer = { title: DRAFT_TITLE, content: A2_BODY }
      expect(await editorSaves(A, id, newer, base)).toEqual({ saved: true, told: [] })
      expect((await records()).map(({ held, body }) => [held, body])).toEqual([[undefined, A2_BODY]])
    })

    /** The banner's Discard in `tab` is pressed: its delete runs, and the page is told once that ended. */
    function press(tab: Tab, id: string, record: Held['record'], goesThrough = true): Promise<boolean> {
      return tab.notes.discardHeldNoteRecord(id, record.id, async () => {
        await tasks()
        return goesThrough && casStub(record.id, record.rev!, 'delete', queueGuard())
      })
    }

    /** Runs `meanwhile` as each of the next writes of the save is about to be encrypted. */
    async function beforeEncrypting(...meanwhile: (() => void)[]) {
      const core = await import('@silentsuite/core')
      const update = core.updateItemIfUnchanged
      const spy = vi.spyOn(core, 'updateItemIfUnchanged')
      for (const run of meanwhile) {
        spy.mockImplementationOnce(async (...args) => {
          run()
          return update(...args)
        })
      }
    }

    it('a Discard whose delete still runs when the save is about to write: nothing is sent', async () => {
      const setup = await bothTabsHoldReplayedText()
      const { shared, id, A, record } = setup
      writeAccessBack(shared, A)
      const trigger: string[] = []
      await beforeEncrypting(() => {
        trigger.push('pressed')
        void press(A, id, record).then((gone) => trigger.push(`deleted: ${gone}`))
      })

      expect(await editorSavesHeldText(setup, A)).toEqual(DISCARDED)

      expect(trigger).toEqual(['pressed', 'deleted: true'])
    })

    it('a Discard that does not go through does not stop the save', async () => {
      const setup = await bothTabsHoldReplayedText()
      const { shared, id, A, record } = setup
      writeAccessBack(shared, A)
      const trigger: string[] = []
      await beforeEncrypting(() => {
        trigger.push('pressed')
        void press(A, id, record, false).then((gone) => trigger.push(`deleted: ${gone}`))
      })

      expect(await editorSavesHeldText(setup, A)).toEqual(SENT)

      expect(trigger).toEqual(['pressed', 'deleted: false'])
    })

    it('a Discard pressed again after one that did not go through: nothing is sent, and the text goes back into no record', async () => {
      const setup = await bothTabsHoldReplayedText()
      const { shared, id, A, record } = setup
      writeAccessBack(shared, A)
      const trigger: string[] = []
      const pressing = (goesThrough: boolean) => () => {
        trigger.push('pressed')
        void press(A, id, record, goesThrough).then((gone) => trigger.push(`deleted: ${gone}`))
      }
      await beforeEncrypting(pressing(false), pressing(true))

      expect(await editorSavesHeldText(setup, A)).toEqual(DISCARDED)

      expect(trigger).toEqual(['pressed', 'deleted: false', 'pressed', 'deleted: true'])
    })

    it('a Discard in another tab of a record this tab\'s last write could not update: nothing is sent', async () => {
      const setup = await bothTabsHoldReplayedText()
      const { shared, id, A, B, record } = setup
      // The record still holds the text, but A's write of it again does not go through.
      const write = vi.spyOn(A.etebase, 'writeHeldNoteRecord').mockResolvedValue('blocked')
      const held = A.notes.getHeldNoteDraft(id)!
      await readOnlySave(A, id, held.draft, held.base)
      expect(write).toHaveBeenCalled()
      write.mockRestore()
      expect([...A.notes.noteIdsWithTextOnlyInPage()]).toEqual([id])
      await discardIn(B, id, record)
      writeAccessBack(shared, A)

      expect(await editorSavesHeldText(setup, A)).toEqual(DISCARDED)
    })

    it('newer text another tab stored in a record this tab cannot read: this tab lets go of its older text, and sends nothing', async () => {
      const setup = await bothTabsHoldReplayedText()
      const { shared, id, A, B } = setup
      // A's check on coming back fails to read the record: A no longer knows what it holds.
      vi.spyOn(A.etebase, 'heldNoteTextStillKept').mockRejectedValueOnce(new Error('read failed'))
      harness.comeBack()
      await new Promise((resolve) => setTimeout(resolve, 400))
      await tasks()
      expect([...A.notes.noteIdsWithTextOnlyInPage()]).toEqual([id])
      // B stores newer text there and tells A, whose reads of the record still fail.
      await storeIn(B, id, B2_BODY)
      vi.spyOn(A.etebase, 'heldNoteTextKeptState').mockResolvedValue('unknown')
      vi.spyOn(A.etebase, 'openHeldNoteRecords').mockResolvedValue('not-ready')
      writeAccessBack(shared, A)

      expect(await editorSavesHeldText(setup, A)).toEqual({ ...NOT_SENT, kept: [B2_BODY] })
    })

    describe('newer text typed in this tab after the record stopped holding its older text, with nothing told, when that save is refused too', () => {
      type Gone = 'discarded' | 'replaced'

      /** The record stops holding this tab's text, untold: another tab stores its own text in it, or discards it. Returns the late message. */
      async function changeUntold(gone: Gone, { id, B, record }: Held): Promise<() => void> {
        const messages = holdMessages()
        if (gone === 'replaced') await storeIn(B, id, B2_BODY)
        else {
          await discardUntold(record)
          B.notes.heldNoteRecordDiscarded(id, record.id)
        }
        await tasks()
        expect(messages.waiting.length).toBeGreaterThan(0)
        return messages.deliver
      }

      /** The user comes back to this tab, which reads its records again. */
      async function comeBack() {
        harness.comeBack()
        await new Promise((resolve) => setTimeout(resolve, 400))
        await tasks()
      }

      /** This tab's editor sends the newer text once write access is back, and no other tab's older text goes over it. */
      async function expectNewerTextSent(setup: Held, gone: Gone) {
        const { account, shared, item, id, A, B } = setup
        expect((await records()).map((held) => held.body)).toEqual([gone === 'replaced' ? B2_BODY : A2_BODY])
        writeAccessBack(shared, A, B)
        expect(await editorSavesHeldText(setup, A)).toEqual({
          saved: true, told: [], writes: [200], onServer: A2_BODY, kept: gone === 'replaced' ? [B2_BODY] : [],
        })
        if (gone === 'discarded') return
        const older = B.notes.getHeldNoteDraft(id)!
        expect(await editorSaves(B, id, older.draft, older.base)).toEqual({ saved: false, told: [expect.stringMatching(/^refused:/)] })
        expect(await serverText(account, shared, item.uid)).toBe(A2_BODY)
      }

      for (const gone of ['replaced', 'discarded'] as const) {
        it(`${gone}, found by this tab's save of its older text: the newer text is sent`, async () => {
          const setup = await bothTabsHoldReplayedText()
          const { id, A } = setup
          await changeUntold(gone, setup)
          A.listNotebooks(2)
          expect(await editorSavesHeldText(setup, A)).toMatchObject({ saved: false, told: ['not sent, checked: true'], writes: [] })

          await storeIn(A, id, A2_BODY)

          await expectNewerTextSent(setup, gone)
        })

        it(`${gone}, found when the user comes back to this tab: the newer text is sent`, async () => {
          const setup = await bothTabsHoldReplayedText()
          const { id, A } = setup
          await changeUntold(gone, setup)
          await comeBack()
          expect([...A.notes.noteIdsWithTextOnlyInPage()]).toEqual([id])

          await storeIn(A, id, A2_BODY)

          await expectNewerTextSent(setup, gone)
        })

        it(`${gone}, with a read of the record that failed when the user came back: the newer text is sent`, async () => {
          const setup = await bothTabsHoldReplayedText()
          const { id, A } = setup
          await changeUntold(gone, setup)
          vi.spyOn(A.etebase, 'heldNoteTextStillKept').mockRejectedValueOnce(new Error('read failed'))
          const readAgain = vi.spyOn(A.etebase, 'heldNoteTextKeptState').mockResolvedValueOnce('unknown')
          await comeBack()
          expect(readAgain).toHaveBeenCalledTimes(1)
          expect([...A.notes.noteIdsWithTextOnlyInPage()]).toEqual([id])

          await storeIn(A, id, A2_BODY)

          await expectNewerTextSent(setup, gone)
        })

        it(`${gone}, found by this tab's save, and told while the newer text is on its way to the record: the newer text is sent`, async () => {
          const setup = await bothTabsHoldReplayedText()
          const { id, A } = setup
          const deliver = await changeUntold(gone, setup)
          A.listNotebooks(2)
          expect(await editorSavesHeldText(setup, A)).toMatchObject({ saved: false, told: ['not sent, checked: true'], writes: [] })
          const write = A.etebase.writeHeldNoteRecord
          const trigger: string[] = []
          vi.spyOn(A.etebase, 'writeHeldNoteRecord').mockImplementationOnce(async (...args) => {
            deliver()
            await tasks()
            trigger.push(`told before the write of ${args[2].content === A2_BODY ? 'the newer text' : 'other text'}`)
            return write(...args)
          })

          await storeIn(A, id, A2_BODY)

          expect(trigger).toEqual(['told before the write of the newer text'])
          await expectNewerTextSent(setup, gone)
        })
      }

      for (const found of ['by this tab\'s save of it', 'when the user comes back to this tab'] as const) {
        it(`replaced, found ${found}, and the older text typed back while the newer text's record write runs: the text typed last is sent`, async () => {
          const setup = await bothTabsHoldReplayedText()
          const { id, A } = setup
          const older = A.notes.getHeldNoteDraft(id)!
          await changeUntold('replaced', setup)
          if (found === 'when the user comes back to this tab') await comeBack()
          else {
            A.listNotebooks(2)
            expect(await editorSavesHeldText(setup, A)).toMatchObject({ saved: false, told: ['not sent, checked: true'], writes: [] })
          }
          A.listNotebooks(0)
          const trigger: string[] = []
          const write = A.etebase.writeHeldNoteRecord
          vi.spyOn(A.etebase, 'writeHeldNoteRecord').mockImplementationOnce(async (...args) => {
            const written = await write(...args)
            // The older text is typed back and refused before this tab takes in what that write found.
            await A.notes.useNoteStore.getState().updateNote(id, older.draft, { base: older.base })
            A.notes.holdNoteDraft(id, { ...older, failed: 'read-only' })
            trigger.push(`the write of ${args[2].content === A2_BODY ? 'the newer text' : 'other text'} found ${written}`)
            return written
          })

          await readOnlySave(A, id, { title: DRAFT_TITLE, content: A2_BODY }, older.base)
          await tasks()

          expect(trigger).toEqual(['the write of the newer text found other-tab'])
          writeAccessBack(setup.shared, A)
          expect(await editorSavesHeldText(setup, A)).toEqual({ ...SENT, kept: [B2_BODY] })
        })
      }
    })

    describe('the same text stored again in its record elsewhere, then this tab saves it', () => {
      /** The banner's Discard (PendingSyncBanner, handleDiscardHeld) of `record` at the revision its row shows. */
      function pressBanner(tab: Tab, id: string, record: Held['record']): Promise<boolean> {
        const deleteKnown = tab.notes.knownHeldRecordDelete(id, record.id, record.rev!)
        return tab.notes.discardHeldNoteRecord(id, record.id, async () => (
          await casStub(record.id, record.rev!, 'delete', queueGuard()) || (deleteKnown !== undefined && await deleteKnown())
        ))
      }

      for (const told of [true, false]) {
        it(`by another tab${told ? '' : ' that never tells'}: the record goes once the text is saved`, async () => {
          const setup = await bothTabsHoldReplayedText()
          const { shared, id, A, B, record } = setup
          if (!told) holdMessages()
          await storeIn(B, id, DRAFT_BODY)
          expect(await records()).toMatchObject([{ id: record.id, rev: record.rev! + 1, body: DRAFT_BODY }])
          writeAccessBack(shared, A)

          expect(await editorSavesHeldText(setup, A)).toEqual(SENT)
        })
      }

      it('by another tab twice, the second time while this tab reads the record again: the record goes once the text is saved', async () => {
        const setup = await bothTabsHoldReplayedText()
        const { shared, id, A, B } = setup
        writeAccessBack(shared, A)
        const open = A.etebase.openHeldNoteRecords
        const trigger: string[] = []
        vi.spyOn(A.etebase, 'openHeldNoteRecords').mockImplementationOnce(async (...args) => {
          const opened = await open(...args)
          await storeIn(B, id, DRAFT_BODY)
          trigger.push('stored the same text again')
          return opened
        })
        await storeIn(B, id, DRAFT_BODY)

        const result = await editorSavesHeldText(setup, A)

        expect(trigger).toEqual(['stored the same text again'])
        expect(result).toEqual(SENT)
      })

      it('by another tab again during every read of the record here: this tab reads it three times, then sends nothing', async () => {
        const setup = await bothTabsHoldReplayedText()
        const { shared, id, A, B } = setup
        writeAccessBack(shared, A)
        await storeIn(B, id, DRAFT_BODY)
        const open = A.etebase.openHeldNoteRecords
        const reads: string[] = []
        vi.spyOn(A.etebase, 'openHeldNoteRecords').mockImplementation(async (...args) => {
          const opened = await open(...args)
          await storeIn(B, id, DRAFT_BODY)
          reads.push('stored the same text again')
          return opened
        })

        const result = await editorSavesHeldText(setup, A)

        expect(reads.length).toBe(3)
        expect(result).toEqual({ ...NOT_SENT, kept: [DRAFT_BODY] })
      })

      it('by another tab while the save reads the notebook, then the editor is typed back to the saved text while this tab reads the record again: nothing is sent', async () => {
        const setup = await bothTabsHoldReplayedText()
        const { account, shared, item, id, A, B } = setup
        writeAccessBack(shared, A)
        const held = A.notes.getHeldNoteDraft(id)!
        const open = A.etebase.openHeldNoteRecords
        const trigger: string[] = []
        duringNotebookRead(shared, async () => {
          await storeIn(B, id, DRAFT_BODY)
          vi.spyOn(A.etebase, 'openHeldNoteRecords').mockImplementationOnce(async (...args) => {
            const opened = await open(...args)
            // page.tsx, schedule: the editor holds the saved text again, so it lets go of the held text.
            A.notes.releaseHeldNoteDraft(id)
            await A.notes.settleNoteTextForCount()
            trigger.push(`opened with the same text: ${opened !== 'not-ready' && opened[0]?.draft.content === DRAFT_BODY}, then typed back`)
            return opened
          })
        })
        const writesBefore = server.writes().length

        const saved = await A.notes.useNoteStore.getState().updateNote(id, held.draft, { base: held.base })
        await tasks()

        expect(trigger).toEqual(['opened with the same text: true, then typed back'])
        expect({ saved, writes: server.writes().slice(writesBefore).length, onServer: await serverText(account, shared, item.uid) })
          .toEqual({ saved: false, writes: 0, onServer: BASE_BODY })
      })

      it('by a Retry whose replay holds it again: the record goes once the text is saved', async () => {
        const setup = await bothTabsHoldReplayedText()
        const { shared, A, record } = setup
        expect(await casStub(record.id, record.rev!, { held: undefined, retryCount: 0 }, queueGuard())).toBe(true)
        expect(await replayIn(A)).toEqual([{ success: false, error: expect.any(String) }])
        await tasks()
        writeAccessBack(shared, A)

        expect(await editorSavesHeldText(setup, A)).toEqual(SENT)
      })

      it('by another tab that never tells, then a reload: the saved text does not reopen as unsaved', async () => {
        const setup = await bothTabsHoldReplayedText()
        const { account, shared, own, item, id, A, B } = setup
        holdMessages()
        await storeIn(B, id, DRAFT_BODY)
        writeAccessBack(shared, A)
        expect((await editorSavesHeldText(setup, A)).onServer).toBe(DRAFT_BODY)
        await A.close()
        await B.close()

        const C = await openTab(account, shared, own, item)
        await C.notes.reopenHeldNoteText()

        expect([C.notes.getHeldNoteDraft(id)?.draft.content, (await records()).map((r) => r.body)]).toEqual([undefined, []])
      })

      it('by another tab that never tells: an offline edit here afterwards is queued', async () => {
        const setup = await bothTabsHoldReplayedText()
        const { shared, id, A, B } = setup
        holdMessages()
        await storeIn(B, id, DRAFT_BODY)
        writeAccessBack(shared, A)
        expect((await editorSavesHeldText(setup, A)).onServer).toBe(DRAFT_BODY)
        const row = A.notes.useNoteStore.getState().notes.find((n) => n.id === id)!
        expect(row.content).toBe(DRAFT_BODY)
        server.offline = true

        const offline = await editorSaves(A, id, { title: DRAFT_TITLE, content: A2_BODY }, { title: row.title, content: row.content, revision: row.revision })
        server.offline = false

        expect({ offline, kept: (await records()).map((r) => r.body), onlyInPage: [...A.notes.noteIdsWithTextOnlyInPage()] })
          .toEqual({ offline: { saved: true, told: [] }, kept: [A2_BODY], onlyInPage: [] })
      })

      it('by another tab, while the banner here still shows the older revision, and Discard is pressed while the save runs: nothing is sent', async () => {
        const setup = await bothTabsHoldReplayedText()
        const { shared, id, A, B, record } = setup
        await storeIn(B, id, DRAFT_BODY)
        writeAccessBack(shared, A)
        const trigger: boolean[] = []
        duringNotebookRead(shared, async () => { trigger.push(await pressBanner(A, id, record)) })

        const result = await editorSavesHeldText(setup, A)

        expect(trigger).toEqual([true])
        expect({ writes: result.writes, onServer: result.onServer, kept: result.kept }).toEqual({ writes: [], onServer: BASE_BODY, kept: [] })
      })

      it('by this tab with newer text, while the banner here still shows the older revision: Discard there deletes nothing', async () => {
        const setup = await bothTabsHoldReplayedText()
        const { id, A, record } = setup
        await storeIn(A, id, A2_BODY)
        // Precondition: the record moved on to this tab's newer text.
        expect(await records()).toMatchObject([{ id: record.id, rev: record.rev! + 1, body: A2_BODY }])

        const discarded = await pressBanner(A, id, record)

        expect({ discarded, kept: (await records()).map((stored) => [stored.id, stored.rev, stored.body]), held: A.notes.getHeldNoteDraft(id)?.draft.content })
          .toEqual({ discarded: false, kept: [[record.id, record.rev! + 1, A2_BODY]], held: A2_BODY })
      })

      it('by this tab with newer text, then in 64 other notes, while the banner here still shows the older revision: Discard there deletes nothing', async () => {
        const setup = await bothTabsHoldReplayedText()
        const { shared, id, A, record } = setup
        await storeIn(A, id, A2_BODY)
        // This tab then stores text in the held records of 64 other notes: more records than it remembers by ID.
        const others = Array.from({ length: 64 }, (_, i) => `other-note-${i}`)
        const at = new Date(1000)
        A.notes.useNoteStore.setState((state: any) => ({
          notes: [...state.notes, ...others.map((other) => ({ id: other, uid: other, title: BASE_TITLE, content: BASE_BODY, notebookId: shared.uid, created_at: at, updated_at: at, revision: null }))],
        }) as any)
        for (const other of others) {
          A.notes.holdNoteDraft(other, { draft: { title: DRAFT_TITLE, content: `${A2_BODY} ${other}` }, base: { title: BASE_TITLE, content: BASE_BODY, revision: null }, failed: 'read-only' })
        }
        await A.notes.settleNoteTextForCount()
        // Precondition: the record moved on to this tab's newer text, and the other notes' records are stored.
        const stored = await records()
        expect({ count: stored.length, note: stored.filter((r) => r.id === record.id).map((r) => [r.rev, r.body]) })
          .toEqual({ count: 65, note: [[record.rev! + 1, A2_BODY]] })

        const discarded = await pressBanner(A, id, record)

        expect({ discarded, kept: (await records()).filter((r) => r.id === record.id).map((r) => [r.rev, r.body]), held: A.notes.getHeldNoteDraft(id)?.draft.content })
          .toEqual({ discarded: false, kept: [[record.rev! + 1, A2_BODY]], held: A2_BODY })
      })

      it('by this tab, twice, the banner here showing the first of its writes: Discard there deletes the record', async () => {
        const setup = await bothTabsHoldReplayedText()
        const { id, A, record } = setup
        await storeIn(A, id, DRAFT_BODY)
        const [shown] = await records()
        // Precondition: the banner's row is the record as this tab's first write left it.
        expect(shown).toMatchObject({ id: record.id, rev: record.rev! + 1, body: DRAFT_BODY })
        // The same text again (as a failed Save as a copy writes it twice), before the banner reads the record again.
        await storeIn(A, id, DRAFT_BODY)
        expect(await records()).toMatchObject([{ id: record.id, rev: record.rev! + 2, body: DRAFT_BODY }])

        const discarded = await pressBanner(A, id, shown!)

        expect({ discarded, kept: (await records()).map((stored) => stored.body) }).toEqual({ discarded: true, kept: [] })
      })

      it('by this tab, twice, then in 64 other notes, the banner here showing the first of its writes: Discard there deletes the record', async () => {
        const setup = await bothTabsHoldReplayedText()
        const { shared, id, A, record } = setup
        await storeIn(A, id, DRAFT_BODY)
        const [shown] = await records()
        // Precondition: the banner's row is the record as this tab's first write left it.
        expect(shown).toMatchObject({ id: record.id, rev: record.rev! + 1, body: DRAFT_BODY })
        await storeIn(A, id, DRAFT_BODY)
        // This tab then stores text in the held records of 64 other notes: more records than it remembers by ID.
        const others = Array.from({ length: 64 }, (_, i) => `other-note-${i}`)
        const at = new Date(1000)
        A.notes.useNoteStore.setState((state: any) => ({
          notes: [...state.notes, ...others.map((other) => ({ id: other, uid: other, title: BASE_TITLE, content: BASE_BODY, notebookId: shared.uid, created_at: at, updated_at: at, revision: null }))],
        }) as any)
        for (const other of others) {
          A.notes.holdNoteDraft(other, { draft: { title: DRAFT_TITLE, content: `${A2_BODY} ${other}` }, base: { title: BASE_TITLE, content: BASE_BODY, revision: null }, failed: 'read-only' })
        }
        await A.notes.settleNoteTextForCount()
        // Precondition: the record holds this tab's second write, and the other notes' records are stored.
        const stored = await records()
        expect({ count: stored.length, note: stored.filter((r) => r.id === record.id).map((r) => [r.rev, r.body]) })
          .toEqual({ count: 65, note: [[record.rev! + 2, DRAFT_BODY]] })

        const discarded = await pressBanner(A, id, shown!)

        expect({ discarded, kept: (await records()).filter((r) => r.id === record.id) }).toEqual({ discarded: true, kept: [] })
      })
    })

    describe('then the editor is typed back to the saved text', () => {
      /** Tab A holds text typed on a base that still has its text, and its notebook takes writes again. */
      async function heldOnKnownBase() {
        const setup = await twoTabsOnSharedNote()
        const { id, A, base } = setup
        const draft = { title: DRAFT_TITLE, content: DRAFT_BODY }
        A.listNotebooks(0)
        await readOnlySave(A, id, draft, base)
        const [record] = await records()
        A.listNotebooks(2)
        return { ...setup, draft, record: record! }
      }

      /** page.tsx, schedule: the editor holds the saved text again, so it lets go of the held text. */
      async function typedBack(tab: Tab, id: string) {
        tab.notes.releaseHeldNoteDraft(id)
        await tab.notes.settleNoteTextForCount()
      }

      it('a Discard while the save reads the notebook: nothing is sent', async () => {
        const { account, shared, item, id, A, base, draft, record } = await heldOnKnownBase()
        const writesBefore = server.writes().length
        const trigger = duringNotebookRead(shared, async () => {
          await discardIn(A, id, record)
          await typedBack(A, id)
        })

        const saved = await A.notes.useNoteStore.getState().updateNote(id, draft, { base })

        expect(trigger).toEqual(['during the notebook read'])
        expect({ saved, writes: server.writes().slice(writesBefore).map((r) => r.status), onServer: await serverText(account, shared, item.uid) })
          .toEqual({ saved: false, writes: [], onServer: BASE_BODY })
      })

      it('a Discard as an offline save enters the queue: nothing is queued', async () => {
        const { id, A, base, draft, record } = await heldOnKnownBase()
        const insert = A.queue.insertIfNoOutstanding
        const trigger: string[] = []
        vi.spyOn(A.queue, 'insertIfNoOutstanding').mockImplementationOnce(async (...args: any[]) => {
          trigger.push('as the save enters the queue')
          await discardIn(A, id, record)
          await typedBack(A, id)
          return (insert as any)(...args)
        })
        server.offline = true

        const saved = await A.notes.useNoteStore.getState().updateNote(id, draft, { base })
        server.offline = false

        expect(trigger).toEqual(['as the save enters the queue'])
        expect({ saved, kept: (await records()).map(({ held, body }) => [held, body]) }).toEqual({ saved: false, kept: [] })
      })

      it('newer text another tab stores while the older text\'s save reads the notebook: the older text is not sent, and the newer text saves', async () => {
        const { account, shared, own, item, id, A, base, draft } = await heldOnKnownBase()
        const C = await openTab(account, shared, own, item)
        await C.notes.reopenHeldNoteText()
        const writesBefore = server.writes().length
        const trigger = duringNotebookRead(shared, async () => {
          await storeIn(C, id, B2_BODY)
          await typedBack(A, id)
        })

        await A.notes.useNoteStore.getState().updateNote(id, draft, { base })

        expect(trigger).toEqual(['during the notebook read'])
        const fromA = { writes: server.writes().slice(writesBefore).map((r) => r.status), onServer: await serverText(account, shared, item.uid) }
        C.listNotebooks(2)
        const newer = C.notes.getHeldNoteDraft(id)!
        const fromC = await editorSaves(C, id, newer.draft, newer.base)
        expect({ fromA, fromC }).toEqual({ fromA: { writes: [], onServer: BASE_BODY }, fromC: { saved: true, told: [] } })
      })

      it('a Discard this tab is never told of, while the save reads the notebook: nothing is sent', async () => {
        const { account, shared, item, id, A, base, draft, record } = await heldOnKnownBase()
        const writesBefore = server.writes().length
        const trigger = duringNotebookRead(shared, async () => {
          await discardUntold(record)
          await typedBack(A, id)
        })

        await A.notes.useNoteStore.getState().updateNote(id, draft, { base })

        expect(trigger).toEqual(['during the notebook read'])
        expect({ writes: server.writes().slice(writesBefore).length, onServer: await serverText(account, shared, item.uid) }).toEqual({ writes: 0, onServer: BASE_BODY })
      })

      it('a Discard after the record was read again before the save, as still holding the text: nothing is sent', async () => {
        const { account, shared, item, id, A, base, draft, record } = await heldOnKnownBase()
        const read = A.etebase.heldNoteTextKeptState
        const trigger: string[] = []
        vi.spyOn(A.etebase, 'heldNoteTextKeptState').mockImplementationOnce(async (...args) => {
          const state = await read(...args)
          await discardIn(A, id, record)
          await typedBack(A, id)
          trigger.push(`read as ${state}, then Discard`)
          return state
        })
        const writesBefore = server.writes().length

        const saved = await A.notes.useNoteStore.getState().updateNote(id, draft, { base })
        await tasks()

        expect(trigger).toEqual(['read as kept, then Discard'])
        expect({ saved, writes: server.writes().slice(writesBefore).length, onServer: await serverText(account, shared, item.uid), kept: (await records()).length })
          .toEqual({ saved: false, writes: 0, onServer: BASE_BODY, kept: 0 })
      })
    })

    describe('the record is discarded around this tab\'s own write of the text to it', () => {
      for (const told of ['never told', 'told only after its copy failed'] as const) {
        it(`by another tab, which stores newer text in a new record, and this tab's copy then fails, ${told}: the discarded text is not sent`, async () => {
          const setup = await bothTabsHoldReplayedText()
          const { shared, own, id, A, B, record } = setup
          const messages = holdMessages()
          await discardIn(B, id, record)
          await storeIn(B, id, B2_BODY)
          expect((await records()).map((held) => [held.id === record.id, held.body])).toEqual([[false, B2_BODY]])
          online = false
          expect(await A.notes.useNoteStore.getState().saveNoteCopy(id, A.notes.getHeldNoteDraft(id)!, own.uid)).toEqual({ kind: 'failed', reason: 'offline' })
          await A.notes.settleNoteTextForCount()
          online = true
          if (told !== 'never told') messages.deliver()
          await tasks()
          harness.comeBack()
          await new Promise((resolve) => setTimeout(resolve, 400))
          await tasks()
          writeAccessBack(shared, A)

          expect(await editorSavesHeldText(setup, A)).toEqual({ ...NOT_SENT, kept: [B2_BODY] })
        })
      }

      it('by another tab, never told, which also stores newer text, while this tab\'s refused write is on its way: the discarded text is not sent later', async () => {
        const setup = await bothTabsHoldReplayedText()
        const { shared, id, A, B, record } = setup
        writeAccessBack(shared, A)
        server.writeDenied.add(shared.uid)
        const messages = holdMessages()
        const trigger: string[] = []
        server.onRefusedWrite = async () => {
          if (trigger.length) return
          trigger.push('write on its way')
          await discardIn(B, id, record)
          await storeIn(B, id, B2_BODY)
        }
        const first = await editorSavesHeldText(setup, A)
        expect(trigger).toEqual(['write on its way'])
        expect(first.writes).toEqual([403])
        expect(messages.waiting.length).toBeGreaterThan(0)
        harness.comeBack()
        await new Promise((resolve) => setTimeout(resolve, 400))
        await tasks()
        server.writeDenied.delete(shared.uid)

        const later = await editorSavesHeldText(setup, A)

        expect({ writes: later.writes, onServer: later.onServer, kept: later.kept }).toEqual({ writes: [], onServer: BASE_BODY, kept: [B2_BODY] })
      })

      for (const how of ['in place', 'in a new record'] as const) {
        it(`right after this tab's write stored newer text ${how}, heard before that write returns: nothing is sent`, async () => {
          const setup = await bothTabsHoldReplayedText()
          const { shared, id, A, B, record } = setup
          if (how === 'in a new record') await discardUntold(record)
          const write = A.etebase.writeHeldNoteRecord
          const trigger: string[] = []
          vi.spyOn(A.etebase, 'writeHeldNoteRecord').mockImplementationOnce(async (...args) => {
            const written = await write(...args)
            const [now] = await records()
            expect(now?.body).toBe(A2_BODY)
            expect(await casStub(now!.id, now!.rev!, 'delete', queueGuard())).toBe(true)
            B.notes.heldNoteRecordDiscarded(id, now!.id)
            await tasks()
            trigger.push('stored, then Discard')
            return written
          })
          await readOnlySave(A, id, { title: DRAFT_TITLE, content: A2_BODY }, A.notes.getHeldNoteDraft(id)!.base)
          await tasks()
          expect(trigger).toEqual(['stored, then Discard'])
          expect(await records()).toEqual([])
          writeAccessBack(shared, A)

          expect(await editorSavesHeldText(setup, A)).toEqual(DISCARDED)
        })
      }
    })

    it('the encrypted envelope is unavailable for one write of the same text, then this tab discards the record: nothing is sent', async () => {
      const setup = await bothTabsHoldReplayedText()
      const { shared, id, A, record } = setup
      const cache = await import('@/app/lib/data-cache')
      const ready = vi.spyOn(cache, 'ensureEncryptedEnvelope').mockResolvedValueOnce(false)
      const held = A.notes.getHeldNoteDraft(id)!
      await readOnlySave(A, id, held.draft, held.base)
      expect(ready).toHaveBeenCalled()
      await discardIn(A, id, record)
      writeAccessBack(shared, A)

      expect(await editorSavesHeldText(setup, A)).toEqual(DISCARDED)
    })

    it('the read right after a new record was stored fails, then this tab discards that record: nothing is sent', async () => {
      const { account, shared, item, id, A, base } = await twoTabsOnSharedNote()
      const draft = { title: DRAFT_TITLE, content: DRAFT_BODY }
      A.listNotebooks(0)
      let storedAtFailedRead: (string | null)[] | undefined
      vi.spyOn(A.queue, 'readOutstanding').mockImplementationOnce(async () => {
        storedAtFailedRead = (await records()).map((r) => r.body)
        throw new DOMException('read failed', 'UnknownError')
      })
      await readOnlySave(A, id, draft, base)
      const [record] = await records()
      expect(record).toMatchObject({ body: DRAFT_BODY })
      // The read that failed came after the new record was stored.
      expect(storedAtFailedRead).toEqual([DRAFT_BODY])
      await discardIn(A, id, record!)
      A.listNotebooks(2)
      const writesBefore = server.writes().length

      const result = await editorSaves(A, id, draft, base)

      expect({ ...result, writes: server.writes().slice(writesBefore).map((r) => r.status), onServer: await serverText(account, shared, item.uid) })
        .toEqual({ saved: false, told: ['not sent, checked: true'], writes: [], onServer: BASE_BODY })
    })

    it('the read right after a new record was stored fails once, and nothing discards it: the editor sends the text once write access is back', async () => {
      const { account, shared, item, id, A, base } = await twoTabsOnSharedNote()
      const draft = { title: DRAFT_TITLE, content: DRAFT_BODY }
      A.listNotebooks(0)
      let storedAtFailedRead: (string | null)[] | undefined
      vi.spyOn(A.queue, 'readOutstanding').mockImplementationOnce(async () => {
        storedAtFailedRead = (await records()).map((r) => r.body)
        throw new DOMException('read failed', 'UnknownError')
      })
      await readOnlySave(A, id, draft, base)
      const [record] = await records()
      expect(record).toMatchObject({ body: DRAFT_BODY })
      // The read that failed came after the new record was stored.
      expect(storedAtFailedRead).toEqual([DRAFT_BODY])
      A.listNotebooks(2)
      const writesBefore = server.writes().length

      const result = await editorSaves(A, id, draft, base)

      expect({ ...result, writes: server.writes().slice(writesBefore).map((r) => r.status), onServer: await serverText(account, shared, item.uid) })
        .toEqual({ saved: true, told: [], writes: [200], onServer: DRAFT_BODY })
    })

    it('the same text stored again by another tab, which holds it as not confirmed, then this tab\'s save of it is refused: it stays not confirmed, and nothing is sent after a reload', async () => {
      const setup = await bothTabsHoldReplayedText()
      const { account, shared, own, item, id, A, B, record } = setup
      await storeIn(B, id, DRAFT_BODY)
      // B holds it as not confirmed (a copy of it may have landed), as a dropped copy attempt would.
      const [stored] = await records()
      expect(await casStub(record.id, stored!.rev!, { held: 'base-changed' }, queueGuard())).toBe(true)
      writeAccessBack(shared, A)
      server.writeDenied.add(shared.uid)
      expect((await editorSavesHeldText(setup, A)).writes).toEqual([403])
      await A.notes.settleNoteTextForCount()
      server.writeDenied.delete(shared.uid)
      const held = (await records()).map(({ held, body }) => [held, body])
      await A.close()
      await B.close()

      const C = await openTab(account, shared, own, item)
      await C.notes.reopenHeldNoteText()
      const writesBefore = server.writes().length
      const sent = await editorOpens(C, id)

      expect({ held, sent, writes: server.writes().slice(writesBefore).length }).toEqual({ held: [['base-changed', DRAFT_BODY]], sent: false, writes: 0 })
    })

    it('a copy that may have landed, held as not confirmed by another tab, stays so when this tab, never told, fails a copy of the same text: nothing is sent after a reload', async () => {
      const setup = await bothTabsHoldReplayedText()
      const { account, shared, own, item, id, A, B } = setup
      holdMessages()
      // B's Save as a copy lands, but its answer is lost.
      let lose = true
      EtebaseRequest.default = async (url: string, options: any) => {
        const response = await server.handle(url, options)
        if (lose && String(options?.method).toLowerCase() === 'post' && url.includes(own.uid) && url.includes('item/transaction')) {
          lose = false
          throw new TypeError('Network request failed')
        }
        return response
      }
      expect(await B.notes.useNoteStore.getState().saveNoteCopy(id, B.notes.getHeldNoteDraft(id)!, own.uid)).toEqual({ kind: 'failed', reason: 'unconfirmed' })
      await B.notes.settleNoteTextForCount()
      // B hides that notebook and fails a copy to a third one offline: the record no longer carries the first copy.
      const third = await account.getCollectionManager().create('etebase.md.note', { name: 'Third notebook read-only tabs', mtime: 1 }, '')
      third.encryptedCollection.__markSaved()
      server.seed(third, [])
      B.etebase.useEtebaseStore.setState((state: any) => ({ collections: { ...state.collections, notes: [...state.collections.notes, third] } }) as any)
      B.notebooks.useNotebookStore.setState((state: any) => ({
        lists: [...state.lists.map((list: any) => (list.id === own.uid ? { ...list, visible: false } : list)), { id: third.uid, name: 'Third notebook read-only tabs', color: '#fff', visible: true, accessLevel: 2 }],
      }) as any)
      online = false
      expect(await B.notes.useNoteStore.getState().saveNoteCopy(id, B.notes.getHeldNoteDraft(id)!, third.uid)).toEqual({ kind: 'failed', reason: 'offline' })
      await B.notes.settleNoteTextForCount()
      expect((await records()).map(({ held, body }) => [held, body])).toEqual([['base-changed', DRAFT_BODY]])
      // A, never told, fails a copy of the same text offline.
      expect(await A.notes.useNoteStore.getState().saveNoteCopy(id, A.notes.getHeldNoteDraft(id)!, own.uid)).toEqual({ kind: 'failed', reason: 'offline' })
      await A.notes.settleNoteTextForCount()
      online = true
      const held = (await records()).map(({ held, body }) => [held, body])
      await A.close()
      await B.close()

      const C = await openTab(account, shared, own, item)
      await C.notes.reopenHeldNoteText()
      server.readOnly.delete(shared.uid)
      const writesBefore = server.writes().length
      const sent = await editorOpens(C, id)

      expect({ held, sent, writes: server.writes().slice(writesBefore).length }).toEqual({ held: [['base-changed', DRAFT_BODY]], sent: false, writes: 0 })
    })

    it('a Save as a copy in another tab that fails offline, with nothing of it sent: this tab sends the text once write access is back', async () => {
      const setup = await bothTabsHoldReplayedText()
      const { own, id, A, B } = setup
      online = false
      expect(await B.notes.useNoteStore.getState().saveNoteCopy(id, B.notes.getHeldNoteDraft(id)!, own.uid)).toEqual({ kind: 'failed', reason: 'offline' })
      await B.notes.settleNoteTextForCount()
      online = true
      await tasks()
      expect({
        held: (await records()).map(({ held, body }) => [held, body]),
        mayHaveLanded: B.notes.noteCopyMayHaveLanded(id),
      }).toEqual({ held: [['retry-exhausted', DRAFT_BODY]], mayHaveLanded: false })
      writeAccessBack(setup.shared, A)

      expect(await editorSavesHeldText(setup, A)).toEqual(SENT)
    })

    it('a Save as a copy that fails offline in each tab, with nothing of either sent: the record keeps the text as read-only, and it saves after a reload once write access is back', async () => {
      const setup = await bothTabsHoldReplayedText()
      const { account, shared, own, item, id, A, B } = setup
      online = false
      expect(await B.notes.useNoteStore.getState().saveNoteCopy(id, B.notes.getHeldNoteDraft(id)!, own.uid)).toEqual({ kind: 'failed', reason: 'offline' })
      await B.notes.settleNoteTextForCount()
      await tasks()
      // Precondition: A was told of B's writes, so it no longer counts the record as holding its text.
      expect([...A.notes.noteIdsWithTextOnlyInPage()]).toEqual([id])
      expect(await A.notes.useNoteStore.getState().saveNoteCopy(id, A.notes.getHeldNoteDraft(id)!, own.uid)).toEqual({ kind: 'failed', reason: 'offline' })
      await A.notes.settleNoteTextForCount()
      online = true
      await tasks()
      const held = (await records()).map(({ held, body }) => [held, body])
      await A.close()
      await B.close()

      const C = await openTab(account, shared, own, item)
      writeAccessBack(shared, C)
      await C.notes.reopenHeldNoteText()
      const writesBefore = server.writes().length
      const sent = await editorOpens(C, id)

      expect({ held, sent, writes: server.writes().slice(writesBefore).map((request) => request.status), onServer: await serverText(account, shared, item.uid) })
        .toEqual({ held: [['retry-exhausted', DRAFT_BODY]], sent: true, writes: [200], onServer: DRAFT_BODY })
    })

    it('a Save as a copy that fails offline in each tab, while the banner\'s Discard here deletes the record: the text is never kept as text to save again', async () => {
      const setup = await bothTabsHoldReplayedText()
      const { own, id, A, B } = setup
      online = false
      expect(await B.notes.useNoteStore.getState().saveNoteCopy(id, B.notes.getHeldNoteDraft(id)!, own.uid)).toEqual({ kind: 'failed', reason: 'offline' })
      await B.notes.settleNoteTextForCount()
      await tasks()
      // Precondition: A was told of B's writes, so it no longer counts the record as holding its text.
      expect([...A.notes.noteIdsWithTextOnlyInPage()]).toEqual([id])
      const [shown] = await records()
      // The banner's Discard of the record as its row shows it, pressed here; its delete waits until A's copy writes the record.
      let deleteMayGo = () => {}
      const mayGo = new Promise<void>((resolve) => { deleteMayGo = resolve })
      const discarding = A.notes.discardHeldNoteRecord(id, shown!.id, async () => {
        await mayGo
        return casStub(shown!.id, shown!.rev!, 'delete', queueGuard())
      })
      const write = A.etebase.writeHeldNoteRecord
      const kept: unknown[][] = []
      vi.spyOn(A.etebase, 'writeHeldNoteRecord').mockImplementation(async (...args) => {
        deleteMayGo()
        await discarding
        const written = await write(...args)
        kept.push((await records()).map(({ held, body }) => [held, body]))
        return written
      })

      expect(await A.notes.useNoteStore.getState().saveNoteCopy(id, A.notes.getHeldNoteDraft(id)!, own.uid)).toEqual({ kind: 'failed', reason: 'offline' })
      await A.notes.settleNoteTextForCount()
      online = true
      await tasks()

      expect({ discarded: await discarding, kept }).toEqual({
        discarded: true,
        kept: [[['base-changed', DRAFT_BODY]]],
      })
    })

    it('the same text another tab stores again while the save reads the notebook, and a Discard here that does not go through: the save sends the text once that Discard ended', async () => {
      const setup = await bothTabsHoldReplayedText()
      const { shared, id, A, B, record } = setup
      writeAccessBack(shared, A)
      // The delete of the banner's Discard ends a moment after the save's first attempt stopped for B's write.
      let deleteMayEnd = () => {}
      const mayEnd = new Promise<void>((resolve) => { deleteMayEnd = resolve })
      const update = A.etebase.useEtebaseStore.getState().updateItem
      A.etebase.useEtebaseStore.setState({
        updateItem: async (...args: Parameters<typeof update>) => {
          const outcome = await update(...args)
          setTimeout(deleteMayEnd, 0)
          return outcome
        },
      } as any)
      let discarding: Promise<boolean> | undefined
      const trigger = duringNotebookRead(shared, async () => {
        await storeIn(B, id, DRAFT_BODY)
        // The banner's Discard here of the record as its row was read before B's write: its delete finds it moved on.
        discarding = A.notes.discardHeldNoteRecord(id, record.id, async () => {
          await mayEnd
          return casStub(record.id, record.rev!, 'delete', queueGuard())
        })
      })

      expect(await editorSavesHeldText(setup, A)).toEqual(SENT)

      expect({ trigger, discarded: await discarding }).toEqual({ trigger: ['during the notebook read'], discarded: false })
    })

    for (const told of ['told', 'never told'] as const) {
      // An accepted exception, as the docs say: the record does not tell this text from text another tab could not
      // confirm for another reason, which this tab must still send (the test after this one).
      it(`a copy that may have landed, held as not confirmed by another tab without that copy, ${told}: this tab sends the text once write access is back, so it is in the copy and in the note`, async () => {
        const setup = await bothTabsHoldReplayedText()
        const { account, own, id, A, B } = setup
        if (told === 'never told') holdMessages()
        // B's Save as a copy lands, but its answer is lost.
        let lose = true
        EtebaseRequest.default = async (url: string, options: any) => {
          const response = await server.handle(url, options)
          if (lose && String(options?.method).toLowerCase() === 'post' && url.includes(own.uid) && url.includes('item/transaction')) {
            lose = false
            throw new TypeError('Network request failed')
          }
          return response
        }
        expect(await B.notes.useNoteStore.getState().saveNoteCopy(id, B.notes.getHeldNoteDraft(id)!, own.uid)).toEqual({ kind: 'failed', reason: 'unconfirmed' })
        await B.notes.settleNoteTextForCount()
        // B hides that notebook and fails a copy to a third one offline: the record no longer carries the first copy.
        const third = await account.getCollectionManager().create('etebase.md.note', { name: 'Third notebook read-only tabs', mtime: 1 }, '')
        third.encryptedCollection.__markSaved()
        server.seed(third, [])
        B.etebase.useEtebaseStore.setState((state: any) => ({ collections: { ...state.collections, notes: [...state.collections.notes, third] } }) as any)
        B.notebooks.useNotebookStore.setState((state: any) => ({
          lists: [...state.lists.map((list: any) => (list.id === own.uid ? { ...list, visible: false } : list)), { id: third.uid, name: 'Third notebook read-only tabs', color: '#fff', visible: true, accessLevel: 2 }],
        }) as any)
        online = false
        expect(await B.notes.useNoteStore.getState().saveNoteCopy(id, B.notes.getHeldNoteDraft(id)!, third.uid)).toEqual({ kind: 'failed', reason: 'offline' })
        await B.notes.settleNoteTextForCount()
        online = true
        await tasks()
        const copiesInOwn = (await account.getCollectionManager().getItemManager(own).list()).data.filter((c: any) => !c.isDeleted).length
        expect({
          held: (await records()).map(({ held, body }) => [held, body]),
          copiesInOwn,
          mayHaveLanded: [B.notes.noteCopyMayHaveLanded(id), A.notes.noteCopyMayHaveLanded(id)],
          failed: A.notes.getHeldNoteDraft(id)?.failed,
        }).toEqual({ held: [['base-changed', DRAFT_BODY]], copiesInOwn: 1, mayHaveLanded: [true, false], failed: 'read-only' })
        writeAccessBack(setup.shared, A)

        expect(await editorSavesHeldText(setup, A)).toEqual(SENT)
        const copies = (await account.getCollectionManager().getItemManager(own).list()).data.filter((c: any) => !c.isDeleted)
        expect(await Promise.all(copies.map(async (c: any) => new TextDecoder().decode(await c.getContent())))).toEqual([DRAFT_BODY])
      })
    }

    for (const told of ['told', 'never told'] as const) {
      it(`the same text held again by another tab after a refusal without a reason, ${told}: this tab sends it once write access is back`, async () => {
        const setup = await bothTabsHoldReplayedText()
        const { shared, id, A, B, record } = setup
        if (told === 'never told') holdMessages()
        // B's editor holds the text it took in after a save refused without a reason, as page.tsx holds it
        // ('unproved'): the record holds the same text, now as not confirmed, with no copy.
        const inB = B.notes.getHeldNoteDraft(id)!
        B.notes.holdNoteDraft(id, { draft: inB.draft, base: inB.base, failed: 'unproved' })
        await B.notes.settleNoteTextForCount()
        await tasks()
        expect(await records()).toEqual([{ id: record.id, rev: record.rev! + 1, held: 'base-changed', body: DRAFT_BODY }])
        writeAccessBack(shared, A)

        expect(await editorSavesHeldText(setup, A)).toEqual(SENT)
      })
    }
  })

  describe('a Save as a copy that fails offline in one tab, and newer text typed in another', () => {
    type Held = Awaited<ReturnType<typeof bothTabsHoldReplayedText>>

    /** Tab A saves its held text as a copy while offline: the copy fails. */
    async function copyFailsOffline({ own, id, A }: Pick<Held, 'own' | 'id' | 'A'>) {
      online = false
      expect(await A.notes.useNoteStore.getState().saveNoteCopy(id, A.notes.getHeldNoteDraft(id)!, own.uid)).toEqual({ kind: 'failed', reason: 'offline' })
      await A.notes.settleNoteTextForCount()
      online = true
    }

    /** Tab B types on the held text: its save is refused as read-only, and its text goes into the record. */
    async function typeInB({ id, B }: Pick<Held, 'id' | 'B'>) {
      B.listNotebooks(0)
      await readOnlySave(B, id, { title: DRAFT_TITLE, content: B2_BODY }, B.notes.getHeldNoteDraft(id)!.base)
    }

    /** Write access is back, and A's editor saves first: B's newer text is the only one sent, and nothing is left over. */
    async function expectOnlyTheNewestSent({ account, shared, item, id, A, B }: Pick<Held, 'account' | 'shared' | 'item' | 'id' | 'A' | 'B'>) {
      const inRecord = (await records()).map((record) => record.body)
      // The failed copy holds nothing back: A's editor may send its text (page.tsx).
      expect(A.notes.noteCopyMayHaveLanded(id)).toBe(false)
      writeAccessBack(shared, A)
      const writesBefore = server.writes().length
      const heldInA = A.notes.getHeldNoteDraft(id)!
      const fromA = await editorSaves(A, id, heldInA.draft, heldInA.base)
      const sentByA = server.writes().length - writesBefore
      B.listNotebooks(2)
      const heldInB = B.notes.getHeldNoteDraft(id)!
      const fromB = await editorSaves(B, id, heldInB.draft, heldInB.base)
      await tasks()
      expect({
        fromA, sentByA, fromB, inRecord,
        writes: server.writes().slice(writesBefore).map((request) => request.status),
        onServer: await serverText(account, shared, item.uid),
        left: (await records()).map((record) => record.body),
      }).toEqual({
        fromA: { saved: false, told: ['not sent, checked: true'] }, sentByA: 0, fromB: { saved: true, told: [] }, inRecord: [B2_BODY],
        writes: [200], onServer: B2_BODY, left: [],
      })
    }

    for (const told of ['only after the copy failed', 'never'] as const) {
      it(`typed before the copy fails, with this tab told ${told}: only the newest text is sent`, async () => {
        const setup = await bothTabsHoldReplayedText()
        const waiting: (() => void)[] = []
        for (const channel of channels.open() as any[]) {
          if (channel.name !== HELD_RECORDS_CHANNEL) continue
          const deliver = channel.deliver.bind(channel)
          channel.deliver = (data: unknown) => { waiting.push(() => deliver(data)) }
        }
        await typeInB(setup)
        await tasks()
        expect(waiting.length).toBeGreaterThan(0)

        await copyFailsOffline(setup)
        if (told !== 'never') for (const deliver of waiting.splice(0)) deliver()
        await tasks()

        await expectOnlyTheNewestSent(setup)
      })
    }

    it('typed after the copy failed: only the newest text is sent', async () => {
      const setup = await bothTabsHoldReplayedText()
      await copyFailsOffline(setup)
      await tasks()

      await typeInB(setup)
      await tasks()

      await expectOnlyTheNewestSent(setup)
    })

    it('typed between the two record writes of the failing copy: only the newest text is sent', async () => {
      const setup = await bothTabsHoldReplayedText()
      const write = setup.A.etebase.writeHeldNoteRecord
      let writes = 0
      vi.spyOn(setup.A.etebase, 'writeHeldNoteRecord').mockImplementation(async (...args) => {
        writes += 1
        if (writes === 2) {
          await tasks()
          await typeInB(setup)
          await tasks()
        }
        return write(...args)
      })

      await copyFailsOffline(setup)
      await tasks()

      expect(writes).toBeGreaterThanOrEqual(2)
      await expectOnlyTheNewestSent(setup)
    })

    it('typed while the failing copy writes the record again, between that tab\'s read of it and its write: only the newest text is sent', async () => {
      const setup = await bothTabsHoldReplayedText()
      const { A, B } = setup
      let secondWriteMayGo = () => {}
      const secondMayGo = new Promise<void>((resolve) => { secondWriteMayGo = resolve })
      let secondWriteWaits = () => {}
      const secondWaits = new Promise<void>((resolve) => { secondWriteWaits = resolve })
      const write = A.etebase.writeHeldNoteRecord
      let writes = 0
      vi.spyOn(A.etebase, 'writeHeldNoteRecord').mockImplementation(async (...args) => {
        writes += 1
        if (writes === 2) {
          secondWriteWaits()
          await secondMayGo
        }
        return write(...args)
      })
      const copy = copyFailsOffline(setup)
      await secondWaits
      // B read the record at the copy's first write; the copy's second lands before B's own.
      const cas = B.queue.casStub
      const trigger: string[] = []
      let updates = 0
      vi.spyOn(B.queue, 'casStub').mockImplementation(async (...args: any[]) => {
        updates += 1
        if (updates === 2) {
          secondWriteMayGo()
          await copy
          trigger.push('the copy wrote the record again')
        }
        const done = await (cas as any)(...args)
        trigger.push(`B's update ${updates}: ${done}`)
        return done
      })
      await typeInB(setup)
      secondWriteMayGo()
      await copy
      await tasks()

      await expectOnlyTheNewestSent(setup)

      expect(trigger.slice(0, 3)).toEqual(['B\'s update 1: false', 'the copy wrote the record again', 'B\'s update 2: false'])
    })

    it('when the held text came from two offline edits, typed after the copy failed: only the newest text is sent', async () => {
      const setup = await twoTabsOnSharedNote()
      const { shared, id, A, B, base } = setup
      server.offline = true
      const first = { title: DRAFT_TITLE, content: 'PRIVATE FIRST OFFLINE EDIT' }
      const save = A.notes.useNoteStore.getState().updateNote
      expect(await save(id, first, { base })).toBe(true)
      expect(await save(id, { title: DRAFT_TITLE, content: DRAFT_BODY }, { base: { ...first, revision: null } })).toBe(true)
      server.offline = false
      server.readOnly.add(shared.uid)
      expect(await replayIn(A)).toEqual([{ success: false, error: expect.any(String) }])
      await vi.waitFor(() => expect(B.notes.getHeldNoteDraft(id)?.draft.content).toBe(DRAFT_BODY))
      await A.etebase._settleDeletedNotebookReconcileForTests()
      // Precondition: the record replay held also keeps the digest of the first edit.
      const [held] = await getAll(queueGuard())
      expect((await openRecordPayload(held, FINGERPRINT))?.prior).toHaveLength(1)

      await copyFailsOffline(setup)
      await tasks()
      await typeInB(setup)
      await tasks()

      await expectOnlyTheNewestSent(setup)
    })

    it('typed after this tab\'s save of the same text was refused again, with no copy: only the newest text is sent', async () => {
      const setup = await bothTabsHoldReplayedText()
      const { id, A } = setup
      const heldInA = A.notes.getHeldNoteDraft(id)!
      await readOnlySave(A, id, heldInA.draft, heldInA.base)
      await tasks()

      await typeInB(setup)
      await tasks()

      await expectOnlyTheNewestSent(setup)
    })
  })
})

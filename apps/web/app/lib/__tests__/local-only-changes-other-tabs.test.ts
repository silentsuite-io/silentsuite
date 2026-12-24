// The Log out count with note text in other tabs of the same browser. Each tab
// is its own copy of the real modules (note store, Etebase store, account epoch,
// offline queue, the count), sharing this browser's storage, fake-indexeddb, an
// in-memory BroadcastChannel and named Web Locks. All data is synthetic.
import 'fake-indexeddb/auto'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { installBroadcastChannels, installNamedLocks, type BroadcastChannels, type NamedLocks } from './web-locks-test-utils'

vi.setConfig({ testTimeout: 30_000 })

type NoteStore = typeof import('@/app/stores/use-note-store')
type Tab = Awaited<ReturnType<typeof openTab>>

/** How long a count waits for other tabs (OTHER_TABS_ANSWER_MS); written out so this file runs on main too. */
const ANSWER_MS = 1000
/** The limit on the whole count (COUNT_TIMEOUT_MS in local-only-changes.ts). */
const COUNT_MS = 5000
const PRIVATE = { title: 'PRIVATE TITLE OTHER TAB', content: 'PRIVATE BODY OTHER TAB' }

let accounts = 0
/** A fingerprint of its own per test: queue records of one test stay out of another's count. */
const newFingerprint = () => `synthetic-fingerprint-other-tabs-${++accounts}`

/** One tab: its own copy of every module, signed in to `fingerprint`. */
async function openTab(fingerprint: string) {
  vi.resetModules()
  const notes = await import('@/app/stores/use-note-store')
  const { useEtebaseStore } = await import('@/app/stores/use-etebase-store')
  const counts = await import('@/app/lib/local-only-changes')
  const queue = await import('@/app/lib/offline-queue')
  const epoch = await import('@/app/lib/account-epoch')
  useEtebaseStore.setState({ accountFingerprint: fingerprint } as any)
  return { notes, counts, queue, epoch, fingerprint }
}

/** An open editor of `id` in `notes` with typing not yet saved, as the Notes page registers it. */
function typeInEditor(notes: NoteStore, id: string, draft = PRIVATE) {
  const state = { clean: false, unreadable: false, saving: false }
  notes.registerNoteEditor(id, {
    periodGen: () => 0,
    isClean: () => state.clean,
    chainIdle: () => !state.saving,
    base: () => ({ title: '', content: '', revision: null }),
    flushAndWait: async () => {},
    draft: () => {
      if (state.unreadable) throw new Error('synthetic: the editor cannot be read')
      return draft
    },
  })
  notes.noteEditorStateChanged()
  return {
    /** The typing was saved: the editor is clean again. */
    saved() {
      state.clean = true
      notes.noteEditorStateChanged()
    },
    /** The typing was undone while its save still runs: clean, but the save would leave the server on the undone text. */
    undoneWhileSaving() {
      state.clean = true
      state.saving = true
      notes.noteEditorStateChanged()
    },
    /** The running save, and the save of the undo after it, ended. */
    saveEnded() {
      state.saving = false
      notes.noteEditorStateChanged()
    },
    /** Typing starts again after a save. */
    typedAgain() {
      state.clean = false
      notes.noteEditorStateChanged()
    },
    /** Reading the editor's text throws from now on. */
    unreadable() {
      state.unreadable = true
    },
  }
}

/** Lets microtasks and zero-delay tasks run: lock grants, presence updates, channel messages. */
async function tasks() {
  for (let i = 0; i < 10; i++) await new Promise((resolve) => setTimeout(resolve, 0))
}

/** Lets fake-indexeddb, which runs on setImmediate, finish what it can while setTimeout is faked. */
async function storageTurns() {
  for (let i = 0; i < 50; i++) await new Promise((resolve) => setImmediate(resolve))
}

/** Starts tab A's count; `result` stays 'pending' until it resolves. */
function startCount(tab: Tab) {
  const state: { result: unknown } = { result: 'pending' }
  const counting = tab.counts.readLocalOnlyChanges(tab.counts.captureSignOutAccount()).then((value) => {
    state.result = value === null ? null : { count: value.count, keys: [...value.keys].sort() }
  })
  return { state, counting }
}

const ids = (set: ReadonlySet<string>) => [...set].sort()

const LOCK_PREFIX = 'silentsuite-note-text-in-page/'
const CHANNEL_NAME = 'silentsuite-note-text-count'
const FORGED_TAB = 'f'.repeat(32)

/** A tab that holds a note-text lock and answers every request with `reply(requestId)`, as same-origin code could. */
async function forgedTab(reply: (requestId: string) => unknown) {
  await forgedTabSending((requestId) => [reply(requestId)])
}

/** As forgedTab, but each request gets every message of `replies(requestId)`, in order. */
async function forgedTabSending(replies: (requestId: string) => unknown[]) {
  void navigator.locks.request(`${LOCK_PREFIX}${FORGED_TAB}`, () => new Promise<void>(() => {}))
  const channel = new BroadcastChannel(CHANNEL_NAME)
  channel.onmessage = (event: MessageEvent) => {
    const data = event.data as { type?: unknown; requestId?: unknown }
    if (data.type !== 'request' || typeof data.requestId !== 'string') return
    for (const message of replies(data.requestId)) channel.postMessage(message)
  }
  await tasks()
}

describe('the Log out count with note text in other tabs', () => {
  let locks: NamedLocks
  let channels: BroadcastChannels

  beforeEach(() => {
    locks = installNamedLocks()
    channels = installBroadcastChannels()
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
    channels.restore()
    locks.restore()
  })

  it('counts another tab\'s unsaved typing in an open note', async () => {
    const fingerprint = newFingerprint()
    const a = await openTab(fingerprint)
    const b = await openTab(fingerprint)
    typeInEditor(b.notes, 'note-b')
    // The trigger: tab B's own count would include its typing; tab A has none.
    expect(ids(b.notes.noteIdsWithTextOnlyInPage())).toEqual(['note-b'])
    expect(ids(a.notes.noteIdsWithTextOnlyInPage())).toEqual([])
    await tasks()

    const changes = await a.counts.readLocalOnlyChanges(a.counts.captureSignOutAccount())

    expect(changes?.count).toBe(1)
    expect([...changes!.keys]).toEqual(['note:note-b'])
  })

  it('counts a note whose undo waits behind a running save, in another tab and in this one', async () => {
    const fingerprint = newFingerprint()
    const a = await openTab(fingerprint)
    const b = await openTab(fingerprint)
    const editor = typeInEditor(b.notes, 'note-b')
    editor.undoneWhileSaving()
    await tasks()

    for (const tab of [a, b]) {
      const changes = await tab.counts.readLocalOnlyChanges(tab.counts.captureSignOutAccount())
      expect([...changes!.keys]).toEqual(['note:note-b'])
    }

    editor.saveEnded()
    await tasks()
    expect(locks.held()).toHaveLength(0)
    expect((await a.counts.readLocalOnlyChanges(a.counts.captureSignOutAccount()))?.count).toBe(0)
  })

  it('counts a note once when two tabs have its text, and not at all when this account queued it', async () => {
    const fingerprint = newFingerprint()
    const a = await openTab(fingerprint)
    const b = await openTab(fingerprint)
    const c = await openTab(fingerprint)
    const recordId = await a.queue.enqueue(
      { type: 'delete', collectionType: 'notes', collectionUid: 'notebook-other-tabs', itemUid: 'note-1' },
      { accountEpoch: a.epoch.getAccountEpoch(), accountFingerprint: fingerprint },
    )
    for (const tab of [b, c]) {
      typeInEditor(tab.notes, 'note-1')
      typeInEditor(tab.notes, 'note-2')
      expect(ids(tab.notes.noteIdsWithTextOnlyInPage())).toEqual(['note-1', 'note-2'])
    }
    await tasks()
    expect(locks.held()).toHaveLength(2)

    const changes = await a.counts.readLocalOnlyChanges(a.counts.captureSignOutAccount())

    expect([...changes!.keys].sort()).toEqual(['note:note-2', `record:${recordId}`])
    expect(changes?.count).toBe(2)
  })

  it('counts note text another tab saves to the queue while the count runs', async () => {
    const fingerprint = newFingerprint()
    const a = await openTab(fingerprint)
    const b = await openTab(fingerprint)
    const editor = typeInEditor(b.notes, 'note-b')
    await tasks()
    expect(locks.held()).toHaveLength(1)
    // Tab B's offline save lands as tab A asks: the typing goes into the queue,
    // the editor turns clean, and only then does tab B answer, with no notes.
    const [answering] = channels.open()
    expect(channels.open()).toHaveLength(1)
    const answer = answering!.onmessage!
    let recordId: string | undefined
    answering!.onmessage = (event: MessageEvent) => {
      void (async () => {
        await storageTurns()
        recordId = await b.queue.enqueue(
          { type: 'update', collectionType: 'notes', collectionUid: 'notebook-other-tabs', itemUid: 'note-b' },
          { accountEpoch: b.epoch.getAccountEpoch(), accountFingerprint: fingerprint },
        )
        editor.saved()
        expect(ids(b.notes.noteIdsWithTextOnlyInPage())).toEqual([])
        answer.call(answering!, event)
      })()
    }

    const changes = await a.counts.readLocalOnlyChanges(a.counts.captureSignOutAccount())

    expect(recordId).toBeDefined()
    expect([...changes!.keys]).toEqual([`record:${recordId}`])
  })

  it('waits for every tab that holds its lock and counts the notes of each', async () => {
    const fingerprint = newFingerprint()
    const a = await openTab(fingerprint)
    const b = await openTab(fingerprint)
    const c = await openTab(fingerprint)
    typeInEditor(b.notes, 'note-b')
    typeInEditor(c.notes, 'note-c')
    await tasks()
    expect(locks.held()).toHaveLength(2)
    expect(channels.open()).toHaveLength(2)
    // One of the two tabs answers later than the other.
    const [, late] = channels.open()
    const answer = late!.onmessage!
    late!.onmessage = (event: MessageEvent) => {
      void (async () => {
        await tasks()
        answer.call(late!, event)
      })()
    }

    const changes = await a.counts.readLocalOnlyChanges(a.counts.captureSignOutAccount())

    expect([...changes!.keys].sort()).toEqual(['note:note-b', 'note:note-c'])
  })

  it('ends the wait as soon as every tab that holds its lock has answered', async () => {
    const fingerprint = newFingerprint()
    const a = await openTab(fingerprint)
    const b = await openTab(fingerprint)
    typeInEditor(b.notes, 'note-b')
    await tasks()
    expect(locks.held()).toHaveLength(1)
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })

    const { state, counting } = startCount(a)
    // Both asks and the queue read between them, in a fifth of one answer wait.
    for (let i = 0; i < 20; i++) {
      await storageTurns()
      await vi.advanceTimersByTimeAsync(10)
    }

    expect(state.result).toEqual({ count: 1, keys: ['note:note-b'] })
    await counting
  })

  it('fails the count when a tab that holds its lock does not answer within a second, well inside the count limit', async () => {
    const fingerprint = newFingerprint()
    const a = await openTab(fingerprint)
    const b = await openTab(fingerprint)
    typeInEditor(b.notes, 'note-b')
    expect(ids(b.notes.noteIdsWithTextOnlyInPage())).toEqual(['note-b'])
    await tasks()
    expect(locks.held()).toHaveLength(1)
    // Tab B is frozen: it keeps its lock and gets no messages.
    channels.silenceOpen()
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })

    const { state, counting } = startCount(a)
    await storageTurns()
    await vi.advanceTimersByTimeAsync(ANSWER_MS - 1)
    await storageTurns()
    expect(state.result).toBe('pending')
    await vi.advanceTimersByTimeAsync(1)
    await storageTurns()

    expect(state.result).toBeNull()
    await counting
  })

  it('does not wait for a tab whose text was saved, which let go of its lock', async () => {
    const fingerprint = newFingerprint()
    const a = await openTab(fingerprint)
    const b = await openTab(fingerprint)
    const editor = typeInEditor(b.notes, 'note-b')
    await tasks()
    expect(locks.held()).toHaveLength(1)
    editor.saved()
    expect(ids(b.notes.noteIdsWithTextOnlyInPage())).toEqual([])
    await tasks()
    expect(locks.held()).toEqual([])
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })

    const { state, counting } = startCount(a)
    await storageTurns()

    expect(state.result).toEqual({ count: 0, keys: [] })
    await counting
  })

  it('does not fail for a tab that closed without answering: its lock is gone when the wait ends', async () => {
    const fingerprint = newFingerprint()
    const a = await openTab(fingerprint)
    const b = await openTab(fingerprint)
    typeInEditor(b.notes, 'note-b')
    await tasks()
    const [lockName] = locks.held()
    expect(lockName).toBeDefined()
    channels.silenceOpen()
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })

    const { state, counting } = startCount(a)
    await storageTurns()
    // Tab B closes while tab A waits: the browser lets go of its lock.
    locks.drop(lockName!)
    expect(locks.held()).toEqual([])
    await vi.advanceTimersByTimeAsync(ANSWER_MS)
    await storageTurns()

    expect(state.result).toEqual({ count: 0, keys: [] })
    await counting
  })

  it('without Web Locks, counts this tab\'s note text as before and waits for nothing', async () => {
    locks.restore()
    const fingerprint = newFingerprint()
    const a = await openTab(fingerprint)
    const b = await openTab(fingerprint)
    typeInEditor(a.notes, 'note-a')
    typeInEditor(b.notes, 'note-b')
    expect(ids(b.notes.noteIdsWithTextOnlyInPage())).toEqual(['note-b'])
    await tasks()
    expect(channels.open()).toEqual([])
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })

    const { state, counting } = startCount(a)
    await storageTurns()

    expect(state.result).toEqual({ count: 1, keys: ['note:note-a'] })
    await counting
  })

  it('with a lock manager that cannot list locks, counts this tab\'s note text as before and waits for nothing', async () => {
    locks.restore()
    locks = installNamedLocks({ withQuery: false })
    const fingerprint = newFingerprint()
    const a = await openTab(fingerprint)
    const b = await openTab(fingerprint)
    typeInEditor(a.notes, 'note-a')
    typeInEditor(b.notes, 'note-b')
    await tasks()
    // Both tabs hold their locks; this browser cannot list them.
    expect(locks.held()).toHaveLength(2)
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })

    const { state, counting } = startCount(a)
    await storageTurns()

    expect(state.result).toEqual({ count: 1, keys: ['note:note-a'] })
    await counting
  })

  it('fails the count when another tab holds its lock and there is no BroadcastChannel to ask it', async () => {
    const fingerprint = newFingerprint()
    const a = await openTab(fingerprint)
    const b = await openTab(fingerprint)
    typeInEditor(b.notes, 'note-b')
    await tasks()
    expect(locks.held()).toHaveLength(1)
    vi.stubGlobal('BroadcastChannel', undefined)

    const changes = await a.counts.readLocalOnlyChanges(a.counts.captureSignOutAccount())

    expect(changes).toBeNull()
  })

  it('fails the count when another tab cannot read which notes have text only in its page', async () => {
    const fingerprint = newFingerprint()
    const a = await openTab(fingerprint)
    const b = await openTab(fingerprint)
    const editor = typeInEditor(b.notes, 'note-b')
    await tasks()
    expect(locks.held()).toHaveLength(1)
    // From now on reading tab B's typing throws.
    editor.unreadable()
    expect(() => b.notes.noteIdsWithTextOnlyInPage()).toThrow()
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })

    const { state, counting } = startCount(a)
    await storageTurns()
    await vi.advanceTimersByTimeAsync(ANSWER_MS - 1)
    await storageTurns()

    // Tab B's answer ends the count: it does not wait for the timeout.
    expect(state.result).toBeNull()
    await counting
  })

  it('takes the lock again when the text comes back while the lock is being let go', async () => {
    const fingerprint = newFingerprint()
    const a = await openTab(fingerprint)
    const b = await openTab(fingerprint)
    const editor = typeInEditor(b.notes, 'note-b')
    await tasks()
    expect(locks.held()).toHaveLength(1)
    editor.saved()
    // The presence update runs and starts letting go; then typing starts again.
    await Promise.resolve()
    // Still held: the release has started and not ended.
    expect(locks.held()).toHaveLength(1)
    expect(locks.released()).toEqual([])
    editor.typedAgain()
    await tasks()

    expect(locks.held()).toHaveLength(1)
    // The lock was let go once and taken again.
    expect(locks.released()).toHaveLength(1)
    const changes = await a.counts.readLocalOnlyChanges(a.counts.captureSignOutAccount())
    expect([...changes!.keys]).toEqual(['note:note-b'])
  })

  it('lets go at once of a lock granted after the text was saved', async () => {
    const fingerprint = newFingerprint()
    await openTab(fingerprint)
    const b = await openTab(fingerprint)
    const editor = typeInEditor(b.notes, 'note-b')
    // The presence update asks for the lock, which is granted after the request.
    await Promise.resolve()
    expect(locks.pending()).toHaveLength(1)
    expect(locks.held()).toEqual([])
    editor.saved()
    await tasks()

    expect(locks.held()).toEqual([])
    // Granted, then let go of at once.
    expect(locks.released()).toHaveLength(1)
  })

  it.each([
    ['says it cannot read its notes', { unknown: true }],
    ['sends note IDs that are not a list', { noteIds: 'note-x' }],
    ['sends note IDs that are not text', { noteIds: [7] }],
  ])('fails the count when a tab that holds its lock %s', async (_case, payload) => {
    const a = await openTab(newFingerprint())
    await forgedTab((requestId) => ({ type: 'answer', requestId, tabId: FORGED_TAB, ...payload }))
    expect(locks.held()).toEqual([`${LOCK_PREFIX}${FORGED_TAB}`])
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })

    const { state, counting } = startCount(a)
    await storageTurns()
    await vi.advanceTimersByTimeAsync(ANSWER_MS - 1)
    await storageTurns()

    // The answer ends the count: it does not wait for the timeout.
    expect(state.result).toBeNull()
    await counting
  })

  it('fails the count when the only answer of a tab that holds its lock is to another request', async () => {
    const a = await openTab(newFingerprint())
    await forgedTab((requestId) => ({ type: 'answer', requestId: `not-${requestId}`, tabId: FORGED_TAB, noteIds: [] }))
    expect(locks.held()).toEqual([`${LOCK_PREFIX}${FORGED_TAB}`])

    const changes = await a.counts.readLocalOnlyChanges(a.counts.captureSignOutAccount())

    expect(changes).toBeNull()
    expect(channels.posted.filter((message) => (message.data as { type?: string }).type === 'answer')).toHaveLength(1)
  })

  it.each([
    ['names no tab', {}],
    ['names its tab with a number', { tabId: 7 }],
  ])('takes nothing from an answer that %s: the tab that holds its lock must answer, and only its notes count', async (_case, payload) => {
    const a = await openTab(newFingerprint())
    let ownAnswer = false
    // Every request first gets an answer without a tab ID as text; the tab's own follows once ownAnswer is set.
    await forgedTabSending((requestId) => [
      { type: 'answer', requestId, ...payload, noteIds: ['note-stray'] },
      ...(ownAnswer ? [{ type: 'answer', requestId, tabId: FORGED_TAB, noteIds: ['note-x'] }] : []),
    ])
    expect(locks.held()).toEqual([`${LOCK_PREFIX}${FORGED_TAB}`])

    // Only that answer came: the tab that holds its lock has not answered.
    expect(await a.counts.readLocalOnlyChanges(a.counts.captureSignOutAccount())).toBeNull()

    ownAnswer = true
    const changes = await a.counts.readLocalOnlyChanges(a.counts.captureSignOutAccount())

    expect(changes?.count).toBe(1)
    expect([...changes!.keys]).toEqual(['note:note-x'])
    // The trigger: the answer without a tab ID came first, to the same request as the tab's own.
    const answers = channels.posted.map((message) => message.data as { type?: string; requestId?: string; noteIds?: unknown }).filter((data) => data.type === 'answer')
    const [stray, own] = answers.slice(-2)
    expect([stray?.noteIds, own?.noteIds]).toEqual([['note-stray'], ['note-x']])
    expect(stray?.requestId).toBe(own?.requestId)
  })

  it('fails the count at the count limit when listing the locks never ends', async () => {
    const fingerprint = newFingerprint()
    const a = await openTab(fingerprint)
    const b = await openTab(fingerprint)
    typeInEditor(b.notes, 'note-b')
    await tasks()
    expect(locks.held()).toHaveLength(1)
    ;(navigator.locks as unknown as { query: () => Promise<unknown> }).query = () => new Promise(() => {})
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })

    const { state, counting } = startCount(a)
    await storageTurns()
    await vi.advanceTimersByTimeAsync(COUNT_MS - 1)
    await storageTurns()
    expect(state.result).toBe('pending')
    await vi.advanceTimersByTimeAsync(1)
    await storageTurns()

    expect(state.result).toBeNull()
    await counting
  })

  it('counts note text this page saves to the queue while the queue is read', async () => {
    const fingerprint = newFingerprint()
    const a = await openTab(fingerprint)
    const editor = typeInEditor(a.notes, 'note-a')
    // Another tab that holds its lock, has no such notes, and answers the second ask only once tab A's save is done.
    void navigator.locks.request(`${LOCK_PREFIX}${FORGED_TAB}`, () => new Promise<void>(() => {}))
    const other = new BroadcastChannel(CHANNEL_NAME)
    let saving: Promise<string> | undefined
    let requests = 0
    other.onmessage = (event: MessageEvent) => {
      const data = event.data as { type?: unknown; requestId?: unknown }
      if (data.type !== 'request') return
      const second = ++requests === 2
      void (async () => {
        if (second) await saving
        other.postMessage({ type: 'answer', requestId: data.requestId, tabId: FORGED_TAB, noteIds: [] })
      })()
    }
    await tasks()
    expect(locks.held()).toHaveLength(2)
    // Tab A's offline save starts as its count reads the queue: the record lands after that read,
    // and the editor turns clean before this page is read again.
    const transaction = IDBDatabase.prototype.transaction
    vi.spyOn(IDBDatabase.prototype, 'transaction').mockImplementation(function (this: IDBDatabase, ...args: Parameters<IDBDatabase['transaction']>) {
      if (saving === undefined && [args[0]].flat().includes('mutations')) {
        saving = (async () => {
          const recordId = await a.queue.enqueue(
            { type: 'update', collectionType: 'notes', collectionUid: 'notebook-other-tabs', itemUid: 'note-a' },
            { accountEpoch: a.epoch.getAccountEpoch(), accountFingerprint: fingerprint },
          )
          editor.saved()
          return recordId
        })()
      }
      return transaction.apply(this, args)
    })

    const changes = await a.counts.readLocalOnlyChanges(a.counts.captureSignOutAccount())

    expect(requests).toBe(2)
    expect(await saving).toEqual(expect.any(String))
    // The queue read did not see the record, and the page had let go of the text before it was read again.
    expect(ids(a.notes.noteIdsWithTextOnlyInPage())).toEqual([])
    expect([...changes!.keys]).toEqual(['note:note-a'])
  })

  it('counts note text another tab saves to the queue while the queue is read', async () => {
    const fingerprint = newFingerprint()
    const a = await openTab(fingerprint)
    const b = await openTab(fingerprint)
    const editor = typeInEditor(b.notes, 'note-b')
    await tasks()
    expect(locks.held()).toHaveLength(1)
    expect(channels.open()).toHaveLength(1)
    // Tab B answers the first ask at once, and a second ask only once its save is done.
    const [answering] = channels.open()
    const answer = answering!.onmessage!
    let saving: Promise<string> | undefined
    let requests = 0
    answering!.onmessage = (event: MessageEvent) => {
      const second = (event.data as { type?: unknown }).type === 'request' && ++requests === 2
      void (async () => {
        if (second) await saving
        answer.call(answering!, event)
      })()
    }
    // Tab B's offline save starts as tab A's count reads the queue: the record lands after that read.
    const transaction = IDBDatabase.prototype.transaction
    vi.spyOn(IDBDatabase.prototype, 'transaction').mockImplementation(function (this: IDBDatabase, ...args: Parameters<IDBDatabase['transaction']>) {
      if (saving === undefined && [args[0]].flat().includes('mutations')) {
        saving = (async () => {
          const recordId = await b.queue.enqueue(
            { type: 'update', collectionType: 'notes', collectionUid: 'notebook-other-tabs', itemUid: 'note-b' },
            { accountEpoch: b.epoch.getAccountEpoch(), accountFingerprint: fingerprint },
          )
          editor.saved()
          return recordId
        })()
      }
      return transaction.apply(this, args)
    })

    const changes = await a.counts.readLocalOnlyChanges(a.counts.captureSignOutAccount())

    expect(await saving).toEqual(expect.any(String))
    expect(ids(b.notes.noteIdsWithTextOnlyInPage())).toEqual([])
    // Only the first ask saw the text: the queue read missed the record, and tab B had none left after it.
    expect([...changes!.keys]).toEqual(['note:note-b'])
  })

  it('counts note text this page gets while the queue is read', async () => {
    const a = await openTab(newFingerprint())
    const editor = typeInEditor(a.notes, 'note-a')
    editor.saved()
    await tasks()
    // Its own precondition: nothing is only in this page when the count starts.
    expect(ids(a.notes.noteIdsWithTextOnlyInPage())).toEqual([])
    // The text comes back into this page as the queue read opens its transaction.
    const transaction = IDBDatabase.prototype.transaction
    let reads = 0
    vi.spyOn(IDBDatabase.prototype, 'transaction').mockImplementation(function (this: IDBDatabase, ...args: Parameters<IDBDatabase['transaction']>) {
      if (reads++ === 0) editor.typedAgain()
      return transaction.apply(this, args)
    })

    const changes = await a.counts.readLocalOnlyChanges(a.counts.captureSignOutAccount())

    expect(reads).toBeGreaterThan(0)
    expect([...changes!.keys]).toEqual(['note:note-a'])
  })

  it('counts note text another tab gets while the queue is read', async () => {
    const fingerprint = newFingerprint()
    const a = await openTab(fingerprint)
    const b = await openTab(fingerprint)
    const editor = typeInEditor(b.notes, 'note-b')
    editor.saved()
    await tasks()
    // Its own precondition: no tab has text only in its page, and no lock is held or asked for.
    expect(ids(b.notes.noteIdsWithTextOnlyInPage())).toEqual([])
    expect(locks.held()).toEqual([])
    expect(locks.pending()).toEqual([])
    // The text comes back into tab B's page as tab A's queue read opens its transaction.
    const transaction = IDBDatabase.prototype.transaction
    let atFlip: { posted: number; held: string[] } | null = null
    vi.spyOn(IDBDatabase.prototype, 'transaction').mockImplementation(function (this: IDBDatabase, ...args: Parameters<IDBDatabase['transaction']>) {
      if (atFlip === null) {
        atFlip = { posted: channels.posted.length, held: locks.held() }
        editor.typedAgain()
      }
      return transaction.apply(this, args)
    })

    const changes = await a.counts.readLocalOnlyChanges(a.counts.captureSignOutAccount())

    // The text came back after the first ask, which found no tab to ask.
    expect(atFlip).toEqual({ posted: 0, held: [] })
    expect([...changes!.keys]).toEqual(['note:note-b'])
  })

  it('fails the count when a tab that takes its lock while the queue is read does not answer', async () => {
    const fingerprint = newFingerprint()
    const a = await openTab(fingerprint)
    const b = await openTab(fingerprint)
    const editor = typeInEditor(b.notes, 'note-b')
    editor.saved()
    await tasks()
    expect(locks.held()).toEqual([])
    // Tab B gets text back as tab A's queue read starts, then is frozen: it takes its lock, opens its
    // channel (its first lock in this test) and gets no messages.
    const transaction = IDBDatabase.prototype.transaction
    let flipped = false
    vi.spyOn(IDBDatabase.prototype, 'transaction').mockImplementation(function (this: IDBDatabase, ...args: Parameters<IDBDatabase['transaction']>) {
      if (!flipped) {
        flipped = true
        editor.typedAgain()
        // After tab B's presence update, which opens its channel.
        queueMicrotask(() => channels.silenceOpen())
      }
      return transaction.apply(this, args)
    })

    const changes = await a.counts.readLocalOnlyChanges(a.counts.captureSignOutAccount())

    expect(flipped).toBe(true)
    expect(locks.held()).toHaveLength(1)
    expect(channels.posted.filter((message) => (message.data as { type?: string }).type === 'answer')).toEqual([])
    expect(changes).toBeNull()
  })

  it('fails the count when the locks cannot be listed', async () => {
    const fingerprint = newFingerprint()
    const a = await openTab(fingerprint)
    const b = await openTab(fingerprint)
    typeInEditor(b.notes, 'note-b')
    await tasks()
    expect(locks.held()).toHaveLength(1)
    ;(navigator.locks as unknown as { query: () => Promise<unknown> }).query = () => Promise.reject(new Error('synthetic: no list'))

    const changes = await a.counts.readLocalOnlyChanges(a.counts.captureSignOutAccount())

    expect(changes).toBeNull()
  })

  it('names locks and sends messages with random IDs and note IDs only: no text, title or account, nothing stored', async () => {
    const fingerprint = newFingerprint()
    const a = await openTab(fingerprint)
    const b = await openTab(fingerprint)
    const stored = () => ({
      local: Object.keys(localStorage).sort(),
      session: Object.keys(sessionStorage).sort(),
    })
    const before = stored()
    typeInEditor(b.notes, 'note-b')
    await tasks()
    const lockNames = locks.held()

    const changes = await a.counts.readLocalOnlyChanges(a.counts.captureSignOutAccount())
    expect([...changes!.keys]).toEqual(['note:note-b'])

    expect(lockNames).toEqual([expect.stringMatching(/^silentsuite-note-text-in-page\/[0-9a-f]{32}$/)])
    const messages = channels.posted.map((message) => message.data as Record<string, unknown>)
    // Asked before the queue read and again after it: a request and an answer each time.
    expect(messages).toHaveLength(4)
    expect(channels.posted.every((message) => message.name === 'silentsuite-note-text-count')).toBe(true)
    for (const [request, answer] of [[messages[0], messages[1]], [messages[2], messages[3]]]) {
      expect(Object.keys(request!).sort()).toEqual(['requestId', 'type'])
      expect(request).toEqual({ type: 'request', requestId: expect.stringMatching(/^[0-9a-f]{32}$/) })
      expect(Object.keys(answer!).sort()).toEqual(['noteIds', 'requestId', 'tabId', 'type'])
      expect(answer).toEqual({ type: 'answer', requestId: request!.requestId, tabId: lockNames[0]!.split('/')[1], noteIds: ['note-b'] })
    }
    expect(messages[0]!.requestId).not.toBe(messages[2]!.requestId)
    const sent = JSON.stringify({ lockNames, messages })
    for (const secret of [PRIVATE.title, PRIVATE.content, fingerprint, 'PRIVATE']) expect(sent).not.toContain(secret)
    expect(stored()).toEqual(before)
  })
})

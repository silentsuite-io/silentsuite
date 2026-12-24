// @vitest-environment node
import 'fake-indexeddb/auto'
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import { _resetForTests as resetOfflineQueue, getAll, insertIfNoOutstanding } from '@/app/lib/offline-queue'
import { getAccountEpoch } from '@/app/lib/account-epoch'
import {
  _resetForTests as resetDataCache,
  ensureEncryptedEnvelope,
  ensureFingerprint,
  openQueuePayload,
  sealQueuePayload,
} from '@/app/lib/data-cache'

const toastMock = vi.hoisted(() => ({ showErrorToast: vi.fn() }))
vi.mock('@/app/stores/use-toast-store', () => toastMock)
vi.mock('@/app/stores/use-label-suggestions-store', () => ({
  useLabelSuggestionsStore: { getState: () => ({ recordUsage: vi.fn() }) },
}))

import { useEtebaseStore } from '../use-etebase-store'
import {
  getHeldNoteDraft,
  holdNoteDraft,
  reopenHeldNoteText,
  resetNoteLifecycle,
  settleNoteTextForCount,
  useNoteStore,
} from '../use-note-store'
import { useNotebookStore } from '../use-notebook-store'
import { useAuthStore } from '../use-auth-store'
import {
  EtebaseRequest,
  FINGERPRINT,
  ReferenceServer,
  deleteDatabase,
  installNoteAccount,
  makeSavedNote,
  queueGuard,
} from './web744-sdk-fixture'

vi.setConfig({ testTimeout: 20_000 })

/**
 * Save as a copy writes the held text and the prepared copy into the note's sealed record before it uploads
 * the copy (#1113 D1), so a lost response and a reload re-send that same copy. When that record write fails,
 * the copy goes out only while no record of the text stays on this device without it. Synthetic data only.
 */

const BASE_TITLE = 'Base title copy record'
const BASE_BODY = 'BASE BODY R0 copy record'
const DRAFT_TITLE = 'PRIVATE TITLE copy record'
const DRAFT_BODY = 'PRIVATE BODY copy record'
const OTHER_TITLE = 'OTHER TAB TITLE copy record'
const OTHER_BODY = 'OTHER TAB BODY copy record'

type Write = { carriesCopy: boolean; ended: 'running' | 'resolved' | 'rejected'; result?: unknown }
type WriteArgs = Parameters<typeof import('../use-etebase-store').writeHeldNoteRecord>
type Override = (run: () => ReturnType<typeof import('../use-etebase-store').writeHeldNoteRecord>) => Promise<unknown>

const quota = () => new DOMException('Quota copy record', 'QuotaExceededError')

describe('Save as a copy when the record write that carries the copy fails', () => {
  const originalRequest = EtebaseRequest.default
  let server: ReferenceServer

  beforeEach(async () => {
    await resetOfflineQueue()
    await resetDataCache()
    await deleteDatabase('silentsuite-offline-queue')
    await deleteDatabase('silentsuite-data-cache')
    resetNoteLifecycle()
    server = new ReferenceServer()
    EtebaseRequest.default = (url: string, options: unknown) => server.handle(url, options)
    useAuthStore.setState({ canWrite: () => true } as any)
    const onLine = Object.getOwnPropertyDescriptor(globalThis.navigator, 'onLine')
    Object.defineProperty(globalThis.navigator, 'onLine', { configurable: true, get: () => true })
    onTestFinished(() => {
      if (onLine) Object.defineProperty(globalThis.navigator, 'onLine', onLine)
      else delete (globalThis.navigator as any).onLine
    })
  })

  afterEach(async () => {
    await settleNoteTextForCount()
    vi.restoreAllMocks()
    EtebaseRequest.default = originalRequest
    resetNoteLifecycle()
    useEtebaseStore.setState(useEtebaseStore.getInitialState(), true)
    useNoteStore.setState({ notes: [] })
  })

  async function savedNote() {
    const { account, collection, item } = await makeSavedNote(BASE_TITLE, BASE_BODY)
    server.seed(collection, [item])
    installNoteAccount(account, collection, item)
    useNotebookStore.setState({ lists: [{ id: collection.uid, name: 'Notebook copy record', color: '#fff', visible: true, accessLevel: 2 }] } as any)
    const at = new Date(1000)
    useNoteStore.setState({
      notes: [{ id: item.uid, uid: item.uid, title: BASE_TITLE, content: BASE_BODY, notebookId: collection.uid, created_at: at, updated_at: at, revision: item.etag }],
    } as any)
    const base = { title: BASE_TITLE, content: BASE_BODY, revision: item.etag as string }
    return { account, collection, item, base }
  }

  /**
   * Watches the note's record writes, in the order made, replacing the ones `overrides` names by index,
   * and the state of the first write when the copy is stored (runNoteCopy reads the page's belief there).
   * With `holdFirstUntilCopyStored`, the first write ends only after the copy is stored, whatever the timing.
   */
  async function watchRecordWrites(overrides: Record<number, Override> = {}, options: { holdFirstUntilCopyStored?: boolean } = {}) {
    const etebase = await import('../use-etebase-store')
    const realWrite = etebase.writeHeldNoteRecord
    const realStoreCopy = etebase.storeNoteCopyItem
    const writes: Write[] = []
    const state: { firstWhenCopyStored?: Write['ended'] } = {}
    let markCopyStored!: () => void
    const copyStored = new Promise<void>((resolve) => { markCopyStored = resolve })
    vi.spyOn(etebase, 'writeHeldNoteRecord').mockImplementation(async (...args: WriteArgs) => {
      const entry: Write = { carriesCopy: args[4] !== undefined, ended: 'running' }
      const index = writes.push(entry) - 1
      try {
        const run = () => realWrite(...args)
        const override = overrides[index]
        const result = override ? await override(run) : await run()
        if (index === 0 && options.holdFirstUntilCopyStored) await copyStored
        entry.ended = 'resolved'
        entry.result = result
        return result as Awaited<ReturnType<typeof realWrite>>
      } catch (err) {
        entry.ended = 'rejected'
        throw err
      }
    })
    vi.spyOn(etebase, 'storeNoteCopyItem').mockImplementation((...args) => {
      state.firstWhenCopyStored = writes[0]?.ended
      markCopyStored()
      return realStoreCopy(...args)
    })
    return { writes, state }
  }

  /** Counts item uploads to the notebook. */
  function countItemPosts(collection: any) {
    const posts = { count: 0 }
    EtebaseRequest.default = async (url: string, options: any) => {
      if (String(options?.method ?? 'get').toLowerCase() === 'post' && url.includes(`/collection/${collection.uid}/item/`)) posts.count += 1
      return server.handle(url, options)
    }
    return posts
  }

  async function liveTexts(account: any, collection: any): Promise<string[]> {
    const response = await account.getCollectionManager().getItemManager(collection).list()
    const live = response.data.filter((candidate: any) => !candidate.isDeleted)
    return Promise.all(live.map(async (candidate: any) => new TextDecoder().decode(await candidate.getContent())))
  }

  async function heldRecords(itemUid: string) {
    return (await getAll(queueGuard())).filter((record) => record.itemUid === itemUid)
  }

  async function saveCopy(itemUid: string, base: { title: string; content: string; revision: string }) {
    const result = await useNoteStore.getState().saveNoteCopy(itemUid, {
      draft: { title: DRAFT_TITLE, content: DRAFT_BODY },
      base,
      failed: 'changed',
    })
    await settleNoteTextForCount()
    return result
  }

  /** The refused copy: nothing uploaded, the server's note unchanged, the text still held as an unconfirmed copy. */
  async function expectRefusedAsUnconfirmed(result: unknown, posts: { count: number }, account: any, collection: any, itemUid: string) {
    expect(result).toEqual({ kind: 'failed', reason: 'unconfirmed' })
    expect(posts.count).toBe(0)
    expect(await liveTexts(account, collection)).toEqual([BASE_BODY])
    const held = getHeldNoteDraft(itemUid)
    expect(held?.draft).toEqual({ title: DRAFT_TITLE, content: DRAFT_BODY })
    expect(held?.copy).toBe('unconfirmed')
    // The record that holds the text stays, so a reload reopens it.
    expect(await heldRecords(itemUid)).toHaveLength(1)
  }

  /** The copy went out: one upload, and the notebook holds the note and its copy. */
  async function expectCopied(result: unknown, posts: { count: number }, account: any, collection: any) {
    expect(result).toMatchObject({ kind: 'copied', notebookId: collection.uid })
    expect(posts.count).toBe(1)
    expect((await liveTexts(account, collection)).sort()).toEqual([BASE_BODY, DRAFT_BODY].sort())
  }

  it('AC1: sends no copy when the copy-carrying write hits a full disk and the text had no record yet', async () => {
    const { account, collection, item, base } = await savedNote()
    const onDisk: number[] = []
    const { writes, state } = await watchRecordWrites({
      1: async () => {
        onDisk.push((await heldRecords(item.uid)).length)
        throw quota()
      },
    }, { holdFirstUntilCopyStored: true })
    const posts = countItemPosts(collection)
    expect(await heldRecords(item.uid)).toEqual([])

    const result = await saveCopy(item.uid, base)

    // Preconditions: the first write had no copy and was still running when the copy was stored; it made the
    // record. The second carried the copy and was rejected.
    expect(writes.slice(0, 2).map((write) => [write.carriesCopy, write.ended])).toEqual([[false, 'resolved'], [true, 'rejected']])
    expect(state.firstWhenCopyStored).toBe('running')
    expect(onDisk).toEqual([1])
    await expectRefusedAsUnconfirmed(result, posts, account, collection, item.uid)
  })

  it('AC2: sends no copy when the copy-carrying write answers blocked and the text had no record yet', async () => {
    const { account, collection, item, base } = await savedNote()
    const onDisk: number[] = []
    // A blocked write is tried three times. Keep the same failure for all attempts.
    const block: Override = async () => {
      onDisk.push((await heldRecords(item.uid)).length)
      return 'blocked'
    }
    const { writes, state } = await watchRecordWrites({ 1: block, 2: block, 3: block }, { holdFirstUntilCopyStored: true })
    const posts = countItemPosts(collection)
    expect(await heldRecords(item.uid)).toEqual([])

    const result = await saveCopy(item.uid, base)

    expect(writes.slice(0, 2).map((write) => [write.carriesCopy, write.ended, write.result === 'blocked'])).toEqual([[false, 'resolved', false], [true, 'resolved', true]])
    expect(state.firstWhenCopyStored).toBe('running')
    expect(onDisk).toEqual([1, 1, 1])
    await expectRefusedAsUnconfirmed(result, posts, account, collection, item.uid)
  })

  /** Fails every read of the note's record while `failing`. */
  async function failRecordReads(itemUid: string) {
    const queue = await import('@/app/lib/offline-queue')
    const realRead = queue.readOutstanding
    const reads = { failing: false, failed: 0 }
    vi.spyOn(queue, 'readOutstanding').mockImplementation(async (...args: Parameters<typeof realRead>) => {
      if (reads.failing && args[0].itemUid === itemUid) {
        reads.failed += 1
        throw new DOMException('Read copy record', 'UnknownError')
      }
      return realRead(...args)
    })
    return reads
  }

  it.each([
    { copyWrite: 'lands', finalRead: 'works', copied: true },
    { copyWrite: 'fails', finalRead: 'works', copied: false },
    // Nothing shows the text can be read here again, so it is not kept from the server.
    { copyWrite: 'fails', finalRead: 'fails', copied: true },
  ])('AC3: the first write made the record but could not read it back, the copy-carrying write $copyWrite, the final read $finalRead (copied: $copied)', async ({ copyWrite, finalRead, copied }) => {
    const { account, collection, item, base } = await savedNote()
    const reads = await failRecordReads(item.uid)
    const onDisk: number[] = []
    const { writes } = await watchRecordWrites({
      0: async (run) => {
        // Fail both reads after the insert.
        reads.failing = true
        try {
          return await run()
        } finally {
          reads.failing = false
        }
      },
      1: async (run) => {
        onDisk.push((await heldRecords(item.uid)).length)
        reads.failing = finalRead === 'fails'
        if (copyWrite === 'fails') throw quota()
        return run()
      },
    })
    const posts = countItemPosts(collection)
    expect(await heldRecords(item.uid)).toEqual([])

    const result = await saveCopy(item.uid, base)

    // Preconditions: the first write left the record on disk without reading it back.
    expect(reads.failed).toBe(finalRead === 'fails' ? 3 : 2)
    expect(writes[0]).toMatchObject({ carriesCopy: false, ended: 'resolved', result: { rev: 1, unread: true } })
    expect(writes[1]).toMatchObject({ carriesCopy: true, ended: copyWrite === 'fails' ? 'rejected' : 'resolved' })
    expect(onDisk).toEqual([1])
    if (copied) await expectCopied(result, posts, account, collection)
    else await expectRefusedAsUnconfirmed(result, posts, account, collection, item.uid)
  })

  it('sends no copy when the page knows the record, the copy-carrying write fails, and the final read fails', async () => {
    const { account, collection, item, base } = await savedNote()
    const reads = await failRecordReads(item.uid)
    const { writes, state } = await watchRecordWrites({
      1: async () => {
        reads.failing = true
        throw quota()
      },
    }, { holdFirstUntilCopyStored: true })
    const posts = countItemPosts(collection)

    const result = await saveCopy(item.uid, base)

    // Preconditions: the page learned of the record while the copy was prepared.
    expect(state.firstWhenCopyStored).toBe('running')
    expect(writes.slice(0, 2).map((write) => [write.carriesCopy, write.ended])).toEqual([[false, 'resolved'], [true, 'rejected']])
    await expectRefusedAsUnconfirmed(result, posts, account, collection, item.uid)
  })

  it('makes one copy when the record cannot be read back, the reply is lost, and the reopened text is copied again', async () => {
    const { account, collection, item, base } = await savedNote()
    const queue = await import('@/app/lib/offline-queue')
    const realRead = queue.readOutstanding
    const reads = { failing: true, failed: 0 }
    vi.spyOn(queue, 'readOutstanding').mockImplementation(async (...args: Parameters<typeof realRead>) => {
      if (reads.failing && args[0].itemUid === item.uid && (await heldRecords(item.uid)).length > 0) {
        reads.failed += 1
        throw new DOMException('Read copy record', 'UnknownError')
      }
      return realRead(...args)
    })
    // The server commits the copy; its reply never arrives.
    const lost = { count: 0 }
    EtebaseRequest.default = async (url: string, options: any) => {
      const response = await server.handle(url, options)
      if (String(options?.method ?? 'get').toLowerCase() === 'post' && url.includes(`/collection/${collection.uid}/item/`)) {
        lost.count += 1
        throw new TypeError('Reply lost copy record')
      }
      return response
    }

    expect(await saveCopy(item.uid, base)).toEqual({ kind: 'failed', reason: 'unconfirmed' })

    // Preconditions: the text's record is on disk, its reads failed, and the copy is on the server.
    expect(reads.failed).toBeGreaterThanOrEqual(2)
    expect(await heldRecords(item.uid)).toHaveLength(1)
    expect(lost.count).toBe(1)
    expect((await liveTexts(account, collection)).sort()).toEqual([BASE_BODY, DRAFT_BODY].sort())

    // Reload with storage and the connection back.
    reads.failing = false
    EtebaseRequest.default = (url: string, options: unknown) => server.handle(url, options)
    resetNoteLifecycle()
    await reopenHeldNoteText()
    const reopened = getHeldNoteDraft(item.uid)
    expect(reopened?.draft).toEqual({ title: DRAFT_TITLE, content: DRAFT_BODY })
    const result = await useNoteStore.getState().saveNoteCopy(item.uid, reopened!)
    await settleNoteTextForCount()

    expect(result).toMatchObject({ kind: 'copied', notebookId: collection.uid })
    expect((await liveTexts(account, collection)).sort()).toEqual([BASE_BODY, DRAFT_BODY].sort())
    expect(await heldRecords(item.uid)).toEqual([])
  })

  it('still copies when the copy-carrying write stored the record with this copy and only its read-back failed', async () => {
    const { account, collection, item, base } = await savedNote()
    const reads = await failRecordReads(item.uid)
    let records: Awaited<ReturnType<typeof heldRecords>> = []
    const { writes } = await watchRecordWrites({
      0: async () => { throw quota() },
      1: async (run) => {
        // Fail both reads after the insert, then allow the separate check before upload.
        reads.failing = true
        try {
          return await run()
        } finally {
          reads.failing = false
          records = await heldRecords(item.uid)
        }
      },
    })
    const posts = countItemPosts(collection)
    expect(await heldRecords(item.uid)).toEqual([])

    const result = await saveCopy(item.uid, base)

    // Preconditions: the first write stored nothing; the second stored the text with the copy, and its
    // read-back failed.
    expect(reads.failed).toBe(2)
    expect(writes.slice(0, 2).map((write) => [write.carriesCopy, write.ended])).toEqual([[false, 'rejected'], [true, 'resolved']])
    await expectCopied(result, posts, account, collection)
    // The record held this text with the copy that went out, so a reload would have re-sent that same copy.
    expect(records).toHaveLength(1)
    const opened = await openQueuePayload(records[0]!.sealed!, `${FINGERPRINT}|notes|${item.uid}`)
    expect(opened.kind).toBe('opened')
    const payload = JSON.parse(opened.kind === 'opened' ? opened.plaintext : '{}')
    expect(payload.body).toMatchObject({ content: DRAFT_BODY, meta: { name: DRAFT_TITLE } })
    const copies = (await account.getCollectionManager().getItemManager(collection).list()).data
      .filter((candidate: any) => !candidate.isDeleted && candidate.uid !== item.uid)
    expect(copies.map((copy: any) => copy.uid)).toEqual([payload.copy?.uid])
    // The copy is confirmed, so the record is gone.
    expect(await heldRecords(item.uid)).toEqual([])
  })

  it('AC4: sends no copy when the copy-carrying write cannot seal and the page keeps the record on disk', async () => {
    const { account, collection, item, base } = await savedNote()
    const cache = await import('@/app/lib/data-cache')
    const realSeal = cache.sealQueuePayload
    const seal = { failing: false, failed: 0 }
    const onDisk: number[] = []
    vi.spyOn(cache, 'sealQueuePayload').mockImplementation(async (...args: Parameters<typeof realSeal>) => {
      if (seal.failing) {
        seal.failed += 1
        // As when no stored key is available.
        return null
      }
      return realSeal(...args)
    })
    const failSeal: Override = async (run) => {
      onDisk.push((await heldRecords(item.uid)).length)
      seal.failing = true
      try {
        return await run()
      } finally {
        seal.failing = false
      }
    }
    const { writes, state } = await watchRecordWrites({ 1: failSeal, 2: failSeal, 3: failSeal }, { holdFirstUntilCopyStored: true })
    const posts = countItemPosts(collection)
    expect(await heldRecords(item.uid)).toEqual([])

    const result = await saveCopy(item.uid, base)

    // Preconditions: the first write made the record; each attempt to seal the copy was blocked.
    expect(seal.failed).toBe(3)
    expect(writes.slice(0, 2).map((write) => [write.carriesCopy, write.ended, write.result === 'blocked'])).toEqual([[false, 'resolved', false], [true, 'resolved', true]])
    expect(state.firstWhenCopyStored).toBe('running')
    expect(onDisk).toEqual([1, 1, 1])
    await expectRefusedAsUnconfirmed(result, posts, account, collection, item.uid)
  })

  it('AC5: still copies text whose record writes never land', async () => {
    const { account, collection, item, base } = await savedNote()
    const { writes } = await watchRecordWrites({
      0: async () => { throw quota() },
      1: async () => { throw quota() },
    })
    const posts = countItemPosts(collection)

    const result = await saveCopy(item.uid, base)

    // Precondition: no record of the text was on disk at any point.
    expect(writes.slice(0, 2).map((write) => [write.carriesCopy, write.ended])).toEqual([[false, 'rejected'], [true, 'rejected']])
    expect(await heldRecords(item.uid)).toEqual([])
    await expectCopied(result, posts, account, collection)
  })

  it('AC6: still copies when browser storage is not available at all', async () => {
    const { account, collection, item, base } = await savedNote()
    const queue = await import('@/app/lib/offline-queue')
    const unavailable = () => Promise.reject(new DOMException('Storage unavailable copy record', 'UnknownError'))
    const failed: string[] = []
    for (const name of ['readOutstanding', 'insertIfNoOutstanding', 'casStub', 'getAll', 'hasSessionEnded'] as const) {
      vi.spyOn(queue, name).mockImplementation((() => {
        failed.push(name)
        return unavailable()
      }) as any)
    }
    const { writes } = await watchRecordWrites()
    const posts = countItemPosts(collection)

    const result = await saveCopy(item.uid, base)

    // Precondition: both record writes ran into the unavailable queue.
    expect(writes.slice(0, 2).map((write) => [write.carriesCopy, write.ended])).toEqual([[false, 'rejected'], [true, 'rejected']])
    expect(failed.length).toBeGreaterThan(0)
    vi.restoreAllMocks()
    expect(await heldRecords(item.uid)).toEqual([])
    await expectCopied(result, posts, account, collection)
  })

  it('AC7: sends no copy when the text had a record before Save as a copy and the copy-carrying write fails', async () => {
    const { account, collection, item, base } = await savedNote()
    holdNoteDraft(item.uid, { draft: { title: DRAFT_TITLE, content: DRAFT_BODY }, base, failed: 'changed' })
    await settleNoteTextForCount()
    // Precondition: the page holds the text in its record before Save as a copy.
    expect(await heldRecords(item.uid)).toHaveLength(1)
    const onDisk: number[] = []
    const { writes } = await watchRecordWrites({
      1: async () => {
        onDisk.push((await heldRecords(item.uid)).length)
        throw quota()
      },
    })
    const posts = countItemPosts(collection)

    const result = await saveCopy(item.uid, base)

    expect(writes.slice(0, 2).map((write) => [write.carriesCopy, write.ended])).toEqual([[false, 'resolved'], [true, 'rejected']])
    expect(onDisk).toEqual([1])
    await expectRefusedAsUnconfirmed(result, posts, account, collection, item.uid)
  })

  it('still copies text held only in this page while another tab\'s record, which this page never knew, holds other text', async () => {
    const { account, collection, item, base } = await savedNote()
    // Another tab of this browser held its own text in the note's record; this page never heard of it.
    const etebase = await import('../use-etebase-store')
    const other = await etebase.writeHeldNoteRecord(item.uid, collection.uid, { title: OTHER_TITLE, content: OTHER_BODY }, base, undefined, undefined, 'base-changed')
    expect(other).toMatchObject({ rev: 1 })
    const [otherRecord] = await heldRecords(item.uid)
    const { writes } = await watchRecordWrites()
    const posts = countItemPosts(collection)

    const result = await saveCopy(item.uid, base)

    // Precondition: neither of this page's writes could store its text next to the other tab's record.
    expect(writes.slice(0, 2).map((write) => [write.carriesCopy, write.ended, write.result])).toEqual([[false, 'resolved', null], [true, 'resolved', null]])
    await expectCopied(result, posts, account, collection)
    // The other tab's record is left as it was.
    expect((await heldRecords(item.uid)).map((record) => [record.id, record.rev, record.held])).toEqual([[otherRecord!.id, otherRecord!.rev, 'base-changed']])
  })

  it('sends no copy while a held record of the note that this page never knew does not open to its own text', async () => {
    const { account, collection, item, base } = await savedNote()
    // A held record of the note whose sealed payload is not a note record: what it holds cannot be told.
    await ensureFingerprint(FINGERPRINT, getAccountEpoch())
    expect(await ensureEncryptedEnvelope(getAccountEpoch())).toBe(true)
    const sealed = await sealQueuePayload('{}', `${FINGERPRINT}|notes|${item.uid}`)
    expect(await insertIfNoOutstanding(
      { type: 'sealed-update', collectionType: 'notes', collectionUid: collection.uid, itemUid: item.uid, sealed: sealed!, rev: 1, held: 'base-changed' },
      queueGuard(),
    )).toBe(true)
    const { writes } = await watchRecordWrites()
    const posts = countItemPosts(collection)

    const result = await saveCopy(item.uid, base)

    // Precondition: neither of this page's writes could store its text next to that record.
    expect(writes.slice(0, 2).map((write) => [write.carriesCopy, write.ended, write.result])).toEqual([[false, 'resolved', null], [true, 'resolved', null]])
    await expectRefusedAsUnconfirmed(result, posts, account, collection, item.uid)
  })

  /** Replay converts an edit to v2 when its target is gone. */
  async function holdRefusedOfflineEdit(itemUid: string, collectionUid: string, revision: string, text: { title: string; content: string }, held: 'base-changed' | 'target-missing' = 'base-changed') {
    await ensureFingerprint(FINGERPRINT, getAccountEpoch())
    expect(await ensureEncryptedEnvelope(getAccountEpoch())).toBe(true)
    const payload = {
      v: held === 'target-missing' ? 2 : 1,
      kind: 'note',
      body: { content: text.content, meta: { name: text.title, mtime: 1000 } },
      base: { revision, digest: '0'.repeat(64) },
      prior: [],
    }
    const sealed = await sealQueuePayload(JSON.stringify(payload), `${FINGERPRINT}|notes|${itemUid}`)
    expect(await insertIfNoOutstanding(
      { type: 'sealed-update', collectionType: 'notes', collectionUid, itemUid, sealed: sealed!, rev: 1, held },
      queueGuard(),
    )).toBe(true)
  }

  it('still copies text held only in this page while another tab\'s refused offline edit of the note holds other text', async () => {
    const { account, collection, item, base } = await savedNote()
    await holdRefusedOfflineEdit(item.uid, collection.uid, base.revision, { title: OTHER_TITLE, content: OTHER_BODY })
    const [otherRecord] = await heldRecords(item.uid)
    const { writes } = await watchRecordWrites()
    const posts = countItemPosts(collection)

    const result = await saveCopy(item.uid, base)

    // Precondition: neither of this page's writes could store its text next to that edit's record.
    expect(writes.slice(0, 2).map((write) => [write.carriesCopy, write.ended, write.result])).toEqual([[false, 'resolved', null], [true, 'resolved', null]])
    await expectCopied(result, posts, account, collection)
    // The refused edit is left as it was.
    expect((await heldRecords(item.uid)).map((record) => [record.id, record.rev, record.held])).toEqual([[otherRecord!.id, otherRecord!.rev, 'base-changed']])
  })

  it.each([true, false])('checks a missing target before upload (matching text: %s)', async (sameText) => {
    const { account, collection, item, base } = await savedNote()
    const text = sameText ? { title: DRAFT_TITLE, content: DRAFT_BODY } : { title: OTHER_TITLE, content: OTHER_BODY }
    await holdRefusedOfflineEdit(item.uid, collection.uid, base.revision, text, 'target-missing')
    const posts = countItemPosts(collection)
    const result = await saveCopy(item.uid, base)
    await expectCopied(result, posts, account, collection)
    // An edit that holds this text took the copy in, and goes once the copy is confirmed.
    expect((await heldRecords(item.uid)).map((row) => row.held)).toEqual(sameText ? [] : ['target-missing'])
  })

  it.each(['base-changed', 'target-missing'] as const)('makes one copy of text a refused offline edit (%s) also holds, also when the reply is lost', async (held) => {
    const { account, collection, item, base } = await savedNote()
    const draft = { title: DRAFT_TITLE, content: DRAFT_BODY }
    await holdRefusedOfflineEdit(item.uid, collection.uid, base.revision, draft, held)
    let lose = true
    EtebaseRequest.default = async (url: string, options: any) => {
      const response = await server.handle(url, options)
      if (lose && String(options?.method).toLowerCase() === 'post' && url.includes('item/transaction')) {
        lose = false
        throw new TypeError('Network request failed')
      }
      return response
    }

    expect(await saveCopy(item.uid, base)).toEqual({ kind: 'failed', reason: 'unconfirmed' })
    // The edit became the note's held text, with the copy in it, and keeps why it is held.
    expect((await heldRecords(item.uid)).map((record) => record.held)).toEqual([held])
    resetNoteLifecycle()
    await reopenHeldNoteText()
    const reopened = getHeldNoteDraft(item.uid)!
    expect(reopened).toMatchObject({ draft, failed: 'unproved', copy: 'unconfirmed', base: { revision: base.revision } })
    expect(await useNoteStore.getState().saveNoteCopy(item.uid, reopened)).toMatchObject({ kind: 'copied' })
    await settleNoteTextForCount()

    expect((await liveTexts(account, collection)).sort()).toEqual([BASE_BODY, DRAFT_BODY].sort())
    expect(await heldRecords(item.uid)).toEqual([])
  })

  it('counts a refused offline edit holding this text as keeping the copy back, and one holding other text as not', async () => {
    const { collection, item, base } = await savedNote()
    const etebase = await import('../use-etebase-store')
    const draft = { title: DRAFT_TITLE, content: DRAFT_BODY }
    await holdRefusedOfflineEdit(item.uid, collection.uid, base.revision, draft)

    expect(await etebase.heldRecordHoldsTextWithoutCopy(item.uid, draft, { uid: 'copy-uid-copy-record', revision: 'copy-rev-1' })).toBe(true)
    expect(await etebase.heldRecordHoldsTextWithoutCopy(item.uid, draft, undefined)).toBe(true)
    expect(await etebase.heldRecordHoldsTextWithoutCopy(item.uid, { title: OTHER_TITLE, content: OTHER_BODY }, undefined)).toBe(false)
  })

  it('counts a record holding this text as keeping the copy back unless it carries this copy at this revision', async () => {
    const { collection, item, base } = await savedNote()
    const etebase = await import('../use-etebase-store')
    const draft = { title: DRAFT_TITLE, content: DRAFT_BODY }
    const copy = { uid: 'copy-uid-copy-record', item: 'AAAA', revision: 'copy-rev-2', sent: ['copy-rev-1', 'copy-rev-2'] }
    expect(await etebase.writeHeldNoteRecord(item.uid, collection.uid, draft, base, copy, undefined, 'base-changed')).toMatchObject({ rev: 1 })

    const without = (text: typeof draft, carried: { uid: string; revision: string } | undefined) => (
      etebase.heldRecordHoldsTextWithoutCopy(item.uid, text, carried)
    )
    expect(await without(draft, { uid: copy.uid, revision: copy.revision })).toBe(false)
    expect(await without(draft, { uid: copy.uid, revision: 'copy-rev-1' })).toBe(true)
    expect(await without(draft, { uid: 'another-copy-uid', revision: copy.revision })).toBe(true)
    expect(await without(draft, undefined)).toBe(true)
    expect(await without({ title: OTHER_TITLE, content: OTHER_BODY }, { uid: copy.uid, revision: copy.revision })).toBe(false)
  })
})

// A session end holds the queue from keeping its records until it clears them, and marks the
// account's session as ended so no write from any tab lands in between or after (#1267).
import 'fake-indexeddb/auto'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { bumpAccountEpoch, getAccountEpoch } from '@/app/lib/account-epoch'
import {
  type QueueEntry,
  casStub,
  clearAll,
  clearExpiredSessionEnded,
  clearOtherAccounts,
  deleteNoteTextQueuedAfterSessionEnd,
  enqueue,
  getAll,
  getNoteTextQueuedAfterSessionEnd,
  hasSessionEnded,
  holdQueueForSessionEnd,
  holdReplayLock,
  insertIfNoOutstanding,
  reopenAfterSessionEnd,
  replaceStub,
  _resetForTests,
} from '../offline-queue'
import { ensureEncryptedEnvelope, ensureFingerprint, sealQueuePayload, _resetForTests as resetDataCache } from '../data-cache'
import { failCommits, failRequests } from './idb-commit-failure'
import { installLocks } from './web-locks-test-utils'

const ACCOUNT = 'synthetic session-end account'
const OTHER = 'another synthetic account'
const guard = (accountFingerprint = ACCOUNT) => ({ accountEpoch: getAccountEpoch(), accountFingerprint })
const edit = (itemUid: string) => ({ type: 'delete' as const, collectionType: 'tasks' as const, collectionUid: 'list-1', itemUid })
const sealed = { iv: [1, 2, 3], ct: [4, 5, 6] }
/**
 * A note's text held in a sealed record (#1113 D1), as the note store writes it: sealed with the
 * envelope key the data cache stores, under the note's own binding, and asking for this tab's key
 * to be put back when none is stored and the session ended here, as only the held-text writer does.
 */
async function heldNote(itemUid: string, held: QueueEntry['held']) {
  const sealedText = await sealQueuePayload('synthetic held note text', `${ACCOUNT}|notes|${itemUid}`, getAccountEpoch(), { putKeyBack: () => hasSessionEnded(ACCOUNT) })
  expect(sealedText).not.toBeNull()
  return { type: 'sealed-update' as const, collectionType: 'notes' as const, collectionUid: 'notebook-1', itemUid, sealed: sealedText!, rev: 1, held }
}

/** Another tab's session end clears the local data cache, its stored envelope key included. */
async function anotherTabClearedTheDataCache() {
  await new Promise<void>((resolve, reject) => {
    const request = indexedDB.open('silentsuite-data-cache')
    request.onerror = () => reject(request.error)
    request.onsuccess = () => {
      const db = request.result
      const tx = db.transaction(['items', 'meta', 'crypto'], 'readwrite')
      for (const store of ['items', 'meta', 'crypto']) tx.objectStore(store).clear()
      tx.oncomplete = () => { db.close(); resolve() }
      tx.onerror = () => { db.close(); reject(tx.error) }
    }
  })
}

/** What a write did: queued, or the name of the error it was refused with. */
function outcome(write: Promise<unknown>): Promise<string> {
  return write.then(() => 'queued', (err: Error) => err.name)
}

let uninstallLocks: () => void

beforeEach(async () => {
  await _resetForTests()
  await resetDataCache()
  uninstallLocks = installLocks()
  await clearAll()
  // This tab is signed in to the account, with the data cache's envelope key stored.
  await ensureFingerprint(ACCOUNT, getAccountEpoch())
  expect(await ensureEncryptedEnvelope(getAccountEpoch())).toBe(true)
})

afterEach(() => uninstallLocks())

describe('a session end holds the queue (#1267)', () => {
  it('refuses every write that adds to the queue once the account\'s session ended, and only that account\'s', async () => {
    const hold = await holdQueueForSessionEnd(ACCOUNT, 1000)
    expect(hold).not.toBeNull()
    hold!.release()

    expect(await outcome(enqueue(edit('task-1'), guard()))).toBe('OfflineQueueRefusedError')
    expect(await outcome(insertIfNoOutstanding({ type: 'sealed-update', collectionType: 'notes', itemUid: 'note-1', sealed, rev: 1 }, guard()))).toBe('OfflineQueueRefusedError')
    expect(await outcome(replaceStub({ collectionType: 'notes', itemUid: 'note-1' }, { id: 'any', rev: 1 }, sealed, guard()))).toBe('OfflineQueueRefusedError')
    expect(await outcome(enqueue(edit('task-2'), guard(OTHER)))).toBe('queued')
    // The record that the session ended is never a queue record.
    expect((await getAll()).map((record) => record.accountFingerprint)).toEqual([OTHER])
  })

  it('lets note text held by a tab still signed in to the account in, and nothing else', async () => {
    const hold = await holdQueueForSessionEnd(ACCOUNT, 1000)
    hold!.release()

    expect(await outcome(insertIfNoOutstanding(await heldNote('note-1', 'base-changed'), guard()))).toBe('queued')
    expect(await outcome(insertIfNoOutstanding(await heldNote('note-2', 'retry-exhausted'), guard()))).toBe('queued')
    // Held for a reason other than its text, not held, not a note, or a write of another kind: refused.
    expect(await outcome(insertIfNoOutstanding(await heldNote('note-3', 'target-missing'), guard()))).toBe('OfflineQueueRefusedError')
    expect(await outcome(insertIfNoOutstanding({ ...await heldNote('note-4', 'base-changed'), held: undefined }, guard()))).toBe('OfflineQueueRefusedError')
    expect(await outcome(insertIfNoOutstanding({ ...await heldNote('note-5', 'base-changed'), type: 'update' }, guard()))).toBe('OfflineQueueRefusedError')
    expect(await outcome(insertIfNoOutstanding({ ...await heldNote('task-2', 'base-changed'), collectionType: 'tasks' }, guard()))).toBe('OfflineQueueRefusedError')
    expect(await outcome(insertIfNoOutstanding({ ...await heldNote('event-1', 'retry-exhausted'), collectionType: 'calendar' }, guard()))).toBe('OfflineQueueRefusedError')
    expect(await outcome(insertIfNoOutstanding({ ...await heldNote('contact-1', 'base-changed'), collectionType: 'contacts' }, guard()))).toBe('OfflineQueueRefusedError')
    expect(await outcome(enqueue(edit('task-1'), guard()))).toBe('OfflineQueueRefusedError')
    expect(await outcome(replaceStub({ collectionType: 'notes', itemUid: 'note-1' }, { id: 'any', rev: 1 }, sealed, guard()))).toBe('OfflineQueueRefusedError')

    expect((await getAll()).map((record) => [record.itemUid, record.held, record.accountFingerprint]).sort()).toEqual([
      ['note-1', 'base-changed', ACCOUNT],
      ['note-2', 'retry-exhausted', ACCOUNT],
    ])
  })

  it('refuses held note text from a tab that, while its write waited for the end, left the account or lost Notes access', async () => {
    // This tab's account boundary moves on while the write waits: its own end, a sign-out, or
    // another account's sign-in here. The end refuses it as it refuses every other write.
    const note1 = await heldNote('note-1', 'base-changed')
    let hold = await holdQueueForSessionEnd(ACCOUNT, 1000)
    const movedOn = outcome(insertIfNoOutstanding(note1, guard()))
    bumpAccountEpoch()
    hold!.release()
    expect(await movedOn).toBe('OfflineQueueRefusedError')

    // Notes access goes away for the account while the write waits (the Android presentation).
    let access = true
    const note2 = await heldNote('note-2', 'base-changed')
    hold = await holdQueueForSessionEnd(ACCOUNT, 1000)
    const noAccess = outcome(insertIfNoOutstanding(note2, { ...guard(), notesAccess: () => access }))
    access = false
    hold!.release()
    expect(await noAccess).toBe('OfflineQueueRefusedError')

    expect(await getAll()).toEqual([])
  })

  it('refuses held note text sealed with the stored key that the session end deleted, and takes it sealed again', async () => {
    // Sealed while the end keeps the queue, before it deletes the key; queued only after it lets go.
    const sealedBefore = await heldNote('note-1', 'base-changed')
    const hold = await holdQueueForSessionEnd(ACCOUNT, 1000)
    const waiting = outcome(insertIfNoOutstanding(sealedBefore, guard()))
    await anotherTabClearedTheDataCache()
    await clearAll(undefined, true)
    hold!.release()
    // No key stored opens it: once this tab is gone, it would open nowhere.
    expect(await waiting).toBe('OfflineQueueRefusedError')
    expect(await getAll()).toEqual([])

    // The tab's next write confirms the cache's account again and seals with the key it puts back.
    await ensureFingerprint(ACCOUNT, getAccountEpoch())
    expect(await outcome(insertIfNoOutstanding(await heldNote('note-1', 'base-changed'), guard()))).toBe('queued')
  })

  it('makes held note text that waits for another tab\'s session end land after its clear, not in what it keeps', async () => {
    const note1 = await heldNote('note-1', 'base-changed')
    const hold = await holdQueueForSessionEnd(ACCOUNT, 1000)
    const waiting = outcome(insertIfNoOutstanding(note1, guard()))
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(await getAll()).toEqual([])

    await clearAll(undefined, true)
    hold!.release()

    expect(await waiting).toBe('queued')
    expect((await getAll()).map((record) => record.itemUid)).toEqual(['note-1'])
    // The account's session still counts as ended for every other write.
    expect(await outcome(enqueue(edit('task-1'), guard()))).toBe('OfflineQueueRefusedError')
  })

  it('makes a write that waits for it run after it, and refuses it there', async () => {
    const hold = await holdQueueForSessionEnd(ACCOUNT, 1000)
    const waiting = outcome(enqueue(edit('task-1'), guard()))
    await new Promise((resolve) => setTimeout(resolve, 20))
    // Nothing reached the queue while it was held.
    expect(await getAll()).toEqual([])

    await clearAll(undefined, true)
    hold!.release()

    expect(await waiting).toBe('OfflineQueueRefusedError')
    expect(await getAll()).toEqual([])
  })

  it('outlives the clear of a session end, but not a Log out\'s', async () => {
    const hold = await holdQueueForSessionEnd(ACCOUNT, 1000)
    hold!.release()

    await clearAll(undefined, true)
    expect(await outcome(enqueue(edit('task-1'), guard()))).toBe('OfflineQueueRefusedError')

    await clearAll()
    expect(await outcome(enqueue(edit('task-1'), guard()))).toBe('queued')
  })

  it('stays when the same account signs in, and goes when another one does', async () => {
    const hold = await holdQueueForSessionEnd(ACCOUNT, 1000)
    hold!.release()

    await clearOtherAccounts(ACCOUNT)
    expect(await outcome(enqueue(edit('task-1'), guard()))).toBe('OfflineQueueRefusedError')

    await clearOtherAccounts(OTHER)
    expect(await outcome(enqueue(edit('task-1'), guard()))).toBe('queued')
  })

  it('goes when a session of the account starts again, and when the session stays after all', async () => {
    const ended = await holdQueueForSessionEnd(ACCOUNT, 1000)
    ended!.release()
    await reopenAfterSessionEnd(ACCOUNT)
    expect(await outcome(enqueue(edit('task-1'), guard()))).toBe('queued')

    const stays = await holdQueueForSessionEnd(ACCOUNT, 1000)
    await stays!.reopen()
    stays!.release()
    expect(await outcome(enqueue(edit('task-2'), guard()))).toBe('queued')
  })

  it('goes 30 days after the session ended, at the next start, and takes nothing else', async () => {
    const month = 30 * 24 * 60 * 60 * 1000
    const endedAt = Date.now()
    const clock = vi.spyOn(Date, 'now').mockReturnValue(endedAt)
    try {
      await enqueue(edit('task-9'), guard(OTHER))
      const ended = await holdQueueForSessionEnd(ACCOUNT, 1000)
      ended!.release()
      clock.mockReturnValue(endedAt + 1_000)
      const later = await holdQueueForSessionEnd(OTHER, 1000)
      later!.release()
    } finally {
      clock.mockRestore()
    }
    await clearExpiredSessionEnded(month)
    expect(await outcome(enqueue(edit('task-1'), guard()))).toBe('OfflineQueueRefusedError')

    // A month after the first session end: the other account's, a second later, stays.
    await clearExpiredSessionEnded(month, endedAt + month)
    expect(await outcome(enqueue(edit('task-1'), guard()))).toBe('queued')
    expect(await outcome(enqueue(edit('task-2'), guard(OTHER)))).toBe('OfflineQueueRefusedError')
    // A queued record is never taken for a session end, whatever its age.
    expect((await getAll()).map((record) => record.itemUid).sort()).toEqual(['task-1', 'task-9'])
  })

  it('stays past 30 days while note text queued after it is left, and goes at the first start after the last of it', async () => {
    const month = 30 * 24 * 60 * 60 * 1000
    const endedAt = Date.now()
    const clock = vi.spyOn(Date, 'now').mockReturnValue(endedAt)
    try {
      const ended = await holdQueueForSessionEnd(ACCOUNT, 1000)
      ended!.release()
      clock.mockReturnValue(endedAt + 1_000)
      expect(await outcome(insertIfNoOutstanding(await heldNote('note-1', 'base-changed'), guard()))).toBe('queued')
    } finally {
      clock.mockRestore()
    }

    await clearExpiredSessionEnded(month, endedAt + month)
    // Still the text of an ended session: the sign-in page counts it, and it goes as kept changes do.
    expect((await getNoteTextQueuedAfterSessionEnd()).map((record) => record.itemUid)).toEqual(['note-1'])
    expect(await outcome(enqueue(edit('task-1'), guard()))).toBe('OfflineQueueRefusedError')

    expect(await deleteNoteTextQueuedAfterSessionEnd(() => true)).toBe(1)
    await clearExpiredSessionEnded(month, endedAt + month)
    expect(await outcome(enqueue(edit('task-1'), guard()))).toBe('queued')
  })

  it('keeps the lock until its tracked work settles, even past release', async () => {
    const hold = await holdQueueForSessionEnd(ACCOUNT, 1000)
    let finish!: () => void
    hold!.track(new Promise<void>((resolve) => { finish = resolve }))
    hold!.release()

    expect(await holdReplayLock('exclusive', 20)).toBeNull()
    finish()
    const lock = await holdReplayLock('exclusive', 1000)
    expect(lock).not.toBeNull()
    lock!()
  })

  it('waits for a write already under way, whose record is then in the queue it keeps', async () => {
    const writing = outcome(enqueue(edit('task-1'), guard()))
    const hold = await holdQueueForSessionEnd(ACCOUNT, 1000)
    hold!.release()

    expect((await getAll()).map((record) => record.itemUid)).toEqual(['task-1'])
    expect(await writing).toBe('queued')
  })

  it('is not taken while a replay holds the lock past the wait, and writes nothing then', async () => {
    const replaying = await holdReplayLock('shared')

    expect(await holdQueueForSessionEnd(ACCOUNT, 20)).toBeNull()

    replaying!()
    expect(await outcome(enqueue(edit('task-1'), guard()))).toBe('queued')
  })

  it('lists only held note text queued after the account\'s session ended here, and none once a session of it starts again', async () => {
    const start = Date.now()
    const clock = vi.spyOn(Date, 'now').mockReturnValue(start)
    try {
      // Another account's record, whose session did not end, and held text of this account left from
      // before its end, as a clear that failed leaves it.
      await enqueue(edit('task-9'), guard(OTHER))
      expect(await outcome(insertIfNoOutstanding(await heldNote('note-0', 'base-changed'), guard()))).toBe('queued')
      clock.mockReturnValue(start + 1_000)
      const hold = await holdQueueForSessionEnd(ACCOUNT, 1000)
      hold!.release()
      clock.mockReturnValue(start + 2_000)
      expect(await outcome(insertIfNoOutstanding(await heldNote('note-1', 'base-changed'), guard()))).toBe('queued')
    } finally {
      clock.mockRestore()
    }

    expect((await getNoteTextQueuedAfterSessionEnd()).map((record) => [record.itemUid, record.accountFingerprint])).toEqual([['note-1', ACCOUNT]])

    await reopenAfterSessionEnd(ACCOUNT)
    expect(await getNoteTextQueuedAfterSessionEnd()).toEqual([])
    expect((await getAll()).map((record) => record.itemUid).sort()).toEqual(['note-0', 'note-1', 'task-9'])
  })

  it('deletes, when a session of the account starts again, its note text queued after the end once that text is 30 days old, and keeps the rest', async () => {
    const month = 30 * 24 * 60 * 60 * 1000
    const start = Date.now()
    const clock = vi.spyOn(Date, 'now').mockReturnValue(start)
    try {
      // Held text of this account left from before its end, as a clear that failed leaves it.
      expect(await outcome(insertIfNoOutstanding(await heldNote('note-0', 'base-changed'), guard()))).toBe('queued')
      clock.mockReturnValue(start + 1_000)
      const hold = await holdQueueForSessionEnd(ACCOUNT, 1000)
      hold!.release()
      clock.mockReturnValue(start + 2_000)
      expect(await outcome(insertIfNoOutstanding(await heldNote('note-1', 'base-changed'), guard()))).toBe('queued')
      clock.mockReturnValue(start + 3_000)
      expect(await outcome(insertIfNoOutstanding(await heldNote('note-2', 'retry-exhausted'), guard()))).toBe('queued')
    } finally {
      clock.mockRestore()
    }

    // Another account's session ended here too, and its note text stored after that end is as old: it
    // goes at that account's own sign-in or at the next start, not at this account's sign-in.
    await new Promise<void>((resolve, reject) => {
      const request = indexedDB.open('silentsuite-offline-queue')
      request.onerror = () => reject(request.error)
      request.onsuccess = () => {
        const db = request.result
        const tx = db.transaction('mutations', 'readwrite')
        tx.objectStore('mutations').put({ id: `session-ended:${OTHER}`, accountFingerprint: OTHER, endedAt: start + 1_000 })
        tx.objectStore('mutations').put({
          id: 'other-note-text', type: 'sealed-update', collectionType: 'notes', collectionUid: 'notebook-9', itemUid: 'other-note',
          sealed: 'synthetic sealed text', rev: 1, held: 'base-changed', accountFingerprint: OTHER, createdAt: start + 2_000, retryCount: 0, status: 'pending',
        })
        tx.oncomplete = () => { db.close(); resolve() }
        tx.onerror = () => reject(tx.error)
      }
    })

    // A page left open past the day note-1 goes, and the account signs in there again before any start.
    await reopenAfterSessionEnd(ACCOUNT, month, start + 2_000 + month)

    expect((await getAll()).map((record) => record.itemUid).sort()).toEqual(['note-0', 'note-2', 'other-note'])
    expect((await getNoteTextQueuedAfterSessionEnd()).map((record) => record.itemUid)).toEqual(['other-note'])
    expect(await outcome(enqueue(edit('task-1'), guard()))).toBe('queued')
  })

  it('still lists note text queued after the end once Retry in its tab made it no longer held, and keeps the session-ended record for it', async () => {
    const month = 30 * 24 * 60 * 60 * 1000
    const hold = await holdQueueForSessionEnd(ACCOUNT, 1000)
    hold!.release()
    expect(await outcome(insertIfNoOutstanding(await heldNote('note-1', 'base-changed'), guard()))).toBe('queued')
    const [stored] = await getNoteTextQueuedAfterSessionEnd()
    // Retry in the tab that stored it, whose send then fails offline: waiting to be sent, no longer held.
    expect(await casStub(stored.id, stored.rev, { held: undefined, retryCount: 0 }, guard())).toBe(true)
    expect((await getAll()).find((record) => record.id === stored.id)?.held).toBeUndefined()

    expect((await getNoteTextQueuedAfterSessionEnd()).map((record) => record.id)).toEqual([stored.id])
    await clearExpiredSessionEnded(month, stored.createdAt + month)
    expect(await outcome(enqueue(edit('task-1'), guard()))).toBe('OfflineQueueRefusedError')
  })

  it('inserts text sealed after a session end only while that end\'s record is still there, checked in the insert\'s own transaction', async () => {
    const month = 30 * 24 * 60 * 60 * 1000
    const hold = await holdQueueForSessionEnd(ACCOUNT, 1000)
    hold!.release()
    expect(await insertIfNoOutstanding(await heldNote('note-1', 'base-changed'), guard(), undefined, true)).toBe(true)
    const [stored] = await getNoteTextQueuedAfterSessionEnd()
    expect(await casStub(stored.id, stored.rev, 'delete', guard())).toBe(true)
    // The 30-day clear: no text is left, so the record goes.
    await clearExpiredSessionEnded(month, Date.now() + month)
    expect(await outcome(enqueue(edit('task-1'), guard()))).toBe('queued')

    expect(await insertIfNoOutstanding(await heldNote('note-2', 'base-changed'), guard(), undefined, true)).toBe(false)
    expect((await getAll()).map((record) => record.itemUid)).toEqual(['task-1'])
    // The control: without the flag, the same text goes in as an ordinary record.
    expect(await insertIfNoOutstanding(await heldNote('note-2', 'base-changed'), guard())).toBe(true)
  })

  it('inserts text sealed after a session end only when the record counts after that end, which one stored after a clock stepped back does not', async () => {
    const hold = await holdQueueForSessionEnd(ACCOUNT, 1000)
    hold!.release()
    const entry = await heldNote('note-1', 'base-changed')
    const endedBy = Date.now()
    const clock = vi.spyOn(Date, 'now').mockReturnValue(endedBy - 60_000)
    try {
      expect(await insertIfNoOutstanding(entry, guard(), undefined, true)).toBe(false)
    } finally {
      clock.mockRestore()
    }
    expect(await getAll()).toEqual([])
    // The control: with the clock where it was, the same text goes in and counts.
    expect(await insertIfNoOutstanding(entry, guard(), undefined, true)).toBe(true)
    expect((await getNoteTextQueuedAfterSessionEnd()).map((record) => record.itemUid)).toEqual(['note-1'])
  })

  it('inserts note text without the writer\'s flag only when it counts after a session end whose record is there', async () => {
    const hold = await holdQueueForSessionEnd(ACCOUNT, 1000)
    hold!.release()
    const entry = await heldNote('note-1', 'base-changed')
    const endedBy = Date.now()
    const clock = vi.spyOn(Date, 'now').mockReturnValue(endedBy - 60_000)
    try {
      expect(await insertIfNoOutstanding(entry, guard())).toBe(false)
    } finally {
      clock.mockRestore()
    }
    expect(await getAll()).toEqual([])
    // The control: with the clock where it was, the same text goes in and counts.
    expect(await insertIfNoOutstanding(entry, guard())).toBe(true)
    expect((await getNoteTextQueuedAfterSessionEnd()).map((record) => record.itemUid)).toEqual(['note-1'])
  })

  it('puts new note text into a record after a session end, when asked to, only when that record counts after the end', async () => {
    expect(await insertIfNoOutstanding(await heldNote('note-1', 'base-changed'), guard())).toBe(true)
    const [before] = await getAll()
    while (Date.now() <= before.createdAt) await new Promise((resolve) => setTimeout(resolve, 1))
    const hold = await holdQueueForSessionEnd(ACCOUNT, 1000)
    hold!.release()
    // Precondition: the record from before the end, as a keep and a clear that both failed leave it, does not count after it.
    expect(await getNoteTextQueuedAfterSessionEnd()).toEqual([])
    const text = { sealed: (await heldNote('note-1', 'base-changed')).sealed, held: 'base-changed' as const }

    expect(await casStub(before.id, before.rev, text, guard(), { newNoteText: true })).toBe(false)
    expect((await getAll())[0]).toEqual(before)
    // Other changes to it are as before: a Retry, and below a delete.
    expect(await casStub(before.id, before.rev, { held: undefined, retryCount: 0 }, guard())).toBe(true)

    // The controls: a record counted after the end takes new text, and once a sign-in reopened the
    // queue, so does the record from before it.
    expect(await insertIfNoOutstanding(await heldNote('note-2', 'base-changed'), guard(), undefined, true)).toBe(true)
    const [after] = await getNoteTextQueuedAfterSessionEnd()
    expect(await casStub(after.id, after.rev, text, guard(), { newNoteText: true })).toBe(true)
    await reopenAfterSessionEnd(ACCOUNT)
    expect(await hasSessionEnded(ACCOUNT)).toBe(false)
    expect(await casStub(before.id, before.rev! + 1, text, guard(), { newNoteText: true })).toBe(true)
    expect(await casStub(before.id, before.rev! + 2, 'delete', guard())).toBe(true)
  })

  it('deletes only the selected held note text queued after a session end that still counts as ended', async () => {
    await enqueue(edit('task-9'), guard(OTHER))
    const hold = await holdQueueForSessionEnd(ACCOUNT, 1000)
    hold!.release()
    expect(await outcome(insertIfNoOutstanding(await heldNote('note-1', 'base-changed'), guard()))).toBe('queued')
    expect(await outcome(insertIfNoOutstanding(await heldNote('note-2', 'retry-exhausted'), guard()))).toBe('queued')

    expect(await deleteNoteTextQueuedAfterSessionEnd((record) => record.itemUid !== 'note-2')).toBe(1)
    expect((await getAll()).map((record) => record.itemUid).sort()).toEqual(['note-2', 'task-9'])
    // A record of an account whose session did not end is never one of them, whatever the selector says.
    expect(await deleteNoteTextQueuedAfterSessionEnd(() => true)).toBe(1)
    expect((await getAll()).map((record) => record.itemUid)).toEqual(['task-9'])

    // Nor is text of an account whose session started again.
    const again = await holdQueueForSessionEnd(ACCOUNT, 1000)
    again!.release()
    expect(await outcome(insertIfNoOutstanding(await heldNote('note-3', 'base-changed'), guard()))).toBe('queued')
    await reopenAfterSessionEnd(ACCOUNT)
    expect(await deleteNoteTextQueuedAfterSessionEnd(() => true)).toBe(0)
    expect((await getAll()).map((record) => record.itemUid).sort()).toEqual(['note-3', 'task-9'])
  })

  it('is never taken without Web Locks, so nothing is kept there', async () => {
    uninstallLocks()
    uninstallLocks = () => {}

    expect(await holdQueueForSessionEnd(ACCOUNT, 1000)).toBeNull()
    expect(await outcome(enqueue(edit('task-1'), guard()))).toBe('queued')
  })
})

describe('deleting note text queued after a session end fails with its own error (#1267)', () => {
  let requests: ReturnType<typeof failRequests> | null = null
  let commits: ReturnType<typeof failCommits> | null = null
  afterEach(() => {
    requests?.restore()
    requests = null
    commits?.restore()
    commits = null
  })

  /** How a call settled: what it resolved to, or the name of what it rejected with, null included. */
  async function settle(call: Promise<unknown>): Promise<string> {
    try {
      return `resolved ${JSON.stringify(await call)}`
    } catch (err) {
      return `rejected ${err === null ? 'null' : (err as Error).name}`
    }
  }

  async function queueTextAfterAnEnd() {
    const ended = await holdQueueForSessionEnd(ACCOUNT, 1000)
    ended!.release()
    expect(await outcome(insertIfNoOutstanding(await heldNote('note-1', 'base-changed'), guard()))).toBe('queued')
    expect(await getNoteTextQueuedAfterSessionEnd()).toHaveLength(1)
  }

  it('rejects with a refused delete\'s own error, not null, and keeps the text', async () => {
    await queueTextAfterAnEnd()
    requests = failRequests('delete', 'UnknownError')
    const result = await settle(deleteNoteTextQueuedAfterSessionEnd(() => true))
    requests.restore()
    expect(requests.failed()).toBe(1)
    expect(result).toBe('rejected UnknownError')
    expect(await getNoteTextQueuedAfterSessionEnd()).toHaveLength(1)
  })

  it('rejects with a failed read\'s own error and keeps the text', async () => {
    await queueTextAfterAnEnd()
    requests = failRequests('getAll', 'UnknownError')
    const result = await settle(deleteNoteTextQueuedAfterSessionEnd(() => true))
    requests.restore()
    expect(requests.failed()).toBe(1)
    expect(result).toBe('rejected UnknownError')
    expect(await getNoteTextQueuedAfterSessionEnd()).toHaveLength(1)
  })

  it('rejects with the error of a commit the disk refused and keeps the text', async () => {
    await queueTextAfterAnEnd()
    commits = failCommits('QuotaExceededError', { storeName: 'mutations', count: 1 })
    const result = await settle(deleteNoteTextQueuedAfterSessionEnd(() => true))
    commits.restore()
    expect(commits.log.map((entry) => entry.transactionErrorName)).toEqual(['QuotaExceededError'])
    expect(result).toBe('rejected QuotaExceededError')
    expect(await getNoteTextQueuedAfterSessionEnd()).toHaveLength(1)
  })

  it('deletes nothing once its account boundary turned false, checked in its own transaction, and rejects as an account change', async () => {
    await queueTextAfterAnEnd()
    let asked = 0
    const result = await settle(deleteNoteTextQueuedAfterSessionEnd(() => true, () => { asked += 1; return false }))
    expect(asked).toBe(1)
    expect(result).toBe('rejected AccountBoundaryChangedError')
    expect(await getNoteTextQueuedAfterSessionEnd()).toHaveLength(1)
    // Control: a boundary that holds deletes it.
    expect(await deleteNoteTextQueuedAfterSessionEnd(() => true, () => true)).toBe(1)
  })

  it('rolls its deletes back when its account boundary turns false after the read, before it commits', async () => {
    await queueTextAfterAnEnd()
    let asked = 0
    // True when the read succeeds, false at the commit check.
    const result = await settle(deleteNoteTextQueuedAfterSessionEnd(() => true, () => { asked += 1; return asked === 1 }))
    expect(asked).toBe(2)
    expect(result).toBe('rejected AccountBoundaryChangedError')
    expect(await getNoteTextQueuedAfterSessionEnd()).toHaveLength(1)
  })
})

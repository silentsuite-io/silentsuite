import 'fake-indexeddb/auto'
import { beforeEach, describe, expect, it } from 'vitest'
import { getAccountEpoch } from '@/app/lib/account-epoch'
import { clearAll, enqueue, readQueueProjection, _resetForTests } from '../offline-queue'
import { ensureEncryptedEnvelope, ensureFingerprint, _resetForTests as resetDataCache } from '../data-cache'
import { classifyFailure, createRefreshRun, REFRESH_TYPES, type RefreshType } from '../background-refresh'

/** The type's one collection was listed, the copy chain committed `revision`, then the poll settled. */
function complete(run: ReturnType<typeof createRefreshRun>, type: RefreshType, revision: string | null) {
  run.host.listed(REFRESH_TYPES[type], [type + '-a'])
  run.committed(REFRESH_TYPES[type], revision)
  run.finish([{ domain: REFRESH_TYPES[type], collections: [type + '-a'] }])
}

const ACCOUNT = 'synthetic refresh account'
const OTHER = 'another synthetic account'
const guard = () => ({ accountEpoch: getAccountEpoch(), accountFingerprint: ACCOUNT })

function rawStore(): Promise<unknown[]> {
  return new Promise((resolve, reject) => {
    const open = indexedDB.open('silentsuite-offline-queue')
    open.onerror = () => reject(open.error)
    open.onsuccess = () => {
      const db = open.result
      const request = db.transaction('mutations', 'readonly').objectStore('mutations').getAll()
      request.onsuccess = () => { db.close(); resolve(request.result) }
      request.onerror = () => { db.close(); reject(request.error) }
    }
  })
}

function putRaw(rows: Record<string, unknown>[]): Promise<void> {
  return new Promise((resolve, reject) => {
    const open = indexedDB.open('silentsuite-offline-queue')
    open.onsuccess = () => {
      const db = open.result
      const tx = db.transaction('mutations', 'readwrite')
      for (const row of rows) tx.objectStore('mutations').put(row)
      tx.oncomplete = () => { db.close(); resolve() }
      tx.onerror = () => { db.close(); reject(tx.error) }
    }
  })
}

beforeEach(async () => {
  await _resetForTests()
  await resetDataCache()
  await clearAll()
  await ensureFingerprint(ACCOUNT, getAccountEpoch())
  expect(await ensureEncryptedEnvelope(getAccountEpoch())).toBe(true)
})

describe('B4: the refresh reads the queue without changing it', () => {
  it('leaves the raw store byte-identical, legacy plaintext rows of two accounts included', async () => {
    await enqueue({ type: 'delete', collectionType: 'tasks', collectionUid: 'list-1', itemUid: 'task-1' }, guard())
    const legacy = (id: string, accountFingerprint: string) => ({
      id, accountFingerprint, type: 'update', collectionType: 'calendar', collectionUid: 'cal-1', itemUid: `item-${id}`,
      content: 'BEGIN:VCALENDAR', status: 'pending', retries: 0, createdAt: 1,
    })
    await putRaw([legacy('legacy-a', ACCOUNT), legacy('legacy-b', OTHER)])
    const before = JSON.stringify(await rawStore())

    const seen = await readQueueProjection(guard())

    expect(JSON.stringify(await rawStore())).toBe(before)
    // Only this account's rows, the legacy one kept as pending work so its row stays protected.
    expect(seen.map(entry => entry.itemUid).sort()).toEqual(['item-legacy-a', 'task-1'])
  })
})

describe('B6, B9: a type stops at a failure, membership change or oversized listing', () => {
  it('records a network failure as a code and stops only that type, without other effects', () => {
    const run = createRefreshRun(['calendar', 'tasks'])
    run.host.failed('etebase.vevent', Object.assign(new Error('x'), { name: 'NetworkError' }))
    expect(run.host.stopped('etebase.vevent')).toBe(true)
    expect(run.host.stopped('etebase.vtodo')).toBe(false)
    expect(run.result().code).toBe('network')
    expect(run.result().types.calendar.state).toBe('failed')
  })

  it('ends the whole run as "session expired" on a refused session (no renewal in the refresh document)', () => {
    const run = createRefreshRun(['calendar', 'tasks'])
    run.host.failed('etebase.vevent', Object.assign(new Error('x'), { name: 'UnauthorizedError' }))
    expect(run.host.stopped('etebase.vevent')).toBe(true)
    expect(run.host.stopped('etebase.vtodo')).toBe(true)
    expect(run.result().code).toBe('session_expired')
    expect(run.result().types.calendar.state).toBe('failed')
  })

  it.each([['key_pin', 'CollectionKeyPinError'], ['storage_full', 'QuotaExceededError'], ['inactive', 'PaymentRequiredError'], ['failed', 'Error']])(
    'ends the whole run on %s', (code, name) => {
      const run = createRefreshRun(['calendar', 'tasks'])
      run.host.failed('etebase.vevent', Object.assign(new Error('x'), { name }))
      expect(run.halted()).toBe(true)
      expect(run.host.stopped('etebase.vtodo')).toBe(true)
      expect(run.result().code).toBe(code)
    })

  it('stops a type whose membership changed and one whose listing was too large', () => {
    const run = createRefreshRun(['calendar', 'contacts', 'tasks'])
    run.host.membershipChanged('etebase.vcard')
    run.host.failed('etebase.vtodo', { name: 'SyncListingTooLargeError' })
    complete(run, 'calendar', 'rev-1')
    complete(run, 'tasks', 'rev-2')
    const { code, types } = run.result()
    expect(types.contacts.state).toBe('membership_changed')
    expect(types.tasks.state).toBe('too_large')
    expect(types.calendar.state).toBe('ok')
    expect(code).toBe('membership_changed')
    expect(run.host.stopped('etebase.vcard')).toBe(true)
  })

  it('treats types outside the eligible set as not eligible and never writable', () => {
    const run = createRefreshRun([])
    expect(run.host.stopped('etebase.vevent')).toBe(true)
    expect(run.result().code).toBe('not_eligible')
  })

  it('maps failures to fixed codes only', () => {
    expect(classifyFailure({ name: 'CollectionKeyPinError' })).toBe('key_pin')
    expect(classifyFailure({ name: 'QuotaExceededError' })).toBe('storage_full')
    expect(classifyFailure({ name: 'NetworkError', message: 'private detail' })).toBe('network')
    expect(classifyFailure(new Error('anything'))).toBe('failed')
  })
})

describe('B7: reminders only from a complete poll with two positive signals', () => {
  it('allows the replacement after a complete, committed poll with nothing omitted', () => {
    const run = createRefreshRun(['calendar'])
    complete(run, 'calendar', 'rev-1')
    expect(run.remindersReplaceable('calendar', 'install:3')).toBe(true)
  })

  it('refuses when an item was omitted as unreadable, the copy did not commit, nothing is stored, or the type stopped', () => {
    const omitted = createRefreshRun(['calendar'])
    omitted.host.omitted('etebase.vevent')
    complete(omitted, 'calendar', 'rev-1')
    expect(omitted.remindersReplaceable('calendar', 'install:3')).toBe(false)

    const uncommitted = createRefreshRun(['tasks'])
    complete(uncommitted, 'tasks', null)
    expect(uncommitted.remindersReplaceable('tasks', 'install:3')).toBe(false)

    const notStored = createRefreshRun(['tasks'])
    complete(notStored, 'tasks', 'rev-1')
    expect(notStored.remindersReplaceable('tasks', '')).toBe(false)

    const capped = createRefreshRun(['calendar'])
    capped.host.failed('etebase.vevent', { name: 'SyncListingTooLargeError' })
    complete(capped, 'calendar', 'rev-1')
    expect(capped.remindersReplaceable('calendar', 'install:3')).toBe(false)

    const contacts = createRefreshRun(['contacts'])
    complete(contacts, 'contacts', 'rev-1')
    expect(contacts.remindersReplaceable('contacts' as 'calendar', 'install:3')).toBe(false)
  })

  it('refuses every type once any failure was recorded in the run', () => {
    const run = createRefreshRun(['calendar', 'tasks'])
    complete(run, 'calendar', 'rev-1')
    run.host.failed('etebase.vtodo', { name: 'NetworkError' })
    expect(run.remindersReplaceable('calendar', 'install:3')).toBe(false)
  })

  it('a capped listing is recorded as too large without failing the run, and an uncommitted type stays partial', () => {
    const run = createRefreshRun(['calendar', 'tasks'])
    run.host.failed('etebase.vevent', { name: 'SyncListingTooLargeError' })
    run.finish([{ domain: 'etebase.vevent', collections: ['c'] }, { domain: 'etebase.vtodo', collections: ['t'] }])
    const { code, types } = run.result()
    expect(types.calendar.state).toBe('too_large')
    expect(types.tasks.state).toBe('skipped')
    expect(code).toBe('too_large')
    expect(run.remindersReplaceable('tasks', 'install:3')).toBe(false)
  })

  it('ignores a commit that arrives after the type stopped', () => {
    const run = createRefreshRun(['calendar'])
    run.host.membershipChanged('etebase.vevent')
    complete(run, 'calendar', 'rev-1')
    expect(run.result().types.calendar.state).toBe('membership_changed')
    expect(run.remindersReplaceable('calendar', 'install:3')).toBe(false)
  })

  it('a type is complete only when every listing it started with finished and every write committed', () => {
    const started = [{ domain: 'etebase.vevent', collections: ['home', 'work'] }]
    const sibling = createRefreshRun(['calendar'])
    sibling.host.listed('etebase.vevent', ['home'])
    sibling.committed('etebase.vevent', 'rev-1')
    sibling.finish(started)
    expect(sibling.result().types.calendar.state).toBe('skipped')
    expect(sibling.remindersReplaceable('calendar', 'install:3')).toBe(false)

    const lateWrite = createRefreshRun(['calendar'])
    lateWrite.host.listed('etebase.vevent', ['home'])
    lateWrite.host.listed('etebase.vevent', ['work'])
    lateWrite.committed('etebase.vevent', 'rev-1')
    lateWrite.finish(started)
    expect(lateWrite.result().types.calendar.state).toBe('skipped')

    const whole = createRefreshRun(['calendar'])
    whole.host.listed('etebase.vevent', ['home'])
    whole.host.listed('etebase.vevent', ['work'])
    whole.committed('etebase.vevent', 'rev-1')
    whole.committed('etebase.vevent', 'rev-2')
    whole.finish(started)
    expect(whole.result()).toMatchObject({ code: 'ok', types: { calendar: { state: 'ok', pages: 2 } } })
    expect(whole.remindersReplaceable('calendar', 'install:3')).toBe(true)
  })
})

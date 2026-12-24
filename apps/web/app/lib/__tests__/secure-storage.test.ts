import 'fake-indexeddb/auto'
import { beforeEach, describe, expect, it } from 'vitest'
import { secureClear, secureGet, secureRemoveIfEqual, secureSet } from '../secure-storage'

describe('secureRemoveIfEqual', () => {
  beforeEach(async () => {
    await secureClear()
  })

  it('removes the key while it still holds the expected value', async () => {
    await secureSet('etebase_session', 'cancelled-session')
    await secureRemoveIfEqual('etebase_session', 'cancelled-session')
    expect(await secureGet('etebase_session')).toBeNull()
  })

  it('keeps a different value', async () => {
    await secureSet('etebase_session', 'newer-session')
    await secureRemoveIfEqual('etebase_session', 'cancelled-session')
    expect(await secureGet('etebase_session')).toBe('newer-session')
  })

  it('cannot remove a newer write issued after it, as a separate read then delete could', async () => {
    await secureSet('etebase_session', 'cancelled-session')
    const removal = secureRemoveIfEqual('etebase_session', 'cancelled-session')
    const newerWrite = secureSet('etebase_session', 'newer-session')
    await Promise.all([removal, newerWrite])
    expect(await secureGet('etebase_session')).toBe('newer-session')
  })

  it('keeps a newer write queued before it behind a pending cancelled write', async () => {
    const cancelledWrite = secureSet('etebase_session', 'cancelled-session')
    const newerWrite = secureSet('etebase_session', 'newer-session')
    await Promise.all([cancelledWrite, newerWrite])
    await secureRemoveIfEqual('etebase_session', 'cancelled-session')
    expect(await secureGet('etebase_session')).toBe('newer-session')
  })
})

/** Another tab's write or read of the stored session: straight to the store, not through this tab's queue. */
function inAnotherTab<T>(fn: (store: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    const open = indexedDB.open('silentsuite-secure', 1)
    open.onerror = () => reject(open.error)
    open.onsuccess = () => {
      const tx = open.result.transaction('keyval', 'readwrite')
      const req = fn(tx.objectStore('keyval'))
      tx.oncomplete = () => { open.result.close(); resolve(req.result) }
      tx.onerror = () => reject(tx.error)
    }
  })
}

describe('replaceSessionIfEqual (session renewal commit)', () => {
  it('replaces the durable session only while it is still the one read', async () => {
    const { replaceSessionIfEqual } = await import('../secure-storage')
    await secureClear()
    await secureSet('etebase_session', 'session-a', { persist: true })
    expect(await replaceSessionIfEqual('session-other', 'session-b', () => true)).toBe(false)
    expect(await secureGet('etebase_session')).toBe('session-a')
    expect(await replaceSessionIfEqual('session-a', 'session-b', () => false)).toBe(false)
    expect(await secureGet('etebase_session')).toBe('session-a')
    expect(await replaceSessionIfEqual('session-a', 'session-b', () => true)).toBe(true)
    expect(await secureGet('etebase_session')).toBe('session-b')
  })

  it('replaces this tab copy only while it is still the one read', async () => {
    const { replaceSessionIfEqual } = await import('../secure-storage')
    await secureClear()
    await secureSet('etebase_session', 'tab-a', { persist: false })
    expect(await replaceSessionIfEqual('tab-other', 'tab-b', () => true)).toBe(false)
    expect(await replaceSessionIfEqual('tab-a', 'tab-b', () => true)).toBe(true)
    expect(await secureGet('etebase_session')).toBe('tab-b')
  })

  it('with a confirmed account, stores its identity and keeps only purpose keys bound to it', async () => {
    const { replaceSessionIfEqual, secureGetSessionWithIdentity } = await import('../secure-storage')
    const before = { id: 7, loginVersion: 0, username: 'old@example.test' }
    const after = { id: 7, loginVersion: 1, username: 'new@example.test' }
    const reminder = { v: 1, generation: 'g', owner: 'billing-1', identity: before }
    await secureClear()
    await secureSet('etebase_session', 'session-a', { persist: true, owner: 'billing-1' })
    await inAnotherTab((store) => store.put(reminder, 'reminder-key-v1'))
    expect(await replaceSessionIfEqual('session-a', 'session-b', () => true, 'device', { owner: 'billing-1', identity: before })).toBe(true)
    expect(await secureGetSessionWithIdentity()).toEqual({ session: 'session-b', identity: before })
    expect(await inAnotherTab((store) => store.get('reminder-key-v1'))).toEqual(reminder)
    expect(await replaceSessionIfEqual('session-b', 'session-c', () => true, 'device', { owner: 'billing-1', identity: after })).toBe(true)
    expect(await secureGetSessionWithIdentity()).toEqual({ session: 'session-c', identity: after })
    expect(await inAnotherTab((store) => store.get('reminder-key-v1'))).toBeUndefined()
  })
})

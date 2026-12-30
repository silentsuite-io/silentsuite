// In the Android app the durable session also needs a secret that Android keeps outside the
// WebView profile. fake-indexeddb with the real secure-storage module; all data is synthetic.
import 'fake-indexeddb/auto'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const native = vi.hoisted(() => ({ answer: null as unknown, asked: 0, bridge: true }))
vi.mock('@/app/lib/android-bundle', () => ({ isAndroidBundle: true }))
vi.mock('@/app/lib/android-settings-channel', () => {
  class AndroidSettingsError extends Error { constructor(public code: string) { super(code) } }
  return {
    AndroidSettingsError,
    connectAndroidSettings: () => native.bridge ? {
      request: async () => {
        native.asked++
        if (typeof native.answer === 'string' && !/^[0-9a-f]{64}$/.test(native.answer)) throw new AndroidSettingsError(native.answer)
        return { secret: native.answer }
      },
      close: () => {},
    } : null,
  }
})

const KEY = 'etebase_session'
const WRAP_KEY = 'etebase_session_key'
const SESSION = 'SYNTHETIC-SAVED-SESSION-0123456789'
const SECRET = 'a1'.repeat(32)
type Stored = { v: number; iv: Uint8Array; ct: ArrayBuffer }

function rawStore<T>(mode: IDBTransactionMode, fn: (store: IDBObjectStore) => IDBRequest<T> | void): Promise<T | undefined> {
  return new Promise((resolve, reject) => {
    const open = indexedDB.open('silentsuite-secure', 1)
    open.onsuccess = () => {
      const db = open.result
      const tx = db.transaction('keyval', mode)
      const req = fn(tx.objectStore('keyval'))
      tx.oncomplete = () => { db.close(); resolve(req ? req.result : undefined) }
      tx.onerror = () => { db.close(); reject(tx.error) }
    }
    open.onerror = () => reject(open.error)
  })
}
const rawGet = (key: string) => rawStore<unknown>('readonly', s => s.get(key))

/** A new document: nothing of the last one stays in memory. */
async function load(answer: unknown = SECRET) {
  vi.resetModules()
  native.answer = answer
  const storage = await import('../secure-storage')
  const scope = await import('../session-scope')
  scope.setSessionScope('device', 'user-1')
  return storage
}
const save = async (storage: Awaited<ReturnType<typeof load>>, value = SESSION) =>
  storage.secureSet(KEY, value, { persist: true, owner: 'user-1' })

/** What the version before this one stored. */
async function storeAsBefore() {
  native.bridge = false
  await save(await load())
  native.bridge = true
  const stored = await rawGet(KEY) as Stored
  expect(stored.v).toBe(1)
  return stored
}

beforeEach(async () => {
  native.bridge = true
  await (await load()).secureClear()
  localStorage.clear()
  sessionStorage.clear()
  native.asked = 0
})

describe('durable session in the Android app', () => {
  it('needs the secret Android keeps, and opens again in a new document', async () => {
    await save(await load())
    const stored = await rawGet(KEY) as Stored
    expect(stored.v).toBe(2)
    // The whole profile, copied without Android's part, opens nothing.
    const key = await rawGet(WRAP_KEY) as CryptoKey
    expect(key.extractable).toBe(false)
    await expect(crypto.subtle.decrypt({ name: 'AES-GCM', iv: stored.iv as Uint8Array<ArrayBuffer> }, key, stored.ct)).rejects.toThrow()
    expect(JSON.stringify([await rawStore('readonly', s => s.getAll()), { ...localStorage }, { ...sessionStorage }])).not.toContain(SECRET)
    expect(await (await load()).secureGet(KEY)).toBe(SESSION)
    expect(await (await load('b2'.repeat(32))).secureGet(KEY)).toBeNull()
  })

  it('protects a copy of an earlier version on its first read, as the same write', async () => {
    const before = await storeAsBefore()
    expect(await (await load()).secureGet(KEY)).toBe(SESSION)
    await vi.waitFor(async () => expect((await rawGet(KEY) as Stored).v).toBe(2))
    const after = await rawGet(KEY) as Stored
    expect(Array.from(after.iv)).toEqual(Array.from(before.iv))
    expect(await rawGet('etebase_session_owner')).toBe('user-1')
    expect(await (await load()).secureGet(KEY)).toBe(SESSION)
  })

  it('leaves the copy of an earlier version readable on a phone that cannot protect it', async () => {
    await storeAsBefore()
    const storage = await load(null)
    expect(await storage.secureGet(KEY)).toBe(SESSION)
    await vi.waitFor(() => expect(native.asked).toBe(1))
    expect((await rawGet(KEY) as Stored).v).toBe(1)
    await save(storage, 'SYNTHETIC-NEXT')
    expect(await (await load(null)).secureGet(KEY)).toBe('SYNTHETIC-NEXT')
  })

  it('waits while Android cannot answer instead of reporting no session', async () => {
    await save(await load())
    const stored = await rawGet(KEY)
    const storage = await load('unavailable')
    const settled = vi.fn()
    const reads = [storage.secureGet(KEY), storage.secureGet(KEY, { storedOnly: true }), storage.secureGetSessionOf('user-1'),
      storage.secureGetSessionWithIdentity().then(saved => saved?.session)]
    for (const read of reads) void read.then(settled)
    await vi.waitFor(() => expect(native.asked).toBeGreaterThan(3))
    expect(settled).not.toHaveBeenCalled()
    expect(await rawGet(KEY)).toEqual(stored)
    native.answer = SECRET
    expect(await Promise.all(reads)).toEqual([SESSION, SESSION, SESSION, SESSION])
  })

  it('never holds up a sign-out for the secret', async () => {
    await save(await load())
    const storage = await load('unavailable')
    const departing = storage.readStoredSessionForSignOut('user-1')
    const cleared = storage.secureClear()
    expect(await departing).toBeNull()
    await cleared
    expect(await rawGet(KEY)).toBeUndefined()
    native.answer = SECRET
  })

  it('keeps a renewed session protected', async () => {
    const storage = await load()
    await save(storage)
    expect(await storage.replaceSessionIfEqual(SESSION, 'SYNTHETIC-RENEWED', () => true)).toBe(true)
    expect((await rawGet(KEY) as Stored).v).toBe(2)
    expect(await (await load()).secureGet(KEY)).toBe('SYNTHETIC-RENEWED')
  })

  it('reads in the background with the secret of that run and rewrites nothing', async () => {
    await storeAsBefore()
    let storage = await load()
    ;(await import('../android-session-secret')).provideAndroidSessionSecret(SECRET)
    expect(await storage.secureGet(KEY)).toBe(SESSION)
    await new Promise(resolve => setTimeout(resolve, 20))
    expect((await rawGet(KEY) as Stored).v).toBe(1)
    await save(storage)
    storage = await load('unavailable')
    ;(await import('../android-session-secret')).provideAndroidSessionSecret(SECRET)
    expect(await storage.secureGet(KEY)).toBe(SESSION)
  })
})

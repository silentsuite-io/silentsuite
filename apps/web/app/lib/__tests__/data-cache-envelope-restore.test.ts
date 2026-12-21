// @vitest-environment node
// After another tab's session end deleted the stored envelope key, a tab still signed in to the
// account seals held note text with its in-memory key and puts that key back, for that account and
// account epoch only, and only when the caller asks for it, as the held-text writer does. Node's
// realm, as the stored CryptoKey needs a structured clone. All data is synthetic.
import 'fake-indexeddb/auto'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { AccountBoundaryChangedError, bumpAccountEpoch, getAccountEpoch } from '@/app/lib/account-epoch'
import {
  CACHE_SCHEMA_VERSION,
  clearAll,
  ensureEncryptedEnvelope,
  ensureFingerprint,
  getMeta,
  openQueuePayload,
  sealQueuePayload,
  _resetForTests,
} from '../data-cache'

const ACCOUNT = 'synthetic restore account'
const OTHER = 'another synthetic account'
const BINDING = `${ACCOUNT}|notes|note-1`
const TEXT = 'synthetic note text'
/** What writeHeldNoteRecord passes, once the account's session ended here; every other seal passes nothing. */
const HELD = { putKeyBack: async () => true }

async function openCacheDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open('silentsuite-data-cache')
    request.onsuccess = () => resolve(request.result)
    request.onerror = () => reject(request.error)
  })
}

/** Runs one raw transaction on the cache database, as another tab would. */
async function inAnotherTab(stores: string[], work: (tx: IDBTransaction) => void): Promise<void> {
  const db = await openCacheDb()
  try {
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(stores, 'readwrite')
      work(tx)
      tx.oncomplete = () => resolve()
      tx.onerror = () => reject(tx.error)
      tx.onabort = () => reject(tx.error)
    })
  } finally {
    db.close()
  }
}

/** Another tab of the account ended its session: its clear empties the items, meta and crypto stores. */
function anotherTabEndedTheSession(): Promise<void> {
  return inAnotherTab(['items', 'meta', 'crypto'], (tx) => {
    for (const store of ['items', 'meta', 'crypto']) tx.objectStore(store).clear()
  })
}

/** Another account's sign-in in another tab took the cache, and has not stored a key yet. */
function anotherAccountTookTheCache(): Promise<void> {
  return inAnotherTab(['meta'], (tx) => {
    tx.objectStore('meta').put({ accountFingerprint: OTHER, cacheSchemaVersion: CACHE_SCHEMA_VERSION, lastInvalidatedAt: null }, 'singleton')
  })
}

async function storedKeys(): Promise<unknown[]> {
  const db = await openCacheDb()
  try {
    return await new Promise((resolve, reject) => {
      const request = db.transaction('crypto', 'readonly').objectStore('crypto').getAll()
      request.onsuccess = () => resolve(request.result)
      request.onerror = () => reject(request.error)
    })
  } finally {
    db.close()
  }
}

/** This tab, signed in: it confirmed the cache's account and holds the envelope key, stored too. */
async function signedInTab(): Promise<number> {
  const epoch = getAccountEpoch()
  expect(await ensureFingerprint(ACCOUNT, epoch)).toBe(true)
  expect(await ensureEncryptedEnvelope(epoch)).toBe(true)
  expect(await storedKeys()).toHaveLength(1)
  return epoch
}

/** A new page of the same account: nothing in memory, only what the device stored. */
async function reloadAndOpen(sealed: { iv: number[]; ct: number[] }) {
  await _resetForTests()
  bumpAccountEpoch()
  const epoch = getAccountEpoch()
  expect(await ensureFingerprint(ACCOUNT, epoch)).toBe(true)
  expect(await ensureEncryptedEnvelope(epoch)).toBe(true)
  return openQueuePayload(sealed, BINDING, epoch)
}

/** Makes each envelope-key put in the crypto store run `before` first. */
function onCryptoPut(before: () => void): () => void {
  const proto = IDBObjectStore.prototype
  const realPut = proto.put
  proto.put = function (this: IDBObjectStore, ...args: Parameters<IDBObjectStore['put']>) {
    if (this.name === 'crypto') before()
    return realPut.apply(this, args)
  }
  return () => { proto.put = realPut }
}

beforeEach(async () => {
  await _resetForTests()
  await new Promise<void>((resolve) => {
    const request = indexedDB.deleteDatabase('silentsuite-data-cache')
    request.onsuccess = () => resolve()
    request.onerror = () => resolve()
    request.onblocked = () => resolve()
  })
  bumpAccountEpoch()
})

let undoPut: (() => void) | null = null
afterEach(() => {
  undoPut?.()
  undoPut = null
})

describe('a seal after another tab\'s session end deleted the stored envelope key', () => {
  it('puts back no key this tab held for another account, once this tab signs in as this account', async () => {
    // Signed in as the other account here; another tab's end cleared the cache, and this tab, signed
    // out without clearing its memory, signs in as this account.
    const otherEpoch = getAccountEpoch()
    expect(await ensureFingerprint(OTHER, otherEpoch)).toBe(true)
    expect(await ensureEncryptedEnvelope(otherEpoch)).toBe(true)
    await anotherTabEndedTheSession()
    bumpAccountEpoch()
    const epoch = getAccountEpoch()
    expect(await ensureFingerprint(ACCOUNT, epoch)).toBe(true)
    // Precondition: the other account's key is still this tab's in-memory key (none is made and stored).
    expect(await ensureEncryptedEnvelope(epoch)).toBe(true)
    expect(await storedKeys()).toEqual([])

    expect(await sealQueuePayload(TEXT, BINDING, epoch, HELD)).toBeNull()
    expect(await storedKeys()).toEqual([])
  })

  it('puts no key back when the writer finds no record that the session ended here', async () => {
    const epoch = await signedInTab()
    await anotherTabEndedTheSession()
    expect(await ensureFingerprint(ACCOUNT, epoch)).toBe(true)

    expect(await sealQueuePayload(TEXT, BINDING, epoch, { putKeyBack: async () => false })).toBeNull()
    expect(await storedKeys()).toEqual([])
    // The control: the same seal, once the record is there.
    expect(await sealQueuePayload(TEXT, BINDING, epoch, HELD)).not.toBeNull()
    expect(await storedKeys()).toHaveLength(1)
  })

  it('seals with this tab\'s key and puts it back, so the text opens after a reload', async () => {
    const epoch = await signedInTab()
    await anotherTabEndedTheSession()
    expect(await storedKeys()).toEqual([])
    // The writer confirms the cache's account first, as every seal path does.
    expect(await ensureFingerprint(ACCOUNT, epoch)).toBe(true)

    const sealed = await sealQueuePayload(TEXT, BINDING, epoch, HELD)

    expect(sealed).not.toBeNull()
    expect(await storedKeys()).toHaveLength(1)
    expect((await getMeta())?.accountFingerprint).toBe(ACCOUNT)
    expect(await reloadAndOpen(sealed!)).toMatchObject({ kind: 'opened', plaintext: TEXT })
  })

  it('seals with the key another tab of the account put back first, and leaves that key stored', async () => {
    const epoch = await signedInTab()
    await anotherTabEndedTheSession()
    expect(await ensureFingerprint(ACCOUNT, epoch)).toBe(true)
    // Another tab of the account puts its key back after this seal read that none is stored, and before
    // this tab's own put: its transaction is queued right behind that read, ahead of the put.
    const theirs = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt'])
    const other = await openCacheDb()
    const proto = IDBObjectStore.prototype
    const realGet = proto.get
    let raced = false
    let storedKeyRead: IDBRequest | null = null
    proto.get = function (this: IDBObjectStore, ...args: Parameters<IDBObjectStore['get']>) {
      const request = realGet.apply(this, args)
      if (!raced && this.name === 'crypto' && this.transaction.mode === 'readonly') {
        raced = true
        storedKeyRead = request
        other.transaction('crypto', 'readwrite').objectStore('crypto').put(theirs, 'envelope-key')
      }
      return request
    }
    let sealed: Awaited<ReturnType<typeof sealQueuePayload>>
    try {
      sealed = await sealQueuePayload(TEXT, BINDING, epoch, HELD)
    } finally {
      proto.get = realGet
      other.close()
    }

    expect(raced).toBe(true)
    // The precondition: this seal's read found no stored key, so the put-back ran and met theirs.
    expect((storedKeyRead as IDBRequest | null)?.result).toBeUndefined()
    expect(sealed).not.toBeNull()
    // Sealed with their key, which stays the one stored: records sealed under it still open.
    const plain = await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: Uint8Array.from(sealed!.iv), additionalData: new TextEncoder().encode(BINDING) },
      theirs,
      Uint8Array.from(sealed!.ct),
    )
    expect(new TextDecoder().decode(plain)).toBe(TEXT)
    expect(await storedKeys()).toHaveLength(1)
    expect(await reloadAndOpen(sealed!)).toMatchObject({ kind: 'opened', plaintext: TEXT })
  })

  it('puts nothing back for a seal whose caller does not ask, as an ordinary note save does, and seals nothing', async () => {
    const epoch = await signedInTab()
    await anotherTabEndedTheSession()
    expect(await ensureFingerprint(ACCOUNT, epoch)).toBe(true)

    expect(await sealQueuePayload(TEXT, BINDING, epoch)).toBeNull()
    expect(await sealQueuePayload(TEXT, BINDING, epoch, {})).toBeNull()

    expect(await storedKeys()).toEqual([])
    // The held-text writer's seal of the same note still puts it back.
    expect(await sealQueuePayload(TEXT, BINDING, epoch, HELD)).not.toBeNull()
    expect(await storedKeys()).toHaveLength(1)
  })

  it('puts nothing back while the cache belongs to another account, and seals nothing', async () => {
    const epoch = await signedInTab()
    await anotherTabEndedTheSession()
    expect(await ensureFingerprint(ACCOUNT, epoch)).toBe(true)
    await anotherAccountTookTheCache()

    expect(await sealQueuePayload(TEXT, BINDING, epoch, HELD)).toBeNull()

    expect(await storedKeys()).toEqual([])
    expect((await getMeta())?.accountFingerprint).toBe(OTHER)
  })

  it('puts nothing back while the cache names no account, and seals nothing', async () => {
    const epoch = await signedInTab()
    await anotherTabEndedTheSession()

    expect(await sealQueuePayload(TEXT, BINDING, epoch, HELD)).toBeNull()

    expect(await storedKeys()).toEqual([])
    expect(await getMeta()).toBeNull()
  })

  it('puts nothing back for an account epoch in which this tab did not confirm the cache\'s account', async () => {
    await signedInTab()
    await anotherTabEndedTheSession()
    // A new account boundary in this tab; its key stays in memory, as no clear of its own ran.
    const later = bumpAccountEpoch()
    await inAnotherTab(['meta'], (tx) => {
      tx.objectStore('meta').put({ accountFingerprint: ACCOUNT, cacheSchemaVersion: CACHE_SCHEMA_VERSION, lastInvalidatedAt: null }, 'singleton')
    })

    expect(await sealQueuePayload(TEXT, BINDING, later, HELD)).toBeNull()

    expect(await storedKeys()).toEqual([])
  })

  it('puts nothing back for a seal that is not this account\'s note text, which the ended queue refuses', async () => {
    const epoch = await signedInTab()
    await anotherTabEndedTheSession()
    expect(await ensureFingerprint(ACCOUNT, epoch)).toBe(true)

    for (const binding of [`${ACCOUNT}|tasks|task-1`, `${ACCOUNT}|contacts|contact-1`, `${OTHER}|notes|note-1`, `x|${ACCOUNT}|notes|note-1`]) {
      expect(await sealQueuePayload(TEXT, binding, epoch, HELD)).toBeNull()
    }

    expect(await storedKeys()).toEqual([])
    // This account's note text still puts it back.
    expect(await sealQueuePayload(TEXT, BINDING, epoch, HELD)).not.toBeNull()
    expect(await storedKeys()).toHaveLength(1)
  })

  it('puts nothing back for a caller that names no account epoch', async () => {
    const epoch = await signedInTab()
    await anotherTabEndedTheSession()
    expect(await ensureFingerprint(ACCOUNT, epoch)).toBe(true)

    expect(await sealQueuePayload(TEXT, BINDING, undefined, HELD)).toBeNull()

    expect(await storedKeys()).toEqual([])
  })

  it('takes the put back when the account epoch moves before it commits', async () => {
    const epoch = await signedInTab()
    await anotherTabEndedTheSession()
    expect(await ensureFingerprint(ACCOUNT, epoch)).toBe(true)
    let moved = false
    undoPut = onCryptoPut(() => {
      if (!moved) bumpAccountEpoch()
      moved = true
    })

    await expect(sealQueuePayload(TEXT, BINDING, epoch, HELD)).rejects.toBeInstanceOf(AccountBoundaryChangedError)

    expect(moved).toBe(true)
    expect(await storedKeys()).toEqual([])
  })

  it('refuses a caller whose account epoch already moved on', async () => {
    const epoch = await signedInTab()
    await anotherTabEndedTheSession()
    expect(await ensureFingerprint(ACCOUNT, epoch)).toBe(true)
    bumpAccountEpoch()

    await expect(sealQueuePayload(TEXT, BINDING, epoch, HELD)).rejects.toBeInstanceOf(AccountBoundaryChangedError)

    expect(await storedKeys()).toEqual([])
  })

  it('puts nothing back after this tab\'s own clear, which forgets its key', async () => {
    const epoch = await signedInTab()
    await clearAll()
    expect(await ensureFingerprint(ACCOUNT, epoch)).toBe(true)

    expect(await sealQueuePayload(TEXT, BINDING, epoch, HELD)).toBeNull()

    expect(await storedKeys()).toEqual([])
  })
})

import { z } from 'zod'
import { collectionKeyFingerprints, getAccountFingerprint, type restoreSession } from '@silentsuite/core'
import { AccountBoundaryChangedError } from './account-epoch'
import { withAccountStorageGuard } from './account-storage-guard'
import { requireStoredPins } from './data-cache'
import type { OfflineAccess } from './offline-admission'
import { offlineDatabase } from './offline-generation'

type Account = Awaited<ReturnType<typeof restoreSession>>
type Manager = ReturnType<Account['getCollectionManager']>
type Collection = ReturnType<Manager['cacheLoad']>
type Item = ReturnType<ReturnType<Manager['getItemManager']>['cacheLoad']>
type Sealed = Awaited<ReturnType<OfflineAccess['seal']>>
type Head = { revision: string; sealed: Sealed | null }

const id = z.string().min(1)
const ref = z.object({ uid: id, etag: id, row: z.string().uuid() })
const manifest = z.object({
  format: z.literal('etebase-0.43.1/v1'),
  domain: id,
  syncedAt: z.number().int().nonnegative(),
  // Reduced to collections the server returns unreadable; the others wait for the next full write.
  partial: z.literal(true).optional(),
  collections: z.array(ref.extend({ cursor: id.regex(/\S/).nullable(), items: z.array(ref) })),
})
type Manifest = z.infer<typeof manifest>
type Ref = z.infer<typeof ref>

export interface AcceptedCollection {
  collection: Collection
  items: readonly Item[]
  /** Only the item-list response can supply this cursor, never collection.stoken. */
  previous: string | null
  next: string | null
  done: boolean
  /** A rejected cursor forced a replacement of this collection from null. */
  snapshot?: boolean
}

export type AcceptedSnapshot = {
  applied: boolean
  pages: readonly AcceptedCollection[]
} & (
  | { kind: 'full'; expectedCollectionUids: readonly string[] }
  | { kind: 'delta' }
)

function check(condition: unknown): asserts condition {
  if (!condition) throw new Error('Incomplete or stale offline snapshot')
}

function active(access: OfflineAccess) {
  if (!access.current()) throw new AccountBoundaryChangedError()
}

// One short-lived connection per transaction. A pending delete must never
// wait for slow SDK decoding, encryption or a suspended page between calls.
async function transaction(
  access: OfflineAccess, mode: IDBTransactionMode, run: (store: IDBObjectStore) => void,
) {
  active(access)
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open(offlineDatabase(access.generation), 1)
    request.onupgradeneeded = () => {
      if (!access.current()) return request.transaction!.abort()
      request.result.createObjectStore('records').add(access.generation, 'generation')
    }
    request.onerror = () => reject(request.error)
    request.onsuccess = () => resolve(request.result)
  })
  db.onversionchange = () => db.close()
  try {
    active(access)
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction('records', mode)
      const store = tx.objectStore('records')
      tx.oncomplete = () => resolve()
      tx.onabort = () => reject(tx.error ?? new Error('Offline transaction cancelled'))
      const fence = store.get('generation')
      fence.onsuccess = () => {
        if (fence.result !== access.generation || !access.current()) return tx.abort()
        try {
          if (mode === 'readwrite') withAccountStorageGuard(store, access.current, () => run(store))
          else run(store)
        } catch { tx.abort() }
      }
    })
    active(access)
  } finally { db.close() }
}

// Group a domain for atomic replacement. Anyone with the public generation
// can guess its type. Replaying a whole older slot can also roll it back.
async function slotFor(access: OfflineAccess, domain: string) {
  const bytes = new TextEncoder().encode(JSON.stringify([access.generation, domain]))
  return Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)), n => n.toString(16).padStart(2, '0')).join('')
}

async function headFor(access: OfflineAccess, slot: string) {
  let read!: IDBRequest<Head | undefined>
  await transaction(access, 'readonly', store => { read = store.get(slot) })
  return read.result
}

async function decode(access: OfflineAccess, domain: string, head: Head) {
  check(head.sealed)
  const bytes = await access.open('manifest/' + head.revision, head.sealed)
  const parsed = manifest.parse(JSON.parse(new TextDecoder().decode(bytes)))
  check(parsed.domain === domain)
  check(new Set(parsed.collections.map(c => c.uid)).size === parsed.collections.length)
  for (const c of parsed.collections) {
    check(c.cursor !== null || c.items.length === 0)
    check(new Set(c.items.map(i => i.uid)).size === c.items.length)
  }
  return parsed
}

async function pins(access: OfflineAccess, account: Account, collections: Collection[]) {
  active(access)
  check(getAccountFingerprint(account) === access.profile)
  const expected = collectionKeyFingerprints(account, collections)
  check(expected.size === collections.length)
  await requireStoredPins(access.profile, expected)
  active(access)
}

async function verify(value: Collection | Item, expected: Ref) {
  check(value.uid === expected.uid && value.etag === expected.etag && value.verify())
  const item = 'item' in value ? value.item : value
  check(item.encryptedItem.lastEtag === value.etag && !item.isMissingContent)
  const meta = value.getMeta()
  // SDK verification alone authenticates metadata, not every content chunk.
  const content = await value.getContent()
  return { etag: expected.etag, meta, content }
}

export type VerifiedItems = Map<Item, Awaited<ReturnType<typeof verify>>>

export interface OfflineSnapshot {
  verified?: VerifiedItems
  syncedAt: number
  partial?: true
  collections: { collection: Collection; items: Item[]; cursor: string | null }[]
}

/** A missing or unreadable snapshot requires a full refresh at this revision. */
export async function readOfflineSnapshot(
  access: OfflineAccess, account: Account, domain: string, forDisplay = false,
): Promise<{ revision: string | null; snapshot: OfflineSnapshot | null }> {
  const slot = await slotFor(access, domain)
  const head = await headFor(access, slot)
  if (!head) return { revision: null, snapshot: null }
  const revision = head.revision
  if (!head.sealed) return { revision, snapshot: null }
  try {
    const saved = await decode(access, domain, head)
    const reads = new Map<string, IDBRequest<Sealed>>()
    await transaction(access, 'readonly', store => {
      const current = store.get(slot)
      current.onsuccess = () => {
        if (current.result?.revision !== revision) return store.transaction.abort()
        for (const c of saved.collections) {
          for (const { row } of [c, ...c.items]) reads.set(row, store.get([slot, row]))
        }
      }
    })
    const open = (r: Ref) => access.open('record/' + r.row, reads.get(r.row)!.result)
    const manager = account.getCollectionManager()
    const verified: VerifiedItems | undefined = forDisplay ? new Map() : undefined
    const collections: OfflineSnapshot['collections'] = []
    for (const c of saved.collections) {
      const collection = manager.cacheLoad(await open(c))
      check(!collection.isDeleted && collection.getCollectionType() === domain)
      await verify(collection, c)
      collections.push({ collection, items: [], cursor: c.cursor })
    }
    await pins(access, account, collections.map(c => c.collection))
    for (const [index, c] of saved.collections.entries()) {
      const target = collections[index]!
      const items = manager.getItemManager(target.collection)
      for (const r of c.items) {
        const item = items.cacheLoad(await open(r))
        check(!item.isDeleted && item.collectionUid === c.uid)
        const decoded = await verify(item, r)
        verified?.set(item, decoded)
        target.items.push(item)
      }
    }
    check((await headFor(access, slot))?.revision === revision)
    active(access)
    return { revision, snapshot: { syncedAt: saved.syncedAt, collections, verified, ...(saved.partial && { partial: saved.partial }) } }
  } catch {
    active(access)
    return { revision, snapshot: null }
  }
}

function reference(value: Collection | Item): Ref {
  return { uid: value.uid, etag: value.etag, row: crypto.randomUUID() }
}

// Freeze every accepted SDK object before yielding. The live object may be
// edited as soon as the sync callback returns.
function capture(manager: Manager, domain: string, batch: AcceptedSnapshot) {
  check(batch.applied && domain.length > 0)
  const uids = new Set(batch.pages.map(p => p.collection.uid))
  check(uids.size === batch.pages.length)
  if (batch.kind === 'full') {
    const expected = new Set(batch.expectedCollectionUids)
    check(expected.size === batch.expectedCollectionUids.length && expected.size === uids.size && [...expected].every(uid => uids.has(uid)))
  } else check(uids.size > 0)
  return batch.pages.map(({ collection, items, previous, next, done, snapshot }) => {
    check(done && (batch.kind === 'delta' || previous === null))
    // The server returns null only when listing from the start with no
    // items yet. An empty delta from an existing cursor retains that cursor.
    check(next === null ? (snapshot || previous === null) && items.length === 0 : next.trim())
    check(!collection.isDeleted && collection.getCollectionType() === domain)
    check(new Set(items.map(item => item.uid)).size === items.length)
    const itemManager = manager.getItemManager(collection)
    return {
      ref: reference(collection), previous, next, snapshot,
      bytes: Uint8Array.from(manager.cacheSave(collection, { saveContent: true })),
      items: items.map(item => {
        check(item.collectionUid === collection.uid)
        return { ref: reference(item), bytes: Uint8Array.from(itemManager.cacheSave(item, { saveContent: true })) }
      }),
    }
  })
}

/** Only call after successful apply of all pages in the group. On rejection
 * stop this persistence chain until a fresh read or full sync. */
export async function commitOfflineSnapshot(
  access: OfflineAccess, account: Account, domain: string, revision: string | null, batch: AcceptedSnapshot,
) {
  return prepareOfflineSnapshot(access, account, domain, batch)(revision)
}

/** Capture now, enqueue only after projection succeeds. A full write keeps the saved copy of the
 * collections in `keep`: the server returns them unreadable, so theirs may be the last one. */
export function prepareOfflineSnapshot(
  access: OfflineAccess, account: Account, domain: string, batch: AcceptedSnapshot, keep: ReadonlySet<string> = new Set(),
) {
  active(access)
  const pages = capture(account.getCollectionManager(), domain, batch)
  const full = batch.kind === 'full'
  return (revision: string | null) => persist(access, account, domain, revision, full, pages, keep)
}

async function persist(
  access: OfflineAccess, account: Account, domain: string, revision: string | null, full: boolean, pages: ReturnType<typeof capture>,
  keep: ReadonlySet<string>,
) {
  const manager = account.getCollectionManager()
  const slot = await slotFor(access, domain)
  const before = await headFor(access, slot)
  check((before?.revision ?? null) === revision)
  const previous = !full && before ? await decode(access, domain, before) : null
  check(full || (previous && !previous.partial))
  const kept = full ? await retained(access, domain, before, keep) : null
  const collections = new Map((previous ?? kept)?.collections.map(c => [c.uid, c]))
  const rows = new Map<string, Sealed>()
  const removed: string[] = kept?.removed ?? []
  const loaded = pages.map(p => manager.cacheLoad(p.bytes))
  await pins(access, account, loaded)
  for (const [index, page] of pages.entries()) {
    const collection = loaded[index]!
    await verify(collection, page.ref)
    const prior = collections.get(collection.uid)
    // Membership changes require a full replacement. A known collection
    // with a null cursor can receive its first item from the start.
    check(full || (prior && prior.cursor === page.previous))
    if (prior) removed.push(prior.row)
    rows.set(page.ref.row, await access.seal('record/' + page.ref.row, page.bytes))
    if (page.snapshot && prior) for (const r of prior.items) removed.push(r.row)
    const items = new Map(page.snapshot ? [] : prior?.items.map(r => [r.uid, r]))
    const itemManager = manager.getItemManager(collection)
    for (const { ref, bytes } of page.items) {
      const item = itemManager.cacheLoad(bytes)
      await verify(item, ref)
      const old = items.get(ref.uid)
      if (old) removed.push(old.row)
      if (item.isDeleted) items.delete(ref.uid)
      else {
        items.set(ref.uid, ref)
        rows.set(ref.row, await access.seal('record/' + ref.row, bytes))
      }
    }
    collections.set(collection.uid, { ...page.ref, cursor: page.next, items: [...items.values()] })
  }
  const next = crypto.randomUUID()
  const data: Manifest = { format: 'etebase-0.43.1/v1', domain, syncedAt: Date.now(), collections: [...collections.values()] }
  const sealed = await access.seal('manifest/' + next, new TextEncoder().encode(JSON.stringify(data)))

  // Staging is private to memory. IDB serializes writers and discards all
  // changes on interruption or quota failure, including the cursor advance.
  await transaction(access, 'readwrite', store => {
    const current = store.get(slot)
    current.onsuccess = () => {
      if ((current.result?.revision ?? null) !== revision || !access.current()) return store.transaction.abort()
      try {
        if (full && !kept) store.delete(IDBKeyRange.bound([slot], [slot, []]))
        else for (const row of removed) store.delete([slot, row])
        for (const [row, value] of rows) store.add(value, [slot, row])
        store.put({ revision: next, sealed }, slot)
        store.getKey('generation').onsuccess = () => { if (!access.current()) store.transaction.abort() }
      } catch { store.transaction.abort() }
    }
  })
  return next
}

/** What a saved copy holds of the collections in `keep`, with the rows of all others, or null when it holds none. */
async function retained(access: OfflineAccess, domain: string, head: Head | undefined, keep: ReadonlySet<string>) {
  if (!head?.sealed || !keep.size) return null
  try {
    const saved = await decode(access, domain, head)
    const collections = saved.collections.filter(c => keep.has(c.uid))
    if (!collections.length) return null
    return { saved, collections, removed: saved.collections.filter(c => !keep.has(c.uid)).flatMap(c => [c.row, ...c.items.map(i => i.row)]) }
  } catch {
    // An unreadable copy has nothing worth keeping.
    active(access)
    return null
  }
}

// Revocation supersedes even a newer revision written by another tab.
// The transaction still checks the account and generation before deleting.
// Collections in `keep` stay saved, in a copy marked partial.
export async function discardOfflineSnapshot(
  access: OfflineAccess, domain: string, fence?: string, keep?: ReadonlySet<string>,
): Promise<string | null> {
  const slot = await slotFor(access, domain)
  for (let attempt = 0; ; attempt++) {
    const revision = fence ?? crypto.randomUUID()
    const head = keep?.size ? await headFor(access, slot) : undefined
    const rest = await retained(access, domain, head, keep ?? new Set())
    const manifest = rest && await access.seal('manifest/' + revision,
      new TextEncoder().encode(JSON.stringify({ ...rest.saved, collections: rest.collections, partial: true })))
    let superseded = false
    await transaction(access, 'readwrite', store => {
      const current = store.get(slot)
      current.onsuccess = () => {
        if (rest && current.result?.revision !== head!.revision) {
          superseded = true
          return
        }
        if (rest) {
          for (const row of rest.removed) store.delete([slot, row])
          store.put({ revision, sealed: manifest }, slot)
          return
        }
        store.delete(IDBKeyRange.bound([slot], [slot, []]))
        // After replay, fence a competing initial fill that started with no head.
        if (fence) store.put({ revision: fence, sealed: null }, slot)
        else store.delete(slot)
      }
    })
    if (!superseded) return rest ? revision : fence ?? null
    // Another tab keeps writing. Fail like a lost transaction instead of erasing what it saved.
    check(attempt < 4)
  }
}

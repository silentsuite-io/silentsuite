import type { EnqueuedEntry } from '@/app/lib/offline-queue'

/**
 * Items whose open editor says itself when an edit of them is queued on this device. The shared
 * "Saved offline" toast skips those edits, so the same message is not shown twice; any other
 * queued change still shows it. In memory, this tab only.
 */
const quietItems = new Map<string, number>()

/**
 * Items whose queued delete is sent at once while this device is online (a move whose answer was
 * lost), so "Saved offline" would be wrong for it.
 */
const quietDeletes = new Map<string, number>()

function itemKey(collectionType: EnqueuedEntry['collectionType'], itemUid: string): string {
  return `${collectionType}/${itemUid}`
}

function claim(claims: Map<string, number>, key: string): () => void {
  claims.set(key, (claims.get(key) ?? 0) + 1)
  let released = false
  return () => {
    if (released) return
    released = true
    const left = (claims.get(key) ?? 1) - 1
    if (left > 0) claims.set(key, left)
    else claims.delete(key)
  }
}

/** Claims the item while its editor is open; the returned function lets go, once. */
export function quietOfflineToastFor(collectionType: EnqueuedEntry['collectionType'], itemUid: string): () => void {
  return claim(quietItems, itemKey(collectionType, itemUid))
}

/** Claims a delete of the item while it is queued to be sent at once; the returned function lets go, once. */
export function quietOfflineToastForDelete(collectionType: EnqueuedEntry['collectionType'], itemUid: string): () => void {
  return claim(quietDeletes, itemKey(collectionType, itemUid))
}

/**
 * Whether this queued change is claimed: an update of an item an editor claimed, or a delete of
 * an item claimed for its delete. A create or a move is never claimed.
 */
export function isOfflineToastQuietFor(entry: EnqueuedEntry): boolean {
  if (entry.type === 'private-links' && navigator.onLine) return true
  if (entry.itemUid === undefined) return false
  const key = itemKey(entry.collectionType, entry.itemUid)
  if (entry.type === 'delete') return quietDeletes.has(key)
  if (entry.type !== 'update' && entry.type !== 'sealed-update') return false
  return quietItems.has(key)
}

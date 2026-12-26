import { itemKey } from '@silentsuite/core/utils/ical-parser'
import type { ImportFacts } from '@/app/lib/import-report'
import { useEtebaseStore } from '@/app/stores/use-etebase-store'

type Identified = Parameters<typeof itemKey>[0]

const UNSAFE_UID = /[\u0000-\u001f\u007f]/

async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text))
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('')
}

/**
 * Gives every item of the selection a UID that is unique within it. The first item with an
 * explicit (nonempty, control-free) UID keeps it; a missing or unsafe UID, or a repeat, gets
 * `import-<sha256 of the item text>-<n>` with the smallest n no explicit or assigned UID uses,
 * so the same file maps to the same UIDs on every import. Changed dates of one series share its UID.
 */
export async function assignImportUids<T extends Identified>(items: { item: T; text: string }[]): Promise<T[]> {
  const explicit = (uid: string) => uid !== '' && !UNSAFE_UID.test(uid)
  const reserved = new Set(items.map(({ item }) => item.uid).filter(explicit))
  const assigned = new Set<string>()
  const result: T[] = []
  for (const { item, text } of items) {
    let uid = item.uid
    if (!explicit(uid) || assigned.has(itemKey(item))) {
      const hash = await sha256Hex(text)
      let n = 1
      while (reserved.has(`import-${hash}-${n}`) || assigned.has(`import-${hash}-${n}`)) n++
      uid = `import-${hash}-${n}`
      assigned.add(uid)
    }
    assigned.add(itemKey({ ...item, uid }))
    result.push({ ...item, uid })
  }
  return result
}

/**
 * Leaves out the items the target collection already has on the server, and repeats within the
 * selection; what is saved is never overwritten. Items without a key always stay. Null when the
 * collection could not be read: then nothing may be written.
 */
export async function withoutStored<T>(
  type: 'calendar' | 'tasks',
  collectionId: string,
  items: T[],
  keyOf: (item: T) => string | undefined,
  facts: ImportFacts,
): Promise<{ fresh: T[]; skipped: number } | null> {
  const etebase = useEtebaseStore.getState()
  const collectionUid = etebase.resolveCollectionUid(type, collectionId)
  // Without a target nothing can be stored yet; the import itself then reports what was not saved.
  if (!collectionUid || items.every((item) => keyOf(item) === undefined)) return { fresh: items, skipped: 0 }
  const stored = await etebase.readCollectionUids(type, collectionUid, facts)
  if (!stored) return null
  const known = new Set(stored)
  const fresh = items.filter((item) => {
    const key = keyOf(item)
    if (key === undefined) return true
    if (known.has(key)) return false
    known.add(key)
    return true
  })
  return { fresh, skipped: items.length - fresh.length }
}

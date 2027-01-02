import { itemKey, type VEvent } from '@silentsuite/core/utils/ical-parser'

type Identified = Parameters<typeof itemKey>[0] & { overrides?: string[][] }

const UNSAFE_UID = /[\u0000-\u001f\u007f]/

/** Whether an item brings a usable UID of its own. */
export const hasUid = ({ uid }: Pick<Identified, 'uid'>): boolean => uid !== '' && !UNSAFE_UID.test(uid)

export async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text))
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('')
}

// Overrides retain nested components such as alarms with their own UIDs.
function mapOverride(block: string[], mapLine: (line: string) => string | null): string[] {
  let depth = 0
  return block.flatMap(line => {
    if (/^BEGIN:/i.test(line)) depth++
    else if (/^END:/i.test(line)) depth--
    else if (depth === 1) {
      const replacement = mapLine(line)
      return replacement === null ? [] : [replacement]
    }
    return [line]
  })
}

// A writer can refresh DTSTAMP on every export. Ignore it only for identifying
// repeated UIDs, keeping the original timestamps on the saved event.
export function calendarImportIdentity(event: VEvent): string {
  if (event.detachedSource) return event.detachedSource
  if (!event.uid || UNSAFE_UID.test(event.uid)) return JSON.stringify(event)
  const stamp = /^DTSTAMP[;:]/i
  const properties = event.unknownProperties?.filter(line => !stamp.test(line))
  return JSON.stringify({
    ...event,
    unknownProperties: properties?.length ? properties : undefined,
    overrides: event.overrides?.map(block => mapOverride(block, line => stamp.test(line) ? null : line)),
  })
}

// Provider reads assign fresh UIDs. The serializer drops changed dates whose
// UID no longer matches the master, so always change them together.
export function withSeriesUid<T extends Identified>(event: T, uid: string): T {
  if (event.uid === uid) return { ...event }
  return { ...event, uid, overrides: event.overrides?.map(block =>
    mapOverride(block, line => /^UID[;:]/i.test(line) ? 'UID:' + uid : line)) }
}

// Resolve references against the full selection before any batch can be saved.
export function copyTask<T extends Identified>(task: T, copies: Map<string, string>): T {
  const copy = withSeriesUid(task, copies.get(itemKey(task)) ?? task.uid)
  const remap = (line: string) => {
    const relation = /^(RELATED-TO(?:;(?:"[^"]*"|[^":])*)?:)(.*)$/i.exec(line)
    if (!relation) return line
    const target = copies.get(relation[2]!)
    return target ? relation[1] + target : line
  }
  return {
    ...copy,
    unknownProperties: copy.unknownProperties?.map(remap),
    overrides: copy.overrides?.map(block => mapOverride(block, remap)),
  }
}

/**
 * Gives every item of the selection a UID that is unique within it. The first item with an
 * explicit (nonempty, control-free) UID keeps it; a missing or unsafe UID, or a repeat, gets
 * `import-<sha256 of the item text>-<n>` with the smallest n no explicit or assigned UID uses,
 * so the same file maps to the same UIDs on every import. Changed dates of one series share its UID.
 */
export async function assignImportUids<T extends Identified>(items: { item: T; text: string }[]): Promise<T[]> {
  const reserved = new Set(items.filter(({ item }) => hasUid(item)).map(({ item }) => item.uid))
  const assigned = new Set<string>()
  const result: T[] = []
  for (const { item, text } of items) {
    let uid = item.uid
    if (!hasUid(item) || assigned.has(itemKey(item))) {
      const hash = await sha256Hex(text)
      let n = 1
      while (reserved.has(`import-${hash}-${n}`) || assigned.has(`import-${hash}-${n}`)) n++
      uid = `import-${hash}-${n}`
      assigned.add(uid)
    }
    assigned.add(itemKey({ ...item, uid }))
    result.push(withSeriesUid(item, uid))
  }
  return result
}

import { decodeTimeZone, generateLastingVTimezone, resolveTimeZone, serializeCalendarEvent, serializeTask, toVCard, zoneOffsetMs, type CalendarEvent, type Task, type Contact } from '@silentsuite/core'
import { splitCalendarItem, generateRetainedComponent, foldRetainedLine, parseProperty, topLevelProperty } from '@silentsuite/core/utils/ical-parser'
import { getSafeErrorDetails } from '@/app/lib/privacy-safe-errors'

/** Pure file builders shared by Settings > Export and the offline restore tool (restore-tool/). */

/** Folder that holds the notebooks inside the all-data ZIP. */
export const NOTES_ZIP_FOLDER = 'silentsuite-notes'

/** A notebook's own name from its encrypted metadata, or '' when it has none or cannot be read. */
export function collectionName(collection: { getMeta?: () => { name?: unknown } }): string {
  try {
    const name = collection.getMeta?.()?.name
    return typeof name === 'string' ? name : ''
  } catch {
    return ''
  }
}

export function buildCalendarIcs(vcomponents: string[]): string {
  return [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//SilentSuite//EN',
    ...vcomponents,
    'END:VCALENDAR',
  ].join('\r\n')
}

// Apple Contacts rejects a leading UTF-8 BOM before BEGIN:VCARD.
// Use the same CRLF-terminated UTF-8 bytes for downloads and ZIP entries.
export function buildContactsVcf(vcomponents: string[]): Uint8Array {
  return new TextEncoder().encode(vcomponents.map((card) => `${card}\r\n`).join(''))
}

/** Serialize each item independently and skip the ones that throw, so a single
 * malformed event doesn't take the whole export down silently. Returns the
 * successfully-serialized payload plus a count of skipped items, which we
 * surface in a warning toast.
 */
function serializeAll<T>(items: T[], serialize: (item: T) => string): { vcomponents: string[]; skipped: number } {
  const vcomponents: string[] = []
  let skipped = 0
  for (const item of items) {
    try {
      vcomponents.push(serialize(item))
    } catch (err) {
      skipped++
      console.warn('[export] Skipped item that failed to serialize', getSafeErrorDetails(err))
    }
  }
  return { vcomponents, skipped }
}

/**
 * Whether `text` should replace `existing` as the definition of the recognised `zone`: it has summer
 * and standard time and `existing` does not, which puts events of half the year an hour off for
 * readers that trust the file over the name. Not for a zone without summer time today, such as
 * Europe/Moscow: there the definition with summer time is the outdated one.
 */
function isFullerDefinition(text: string, existing: string, zone: string): boolean {
  const hasBoth = (definition: string) => /^BEGIN:STANDARD$/im.test(definition) && /^BEGIN:DAYLIGHT$/im.test(definition)
  if (!hasBoth(text) || hasBoth(existing)) return false
  const year = new Date().getUTCFullYear()
  return zoneOffsetMs(zone, Date.UTC(year, 0, 1)) !== zoneOffsetMs(zone, Date.UTC(year, 6, 1))
}

/** Each item with its changed dates, after one definition per time zone for the whole file. */
function serializeCalendarItems<T>(items: T[], serialize: (item: T) => string, type: 'VEVENT' | 'VTODO') {
  const definitions = new Map<string, string>()
  // Each zone name the exported events use, with the earliest year it is used for.
  const used = new Map<string, number>()
  const { vcomponents, skipped } = serializeAll(items, (item) => {
    const parts = splitCalendarItem(serialize(item), type)
    if (!parts) throw new Error('Invalid calendar item')
    const main = parts.main.split('\r\n').map(foldRetainedLine).join('\r\n')
    const pending = new Map<string, string>()
    for (const block of parts.vtimezones) {
      const id = topLevelProperty(block, 'TZID')?.value
      const text = generateRetainedComponent(block, 'VTIMEZONE')
      if (!id || text === null) throw new Error('Invalid time zone definition')
      const existing = pending.get(id) ?? definitions.get(id)
      // Apps word the same zone differently, and a file holds one definition per name. Readers
      // know a recognised name's rules, so the first one serves unless a later one is fuller.
      // A custom name has only its definition.
      if (existing !== undefined && existing !== text) {
        const zone = resolveTimeZone(id)
        if (!zone) throw new Error('Conflicting time zone definitions')
        if (!isFullerDefinition(text, existing, zone)) continue
      }
      pending.set(id, text)
    }
    // Register definitions only after the entire item passes the collision check.
    for (const [id, text] of pending) definitions.set(id, text)
    if (type === 'VEVENT') {
      for (const line of [parts.main.split('\r\n'), ...parts.overrides].flat()) {
        const { params, value } = parseProperty(line)
        if (!params['TZID']) continue
        const id = decodeTimeZone(params['TZID'])
        const year = Number(/^\d{4}/.exec(value)?.[0] ?? Infinity)
        used.set(id, Math.min(year, used.get(id) ?? Infinity))
      }
    }
    return [main, ...parts.overrides.map(block => generateRetainedComponent(block, type))].join('\r\n')
  })
  // Events made here only name their zone, but RFC 5545 wants every name in the file defined. An
  // unrecognised name stays without a definition, as there is nothing to derive one from.
  for (const [id, year] of used) {
    const zone = definitions.has(id) ? undefined : resolveTimeZone(id)
    const text = zone && generateRetainedComponent(generateLastingVTimezone(id, zone, year), 'VTIMEZONE')
    if (text) definitions.set(id, text)
  }
  // Definitions go first: a later item can still replace the one an earlier item brought.
  return { vcomponents: [...definitions.values(), ...vcomponents], skipped }
}

export function serializeEvents(events: CalendarEvent[]) {
  return serializeCalendarItems(events, serializeCalendarEvent, 'VEVENT')
}

export function serializeTasks(tasks: Task[]) {
  return serializeCalendarItems(tasks, serializeTask, 'VTODO')
}

export function serializeContacts(contacts: Contact[]) {
  return serializeAll(contacts, toVCard)
}

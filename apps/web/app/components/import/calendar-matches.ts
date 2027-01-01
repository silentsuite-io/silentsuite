import { resolveTimeZone, serializeCalendarEvent } from '@silentsuite/core'
import { itemKey, splitCalendarItem, topLevelProperty, type VEvent } from '@silentsuite/core/utils/ical-parser'
import { useCalendarStore, type StoredCalendarEvent } from '@/app/stores/use-calendar-store'
import { useEtebaseStore } from '@/app/stores/use-etebase-store'
import { serverImportSourceKeys } from '@/app/lib/google-import/reconcile'
import { importSourceKeys, importSourceKeyOf, importSourceLine } from '@/app/lib/google-import/source-key'
import type { ImportFacts } from '@/app/lib/import-report'
import { sha256Hex, withSeriesUid } from './import-identity'
import { isProviderImportVEvent, vEventToImportEvent } from './import-mappers'

type Group = { events: VEvent[]; calendarId?: string }

// A match can always be skipped or copied. Only a unique, current item in the
// chosen calendar can be replaced. Read every destination before the first write.
export async function calendarMatches(groups: Group[], single: string | undefined, writableIds: string[], facts: ImportFacts) {
  const changed = new Set<VEvent>()
  const qualified = new Map<VEvent, VEvent>()
  const matches = new Map<VEvent, StoredCalendarEvent | null>()
  const store = useEtebaseStore.getState()
  const provider = groups.some(group => group.events.some(isProviderImportVEvent))
  const targets = new Map<string, FileEvent[]>()
  for (const group of groups) {
    const target = single ?? group.calendarId
    // On the first attempt separate files have no destination yet. Check for
    // earlier imports before creating more calendars. Retries keep their target.
    for (const bucket of provider ? [''] : target ? [target] : writableIds) {
      targets.set(bucket, [...(targets.get(bucket) ?? []), ...group.events])
    }
  }
  for (const [target, events] of targets) {
    const uid = provider ? undefined : store.resolveCollectionUid('calendar', target)
    if (!provider && !uid) continue
    const saved = new Map<string, StoredCalendarEvent | null>()
    const byId = new Map(useCalendarStore.getState().events.map(event => [event.id, event]))
    const record = (key: string, id: string, revision: string | null, collection = uid) => {
      const current = byId.get(id)
      saved.set(key, !saved.has(key) && revision && current?.revision === revision &&
        store.resolveCollectionUid('calendar', current.calendarId) === collection ? current : null)
    }
    const families = new Map<string, string>()
    const selected = new Map<string, string>()
    const ambiguous = new Set<string>()
    for (const event of events) {
      const file = event.file
      if (!file) continue
      families.set(file.key, file.family)
      if (selected.has(file.source)) ambiguous.add(file.source)
      selected.set(file.source, file.family)
    }
    // Resolve conflicts in stable source order. The preview and upload retain picker order.
    if (single && families.size) events.sort((a, b) => {
      const left = a.file?.source ?? ''
      const right = b.file?.source ?? ''
      if (left !== right) return left < right ? -1 : 1
      const first = a.file?.content ?? ''
      const second = b.file?.content ?? ''
      return first === second ? 0 : first < second ? -1 : 1
    })
    const contents = new Set<string>()
    const sources = new Map<string, { key: string; content: string }>()
    const known = provider ? await serverImportSourceKeys('calendar', record)
      : await store.readCollectionUids('calendar', uid!, facts, record, (key, text) => {
        if (!families.size) return
        const family = families.get(key) ?? /^guide-([a-f0-9]{32})-/.exec(key)?.[1]
        if (!family) return
        const unfolded = text.replace(/\r?\n[ \t]/g, '')
        const marker = /^X-SILENTSUITE-IMPORT-FILE:([a-f0-9]{64})$/im.exec(unfolded)?.[1]
        const content = family + comparable(unfolded)
        if (marker && selected.get(marker) === family) {
          if (sources.has(marker)) ambiguous.add(marker)
          sources.set(marker, { key, content })
        }
        contents.add(content)
      })
    if (!known) return null
    if (provider) for (const key of importSourceKeys([...byId.values()])) known.add(key)
    for (const event of events) {
      if (event.importError) continue
      const file = event.file
      if (file) {
        const original = sources.get(file.source)
        // Different exports can share both the file and calendar name. In that case
        // only identical content proves a duplicate, and neither copy may be replaced.
        if (original && !ambiguous.has(file.source)) {
          if (original.content !== file.content) changed.add(event)
          matches.set(event, matches.has(event) ? null : saved.get(original.key) ?? null)
        } else if (contents.has(file.content)) {
          // A legacy or renamed export can be skipped, but has no proof for Update.
          matches.set(event, null)
        } else if (single) {
          if (known.has(file.key)) {
            const suffix = ambiguous.has(file.source) ? await sha256Hex(file.source + file.content) : file.source
            const alternative = withSeriesUid(event, 'guide-' + file.family + '-' + suffix.slice(0, 32))
            const alternateKey = itemKey(alternative)
            if (known.has(alternateKey)) return null
            qualified.set(event, alternative)
            known.add(alternateKey)
          } else {
            known.add(file.key)
          }
          contents.add(file.content)
        }
        continue
      }
      const key = isProviderImportVEvent(event) ? event.sourceKey : itemKey(event)
      if (known.has(key)) matches.set(event, matches.has(event) ? null : saved.get(key) ?? null)
      // Only a shared destination can turn repetitions in the selection into duplicates.
      if (single || provider) known.add(key)
    }
  }
  return { matches, qualified, changed: changed.size }
}

export function copyEvent(event: VEvent): VEvent {
  return withSeriesUid(event, crypto.randomUUID())
}

export async function replaceEvent(event: VEvent, original: StoredCalendarEvent) {
  const store = useCalendarStore.getState()
  // A refresh can rebuild an unchanged event while the duplicate dialog is open.
  const current = store.events.find(item => item.id === original.id)
  if (!original.calendarId || !original.revision || current?.calendarId !== original.calendarId ||
      current.uid !== original.uid || current.revision !== original.revision) return false
  const payload = vEventToImportEvent(withSeriesUid(event, original.uid), original.calendarId)
  // File exports can lose the property that links the event to its provider.
  const source = importSourceKeyOf(original.unknownProperties)
  if (source && !importSourceKeyOf(payload.unknownProperties)) {
    payload.unknownProperties = [...(payload.unknownProperties ?? []), importSourceLine(source)]
  }
  if (!Number.isFinite(payload.startDate.getTime()) || !Number.isFinite(payload.endDate.getTime())) return false
  const outcome = await store.updateEvent(original.id, {
    duration: undefined, floating: undefined, startWallClock: undefined, status: undefined,
    transp: undefined, overrides: undefined, overridesForm: undefined, vtimezones: undefined,
    unknownComponents: undefined, unknownProperties: undefined, ...payload,
  }, original)
  return outcome === 'saved' || outcome === 'queued'
}

// Keep the original UID whenever it is available. The marker inside the encrypted
// event distinguishes a later edit from a conflicting export of another calendar.
type FileEvent = VEvent & { file?: {
  key: string
  source: string
  family: string
  content: string
} }

function comparable(text: string) {
  // Compare the fields a phone calendar can round-trip. Keep each changed
  // occurrence and its alarms together, ignoring export metadata and line order.
  const events: string[] = []
  let fields: string[] | undefined
  let alarm: string[] | undefined
  for (const line of text.replace(/\r?\n[ \t]/g, '').split(/\r?\n/)) {
    if (/^BEGIN:VEVENT$/i.test(line)) fields = []
    else if (!fields) continue
    else if (/^END:VEVENT$/i.test(line)) {
      events.push(JSON.stringify(fields.sort()))
      fields = undefined
    } else if (/^BEGIN:VALARM$/i.test(line)) alarm = []
    else if (/^END:VALARM$/i.test(line)) {
      fields.push(JSON.stringify(alarm?.sort()))
      alarm = undefined
    } else if (alarm) {
      if (/^(?:ACTION|TRIGGER|DURATION|REPEAT)[;:]/i.test(line)) alarm.push(line)
    } else if (/^(?:SUMMARY|DTSTART|DTEND|DURATION|LOCATION|DESCRIPTION|RRULE|EXDATE|RDATE|RECURRENCE-ID|STATUS|X-SILENTSUITE-TZID)[;:]/i.test(line)) {
      fields.push(line)
    }
  }
  // A custom clock can change even when every VEVENT line stays the same.
  // Ignore generated definitions for known zones and repeated copies of the same block.
  if (/^BEGIN:VTIMEZONE/im.test(text)) {
    const zones = new Set<string>()
    for (const block of splitCalendarItem(text)?.vtimezones ?? []) {
      const id = topLevelProperty(block, 'TZID')?.value
      if (id && !resolveTimeZone(id)) {
        const rules = block.filter(line => /^(?:BEGIN|END|TZID|DTSTART|TZOFFSETFROM|TZOFFSETTO|RRULE|RDATE)[;:]/i.test(line))
        zones.add(JSON.stringify(rules))
      }
    }
    if (zones.size) return JSON.stringify([events.sort(), [...zones].sort()])
  }
  return JSON.stringify(events.sort())
}

export async function qualifyCalendarFile(events: VEvent[], file: string, name: string) {
  const result: FileEvent[] = []
  for (const event of events) {
    if (event.importError) {
      result.push(event)
      continue
    }
    const key = itemKey(event)
    const source = await sha256Hex(JSON.stringify([file, name, key]))
    const family = (await sha256Hex(key)).slice(0, 32)
    let content: string
    try {
      content = family + comparable(serializeCalendarEvent({
        ...vEventToImportEvent(event, ''), uid: event.uid, id: '', created: new Date(0), updated: new Date(0),
      }))
    } catch (error) {
      // A malformed date can survive parsing but fail when converted to a zoned clock.
      if (!(error instanceof RangeError)) throw error
      result.push({ ...event, importError: 'This event has an invalid or undefined time zone, or invalid calendar data.' })
      continue
    }
    const properties = event.unknownProperties?.filter(line => !/^X-SILENTSUITE-IMPORT-FILE[;:]/i.test(line)) ?? []
    result.push({
      ...event, file: { key, source, family, content },
      unknownProperties: [...properties, 'X-SILENTSUITE-IMPORT-FILE:' + source],
    })
  }
  return result
}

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
    for (const { file } of events) if (file) families.set(file.key, file.family)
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
    const marked: { marker: string; family: string; key: string; content: string }[] = []
    const known = provider ? await serverImportSourceKeys('calendar', record)
      : await store.readCollectionUids('calendar', uid!, facts, record, (key, text) => {
        if (!families.size) return
        const family = families.get(key) ?? /^guide-([a-f0-9]{32})-/.exec(key)?.[1]
        if (!family) return
        const unfolded = text.replace(/\r?\n[ \t]/g, '')
        const marker = /^X-SILENTSUITE-IMPORT-FILE:([a-f0-9]{64})$/im.exec(unfolded)?.[1]
        const content = family + comparable(unfolded)
        if (marker) marked.push({ marker, family, key, content })
        contents.add(content)
      })
    if (!known) return null
    const renamed = await renamedSources(events, marked)
    const selected = new Map<string, string>()
    const ambiguous = new Set<string>()
    for (const event of events) {
      if (!event.file) continue
      const source = renamed.get(event) ?? event.file.source
      if (selected.has(source)) ambiguous.add(source)
      selected.set(source, event.file.family)
    }
    const sources = new Map<string, { key: string; content: string }>()
    for (const { marker, family, key, content } of marked) {
      if (selected.get(marker) !== family) continue
      if (sources.has(marker)) ambiguous.add(marker)
      sources.set(marker, { key, content })
    }
    if (provider) for (const key of importSourceKeys([...byId.values()])) known.add(key)
    for (const event of events) {
      if (event.importError) continue
      const file = event.file
      if (file) {
        const source = renamed.get(event) ?? file.source
        // Later exports find the whole file under the name it was first imported with.
        if (source !== file.source) qualified.set(event, withSource(event, source))
        const original = sources.get(source)
        // Different exports can share both the file and calendar name. In that case
        // only identical content proves a duplicate, and neither copy may be replaced.
        if (original && !ambiguous.has(source)) {
          if (original.content !== file.content) changed.add(event)
          matches.set(event, matches.has(event) ? null : saved.get(original.key) ?? null)
        } else if (contents.has(file.content)) {
          // A legacy or renamed export can be skipped, but has no proof for Update.
          matches.set(event, null)
        } else if (single) {
          if (known.has(file.key)) {
            const suffix = ambiguous.has(source) ? await sha256Hex(source + file.content) : source
            const alternative = withSeriesUid(qualified.get(event) ?? event, 'guide-' + file.family + '-' + suffix.slice(0, 32))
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
  /** The name of the file, then the names it may have had before. Shared by all its events. */
  names: FileName[]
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

/** The names of a file and of the calendar in it. */
type FileName = readonly [file: string, calendar: string]

export function stripIcsExtension(fileName: string, fallback: string): string {
  return fileName.replace(/\.[^.]+$/, '').replace(/[-_]+/g, ' ').trim() || fallback
}

/**
 * The names a file may have had when it was imported before. A browser numbers a download whose
 * name is taken: "Calendar (1)", "Calendar(1)", "Calendar-1" or "Calendar 2". People also number
 * files that way, so "Semester 2" can stand for "Semester", but never for "Semester 1".
 */
function earlierNames([file, calendar]: FileName): FileName[] {
  const [, stem = '', extension = ''] = /^(.*?)(\.[^.]+)?$/.exec(file) ?? []
  const base = stem.replace(/(?: ?\(\d{1,3}\))+$/, '')
  const numbered = /^(.*\D)[- ][1-9]\d?$/.exec(stem)?.[1]
  const stems = new Set([base, ...(numbered ? [numbered] : [])])
  for (let n = 1; n <= 20; n++) stems.add(`${base} (${n})`).add(`${base}(${n})`)
  stems.delete(stem)
  // A calendar without a name of its own is called like its file, so its name changes as well.
  const unnamed = calendar === stripIcsExtension(file, '')
  return [...stems].filter(Boolean).flatMap((stem): FileName[] => [
    [stem + extension, calendar],
    ...(unnamed ? [[stem + extension, stripIcsExtension(stem + extension, calendar)] as const] : []),
  ])
}

const sourceOf = ([file, calendar]: FileName, key: string) => sha256Hex(JSON.stringify([file, calendar, key]))

const withSource = (event: VEvent, source: string): VEvent => ({
  ...event, unknownProperties: [
    ...event.unknownProperties?.filter(line => !/^X-SILENTSUITE-IMPORT-FILE[;:]/i.test(line)) ?? [],
    'X-SILENTSUITE-IMPORT-FILE:' + source,
  ],
})

/**
 * The sources of files that were imported before under another name, by event. A file is only
 * taken for an earlier one if its own name is new here, one single earlier name fits, and no
 * other chosen file has or claims that name.
 */
async function renamedSources(events: FileEvent[], marked: { marker: string; family: string }[]) {
  const markers = new Map<string, Set<string>>()
  for (const { marker, family } of marked) markers.set(family, (markers.get(family) ?? new Set()).add(marker))
  const files = new Map<FileName[], FileEvent[]>()
  for (const event of events) {
    if (!event.file) continue
    const own = files.get(event.file.names)
    if (own) own.push(event)
    else files.set(event.file.names, [event])
  }
  const chosen = new Set([...files.keys()].map(([name]) => JSON.stringify(name)))
  const claims = new Map<string, { name: FileName; own: FileEvent[] }[]>()
  for (const [[, ...names], own] of files) {
    const saved = own.filter(({ file }) => markers.has(file!.family))
    if (saved.some(({ file }) => markers.get(file!.family)!.has(file!.source))) continue
    // Events of one file share its name, so a part of a long file is enough to find it.
    const sample = saved.slice(0, 200)
    const fitting: FileName[] = []
    if (sample.length) for (const name of names) {
      if (chosen.has(JSON.stringify(name))) continue
      for (const { file } of sample) {
        if (!markers.get(file!.family)!.has(await sourceOf(name, file!.key))) continue
        fitting.push(name)
        break
      }
    }
    if (fitting.length !== 1) continue
    const claim = JSON.stringify(fitting[0])
    claims.set(claim, [...(claims.get(claim) ?? []), { name: fitting[0]!, own }])
  }
  const renamed = new Map<VEvent, string>()
  for (const claimants of claims.values()) {
    if (claimants.length > 1) continue
    for (const event of claimants[0]!.own) renamed.set(event, await sourceOf(claimants[0]!.name, event.file!.key))
  }
  return renamed
}

export async function qualifyCalendarFile(events: VEvent[], file: string, name: string) {
  const own: FileName = [file, name]
  const names = [own, ...earlierNames(own)]
  const result: FileEvent[] = []
  for (const event of events) {
    if (event.importError) {
      result.push(event)
      continue
    }
    const key = itemKey(event)
    const source = await sourceOf(own, key)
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
    result.push({ ...withSource(event, source), file: { names, key, source, family, content } })
  }
  return result
}

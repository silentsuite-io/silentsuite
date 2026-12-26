import { itemKey, type VEvent } from '@silentsuite/core/utils/ical-parser'
import { useCalendarStore, type StoredCalendarEvent } from '@/app/stores/use-calendar-store'
import { useEtebaseStore } from '@/app/stores/use-etebase-store'
import { serverImportSourceKeys } from '@/app/lib/google-import/reconcile'
import { importSourceKeys, importSourceKeyOf, importSourceLine } from '@/app/lib/google-import/source-key'
import type { ImportFacts } from '@/app/lib/import-report'
import { isProviderImportVEvent, vEventToImportEvent } from './import-mappers'

type Group = { events: VEvent[]; calendarId?: string }

// A match can always be skipped or copied. Only a unique, current item in the
// chosen calendar can be replaced. Read every destination before the first write.
export async function calendarMatches(groups: Group[], single: string | undefined, writableIds: string[], facts: ImportFacts) {
  const matches = new Map<VEvent, StoredCalendarEvent | null>()
  const store = useEtebaseStore.getState()
  const provider = groups.some(group => group.events.some(isProviderImportVEvent))
  const targets = new Map<string, VEvent[]>()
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
    const known = provider ? await serverImportSourceKeys('calendar', record)
      : await store.readCollectionUids('calendar', uid!, facts, record)
    if (!known) return null
    if (provider) for (const key of importSourceKeys([...byId.values()])) known.add(key)
    for (const event of events) {
      if (event.importError) continue
      const key = isProviderImportVEvent(event) ? event.sourceKey : itemKey(event)
      if (known.has(key)) matches.set(event, matches.has(event) ? null : saved.get(key) ?? null)
      // Only a shared destination can turn repetitions in the selection into duplicates.
      if (single || provider) known.add(key)
    }
  }
  return matches
}

export function copyEvent(event: VEvent): VEvent {
  return withSeriesUid(event, crypto.randomUUID())
}

// Provider reads assign fresh UIDs. The serializer drops changed dates whose
// UID no longer matches the master, so always change them together.
function withSeriesUid(event: VEvent, uid: string): VEvent {
  if (event.uid === uid) return event
  return { ...event, uid, overrides: event.overrides?.map(block =>
    block.map(line => /^UID[;:]/i.test(line) ? 'UID:' + uid : line)) }
}

export async function replaceEvent(event: VEvent, original: StoredCalendarEvent) {
  const store = useCalendarStore.getState()
  if (!original.calendarId || !store.events.includes(original)) return false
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

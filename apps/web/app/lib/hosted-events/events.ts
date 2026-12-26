import { z } from 'zod'
import type { CalendarEvent, ReplicaEvent } from '@silentsuite/core'
import { projectReplicaEvent, replicaPatch } from '../../../../../packages/core/src/etebase/external-caldav-client'
import { HostedError, type HostedScope, type HostedSource } from '../hosted-caldav/client'
import { identifier, rights } from '../hosted-caldav/fields'

const maxBytes = 1024 * 1024
const upsert = z.object({
  resourceId: identifier, version: identifier, rights,
  ics: z.string().max(maxBytes).optional(),
  icsBase64: z.string().max(4 * Math.ceil(maxBytes / 3)).optional(),
}).refine(row => (row.ics === undefined) !== (row.icsBase64 === undefined))

const page = z.object({
  targetRevision: z.int().nonnegative(), reset: z.boolean(), stale: z.boolean(),
  nextCursor: z.string().min(1).max(1024).nullable(), removals: z.array(identifier).max(100),
  upserts: z.array(upsert).max(100),
})

export const calendarId = (s: HostedSource) => 'caldav:hosted:' + s.sourceId + ':' + s.epoch
export const expired = (s: HostedSource) => s.validUntil !== null && Date.parse(s.validUntil) <= Date.now()
export const stale = (s: HostedSource) => s.stale || !s.lastSuccess || Date.parse(s.lastSuccess) + 600000 <= Date.now()
export const readable = (s: HostedSource) => s.state === 'active' && s.rights.includes('read') && !expired(s)

function originalBytes(row: z.infer<typeof upsert>) {
  if (row.ics !== undefined) {
    // TextEncoder would silently replace an unpaired surrogate from a JSON escape.
    if (/[\uD800-\uDFFF]/u.test(row.ics)) throw new HostedError(0)
    const bytes = new TextEncoder().encode(row.ics)
    if (bytes.length > maxBytes) throw new HostedError(0)
    return bytes
  }
  try {
    const binary = atob(row.icsBase64!)
    // atob accepts missing padding, whitespace and nonzero pad bits.
    if (binary.length > maxBytes || btoa(binary) !== row.icsBase64) throw new HostedError(0)
    const bytes = new Uint8Array(binary.length)
    for (let i = 0; i < bytes.length; i++) bytes[i] = binary.charCodeAt(i)
    new TextDecoder('utf-8', { fatal: true }).decode(bytes)
    return bytes
  } catch {
    throw new HostedError(0)
  }
}

function project(source: HostedSource, row: z.infer<typeof upsert>) {
  const { resourceId, version, rights } = row
  if (!rights.includes('read')) throw new HostedError(403)
  // Only the pure ICS reader and field differ are shared with Bridge. Never encode a replica or regenerate ICS.
  const record: ReplicaEvent = {
    kind: 'event', uid: resourceId, body: originalBytes(row),
    meta: { v: 1, externalKind: 'event', visibility: 'live', providerVersion: version,
      connectionId: source.sourceId, epoch: source.epoch,
      capabilities: { read: true, create: false, update: rights.includes('update'), delete: rights.includes('delete') } },
  }
  const { event, scheduled, participants } = projectReplicaEvent(record)
  const id = calendarId(source)
  return { record, scheduled, participants, event: { ...event, calendarId: id, id: id + ':' + resourceId, revision: version } }
}
export type Member = ReturnType<typeof project>
export type Snapshot = { revision: number; members: Map<string, Member>; stale: boolean }

async function stage(scope: HostedScope, source: HostedSource, previous?: Snapshot): Promise<Snapshot> {
  const sinceRevision = previous?.revision ?? 0
  let cursor: string | undefined
  let staged: Snapshot | undefined
  let reset = false
  const seen = new Set<string>()
  do {
    const data = await scope.post('/sources/' + source.sourceId + '/changes', { epoch: source.epoch, sinceRevision, cursor }, page)
    scope.assertCurrent()
    if (!staged) {
      reset = data.reset
      if ((!sinceRevision && !reset) || data.targetRevision < source.revision) throw new HostedError(409)
      staged = { revision: data.targetRevision, members: new Map(reset ? undefined : previous?.members), stale: false }
    }
    if (data.targetRevision !== staged.revision || data.reset !== reset) throw new HostedError(409)
    staged.stale ||= data.stale
    for (const id of data.removals) staged.members.delete(id)
    for (const row of data.upserts) staged.members.set(row.resourceId, project(source, row))
    cursor = data.nextCursor ?? undefined
    if (cursor && (seen.has(cursor) || seen.size >= 2000)) throw new HostedError(0)
    if (cursor) seen.add(cursor)
  } while (cursor)
  return staged
}

export async function snapshot(scope: HostedScope, source: HostedSource, previous?: Snapshot) {
  // A stale page has read-only member rights. Re-fetch them when freshness returns.
  const base = previous?.stale && !stale(source) ? undefined : previous
  if (base && base.revision === source.revision) return base
  try { return await stage(scope, source, base) } catch (error) {
    if (!(error instanceof HostedError && error.status === 409)) throw error
    return stage(scope, source)
  }
}

function time(date: Date, event: CalendarEvent) {
  const local = event.allDay || event.floating
  const value = new Date(+date - (local ? date.getTimezoneOffset() * 60000 : 0)).toISOString().replace(/[-:]/g, '')
  if (event.allDay) return { form: 'date', value: value.slice(0, 8) }
  return local ? { form: 'floating', value: value.slice(0, 15) } : { form: 'utc', value: value.slice(0, 15) + 'Z' }
}

export function operation(source: HostedSource, action: 'create' | 'update' | 'delete', event: CalendarEvent,
  member?: Member, patch: Partial<CalendarEvent> = {}, slot?: Date) {
  const common = { epoch: source.epoch, opId: crypto.randomUUID() }
  if (action === 'create') {
    if (event.recurrenceRule || event.alarms.length || event.categories?.length || event.exceptions.length ||
        event.overrides || event.unknownProperties || !event.title.trim() || event.startDate >= event.endDate) {
      throw new Error('Choose a single event without reminders or labels.')
    }
    return { ...common, action, fields: { SUMMARY: event.title, DESCRIPTION: event.description || undefined,
      LOCATION: event.location || undefined, DTSTART: time(event.startDate, event), DTEND: time(event.endDate, event) } }
  }
  if (!member || member.scheduled || !member.record.meta.capabilities[action]) throw new Error('This event is read-only.')
  const target = { resourceId: member.record.uid, baseVersion: member.event.revision }
  if (action === 'delete') {
    if (slot) throw new Error('Only the whole series can be deleted here.')
    return { ...common, ...target, action, scope: 'series' as const }
  }
  const delta = replicaPatch(member.record, patch, slot)
  if (!delta.changes.length) throw new Error('No supported fields changed.')
  return { ...common, ...target, action, ...delta }
}
export type Operation = ReturnType<typeof operation>

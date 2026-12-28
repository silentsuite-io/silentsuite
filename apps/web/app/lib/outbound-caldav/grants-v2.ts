import { checkCalendarColors, type CalendarColors } from './calendar-colors'
import type { CalendarNames } from './calendar-names'
import { z } from 'zod'
import type { EncryptedItemWire } from './wire'

const uuid = z.uuid()
const uid = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/)
const key = z.object({ origin: z.enum(['native', 'hosted']), uid }).strict()
const source = key.extend({ epoch: z.int().positive().nullable() }).refine((s) =>
  s.origin === 'native' ? s.epoch === null : s.epoch !== null && uuid.safeParse(s.uid).success)
const sources = z.array(source).min(1).max(8).refine((items) => new Set(items.map(sourceKey)).size === items.length)
const selection = z.object({
  label: z.string().min(1).max(100), mode: z.enum(['full', 'scheduler']), accessLevel: z.enum(['read_only', 'read_write']),
  zone: z.string().min(1).max(100), sources, destination: key.nullable(), durable: z.literal(true),
})
export type Selection = z.infer<typeof selection>
export type CalendarSource = z.infer<typeof source>
export function sourceKey(s: { origin: string; uid: string }) { return s.origin + ':' + s.uid }

const blocked = z.object({ id: uuid, contractVersion: z.literal(2), phase: z.literal('blocked'), pending: z.int().nonnegative() })
const grant = selection.extend({
  ...blocked.shape, phase: z.enum(['pending', 'stale', 'fresh', 'reconfirm', 'blocked']),
  generation: z.int().nonnegative(), active: z.boolean(), sourceToken: z.string().max(512).nullable(),
  tokens: z.array(key.extend({ token: z.string().max(512).nullable() })).max(8), proposedSources: sources.nullable(),
}).refine((g) => {
  const bookings = g.mode === 'scheduler' && g.accessLevel === 'read_write'
  if (bookings ? !g.destination || sourceKey(g.destination) !== sourceKey(g.sources[0]!) : g.destination !== null) return false
  if (g.proposedSources && (g.proposedSources.length !== g.sources.length ||
      g.proposedSources.some((s, i) => sourceKey(s) !== sourceKey(g.sources[i]!)))) return false
  return g.tokens.length === g.sources.length && g.tokens.every((token, i) => sourceKey(token) === sourceKey(g.sources[i]!))
})
export type CalendarGrant = z.infer<typeof grant>
export type ListedGrant = CalendarGrant | z.infer<typeof blocked>

const binding = z.object({ href: z.string().regex(/^[A-Za-z0-9._-]{1,124}\.ics$/), sourceUid: uid, nativeUid: uid, nativeEtag: uid })
const work = binding.extend({
  id: uuid, kind: z.enum(['create', 'replace', 'delete']), nativeUid: uid.nullable(), nativeEtag: uid.nullable(),
  ics: z.string().max(128 * 1024).nullable(), conflict: z.boolean(),
})
const state = z.object({ grant, work: z.array(work).max(64), full: z.array(binding).max(2000) })
export type CalendarState = z.infer<typeof state>
const result = z.object({ grant })
const credentials = result.extend({ username: uid, password: z.string().min(1).max(512), url: z.url() })
export type CredentialsV2 = z.infer<typeof credentials>

export function scopeOf(s: Selection): Selection {
  // Parsing strips status fields and preserves the exact order of the selected calendars.
  return selection.parse(s)
}

export function sameScope(a: Selection, b: Selection) {
  return JSON.stringify(scopeOf(a)) === JSON.stringify(scopeOf(b))
}

export function approvalV2(owner: { origin: string; userId: string; fingerprint: string }, g: CalendarGrant) {
  return JSON.stringify({ v: 2, server: owner.origin, user: owner.userId, fingerprint: owner.fingerprint, grantId: g.id, ...scopeOf(g) })
}

type Request = <T>(path: string, method: 'GET' | 'POST' | 'DELETE', schema?: z.ZodType<T>, body?: unknown, expectedStatus?: number) => Promise<T>
const root = '/grants-v2'
const path = (id: string) => root + '/' + uuid.parse(id)
const version = (g: CalendarGrant) => ({ generation: g.generation, sourceToken: g.sourceToken })

export function calendarControl(request: Request) {
  return {
    async list() {
      return (await request(root, 'GET', z.object({ grants: z.array(z.union([grant, blocked])).max(16) }))).grants
    },
    async create(input: Selection & CalendarNames & CalendarColors) {
      checkCalendarColors(input.calendarColors, input.sources.map((s) => input.mode === 'full' && s.origin === 'native'))
      const data = await request(root, 'POST', credentials, {
        ...scopeOf(input),
        ...(input.mode === 'full' && input.calendarNames?.some(Boolean) ? { calendarNames: input.calendarNames } : {}),
        ...(input.calendarColors ? { calendarColors: input.calendarColors } : {}),
      }, 201)
      const url = new URL(data.url)
      if (!sameScope(data.grant, input) || data.grant.active || data.grant.phase !== 'pending'
        || url.protocol !== 'https:' || url.username || url.password || url.search || url.hash
        || url.pathname !== '/outbound-caldav-v2/') throw new Error('Unverified calendar share')
      return data
    },
    async state(id: string) {
      const data = await request(path(id) + '/state', 'GET', state)
      if (data.grant.id !== id) throw new Error('Unexpected calendar share')
      return data
    },
    async activate(g: CalendarGrant, proposedSources: CalendarSource[]) {
      const { generation, sources, mode, accessLevel, zone, destination, durable } = g
      const action = g.phase === 'pending' ? '/activate' : '/reconfirm'
      const data = await request(path(g.id) + action, 'POST', result,
        { generation, sources, proposedSources, mode, accessLevel, zone, destination, durable, approved: true })
      return data.grant
    },
    publish(g: CalendarGrant, projection: unknown, calendarColors?: (string | null)[]) {
      return request(path(g.id) + '/publish', 'POST', result, { ...version(g), projection, ...(g.mode === 'full' && calendarColors ? { calendarColors } : {}) })
    },
    confirm(g: CalendarGrant, id: string, outcome: { item: EncryptedItemWire } | { conflict: true }) {
      return request(path(g.id) + '/work/' + uuid.parse(id) + '/confirm', 'POST',
        z.union([z.object({ nativeUid: uid, nativeEtag: uid }), z.object({ conflict: z.literal(true) })]),
        { ...version(g), result: outcome })
    },
    revoke(id: string, discard: boolean) {
      return request(path(id) + (discard ? '?discard=1' : ''), 'DELETE')
    },
  }
}

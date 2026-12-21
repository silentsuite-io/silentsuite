import { InvitationUnsupportedError, invitationTimeForm, normalizeMailbox, parseICalDateValue, type CalendarEvent, type InvitationIcsInput } from '@silentsuite/core'
import type { BillingV2Fetch } from '@/app/lib/billing-v2'
import { BILLING_API_URL } from '@/app/lib/config'

/**
 * Client for the hosted "Send invitation" service. The service rebuilds each invitation from these
 * structured fields; it is never given a stored item, a file or anything to fetch. Addresses and
 * event fields travel only in the JSON body, never in a URL.
 */
const ENDPOINT = '/subscription/event-invitations'
const CONTRACT_VERSION = 1

export interface HostedInvitationCapability {
  enabled: boolean
  /** The account's verified address, the only organizer hosted sending accepts. */
  organizer: string
  maxGuests: number
}

const requestOptions = {
  cache: 'no-store', credentials: 'include', redirect: 'error', referrerPolicy: 'no-referrer',
} as const satisfies RequestInit

/** Null when the service is off, absent or unreadable: only the device path is offered then. */
export async function fetchInvitationCapability(fetcher: BillingV2Fetch): Promise<HostedInvitationCapability | null> {
  try {
    const response = await fetcher(`${BILLING_API_URL}${ENDPOINT}`, { ...requestOptions, method: 'GET' })
    if (!response.ok) return null
    const body: unknown = await response.json()
    if (!body || typeof body !== 'object') return null
    const { enabled, organizer, maxGuests } = body as Record<string, unknown>
    const mailbox = typeof organizer === 'string' ? normalizeMailbox(organizer) : null
    if (enabled !== true || !mailbox || !Number.isSafeInteger(maxGuests) || (maxGuests as number) < 1) return null
    return { enabled: true, organizer: mailbox, maxGuests: Math.min(maxGuests as number, 10) }
  } catch {
    return null
  }
}

/** A time as the hosted contract writes it: an all-day date, a UTC instant, or wall time in an IANA zone. */
export type TimeValue = { date: string } | { utc: string } | { local: string; tz: string }

type TimeForm = ReturnType<typeof invitationTimeForm>

function pad(n: number, width = 2) {
  return String(n).padStart(width, '0')
}

function extended(y: number, mo: number, d: number, h?: number, mi?: number, s?: number) {
  const day = `${pad(y, 4)}-${pad(mo)}-${pad(d)}`
  return h === undefined ? day : `${day}T${pad(h)}:${pad(mi!)}:${pad(s!)}`
}

/** A time in the series' form, as the invitation file writes it. */
export function hostedTime(date: Date, form: TimeForm): TimeValue {
  // All-day dates are stored as host-local midnights.
  if (form.kind === 'date') return { date: extended(date.getFullYear(), date.getMonth() + 1, date.getDate()) }
  const at = new Date(Math.floor(date.getTime() / 1000) * 1000)
  if (form.kind === 'utc') {
    return { utc: `${extended(at.getUTCFullYear(), at.getUTCMonth() + 1, at.getUTCDate(), at.getUTCHours(), at.getUTCMinutes(), at.getUTCSeconds())}Z` }
  }
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: form.zone, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit',
  }).formatToParts(at)
  const p = (type: string) => Number(parts.find((part) => part.type === type)?.value ?? '0')
  return { local: extended(p('year'), p('month'), p('day'), p('hour'), p('minute'), p('second')), tz: form.zone }
}

/** `YYYYMMDDTHHMMSSZ` as `YYYY-MM-DDTHH:MM:SSZ`. */
function extendedStamp(stamp: string): string {
  const m = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/.exec(stamp)
  if (!m) throw new InvitationUnsupportedError('recurrence')
  return `${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}:${m[6]}Z`
}

export interface HostedRule {
  freq: 'DAILY' | 'WEEKLY' | 'MONTHLY' | 'YEARLY'
  interval?: number
  count?: number
  until?: TimeValue
  byDay?: string[]
  byMonthDay?: number[]
  byMonth?: number[]
}

const FREQUENCIES = new Set(['DAILY', 'WEEKLY', 'MONTHLY', 'YEARLY'])

/**
 * The structured rule the hosted service accepts. Any other part (BYSETPOS, BYHOUR and the like)
 * throws: such a series is not offered for hosted sending rather than sent with another meaning.
 */
export function hostedRule(rule: string, form: TimeForm): HostedRule {
  const unsupported = () => new InvitationUnsupportedError('recurrence')
  const parts = new Map<string, string>()
  for (const part of rule.toUpperCase().split(';').filter(Boolean)) {
    const [key, value, extra] = part.split('=')
    if (!key || value === undefined || extra !== undefined || parts.has(key)) throw unsupported()
    parts.set(key, value)
  }
  const result: Partial<HostedRule> = {}
  const ints = (value: string, min: number, max: number) => value.split(',').map((v) => {
    if (!/^[+-]?\d+$/.test(v)) throw unsupported()
    const n = Number(v)
    if (n < min || n > max || n === 0) throw unsupported()
    return n
  })
  for (const [key, value] of parts) {
    switch (key) {
      case 'FREQ':
        if (!FREQUENCIES.has(value)) throw unsupported()
        result.freq = value as HostedRule['freq']
        break
      case 'INTERVAL': {
        const [n] = ints(value, 1, 999)
        if (n! > 1) result.interval = n
        break
      }
      case 'COUNT':
        result.count = ints(value, 1, 1000)[0]
        break
      case 'UNTIL': {
        const until = parseICalDateValue(value).date
        if (!Number.isFinite(until.getTime())) throw unsupported()
        result.until = hostedTime(until, form.kind === 'date' ? form : { kind: 'utc' })
        break
      }
      case 'BYDAY':
        if (!value.split(',').every((d) => /^([+-]?[1-9]|[+-]?[1-4]\d|[+-]?5[0-3])?(MO|TU|WE|TH|FR|SA|SU)$/.test(d))) throw unsupported()
        result.byDay = value.split(',')
        break
      case 'BYMONTHDAY':
        result.byMonthDay = ints(value, -31, 31)
        break
      case 'BYMONTH':
        result.byMonth = ints(value, 1, 12)
        break
      case 'WKST':
        // Monday is the default; another week start changes which weeks an interval counts.
        if (value !== 'MO') throw unsupported()
        break
      default:
        throw unsupported()
    }
  }
  if (!result.freq || (result.count !== undefined && result.until !== undefined)) throw unsupported()
  return result as HostedRule
}

export interface HostedOverride {
  recurrenceId: TimeValue
  start: TimeValue
  end: TimeValue
  summary: string
  location?: string
  description?: string
}

export interface HostedEventFields {
  uid: string
  sequence: number
  stamp: string
  start: TimeValue
  end: TimeValue
  summary: string
  location?: string
  description?: string
  rrule?: HostedRule
  exdates?: TimeValue[]
  overrides?: HostedOverride[]
  recurrenceId?: TimeValue
  /** CANCEL only: `attendee` when one guest was removed, `event` when the event or date is gone. */
  cancelScope?: 'attendee' | 'event'
}

function textFields(event: CalendarEvent, includeDescription: boolean) {
  return {
    summary: event.title,
    ...(event.location ? { location: event.location } : {}),
    ...(includeDescription && event.description ? { description: event.description } : {}),
  }
}

/**
 * The structured event of one invitation: the same fields its device file carries. Throws
 * InvitationUnsupportedError for an event the hosted service cannot express.
 */
export function hostedEventFields(input: InvitationIcsInput): HostedEventFields {
  const form = invitationTimeForm(input.series ?? input.event)
  const request = input.method === 'REQUEST'
  const event = input.event
  const series = !input.recurrenceId && !!event.recurrenceRule
  // A date this guest is not part of is excluded for them (as in the device file).
  const overrides = series && request ? (input.overrides ?? []) : []
  const left = overrides.filter((o) => o.cancelled).map((o) => o.recurrenceId)
  const changed = overrides.filter((o) => !o.cancelled)
  const exdates = series ? [...event.exceptions, ...left].sort((a, b) => a.getTime() - b.getTime()) : []
  if (exdates.length + changed.length > 50) throw new InvitationUnsupportedError('recurrence')
  return {
    uid: event.uid,
    sequence: input.sequence,
    stamp: extendedStamp(input.stamp),
    start: hostedTime(event.startDate, form),
    end: hostedTime(event.endDate, form),
    ...textFields(event, request && input.includeDescription),
    ...(series ? { rrule: hostedRule(event.recurrenceRule!, form) } : {}),
    ...(exdates.length ? { exdates: exdates.map((d) => hostedTime(d, form)) } : {}),
    ...(changed.length
      ? {
        overrides: changed.map((o) => ({
          recurrenceId: hostedTime(o.recurrenceId, form),
          start: hostedTime(o.event.startDate, form),
          end: hostedTime(o.event.endDate, form),
          ...textFields(o.event, input.includeDescription),
        })),
      }
      : {}),
    ...(input.recurrenceId ? { recurrenceId: hostedTime(input.recurrenceId, form) } : {}),
    ...(request ? {} : { cancelScope: input.cancelled ? 'event' as const : 'attendee' as const }),
  }
}

export interface HostedRecipient {
  email: string
  /** Random per delivery; a retry reuses it so the service sends at most once. */
  requestId: string
}

export interface HostedBatch {
  method: 'REQUEST' | 'CANCEL'
  locale: string
  organizer: string
  recipients: HostedRecipient[]
  event: HostedEventFields
}

/** `sent`: the mail provider accepted it. `failed`: not sent. `unknown`: it may have been sent. */
export type HostedOutcome = 'sent' | 'failed' | 'unknown'

/**
 * Send one batch (one method, one event payload, at most 10 recipients). Every recipient gets an
 * outcome. A refusal before dispatch fails all; a lost or unclear answer leaves all unknown, and is
 * never retried here: only the person retries, with the same request IDs.
 */
export async function sendHostedBatch(fetcher: BillingV2Fetch, batch: HostedBatch): Promise<Map<string, HostedOutcome>> {
  const all = (outcome: HostedOutcome) => new Map(batch.recipients.map((r) => [r.requestId, outcome]))
  let response: Response
  try {
    response = await fetcher(`${BILLING_API_URL}${ENDPOINT}`, {
      ...requestOptions,
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        version: CONTRACT_VERSION,
        locale: batch.locale,
        method: batch.method,
        organizer: batch.organizer,
        recipients: batch.recipients,
        event: batch.event,
      }),
    })
  } catch {
    // Offline before sending is still "maybe": the request may have left.
    return all('unknown')
  }
  // Refused before anything was dispatched.
  if ([400, 401, 403, 409, 413, 415, 429, 503].includes(response.status)) return all('failed')
  if (!response.ok) return all('unknown')
  let body: unknown
  try {
    body = await response.json()
  } catch {
    return all('unknown')
  }
  const results = (body as { results?: unknown } | null)?.results
  const outcomes = all('unknown')
  if (!Array.isArray(results)) return outcomes
  for (const result of results) {
    if (!result || typeof result !== 'object') continue
    const { requestId, outcome } = result as Record<string, unknown>
    if (typeof requestId !== 'string' || !outcomes.has(requestId)) continue
    outcomes.set(requestId, outcome === 'accepted' ? 'sent' : outcome === 'rejected' || outcome === 'limited' ? 'failed' : 'unknown')
  }
  return outcomes
}

import { describe, expect, it, vi } from 'vitest'
import { withInvitation, type CalendarEvent } from '@silentsuite/core'
import { fetchInvitationCapability, hostedEventFields, sendHostedBatch, type HostedBatch } from '../hosted'
import { prepareDeliveries, nextRevision } from '../prepare'

const ORGANIZER = 'host@example.com'
const STAMP = '20261220T090000Z'

function event(overrides: Partial<CalendarEvent> = {}): CalendarEvent {
  return {
    id: 'item', uid: 'uid-1', title: 'Planning', description: 'Secret notes', location: 'Room',
    startDate: new Date('2027-03-15T08:00:00Z'), endDate: new Date('2027-03-15T09:00:00Z'),
    allDay: false, timezone: 'Europe/Berlin', recurrenceRule: null, exceptions: [], alarms: [],
    created: new Date(), updated: new Date(), ...overrides,
  }
}

function batch(): HostedBatch {
  const plan = prepareDeliveries({
    organizer: ORGANIZER, sequence: 0, stamp: STAMP, current: { event: event() },
    before: [], after: ['a@example.com', 'b@example.com'], guestVisibleChange: false,
  })
  const input = plan.deliveries[0]!.build(false)
  return {
    method: 'REQUEST', locale: 'en', organizer: ORGANIZER,
    recipients: plan.deliveries.map((d) => ({ email: d.guest, requestId: d.id })),
    event: hostedEventFields(input),
  }
}

function json(status: number, body: unknown) {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })
}

describe('capability', () => {
  it('accepts only an enabled service with a valid organizer', async () => {
    const fetcher = vi.fn().mockResolvedValue(json(200, { enabled: true, organizer: 'Host@Example.com', maxGuests: 10 }))
    await expect(fetchInvitationCapability(fetcher)).resolves.toEqual({ enabled: true, organizer: 'Host@example.com', maxGuests: 10 })
    expect(fetcher.mock.calls[0]![1]).toMatchObject({ method: 'GET', credentials: 'include', redirect: 'error', cache: 'no-store' })
  })

  it.each([
    ['disabled', json(200, { enabled: false, organizer: ORGANIZER, maxGuests: 10 })],
    ['absent', new Response('', { status: 404 })],
    ['bad organizer', json(200, { enabled: true, organizer: 'Host <host@example.com>', maxGuests: 10 })],
  ])('treats a %s service as local only', async (_name, response) => {
    await expect(fetchInvitationCapability(vi.fn().mockResolvedValue(response))).resolves.toBeNull()
  })

  it('treats a network failure as local only', async () => {
    await expect(fetchInvitationCapability(vi.fn().mockRejectedValue(new TypeError('offline')))).resolves.toBeNull()
  })
})

describe('send', () => {
  it('posts structured fields with addresses only in the body', async () => {
    const fetcher = vi.fn().mockImplementation(async (_url, init: RequestInit) => {
      const body = JSON.parse(init.body as string)
      return json(200, { results: body.recipients.map((r: { requestId: string }, i: number) => ({ requestId: r.requestId, outcome: i === 0 ? 'accepted' : 'unknown' })) })
    })
    const request = batch()
    const outcomes = await sendHostedBatch(fetcher, request)
    const [url, init] = fetcher.mock.calls[0]!
    expect(String(url)).not.toContain('@')
    expect(String(url)).toMatch(/\/subscription\/event-invitations$/)
    expect(init).toMatchObject({ method: 'POST', credentials: 'include', redirect: 'error', cache: 'no-store', referrerPolicy: 'no-referrer' })
    const body = JSON.parse(init.body)
    expect(Object.keys(body).sort()).toEqual(['event', 'locale', 'method', 'organizer', 'recipients', 'version'])
    expect(body.event).toMatchObject({ uid: 'uid-1', sequence: 0, stamp: '2026-12-20T09:00:00Z', summary: 'Planning', start: { local: '2027-03-15T09:00:00', tz: 'Europe/Berlin' }, end: { local: '2027-03-15T10:00:00', tz: 'Europe/Berlin' } })
    expect(body.event.cancelScope).toBeUndefined()
    expect(body.event.description).toBeUndefined()
    expect([...outcomes.values()]).toEqual(['sent', 'unknown'])
  })

  it.each([400, 401, 403, 409, 413, 415, 429, 503])('reports %i as not sent to anyone', async (status) => {
    const outcomes = await sendHostedBatch(vi.fn().mockResolvedValue(json(status, {})), batch())
    expect([...outcomes.values()]).toEqual(['failed', 'failed'])
  })

  it('reports a lost answer as unknown and never retries it', async () => {
    const fetcher = vi.fn().mockRejectedValue(new TypeError('network'))
    const outcomes = await sendHostedBatch(fetcher, batch())
    expect(fetcher).toHaveBeenCalledTimes(1)
    expect([...outcomes.values()]).toEqual(['unknown', 'unknown'])
    const gateway = await sendHostedBatch(vi.fn().mockResolvedValue(new Response('', { status: 502 })), batch())
    expect([...gateway.values()]).toEqual(['unknown', 'unknown'])
  })

  it('maps rejected and limited outcomes to not sent', async () => {
    const request = batch()
    const fetcher = vi.fn().mockResolvedValue(json(200, { results: [
      { requestId: request.recipients[0]!.requestId, outcome: 'rejected' },
      { requestId: request.recipients[1]!.requestId, outcome: 'limited', retryAfter: 60 },
    ] }))
    expect([...(await sendHostedBatch(fetcher, request)).values()]).toEqual(['failed', 'failed'])
  })
})

describe('prepared deliveries', () => {
  it('sends notes only when chosen and never to a removed guest', () => {
    const previous = event({ unknownProperties: withInvitation([], { organizer: ORGANIZER, guests: ['a@example.com', 'gone@example.com'], sequence: 0, stamp: STAMP }) })
    const plan = prepareDeliveries({
      organizer: ORGANIZER, sequence: 1, stamp: STAMP,
      current: { event: { ...previous, title: 'Renamed' } }, previous: { event: previous },
      before: ['a@example.com', 'gone@example.com'], after: ['a@example.com'], guestVisibleChange: true,
    })
    expect(plan.deliveries.map((d) => [d.guest, d.method])).toEqual([['a@example.com', 'REQUEST'], ['gone@example.com', 'CANCEL']])
    expect(hostedEventFields(plan.deliveries[0]!.build(true)).description).toBe('Secret notes')
    const cancel = plan.deliveries[1]!.build(true)
    expect(cancel.includeDescription).toBe(false)
    expect(cancel.event.title).toBe('Planning')
    expect(new Set(plan.deliveries.map((d) => d.id)).size).toBe(2)
  })

  it('counts SEQUENCE up for visible changes and removals, not for added guests', () => {
    const opened = { managed: true, organizer: ORGANIZER, guests: ['a@example.com'], sequence: 3, stamp: STAMP }
    expect(nextRevision(opened, ORGANIZER, ['a@example.com', 'b@example.com'], false).sequence).toBe(3)
    expect(nextRevision(opened, ORGANIZER, ['a@example.com'], true).sequence).toBe(4)
    expect(nextRevision(opened, ORGANIZER, [], false).sequence).toBe(4)
    // A first invitation keeps a higher existing SEQUENCE and does not count up.
    expect(nextRevision({ managed: false, organizer: null, guests: [], sequence: 7, stamp: null }, ORGANIZER, ['a@example.com'], true).sequence).toBe(7)
    // The saved organizer stays, whatever the current sender is.
    expect(nextRevision(opened, 'other@example.com', ['a@example.com'], true).organizer).toBe(ORGANIZER)
  })
})

describe('contract fields', () => {
  it('writes all-day dates, structured rules and cancellation scope', () => {
    const series = event({ allDay: true, timezone: undefined, startDate: new Date(2027, 0, 4), endDate: new Date(2027, 0, 5), recurrenceRule: 'FREQ=WEEKLY;INTERVAL=2;BYDAY=MO,TH;UNTIL=20270301', exceptions: [new Date(2027, 0, 18)] })
    const fields = hostedEventFields({ method: 'REQUEST', event: series, organizer: ORGANIZER, guest: 'a@example.com', sequence: 1, stamp: STAMP, includeDescription: false })
    expect(fields).toMatchObject({
      start: { date: '2027-01-04' }, end: { date: '2027-01-05' },
      rrule: { freq: 'WEEKLY', interval: 2, byDay: ['MO', 'TH'], until: { date: '2027-03-01' } },
      exdates: [{ date: '2027-01-18' }],
    })
    const cancel = (cancelled: boolean) => hostedEventFields({ method: 'CANCEL', event: event(), organizer: ORGANIZER, guest: 'a@example.com', sequence: 1, stamp: STAMP, includeDescription: true, cancelled })
    expect(cancel(true).cancelScope).toBe('event')
    expect(cancel(false).cancelScope).toBe('attendee')
    expect(cancel(true).description).toBeUndefined()
  })

  it('refuses repeat rules the service does not accept', () => {
    const send = (rule: string) => () => hostedEventFields({ method: 'REQUEST', event: event({ recurrenceRule: rule }), organizer: ORGANIZER, guest: 'a@example.com', sequence: 0, stamp: STAMP, includeDescription: false })
    expect(send('FREQ=MONTHLY;BYDAY=MO;BYSETPOS=1')).toThrow()
    expect(send('FREQ=HOURLY')).toThrow()
    expect(send('FREQ=WEEKLY;WKST=SU;INTERVAL=2')).toThrow()
    expect(send('FREQ=WEEKLY;WKST=MO')).not.toThrow()
  })

  it('writes a UTC rule end for a timed series', () => {
    const fields = hostedEventFields({ method: 'REQUEST', event: event({ recurrenceRule: 'FREQ=DAILY;UNTIL=20270320T080000Z' }), organizer: ORGANIZER, guest: 'a@example.com', sequence: 0, stamp: STAMP, includeDescription: false })
    expect(fields.rrule).toEqual({ freq: 'DAILY', until: { utc: '2027-03-20T08:00:00Z' } })
  })
})

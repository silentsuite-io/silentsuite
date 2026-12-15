import 'fake-indexeddb/auto'
import { webcrypto } from 'node:crypto'
import { act, fireEvent, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { renderWithIntl } from '@/src/__tests__/render-with-intl'
import CalendarWorkspace from '@/app/(app)/calendar/calendar-workspace'
import { ensureEncryptedEnvelope } from '@/app/lib/data-cache'
import { getAccountEpoch } from '@/app/lib/account-epoch'
import { setHostedEnabled, type HostedSession, type HostedSource } from '@/app/lib/hosted-caldav/client'
import { HostedEvents } from '@/app/providers/hosted-events'
import { hostedEvents, resetHostedEvents, useHostedEvents } from '../hosted-events'
import { useAuthStore } from '../use-auth-store'
import { useEtebaseStore } from '../use-etebase-store'
import { useSyncStore } from '../use-sync-store'
import { useCalendarStore } from '../use-calendar-store'
import { usePreferencesSyncStore } from '../use-preferences-sync-store'

vi.mock('@/app/(app)/calendar/components/CalendarGrid', () => ({ CalendarGrid: () => null }))
vi.mock('@/app/components/MobileCollectionSheet', () => ({ MobileCollectionSheet: () => null }))
vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn() }), usePathname: () => '/calendar/' }))

const sourceId = crypto.randomUUID()
const resourceId = crypto.randomUUID()
const version = crypto.randomUUID()
const ics = ['BEGIN:VCALENDAR', 'VERSION:2.0', 'BEGIN:VEVENT', 'UID:work', 'DTSTART:20261215T120000Z',
  'DTEND:20261215T130000Z', 'SUMMARY:Workshop', 'X-KEEP:original', ' bytes', 'END:VEVENT', 'END:VCALENDAR', ''].join('\r\n')
const row = { resourceId, version, ics, rights: ['read', 'update', 'delete'] }
const page = { targetRevision: 1, reset: true, upserts: [row], removals: [], nextCursor: null, stale: false }
const origin = 'https://native.fixture.invalid'
const account = { serverUrl: origin + '/', authToken: 'x'.repeat(40) }
const view = useHostedEvents.getState
let source: HostedSource
let session: HostedSession
let changes: () => Response | Promise<Response>
const send = vi.fn<typeof fetch>()
const respond = (data: unknown, status = 200) => new Response(JSON.stringify(data), { status })
const writes = () => send.mock.calls.filter(([url]) => String(url).endsWith('/operations')).map(([, init]) => JSON.parse(String(init?.body)))

beforeEach(async () => {
  localStorage.clear()
  vi.stubGlobal('crypto', webcrypto)
  vi.stubGlobal('Uint8Array', Object.getPrototypeOf(Buffer))
  vi.stubGlobal('isSecureContext', true)
  expect(await ensureEncryptedEnvelope()).toBe(true)
  source = { sourceId, epoch: 1, revision: 1, state: 'active', lastSuccess: new Date().toISOString(),
    rights: ['read', 'create', 'update', 'delete'], capabilities: ['read', 'create', 'update', 'delete'],
    stale: false, pending: 0, atCapacity: false, validUntil: null, nextPoll: null, label: 'Work' }
  session = { origin, userId: 'owner', account, epoch: getAccountEpoch(), fingerprint: 'fixture' } as HostedSession
  useAuthStore.setState({ isAuthenticated: true, user: { id: 'owner' } as never, canWrite: () => true })
  useEtebaseStore.setState({ account: account as never, accountFingerprint: 'fixture', isInitialized: true, restoreBlocked: false })
  useSyncStore.setState({ isOnline: true })
  usePreferencesSyncStore.setState({ status: 'ready' })
  useCalendarStore.setState({ events: [], selectedEventId: null, searchQuery: '' })
  changes = () => respond(page)
  send.mockReset().mockImplementation(async url => {
    if (String(url).endsWith('/sources')) return respond({ enabled: true, sources: [source] })
    if (String(url).endsWith('/changes')) return changes()
    return respond({}, 404)
  })
  vi.stubGlobal('fetch', send)
})
afterEach(() => {
  resetHostedEvents(true)
  vi.unstubAllGlobals()
})

async function open() {
  setHostedEnabled(session, true)
  renderWithIntl(<HostedEvents />)
  await waitFor(() => expect(view().events[0]?.title).toBe('Workshop'))
}

it('keeps pages atomic, restarts on a moved cursor and drops revoked content', async () => {
  await open()
  source.revision++
  const delta = { ...page, targetRevision: 2, reset: false, removals: [resourceId], upserts: [], nextCursor: 'more' }
  changes = vi.fn().mockReturnValueOnce(respond(delta)).mockReturnValueOnce(respond({}, 503))
  await hostedEvents()!.refresh()
  expect(view().events[0]?.title).toBe('Workshop')
  expect(view().events[0]?.linked.update).toBe(false)
  changes = vi.fn().mockReturnValueOnce(respond(delta)).mockReturnValueOnce(respond({}, 409))
    .mockReturnValueOnce(respond({ ...page, targetRevision: 2, upserts: [] }))
  await hostedEvents()!.refresh()
  expect(view().events).toEqual([])
  source.revision++
  changes = () => respond({ ...page, targetRevision: 3 })
  await hostedEvents()!.refresh()
  expect(view().events).toHaveLength(1)
  source.rights = []
  await hostedEvents()!.refresh()
  expect(view().events).toEqual([])
})

it('keeps stale snapshots view-only, expires them and ignores a late page on opt-out', async () => {
  source.lastSuccess = new Date(Date.now() - 600001).toISOString()
  await open()
  expect(view().events[0]?.linked.update).toBe(false)
  source.validUntil = new Date(Date.now() - 1).toISOString()
  await hostedEvents()!.refresh()
  expect(view().events).toEqual([])
  source.validUntil = null
  let finish!: (r: Response) => void
  changes = () => new Promise(resolve => { finish = resolve })
  const pending = hostedEvents()!.refresh()
  await waitFor(() => expect(finish).toBeDefined())
  act(() => setHostedEnabled(session, false))
  finish(respond(page))
  await pending
  expect(view().events).toEqual([])
})

it('edits from workspace search, keeps provider data separate and recovers a lost receipt without another write', async () => {
  renderWithIntl(<><HostedEvents /><CalendarWorkspace /></>)
  expect(send).not.toHaveBeenCalled()
  act(() => setHostedEnabled(session, true))
  await waitFor(() => expect(view().events).toHaveLength(1))
  fireEvent.change(screen.getAllByRole('textbox', { name: 'Search events' })[0]!, { target: { value: 'Workshop' } })
  fireEvent.click(screen.getAllByRole('button', { name: /Workshop/ })[0]!)
  fireEvent.change(screen.getByRole('textbox', { name: 'Event title' }), { target: { value: 'Private edit' } })
  const original = send.getMockImplementation()!
  send.mockImplementation(async (url, init) => {
    if (String(url).endsWith('/operations')) throw new TypeError()
    if (String(url).endsWith('/operation-status') && writes().length) return respond({ opId: writes()[0].opId, phase: 'queued', result: null })
    return original(url, init)
  })
  fireEvent.click(screen.getByRole('button', { name: 'Done' }))
  await waitFor(() => expect(writes()).toHaveLength(1))
  expect(writes()[0]).toEqual({ opId: expect.any(String), epoch: 1, action: 'update', resourceId, baseVersion: version,
    componentKey: { uid: 'work', recurrenceId: null }, changes: [{ field: 'SUMMARY', before: 'Workshop', after: 'Private edit' }] })
  expect(JSON.stringify(localStorage)).not.toContain('Private edit')
  await act(async () => hostedEvents()!.refresh())
  expect(writes()).toHaveLength(1)
  expect(view().events[0]?.title).toBe('Workshop')
  expect(view().calendars[0]?.proposals[0]?.phase).toBe('queued')
  expect(useCalendarStore.getState().events).toEqual([])
})

it('holds an offline deletion on version change and refuses scheduling', async () => {
  await open()
  const event = view().events[0]!
  useSyncStore.setState({ isOnline: false })
  await useCalendarStore.getState().deleteEvent(event.id, event)
  source.revision++
  changes = () => respond({ ...page, targetRevision: 2, upserts: [{ ...row, version: crypto.randomUUID(),
    ics: ics.replace('UID:work', 'UID:work\r\nAtTen\r\n dee:mailto:guest@example.invalid') }] })
  useSyncStore.setState({ isOnline: true })
  await waitFor(() => expect(view().calendars[0]?.proposals[0]?.phase).toBe('conflict'))
  expect(view().events[0]?.linked.scheduled).toBe(true)
  expect(writes()).toEqual([])
})

it('uses the original bytes and exact override key, and deletes only a whole resource', async () => {
  const { operation, snapshot } = await import('@/app/lib/hosted-events/events')
  const recurring = ics.replace('SUMMARY:Workshop', 'RRULE:FREQ=DAILY\r\nSUMMARY:Workshop').replace('END:VCALENDAR',
    ['BEGIN:VEVENT', 'UID:work', 'RECURRENCE-ID:20261216T120000Z', 'DTSTART:20261216T123000Z',
      'DTEND:20261216T133000Z', 'SUMMARY:Moved', 'END:VEVENT', 'END:VCALENDAR'].join('\r\n'))
  const scope = { assertCurrent: vi.fn(), post: async () => ({ ...page, upserts: [{ ...row, ics: recurring }] }) }
  const data = await snapshot(scope as never, source)
  const member = data.members.get(resourceId)!
  const event = member.event
  const slot = new Date('2026-12-16T12:00Z')
  expect(operation(source, 'update', event, member, { title: 'Edited' }, slot)).toMatchObject({
    componentKey: { uid: 'work', recurrenceId: { form: 'utc', value: '20261216T120000Z' } },
    changes: [{ field: 'SUMMARY', before: 'Moved', after: 'Edited' }],
  })
  expect(() => operation(source, 'update', event, member, { title: 'Edited' }, event.startDate)).toThrow()
  expect(() => operation(source, 'delete', event, member, {}, slot)).toThrow()
  expect(operation(source, 'delete', event, member)).toEqual({ epoch: 1, opId: expect.any(String),
    action: 'delete', resourceId, baseVersion: version, scope: 'series' })
  expect(new TextDecoder().decode(member.record.body)).toBe(recurring)
})

it('creates a single event without a client UID and clears the encrypted proposal on logout', async () => {
  await open()
  const original = send.getMockImplementation()!
  send.mockImplementation(async (url, init) => String(url).endsWith('/operations')
    ? respond({ opId: writes()[0].opId, phase: 'queued', result: null }, 202) : original(url, init))
  await useCalendarStore.getState().createEvent({ calendarId: view().calendars[0]!.id,
    title: 'Lunch', startDate: new Date('2026-12-15T12:00Z'), endDate: new Date('2026-12-15T13:00Z') })
  await waitFor(() => expect(writes()).toHaveLength(1))
  expect(writes()[0]).toEqual({ action: 'create', epoch: 1, opId: expect.any(String), fields: { SUMMARY: 'Lunch',
    DTSTART: { form: 'utc', value: '20261215T120000Z' }, DTEND: { form: 'utc', value: '20261215T130000Z' } } })
  expect(view().events).toHaveLength(1)
  resetHostedEvents(true)
  expect(view().events).toEqual([])
  expect(Object.keys(localStorage).some(k => k.startsWith('ss-hosted-edit-v1:'))).toBe(false)
})

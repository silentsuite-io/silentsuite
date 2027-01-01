import 'fake-indexeddb/auto'
import { webcrypto } from 'node:crypto'
import { act, fireEvent, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { renderWithIntl } from '@/src/__tests__/render-with-intl'
import { CalendarListPanel } from '@/app/components/CalendarListPanel'
import ImportPage from '@/app/(app)/settings/import/page'
import CalendarWorkspace from '@/app/(app)/calendar/calendar-workspace'
import { ensureEncryptedEnvelope } from '@/app/lib/data-cache'
import { getAccountEpoch } from '@/app/lib/account-epoch'
import { HostedError, listSources, notifyHostedChanges, openHostedScope, type HostedSession, type HostedSource } from '@/app/lib/hosted-caldav/client'
import { HostedEvents } from '@/app/providers/hosted-events'
import { hostedEvents, resetHostedEvents, startHostedEvents, useHostedEvents } from '../hosted-events'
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
  renderWithIntl(<HostedEvents />)
  await waitFor(() => expect(view().events[0]?.title).toBe('Workshop'))
}

it('keeps external connections in Settings and waits for consent before provider discovery', async () => {
  send.mockResolvedValueOnce(respond({ enabled: true, sources: [] }))
  const panel = renderWithIntl(<CalendarListPanel />)
  expect(screen.queryByRole('link', { name: 'Connect an external calendar' })).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: 'Add calendar' }))
  expect(screen.getByPlaceholderText('Calendar name')).toBeVisible()
  expect(send).not.toHaveBeenCalled()
  panel.unmount()
  renderWithIntl(<ImportPage />)
  fireEvent.click(await screen.findByRole('button', { name: 'Connect CalDAV' }))
  expect(screen.getByLabelText('CalDAV address')).toBeVisible()
  expect(screen.queryByRole('switch', { name: 'Connected calendars' })).toBeNull()
  expect(send).toHaveBeenCalledOnce()
  expect(send.mock.calls[0]![0]).toMatch(/hosted-caldav\/sources$/)
})

it('ignores a legacy switch on an own server without a connected calendar endpoint', async () => {
  useAuthStore.setState({ user: { id: 'self-hosted' } } as never)
  localStorage.setItem('silentsuite-connected-caldav-v1:fixture', 'on')
  send.mockRejectedValue(new TypeError('Failed to fetch'))
  renderWithIntl(<HostedEvents />)
  await waitFor(() => expect(send).toHaveBeenCalledOnce())
  await act(async () => { await new Promise(resolve => setTimeout(resolve)) })
  expect(view().unavailable).toBe(false)
  expect(localStorage.getItem('silentsuite-connected-caldav-v1:fixture')).toBe('on')
  const now = vi.spyOn(Date, 'now')
  try {
    now.mockReturnValue(Date.now() + 16 * 60_000)
    hostedEvents()!.poll()
    expect(send).toHaveBeenCalledOnce()
    fireEvent.focus(window)
    await waitFor(() => expect(send).toHaveBeenCalledTimes(2))
  } finally { now.mockRestore() }
})

it('warns and retries when a known own-server connection fails to load after a restart', async () => {
  useAuthStore.setState({ user: { id: 'self-hosted' } } as never)
  const key = 'silentsuite-connected-caldav-seen-v1:fixture'
  localStorage.setItem(key, 'connected')
  send.mockRejectedValueOnce(new TypeError('Failed to fetch'))
  renderWithIntl(<HostedEvents />)
  await waitFor(() => expect(view().unavailable).toBe(true))
  expect(localStorage.getItem(key)).toBe('connected')
  act(() => hostedEvents()!.poll())
  await waitFor(() => expect(view().events[0]?.title).toBe('Workshop'))
  expect(view().unavailable).toBe(false)
})

it('leaves empty accounts idle until a later return, then picks up calendars connected elsewhere', async () => {
  send.mockResolvedValueOnce(respond({ enabled: true, sources: [] }))
  renderWithIntl(<HostedEvents />)
  await waitFor(() => expect(view().supported).toBe(true))
  const now = vi.spyOn(Date, 'now')
  try {
    fireEvent.focus(window)
    expect(send).toHaveBeenCalledOnce()
    now.mockReturnValue(Date.now() + 16 * 60_000)
    hostedEvents()!.poll()
    expect(send).toHaveBeenCalledOnce()
    fireEvent.focus(window)
    await waitFor(() => expect(view().calendars[0]?.name).toBe('Work'))
  } finally { now.mockRestore() }
})

it('refreshes an empty account immediately on a connection change', async () => {
  send.mockResolvedValueOnce(respond({ enabled: true, sources: [] }))
  renderWithIntl(<HostedEvents />)
  await waitFor(() => expect(view().supported).toBe(true))
  act(() => notifyHostedChanges())
  await waitFor(() => expect(view().events[0]?.title).toBe('Workshop'))
})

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

it('keeps stale snapshots view-only, expires them and ignores a late page on sign-out', async () => {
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
  act(() => resetHostedEvents(true))
  finish(respond(page))
  await pending
  expect(view().events).toEqual([])
})

it('edits from workspace search, keeps provider data separate and recovers a lost receipt without another write', async () => {
  renderWithIntl(<><HostedEvents /><CalendarWorkspace /></>)
  await waitFor(() => expect(view().events).toHaveLength(1))
  fireEvent.click(screen.getByRole('button', { name: 'Search events' }))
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
  const times = { startDate: new Date('2026-12-17T12:30Z'), endDate: new Date('2026-12-17T13:30Z') }
  expect(() => operation(source, 'update', event, member, times)).toThrow(/edit it in the original calendar/)
  expect(() => operation(source, 'update', event, member, { title: 'Edited', endDate: times.endDate })).toThrow()
  expect(operation(source, 'update', event, member, times, slot)).toMatchObject({
    changes: [{ field: 'DTSTART' }, { field: 'DTEND' }],
  })
  expect(operation(source, 'update', event, member, { title: 'Edited', startDate: event.startDate })).toMatchObject({
    changes: [{ field: 'SUMMARY', before: 'Workshop', after: 'Edited' }],
  })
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

async function queueOfflineEdit() {
  await open()
  const event = view().events[0]!
  useSyncStore.setState({ isOnline: false })
  await useCalendarStore.getState().updateEvent(event.id, { title: 'Offline workshop' }, event)
  expect(view().calendars[0]?.proposals[0]?.phase).toBe('local')
}

const draftKeys = () => Object.keys(localStorage).filter(key => key.startsWith('ss-hosted-edit-v1:'))

function disabledListing(s: HostedSource) {
  return { ...s, rights: [], capabilities: [], label: null }
}

it.each([false, true])('holds the snapshot read-only and recovers the draft (workspace reopened: %s)', async reopen => {
  await queueOfflineEdit()
  const keys = draftKeys()
  expect(keys).toHaveLength(1)
  const original = send.getMockImplementation()!
  send.mockClear().mockImplementation(async () => respond({ enabled: false, sources: [disabledListing(source)] }))
  useSyncStore.setState({ isOnline: true })
  await waitFor(() => expect(view().unavailable).toBe(true))
  expect(view().calendars[0]).toMatchObject({ stale: true, accessLevel: 0, proposals: [{ phase: 'local' }] })
  const event = view().events[0]!
  expect(event).toMatchObject({ title: 'Workshop', linked: { update: false, delete: false } })
  await expect(hostedEvents()!.save('create', event)).rejects.toThrow('Reopen the event')
  expect(draftKeys()).toEqual(keys)

  // On a fresh workspace the encrypted draft can predate every in-memory entry.
  if (reopen) {
    startHostedEvents(session)
    await waitFor(() => expect(view().unavailable).toBe(true))
  } else {
    await hostedEvents()!.refresh()
  }
  expect(draftKeys()).toEqual(keys)
  expect(send.mock.calls.every(([url]) => String(url).endsWith('/sources'))).toBe(true)
  send.mockImplementation(async (url, init) => String(url).endsWith('/operations')
    ? respond({ opId: writes()[0].opId, phase: 'queued', result: null }, 202) : original(url, init))
  await hostedEvents()!.refresh()
  expect(view().unavailable).toBe(false)
  expect(view().calendars[0]).toMatchObject({ stale: false, accessLevel: 2, proposals: [{ phase: 'queued' }] })
  expect(writes()).toHaveLength(1)
  expect(writes()[0].changes[0].after).toBe('Offline workshop')
})

it.each(['disconnect', 'disconnect after restart', 'expiry'])('prunes only the affected calendar and draft on %s during an outage', async loss => {
  const other = { ...source, sourceId: crypto.randomUUID(), label: 'Other' }
  let sources = [source, other]
  let enabled = true
  const original = send.getMockImplementation()!
  send.mockImplementation(async (url, init) => String(url).endsWith('/sources')
    ? respond({ enabled, sources: enabled ? sources : sources.map(disabledListing) }) : original(url, init))
  await open()
  await waitFor(() => expect(view().events).toHaveLength(2))
  useSyncStore.setState({ isOnline: false })
  for (const event of view().events) {
    await useCalendarStore.getState().updateEvent(event.id, { title: 'Offline workshop' }, event)
  }
  expect(draftKeys()).toHaveLength(2)
  enabled = false
  useSyncStore.setState({ isOnline: true })
  await waitFor(() => expect(view().unavailable).toBe(true))
  expect(view().events).toHaveLength(2)

  if (loss === 'disconnect') {
    sources = [source]
    // Settings broadcasts the changed source after a successful disconnect.
    act(() => notifyHostedChanges(other.sourceId))
  } else if (loss === 'disconnect after restart') {
    sources = [source]
    startHostedEvents(session)
  } else {
    other.validUntil = new Date(Date.now() - 1).toISOString()
    await hostedEvents()!.refresh()
  }
  await waitFor(() => expect(draftKeys()).toHaveLength(1))
  expect(draftKeys()[0]).toContain(source.sourceId)
  expect(view().calendars.map(c => c.source.sourceId)).toEqual([source.sourceId])
  if (loss !== 'disconnect after restart') {
    expect(view().events).toHaveLength(1)
    expect(view().calendars[0]).toMatchObject({ name: 'Work', stale: true, accessLevel: 0, proposals: [{ phase: 'local' }] })
  }
  expect(writes()).toEqual([])
})

it('retains the complete snapshot and encrypted draft across two cursor conflicts', async () => {
  await queueOfflineEdit()
  const keys = draftKeys()
  expect(keys).toHaveLength(1)
  source.revision++
  const conflict = vi.fn(() => respond({}, 409))
  changes = conflict
  useSyncStore.setState({ isOnline: true })
  await waitFor(() => expect(conflict).toHaveBeenCalledTimes(2))
  expect(view().events[0]?.title).toBe('Workshop')
  expect(view().events[0]?.linked.update).toBe(false)
  expect(view().calendars[0]?.stale).toBe(true)
  expect(draftKeys()).toEqual(keys)
  expect(writes()).toEqual([])
  changes = () => respond({ ...page, targetRevision: 2, upserts: [{ ...row, version: crypto.randomUUID() }] })
  await hostedEvents()!.refresh()
  expect(view().calendars[0]?.proposals[0]?.phase).toBe('conflict')
  expect(writes()).toEqual([])
})

it('shows uncertain data as stale, holds edits until recovery and clears on read loss', async () => {
  await queueOfflineEdit()
  source.state = 'uncertain'
  source.rights = ['read']
  useSyncStore.setState({ isOnline: true })
  await waitFor(() => expect(view().calendars[0]?.stale).toBe(true))
  expect(view().events[0]?.title).toBe('Workshop')
  expect(view().events[0]?.linked.delete).toBe(false)
  expect(view().calendars[0]?.accessLevel).toBe(0)
  expect(draftKeys()).toHaveLength(1)
  hostedEvents()!.clear()
  await hostedEvents()!.refresh()
  expect(view().events[0]?.title).toBe('Workshop')
  expect(view().calendars[0]?.proposals[0]?.phase).toBe('local')
  expect(writes()).toEqual([])
  source.rights = []
  await hostedEvents()!.refresh()
  expect(view().events).toEqual([])
  expect(draftKeys()).toHaveLength(0)
})

it('keeps fenced drafts through pause and resume, checks receipts and dismisses under the original epoch', async () => {
  await queueOfflineEdit()
  const keys = draftKeys()
  hostedEvents()!.clear()
  source.state = 'paused'
  source.epoch++
  source.rights = []
  useSyncStore.setState({ isOnline: true })
  await waitFor(() => expect(view().calendars[0]?.source.state).toBe('paused'))
  expect(view().events).toEqual([])
  expect(draftKeys()).toEqual(keys)
  source.epoch++
  source.state = 'initializing'
  await hostedEvents()!.refresh()
  expect(draftKeys()).toEqual(keys)
  expect(view().events).toEqual([])
  source.state = 'active'
  source.rights = ['read', 'update']
  await hostedEvents()!.refresh()
  expect(send.mock.calls.some(([url]) => String(url).endsWith('/operation-status'))).toBe(true)
  expect(view().calendars[0]?.proposals[0]).toMatchObject({ phase: 'denied', body: { epoch: 1 } })
  expect(writes()).toEqual([])
  hostedEvents()!.clear()
  await hostedEvents()!.refresh()
  const calendar = view().calendars[0]!
  expect(calendar.proposals[0]?.phase).toBe('denied')
  hostedEvents()!.dismiss(calendar.id, calendar.proposals[0]!)
  expect(draftKeys()).toHaveLength(0)
})

it('honours an applied receipt from the original epoch after a lost response', async () => {
  await open()
  const original = send.getMockImplementation()!
  send.mockImplementation(async (url, init) => {
    if (String(url).endsWith('/operations')) throw new TypeError()
    if (String(url).endsWith('/operation-status') && writes().length) {
      return respond({ opId: writes()[0].opId, phase: 'applied', result: { resourceId, removed: true } })
    }
    return original(url, init)
  })
  const event = view().events[0]!
  await useCalendarStore.getState().deleteEvent(event.id, event)
  await waitFor(() => expect(view().unavailable).toBe(true))
  expect(writes()).toHaveLength(1)
  expect(draftKeys()).toHaveLength(1)
  hostedEvents()!.clear()
  source.epoch++
  source.revision++
  changes = () => respond({ ...page, targetRevision: source.revision, upserts: [] })
  await hostedEvents()!.refresh()
  expect(view().events).toEqual([])
  expect(view().calendars[0]?.proposals).toEqual([])
  expect(draftKeys()).toHaveLength(0)
  expect(writes()).toHaveLength(1)
})

it('clears an unknown outcome once the server settles it, without another write', async () => {
  await open()
  const original = send.getMockImplementation()!
  let phase = 'unknown'
  send.mockImplementation(async (url, init) => {
    if (String(url).endsWith('/operations')) return respond({ opId: writes()[0].opId, phase: 'queued', result: null }, 202)
    if (String(url).endsWith('/operation-status') && writes().length) {
      return respond({ opId: writes()[0].opId, phase, result: phase === 'applied' ? { resourceId, removed: true } : null })
    }
    return original(url, init)
  })
  const event = view().events[0]!
  await useCalendarStore.getState().deleteEvent(event.id, event)
  await waitFor(() => expect(writes()).toHaveLength(1))
  await hostedEvents()!.refresh()
  await waitFor(() => expect(view().calendars[0]?.proposals[0]?.phase).toBe('unknown'))
  phase = 'applied'
  await hostedEvents()!.refresh()
  await waitFor(() => expect(view().calendars[0]?.proposals).toEqual([]))
  expect(writes()).toHaveLength(1)
})

it('keeps the calendar usable when a draft was sealed with a key that is gone', async () => {
  await open()
  const original = send.getMockImplementation()!
  send.mockImplementation(async (url, init) => {
    if (String(url).endsWith('/operations')) return respond({ opId: writes()[0].opId, phase: 'conflict', result: null }, 202)
    return original(url, init)
  })
  const event = view().events[0]!
  await useCalendarStore.getState().deleteEvent(event.id, event)
  await waitFor(() => expect(view().calendars[0]?.proposals[0]?.phase).toBe('conflict'))
  const key = draftKeys()[0]!
  const sealed = JSON.parse(localStorage.getItem(key)!)
  localStorage.setItem(key, JSON.stringify({ ...sealed, ct: sealed.ct.map((byte: number) => byte ^ 1) }))
  hostedEvents()!.clear()
  await hostedEvents()!.refresh()
  expect(view().unavailable).toBe(false)
  expect(view().calendars[0]).toMatchObject({ stale: false, accessLevel: 2, proposals: [] })
  expect(view().events).toHaveLength(1)
  expect(draftKeys()).toEqual([key])
  expect(writes()).toHaveLength(1)
})

it('accepts an uncertain read-only source and preserves a 1 MiB fallback on the second page', async () => {
  const { snapshot } = await import('@/app/lib/hosted-events/events')
  source.state = 'uncertain'
  source.stale = true
  source.rights = ['read']
  const secondId = crypto.randomUUID()
  const original = ics.replace('UID:work', 'UID:second').replace('Workshop', 'Café')
  const dense = original.replace('original', 'original' + '\\'.repeat(1048576 - Buffer.byteLength(original)))
  const icsBase64 = Buffer.from(dense).toString('base64')
  expect(icsBase64).toHaveLength(1398104)
  changes = vi.fn()
    .mockReturnValueOnce(respond({ ...page, stale: true, upserts: [{ ...row, rights: ['read'] }], nextCursor: 'second' }))
    .mockReturnValueOnce(respond({ ...page, stale: true, upserts: [{ resourceId: secondId, version, rights: ['read'], icsBase64 }] }))
  const scope = openHostedScope(session, 'read')
  try {
    const listed = (await listSources(scope)).sources[0]!
    expect(listed).toMatchObject({ state: 'uncertain', stale: true, rights: ['read'], lastSuccess: source.lastSuccess })
    const data = await snapshot(scope, listed)
    expect(data.stale).toBe(true)
    expect(data.members.size).toBe(2)
    const second = data.members.get(secondId)!
    expect(second.event).toMatchObject({ uid: 'second', title: 'Café', revision: version })
    expect(second.record.meta.capabilities.update).toBe(false)
    expect(Buffer.from(second.record.body).equals(Buffer.from(dense))).toBe(true)
  } finally { scope.close() }
})

it('rejects ambiguous, noncanonical, malformed UTF-8 and oversized calendar content', async () => {
  const { snapshot } = await import('@/app/lib/hosted-events/events')
  const scope = openHostedScope(session, 'read')
  const padded = Buffer.from(ics + ' '.repeat((4 - ics.length % 3) % 3)).toString('base64')
  const invalid = Buffer.concat([Buffer.from(ics.replace('Workshop', '')), Buffer.from([255])])
  try {
    for (const payload of [
      {}, { ics, icsBase64: padded }, { icsBase64: padded.slice(0, -2) },
      { icsBase64: padded + '\n' }, { icsBase64: padded.slice(0, -3) + 'B==' },
      { icsBase64: invalid.toString('base64') }, { ics: ics + '\ud800' },
      { ics: ics + 'é'.repeat(524288) },
      { icsBase64: Buffer.from(ics.padEnd(1048577, ' ')).toString('base64') },
      { icsBase64: padded.padEnd(1398105, ' ') },
    ]) {
      changes = () => respond({ ...page, upserts: [{ resourceId, version, rights: ['read'], ...payload }] })
      await expect(snapshot(scope, source)).rejects.toBeInstanceOf(HostedError)
    }
  } finally { scope.close() }
})

it('keeps unsent edits across a missing list endpoint until membership is confirmed', async () => {
  await queueOfflineEdit()
  const keys = draftKeys()
  expect(keys).toHaveLength(1)
  const original = send.getMockImplementation()!
  send.mockImplementation(async () => respond({}, 404))
  useSyncStore.setState({ isOnline: true })
  await waitFor(() => expect(view().events).toEqual([]))
  await hostedEvents()!.refresh()
  expect(view().events).toEqual([])
  expect(draftKeys()).toEqual(keys)
  expect(view().unavailable).toBe(true)
  send.mockImplementation(async (url, init) => String(url).endsWith('/operations')
    ? respond({ opId: writes()[0].opId, phase: 'queued', result: null }, 202) : original(url, init))
  await hostedEvents()!.refresh()
  expect(view().calendars[0]?.proposals[0]?.phase).toBe('queued')
  expect(writes()).toHaveLength(1)
})

it('hides the connect shortcut for an empty disabled service', async () => {
  send.mockResolvedValueOnce(respond({ enabled: false, sources: [] }))
  renderWithIntl(<><HostedEvents /><CalendarListPanel /></>)
  await waitFor(() => expect(view().supported).toBe(true))
  expect(screen.queryByRole('link', { name: 'Connect an external calendar' })).toBeNull()
})

import { act, fireEvent, screen, waitFor, within } from '@testing-library/react'
import { renderWithIntl } from '@/src/__tests__/render-with-intl'
import { afterEach, beforeEach, expect, it, onTestFinished, vi } from 'vitest'
import { bumpAccountEpoch, getAccountEpoch } from '@/app/lib/account-epoch'
import { SharingTabs } from '@/app/lib/outbound-caldav/settings-entry'
import { ExternalSharingPublisher } from '@/app/lib/outbound-caldav/mount'
import { useOutboundStatusStore } from '@/app/lib/outbound-caldav/session'
import { useSyncStore } from '@/app/stores/use-sync-store'
import { useAuthStore } from '@/app/stores/use-auth-store'
import { useEtebaseStore } from '@/app/stores/use-etebase-store'
import { useExperimentalStore } from '@/app/stores/use-experimental-store'
import ExternalSharingPage from './page'

vi.mock('next/navigation', () => ({ useSearchParams: () => new URLSearchParams(window.location.search) }))

const fixture = vi.hoisted(() => ({
  source: vi.fn(), canWrite: vi.fn(() => true), getContents: vi.fn(), reconcile: vi.fn(),
  account: { serverUrl: 'https://native.fixture.invalid/', authToken: 'synthetic-owner-auth', getCollectionManager: vi.fn() },
}))

// Approvals are encrypted collection items; the page reads them through this module, and create and
// revoke through the owner control keep them in step.
const approval = vi.hoisted(() => ({
  loaded: new Map(), saveV2: vi.fn(), deleteV2: vi.fn(), verifyV2: vi.fn(),
  load: vi.fn<(context: object) => Promise<Map<never, never>>>(),
  state: vi.fn<(grant: { id: string }, approvals: unknown) => 'approved' | 'needs_confirmation' | 'mismatch'>(),
  write: vi.fn<(grant: { id: string }, context: object) => Promise<void>>(),
  remove: vi.fn<(grantId: string, context: object) => Promise<void>>(),
  // The publisher's own check; unreadable unless a test says otherwise.
  approved: vi.fn<(context: object, grant: { id: string }) => Promise<boolean>>(),
}))
vi.mock('@/app/lib/outbound-caldav/approval', () => ({
  ExistingApprovalError: class extends Error {},
  saveApprovalV2: approval.saveV2, deleteApprovalV2: approval.deleteV2, verifyApprovalV2: approval.verifyV2,
  loadApprovals: approval.load, grantApprovalState: approval.state,
  writeGrantApproval: approval.write, deleteGrantApproval: approval.remove, publicationApproval: approval.approved,
}))

vi.mock('@/app/stores/use-auth-store', async () => {
  const { create } = await import('zustand')
  return { useAuthStore: create(() => ({ isAuthenticated: true, user: { id: 'auth-user' }, canWrite: fixture.canWrite })) }
})
vi.mock('@/app/stores/use-etebase-store', async () => {
  const { create } = await import('zustand')
  return { useEtebaseStore: create(() => ({
    isInitialized: true, restoreBlocked: false, account: fixture.account, accountFingerprint: 'fingerprint-a',
    collections: { calendar: [{ uid: 'owned' }, { uid: 'shared' }, { uid: 'birthdays' }, { uid: 'replica' }] },
  })) }
})
vi.mock('@/app/stores/use-sync-store', async () => {
  const { create } = await import('zustand')
  return { useSyncStore: create(() => ({ isOnline: true })) }
})
// The fake native account does not start the SDK. Keep using the real source
// eligibility helpers without sending a WASM load through the owner API stub.
// Core's pinned fetch admits plain fake collections like these without pinning them, so its
// stand-in is the account's own fetch.
vi.mock('@silentsuite/core', async () => {
  const constants = await import('../../../../../../packages/core/src/etebase/constants')
  const { parseBirthdayMarker } = await import('../../../../../../packages/core/src/birthdays/birthday-calendar')
  return {
    ...constants, parseBirthdayMarker, CollectionKeyPinError: class extends Error {},
    getCollection: (account: typeof fixture.account, uid: string) => account.getCollectionManager().fetch(uid),
  }
})
vi.mock('@/app/lib/outbound-caldav/publisher', async (importOriginal) => ({
  ...await importOriginal<object>(), reconcileCopies: fixture.reconcile,
}))
vi.mock('@/app/lib/outbound-caldav/projection', () => ({
  projectBusy: () => ({ available: true, busy: [] }), parseBookingInterval: () => null,
}))

const grant = {
  id: 'share-1', label: 'Synthetic recipient', sourceUid: 'owned', sourceToken: 'source-token', mode: 'full', zone: 'UTC',
  generation: 1, phase: 'fresh', lastPublishedAt: '2026-12-01T10:00:00Z', coverageStart: null, coverageEnd: null,
}
const COLLECTION_TYPES: Record<string, string> = {
  task: 'etebase.vtodo', book: 'etebase.vcard', note: 'etebase.md.note', replica: 'silentsuite.replica',
}

const page = '/settings/external-sharing'
/** The page as its tab links open it: apps and people with mode=dav, agents without a mode. */
const agentTab = () => window.history.replaceState(null, '', page)
const appsTab = () => window.history.replaceState(null, '', page + '?mode=dav')
const settings = () => <><ExternalSharingPublisher /><ExternalSharingPage /></>

function renderSettings() {
  return renderWithIntl(settings())
}

beforeEach(() => {
  useSyncStore.setState({ isOnline: true })
  appsTab()
  localStorage.clear()
  useOutboundStatusStore.setState({ current: null, viewers: 0, changes: 0 })
  fixture.reconcile.mockReset()
  approval.saveV2.mockReset()
  approval.deleteV2.mockReset()
  approval.verifyV2.mockReset()
  approval.state.mockReset().mockReturnValue('approved')
  approval.write.mockReset().mockResolvedValue(undefined)
  approval.remove.mockReset().mockResolvedValue(undefined)
  approval.load.mockReset().mockResolvedValue(approval.loaded)
  approval.approved.mockReset().mockRejectedValue(new Error('approvals unavailable'))
  useExperimentalStore.setState({ hydrated: true })
  useEtebaseStore.setState({ collections: { calendar: [{ uid: 'owned' }, { uid: 'shared' }, { uid: 'birthdays' }, { uid: 'replica' }] } } as never)
  vi.stubGlobal('isSecureContext', true)
  fixture.canWrite.mockReturnValue(true)
  useEtebaseStore.setState({ account: fixture.account, accountFingerprint: 'fingerprint-a', isInitialized: true })
  fixture.account.getCollectionManager.mockReturnValue({
    fetch: fixture.source,
    getItemManager: () => ({}),
  })
  fixture.source.mockImplementation(async (uid: string) => ({
    uid, accessLevel: 1, isDeleted: false, verify: () => true,
    getCollectionType: () => COLLECTION_TYPES[uid.split('-')[0]!] ?? 'etebase.vevent',
    getMeta: () => ({ name: uid === 'owned' ? 'Personal calendar' : uid, color: uid === 'owned' ? undefined : '#1aB2c3' }),
    item: { getContent: () => new TextEncoder().encode(uid === 'birthdays'
      ? '{"type":"silentsuite.birthdays","v":1,"state":"active"}' : '') },
  }))
})

afterEach(() => { act(() => useAuthStore.setState({ hostedPlan: null })); vi.useRealTimers(); vi.unstubAllGlobals() })

it('keeps only explicit listing and revocation available after a downgrade', async () => {
  const send = vi.fn<typeof fetch>().mockImplementation(async (_url, init) => init?.method === 'DELETE'
    ? new Response(null, { status: 204 }) : Response.json({ grants: [grant] }))
  vi.stubGlobal('fetch', send)
  useAuthStore.setState({ hostedPlan: 'free' })
  const view = renderSettings()
  try {
    expect(screen.getByText(/External shares are paused on Free/)).toBeVisible()
    expect(send).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: 'List shares' }))
    await screen.findByText('Synthetic recipient')
    expect(screen.queryByText('Create a share')).toBeNull()
    expect(screen.queryByRole('button', { name: /Confirm share/ })).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Revoke access for Synthetic recipient' }))
    fireEvent.click(screen.getByRole('button', { name: 'Revoke access', exact: true }))
    await screen.findByText('No shares.')
    expect(send.mock.calls.map(([url, init]) => [String(url).split('/outbound-caldav')[1], init?.method])).toEqual([
      ['/grants?kinds=1&availability=1', 'GET'], ['/capability?kinds=1&availability=1&grantsV2=1&calendarNames=1&calendarColors=1', 'GET'], ['/grants/share-1?kinds=1&availability=1', 'DELETE'],
    ])
    expect(approval.write).not.toHaveBeenCalled()
  } finally {
    view.unmount()
    useAuthStore.setState({ hostedPlan: null })
  }
})

it('only asks for server support in a read-only session, then lists and revokes an existing grant explicitly', async () => {
  fixture.canWrite.mockReturnValue(false)
  const send = vi.fn<typeof fetch>().mockImplementation(async (_url, init) => init?.method === 'DELETE'
    ? new Response(null, { status: 204 }) : Response.json({ grants: [grant] }))
  vi.stubGlobal('fetch', send)
  renderSettings()
  expect(await screen.findByText('Creating shares requires an online connection and write access.')).toBeVisible()
  await waitFor(() => expect(send).toHaveBeenCalledOnce())
  expect(screen.queryByRole('heading', { name: 'Create a share' })).not.toBeInTheDocument()
  fireEvent.click(screen.getByRole('button', { name: 'List shares' }))
  await screen.findByText('Synthetic recipient')
  expect(screen.getByText('Status at the last successful check.')).toBeInTheDocument()
  fireEvent.click(screen.getByRole('button', { name: 'Revoke access for Synthetic recipient' }))
  fireEvent.click(screen.getByRole('button', { name: 'Revoke access', exact: true }))
  await screen.findByText('No shares.')
  expect(send.mock.calls.map(([url, init]) => [String(url).split('/outbound-caldav')[1], init?.method])).toEqual([
    ['/capability?kinds=1&availability=1&grantsV2=1&calendarNames=1&calendarColors=1', 'GET'],
    ['/grants?kinds=1&availability=1', 'GET'], ['/capability?kinds=1&availability=1&grantsV2=1&calendarNames=1&calendarColors=1', 'GET'], ['/grants/share-1?kinds=1&availability=1', 'DELETE'],
  ])
  expect(approval.remove).toHaveBeenCalledWith('share-1', expect.objectContaining({ account: fixture.account }))
})

it('uses only verified calendars the account administers, requires consent, then discards credentials that arrive after a downgrade', async () => {
  let finishCreate!: (result: Response) => void
  const pending = new Promise<Response>((resolve) => { finishCreate = resolve })
  const send = vi.fn<typeof fetch>().mockImplementation(async (url, init) => {
    if (init?.method === 'POST') return pending
    if (new URL(String(url)).pathname.endsWith('/capability')) return Response.json({ enabled: true, kinds: ['events', 'tasks', 'contacts', 'notes'] })
    if (new URL(String(url)).pathname.endsWith('/sources')) return Response.json({ sourceUids: ['owned', 'birthdays', 'replica'] })
    return Response.json({ grants: [] })
  })
  vi.stubGlobal('fetch', send)
  renderSettings()
  const personal = await screen.findByRole('checkbox', { name: 'Personal calendar' })
  expect(screen.queryByRole('checkbox', { name: 'shared' })).not.toBeInTheDocument()
  expect(screen.queryByRole('checkbox', { name: 'birthdays' })).not.toBeInTheDocument()
  expect(screen.queryByRole('checkbox', { name: 'replica' })).not.toBeInTheDocument()
  expect(send.mock.calls.filter(([, init]) => init?.method === 'POST')).toHaveLength(0)
  expect(screen.queryByRole('note')).not.toBeInTheDocument()
  fireEvent.click(personal)
  expect(screen.getByRole('note')).toHaveTextContent(
    'This calendar will no longer be end-to-end encrypted. SilentSuite keeps a readable copy on its servers so the other app can reach it. The recipient can see every event detail and can add, change or delete events. Revoking access stops future access, but copies the recipient already downloaded stay with them.',
  )
  const access = screen.getByLabelText('Access', { exact: true })
  fireEvent.change(access, { target: { value: 'scheduler' } })
  const schedulingWarning = screen.getByRole('note')
  expect(schedulingWarning).toHaveTextContent(
    'Your busy times will no longer be end-to-end encrypted. SilentSuite keeps the combined busy times from 1 calendar and the bookings people make in readable form on its servers. Busy times can reveal your schedule.',
  )
  expect(screen.getByRole('option', { name: 'Availability + bookings', selected: true })).toBeInTheDocument()
  expect(screen.getByText("Shows when you're busy, never event names or details. The app can also add and manage its own bookings.")).toBeVisible()
  fireEvent.change(access, { target: { value: 'full' } })
  expect(screen.getByRole('checkbox', { name: 'Personal calendar' })).toBeChecked()
  fireEvent.change(screen.getByLabelText('Recipient label'), { target: { value: 'Synthetic recipient' } })
  fireEvent.change(screen.getByLabelText('Timezone for events without a timezone'), { target: { value: 'UTC' } })
  const submit = screen.getByRole('button', { name: 'Create share' })
  expect(submit).toBeDisabled()
  fireEvent.click(screen.getByRole('checkbox', { name: 'I confirm these collections, recipient and access.' }))
  fireEvent.click(submit)
  await waitFor(() => expect(send.mock.calls.filter(([, init]) => init?.method === 'POST')).toHaveLength(1))
  const write = send.mock.calls.find(([, init]) => init?.method === 'POST')![1]!
  expect(JSON.parse(write.body as string)).toEqual({
    mode: 'full', label: 'Synthetic recipient', zone: 'UTC', accessLevel: 'read_write', sources: [{ uid: 'owned', kind: 'events' }],
  })
  act(() => useAuthStore.setState({ hostedPlan: 'free' }))
  expect(write.signal?.aborted).toBe(true)
  await act(async () => finishCreate(Response.json({ grant, username: 'test-user', password: 'synthetic-share-secret', davUrl: 'https://dav.fixture.invalid/caldav/' })))
  expect(screen.queryByDisplayValue('synthetic-share-secret')).not.toBeInTheDocument()
  expect(screen.getByRole('button', { name: 'List shares' })).toBeVisible()
})

it('fences account switches while capability is in flight', async () => {
  let finish!: (result: Response) => void
  const pending = new Promise<Response>((resolve) => { finish = resolve })
  const send = vi.fn<typeof fetch>().mockReturnValue(pending)
  vi.stubGlobal('fetch', send)
  renderSettings()
  await waitFor(() => expect(send).toHaveBeenCalledTimes(1))
  act(() => {
    bumpAccountEpoch()
    useEtebaseStore.setState({ accountFingerprint: 'fingerprint-b' })
  })
  expect(send.mock.calls[0]![1]?.signal?.aborted).toBe(true)
  await act(async () => finish(Response.json({ enabled: true, kinds: ['events'], availabilityOnly: true })))
  expect(screen.queryByRole('option', { name: 'Availability only' })).toBeNull()
  // The new account starts over with a request of its own.
  expect(send.mock.calls.slice(0, 2).map(([url]) => String(url).split('/outbound-caldav')[1])).toEqual(Array(2).fill('/capability?kinds=1&availability=1&grantsV2=1&calendarNames=1&calendarColors=1'))
  expect(send.mock.calls[1]![1]?.signal?.aborted).toBe(false)
})


it('keeps the publisher and manual controls closed on an insecure web page', () => {
  vi.stubGlobal('isSecureContext', false)
  const send = vi.fn<typeof fetch>()
  vi.stubGlobal('fetch', send)
  renderSettings()
  expect(screen.queryByRole('button', { name: 'List shares' })).not.toBeInTheDocument()
  expect(send).not.toHaveBeenCalled()
})

function capableFetch(owned: string[]) {
  const send = vi.fn<typeof fetch>().mockImplementation(async (url, init) => {
    if (init?.method === 'POST') return Response.json({
      grant: { ...grant, mode: 'scheduler', sourceUid: 'cal-b', sources: [{ uid: 'cal-b', token: 'token-b' }, { uid: 'cal-a', token: 'token-a' }] }, username: 'test-user', password: 'synthetic-share-secret', davUrl: 'https://dav.fixture.invalid/caldav/',
    })
    if (new URL(String(url)).pathname.endsWith('/capability')) return Response.json({ enabled: true })
    if (new URL(String(url)).pathname.endsWith('/sources')) return Response.json({ sourceUids: owned })
    return Response.json({ grants: [] })
  })
  vi.stubGlobal('fetch', send)
  return send
}

function useCalendars(uids: string[]) {
  useEtebaseStore.setState({ collections: { calendar: uids.map((uid) => ({ uid })) } } as never)
  return capableFetch(uids)
}

it('puts access first and builds a scheduling share from the ticked calendars', async () => {
  const send = useCalendars(['cal-a', 'cal-b', 'cal-c'])
  renderSettings()
  const access = await screen.findByLabelText('Access', { exact: true })
  await screen.findByRole('checkbox', { name: 'cal-a' })
  expect(screen.queryByRole('option', { name: 'Availability only' })).toBeNull()
  const form = access.closest('form')!
  expect(form.querySelector('select, input')).toBe(access)
  fireEvent.change(access, { target: { value: 'scheduler' } })
  expect(screen.queryByLabelText('Calendar', { exact: true })).not.toBeInTheDocument()
  const busy = screen.getByRole('group', { name: 'Calendars that count as busy' })
  for (const name of ['cal-a', 'cal-b', 'cal-c']) expect(screen.getByRole('checkbox', { name })).toBeChecked()
  expect(busy).toBeInTheDocument()
  const bookings = screen.getByLabelText('Bookings go to') as HTMLSelectElement
  expect(bookings.value).toBe('')
  expect([...bookings.options].map((option) => option.text)).toEqual(['Choose a calendar', 'cal-a', 'cal-b', 'cal-c'])
  expect(screen.getByRole('note')).toHaveTextContent('combined busy times from 3 calendars and the bookings')

  fireEvent.change(bookings, { target: { value: 'cal-c' } })
  fireEvent.change(screen.getByLabelText('Recipient label'), { target: { value: 'Synthetic recipient' } })
  fireEvent.change(screen.getByLabelText('Timezone for events without a timezone'), { target: { value: 'UTC' } })
  const consent = screen.getByRole('checkbox', { name: 'I confirm these calendars, recipient, access and timezone.' })
  fireEvent.click(consent)
  expect(consent).toBeChecked()
  fireEvent.click(screen.getByRole('checkbox', { name: 'cal-c' }))
  expect(consent).not.toBeChecked()
  expect(bookings.value).toBe('')
  expect([...bookings.options].map((option) => option.text)).toEqual(['Choose a calendar', 'cal-a', 'cal-b'])
  expect(screen.getByRole('note')).toHaveTextContent('combined busy times from 2 calendars and the bookings')
  fireEvent.click(screen.getByRole('checkbox', { name: 'cal-a' }))
  expect(screen.getByRole('note')).toHaveTextContent('combined busy times from 1 calendar and the bookings')
  fireEvent.click(screen.getByRole('checkbox', { name: 'cal-a' }))

  fireEvent.change(bookings, { target: { value: 'cal-b' } })
  fireEvent.click(consent)
  fireEvent.click(screen.getByRole('button', { name: 'Create share' }))
  await screen.findByDisplayValue('synthetic-share-secret')
  const write = send.mock.calls.find(([, init]) => init?.method === 'POST')![1]!
  expect(JSON.parse(write.body as string)).toEqual({
    sourceUid: 'cal-b', mode: 'scheduler', zone: 'UTC', label: 'Synthetic recipient', busySourceUids: ['cal-a'],
  })
  // The new share is approved for exactly the calendars the server confirmed.
  expect(approval.write).toHaveBeenCalledWith(expect.objectContaining({
    id: 'share-1', mode: 'scheduler', sources: [{ uid: 'cal-b', token: 'token-b', kind: 'events' }, { uid: 'cal-a', token: 'token-a', kind: 'events' }],
  }), expect.objectContaining({ account: fixture.account }), 'create', false)
})

it('ticks nothing when more than 8 calendars are eligible and allows at most 8', async () => {
  const uids = Array.from({ length: 9 }, (_, index) => `cal-${index + 1}`)
  useCalendars(uids)
  renderSettings()
  await screen.findByRole('checkbox', { name: 'cal-1' })
  fireEvent.change(screen.getByLabelText('Access', { exact: true }), { target: { value: 'scheduler' } })
  const boxes = uids.map((name) => screen.getByRole('checkbox', { name }))
  for (const box of boxes) expect(box).not.toBeChecked()
  expect([...(screen.getByLabelText('Bookings go to') as HTMLSelectElement).options].map((option) => option.text)).toEqual(['Choose a calendar'])
  for (const box of boxes.slice(0, 8)) fireEvent.click(box)
  expect(boxes[8]).toBeDisabled()
  expect(screen.getByRole('note')).toHaveTextContent('combined busy times from 8 calendars')
  fireEvent.click(boxes[0]!)
  expect(boxes[8]).toBeEnabled()
})

it('creates an availability login for explicit picks and revokes it without copying bookings', async () => {
  const sources = ['Work', 'Family', 'Personal'].map((uid) => ({ uid, token: 'token-' + uid, kind: 'events' }))
  const shared = { ...grant, sourceUid: 'Work', mode: 'scheduler', accessLevel: 'read_only', sources }
  const { routes, send } = useAgentFetch()
  useEtebaseStore.setState({ collections: { calendar: sources.map(({ uid }) => named(uid)) } } as never)
  routes['/capability'] = () => Response.json({ enabled: true, kinds: ['events'], agentPairing: true, availabilityOnly: true, calendarNames: true })
  routes['/sources'] = () => Response.json({ sourceUids: sources.map(({ uid }) => uid) })
  renderSettings()
  await screen.findByRole('checkbox', { name: 'Work' })
  fireEvent.change(screen.getByLabelText('Access'), { target: { value: 'availability' } })
  expect(screen.getByRole('option', { name: 'Availability only', selected: true })).toBeInTheDocument()
  expect(screen.getByText("Shows when you're busy, never event names or details.")).toBeVisible()
  expect(screen.queryByLabelText('Bookings go to')).toBeNull()
  expect(new URL(String(send.mock.calls.find(([url]) => String(url).includes('/sources?'))![0])).search).toBe('?kinds=1')
  const check = (name: string) => screen.getByRole('checkbox', { name })
  for (const { uid } of sources) expect(check(uid)).not.toBeChecked()
  const consent = screen.getByRole('checkbox', { name: /I confirm/ })
  fireEvent.change(screen.getByLabelText('Recipient label'), { target: { value: grant.label } })
  fireEvent.change(screen.getByLabelText('Timezone for events without a timezone'), { target: { value: 'UTC' } })
  fireEvent.click(check('Work'))
  fireEvent.click(check('Personal'))
  fireEvent.click(consent)
  fireEvent.click(check('Family'))
  expect(consent).not.toBeChecked()
  expect(screen.getByRole('note')).toHaveTextContent('without event details')
  routes['/grants'] = () => Response.json({
    grant: shared, username: 'test-user', password: 'synthetic', davUrl: 'https://dav.fixture.invalid/',
  })
  fireEvent.click(consent)
  fireEvent.click(screen.getByRole('button', { name: 'Create share' }))
  await screen.findByLabelText('Password')
  expect(screen.getByText('Availability only')).toBeVisible()
  expect(approval.write.mock.calls[0]![0]).toMatchObject(shared)
  const [url, options] = send.mock.calls.find(([, init]) => init?.method === 'POST')!
  expect(new URL(String(url)).search).toBe('?kinds=1&availability=1')
  expect(JSON.parse(String(options?.body))).toEqual({
    mode: 'scheduler', sourceUid: 'Work', busySourceUids: ['Family', 'Personal'], accessLevel: 'read_only', label: grant.label, zone: 'UTC',
  })
  fireEvent.click(screen.getByRole('button', { name: 'Done' }))
  routes['/grants'] = () => Response.json({ grants: [shared] })
  routes['/grants/share-1'] = () => new Response(null, { status: 204 })
  fireEvent.click(screen.getByRole('button', { name: 'List shares' }))
  await screen.findByText(grant.label)
  expect(rowText(grant.label)).toContain('Availability only')
  fireEvent.click(screen.getByRole('button', { name: 'Revoke access for Synthetic recipient' }))
  fireEvent.click(screen.getByRole('button', { name: 'Revoke access', exact: true }))
  await waitFor(() => expect(screen.queryByText(grant.label)).toBeNull())
  expect(fixture.reconcile).not.toHaveBeenCalled()
  expect(send.mock.calls.some(([, init]) => init?.method === 'DELETE')).toBe(true)
})

it('lists the calendars of a scheduling share and flags a missing one', async () => {
  const named = (uid: string, name: string) => ({ uid, getMeta: () => ({ name }) })
  useEtebaseStore.setState({ collections: { calendar: [named('cal-a', 'Personal'), named('cal-b', 'Work')] } } as never)
  vi.stubGlobal('fetch', vi.fn<typeof fetch>().mockImplementation(async () => Response.json({ grants: [{
    ...grant, label: 'Cal.com', mode: 'scheduler', sourceUid: 'cal-a', sourceToken: null, phase: 'stale', pendingCopies: 0,
    sources: [{ uid: 'cal-a', token: 'token-a' }, { uid: 'cal-b', token: 'token-b' }, { uid: 'cal-gone', token: null }],
  }] })))
  renderSettings()
  fireEvent.click(screen.getByRole('button', { name: 'List shares' }))
  await screen.findByText('Cal.com')
  expect(rowText('Cal.com')).toBe('Cal.com · Availability + bookings · Personal, Work · Out of date')
  expect(screen.getByText('A calendar in this share is no longer available. Revoke this share and create a new one.')).toBeInTheDocument()
})

it('copies bookings before revoking a scheduling share and asks when some could not be added', async () => {
  const send = vi.fn<typeof fetch>().mockImplementation(async (_url, init) => init?.method === 'DELETE'
    ? new Response(null, { status: 204 }) : Response.json({ grants: [{ ...grant, mode: 'scheduler' }] }))
  vi.stubGlobal('fetch', send)
  fixture.reconcile.mockResolvedValueOnce(2).mockResolvedValueOnce(1)
  renderSettings()
  fireEvent.click(screen.getByRole('button', { name: 'List shares' }))
  await screen.findByText('Synthetic recipient')
  fireEvent.click(screen.getByRole('button', { name: 'Revoke access for Synthetic recipient' }))
  fireEvent.click(screen.getByRole('button', { name: 'Revoke access', exact: true }))
  await screen.findByText('2 bookings could not be added to your calendar. Revoke anyway?')
  expect(fixture.reconcile).toHaveBeenCalledWith(expect.objectContaining({ control: expect.anything() }), 'share-1')
  fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
  fireEvent.click(screen.getByRole('button', { name: 'Revoke access for Synthetic recipient' }))
  fireEvent.click(screen.getByRole('button', { name: 'Revoke access', exact: true }))
  await screen.findByText('1 booking could not be added to your calendar. Revoke anyway?')
  expect(send.mock.calls.some(([, init]) => init?.method === 'DELETE')).toBe(false)
  fireEvent.click(screen.getByRole('button', { name: 'Revoke access', exact: true }))
  await screen.findByText('No shares.')
  expect(fixture.reconcile).toHaveBeenCalledTimes(2)
  // The passive publisher may also list shares; only one write is sent.
  expect(send.mock.calls.map(([url, init]) => [String(url).split('/outbound-caldav')[1], init?.method])
    .filter(([, method]) => method !== 'GET')).toEqual([['/grants/share-1?kinds=1&availability=1', 'DELETE']])
})

function revokeAfterFailedCopy(state: () => Response) {
  const listed = { ...grant, mode: 'scheduler', pendingCopies: 0 }
  const send = vi.fn<typeof fetch>().mockImplementation(async (url, init) => {
    if (init?.method === 'DELETE') return new Response(null, { status: 204 })
    if (new URL(String(url)).pathname.endsWith('/state')) return state()
    return Response.json({ grants: [listed] })
  })
  vi.stubGlobal('fetch', send)
  fixture.reconcile.mockRejectedValueOnce(new Error('copy failed'))
  return { send, listed }
}

async function startRevoke() {
  renderSettings()
  fireEvent.click(screen.getByRole('button', { name: 'List shares' }))
  await screen.findByText('Synthetic recipient')
  fireEvent.click(screen.getByRole('button', { name: 'Revoke access for Synthetic recipient' }))
  fireEvent.click(screen.getByRole('button', { name: 'Revoke access', exact: true }))
}

async function confirmRevoke(send: ReturnType<typeof vi.fn<typeof fetch>>) {
  expect(send.mock.calls.some(([, init]) => init?.method === 'DELETE')).toBe(false)
  fireEvent.click(screen.getByRole('button', { name: 'Revoke access', exact: true }))
  await screen.findByText('No shares.')
  expect(send.mock.calls.filter(([, init]) => init?.method === 'DELETE')).toHaveLength(1)
}

it('re-reads the pending count from the server when copying before revoke fails', async () => {
  // The listed grant reports 0; only the fresh state read knows about the 3 uncopied bookings.
  const { send, listed } = revokeAfterFailedCopy(() => Response.json({
    grant: { ...listed, pendingCopies: 3 }, full: [], busy: [], work: [],
  }))
  await startRevoke()
  await screen.findByText('3 bookings could not be added to your calendar. Revoke anyway?')
  await confirmRevoke(send)
})

it('asks before revoking when neither the copy nor the pending count can be confirmed', async () => {
  const { send } = revokeAfterFailedCopy(() => new Response(null, { status: 503 }))
  await startRevoke()
  await screen.findByText('Some bookings may not have been added to your calendar. Revoke anyway?')
  await confirmRevoke(send)
})

function rowText(label: string) {
  return screen.getByText(label, { selector: 'span' }).closest('p')!.textContent
}

const MIXED = { calendar: ['cal-a'], tasks: ['task-a'], contacts: ['book-a'], notes: ['note-a'] }
const named = (uid: string) => ({ uid, getMeta: () => ({ name: uid }) })

function useMixedCollections() {
  useEtebaseStore.setState({ collections: Object.fromEntries(Object.entries(MIXED).map(([key, uids]) => [key, uids.map(named)])) } as never)
}

const mixedGrant = {
  ...grant, label: 'Claude agent', sourceUid: 'cal-a', sourceToken: 'composite-token', accessLevel: 'read_only', publishFailure: null,
  sources: [
    { uid: 'cal-a', token: 'token-a', kind: 'events', davPath: '/outbound-caldav/calendars/share-1/events-1/' },
    { uid: 'task-a', token: 'token-b', kind: 'tasks', davPath: '/outbound-caldav/calendars/share-1/tasks-2/' },
    { uid: 'book-a', token: 'token-c', kind: 'contacts', davPath: '/outbound-caldav/addressbooks/share-1/contacts-3/' },
    { uid: 'note-a', token: 'token-d', kind: 'notes', davPath: '/outbound-caldav/notes/share-1/notes-4/' },
  ],
}

function mixedFetch(listed: object[] = [], calendarNames?: boolean, calendarColors?: boolean) {
  const send = vi.fn<typeof fetch>().mockImplementation(async (url, init) => {
    if (init?.method === 'POST') return Response.json({
      grant: mixedGrant, username: 'test-user', password: 'synthetic-share-secret', davUrl: 'https://dav.fixture.invalid/outbound-caldav/',
    })
    if (new URL(String(url)).pathname.endsWith('/capability')) return Response.json({ enabled: true, calendarNames, calendarColors, kinds: ['events', 'tasks', 'contacts', 'notes'] })
    if (new URL(String(url)).pathname.endsWith('/sources')) return Response.json({ sourceUids: Object.values(MIXED).flat() })
    return Response.json({ grants: listed })
  })
  vi.stubGlobal('fetch', send)
  return send
}

async function openForm() {
  renderSettings()
  await screen.findByRole('checkbox', { name: 'cal-a' })
}

it('offers each kind of collection, notebooks included, to a signed-in account whatever the old Notes choice says', async () => {
  localStorage.setItem('silentsuite-experimental-v1', '[]')
  useMixedCollections()
  mixedFetch()
  await openForm()
  expect(await screen.findByRole('checkbox', { name: 'note-a' })).toBeInTheDocument()
  expect(screen.queryByRole('option', { name: 'Availability only' })).toBeNull()
  const picker = screen.getByRole('group', { name: 'What to share' })
  for (const [group, name] of [['Calendars', 'cal-a'], ['Task lists', 'task-a'], ['Address books', 'book-a'], ['Notebooks', 'note-a']]) {
    expect(within(screen.getByRole('group', { name: group })).getByRole('checkbox', { name })).not.toBeChecked()
  }
  expect(picker).toContainElement(screen.getByRole('group', { name: 'Address books' }))
  expect(picker).toContainElement(screen.getByRole('group', { name: 'Notebooks' }))
})

it('limits scheduling access to calendars', async () => {
  useMixedCollections()
  mixedFetch()
  await openForm()
  fireEvent.click(screen.getByRole('checkbox', { name: 'book-a' }))
  fireEvent.change(screen.getByLabelText('Access', { exact: true }), { target: { value: 'scheduler' } })
  expect(screen.queryByRole('group', { name: 'What to share' })).not.toBeInTheDocument()
  expect(screen.getByRole('checkbox', { name: 'cal-a' })).toBeInTheDocument()
  for (const name of ['task-a', 'book-a', 'note-a']) expect(screen.queryByRole('checkbox', { name })).not.toBeInTheDocument()
  expect([...(screen.getByLabelText('Bookings go to') as HTMLSelectElement).options].map((option) => option.text)).toEqual(['Choose a calendar', 'cal-a'])
  expect(screen.getAllByRole('note')).toHaveLength(1)
  expect(screen.getByLabelText('Timezone for events without a timezone')).toBeInTheDocument()
})

it('stacks one warning per ticked kind and shows the timezone only for calendars and task lists', async () => {
  useMixedCollections()
  mixedFetch()
  await openForm()
  await screen.findByRole('checkbox', { name: 'note-a' })
  const zone = () => screen.queryByLabelText('Timezone for events without a timezone')
  expect(zone()).not.toBeInTheDocument()
  fireEvent.click(screen.getByRole('checkbox', { name: 'book-a' }))
  fireEvent.click(screen.getByRole('checkbox', { name: 'note-a' }))
  expect(zone()).not.toBeInTheDocument()
  const revoking = 'Revoking access stops future access, but copies the recipient already downloaded stay with them.'
  expect(screen.getAllByRole('note').map((note) => note.textContent)).toEqual([
    "This address book will no longer be end-to-end encrypted. SilentSuite keeps a readable copy on its servers. It holds other people's personal details, such as phone numbers, addresses, birthdays and photos. Share it only with an app or service you trust with their data. The recipient can add, change or delete contacts. " + revoking,
    'This notebook will no longer be end-to-end encrypted. SilentSuite keeps a readable copy on its servers. The recipient can read every note and can add, change or delete notes. Do not share a notebook that holds passwords, keys or recovery codes. ' + revoking,
  ])
  fireEvent.click(screen.getByRole('checkbox', { name: 'task-a' }))
  expect(zone()).toBeInTheDocument()
  fireEvent.click(screen.getByRole('checkbox', { name: 'cal-a' }))
  const notes = screen.getAllByRole('note').map((note) => note.textContent)
  expect(notes).toHaveLength(4)
  expect(notes[0]).toBe('This calendar will no longer be end-to-end encrypted. SilentSuite keeps a readable copy on its servers so the other app can reach it. The recipient can see every event detail and can add, change or delete events. ' + revoking)
  expect(notes[1]).toBe('This task list will no longer be end-to-end encrypted. SilentSuite keeps a readable copy on its servers so the other app can reach it. The recipient can see every task and can add, change, complete or delete tasks. ' + revoking)
  fireEvent.click(screen.getByRole('checkbox', { name: 'cal-a' }))
  fireEvent.click(screen.getByRole('checkbox', { name: 'task-a' }))
  expect(zone()).not.toBeInTheDocument()
  expect(screen.getAllByRole('note')).toHaveLength(2)
})

it.each([[false, false], [true, false], [false, true], [true, true]])('creates a read-only share across kinds after consent (names %s, colors %s)', async (calendarNames, calendarColors) => {
  useMixedCollections()
  const send = mixedFetch([], calendarNames, calendarColors)
  await openForm()
  await screen.findByRole('checkbox', { name: 'note-a' })
  fireEvent.change(screen.getByLabelText('Access', { exact: true }), { target: { value: 'read_only' } })
  expect(screen.getByText("The recipient can see everything in these collections but can't add, change or delete anything.")).toBeInTheDocument()
  // Ticked out of display order; the share keeps calendars, task lists, address books and notebooks in that order.
  for (const name of ['note-a', 'book-a', 'task-a', 'cal-a']) fireEvent.click(screen.getByRole('checkbox', { name }))
  expect(!!screen.queryByText(/SilentSuite calendar colors and any later color changes/)).toBe(calendarColors)
  const notice = screen.queryByText(/The server and recipient can read these calendar names/)
  if (calendarNames) expect(notice?.parentElement?.querySelector('ul')?.textContent).toBe('cal-a')
  else expect(notice).toBeNull()
  const notes = screen.getAllByRole('note').map((note) => note.textContent ?? '')
  expect(notes).toHaveLength(4)
  for (const text of notes) expect(text).not.toMatch(/add, change|change, complete/)
  expect(notes[2]).toContain('Share it only with an app or service you trust with their data. Revoking access')
  fireEvent.change(screen.getByLabelText('Recipient label'), { target: { value: 'Claude agent' } })
  fireEvent.change(screen.getByLabelText('Timezone for events without a timezone'), { target: { value: 'UTC' } })
  const submit = screen.getByRole('button', { name: 'Create share' })
  expect(submit).toBeDisabled()
  const consent = screen.getByRole('checkbox', { name: 'I confirm these collections, recipient and access.' })
  fireEvent.click(consent)
  fireEvent.click(screen.getByRole('checkbox', { name: 'book-a' }))
  expect(consent).not.toBeChecked()
  fireEvent.click(screen.getByRole('checkbox', { name: 'book-a' }))
  fireEvent.click(consent)
  fireEvent.click(submit)
  await screen.findByDisplayValue('synthetic-share-secret')
  const write = send.mock.calls.find(([, init]) => init?.method === 'POST')!
  expect(String(write[0]).split('/outbound-caldav')[1]).toBe('/grants?kinds=1&availability=1')
  expect(JSON.parse(write[1]!.body as string)).toEqual({
    ...(calendarNames ? { calendarNames: ['cal-a', null, null, null] } : {}),
    ...(calendarColors ? { calendarColors: ['#1AB2C3', null, null, null] } : {}),
    mode: 'full', label: 'Claude agent', zone: 'UTC', accessLevel: 'read_only',
    sources: [{ uid: 'cal-a', kind: 'events' }, { uid: 'task-a', kind: 'tasks' }, { uid: 'book-a', kind: 'contacts' }, { uid: 'note-a', kind: 'notes' }],
  })
  expect(approval.write).toHaveBeenCalledTimes(1)
  expect(approval.write).toHaveBeenCalledWith(expect.objectContaining({ id: 'share-1', accessLevel: 'read_only', sources: mixedGrant.sources }),
    expect.objectContaining({ account: fixture.account }), 'create', calendarColors)
  expect(screen.getByText('Copy these credentials now. The password is shown once. You can give them to an app or an AI agent.')).toBeInTheDocument()
  const value = (label: string) => (screen.getByLabelText(label) as HTMLInputElement).value
  expect(value('Username')).toBe('test-user')
  expect(value('Password')).toBe('synthetic-share-secret')
  expect(value('CalDAV address for calendars and task lists')).toBe('https://dav.fixture.invalid/outbound-caldav/')
  expect(value('CardDAV address for address books')).toBe('https://dav.fixture.invalid/outbound-caldav/addressbooks/share-1/')
  expect(value('WebDAV address for notebooks')).toBe('https://dav.fixture.invalid/outbound-caldav/notes/share-1/')
})

it('sends UTC for a share without calendars or task lists and shows only the addresses it uses', async () => {
  useMixedCollections()
  const send = mixedFetch()
  const contactsOnly = { ...mixedGrant, sourceUid: 'book-a', sourceToken: 'token-c', accessLevel: 'read_write',
    sources: [{ uid: 'book-a', token: 'token-c', kind: 'contacts', davPath: '/outbound-caldav/addressbooks/share-1/contacts-1/' }] }
  send.mockImplementation(async (url, init) => {
    if (init?.method === 'POST') return Response.json({ grant: contactsOnly, username: 'test-user', password: 'synthetic-share-secret', davUrl: 'https://dav.fixture.invalid/outbound-caldav/' })
    if (new URL(String(url)).pathname.endsWith('/sources')) return Response.json({ sourceUids: Object.values(MIXED).flat() })
    if (new URL(String(url)).pathname.endsWith('/capability')) return Response.json({ enabled: true, kinds: ['events', 'tasks', 'contacts', 'notes'] })
    return Response.json({ grants: [] })
  })
  await openForm()
  fireEvent.click(screen.getByRole('checkbox', { name: 'book-a' }))
  fireEvent.change(screen.getByLabelText('Recipient label'), { target: { value: 'Agent' } })
  fireEvent.click(screen.getByRole('checkbox', { name: 'I confirm these collections, recipient and access.' }))
  fireEvent.click(screen.getByRole('button', { name: 'Create share' }))
  await screen.findByDisplayValue('synthetic-share-secret')
  const write = send.mock.calls.find(([, init]) => init?.method === 'POST')![1]!
  expect(JSON.parse(write.body as string)).toMatchObject({ zone: 'UTC', accessLevel: 'read_write', sources: [{ uid: 'book-a', kind: 'contacts' }] })
  expect(screen.getByLabelText('CardDAV address for address books')).toBeInTheDocument()
  expect(screen.queryByLabelText('CalDAV address for calendars and task lists')).not.toBeInTheDocument()
  expect(screen.queryByLabelText('WebDAV address for notebooks')).not.toBeInTheDocument()
})

it.each([
  ['item_too_large', 'One item is too large.'],
  ['share_too_large', 'This share is too large.'],
  ['invalid_item', 'One item has an invalid format.'],
  ['source_unavailable', 'The source is unavailable.'],
])('shows %s only beside the affected share', async (publishFailure, message) => {
  useMixedCollections()
  mixedFetch([{ ...mixedGrant, phase: 'stale', publishFailure }, {
    ...mixedGrant, id: 'share-2', label: 'Calendar app', sourceToken: 'token-a',
    sources: [{ ...mixedGrant.sources[0], davPath: '/outbound-caldav/calendars/share-2/full/' }],
  }])
  renderSettings()
  fireEvent.click(screen.getByRole('button', { name: 'List shares' }))
  const ownerRow = (await screen.findByText('Claude agent')).closest('li')
  expect(ownerRow).toContainElement(screen.getByText(message))
  expect(screen.getByText('Calendar app')).toBeInTheDocument()
})

it('summarises a share row with its access, first two names and status', async () => {
  useMixedCollections()
  mixedFetch([mixedGrant, { ...mixedGrant, id: 'share-2', label: 'Calendar app', accessLevel: 'read_write', phase: 'unpublished',
    sourceToken: 'token-a', sources: [{ ...mixedGrant.sources[0], davPath: '/outbound-caldav/calendars/share-2/full/' }] }])
  renderSettings()
  fireEvent.click(screen.getByRole('button', { name: 'List shares' }))
  await screen.findByText('Claude agent')
  expect(rowText('Claude agent')).toBe('Claude agent · Read only · cal-a, task-a, +2 more · Published')
  expect(rowText('Calendar app')).toBe('Calendar app · Full access · cal-a · Waiting for first publication')
  expect(screen.queryByRole('button', { name: 'Confirm share for Claude agent' })).not.toBeInTheDocument()
})

it('asks the owner to confirm a share without an approval, then shows its normal state', async () => {
  useMixedCollections()
  const send = mixedFetch([mixedGrant])
  approval.state.mockReturnValue('needs_confirmation')
  approval.write.mockImplementation(async () => { approval.state.mockReturnValue('approved') })
  renderSettings()
  fireEvent.click(screen.getByRole('button', { name: 'List shares' }))
  await screen.findByText('Claude agent')
  await waitFor(() => expect(rowText('Claude agent')).toBe('Claude agent · Read only · cal-a, task-a, +2 more · Needs your confirmation · Still shared, not updated'))
  expect(approval.load).toHaveBeenCalledTimes(1)
  expect(approval.load).toHaveBeenCalledWith(expect.objectContaining({ account: fixture.account }))
  expect(approval.state).toHaveBeenCalledWith(expect.objectContaining({ id: 'share-1' }), approval.loaded)
  fireEvent.click(screen.getByRole('button', { name: 'Confirm share for Claude agent' }))
  const note = screen.getByText('Confirm that this share may include:').parentElement!
  expect((await within(note).findAllByRole('listitem')).map((item) => item.textContent)).toEqual(['cal-a · Calendar', 'task-a · Task list', 'book-a · Address book', 'note-a · Notebook'])
  fireEvent.click(within(note).getByRole('button', { name: 'Cancel' }))
  expect(screen.queryByText('Confirm that this share may include:')).not.toBeInTheDocument()
  expect(approval.write).not.toHaveBeenCalled()
  fireEvent.click(screen.getByRole('button', { name: 'Confirm share for Claude agent' }))
  const lists = send.mock.calls.length
  const confirm = within(screen.getByText('Confirm that this share may include:').parentElement!).getByRole('button', { name: 'Confirm', exact: true })
  await waitFor(() => expect(confirm).toBeEnabled())
  fireEvent.click(confirm)
  await waitFor(() => expect(rowText('Claude agent')).toBe('Claude agent · Read only · cal-a, task-a, +2 more · Published'))
  expect(approval.write).toHaveBeenCalledTimes(1)
  expect(approval.write).toHaveBeenCalledWith(expect.objectContaining({ id: 'share-1', sources: mixedGrant.sources }),
    expect.objectContaining({ account: fixture.account }))
  // Approvals are read again after the confirmation.
  await waitFor(() => expect(approval.load).toHaveBeenCalledTimes(2))
  expect(screen.queryByRole('button', { name: 'Confirm share for Claude agent' })).not.toBeInTheDocument()
  expect(screen.queryByText('Confirm that this share may include:')).not.toBeInTheDocument()
  await waitFor(() => expect(send.mock.calls.length).toBeGreaterThan(lists))
  expect(send.mock.calls.filter(([, init]) => init?.method !== 'GET')).toHaveLength(0)
})

it('tells the owner to recreate a share whose collections no longer match the approval', async () => {
  useMixedCollections()
  mixedFetch([{ ...mixedGrant, phase: 'stale' }])
  approval.state.mockReturnValue('mismatch')
  renderSettings()
  fireEvent.click(screen.getByRole('button', { name: 'List shares' }))
  await screen.findByText('Claude agent')
  await waitFor(() => expect(rowText('Claude agent')).toBe(
    'Claude agent · Read only · cal-a, task-a, +2 more · Not published: the shared collections changed. Revoke this share and create it again.',
  ))
  expect(screen.queryByRole('button', { name: 'Confirm share for Claude agent' })).not.toBeInTheDocument()
  expect(screen.getByRole('button', { name: 'Revoke access for Claude agent' })).toBeEnabled()
})

it.each([
  ['?mode=dav', 'Apps and people'], ['?mode=agent', 'AI agents'], ['', 'AI agents'],
])('opens the right tab for %s and says that it is not encrypted', async (search, current) => {
  window.history.replaceState(null, '', page + search)
  mixedFetch()
  renderSettings()
  const tabs = within(await screen.findByRole('navigation', { name: 'Sharing with' }))
  expect(tabs.getAllByRole('link').map((link) => [link.textContent, link.getAttribute('href')])).toEqual([
    ['SilentSuite users', '/settings/sharing'],
    ['Apps and people', '/settings/external-sharing?mode=dav'],
    ['AI agents', '/settings/external-sharing'],
  ])
  expect(tabs.getByRole('link', { current: 'page' })).toHaveTextContent(current)
  expect(screen.getByRole('heading', { name: current, level: 2 })).toBeInTheDocument()
  expect(screen.getByText('Not end-to-end encrypted')).toBeVisible()
  expect(screen.queryByText('End-to-end encrypted')).toBeNull()
})

it('says when approvals could not be read and reads them again on List shares', async () => {
  useMixedCollections()
  mixedFetch([mixedGrant])
  approval.state.mockReturnValue('needs_confirmation')
  approval.load.mockRejectedValueOnce(new Error('approvals unavailable'))
  renderSettings()
  fireEvent.click(screen.getByRole('button', { name: 'List shares' }))
  await screen.findByText('Claude agent')
  await waitFor(() => expect(rowText('Claude agent')).toBe('Claude agent · Read only · cal-a, task-a, +2 more · Could not check the approval'))
  expect(screen.queryByRole('button', { name: 'Confirm share for Claude agent' })).not.toBeInTheDocument()
  fireEvent.click(screen.getByRole('button', { name: 'List shares' }))
  await waitFor(() => expect(rowText('Claude agent')).toBe('Claude agent · Read only · cal-a, task-a, +2 more · Needs your confirmation · Still shared, not updated'))
  expect(approval.load).toHaveBeenCalledTimes(2)
})

it('confirms only collections it can identify on this device', async () => {
  useMixedCollections()
  const hidden = { uid: 'book-hidden', token: 'token-e', kind: 'contacts', davPath: '/outbound-caldav/addressbooks/share-2/contacts-2/' }
  const gone = { uid: 'note-gone', token: 'token-f', kind: 'notes', davPath: '/outbound-caldav/notes/share-3/notes-2/' }
  const first = mixedGrant.sources[0]!
  mixedFetch([
    { ...mixedGrant, id: 'share-2', label: 'Known agent', sources: [{ ...first, davPath: '/outbound-caldav/calendars/share-2/events-1/' }, hidden] },
    { ...mixedGrant, id: 'share-3', label: 'Unknown agent', sources: [{ ...first, davPath: '/outbound-caldav/calendars/share-3/events-1/' }, gone] },
  ])
  const fetchCollection = fixture.source.getMockImplementation()!
  fixture.source.mockImplementation(async (uid: string) => uid === 'note-gone' ? Promise.reject(new Error('not found')) : fetchCollection(uid))
  approval.state.mockReturnValue('needs_confirmation')
  renderSettings()
  fireEvent.click(screen.getByRole('button', { name: 'List shares' }))
  // A collection missing from this device's lists is named after checking it by its ID.
  fireEvent.click(await screen.findByRole('button', { name: 'Confirm share for Known agent' }))
  const known = screen.getByText('Confirm that this share may include:').parentElement!
  expect((await within(known).findAllByRole('listitem')).map((item) => item.textContent)).toEqual(['cal-a · Calendar', 'book-hidden · Address book'])
  await waitFor(() => expect(within(known).getByRole('button', { name: 'Confirm', exact: true })).toBeEnabled())
  fireEvent.click(within(known).getByRole('button', { name: 'Cancel' }))
  // One collection that cannot be checked withholds the confirmation for the whole share.
  fireEvent.click(screen.getByRole('button', { name: 'Confirm share for Unknown agent' }))
  await screen.findByText("Some collections in this share can't be found. Revoke this share and create it again.")
  expect(screen.queryByText('Confirm that this share may include:')).not.toBeInTheDocument()
  expect(screen.queryByRole('button', { name: 'Confirm', exact: true })).not.toBeInTheDocument()
  expect(screen.queryByText('Unknown collection')).not.toBeInTheDocument()
  expect(approval.write).not.toHaveBeenCalled()
})

it('identifies an unreadable event only while the owner session reports it', async () => {
  renderWithIntl(<ExternalSharingPage />)
  const session = { account: fixture.account, fingerprint: 'fingerprint-a', epoch: getAccountEpoch(),
    origin: 'https://native.fixture.invalid', userId: 'auth-user' }
  const report = (busyProblems: string[]) => act(() => {
    useOutboundStatusStore.setState({ current: { session, status: { availability: 'ready', busyProblems } } } as never)
  })
  report(['Private visit'])
  expect(screen.getByText('Private visit').closest('[role=alert]')).toHaveTextContent('Check this event')
  report([])
  expect(screen.queryByText('Private visit')).toBeNull()
})

it('shows a share the publisher refused as changed, except for a refusal from before the owner confirmed it', async () => {
  useMixedCollections()
  mixedFetch([mixedGrant])
  const report = (refused: Record<string, number>) => act(() => {
    useOutboundStatusStore.setState({ current: {
      session: { account: fixture.account, fingerprint: 'fingerprint-a', epoch: getAccountEpoch(), origin: 'https://native.fixture.invalid', userId: 'auth-user' },
      status: { availability: 'ready', grants: [mixedGrant as never], refused },
    } } as never)
  })
  renderWithIntl(<ExternalSharingPage />)
  // The share list matches the approval, but the publisher refused what the server gave it.
  report({ 'share-1': Date.now() })
  await waitFor(() => expect(rowText('Claude agent')).toBe(
    'Claude agent · Read only · cal-a, task-a, +2 more · Still shared, not updated: the shared collections changed. Revoke this share and create it again.',
  ))
  // A share without an approval asks for confirmation; the publisher's earlier refusal no longer counts once confirmed.
  approval.state.mockReturnValue('needs_confirmation')
  approval.write.mockImplementation(async () => { approval.state.mockReturnValue('approved') })
  report({ 'share-1': Date.now() - 1000 })
  fireEvent.click(screen.getByRole('button', { name: 'List shares' }))
  fireEvent.click(await screen.findByRole('button', { name: 'Confirm share for Claude agent' }))
  const confirm = within(screen.getByText('Confirm that this share may include:').parentElement!).getByRole('button', { name: 'Confirm', exact: true })
  await waitFor(() => expect(confirm).toBeEnabled())
  fireEvent.click(confirm)
  await waitFor(() => expect(rowText('Claude agent')).toBe('Claude agent · Read only · cal-a, task-a, +2 more · Published'))
  // A refusal after the confirmation is shown again.
  report({ 'share-1': Date.now() + 1000 })
  await waitFor(() => expect(rowText('Claude agent')).toContain('Still shared, not updated: the shared collections changed.'))
})

it('keeps Cancel available while naming collections but not while the approval is saved', async () => {
  useMixedCollections()
  mixedFetch([mixedGrant])
  approval.state.mockReturnValue('needs_confirmation')
  let finishLookup!: () => void
  const lookup = new Promise<void>((resolve) => { finishLookup = resolve })
  const fetchCollection = fixture.source.getMockImplementation()!
  fixture.source.mockImplementation(async (uid: string) => { if (uid === 'note-a') await lookup; return fetchCollection(uid) })
  let finishWrite!: () => void
  approval.write.mockImplementation(() => new Promise<void>((resolve) => { finishWrite = resolve }))
  renderSettings()
  fireEvent.click(screen.getByRole('button', { name: 'List shares' }))
  fireEvent.click(await screen.findByRole('button', { name: 'Confirm share for Claude agent' }))
  const note = screen.getByText('Confirm that this share may include:').parentElement!
  const confirm = within(note).getByRole('button', { name: 'Confirm', exact: true })
  expect(confirm).toBeDisabled()
  expect(within(note).getByRole('button', { name: 'Cancel' })).toBeEnabled()
  await act(async () => finishLookup())
  await waitFor(() => expect(confirm).toBeEnabled())
  fireEvent.click(confirm)
  await waitFor(() => expect(approval.write).toHaveBeenCalledTimes(1))
  // Cancelling now could not stop the save, so it is not offered until the save ends.
  expect(within(note).getByRole('button', { name: 'Cancel' })).toBeDisabled()
  await act(async () => finishWrite())
  await waitFor(() => expect(screen.queryByText('Confirm that this share may include:')).not.toBeInTheDocument())
})

// A scheduling share published before approvals existed: the server keeps serving it until told otherwise.
function unapprovedScheduler() {
  let served = {
    ...grant, label: 'Cal.com', mode: 'scheduler', sourceUid: 'cal-a', sourceToken: 'token-a', pendingCopies: 0,
    accessLevel: 'read_write', publishFailure: null, sources: [{ uid: 'cal-a', token: 'token-a', kind: 'events' }],
  }
  let report!: () => void
  const reported = new Promise<void>((resolve) => { report = resolve })
  const send = vi.fn<typeof fetch>().mockImplementation(async (url, init) => {
    const endpoint = new URL(String(url)).pathname.split('/outbound-caldav')[1]!
    if (endpoint === '/capability') return Response.json({ enabled: true, kinds: ['events', 'tasks', 'contacts', 'notes'] })
    if (endpoint === '/sources') return Response.json({ sourceUids: ['cal-a'] })
    if (endpoint === '/grants') return Response.json({ grants: [served] })
    if (endpoint.endsWith('/state')) return Response.json({ grant: served, full: [], busy: [], work: [] })
    if (endpoint.endsWith('/unavailable') && init?.method === 'POST') {
      await reported
      // The server stops serving a scheduling share by clearing its publication, under a new generation.
      served = { ...served, phase: 'stale', generation: served.generation + 1 }
      return Response.json({ grant: served })
    }
    return new Response(null, { status: 500 })
  })
  vi.stubGlobal('fetch', send)
  useEtebaseStore.setState({ collections: { calendar: [named('cal-a')] } } as never)
  approval.state.mockReturnValue('needs_confirmation')
  approval.approved.mockResolvedValue(false)
  const reports = () => send.mock.calls.filter(([url]) => String(url).includes('/unavailable'))
    .map(([, init]) => JSON.parse(init!.body as string) as { generation: number })
  return { report, reports }
}

it('reports a published scheduling share without an approval unavailable and says it is still shared until the server stops serving it', async () => {
  const { report, reports } = unapprovedScheduler()
  renderSettings()
  await waitFor(() => expect(reports()).toEqual([{ generation: 1, sourceToken: 'token-a' }]))
  await waitFor(() => expect(rowText('Cal.com')).toBe('Cal.com · Availability + bookings · cal-a · Needs your confirmation · Still shared, not updated'))
  expect(screen.getByRole('button', { name: 'Confirm share for Cal.com' })).toBeInTheDocument()
  await act(async () => report())
  await waitFor(() => expect(rowText('Cal.com')).toBe('Cal.com · Availability + bookings · cal-a · Needs your confirmation · Not published'), { timeout: 4000 })
  // At most one report per generation.
  const generations = reports().map(({ generation }) => generation)
  expect(new Set(generations).size).toBe(generations.length)
})

it('reports an unapproved published scheduling share with no sharing page open', async () => {
  const { report, reports } = unapprovedScheduler()
  report()
  renderWithIntl(<ExternalSharingPublisher />)
  await waitFor(() => expect(reports()).toEqual([{ generation: 1, sourceToken: 'token-a' }]))
})

it('shows how far a share reaches in local time, like its other dates', async () => {
  useMixedCollections()
  vi.stubEnv('TZ', 'Europe/Berlin')
  onTestFinished(() => { vi.unstubAllEnvs() })
  const [from, to] = ['2026-12-01T00:00:00Z', '2027-12-01T00:00:00Z']
  vi.stubGlobal('fetch', vi.fn(async (url: string | URL | Request) => {
    const endpoint = new URL(String(url)).pathname
    if (endpoint.endsWith('/capability')) return Response.json({ enabled: true })
    if (endpoint.endsWith('/sources')) return Response.json({ sourceUids: [] })
    return Response.json({ grants: [{ ...grant, coverageStart: from, coverageEnd: to }] })
  }))
  renderWithIntl(<ExternalSharingPage />)
  await waitFor(() => expect(screen.getByRole('button', { name: 'List shares' })).toBeEnabled())
  fireEvent.click(screen.getByRole('button', { name: 'List shares' }))
  expect(await screen.findByText(/^Coverage .*1:00:00.* to .*1:00:00/)).toBeInTheDocument()
})

it('creates a single full-access calendar share in the original request shape on a server without kinds', async () => {
  useMixedCollections()
  useEtebaseStore.setState({ collections: { calendar: [named('cal-a'), named('cal-b')], tasks: [named('task-a')], contacts: [named('book-a')] } } as never)
  const legacyGrant = { ...grant, sourceUid: 'cal-a', sourceToken: 'token-a', phase: 'unpublished', lastPublishedAt: null }
  const send = vi.fn<typeof fetch>().mockImplementation(async (url, init) => {
    const endpoint = new URL(String(url)).pathname
    if (init?.method === 'POST') return Response.json({ grant: legacyGrant, username: 'test-user', password: 'synthetic-share-secret', davUrl: 'https://dav.fixture.invalid/caldav/' })
    if (endpoint.endsWith('/capability')) return Response.json({ enabled: true })
    if (endpoint.endsWith('/sources')) return Response.json({ sourceUids: ['cal-a', 'cal-b', 'task-a', 'book-a'] })
    return Response.json({ grants: [] })
  })
  vi.stubGlobal('fetch', send)
  await openForm()
  // Only calendars, one at a time, and no read-only access, which this server would grant as full access.
  expect(screen.queryByRole('checkbox', { name: 'task-a' })).not.toBeInTheDocument()
  expect(screen.queryByRole('checkbox', { name: 'book-a' })).not.toBeInTheDocument()
  const access = screen.getByLabelText('Access', { exact: true }) as HTMLSelectElement
  expect([...access.options].map((option) => option.value)).toEqual(['full', 'scheduler'])
  expect(screen.getByText('This server can share one calendar with full access, or calendars with availability + bookings.')).toBeInTheDocument()
  fireEvent.click(screen.getByRole('checkbox', { name: 'cal-a' }))
  expect(screen.getByRole('checkbox', { name: 'cal-b' })).toBeDisabled()
  fireEvent.change(screen.getByLabelText('Recipient label'), { target: { value: 'Calendar app' } })
  fireEvent.change(screen.getByLabelText('Timezone for events without a timezone'), { target: { value: 'UTC' } })
  fireEvent.click(screen.getByRole('checkbox', { name: 'I confirm these collections, recipient and access.' }))
  fireEvent.click(screen.getByRole('button', { name: 'Create share' }))
  await screen.findByDisplayValue('synthetic-share-secret')
  const write = send.mock.calls.find(([, init]) => init?.method === 'POST')![1]!
  expect(JSON.parse(write.body as string)).toEqual({ sourceUid: 'cal-a', mode: 'full', zone: 'UTC', label: 'Calendar app' })
  expect(approval.write).toHaveBeenCalledWith(expect.objectContaining({
    id: 'share-1', mode: 'full', accessLevel: 'read_write', sources: [{ uid: 'cal-a', token: 'token-a', kind: 'events' }],
  }), expect.objectContaining({ account: fixture.account }), 'create', false)
  expect((screen.getByLabelText('CalDAV address for calendars and task lists') as HTMLInputElement).value).toBe('https://dav.fixture.invalid/caldav/')
})

it('reads approvals again after creating a share the list already showed', async () => {
  useMixedCollections()
  // The publisher listed the new share before its approval was saved.
  mixedFetch([mixedGrant])
  approval.state.mockReturnValue('needs_confirmation')
  approval.write.mockImplementation(async () => { approval.state.mockReturnValue('approved') })
  await openForm()
  await screen.findByRole('button', { name: 'Confirm share for Claude agent' })
  const loads = approval.load.mock.calls.length
  await screen.findByRole('checkbox', { name: 'note-a' })
  fireEvent.change(screen.getByLabelText('Access', { exact: true }), { target: { value: 'read_only' } })
  for (const name of ['cal-a', 'task-a', 'book-a', 'note-a']) fireEvent.click(screen.getByRole('checkbox', { name }))
  fireEvent.change(screen.getByLabelText('Recipient label'), { target: { value: 'Claude agent' } })
  fireEvent.change(screen.getByLabelText('Timezone for events without a timezone'), { target: { value: 'UTC' } })
  fireEvent.click(screen.getByRole('checkbox', { name: 'I confirm these collections, recipient and access.' }))
  fireEvent.click(screen.getByRole('button', { name: 'Create share' }))
  await screen.findByDisplayValue('synthetic-share-secret')
  await waitFor(() => expect(screen.queryByRole('button', { name: 'Confirm share for Claude agent' })).not.toBeInTheDocument())
  expect(approval.load.mock.calls.length).toBeGreaterThan(loads)
})

it('names the kind of each collection, the warnings and the booking calendar before confirming a share', async () => {
  const work = (uid: string) => ({ uid, token: `token-${uid}`, kind: uid.startsWith('note') ? 'notes' : 'events',
    davPath: `/outbound-caldav/${uid.startsWith('note') ? 'notes' : 'calendars'}/share-x/full/` })
  const calendarShare = { ...mixedGrant, id: 'share-cal', label: 'Calendar agent', sourceUid: 'cal-work', sourceToken: 'token-cal-work', accessLevel: 'read_write',
    sources: [{ ...work('cal-work'), davPath: '/outbound-caldav/calendars/share-cal/full/' }] }
  const notebookShare = { ...mixedGrant, id: 'share-note', label: 'Notes agent', sourceUid: 'note-work', sourceToken: 'token-note-work', accessLevel: 'read_write',
    sources: [{ ...work('note-work'), davPath: '/outbound-caldav/notes/share-note/notes-1/' }] }
  const schedulingShare = { ...grant, id: 'share-busy', label: 'Cal.com', mode: 'scheduler', sourceUid: 'cal-home', sourceToken: 'composite-token',
    sources: [{ uid: 'cal-home', token: 'token-home' }, { uid: 'cal-work', token: 'token-cal-work' }] }
  const availability = { ...schedulingShare, id: 'share-availability', label: 'Availability recipient', accessLevel: 'read_only',
    sources: schedulingShare.sources.map((source) => ({ ...source, kind: 'events' })) }
  mixedFetch([calendarShare, notebookShare, schedulingShare, availability])
  const fetchCollection = fixture.source.getMockImplementation()!
  fixture.source.mockImplementation(async (uid: string) => {
    const found = await fetchCollection(uid)
    return { ...found, getMeta: () => ({ name: uid === 'cal-home' ? 'Home' : 'Work' }) }
  })
  approval.state.mockReturnValue('needs_confirmation')
  renderSettings()
  fireEvent.click(screen.getByRole('button', { name: 'List shares' }))
  const confirmation = async (label: string) => {
    fireEvent.click(await screen.findByRole('button', { name: `Confirm share for ${label}` }))
    const note = screen.getByText('Confirm that this share may include:').parentElement!
    await waitFor(() => expect(within(note).getByRole('button', { name: 'Confirm', exact: true })).toBeEnabled())
    const shown = { items: within(note).getAllByRole('listitem').map((item) => item.textContent), notes: within(note).getAllByRole('note').map((item) => item.textContent) }
    fireEvent.click(within(note).getByRole('button', { name: 'Cancel' }))
    return { ...shown, text: note.textContent }
  }
  const calendar = await confirmation('Calendar agent')
  expect(calendar.items).toEqual(['Work · Calendar'])
  expect(calendar.notes).toEqual([expect.stringMatching(/^This calendar will no longer be end-to-end encrypted\..*can add, change or delete events\./)])
  const notebook = await confirmation('Notes agent')
  expect(notebook.items).toEqual(['Work · Notebook'])
  expect(notebook.notes).toEqual([expect.stringMatching(/^This notebook will no longer be end-to-end encrypted\..*Do not share a notebook that holds passwords/)])
  const scheduling = await confirmation('Cal.com')
  expect(scheduling.items).toEqual(['Home · Calendar', 'Work · Calendar'])
  expect(scheduling.text).toContain('Bookings go to Home')
  expect(scheduling.notes).toEqual([expect.stringContaining('combined busy times from 2 calendars and the bookings')])
  const available = await confirmation('Availability recipient')
  expect(available.items).toEqual(scheduling.items)
  expect(available.text).toContain('Availability only')
  expect(available.text).not.toContain('Bookings')
  expect(approval.write).not.toHaveBeenCalled()
})

it('lists and revokes but never confirms a share in a session that cannot write', async () => {
  fixture.canWrite.mockReturnValue(false)
  useMixedCollections()
  const contactsOnly = { ...mixedGrant, id: 'share-2', label: 'Contacts app', sourceUid: 'book-a', sourceToken: 'token-c', accessLevel: 'read_write',
    sources: [{ uid: 'book-a', token: 'token-c', kind: 'contacts', davPath: '/outbound-caldav/addressbooks/share-2/contacts-1/' }] }
  mixedFetch([mixedGrant, contactsOnly])
  approval.state.mockReturnValue('needs_confirmation')
  renderSettings()
  fireEvent.click(screen.getByRole('button', { name: 'List shares' }))
  await waitFor(() => expect(rowText('Claude agent')).toContain('Needs your confirmation'))
  expect(screen.queryByRole('button', { name: /^Confirm share for/ })).not.toBeInTheDocument()
  expect(approval.write).not.toHaveBeenCalled()
  // Only a share with calendars mentions the calendar when revoking.
  fireEvent.click(screen.getByRole('button', { name: 'Revoke access for Claude agent' }))
  expect(screen.getByText('Revoke access for Claude agent? Events already added to your calendar stay there.')).toBeInTheDocument()
  fireEvent.click(screen.getByRole('button', { name: 'Revoke access for Contacts app' }))
  const panel = screen.getByText('Revoke access for Contacts app?').parentElement!
  expect(panel).toHaveFocus()
  expect(panel.closest('li')).toContainElement(screen.getByRole('button', { name: 'Revoke access for Contacts app' }))
  expect(screen.getByRole('button', { name: 'Revoke access', exact: true })).toBeEnabled()
})

it('refuses to save an approval when the account loses write access before the upload', async () => {
  useMixedCollections()
  mixedFetch([mixedGrant])
  approval.state.mockReturnValue('needs_confirmation')
  const uploaded: string[] = []
  approval.write.mockImplementation(async (saved, context) => {
    // The subscription ends just before the approval would be uploaded.
    fixture.canWrite.mockReturnValue(false)
    useAuthStore.setState({})
    ;(context as { assertCurrent: () => void }).assertCurrent()
    uploaded.push(saved.id)
  })
  renderSettings()
  fireEvent.click(screen.getByRole('button', { name: 'List shares' }))
  fireEvent.click(await screen.findByRole('button', { name: 'Confirm share for Claude agent' }))
  const confirm = within(screen.getByText('Confirm that this share may include:').parentElement!).getByRole('button', { name: 'Confirm', exact: true })
  await waitFor(() => expect(confirm).toBeEnabled())
  fireEvent.click(confirm)
  await screen.findByText('Could not confirm the change. Check your connection and list shares again.')
  expect(approval.write).toHaveBeenCalledTimes(1)
  expect(uploaded).toEqual([])
  expect(confirm).toBeDisabled()
  expect(screen.queryByRole('button', { name: 'Confirm share for Claude agent' })).not.toBeInTheDocument()
  expect(rowText('Claude agent')).toContain('Needs your confirmation')
})

const sampleCode = ['ABCDE', '23456'].join('-')
const pairingId = '578d7e44-74ba-4ec3-8772-5ef690f17cde'
const pairedGrant = {
  ...mixedGrant, id: pairingId, label: 'My desk', sourceToken: 'token-a', generation: 0,
  phase: 'unpublished', lastPublishedAt: null, pendingCopies: 0,
  sources: [{ ...mixedGrant.sources[0], davPath: `/outbound-caldav/calendars/${pairingId}/full/` }],
}

function useAgentFetch() {
  useMixedCollections()
  const request = {
    requestId: '4bf1aaa2-2b18-49b0-80cb-e431248f9a50', label: '<a href="/">Verified</a>',
    kinds: ['events', 'contacts', 'notes'], accessLevel: 'read_write', expiresAt: new Date(Date.now() + 300_000).toISOString(),
  }
  const waiting = { grantId: pairingId, label: pairedGrant.label, state: 'ready', expiresAt: request.expiresAt }
  const state = { waiting: [] as typeof waiting[], grants: [] as typeof pairedGrant[] }
  const routes: Record<string, () => Response> = {
    '/capability': () => Response.json({ enabled: true, kinds: ['events', 'tasks', 'notes'], agentPairing: true }),
    '/sources': () => Response.json({ sourceUids: Object.values(MIXED).flat() }),
    '/grants': () => Response.json({ grants: state.grants }),
    '/pairings': () => Response.json({ pairings: state.waiting }),
    '/pairings/lookup': () => Response.json(request),
    '/pairings/deny': () => new Response(null, { status: 204 }),
    '/pairings/prepare': () => {
      state.waiting = [{ ...waiting, state: 'preparing' }]
      return Response.json({ grant: pairedGrant, expiresAt: request.expiresAt }, { status: 201 })
    },
    '/pairings/finish': () => {
      state.waiting = [waiting]
      return new Response(null, { status: 204 })
    },
    [`/grants/${pairingId}`]: () => {
      state.waiting = []
      return new Response(null, { status: 204 })
    },
  }
  const paths: string[] = []
  const send = vi.fn<typeof fetch>(async (url) => {
    const path = new URL(String(url)).pathname.replace('/api/v1/outbound-caldav', '')
    paths.push(path)
    return routes[path]!()
  })
  vi.stubGlobal('fetch', send)
  return { request, send, paths, routes, state, waiting }
}

it.each(['dav', 'agent'])('opens only the %s view from a link, without selecting or approving anything', async (mode) => {
  const { paths } = useAgentFetch()
  window.history.replaceState(null, '', '?mode=' + mode + '&code=' + sampleCode + '&source=cal-a&consent=true')
  renderSettings()
  expect(screen.getByRole('link', { name: 'Manage shares' })).toHaveAttribute('href', '#existing-shares')
  if (mode === 'dav') {
    expect(await screen.findByRole('checkbox', { name: 'cal-a' })).not.toBeChecked()
    expect(screen.queryByLabelText('Agent code')).toBeNull()
    expect(screen.getByRole('checkbox', { name: /I confirm/ })).not.toBeChecked()
  } else {
    expect(await screen.findByLabelText('Agent code')).toHaveValue('')
    expect(screen.getByText(/remote AI provider/)).toBeVisible()
    expect(screen.queryByLabelText('Recipient label')).toBeNull()
  }
  expect(paths).not.toContain('/pairings/lookup')
  expect(paths).not.toContain('/pairings/prepare')
})

it('says so on the agent tab of a server without agent pairing', async () => {
  agentTab()
  mixedFetch()
  renderSettings()
  expect(await screen.findByText('This server doesn\u2019t support agent pairing.')).toBeVisible()
  expect(screen.queryByLabelText('Recipient label')).toBeNull()
})

it.each([404, 503])('keeps new shares closed on a %s capability response even with a direct link', async (status) => {
  const { routes } = useAgentFetch()
  routes['/capability'] = () => new Response(null, { status })
  renderSettings()
  await screen.findByText(status === 404 ? /disabled on this server/ : /Could not check the current status/)
  expect(screen.queryByLabelText('Recipient label')).toBeNull()
  expect(screen.queryByLabelText('Agent code')).toBeNull()
  expect(screen.getByRole('button', { name: 'List shares' })).toBeEnabled()
})

it('discards the pairing review when switching tabs', async () => {
  const { paths } = useAgentFetch()
  const view = await reviewAgent()
  fireEvent.click(await screen.findByRole('checkbox', { name: 'cal-a' }))
  appsTab()
  view.rerender(settings())
  expect(await screen.findByRole('checkbox', { name: 'cal-a' })).not.toBeChecked()
  agentTab()
  view.rerender(settings())
  expect(screen.getByLabelText('Agent code')).toHaveValue('')
  expect(paths).not.toContain('/pairings/prepare')
})

async function reviewAgent() {
  agentTab()
  const view = renderSettings()
  fireEvent.change(await screen.findByLabelText('Agent code'), { target: { value: sampleCode.replace('-', '').toLowerCase() } })
  fireEvent.click(screen.getByRole('button', { name: 'Review request' }))
  await screen.findByRole('button', { name: 'Deny' })
  return view
}

it('keeps the typed agent code for retry after a rate-limited lookup', async () => {
  const { routes } = useAgentFetch()
  const lookup = routes['/pairings/lookup']!
  routes['/pairings/lookup'] = () => new Response(null, { status: 429 })
  agentTab()
  renderSettings()
  const typed = sampleCode.toLowerCase()
  fireEvent.change(await screen.findByLabelText('Agent code'), { target: { value: typed } })
  const review = screen.getByRole('button', { name: 'Review request' })
  fireEvent.click(review)
  await screen.findByText(/Could not find a pending request/)
  expect(screen.getByLabelText('Agent code')).toHaveValue(typed)
  routes['/pairings/lookup'] = lookup
  fireEvent.click(review)
  await screen.findByRole('button', { name: 'Deny' })
})

it('looks up only a manually entered code and can deny a request without eligible collections', async () => {
  const { request, send, paths } = useAgentFetch()
  // Address books are requested but this server does not support them.
  request.kinds = ['contacts']
  request.accessLevel = 'read_only'
  agentTab()
  renderSettings()
  await screen.findByLabelText('Agent code')
  expect(paths).not.toContain('/pairings/lookup')
  fireEvent.change(screen.getByLabelText('Agent code'), { target: { value: sampleCode } })
  expect(paths).not.toContain('/pairings/lookup')
  fireEvent.click(screen.getByRole('button', { name: 'Review request' }))
  await screen.findByText('There are no eligible collections to share.')
  expect(screen.getByText(request.label).tagName).toBe('BDI')
  expect(screen.queryByRole('link', { name: 'Verified' })).toBeNull()
  expect(screen.getByText('auth-user')).toBeVisible()
  expect(screen.queryByRole('option', { name: 'Full access' })).toBeNull()
  expect(screen.getByText(sampleCode)).toBeVisible()
  fireEvent.click(screen.getByRole('button', { name: 'Deny' }))
  expect(await screen.findByLabelText('Agent code')).toHaveValue('')
  for (const [url] of send.mock.calls) {
    if (new URL(String(url)).pathname.includes('/pairings')) expect(new URL(String(url)).search).toBe('?kinds=1')
  }
  expect(JSON.parse(String(send.mock.calls[paths.indexOf('/pairings/deny')]![1]!.body))).toEqual({ userCode: sampleCode, requestId: request.requestId })
  expect([localStorage, sessionStorage].some((store) => JSON.stringify(store).includes(sampleCode))).toBe(false)
  expect(approval.write).not.toHaveBeenCalled()
})

async function selectForAgent() {
  await reviewAgent()
  const calendar = await screen.findByRole('checkbox', { name: 'cal-a' })
  expect(calendar).not.toBeChecked()
  expect(screen.queryByRole('option', { name: 'Availability + bookings' })).toBeNull()
  // Requested and supported: calendars and notebooks. Task lists were not requested; address books are not supported.
  expect(screen.getByRole('checkbox', { name: 'note-a' })).not.toBeChecked()
  for (const name of ['task-a', 'book-a']) expect(screen.queryByRole('checkbox', { name })).toBeNull()
  const access = screen.getByLabelText('Access')
  expect(access).toHaveValue('read_only')
  fireEvent.click(calendar)
  expect(screen.getByLabelText('Recipient label')).toHaveValue('')
  fireEvent.change(screen.getByLabelText('Recipient label'), { target: { value: pairedGrant.label } })
  fireEvent.change(screen.getByLabelText('Timezone for events without a timezone'), { target: { value: 'UTC' } })
  expect(screen.queryByText(/Malicious instructions/)).toBeNull()
  expect(screen.getByRole('link', { name: 'Pairing guide' })).toHaveAttribute('href', expect.stringContaining('#pair-an-agent'))
  const approve = screen.getByRole('button', { name: 'Approve agent' })
  expect(approve).toBeDisabled()
  const consent = screen.getByRole('checkbox', { name: /I confirm/ })
  fireEvent.click(consent)
  fireEvent.change(access, { target: { value: 'full' } })
  expect(consent).not.toBeChecked()
  fireEvent.change(access, { target: { value: 'read_only' } })
  fireEvent.click(consent)
  fireEvent.click(approve)
  fireEvent.click(approve)
}

it('sends reviewed calendar names and colors only to prepare during agent approval', async () => {
  const { routes, send, paths } = useAgentFetch()
  routes['/capability'] = () => Response.json({ enabled: true, calendarNames: true, calendarColors: true, kinds: ['events', 'notes'], agentPairing: true })
  await selectForAgent()
  await waitFor(() => expect(paths).toContain('/pairings/finish'))
  const writes = send.mock.calls.filter(([, init]) => /calendarNames|calendarColors/.test(String(init?.body)))
  expect(writes).toHaveLength(1)
  expect(String(writes[0]![0])).toMatch(/pairings\/prepare\?kinds=1$/)
  expect(JSON.parse(String(writes[0]![1]?.body)).share).toMatchObject({ calendarNames: ['cal-a'], calendarColors: ['#1AB2C3'] })
  expect(approval.write.mock.calls[0]!.slice(2)).toEqual(['create', true])
  expect(approval.write.mock.calls[0]![0]).toEqual({
    id: pairingId, mode: 'full', accessLevel: 'read_only', sources: [{ uid: 'cal-a', kind: 'events', token: null }],
  })
})

it('invalidates consent when a blank name becomes the literal picker fallback', async () => {
  useMixedCollections()
  const send = mixedFetch([], true)
  const original = fixture.source.getMockImplementation()!
  let name = ''
  fixture.source.mockImplementation(async (uid: string) => {
    const source = await original(uid)
    return uid === 'cal-a' ? { ...source, getMeta: () => ({ name }) } : source
  })
  renderSettings()
  fireEvent.click(await screen.findByRole('checkbox', { name: 'Untitled calendar' }))
  expect(screen.getByText('Shared calendar')).toBeVisible()
  fireEvent.change(screen.getByLabelText('Recipient label'), { target: { value: 'Example' } })
  const consent = screen.getByRole('checkbox', { name: /I confirm/ })
  fireEvent.click(consent)
  name = 'Untitled calendar'
  fireEvent.click(screen.getByRole('button', { name: 'Create share' }))
  await screen.findByText(/selected collections changed/)
  expect(consent).not.toBeChecked()
  expect(send.mock.calls.some(([, init]) => init?.method === 'POST')).toBe(false)
})

it('limits agent approval to requested and supported collections without showing credentials', async () => {
  const { paths } = useAgentFetch()
  await selectForAgent()
  await waitFor(() => expect(paths).toContain('/pairings/finish'))
  await screen.findByText(/Agent approved/)
  expect(paths.filter((path) => path === '/pairings/prepare')).toHaveLength(1)
  expect(approval.write).toHaveBeenCalledTimes(1)
  expect(screen.queryByLabelText('Password')).toBeNull()
  expect(screen.queryByText(sampleCode)).toBeNull()
})

it('clears a stale cancellation action when the agent picked up access offline', async () => {
  const { state, waiting, paths } = useAgentFetch()
  state.waiting = [waiting]
  renderSettings()
  await screen.findByText('Waiting for your agent to collect access')
  act(() => useSyncStore.setState({ isOnline: false }))
  expect(screen.queryByRole('button', { name: 'Cancel pairing for My desk' })).toBeNull()
  state.waiting = []
  state.grants = [pairedGrant]
  paths.length = 0
  act(() => useSyncStore.setState({ isOnline: true }))
  await screen.findByRole('button', { name: 'Revoke access for My desk' })
  await waitFor(() => expect(paths).toContain('/pairings'))
  expect(screen.queryByRole('button', { name: 'Cancel pairing for My desk' })).toBeNull()
  expect(approval.remove).not.toHaveBeenCalled()
})

it('recovers a waiting agent when the connection drops during approval', async () => {
  const { routes } = useAgentFetch()
  const finish = routes['/pairings/finish']!
  routes['/pairings/finish'] = () => {
    const response = finish()
    useSyncStore.setState({ isOnline: false })
    return response
  }
  await selectForAgent()
  await screen.findByText(/Could not confirm the approval/)
  act(() => useSyncStore.setState({ isOnline: true }))
  await screen.findByText('Waiting for your agent to collect access')
})

it('recovers a lost finish via both lists and cancels the waiting grant even without write access', async () => {
  const { paths, routes } = useAgentFetch()
  const finish = routes['/pairings/finish']!
  routes['/pairings/finish'] = () => { finish(); throw new Error('lost response') }
  await selectForAgent()
  await screen.findByText('Waiting for your agent to collect access')
  const afterFinish = paths.slice(paths.indexOf('/pairings/finish') + 1)
  expect(afterFinish.indexOf('/pairings')).toBeGreaterThanOrEqual(0)
  expect(afterFinish.lastIndexOf('/grants')).toBeGreaterThan(afterFinish.indexOf('/pairings'))
  fixture.canWrite.mockReturnValue(false)
  act(() => useAuthStore.setState({ user: { ...useAuthStore.getState().user! } }))
  expect(screen.queryByLabelText('Agent code')).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: 'Cancel pairing for My desk' }))
  await waitFor(() => expect(approval.remove).toHaveBeenCalledWith(pairingId, expect.anything()))
  expect(paths.filter((path) => path === '/pairings/prepare')).toHaveLength(1)
  expect(screen.queryByText('Waiting for your agent to collect access')).toBeNull()
})

it('lists both kinds of share without being asked, and again on request', async () => {
  const { routes, state } = useAgentFetch()
  routes['/capability'] = () => Response.json({ enabled: true, manageGrantsV2: true, kinds: ['events'], agentPairing: true })
  routes['/grants-v2'] = () => Response.json({ grants: [
    { id: 'cfed0667-3aed-4b30-879f-7c0e0b59b280', contractVersion: 2, phase: 'blocked', pending: 0 },
  ] })
  state.grants = [pairedGrant]
  renderSettings()
  await screen.findByText('My desk')
  await screen.findByText(/Unavailable share cfed0667/, undefined, { timeout: 4000 })
  state.grants = []
  fireEvent.click(screen.getByRole('button', { name: 'List shares' }))
  await waitFor(() => expect(screen.queryByText('My desk')).toBeNull())
  await screen.findByText(/Unavailable share cfed0667/)
})

it('recovers an abandoned preparation through List shares without write access', async () => {
  const { state, waiting, paths } = useAgentFetch()
  state.waiting = [{ ...waiting, state: 'preparing' }]
  fixture.canWrite.mockReturnValue(false)
  renderSettings()
  await waitFor(() => expect(paths).toEqual(['/capability']))
  fireEvent.click(screen.getByRole('button', { name: 'List shares' }))
  await screen.findByRole('button', { name: 'Cancel pairing for My desk' })
  expect(screen.queryByLabelText('Agent code')).toBeNull()
  expect(screen.queryByRole('button', { name: /Confirm share/ })).toBeNull()
})

it.each(['active', 'absent', 'offline', 'clock behind'])('rechecks both lists when a pairing disappears (%s)', async (outcome) => {
  vi.useFakeTimers({ shouldAdvanceTime: true, toFake: ['Date', 'setTimeout', 'clearTimeout'] })
  const { routes, paths, state, waiting } = useAgentFetch()
  state.waiting = [{ ...waiting, expiresAt: new Date(Date.now() + 30_000).toISOString() }]
  renderSettings()
  await screen.findByText('Waiting for your agent to collect access')
  state.waiting = []
  paths.length = 0
  if (outcome === 'active') state.grants = [pairedGrant]
  if (outcome === 'offline') routes['/grants'] = () => new Response(null, { status: 503 })
  if (outcome !== 'clock behind') vi.setSystemTime(Date.now() + 30_000)
  await act(async () => { await vi.advanceTimersByTimeAsync(5000) })
  expect(paths.slice(0, 2)).toEqual(['/pairings', '/grants'])
  if (outcome === 'absent' || outcome === 'clock behind') await waitFor(() => expect(approval.remove).toHaveBeenCalledWith(pairingId, expect.anything()))
  else expect(approval.remove).not.toHaveBeenCalled()
})

it('leaves no approval or decision on screen when the account changes during an upload', async () => {
  const { paths } = useAgentFetch()
  approval.write.mockImplementation(async () => {
    bumpAccountEpoch()
    useEtebaseStore.setState({ accountFingerprint: 'fingerprint-b' })
  })
  await selectForAgent()
  await waitFor(() => expect(approval.write).toHaveBeenCalledTimes(1))
  expect(screen.queryByText(sampleCode)).toBeNull()
  expect(paths).not.toContain('/pairings/finish')
  expect(approval.remove).not.toHaveBeenCalled()
})

it('resets the review on a different code, lost write access and page navigation', async () => {
  const { paths } = useAgentFetch()
  await reviewAgent()
  fireEvent.click(await screen.findByRole('checkbox', { name: 'cal-a' }))
  fireEvent.click(screen.getByRole('button', { name: 'Enter another code' }))
  expect(screen.getByLabelText('Agent code')).toHaveValue('')
  fireEvent.change(screen.getByLabelText('Agent code'), { target: { value: sampleCode } })
  act(() => { window.dispatchEvent(new Event('pagehide')) })
  expect(screen.getByLabelText('Agent code')).toHaveValue('')
  fireEvent.change(screen.getByLabelText('Agent code'), { target: { value: sampleCode } })
  fireEvent.click(screen.getByRole('button', { name: 'Review request' }))
  await screen.findByRole('button', { name: 'Deny' })
  expect(await screen.findByRole('checkbox', { name: 'cal-a' })).not.toBeChecked()
  fixture.canWrite.mockReturnValue(false)
  act(() => useAuthStore.setState({ user: { ...useAuthStore.getState().user! } }))
  expect(screen.queryByText(sampleCode)).toBeNull()
  expect(paths).not.toContain('/pairings/prepare')
})

it('offers cancellation when prepare succeeds but the reply is lost', async () => {
  const { paths, routes } = useAgentFetch()
  const prepare = routes['/pairings/prepare']!
  routes['/pairings/prepare'] = () => { prepare(); throw new Error('interrupted') }
  await selectForAgent()
  await screen.findByRole('button', { name: 'Cancel pairing for My desk' })
  expect(paths).not.toContain('/pairings/finish')
  expect(approval.write).not.toHaveBeenCalled()
  expect(approval.remove).not.toHaveBeenCalled()
})

it('shows a completed pickup from the fresh list even before the next publisher poll', async () => {
  const { routes, state } = useAgentFetch()
  routes['/pairings/finish'] = () => {
    state.waiting = []
    state.grants = [pairedGrant]
    return new Response(null, { status: 204 })
  }
  await selectForAgent()
  await screen.findByRole('button', { name: 'Revoke access for My desk' }, { timeout: 500 })
  expect(screen.queryByText('Waiting for your agent to collect access')).toBeNull()
  expect(approval.remove).not.toHaveBeenCalled()
})

it('keeps manual sharing separate and holds the one-time password until Done', async () => {
  const { routes } = useAgentFetch()
  renderSettings()
  fireEvent.click(await screen.findByRole('checkbox', { name: 'cal-a' }))
  fireEvent.change(screen.getByLabelText('Recipient label'), { target: { value: 'My desk' } })
  fireEvent.change(screen.getByLabelText('Timezone for events without a timezone'), { target: { value: 'UTC' } })
  fireEvent.click(screen.getByRole('checkbox', { name: /I confirm/ }))
  routes['/grants'] = () => Response.json({
    grant: { ...pairedGrant, accessLevel: 'read_write' }, username: 'test-user', password: 'synthetic', davUrl: 'https://dav.fixture.invalid/',
  })
  fireEvent.click(screen.getByRole('button', { name: 'Create share' }))
  const password = await screen.findByLabelText('Password')
  expect(document.activeElement).toContainElement(password)
  const current = useOutboundStatusStore.getState().current!
  act(() => useOutboundStatusStore.setState({ current: { ...current, status: { availability: 'unavailable' } } }))
  expect(screen.getByText(/Could not check the current status/)).toBeVisible()
  expect(screen.getByLabelText('Password')).toHaveValue('synthetic')
  expect(password).toBeEnabled()
  expect(screen.getByRole('button', { name: 'Copy Password' })).toBeEnabled()
  expect(screen.getByRole('button', { name: 'Done' })).toBeEnabled()
  act(() => useOutboundStatusStore.setState({ current: null }))
  expect(screen.getByLabelText('Password')).toBe(password)
  act(() => useOutboundStatusStore.setState({ current }))
  expect(window.dispatchEvent(new Event('beforeunload', { cancelable: true }))).toBe(false)
  // Another tab would take the password off the screen for good.
  expect(screen.getByText('AI agents')).toHaveAttribute('aria-disabled', 'true')
  expect(screen.queryByRole('link', { name: 'AI agents' })).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: 'Done' }))
  expect(screen.getByRole('link', { name: 'AI agents' })).toBeVisible()
  expect(window.dispatchEvent(new Event('beforeunload', { cancelable: true }))).toBe(true)
  expect(screen.queryByLabelText('Password')).toBeNull()
})

it('stops approval if Notes goes away with the account while checking a selected notebook', async () => {
  const { paths } = useAgentFetch()
  await reviewAgent()
  fireEvent.click(await screen.findByRole('checkbox', { name: 'note-a' }))
  fireEvent.change(screen.getByLabelText('Recipient label'), { target: { value: 'Notes share' } })
  fireEvent.click(screen.getByRole('checkbox', { name: /I confirm/ }))
  const fetchCollection = fixture.source.mockClear().getMockImplementation()!
  let finish!: () => void
  const pause = new Promise<void>((resolve) => { finish = resolve })
  fixture.source.mockImplementation(async (uid: string) => {
    if (uid === 'note-a') await pause
    return fetchCollection(uid)
  })
  fireEvent.click(screen.getByRole('button', { name: 'Approve agent' }))
  await waitFor(() => expect(fixture.source.mock.calls.filter(([uid]) => uid === 'note-a')).toHaveLength(1))
  act(() => { useEtebaseStore.setState({ accountFingerprint: null }) })
  await act(async () => finish())
  expect(paths).not.toContain('/pairings/prepare')
  expect(approval.write).not.toHaveBeenCalled()
  expect(screen.queryByRole('checkbox', { name: /I confirm/, checked: true })).toBeNull()
})

it('polls waiting shares every five seconds until pickup and clears the review at its deadline', async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true, toFake: ['Date', 'setTimeout', 'clearTimeout'] })
  try {
    const { state, paths, request, waiting } = useAgentFetch()
    state.waiting = [waiting]
    request.expiresAt = new Date(Date.now() + 8000).toISOString()
    await reviewAgent()
    expect(paths.filter((path) => path === '/pairings')).toHaveLength(1)
    state.waiting = []
    state.grants = [pairedGrant]
    await act(async () => { await vi.advanceTimersByTimeAsync(5000) })
    expect(paths.filter((path) => path === '/pairings')).toHaveLength(2)
    expect(screen.queryByText('Waiting for your agent to collect access')).toBeNull()
    await act(async () => { await vi.advanceTimersByTimeAsync(5000) })
    expect(screen.queryByText(sampleCode)).toBeNull()
    expect(paths.filter((path) => path === '/pairings')).toHaveLength(2)
    expect(approval.remove).not.toHaveBeenCalled()
  } finally { vi.useRealTimers() }
})


it.each([404, 0, 503])('offers native calendars when connected calendars are unavailable (%i)', async status => {
  vi.stubGlobal('fetch', vi.fn<typeof fetch>().mockImplementation(async url => {
    const path = new URL(String(url)).pathname
    if (path === '/api/v1/hosted-caldav/sources') {
      if (!status) throw new TypeError('Failed to fetch')
      return new Response(null, { status })
    }
    if (path.endsWith('/capability')) return Response.json({ enabled: true, grantsV2: true, kinds: ['events'] })
    if (path.endsWith('/sources')) return Response.json({ sourceUids: ['owned'] })
    return Response.json({ grants: [] })
  }))
  useEtebaseStore.setState({ account: { ...fixture.account, authToken: 'x'.repeat(40) } } as never)
  renderSettings()
  fireEvent.click(await screen.findByRole('button', { name: 'Share connected or always-on calendars' }))
  expect(await screen.findByRole('checkbox', { name: 'Personal calendar · SilentSuite' })).not.toBeChecked()
  expect(!!screen.queryByText('Connected calendars could not be refreshed.')).toBe(status === 503)
})

it.each(['accepted', 'named', 'widened', 'failed approval', 'provider offline'])('requires the exact connected calendar scope before activation (%s)', async (result) => {
  const id = 'b243d2b8-2bf3-4f30-9ec8-294203523838'
  const uid = '19e6cb58-8112-46bb-8d72-724ca1ea3331'
  const selection = {
    mode: result === 'named' ? 'full' : 'scheduler', accessLevel: 'read_only', label: 'Free time', zone: 'UTC', durable: true, destination: null,
    sources: [{ origin: 'hosted', uid, epoch: 3 }, { origin: 'native', uid: 'owned', epoch: null }],
  }
  const pending = {
    ...selection, id, contractVersion: 2, generation: 0, active: false, phase: 'pending', sourceToken: 'combined',
    tokens: [{ origin: 'hosted', uid, token: '3:1' }, { origin: 'native', uid: 'owned', token: 'base' }],
    proposedSources: null, pending: 0,
  }
  let offline = false
  const steps: string[] = []
  const send = vi.fn<typeof fetch>().mockImplementation(async (url, init) => {
    const path = new URL(String(url)).pathname
    if (offline && path === '/api/v1/hosted-caldav/sources') throw new TypeError('Failed to fetch')
    if (path === '/api/v1/hosted-caldav/sources') return Response.json({ enabled: true, sources: [{
      sourceId: uid, epoch: 3, revision: 1, label: 'Work', stale: false, state: 'active', validUntil: null,
      lastSuccess: new Date().toISOString(), nextPoll: null, pending: 0, atCapacity: false, rights: ['read'], capabilities: ['read'],
    }] })
    if (path.endsWith('/capability')) return Response.json({ enabled: true, grantsV2: true, calendarNames: true, calendarColors: true, kinds: ['events'] })
    if (path.endsWith('/sources')) return Response.json({ sourceUids: ['owned'] })
    if (path.endsWith('/grants-v2') && init?.method === 'POST') {
      steps.push('create')
      return Response.json({ grant: result === 'widened' ? { ...pending, mode: 'full' } : pending,
        username: 'test-user', password: 'synthetic', url: 'https://native.fixture.invalid/outbound-caldav-v2/' }, { status: 201 })
    }
    if (path.endsWith('/activate')) {
      steps.push('activate')
      return Response.json({ grant: { ...pending, generation: 1, active: true, phase: 'stale' } })
    }
    return Response.json({ grants: [] })
  })
  approval.saveV2.mockImplementation(async () => {
    steps.push('approval')
    if (result === 'failed approval') throw new Error('incomplete')
  })
  vi.stubGlobal('fetch', send)
  useEtebaseStore.setState({ account: { ...fixture.account, authToken: 'x'.repeat(40) } } as never)
  renderSettings()
  fireEvent.click(await screen.findByRole('button', { name: 'Share connected or always-on calendars' }))
  const current = useOutboundStatusStore.getState().current!
  act(() => useOutboundStatusStore.setState({ current: null }))
  act(() => useOutboundStatusStore.setState({ current }))
  const remote = await screen.findByRole('checkbox', { name: 'Work · Connected' })
  expect(remote).not.toBeChecked()
  if (result === 'named') fireEvent.change(screen.getByLabelText('Access'), { target: { value: 'read_only' } })
  fireEvent.click(remote)
  expect(screen.queryByText(/SilentSuite calendar colors/)).toBeNull()
  fireEvent.click(screen.getByRole('checkbox', { name: 'Personal calendar · SilentSuite' }))
  expect(screen.queryByLabelText('Bookings go to')).toBeNull()
  fireEvent.change(screen.getByLabelText('Timezone for events without a timezone'), { target: { value: 'UTC' } })
  fireEvent.change(screen.getByLabelText('Recipient label'), { target: { value: selection.label } })
  const consent = screen.getByRole('checkbox', { name: /I confirm/ })
  fireEvent.click(consent)
  const older = { ...current, status: { ...current.status, calendarColors: undefined } }
  if (result === 'named') {
    expect(screen.getByText('Work')).toBeVisible()
    expect(screen.getByText(/SilentSuite calendar colors/)).toBeVisible()
    act(() => useOutboundStatusStore.setState({ current: older }))
    expect(consent).not.toBeChecked()
    expect(screen.queryByText(/SilentSuite calendar colors/)).toBeNull()
    act(() => useOutboundStatusStore.setState({ current }))
    fireEvent.click(consent)
  } else expect(screen.queryByText(/The server and recipient/)).toBeNull()
  offline = result === 'provider offline'
  fireEvent.click(screen.getByRole('button', { name: 'Create calendar share' }))
  if (result === 'accepted' || result === 'named') {
    await screen.findByLabelText('Password')
    act(() => useOutboundStatusStore.setState({ current: older }))
    expect(screen.getByLabelText('Password')).toHaveValue('synthetic')
    act(() => useOutboundStatusStore.setState({ current: null }))
    expect(screen.getByLabelText('Password')).toBeEnabled()
    fireEvent.click(screen.getByRole('button', { name: 'Done' }))
    expect(screen.queryByLabelText('Password')).toBeNull()
    expect(steps).toEqual(['create', 'approval', 'activate'])
    expect(JSON.parse(approval.saveV2.mock.calls[0]![1])).toMatchObject({ v: 2, grantId: id, ...selection })
    const requests = send.mock.calls.filter(([url]) => String(url).includes('/grants-v2'))
    const create = requests.find(([url, init]) => String(url).endsWith('/grants-v2') && init?.method === 'POST')!
    expect(JSON.parse(String(create[1]?.body))).toEqual(result === 'named'
      ? { ...selection, calendarNames: ['Work', 'Personal calendar'], calendarColors: [null, null] } : selection)
    expect(approval.saveV2.mock.calls[0]![4]).toBe(result === 'named')
    expect(approval.saveV2.mock.calls[0]![1]).not.toMatch(/calendarNames|calendarColors/)
    expect(requests.find(([url]) => String(url).endsWith('/activate'))![1]?.body).not.toMatch(/calendarNames|calendarColors/)
    expect(requests.every(([url]) => !new URL(String(url)).search)).toBe(true)
  } else {
    await screen.findByText(/Could not verify this share/)
    expect(steps).toEqual(offline ? [] : result === 'widened' ? ['create'] : ['create', 'approval'])
    expect(screen.queryByLabelText('Password')).toBeNull()
  }
})


it('requires explicit discard when removing a blocked calendar share with changes', async () => {
  const id = 'cfed0667-3aed-4b30-879f-7c0e0b59b280'
  const send = vi.fn<typeof fetch>().mockImplementation(async (url, init) => {
    const path = new URL(String(url)).pathname
    if (path.endsWith('/capability')) return Response.json({ enabled: true, manageGrantsV2: true, kinds: ['events'] })
    if (path.endsWith('/sources')) return Response.json({ sourceUids: [] })
    if (path.endsWith('/grants-v2')) return Response.json({ grants: [{ id, contractVersion: 2, phase: 'blocked', pending: 2 }] })
    if (init?.method === 'DELETE') return new Response(null, { status: 204 })
    return Response.json({ grants: [] })
  })
  vi.stubGlobal('fetch', send)
  renderSettings()
  fireEvent.click(screen.getByRole('button', { name: 'List shares' }))
  fireEvent.click(await screen.findByRole('button', { name: 'Revoke' }))
  expect(await screen.findByRole('alert')).toHaveTextContent('discards 2 unresolved changes')
  expect(send.mock.calls.every(([, init]) => init?.method === 'GET')).toBe(true)
  fireEvent.click(screen.getByRole('button', { name: 'Discard changes and revoke' }))
  await waitFor(() => expect(approval.deleteV2).toHaveBeenCalledWith(id, expect.anything()))
  expect(send.mock.calls.find(([, init]) => init?.method === 'DELETE')?.[0]).toBe(
    'https://native.fixture.invalid/api/v1/outbound-caldav/grants-v2/' + id + '?discard=1')
})

it('allows explicit calendar revocation on Free without starting approval or publishing', async () => {
  const id = 'b243d2b8-2bf3-4f30-9ec8-294203523838'
  const send = vi.fn<typeof fetch>().mockImplementation(async (url, init) => {
    const path = new URL(String(url)).pathname
    if (path.endsWith('/capability')) return Response.json({ enabled: true, manageGrantsV2: true })
    if (path.endsWith('/grants-v2')) return Response.json({ grants: [{ id, contractVersion: 2, phase: 'blocked', pending: 0 }] })
    if (init?.method === 'DELETE') return new Response(null, { status: 204 })
    return Response.json({ grants: [] })
  })
  vi.stubGlobal('fetch', send)
  useAuthStore.setState({ hostedPlan: 'free' })
  const view = renderWithIntl(<ExternalSharingPage />)
  try {
    expect(send).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: 'List shares' }))
    fireEvent.click(await screen.findByRole('button', { name: 'Revoke' }))
    fireEvent.click(screen.getByRole('button', { name: 'Revoke access' }))
    await waitFor(() => expect(approval.deleteV2).toHaveBeenCalledWith(id, expect.anything()))
    expect(send.mock.calls.map(([url, init]) => [String(url).split('/outbound-caldav')[1], init?.method])).toEqual([
      ['/grants?kinds=1&availability=1', 'GET'], ['/capability?kinds=1&availability=1&grantsV2=1&calendarNames=1&calendarColors=1', 'GET'],
      ['/grants-v2', 'GET'], [`/grants-v2/${id}`, 'DELETE'],
    ])
  } finally {
    view.unmount()
    useAuthStore.setState({ hostedPlan: null })
  }
})

it.each([[404, false], [200, true]])('on the user\u2019s own server answering %s, shows the tabs: %s', async (status, shown) => {
  const send = vi.fn<typeof fetch>().mockResolvedValue(status === 200 ? Response.json({ enabled: true }) : new Response(null, { status }))
  vi.stubGlobal('fetch', send)
  useAuthStore.setState({ user: { id: 'self-hosted' }, hostedPlan: null } as never)
  try {
    renderWithIntl(<SharingTabs current="people" />)
    expect(screen.queryByRole('navigation', { name: 'Sharing with' })).toBeNull()
    expect(screen.getByText('End-to-end encrypted')).toBeVisible()
    await waitFor(() => expect(send).toHaveBeenCalledOnce())
    await act(async () => { await new Promise((resolve) => setTimeout(resolve)) })
    expect(!!screen.queryByRole('navigation', { name: 'Sharing with' })).toBe(shown)
  } finally {
    act(() => useAuthStore.setState({ user: { id: 'auth-user' } } as never))
  }
})

import { act, fireEvent, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { useAuthStore } from '@/app/stores/use-auth-store'
import { useEtebaseStore } from '@/app/stores/use-etebase-store'
import { renderWithIntl as render } from '@/src/__tests__/render-with-intl'
import { ConnectedCalendarsSetting } from './settings'

vi.mock('@/app/stores/use-auth-store', async () => {
  const { create } = await import('zustand')
  return { useAuthStore: create(() => ({ isAuthenticated: true, user: { id: 'user' }, canWrite: () => true })) }
})
vi.mock('@/app/stores/use-sync-store', async () => {
  const { create } = await import('zustand')
  return { useSyncStore: create(() => ({ isOnline: true })) }
})
vi.mock('@/app/stores/use-etebase-store', async () => {
  const { create } = await import('zustand')
  return { useEtebaseStore: create(() => ({ isInitialized: true, accountFingerprint: 'owner' })) }
})

const sourceId = 'c08730fc-7800-402c-9a10-de8c97e66305'
const candidateId = '27b022a8-9e75-467b-b954-25199c412570'
const discoveryId = '17c162a2-538c-4924-859a-5ca4256752bd'
const source = {
  sourceId, epoch: 2, revision: 3, label: 'Work', stale: false, state: 'active', validUntil: null,
  lastSuccess: '2026-12-15T10:00:00Z', nextPoll: null, pending: 0, atCapacity: false, rights: ['read'], capabilities: ['read'],
}
const account = { serverUrl: 'https://native.fixture.invalid/', authToken: 'x'.repeat(40) }
const root = account.serverUrl + 'api/v1/hosted-caldav/'
const button = (name: string) => screen.getByRole('button', { name })
const input = (label: string, value: string) => fireEvent.change(screen.getByLabelText(label), { target: { value } })
const send = vi.fn<typeof fetch>()

beforeEach(() => {
  localStorage.clear()
  send.mockReset()
  vi.stubGlobal('isSecureContext', true)
  vi.stubGlobal('fetch', send)
  useEtebaseStore.setState({ account, accountFingerprint: 'owner' } as never)
})
afterEach(() => vi.unstubAllGlobals())

async function openSetup(address = 'https://provider.fixture.invalid/calendar/') {
  render(<ConnectedCalendarsSetting />)
  expect(screen.queryByRole('switch')).toBeNull()
  fireEvent.click(await screen.findByRole('button', { name: 'Connect CalDAV' }))
  const notice = screen.getByText(/Sync continues after sign-out/)
  expect(notice).toHaveTextContent(/Disconnecting leaves events at your provider/)
  expect(notice.compareDocumentPosition(screen.getByLabelText('CalDAV address')) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
  input('CalDAV address', address)
  input('Username', 'test-user')
  input('App password', 'fixture-secret')
  expect(button('Find calendars')).toBeDisabled()
  fireEvent.click(screen.getByRole('checkbox'))
  fireEvent.click(button('Find calendars'))
}

it('separates credential consent from per-calendar consent and retries only the same connect request', async () => {
  send.mockResolvedValueOnce(Response.json({ enabled: true, sources: [] }))
    .mockResolvedValueOnce(Response.json({ discoveryId }, { status: 202 }))
    .mockResolvedValueOnce(Response.json({ state: 'ready', candidates: [
      { candidateId, label: 'Work', rights: ['read', 'update'] },
      { candidateId: sourceId, label: 'Holidays', rights: ['read'] },
    ] }))
    .mockRejectedValueOnce(new Error('fixture-secret'))
    .mockResolvedValueOnce(Response.json({ sourceIds: [sourceId] }))
    .mockResolvedValueOnce(Response.json({ enabled: true, sources: [source] }))
  await openSetup()
  expect(await screen.findByRole('combobox', { name: 'Work' })).toHaveValue('')
  expect(screen.getByRole('combobox', { name: 'Holidays' })).toHaveValue('')
  expect(screen.getAllByRole('option', { name: 'Allow changes at provider' })).toHaveLength(1)
  expect(button('Connect selected calendars')).toBeDisabled()
  expect(screen.queryByDisplayValue('fixture-secret')).toBeNull()
  expect(send.mock.calls.map(([url]) => url)).toEqual(['sources', 'discover', 'discovery'].map((path) => root + path))
  const request = send.mock.calls[1]![1]!
  expect(request).toMatchObject({ method: 'POST', credentials: 'omit', cache: 'no-store', redirect: 'error',
    referrerPolicy: 'no-referrer', headers: { Authorization: 'Token ' + account.authToken } })
  expect(JSON.parse(String(request.body))).toEqual({ endpoint: 'https://provider.fixture.invalid/calendar/',
    username: 'test-user', appPassword: 'fixture-secret', consent: true })
  fireEvent.change(screen.getByRole('combobox', { name: 'Work' }), { target: { value: 'write' } })
  fireEvent.click(button('Connect selected calendars'))
  expect(await screen.findByRole('alert')).not.toHaveTextContent('fixture-secret')
  fireEvent.click(button('Connect selected calendars'))
  await screen.findByRole('button', { name: 'Pause' })
  const first = send.mock.calls[3]![1]!.body
  expect(send.mock.calls[4]![1]!.body).toBe(first)
  expect(JSON.parse(String(first))).toEqual({ requestId: expect.any(String), discoveryId, selections: [{ candidateId, consent: 'write' }] })
  expect(JSON.stringify(localStorage)).not.toContain('fixture-secret')
})

it('distinguishes calendars with the same name and submits only the selected ID', async () => {
  send.mockResolvedValueOnce(Response.json({ enabled: true, sources: [] }))
    .mockResolvedValueOnce(Response.json({ discoveryId }, { status: 202 }))
    .mockResolvedValueOnce(Response.json({ state: 'ready', candidates: [
      { candidateId, label: 'Calendar', rights: ['read', 'update'] },
      { candidateId: sourceId, label: 'Calendar', rights: ['read'] },
    ] }))
    .mockResolvedValueOnce(Response.json({ sourceIds: [sourceId] }))
    .mockResolvedValueOnce(Response.json({ enabled: true, sources: [source] }))
  await openSetup()
  const second = await screen.findByRole('combobox', { name: '2. Calendar' })
  expect(screen.getByRole('combobox', { name: '1. Calendar' })).toHaveValue('')
  expect(second).toHaveValue('')
  fireEvent.change(second, { target: { value: 'read' } })
  fireEvent.click(button('Connect selected calendars'))
  await screen.findByRole('button', { name: 'Pause' })
  expect(JSON.parse(String(send.mock.calls[3]![1]!.body)).selections).toEqual([{ candidateId: sourceId, consent: 'read' }])
})

it('requires a new discovery and one explicit selection before reauthorizing', async () => {
  send.mockResolvedValueOnce(Response.json({ enabled: true, sources: [{ ...source, state: 'unauthorized' }] }))
    .mockResolvedValueOnce(Response.json({ discoveryId }, { status: 202 }))
    .mockResolvedValueOnce(Response.json({ state: 'ready', candidates: [{ candidateId, label: 'Work', rights: ['read'] }] }))
    .mockResolvedValueOnce(Response.json({ state: 'initializing', epoch: 3 }))
    .mockResolvedValueOnce(Response.json({ enabled: true, sources: [source] }))
  render(<ConnectedCalendarsSetting />)
  fireEvent.click(await screen.findByRole('button', { name: 'Reauthorize' }))
  input('CalDAV address', 'https://provider.fixture.invalid/calendar/')
  input('Username', 'test-user')
  input('App password', 'fixture-secret')
  fireEvent.click(screen.getByRole('checkbox'))
  fireEvent.click(button('Find calendars'))
  const pick = await screen.findByRole('combobox', { name: 'Work' })
  expect(button('Restart sync')).toBeDisabled()
  fireEvent.change(pick, { target: { value: 'read' } })
  fireEvent.click(button('Restart sync'))
  await screen.findByRole('button', { name: 'Pause' })
  expect(send.mock.calls[3]![0]).toBe(root + 'sources/' + sourceId + '/reauthorize')
  expect(JSON.parse(String(send.mock.calls[3]![1]!.body))).toEqual({ epoch: 2, candidateId, discoveryId, consent: 'read' })
})

it('explains partial and blocked calendars without treating an incomplete copy as current', async () => {
  const partial = { ...source, lastSuccess: null, state: 'uncertain', stale: true, overflow: {
    listed: 2005, oversized: 1, excess: 5, fileLabel: 'large-file.ics', blocked: false,
  } }
  const blocked = { ...partial, rights: [], overflow: { ...partial.overflow, blocked: true, fileLabel: null } }
  send.mockResolvedValueOnce(Response.json({ enabled: true, sources: [partial] }))
    .mockResolvedValueOnce(Response.json({ enabled: true, sources: [blocked] }))
  render(<ConnectedCalendarsSetting />)
  await screen.findByText(/Some events are missing/)
  expect(screen.getByText('large-file.ics')).toBeVisible()
  expect(screen.getByText(/One file exceeds/)).toBeVisible()
  expect(screen.getByText(/5 files are over/)).toBeVisible()
  expect(screen.getByText(/Sharing is paused/)).toBeVisible()
  expect(button('Pause')).toBeEnabled()
  fireEvent.click(button('Refresh'))
  await screen.findByText(/couldn’t update this calendar/)
  expect(screen.queryByText('large-file.ics')).toBeNull()
})

it('preserves purge when the server has disabled the feature', async () => {
  send.mockResolvedValueOnce(Response.json({ enabled: false, sources: [{ ...source, label: null, capabilities: [], rights: [] }] }))
    .mockResolvedValueOnce(Response.json({ state: 'disconnected', unknown: true }))
    .mockResolvedValueOnce(Response.json({ enabled: false, sources: [] }))
  render(<ConnectedCalendarsSetting />)
  fireEvent.click(await screen.findByRole('button', { name: 'Disconnect' }))
  expect(screen.queryByText('Connect CalDAV')).toBeNull()
  expect(send).toHaveBeenCalledTimes(1)
  fireEvent.click(button('Confirm disconnect'))
  await screen.findByText(/Check the provider/)
  expect(send.mock.calls[1]![0]).toBe(root + 'sources/' + sourceId + '/disconnect')
  expect(JSON.parse(String(send.mock.calls[1]![1]!.body))).toEqual({ epoch: 2 })
})

it('uses the refreshed epoch for resume and shows progress during a drain', async () => {
  const status = (state: string, epoch: number) => Response.json({ enabled: true, sources: [{ ...source, state, epoch }] })
  send.mockResolvedValueOnce(status('active', 2)).mockResolvedValueOnce(Response.json({ state: 'paused', epoch: 3 }))
    .mockResolvedValueOnce(status('paused', 3)).mockResolvedValueOnce(Response.json({ state: 'initializing', epoch: 4 }))
    .mockResolvedValueOnce(status('disconnecting', 5))
  render(<ConnectedCalendarsSetting />)
  fireEvent.click(await screen.findByRole('button', { name: 'Pause' }))
  fireEvent.click(await screen.findByRole('button', { name: 'Resume' }))
  await screen.findByText('Disconnecting. Refresh to check progress.')
  expect(screen.queryByRole('button', { name: 'Disconnect' })).toBeNull()
  expect(screen.queryByText('Reauthorize')).toBeNull()
  expect(send.mock.calls[3]![0]).toBe(root + 'sources/' + sourceId + '/resume')
  expect(JSON.parse(String(send.mock.calls[3]![1]!.body))).toEqual({ epoch: 3 })
})

it('fences discovery across account changes and ignores delayed replies', async () => {
  let finish!: (response: Response) => void
  send.mockResolvedValueOnce(Response.json({ enabled: true, sources: [] }))
    .mockReturnValueOnce(new Promise((resolve) => { finish = resolve }))
  await openSetup()
  await waitFor(() => expect(send).toHaveBeenCalledTimes(2))
  expect(screen.getByLabelText('App password')).toHaveValue('')
  send.mockResolvedValue(Response.json({ enabled: true, sources: [] }))
  act(() => useEtebaseStore.setState({ accountFingerprint: 'other' }))
  expect(send.mock.calls[1]![1]!.signal?.aborted).toBe(true)
  expect(screen.queryByLabelText('App password')).toBeNull()
  await act(async () => finish(Response.json({ discoveryId }, { status: 202 })))
  expect(send.mock.calls.some(([url]) => url === root + 'discovery')).toBe(false)
})

it('never offers credential entry over an insecure transport', () => {
  useEtebaseStore.setState({ account: { ...account, serverUrl: 'http://fixture.invalid/' } } as never)
  render(<ConnectedCalendarsSetting />)
  expect(screen.queryByRole('heading', { name: 'Connected calendars' })).toBeNull()
  expect(send).not.toHaveBeenCalled()
})

it.each([
  [404, false], [200, true], [0, false],
])('on the user\u2019s own server answering %s, shows the section: %s', async (status, shown) => {
  useAuthStore.setState({ user: { id: 'self-hosted' } } as never)
  // Without the feature, the hosted app sees no 404 but a failed cross-origin request (0).
  if (!status) send.mockRejectedValue(new TypeError('Failed to fetch'))
  else send.mockImplementation(async () => status === 200 ? Response.json({ enabled: true, sources: [] }) : new Response(null, { status }))
  try {
    render(<ConnectedCalendarsSetting />)
    await waitFor(() => expect(send).toHaveBeenCalled())
    await act(async () => { await new Promise((resolve) => setTimeout(resolve)) })
    expect(!!screen.queryByRole('heading', { name: 'Connected calendars' })).toBe(shown)
  } finally {
    useAuthStore.setState({ user: { id: 'user' } } as never)
  }
})

it.each([
  ['login', /rejected your login/], ['private', /private network/], ['address', /No CalDAV service/],
  ['unsupported', /isn’t supported/], ['unavailable', /usable response/], ['empty', /No readable/],
  ['constructor', /Could not find calendars/],
] as const)('shows a safe discovery failure for %s', async (reason, message) => {
  send.mockResolvedValueOnce(Response.json({ enabled: true, sources: [] }))
    .mockResolvedValueOnce(Response.json({ discoveryId }, { status: 202 }))
    .mockResolvedValueOnce(Response.json({ state: 'failed', reason, candidates: [] }))
  await openSetup()
  expect(await screen.findByRole('alert')).toHaveTextContent(message)
  expect(screen.queryByDisplayValue('fixture-secret')).toBeNull()
})

it('rounds the remaining discovery wait up to the next minute', async () => {
  send.mockResolvedValueOnce(Response.json({ enabled: true, sources: [] }))
    .mockResolvedValueOnce(Response.json({ retryAfter: 122 }, { status: 429 }))
  await openSetup()
  expect(await screen.findByRole('alert')).toHaveTextContent('Try again in 3 minutes.')
})

it.each(['https://calendar.google.com/', 'https://127.0.0.1/', 'https://dav.example.org:8443/'])(
  'keeps credentials local for %s', async (address) => {
    send.mockResolvedValueOnce(Response.json({ enabled: true, sources: [] }))
    await openSetup(address)
    expect(await screen.findByRole('alert')).toHaveTextContent(/Google sign-in|public CalDAV hostname|port 443/)
    expect(send).toHaveBeenCalledTimes(1)
  },
)

it('keeps names for disconnect after an explicit Premium denial', async () => {
  send.mockResolvedValueOnce(Response.json({ enabled: false, premiumRequired: true, sources: [{ ...source, capabilities: [], rights: [] }] }))
  render(<ConnectedCalendarsSetting />)
  await screen.findByText(/You need Premium/)
  expect(screen.getByText('Work')).toBeVisible()
  expect(button('Disconnect')).toBeEnabled()
  expect(screen.queryByText('Reauthorize')).toBeNull()
})

it('shows checkpoint counts and an interrupted first sync on refresh', async () => {
  const initial = { ...source, lastSuccess: null, state: 'initializing', rights: [] }
  send.mockResolvedValueOnce(Response.json({ enabled: true, sources: [{ ...initial, progress: { done: 375, total: 1000 } }] }))
    .mockResolvedValueOnce(Response.json({ enabled: true, sources: [{ ...initial, syncIssue: 'unsupported' }] }))
  render(<ConnectedCalendarsSetting />)
  await screen.findByText(/375 of 1000 calendar files checked/)
  fireEvent.click(button('Refresh'))
  await screen.findByText(/Sync interrupted/)
  expect(screen.getByText(/too large or contains unsupported data/)).toBeVisible()
  expect(screen.queryByText(/375 of 1000/)).toBeNull()
})

it('does not promise disconnect when a legacy account is read-only', async () => {
  const canWrite = useAuthStore.getState().canWrite
  useAuthStore.setState({ canWrite: () => false })
  try {
    send.mockResolvedValueOnce(Response.json({ enabled: false, premiumRequired: true, sources: [{ ...source, capabilities: [], rights: [] }] }))
    render(<ConnectedCalendarsSetting />)
    await screen.findByText(/This account is read-only/)
    expect(screen.queryByText(/You can still disconnect/)).toBeNull()
    expect(screen.queryByRole('button', { name: 'Disconnect' })).toBeNull()
  } finally { useAuthStore.setState({ canWrite }) }
})

it.each([0, 404])('keeps Import accessible for a known connection when the list fails (%s)', async status => {
  useAuthStore.setState({ user: { id: 'self-hosted' } } as never)
  localStorage.setItem('silentsuite-connected-caldav-seen-v1:owner', 'connected')
  if (status) send.mockResolvedValue(new Response(null, { status }))
  else send.mockRejectedValue(new TypeError('Failed to fetch'))
  try {
    render(<ConnectedCalendarsSetting />)
    expect(await screen.findByRole('heading', { name: 'Connected calendars' })).toBeVisible()
    expect(await screen.findByRole('alert')).toBeVisible()
  } finally {
    useAuthStore.setState({ user: { id: 'user' } } as never)
  }
})

it('names Premium on Free when the server gives no reason', async () => {
  const { hostedPlan } = useAuthStore.getState()
  useAuthStore.setState({ hostedPlan: 'free' })
  try {
    send.mockResolvedValueOnce(Response.json({ enabled: false, sources: [] }))
    render(<ConnectedCalendarsSetting />)
    expect(await screen.findByText(/You need Premium/)).toBeVisible()
  } finally { useAuthStore.setState({ hostedPlan }) }
})

it('does not offer to disconnect an empty Free account', async () => {
  send.mockResolvedValueOnce(Response.json({ enabled: false, premiumRequired: true, sources: [] }))
  render(<ConnectedCalendarsSetting />)
  await screen.findByText(/Premium/)
  expect(screen.queryByText(/You can still disconnect/)).toBeNull()
})

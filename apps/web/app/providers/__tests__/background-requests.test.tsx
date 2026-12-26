import { act, render } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { bumpAccountEpoch } from '@/app/lib/account-epoch'
import { ExternalSharingPublisher } from '@/app/lib/outbound-caldav/mount'
import { shareCreated, useOutboundStatusStore, useSharingViewer } from '@/app/lib/outbound-caldav/session'
import { useAuthStore } from '@/app/stores/use-auth-store'
import { useConnectedCalendars } from '@/app/stores/connected-calendars'
import { useEtebaseStore } from '@/app/stores/use-etebase-store'
import { useSyncStore } from '@/app/stores/use-sync-store'
vi.mock('@/app/lib/outbound-caldav/projection', () => ({ projectBusy: vi.fn() }))

const MINUTE = 60_000
const origin = 'https://native.fixture.invalid'
const account = { serverUrl: origin + '/', authToken: 'x'.repeat(40), getCollectionManager: () => ({}) }
// Lost its calendar, so the publisher lists it but has nothing to read or publish.
const grant = {
  id: 'share-1', label: 'Recipient', sourceUid: 'gone', sourceToken: null, mode: 'full', zone: 'UTC',
  generation: 1, phase: 'stale', lastPublishedAt: null, coverageStart: null, coverageEnd: null,
}
const calendarShare = { id: 'cfed0667-3aed-4b30-879f-7c0e0b59b280', contractVersion: 2, phase: 'blocked', pending: 0 }
let server: { grants: object[]; calendarShares: object[]; status: number }
let requests: string[]
let canWrite: boolean

const count = (path: string) => requests.filter((request) => request === path).length
const wait = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms) })
const approvals = (sharingApprovals: string) => act(async () => { useConnectedCalendars.setState({ sharingApprovals }) })

function Page() { useSharingViewer(); return null }
async function openApp(page = false) {
  const app = (open: boolean) => <><ExternalSharingPublisher />{open && <Page />}</>
  const view = render(app(page))
  // The publisher loads on demand.
  await act(async () => { await vi.dynamicImportSettled() })
  await wait(0)
  return { ...view, page: async (open: boolean) => { view.rerender(app(open)); await wait(0) } }
}
/** What the engine reports about twice a minute while the app is open. */
async function syncFor(ms: number) {
  for (let passed = 0; passed < ms; passed += 30_000) {
    await wait(30_000)
    act(() => useSyncStore.setState({ lastSyncedAt: new Date() }))
  }
}

beforeEach(() => {
  vi.useFakeTimers()
  localStorage.clear()
  server = { grants: [], calendarShares: [], status: 200 }
  requests = []
  canWrite = true
  vi.stubGlobal('isSecureContext', true)
  vi.stubGlobal('fetch', vi.fn<typeof fetch>(async (url) => {
    const path = new URL(String(url)).pathname.replace('/api/v1', '')
    requests.push(path)
    if (server.status !== 200) return new Response(null, { status: server.status })
    if (path.endsWith('/capability')) return Response.json({ enabled: true, grantsV2: true, kinds: ['events'] })
    if (path.endsWith('/grants-v2')) return Response.json({ grants: server.calendarShares })
    return Response.json({ grants: server.grants })
  }))
  useOutboundStatusStore.setState({ current: null, viewers: 0, changes: 0 })
  useConnectedCalendars.setState({ sharingApprovals: '' })
  useAuthStore.setState({ isAuthenticated: true, user: { id: 'owner' } as never, hostedPlan: null, canWrite: () => canWrite })
  useEtebaseStore.setState({ account: account as never, accountFingerprint: 'fixture', isInitialized: true, restoreBlocked: false })
  useSyncStore.setState({ isOnline: true })
})
afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

const START = ['/outbound-caldav/grants']

it('asks once when an account without shares opens the app, then stays quiet for a day', async () => {
  await openApp()
  expect(requests).toEqual(START)
  await syncFor(24 * 60 * MINUTE)
  expect(requests).toHaveLength(1)
})

it('uses a worker only while a share exists', async () => {
  const terminate = vi.fn()
  const Worker = vi.fn(class { postMessage = vi.fn(); terminate = terminate })
  vi.stubGlobal('Worker', Worker)
  const app = await openApp()
  expect(Worker).not.toHaveBeenCalled()
  server.grants = [grant]
  await app.page(true)
  expect(Worker).toHaveBeenCalledTimes(1)
  server.grants = []
  await app.page(false)
  expect(terminate).toHaveBeenCalledTimes(1)
})

it('polls while a share exists and stops after the last one is revoked', async () => {
  server.grants = [grant]
  await openApp()
  await wait(15_000)
  expect(count('/outbound-caldav/capability')).toBe(1)
  expect(count('/outbound-caldav/grants')).toBeGreaterThanOrEqual(10)
  server.grants = []
  await wait(15_000)
  requests = []
  await syncFor(60 * MINUTE)
  expect(requests).toEqual([])
})

it.each([['standard', 'grants'], ['calendar', 'calendarShares']] as const)(
  'starts polling for a %s share made elsewhere once the account’s approvals change', async (_kind, list) => {
    await openApp()
    await wait(60 * MINUTE)
    requests = []
    server[list] = [list === 'grants' ? grant : calendarShare]
    await approvals('approvals:1')
    await wait(60_000)
    expect(count('/outbound-caldav/grants')).toBeGreaterThanOrEqual(5)
    expect(count('/outbound-caldav/grants-v2')).toBeGreaterThanOrEqual(5)
  })

it('looks once and goes quiet for an account that only shared in the past', async () => {
  await openApp()
  requests = []
  await approvals('approvals:1')
  await wait(60 * MINUTE)
  expect(requests).toEqual(['/outbound-caldav/capability', '/outbound-caldav/grants', '/outbound-caldav/grants-v2'])
})

it('reads the server’s support only for an open sharing page and picks up a share made there after it closes', async () => {
  const app = await openApp()
  await app.page(true)
  expect(count('/outbound-caldav/capability')).toBe(1)
  await wait(MINUTE)
  expect(count('/outbound-caldav/grants')).toBeLessThanOrEqual(8)
  server.grants = [grant]
  act(() => shareCreated())
  await app.page(false)
  requests = []
  await wait(15_000)
  expect(count('/outbound-caldav/grants')).toBeGreaterThanOrEqual(9)
})

it('sends no sharing request for an account that cannot write until it opens the sharing page', async () => {
  canWrite = false
  const app = await openApp()
  await syncFor(60 * MINUTE)
  expect(requests).toEqual([])
  await app.page(true)
  await wait(10 * MINUTE)
  expect(count('/outbound-caldav/capability')).toBe(1)
  expect(count('/outbound-caldav/grants')).toBe(0)
})

it('sends nothing while offline and asks once after reconnecting', async () => {
  useSyncStore.setState({ isOnline: false })
  await openApp()
  await wait(60 * MINUTE)
  expect(requests).toEqual([])
  await act(async () => { useSyncStore.setState({ isOnline: true }); await vi.dynamicImportSettled() })
  await wait(60 * MINUTE)
  expect(requests).toEqual(START)
})

it('stops with sign-out and asks once for the next account on this device', async () => {
  server.grants = [grant]
  await openApp()
  await wait(5000)
  act(() => {
    bumpAccountEpoch()
    useAuthStore.setState({ isAuthenticated: false, user: null })
    useEtebaseStore.setState({ account: null, accountFingerprint: null, isInitialized: false })
  })
  requests = []
  await wait(60 * MINUTE)
  expect(requests).toEqual([])
  server.grants = []
  await act(async () => {
    useAuthStore.setState({ isAuthenticated: true, user: { id: 'other' } as never })
    useEtebaseStore.setState({ account: { ...account } as never, accountFingerprint: 'other', isInitialized: true })
    await vi.dynamicImportSettled()
  })
  await syncFor(60 * MINUTE)
  expect(requests).toEqual(START)
})

it('asks once on a server without sharing', async () => {
  server.status = 404
  await openApp()
  await syncFor(24 * 60 * MINUTE)
  expect(requests).toEqual(START)
})

it('backs off while the server fails', async () => {
  server.status = 503
  await openApp()
  await syncFor(60 * MINUTE)
  expect(requests.length).toBeLessThan(25)
})

import 'fake-indexeddb/auto'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { renderWithIntl } from '@/src/__tests__/render-with-intl'
import ExperimentalSettingsPage from '@/app/(app)/settings/experimental/page'
import * as core from '@silentsuite/core'
import { AuthProvider } from '../../providers/auth-provider'
import { useAuthStore } from '../../stores/use-auth-store'
import { useEtebaseStore } from '../../stores/use-etebase-store'
import { establishLogoutGeneration } from '../account-epoch'
import { ETEBASE_SERVER_URL } from '../config'
import { ensureFingerprint } from '../data-cache'
import { markDesktopAdmission, readDesktopAdmission } from '../desktop-auth'
import { admitOfflineCopy, canOfferOfflineCopy } from '../offline-admission'
import { offlineGeneration } from '../offline-generation'
import { REPLICA_KEY, secureGet, secureClear, secureSet } from '../secure-storage'
import { setSessionScope } from '../session-scope'

vi.mock('next/navigation', () => ({ usePathname: () => '/settings/experimental', useRouter: () => ({ refresh: vi.fn() }) }))
const platform = vi.hoisted(() => ({ value: 'ios' }))
vi.mock('../android-bundle', async original => ({ ...await original<typeof import('../android-bundle')>(), get isAndroidBundle() { return platform.value === 'android' } }))
vi.mock('../ios-store', async original => ({ ...await original<typeof import('../ios-store')>(), get isIOSStore() { return platform.value === 'ios' } }))
vi.mock('../desktop-bundle', async original => ({ ...await original<typeof import('../desktop-bundle')>(), get isDesktopBundle() { return platform.value !== 'android' } }))

const server = ETEBASE_SERVER_URL
const identity = { id: 21, username: 'test@synthetic.invalid', loginVersion: 4 }
const owner = JSON.stringify([server, '21'])
const auth = useAuthStore.getState
const marker = { server, accountId: '21', rememberDevice: true, validatedAt: Date.now() }

const postMessage = vi.fn().mockResolvedValue(true)

beforeEach(async () => {
  postMessage.mockClear()
  vi.stubGlobal('webkit', { messageHandlers: { reminders: { postMessage } } })
  localStorage.clear()
  sessionStorage.clear()
  await secureClear()
  establishLogoutGeneration(null)
  await ensureFingerprint('fingerprint')
  const account = { user: { username: identity.username }, serverUrl: server, authToken: 'synthetic' } as any
  vi.spyOn(core, 'restoreSession').mockResolvedValue(account)
  vi.spyOn(core, 'getAccountFingerprint').mockReturnValue('fingerprint')
  vi.stubGlobal('silentSuiteInstallationId', crypto.randomUUID())
  vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new TypeError('Offline')))
  markDesktopAdmission(marker)
  await secureSet('etebase_session', 'saved', { persist: true, owner, identity })
  useEtebaseStore.setState({ account, accountFingerprint: 'fingerprint', isInitialized: true, restoreBlocked: false })
  useAuthStore.setState({ user: { id: owner, email: identity.username, planId: null, etebasePrincipal: '21', rememberDevice: true }, isAuthenticated: true })
})

afterEach(async () => {
  platform.value = 'ios'
  await auth().logout()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

function coldStart() {
  setSessionScope(null)
  useAuthStore.setState({ user: null, isAuthenticated: false })
  return auth().restoreSession()
}

it('shows the offline copy switch off by default on the iPhone Experimental settings page', async () => {
  const view = renderWithIntl(<ExperimentalSettingsPage />)
  const toggle = await screen.findByRole('switch', { name: 'Keep an offline copy on this device' })
  expect(toggle).toBeVisible()
  expect(toggle).not.toBeChecked()
  view.unmount()
})

it('opens an opted-in copy read-only and verifies identity and access before enabling edits on reconnect', async () => {
  expect(await canOfferOfflineCopy()).toBe(true)
  const copy = (await admitOfflineCopy(true))!
  const sealed = await copy.seal('record', new Uint8Array([33]))
  setSessionScope(null)
  useAuthStore.setState({ user: null, isAuthenticated: false })
  const view = render(<AuthProvider>Ready</AuthProvider>)
  await screen.findByText('Ready')
  expect(fetch).toHaveBeenCalledTimes(1)
  expect(auth().isAuthenticated).toBe(true)
  expect(auth().canWrite()).toBe(false)
  expect(readDesktopAdmission()).toEqual(marker)
  const resumed = (await admitOfflineCopy())!
  expect([...(await resumed.open('record', sealed))]).toEqual([33])
  vi.mocked(fetch).mockResolvedValueOnce(Response.json(identity))
    .mockResolvedValueOnce(Response.json({ statusProof: 'proof' }))
    .mockResolvedValueOnce(Response.json({ contractVersion: 2, signup: 'complete', status: 'active', hostedAccess: 'entitled', readOnly: false, notice: null }))
  fireEvent(window, new Event('online'))
  await waitFor(() => expect(auth().canWrite()).toBe(true))
  view.unmount()
})

it.each(['different installation', 'missing installation', 'expired', 'refused', 'invalid response', 'no opt-in', 'wrong fingerprint'])('rejects offline launch with %s', async mode => {
  if (mode !== 'no opt-in') expect(await admitOfflineCopy(true)).toBeTruthy()
  if (mode === 'different installation') vi.stubGlobal('silentSuiteInstallationId', crypto.randomUUID())
  if (mode === 'missing installation') vi.stubGlobal('silentSuiteInstallationId', undefined)
  if (mode === 'expired') markDesktopAdmission({ ...marker, validatedAt: Date.now() - 8 * 86400000 })
  if (mode === 'refused') vi.mocked(fetch).mockResolvedValueOnce(new Response(null, { status: 401 }))
  if (mode === 'invalid response') vi.mocked(fetch).mockResolvedValueOnce(Response.json({}))
  if (mode === 'wrong fingerprint') vi.mocked(core.getAccountFingerprint).mockReturnValue('other')
  await coldStart()
  expect(auth().isAuthenticated).toBe(false)
  if (mode === 'refused') expect(readDesktopAdmission()).toBeNull()
  if (mode.includes('installation') || mode === 'refused') await expectWipe()
})

it('retires offline access when the server reports a different login on reconnect', async () => {
  expect(await admitOfflineCopy(true)).toBeTruthy()
  await coldStart()
  expect(auth().isAuthenticated).toBe(true)
  vi.mocked(fetch).mockResolvedValueOnce(Response.json({ ...identity, loginVersion: 5 }))
  await auth().fetchSubscription()
  expect(auth().isAuthenticated).toBe(false)
  expect(readDesktopAdmission()).toBeNull()
  await expectWipe()
})

it('locks an open offline session when the remembered validation expires', async () => {
  expect(await admitOfflineCopy(true)).toBeTruthy()
  await coldStart()
  expect(auth().isAuthenticated).toBe(true)
  vi.spyOn(Date, 'now').mockReturnValue(marker.validatedAt + 8 * 86400000)
  await auth().fetchSubscription()
  expect(auth().isAuthenticated).toBe(false)
  expect(readDesktopAdmission()).toBeNull()
})

async function expectWipe() {
  expect(offlineGeneration()).toBeNull()
  expect(await secureGet(REPLICA_KEY)).toBeNull()
  expect(postMessage).toHaveBeenCalledWith('clear')
}

it.each(['desktop', 'android'])('does not admit a browser copy in the %s bundle', async bundle => {
  platform.value = bundle
  expect(await canOfferOfflineCopy()).toBe(false)
  expect(await admitOfflineCopy(true)).toBeNull()
  expect(offlineGeneration()).toBeNull()
})

it.each(['whoami 403', 'proof 401', 'proof 403', 'billing 403', 'login version'])('revokes the copy and clears native reminders after %s', async mode => {
  expect(await admitOfflineCopy(true)).toBeTruthy()
  const request = vi.mocked(fetch)
  if (mode === 'whoami 403') request.mockResolvedValueOnce(new Response(null, { status: 403 }))
  else if (mode === 'login version') request.mockResolvedValueOnce(Response.json({ ...identity, loginVersion: 5 }))
  else {
    request.mockResolvedValueOnce(Response.json(identity))
    if (mode === 'billing 403') request.mockResolvedValueOnce(Response.json({ statusProof: 'proof' }))
    request.mockResolvedValueOnce(new Response(null, { status: mode === 'proof 401' ? 401 : 403 }))
  }
  await coldStart()
  expect(auth().isAuthenticated).toBe(false)
  expect(readDesktopAdmission()).toBeNull()
  await expectWipe()
})

it.each([429, 500, 503])('does not use offline admission after an HTTP %d response', async status => {
  expect(await admitOfflineCopy(true)).toBeTruthy()
  vi.mocked(fetch).mockResolvedValueOnce(new Response(null, { status }))
  await coldStart()
  expect(auth().isAuthenticated).toBe(false)
  expect(offlineGeneration()).toBeTruthy()
})

it.each(['whoami', 'status proof'])('opens a verified copy read-only after a %s timeout', async step => {
  expect(await admitOfflineCopy(true)).toBeTruthy()
  if (step === 'status proof') vi.mocked(fetch).mockResolvedValueOnce(Response.json(identity))
  vi.mocked(fetch).mockRejectedValueOnce(new DOMException('Timed out', 'TimeoutError'))
  await coldStart()
  expect(auth().isAuthenticated).toBe(true)
  expect(auth().canWrite()).toBe(false)
  expect(readDesktopAdmission()).toEqual(marker)
})

it.each(['proof 500', 'billing 503', 'proof 429'])('does not open a cached session on %s', async mode => {
  expect(await admitOfflineCopy(true)).toBeTruthy()
  const request = vi.mocked(fetch).mockResolvedValueOnce(Response.json(identity))
  if (mode === 'billing 503') request.mockResolvedValueOnce(Response.json({ statusProof: 'proof' }))
  request.mockResolvedValueOnce(new Response(null, { status: Number(mode.split(' ')[1]) }))
  await coldStart()
  expect(auth().isAuthenticated).toBe(false)
  expect(offlineGeneration()).toBeTruthy()
})

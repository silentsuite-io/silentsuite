import 'fake-indexeddb/auto'
import { act, cleanup, fireEvent, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import * as core from '@silentsuite/core'
import { AndroidHomePolicy } from '@/app/components/android-home-policy'
import { ProtectedRoute } from '@/app/components/protected-route'
import { establishLogoutGeneration } from '@/app/lib/account-epoch'
import { confirmAndroidAccount } from '@/app/lib/android-bundle'
import { ANDROID_SETTINGS_BRIDGE } from '@/app/lib/android-settings-channel'
import { androidCalendarsEnabled } from '@/app/lib/hosted-caldav/android'
import { ETEBASE_SERVER_URL } from '@/app/lib/config'
import * as cache from '@/app/lib/data-cache'
import { admitOfflineCopy, canOfferOfflineCopy } from '@/app/lib/offline-admission'
import { keepOfflineCopyByDefault, rememberOfflineCopyChoice } from '@/app/lib/offline-default'
import { offlineGeneration } from '@/app/lib/offline-generation'
import { OfflineResume } from '@/app/lib/offline-resume'
import { ANDROID_REPLICA_ACCOUNT, REPLICA_KEY, secureClear, secureGet, secureRemove, secureSet } from '@/app/lib/secure-storage'
import { setSessionScope } from '@/app/lib/session-scope'
import { useEtebaseStore } from '@/app/stores/use-etebase-store'
import { useAuthStore } from '@/app/stores/use-auth-store'
import { renderWithIntl } from '@/src/__tests__/render-with-intl'
import { OfflineCopySetting } from '../offline-copy-setting'

vi.hoisted(() => vi.stubEnv('NEXT_PUBLIC_ANDROID_BUNDLE', 'true'))
const router = vi.hoisted(() => ({ replace: vi.fn(), push: vi.fn() }))
vi.mock('next/navigation', () => ({ useRouter: () => router, usePathname: () => '/calendar/' }))

const identity = { id: 21, username: 'sdk-principal', loginVersion: 4 }
const account = { user: { username: identity.username }, serverUrl: ETEBASE_SERVER_URL, authToken: 'synthetic' }
const owner = 'test-owner'
let binding: string | undefined
let phonePalette: string | undefined
const start = () => renderWithIntl(<AndroidHomePolicy><OfflineCopySetting /></AndroidHomePolicy>)

beforeEach(async () => {
  router.replace.mockReset()
  router.push.mockReset()
  localStorage.clear()
  sessionStorage.clear()
  establishLogoutGeneration(null)
  await cache.ensureFingerprint('fingerprint')
  await secureSet('etebase_session', 'saved', { persist: true, owner, identity })
  localStorage.setItem('silentsuite-hosted-validation-remembered', JSON.stringify({ userId: owner, validatedAt: Date.now(), rememberDevice: true }))
  localStorage.setItem('silentsuite-android-account', 'test@synthetic.invalid')
  vi.spyOn(core, 'restoreSession').mockResolvedValue(account as never)
  vi.spyOn(core, 'getAccountFingerprint').mockReturnValue('fingerprint')
  useAuthStore.setState({ user: { id: owner, email: 'test@synthetic.invalid', rememberDevice: true } as never, isAuthenticated: true })
  useEtebaseStore.setState({ account, accountFingerprint: 'fingerprint', isInitialized: true, offlineCopy: null })
  binding = 'a'.repeat(64)
  const port = Object.assign(new EventTarget(), {
    postMessage(raw: string) {
      const { id, operation } = JSON.parse(raw)
      expect(operation).toBe('readPresentation')
      const result = { calendar: true, tasks: false, contacts: false, notesEditor: 'native', offlineBinding: binding, phonePalette }
      queueMicrotask(() => port.dispatchEvent(new MessageEvent('message', {
        data: JSON.stringify({ version: 1, id, ok: true, result }),
      })))
    },
  })
  vi.stubGlobal(ANDROID_SETTINGS_BRIDGE, port)
})

afterEach(async () => {
  cleanup()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  await secureClear()
})

it('refreshes the phone accent when Android returns to the foreground', async () => {
  const root = document.documentElement
  const shade = () => root.style.getPropertyValue('--phone-accent-600')
  try {
    phonePalette = '6355ac'.repeat(11)
    await act(async () => { start() })
    const initial = shade()
    expect(initial).not.toBe('')
    phonePalette = 'b07140'.repeat(11)
    await act(async () => { window.dispatchEvent(new Event('focus')) })
    expect(shade()).not.toBe(initial)
  } finally {
    phonePalette = undefined
    root.removeAttribute('style')
  }
})

it('admits provider connections only for the bound account without a system calendar opt-in', async () => {
  const view = start()
  await screen.findByRole('switch', { name: 'Keep an offline copy on this device' })
  expect(androidCalendarsEnabled('fingerprint')).toBe(true)
  expect(androidCalendarsEnabled('another-account')).toBe(false)
  view.unmount()
  expect(androidCalendarsEnabled('fingerprint')).toBe(false)
})

it('requires a current native web home and a remembered session', async () => {
  expect(await admitOfflineCopy(true)).toBeNull()
  binding = undefined
  await act(async () => { start() })
  expect(await canOfferOfflineCopy()).toBe(false)
  expect(screen.queryByRole('switch')).toBeNull()
  cleanup()
  binding = 'b'.repeat(64)
  setSessionScope('tab')
  await act(async () => { start() })
  expect(await admitOfflineCopy(true)).toBeNull()
  expect(offlineGeneration()).toBeNull()
})

it('starts off, resumes only on the same installation and row, and counts only web sections', async () => {
  start()
  const toggle = await screen.findByRole('switch', { name: 'Keep an offline copy on this device' })
  expect(toggle).not.toBeChecked()
  expect(await secureGet(REPLICA_KEY)).toBeNull()
  const first = (await admitOfflineCopy(true))!
  const bytes = new TextEncoder().encode('test data')
  const sealed = await first.seal('record', bytes)
  const stored = await secureGet(REPLICA_KEY)
  expect(stored).toMatchObject({ key: { extractable: false, algorithm: { name: 'HKDF' } } })
  expect(JSON.stringify(stored)).not.toContain(binding)
  const copy = { generation: first.generation, saved: { 'etebase.vevent': Date.now() } }
  act(() => useEtebaseStore.setState({ offlineCopy: copy }))
  expect(screen.getByRole('status')).toHaveTextContent('Offline copy ready')
  const resume = new OfflineResume(account as never, first)
  expect(resume.allowed('etebase.vevent')).toBe(true)
  for (const hidden of ['etebase.vcard', 'etebase.vtodo', 'etebase.md.note']) expect(resume.allowed(hidden)).toBe(false)
  cleanup()
  expect(first.current()).toBe(false)
  await act(async () => { start() })
  const restored = (await admitOfflineCopy())!
  expect(new TextDecoder().decode(await restored.open('record', sealed))).toBe('test data')
  binding = 'b'.repeat(64)
  await act(async () => { window.dispatchEvent(new Event('focus')) })
  await expect(restored.open('record', sealed)).rejects.toThrow()
  expect(await admitOfflineCopy()).toBeNull()
  expect(await secureGet(REPLICA_KEY)).toBeNull()
  await vi.waitFor(() => expect(offlineGeneration()).toBeNull())
  expect(await admitOfflineCopy()).toBeNull()
  const replacement = (await admitOfflineCopy(true))!
  await expect(replacement.open('record', sealed)).rejects.toThrow()
  expect(await replacement.disable()).toBe(true)
})

it('starts the copy by itself once, but never over a choice to keep it off', async () => {
  const save = vi.fn(async (on: boolean) => {
    const access = on ? await admitOfflineCopy(true) : await admitOfflineCopy()
    if (on && access) useEtebaseStore.setState({ offlineCopy: { generation: access.generation, saved: {} } })
    if (!on && await access?.disable()) useEtebaseStore.setState({ offlineCopy: null })
    return !!access
  })
  useEtebaseStore.setState({ setOfflineCopy: save, syncEngine: {} as never })
  await act(async () => { start() })
  const toggle = await screen.findByRole('switch', { name: 'Keep an offline copy on this device' })

  await act(() => keepOfflineCopyByDefault(() => false))
  expect(save).not.toHaveBeenCalled()
  await act(() => keepOfflineCopyByDefault(() => true))
  expect(save).toHaveBeenCalledExactlyOnceWith(true)
  expect(toggle).toBeChecked()
  expect(toggle).toBeEnabled()
  await act(() => keepOfflineCopyByDefault(() => true))
  expect(save).toHaveBeenCalledOnce()

  fireEvent.click(toggle)
  await waitFor(() => expect(toggle).not.toBeChecked())
  await waitFor(() => expect(offlineGeneration()).toBeNull())
  await act(() => keepOfflineCopyByDefault(() => true))
  expect(save).toHaveBeenCalledTimes(2)
  expect(offlineGeneration()).toBeNull()

  // The choice belongs to the account that made it.
  rememberOfflineCopyChoice('another-account', false)
  await act(() => keepOfflineCopyByDefault(() => true))
  expect(save).toHaveBeenCalledTimes(3)
  expect(await (await admitOfflineCopy())!.disable()).toBe(true)
})

it.each(['tab session', 'no web home', 'no sync yet'] as const)('does not start the copy by itself with %s', async reason => {
  const save = vi.fn()
  useEtebaseStore.setState({ setOfflineCopy: save, syncEngine: (reason === 'no sync yet' ? null : {}) as never })
  if (reason === 'no web home') binding = undefined
  if (reason === 'tab session') setSessionScope('tab')
  await act(async () => { start() })
  await act(() => keepOfflineCopyByDefault(() => true))
  expect(save).not.toHaveBeenCalled()
  expect(offlineGeneration()).toBeNull()
})

it('cannot decrypt a copied profile even if the stored profile check is bypassed', async () => {
  await act(async () => { start() })
  const first = (await admitOfflineCopy(true))!
  const sealed = await first.seal('record', new TextEncoder().encode('test data'))
  const digest = await cache.sealedPayloadDigest(['android-replica-v1', 'fingerprint', binding])
  binding = 'c'.repeat(64)
  await act(async () => { window.dispatchEvent(new Event('focus')) })
  // Hold metadata, generation, AAD and stored key material constant. Only
  // the binding supplied to HKDF changes on the second installation.
  vi.spyOn(cache, 'sealedPayloadDigest').mockResolvedValueOnce(digest)
  const copied = (await admitOfflineCopy())!
  expect(copied.generation).toBe(first.generation)
  expect(copied.current()).toBe(true)
  await expect(copied.open('record', sealed)).rejects.toMatchObject({ name: 'OperationError' })
})

async function reopenOffline() {
  await act(async () => { start() })
  const access = (await admitOfflineCopy(true))!
  const sealed = await access.seal('record', new TextEncoder().encode('saved calendar'))
  cleanup()
  useEtebaseStore.getState().destroy()
  useAuthStore.setState(useAuthStore.getInitialState())
  setSessionScope(null)
  sessionStorage.clear()
  const network = vi.fn().mockRejectedValue(new TypeError('offline'))
  vi.stubGlobal('fetch', network)
  await useAuthStore.getState().restoreSession()
  expect(useAuthStore.getState().user).toMatchObject({ email: '', id: owner, rememberDevice: true })
  network.mockClear()
  return { sealed, network }
}

function openProtectedHome() {
  return renderWithIntl(<ProtectedRoute><AndroidHomePolicy><h1>Calendar</h1></AndroidHomePolicy></ProtectedRoute>)
}

it('shows progress while the native account check is pending', async () => {
  await reopenOffline()
  vi.stubGlobal(ANDROID_SETTINGS_BRIDGE, Object.assign(new EventTarget(), { postMessage: vi.fn() }))
  openProtectedHome()
  expect(screen.getByRole('status')).toHaveTextContent('Checking your account…')
  expect(screen.queryByRole('button')).toBeNull()
  expect(screen.queryByRole('heading')).toBeNull()
})

// A session the Android account saved (one web sign-in, shared with the web home) names the
// server with a trailing slash; one the web app saved itself does not.
it.each([
  ['web', ETEBASE_SERVER_URL],
  ['Android', ETEBASE_SERVER_URL + '/'],
])('opens the saved copy after a cold offline restore without a Billing email or a network check (%s session)', async (_, serverUrl) => {
  const saved = { ...account, serverUrl }
  vi.mocked(core.restoreSession).mockResolvedValue(saved as never)
  useEtebaseStore.setState({ account: saved })
  const { sealed, network } = await reopenOffline()
  openProtectedHome()
  expect(await screen.findByRole('heading', { name: 'Calendar' })).toBeVisible()
  expect(useAuthStore.getState().user?.email).toBe('')
  act(() => {
    establishLogoutGeneration(null)
    useEtebaseStore.setState({ account: saved, accountFingerprint: 'fingerprint', isInitialized: true })
  })
  const restored = (await admitOfflineCopy())!
  expect(new TextDecoder().decode(await restored.open('record', sealed))).toBe('saved calendar')
  expect(await restored.disable()).toBe(true)
  expect(await secureGet('replica:' + ANDROID_REPLICA_ACCOUNT)).toBeNull()
  expect(network).not.toHaveBeenCalled()
})

it('opens the kept copy offline after the contact email changed', async () => {
  await act(async () => { start() })
  const first = (await admitOfflineCopy(true))!
  confirmAndroidAccount(owner, 'renamed@synthetic.invalid', owner)
  act(() => useAuthStore.setState({ user: { id: owner, email: 'renamed@synthetic.invalid', rememberDevice: true } as never }))
  expect((await admitOfflineCopy())?.generation).toBe(first.generation)
  cleanup()
  useEtebaseStore.getState().destroy()
  useAuthStore.setState(useAuthStore.getInitialState())
  setSessionScope(null)
  sessionStorage.clear()
  vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new TypeError('offline')))
  await useAuthStore.getState().restoreSession()
  openProtectedHome()
  expect(await screen.findByRole('heading', { name: 'Calendar' })).toBeVisible()
})

it.each(['row', 'email', 'expiry', 'key', 'proof'] as const)('keeps the home closed when offline proof fails for %s', async reason => {
  await reopenOffline()
  const generation = offlineGeneration()
  if (reason === 'row') binding = 'b'.repeat(64)
  if (reason === 'email') localStorage.setItem('silentsuite-android-account', 'other@synthetic.invalid')
  if (reason === 'expiry') localStorage.removeItem('silentsuite-hosted-validation-remembered')
  if (reason === 'key') await secureRemove(REPLICA_KEY)
  if (reason === 'proof') await secureRemove('replica:' + ANDROID_REPLICA_ACCOUNT)
  openProtectedHome()
  expect(await screen.findByText(/Your account could not be confirmed yet/)).toBeVisible()
  expect(screen.queryByRole('heading')).toBeNull()
  expect(offlineGeneration()).toBe(generation)
  expect(useAuthStore.getState().isAuthenticated).toBe(true)
})

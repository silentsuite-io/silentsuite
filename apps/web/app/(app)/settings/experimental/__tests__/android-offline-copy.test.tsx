import 'fake-indexeddb/auto'
import { act, cleanup, screen } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import * as core from '@silentsuite/core'
import { AndroidHomePolicy } from '@/app/components/android-home-policy'
import { establishLogoutGeneration } from '@/app/lib/account-epoch'
import { ANDROID_SETTINGS_BRIDGE } from '@/app/lib/android-settings-channel'
import { ETEBASE_SERVER_URL } from '@/app/lib/config'
import * as cache from '@/app/lib/data-cache'
import { admitOfflineCopy, canOfferOfflineCopy } from '@/app/lib/offline-admission'
import { offlineGeneration } from '@/app/lib/offline-generation'
import { OfflineResume } from '@/app/lib/offline-resume'
import { REPLICA_KEY, secureClear, secureGet, secureSet } from '@/app/lib/secure-storage'
import { setSessionScope } from '@/app/lib/session-scope'
import { useEtebaseStore } from '@/app/stores/use-etebase-store'
import { useAuthStore } from '@/app/stores/use-auth-store'
import { renderWithIntl } from '@/src/__tests__/render-with-intl'
import { OfflineCopySetting } from '../offline-copy-setting'

vi.hoisted(() => vi.stubEnv('NEXT_PUBLIC_ANDROID_BUNDLE', 'true'))

const identity = { id: 21, username: 'test@synthetic.invalid', loginVersion: 4 }
const account = { user: { username: identity.username }, serverUrl: ETEBASE_SERVER_URL, authToken: 'synthetic' }
const owner = 'test-owner'
let binding: string | undefined
const start = () => renderWithIntl(<AndroidHomePolicy><OfflineCopySetting /></AndroidHomePolicy>)

beforeEach(async () => {
  localStorage.clear()
  sessionStorage.clear()
  establishLogoutGeneration(null)
  await cache.ensureFingerprint('fingerprint')
  await secureSet('etebase_session', 'saved', { persist: true, owner, identity })
  localStorage.setItem('silentsuite-hosted-validation-remembered', JSON.stringify({ userId: owner, validatedAt: Date.now(), rememberDevice: true }))
  localStorage.setItem('silentsuite-android-account', identity.username)
  vi.spyOn(core, 'restoreSession').mockResolvedValue(account as never)
  vi.spyOn(core, 'getAccountFingerprint').mockReturnValue('fingerprint')
  useAuthStore.setState({ user: { id: owner, email: identity.username, rememberDevice: true } as never, isAuthenticated: true })
  useEtebaseStore.setState({ account, accountFingerprint: 'fingerprint', isInitialized: true, offlineCopy: null })
  binding = 'a'.repeat(64)
  const port = Object.assign(new EventTarget(), {
    postMessage(raw: string) {
      const { id, operation } = JSON.parse(raw)
      expect(operation).toBe('readPresentation')
      const result = { calendar: true, tasks: false, contacts: false, notesEditor: 'native', offlineBinding: binding }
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

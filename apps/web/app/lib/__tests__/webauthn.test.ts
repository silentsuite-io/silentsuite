import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { SECURITY_KEYS, securityKeysEnabled, supportsSecurityKeys } from '../webauthn'

const platform = vi.hoisted(() => ({ isAndroidBundle: false, isDesktopBundle: false, isIOSStore: false }))
vi.mock('../android-bundle', () => platform)
vi.mock('../desktop-bundle', () => platform)
vi.mock('../ios-store', () => platform)

beforeEach(() => {
  vi.stubGlobal('PublicKeyCredential', class {})
  vi.stubGlobal('isSecureContext', true)
  vi.stubGlobal('navigator', { credentials: { create: vi.fn(), get: vi.fn() } })
  localStorage.setItem(SECURITY_KEYS, 'on')
  expect(securityKeysEnabled()).toBe(true)
})
afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  localStorage.clear()
  platform.isAndroidBundle = platform.isDesktopBundle = platform.isIOSStore = false
})

it.each(['isAndroidBundle', 'isDesktopBundle', 'isIOSStore'] as const)('excludes %s', shell => {
  platform[shell] = true
  expect(supportsSecurityKeys()).toBe(false)
})

it('excludes preview hosts, embedded pages, insecure contexts and missing support', () => {
  vi.stubGlobal('location', { hostname: 'previewapp.silentsuite.io' })
  expect(supportsSecurityKeys()).toBe(false)
  vi.stubGlobal('location', { hostname: 'app.silentsuite.io' })
  expect(supportsSecurityKeys()).toBe(true)
  vi.stubGlobal('isSecureContext', false)
  expect(supportsSecurityKeys()).toBe(false)
  vi.stubGlobal('isSecureContext', true)
  vi.stubGlobal('PublicKeyCredential', undefined)
  expect(supportsSecurityKeys()).toBe(false)
  vi.stubGlobal('PublicKeyCredential', class {})
  vi.stubGlobal('window', { top: {}, isSecureContext: true })
  expect(supportsSecurityKeys()).toBe(false)
})

it('ignores a stale authenticator opt-in and fails closed on blocked storage', () => {
  localStorage.setItem('silentsuite-experimental-2fa-v1', 'on')
  localStorage.removeItem(SECURITY_KEYS)
  expect(securityKeysEnabled()).toBe(false)
  vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => { throw new Error() })
  expect(securityKeysEnabled()).toBe(false)
})

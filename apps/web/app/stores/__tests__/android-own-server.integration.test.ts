import 'fake-indexeddb/auto'
import { readFileSync } from 'node:fs'
import { webcrypto } from 'node:crypto'
import { resolve } from 'node:path'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { installOwnServer, ownServerNative } from '@/app/lib/__tests__/own-server-native'

vi.hoisted(() => vi.stubEnv('NEXT_PUBLIC_ANDROID_BUNDLE', 'true'))

// Synthetic accounts, shared with the Android tests.
const accounts = JSON.parse(readFileSync(resolve(import.meta.dirname, '../../../../../android/app/src/androidTest/assets/web-session.json'), 'utf8'))
const server = 'https://sync.example.invalid:8443/work/one/'
const pageToken = '0'.repeat(40)
// libsodium loads its own code from a data: address, which such a page may still do.
const network = vi.fn(async (address: unknown) => { throw new TypeError('blocked') })
const xhr = vi.fn()

/** An account's own copy as Android hands it over: on the user's server and without a usable token. */
async function copyOf(name: 'first' | 'second', address = server) {
  const core = await import('@silentsuite/core')
  const account = await core.restoreSession(address, accounts[name].saved)
  account.serverUrl = address
  account.authToken = pageToken
  return core.saveSession(account)
}
const boundTo = (name: 'first' | 'second', more = {}) => ({ server, username: name + '@example.invalid', pubkey: accounts[name].pubkey, ...more })

/** Starts the page again, with the storage it had. */
async function open(options: Parameters<typeof ownServerNative>[0]) {
  const native = ownServerNative(options)
  installOwnServer(native)
  vi.resetModules()
  const { useAuthStore } = await import('../use-auth-store')
  const { useEtebaseStore } = await import('../use-etebase-store')
  const setup = await import('@/app/lib/android-setup')
  const storage = await import('@/app/lib/secure-storage')
  const { androidBoundAccount, checkAndroidSession } = await import('@/app/lib/android-bundle')
  await useAuthStore.getState().restoreSession()
  const check = () => checkAndroidSession(useAuthStore.getState().user?.email, androidBoundAccount())
  const stored = () => storage.secureGet('etebase_session', { storedOnly: true })
  return { native, auth: useAuthStore, etebase: useEtebaseStore, setup, check, stored }
}

async function adopted() {
  const seed = await copyOf('first')
  const page = await open({ bound: boundTo('first'), seed })
  expect(page.auth.getState()).toMatchObject({ user: null, isAuthenticated: false, isLoading: false, error: null })
  const session = await page.setup.adoptAndroidSession()
  expect(session).toMatchObject({ savedSession: seed, serverUrl: server })
  await page.auth.getState().login('first@example.invalid', '', session!.serverUrl, true, session!)
  return { ...page, seed }
}

beforeAll(() => { vi.stubGlobal('crypto', webcrypto) })
beforeEach(async () => {
  vi.stubGlobal('crypto', webcrypto)
  vi.stubGlobal('BroadcastChannel', undefined)
  vi.stubGlobal('fetch', network)
  vi.stubGlobal('XMLHttpRequest', class { constructor() { xhr(); throw new Error('blocked') } })
  installOwnServer(null)
  localStorage.clear()
  sessionStorage.clear()
  vi.resetModules()
  await (await import('@/app/lib/secure-storage')).secureClear()
  network.mockClear()
  xhr.mockClear()
})
afterEach(() => {
  installOwnServer(null)
  expect(network.mock.calls.map(([address]) => String(address)).filter((address) => !address.startsWith('data:'))).toEqual([])
  expect(xhr).not.toHaveBeenCalled()
  vi.unstubAllGlobals()
})

describe('an account on the user\'s own server in the Android web home', () => {
  it('opens without a second sign-in, and again after a restart with the server out of reach', async () => {
    const first = await adopted()
    expect(first.auth.getState()).toMatchObject({ isAuthenticated: true, subscriptionStatus: 'active', user: { id: 'self-hosted', email: 'first@example.invalid' } })
    expect(first.check()).toBe('allowed')
    expect(await first.stored()).toBe(first.seed)
    expect(first.native.calls).toEqual([])

    const again = await open({ bound: boundTo('first'), answer: () => 'network' })
    expect(again.check()).toBe('allowed')
    expect(again.native.calls).toEqual([])
  })

  it('sends the SDK\'s calls through Android, below the server\'s own path', async () => {
    await adopted()
    const page = await open({ bound: boundTo('first'), answer: () => ({ status: 404 }) })
    const core = await import('@silentsuite/core')
    const account = await core.restoreSession(server, (await page.stored())!)
    const read = () => account.getCollectionManager().fetch(accounts.first.collectionUid)
    await expect(read()).rejects.toMatchObject({ name: 'NotFoundError' })
    expect(page.native.calls).toMatchObject([{ method: 'GET', path: `collection/${accounts.first.collectionUid}/`, query: '', accept: 'application/msgpack' }])
    // A refused session looks like a server out of reach, so nothing signs out or clears.
    page.native.options.answer = () => 'unauthorized'
    await expect(read()).rejects.toMatchObject({ name: 'NetworkError' })
    expect(core.sessionRefreshToken(account)).toBeFalsy()
  })

  it.each([
    ['another user', { username: 'second@example.invalid' }],
    ['another spelling', { username: 'First@example.invalid' }],
    ['another key', { pubkey: accounts.second.pubkey }],
    ['another server', { server: 'https://sync.example.invalid:8443/work/' }],
  ])('hides but keeps everything when Android names %s', async (_, more) => {
    const { seed } = await adopted()
    const page = await open({ bound: boundTo('first', more) })
    expect(page.auth.getState()).toMatchObject({ isAuthenticated: true, user: { email: '' } })
    expect(page.check()).toBe('unknown')
    await page.auth.getState().invalidateAndroidSession()
    expect(await page.stored()).toBe(seed)
    await expect(page.setup.adoptAndroidSession()).resolves.toBeNull()
    expect(await page.stored()).toBe(seed)
    expect(page.native.calls).toEqual([])
  })

  it('stays hidden while Android does not vouch, and opens on the next try', async () => {
    const { seed } = await adopted()
    const page = await open({ bound: null })
    expect(page.check()).toBe('unknown')
    expect(await page.stored()).toBe(seed)
    page.native.options.bound = boundTo('first')
    await page.auth.getState().restoreSession()
    expect(page.check()).toBe('allowed')
  })

  it('offers to try again when there is neither a session nor an answer', async () => {
    const page = await open({ bound: null, seed: await copyOf('first') })
    expect(page.auth.getState()).toMatchObject({ user: null, isAuthenticated: false, isLoading: false })
    expect(page.auth.getState().error).toBeTruthy()
    await expect(page.setup.adoptAndroidSession()).resolves.toBeNull()
  })

  it('takes no copy of another account or server', async () => {
    for (const seed of [await copyOf('second'), await copyOf('first', 'https://other.example.invalid/'), 'damaged']) {
      const page = await open({ bound: boundTo('first'), seed })
      await expect(page.setup.adoptAndroidSession()).resolves.toBeNull()
      expect(await page.stored()).toBeFalsy()
    }
  })

  it('never renews and never ends the session at the server', async () => {
    const page = await adopted()
    const { renewSyncSession, adoptStoredSession } = await import('@/app/lib/session-renewal')
    const core = await import('@silentsuite/core')
    const account = await core.restoreSession(server, page.seed)
    await expect(renewSyncSession(account, pageToken)).resolves.toBeNull()
    const other = await core.restoreSession(server, page.seed)
    other.authToken = '1'.repeat(40)
    await expect(adoptStoredSession(account, other)).resolves.toBe(false)
    const { endSessionAfterSyncRefusal } = await import('../use-auth-store')
    expect(endSessionAfterSyncRefusal()).toBe(false)
    const { reviewDeviceSignOut } = await import('@/app/lib/android-device-sign-out')
    await expect(reviewDeviceSignOut()).resolves.toBe('failed')
    expect(await page.stored()).toBe(page.seed)
    await page.auth.getState().logout()
    expect(page.native.calls).toEqual([])
  })
})

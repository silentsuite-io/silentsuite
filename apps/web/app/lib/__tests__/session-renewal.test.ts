import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// A fake saved session: JSON of what the SDK save() would hold. Synthetic values only.
interface Fake { serverUrl: string; authToken: string | null; refreshToken: string | null; fp: string }
const save = (a: Fake) => JSON.stringify({ serverUrl: a.serverUrl, authToken: a.authToken, refreshToken: a.refreshToken, fp: a.fp })

const store = vi.hoisted(() => ({ saved: null as string | null, writes: 0, afterRestore: vi.fn(), afterWrite: vi.fn() }))
const refreshSession = vi.hoisted(() => vi.fn())

vi.mock('@silentsuite/core', () => ({
  getAccountFingerprint: (a: Fake) => a.fp,
  restoreSession: async (_s: string, saved: string) => { store.afterRestore(); return JSON.parse(saved) },
  saveSession: async (a: Fake) => save(a),
  sessionRefreshToken: (a: Fake) => a.refreshToken || null,
  refreshSession,
  setSessionRenewer: vi.fn(),
}))
vi.mock('@/app/lib/secure-storage', () => ({
  secureGet: async () => store.saved,
  replaceSessionIfEqual: async (expected: string, next: string, current: () => boolean) => {
    await Promise.resolve()
    if (!current() || store.saved !== expected) return false
    store.saved = next
    store.writes += 1
    store.afterWrite()
    return true
  },
}))
vi.mock('@/app/lib/session-scope', () => ({ getSessionScope: () => 'device', getDeviceOwner: () => 'owner-1' }))
vi.mock('@/app/lib/desktop-bundle', () => ({ isDesktopBundle: false }))

import { beginPendingSignOut, bumpAccountEpoch, establishLogoutGeneration, readLogoutGeneration, writeLogoutGeneration } from '@/app/lib/account-epoch'
import { adoptStoredSession, bindSessionAccount, disableSessionRenewal, fetchWithSessionRenewal, installSessionRenewal, onSessionRotated, renewSavedSession, renewSyncSession, sessionRotationCount } from '../session-renewal'

const server = 'https://sync.example.invalid'
const account = (token = 'old-token', grant: string | null = 'g'.repeat(43), fp = 'fp-1'): Fake => ({ serverUrl: server, authToken: token, refreshToken: grant, fp })

/** Exclusive Web Locks per name, in request order. */
function installLocks() {
  const tails = new Map<string, Promise<unknown>>()
  vi.stubGlobal('navigator', {
    ...globalThis.navigator,
    locks: {
      request: (name: string, options: unknown, run: () => Promise<unknown>) => {
        const result = (tails.get(name) ?? Promise.resolve()).then(run, run)
        tails.set(name, result.catch(() => undefined))
        return result
      },
    },
  })
}

let fetchMock: ReturnType<typeof vi.fn>
let live: Fake | null
beforeEach(() => {
  localStorage.clear()
  establishLogoutGeneration(readLogoutGeneration())
  store.saved = save(account())
  store.writes = 0
  refreshSession.mockReset()
  installLocks()
  fetchMock = vi.fn(async () => new Response(null, { status: 204 }))
  vi.stubGlobal('fetch', fetchMock)
  live = null
  installSessionRenewal(() => live as never)
})
afterEach(() => vi.unstubAllGlobals())

const renew = (a: Fake, token = 'old-token') => renewSyncSession(a as never, token)

/** This tab signs out and the same account signs in again, with a new session. */
function signOutAndBackIn() {
  bumpAccountEpoch()
  establishLogoutGeneration(writeLogoutGeneration())
  bumpAccountEpoch()
  store.saved = save(account('next-sign-in', 'h'.repeat(43)))
}

describe('binding to the sign-in', () => {
  it('keeps the 401 of a request refused after sign-out and a new sign-in of the same account', async () => {
    const mine = account()
    bindSessionAccount(mine as never)
    signOutAndBackIn()
    await expect(renew(mine)).resolves.toBeNull()
    expect(mine.authToken).toBe('old-token')
    expect(refreshSession).not.toHaveBeenCalled()
  })

  it('still adopts a rotation by another holder within the same sign-in', async () => {
    const mine = account()
    bindSessionAccount(mine as never)
    store.saved = save(account('renewed-elsewhere', 'h'.repeat(43)))
    await expect(renew(mine)).resolves.toBe('renewed-elsewhere')
  })

  it.each(['restore', 'write'])('stops a retry when sign-in changes during %s', async phase => {
    const mine = account()
    if (phase === 'restore') {
      store.saved = save(account('rotated'))
      store.afterRestore.mockImplementationOnce(signOutAndBackIn)
    } else {
      refreshSession.mockResolvedValue({ token: 'new-token', refreshToken: 'h'.repeat(43) })
      store.afterWrite.mockImplementationOnce(signOutAndBackIn)
    }
    const send = vi.fn(async () => new Response(null, { status: 401 }))
    await fetchWithSessionRenewal(mine as never, send)
    expect(send).toHaveBeenCalledTimes(1)
    expect(mine.authToken).toBe('old-token')
    expect(JSON.parse(store.saved!).authToken).toBe('next-sign-in')
  })

  it('does not re-send a direct request whose 401 arrives after sign-out and a new sign-in', async () => {
    let answer!: (response: Response) => void
    const send = vi.fn((token: string) => token === 'old-token'
      ? new Promise<Response>((resolve) => { answer = resolve })
      : Promise.resolve(new Response(null, { status: 200 })))
    const pending = fetchWithSessionRenewal(account() as never, send)
    await vi.waitFor(() => expect(answer).toBeDefined())
    signOutAndBackIn()
    answer(new Response(null, { status: 401 }))
    expect((await pending).status).toBe(401)
    expect(send).toHaveBeenCalledTimes(1)
  })
})

describe('renewSyncSession', () => {
  it('refreshes with the stored grant, commits the new pair and updates the calling and live account', async () => {
    const mine = account()
    live = account()
    refreshSession.mockResolvedValue({ token: 'new-token', refreshToken: 'h'.repeat(43) })
    await expect(renew(mine)).resolves.toBe('new-token')
    expect(refreshSession).toHaveBeenCalledWith(server, 'g'.repeat(43), expect.anything())
    expect(JSON.parse(store.saved!)).toMatchObject({ authToken: 'new-token', refreshToken: 'h'.repeat(43) })
    expect(mine).toMatchObject({ authToken: 'new-token', refreshToken: 'h'.repeat(43) })
    expect(live).toMatchObject({ authToken: 'new-token', refreshToken: 'h'.repeat(43) })
  })

  it('does nothing without Web Locks (WKWebView, Electron, Android WebView builds lacking them)', async () => {
    vi.stubGlobal('navigator', { ...globalThis.navigator, locks: undefined })
    await expect(renew(account())).resolves.toBeNull()
    expect(refreshSession).not.toHaveBeenCalled()
  })

  it('adopts a token another tab already renewed, without a network call', async () => {
    store.saved = save(account('renewed-elsewhere', 'h'.repeat(43)))
    const mine = account()
    await expect(renew(mine)).resolves.toBe('renewed-elsewhere')
    expect(refreshSession).not.toHaveBeenCalled()
    expect(mine.authToken).toBe('renewed-elsewhere')
  })

  it('never adopts or refreshes another account or server', async () => {
    store.saved = save(account('other-token', 'h'.repeat(43), 'fp-2'))
    await expect(renew(account())).resolves.toBeNull()
    store.saved = save({ ...account(), serverUrl: 'https://other.example.invalid' })
    await expect(renew(account())).resolves.toBeNull()
    expect(refreshSession).not.toHaveBeenCalled()
  })

  it('stops without a network call when signed out or a sign-out is pending', async () => {
    store.saved = null
    await expect(renew(account())).resolves.toBeNull()
    store.saved = save(account())
    beginPendingSignOut()
    await expect(renew(account())).resolves.toBeNull()
    expect(refreshSession).not.toHaveBeenCalled()
  })

  it('never sends a grant over plain http to another host; loopback http and https renew', async () => {
    const remote = { ...account(), serverUrl: 'http://sync.example.invalid' }
    store.saved = save(remote)
    await expect(renew(remote)).resolves.toBeNull()
    expect(refreshSession).not.toHaveBeenCalled()
    expect(JSON.parse(store.saved!)).toMatchObject({ refreshToken: 'g'.repeat(43) })

    refreshSession.mockResolvedValue({ token: 'new-token', refreshToken: 'h'.repeat(43) })
    const loopback = { ...account(), serverUrl: 'http://localhost:3735' }
    store.saved = save(loopback)
    await expect(renew(loopback)).resolves.toBe('new-token')
    expect(refreshSession).toHaveBeenCalledWith('http://localhost:3735', 'g'.repeat(43), expect.anything())
  })

  it('keeps the old grant-less session on manual sign-in', async () => {
    store.saved = save(account('old-token', null))
    await expect(renew(account('old-token', null))).resolves.toBeNull()
    expect(refreshSession).not.toHaveBeenCalled()
  })

  it('drops a refused grant by compare-and-swap and keeps the 401', async () => {
    refreshSession.mockResolvedValue(null)
    await expect(renew(account())).resolves.toBeNull()
    expect(JSON.parse(store.saved!)).toMatchObject({ authToken: 'old-token', refreshToken: null })
  })

  it('reports a transient failure and keeps the grant', async () => {
    refreshSession.mockRejectedValue(Object.assign(new Error('Session renewal request failed'), { name: 'NetworkError' }))
    await expect(renew(account())).rejects.toMatchObject({ name: 'NetworkError' })
    expect(JSON.parse(store.saved!).refreshToken).toBe('g'.repeat(43))
    expect(store.writes).toBe(0)
  })

  it('discards a delayed success after a sign-in replaced the session, and ends the unused session', async () => {
    let answer!: (v: unknown) => void
    refreshSession.mockReturnValue(new Promise((r) => { answer = r }))
    const pending = renew(account())
    await vi.waitFor(() => expect(refreshSession).toHaveBeenCalled())
    const signIn = save(account('signed-in-token', 'i'.repeat(43)))
    store.saved = signIn
    answer({ token: 'new-token', refreshToken: 'h'.repeat(43) })
    await expect(pending).resolves.toBeNull()
    expect(store.saved).toBe(signIn)
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit]
    expect(url).toBe(server + '/api/v1/authentication/logout/')
    expect((init.headers as Record<string, string>).Authorization).toBe('Token new-token')
  })

  it('discards a delayed success when a sign-out starts meanwhile', async () => {
    let answer!: (v: unknown) => void
    refreshSession.mockReturnValue(new Promise((r) => { answer = r }))
    const before = store.saved
    const pending = renew(account())
    await vi.waitFor(() => expect(refreshSession).toHaveBeenCalled())
    beginPendingSignOut()
    answer({ token: 'new-token', refreshToken: 'h'.repeat(43) })
    await expect(pending).resolves.toBeNull()
    expect(store.saved).toBe(before)
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('leaves a newer sign-in alone when a delayed refresh is refused', async () => {
    let answer!: (v: unknown) => void
    refreshSession.mockReturnValue(new Promise((r) => { answer = r }))
    const pending = renew(account())
    await vi.waitFor(() => expect(refreshSession).toHaveBeenCalled())
    const signIn = save(account('signed-in-token', 'i'.repeat(43)))
    store.saved = signIn
    answer(null)
    await expect(pending).resolves.toBeNull()
    expect(store.saved).toBe(signIn)
  })

  it('renews once for concurrent refusals of the same token; the second adopts', async () => {
    refreshSession.mockResolvedValue({ token: 'new-token', refreshToken: 'h'.repeat(43) })
    const [a, b] = await Promise.all([renew(account()), renew(account())])
    expect([a, b]).toEqual(['new-token', 'new-token'])
    expect(refreshSession).toHaveBeenCalledTimes(1)
  })
})

describe('adoptStoredSession (purpose-key checks in a second tab)', () => {
  it('adopts the stored renewed token of the same account, and refuses another account', async () => {
    const stored = account('renewed-elsewhere', 'h'.repeat(43))
    store.saved = save(stored)
    const stale = account()
    await expect(adoptStoredSession(stale as never, stored as never)).resolves.toBe(true)
    expect(stale.authToken).toBe('renewed-elsewhere')
    const foreign = account('x', 'h'.repeat(43), 'fp-2')
    store.saved = save(foreign)
    await expect(adoptStoredSession(account() as never, foreign as never)).resolves.toBe(false)
  })
})

describe('fetchWithSessionRenewal', () => {
  it('re-sends a direct request once with the renewed token after a 401', async () => {
    refreshSession.mockResolvedValue({ token: 'new-token', refreshToken: 'h'.repeat(43) })
    const send = vi.fn(async (token: string) => new Response(null, { status: token === 'new-token' ? 200 : 401 }))
    expect((await fetchWithSessionRenewal(account() as never, send)).status).toBe(200)
    expect(send.mock.calls.map(([t]) => t)).toEqual(['old-token', 'new-token'])
  })

  it('never renews a 403 and returns a second 401 as is', async () => {
    const forbidden = vi.fn(async () => new Response(null, { status: 403 }))
    expect((await fetchWithSessionRenewal(account() as never, forbidden)).status).toBe(403)
    expect(refreshSession).not.toHaveBeenCalled()
    refreshSession.mockResolvedValue({ token: 'new-token', refreshToken: 'h'.repeat(43) })
    const refused = vi.fn(async () => new Response(null, { status: 401 }))
    expect((await fetchWithSessionRenewal(account() as never, refused)).status).toBe(401)
    expect(refused).toHaveBeenCalledTimes(2)
    expect(refreshSession).toHaveBeenCalledTimes(1)
  })
})

describe('rotation events (desktop principal, live calendar hints)', () => {
  it('announces a committed renewal with the new saved session, and an adopted one', async () => {
    const seen: unknown[] = []
    const stop = onSessionRotated((r) => seen.push(r))
    const before = sessionRotationCount()
    refreshSession.mockResolvedValue({ token: 'new-token', refreshToken: 'h'.repeat(43) })
    await renew(account())
    expect(seen).toEqual([{ serverUrl: server, fingerprint: 'fp-1', from: 'old-token', token: 'new-token', saved: store.saved }])
    await renew(account())
    expect(sessionRotationCount()).toBe(before + 2)
    stop()
  })

  it('renews a desktop saved session from its stored place', async () => {
    refreshSession.mockResolvedValue({ token: 'new-token', refreshToken: 'h'.repeat(43) })
    const result = await renewSavedSession(save(account()), 'old-token', 'device')
    expect(result).toEqual({ token: 'new-token', saved: store.saved })
    await expect(renewSavedSession(save(account()), 'other-token', 'device')).resolves.toBeNull()
  })
})

// Last in this file: the switch is permanent for the page, as in the one-run refresh document.
describe('disableSessionRenewal (Android Background refresh document)', () => {
  it('keeps every 401: no refresh, no adoption, no sign-in storage write', async () => {
    disableSessionRenewal()
    const mine = account()
    refreshSession.mockResolvedValue({ token: 'new-token', refreshToken: 'h'.repeat(43) })
    const before = store.saved
    await expect(renew(mine)).resolves.toBeNull()
    store.saved = save(account('renewed-elsewhere', 'h'.repeat(43)))
    await expect(renew(mine)).resolves.toBeNull()
    await expect(adoptStoredSession(mine as never, account('renewed-elsewhere') as never)).resolves.toBe(false)
    const send = vi.fn(async () => new Response(null, { status: 401 }))
    expect((await fetchWithSessionRenewal(mine as never, send)).status).toBe(401)
    expect(send).toHaveBeenCalledTimes(1)
    expect(refreshSession).not.toHaveBeenCalled()
    expect(store.writes).toBe(0)
    expect(mine.authToken).toBe('old-token')
    expect(before).not.toBeNull()
  })
})

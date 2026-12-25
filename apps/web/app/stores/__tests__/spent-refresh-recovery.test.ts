// A refresh whose answer was lost leaves a spent cookie. A remembered device then gets a new
// Billing session once per page load from the Etebase session it still holds. Real auth store and
// real secure-storage on fake-indexeddb; Billing and the link proof are stubbed. All data is synthetic.
import 'fake-indexeddb/auto'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('@/app/lib/self-hosted', () => ({
  isSelfHosted: false,
  isCustomServer: (serverUrl?: string) => Boolean(serverUrl && serverUrl !== 'https://server.silentsuite.io'),
}))
vi.mock('@/app/stores/use-toast-store', () => ({ showErrorToast: vi.fn(), clearToasts: vi.fn() }))
const issueBillingLinkProof = vi.hoisted(() => vi.fn<(session: string, serverUrl?: string, signal?: AbortSignal) => Promise<string>>())
vi.mock('@/app/lib/etebase-auth', () => ({ etebaseLogIn: vi.fn(), etebaseSignUp: vi.fn(), issueBillingLinkProof }))

// A cold account loads every account store.
vi.setConfig({ testTimeout: 20_000 })

const KEY = 'etebase_session'
const SESSION = 'SYNTHETIC-SESSION-REMEMBERED'
const PROOF = 'synthetic-link-proof-value-with-at-least-43-characters'
const REMEMBERED_MARKER = 'silentsuite-hosted-validation-remembered'
const SESSION_MARKER = 'silentsuite-hosted-validation-session'
const account = { id: 'synthetic-user-A', email: 'a@synthetic.invalid', planId: 'pro', isAdmin: false }

type Exchange = (init: RequestInit) => Promise<Response>
let exchange: Exchange
let refresh: () => Promise<Response>
let requests: string[] = []
let lockHeld = false
let exchangedUnderLock = false

const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', ...headers } })
const unconfirmed = async () =>
  json({ type: 'https://api.silentsuite.io/errors/refresh-unconfirmed', status: 503 }, 503, { 'Retry-After': '0' })
const confirmed: Exchange = async () => json({ ...account, emailVerified: true, etebasePrincipal: null, rememberDevice: true })
const sent = (request: string) => requests.filter(r => r === request).length

const realFetch = globalThis.fetch

let auth: typeof import('../use-auth-store')
let storage: typeof import('@/app/lib/secure-storage')
let scope: typeof import('@/app/lib/session-scope')

/** A page load: module state starts over, browser storage stays. */
async function loadPage() {
  vi.resetModules()
  auth = await import('../use-auth-store')
  storage = await import('@/app/lib/secure-storage')
  scope = await import('@/app/lib/session-scope')
}
const state = () => auth.useAuthStore.getState()

async function remember(owner = account.id) {
  await storage.secureSet(KEY, SESSION, { persist: true, owner })
  scope.setSessionScope(null)
  localStorage.setItem(REMEMBERED_MARKER, JSON.stringify({ userId: account.id, rememberDevice: true, validatedAt: Date.now() }))
}

const bytes = (area: Storage) => JSON.stringify(Object.keys(area).sort().map(key => [key, area.getItem(key)]))
const material = async () => ({
  local: bytes(localStorage), session: bytes(sessionStorage), scope: scope.getSessionScope(),
  stored: await storage.secureGet(KEY, { storedOnly: true }), owner: await storage.secureGet(storage.SESSION_OWNER_KEY),
})

beforeEach(async () => {
  localStorage.clear()
  localStorage.setItem('silentsuite-storage-migrated', '1') // set by any first restore
  sessionStorage.clear()
  requests = []
  lockHeld = exchangedUnderLock = false
  refresh = unconfirmed
  exchange = confirmed
  issueBillingLinkProof.mockReset().mockResolvedValue(PROOF)
  vi.stubGlobal('BroadcastChannel', undefined)
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const url = String(input instanceof Request ? input.url : input)
    if (!url.includes('/auth/') && !url.endsWith('/subscription')) return realFetch(input, init)
    const request = `${init.method ?? 'GET'} ${new URL(url).pathname}`
    requests.push(request)
    if (request === 'POST /auth/refresh') return refresh()
    if (request === 'POST /auth/token-exchange') { exchangedUnderLock = lockHeld; return exchange(init) }
    if (request === 'GET /subscription') return json({ status: 'active' })
    return new Response(null, { status: 204 })
  })
  Object.defineProperty(navigator, 'locks', { configurable: true, value: {
    request: async (name: string, _options: unknown, work: () => Promise<unknown>) => {
      expect(name).toBe('silentsuite-hosted-session')
      expect(lockHeld).toBe(false)
      lockHeld = true
      try { return await work() } finally { lockHeld = false }
    },
  } })
  await loadPage()
  await storage.secureClear()
})

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  Reflect.deleteProperty(navigator, 'locks')
})

describe('restore with a spent refresh cookie', () => {
  it('gets a new Billing session once from the remembered Etebase session', async () => {
    await remember()
    let body: unknown
    exchange = async init => { body = JSON.parse(String(init.body)); return confirmed(init) }
    await state().restoreSession()

    expect(state()).toMatchObject({ isAuthenticated: true, isLoading: false, error: null, user: { id: account.id, email: account.email, rememberDevice: true } })
    expect(requests.slice(0, 4)).toEqual([...Array(3).fill('POST /auth/refresh'), 'POST /auth/token-exchange'])
    expect(sent('POST /auth/token-exchange')).toBe(1)
    expect(issueBillingLinkProof).toHaveBeenCalledExactlyOnceWith(SESSION, undefined, expect.any(AbortSignal))
    expect(body).toEqual({ etebaseLinkProof: PROOF, rememberDevice: true })
    expect(exchangedUnderLock).toBe(true)
    expect(scope.getSessionScope()).toBe('device')
    expect(await storage.secureGet(KEY)).toBe(SESSION)
  })

  it.each<[string, () => Promise<void>]>([
    ['the stored session belongs to another account', () => remember('synthetic-user-B')],
    ['there is no stored session', async () => { await remember(); await storage.secureRemove(KEY) }],
    ['there is no saved marker', async () => { await remember(); localStorage.removeItem(REMEMBERED_MARKER) }],
    ['this tab is not remembered', async () => {
      await remember()
      sessionStorage.setItem(SESSION_MARKER, JSON.stringify({ userId: account.id, rememberDevice: false, validatedAt: Date.now() }))
    }],
  ])('asks for no session when %s', async (_case, prepare) => {
    await prepare()
    const before = await material()
    await state().restoreSession()

    expect(requests).toEqual(Array(3).fill('POST /auth/refresh'))
    expect(issueBillingLinkProof).not.toHaveBeenCalled()
    expect(state()).toMatchObject({ user: null, isAuthenticated: false, isLoading: false, error: auth.AUTH_REFRESH_RETRY_MESSAGE })
    expect(await material()).toEqual(before)
  })

  it.each<[string, Exchange]>([
    ['another account', async () => json({ ...account, id: 'synthetic-user-B', rememberDevice: true })],
    ['a session that is not remembered', async () => json({ ...account, rememberDevice: false })],
    ['401', async () => json({ status: 401 }, 401)],
    ['429', async () => json({ status: 429 }, 429)],
    ['502', async () => json({ status: 502 }, 502)],
    ['a dropped connection', async () => { throw new TypeError('synthetic Failed to fetch') }],
  ])('keeps everything and shows Retry when the exchange answers with %s, and Retry does not exchange again', async (_case, answer) => {
    await remember()
    const before = await material()
    exchange = answer
    for (let restore = 1; restore <= 2; restore += 1) {
      await state().restoreSession()
      expect(sent('POST /auth/refresh')).toBe(3 * restore)
      expect(sent('POST /auth/token-exchange')).toBe(1)
      expect(requests).toHaveLength(3 * restore + 1)
      expect(state()).toMatchObject({ user: null, isAuthenticated: false, isLoading: false, error: auth.AUTH_REFRESH_RETRY_MESSAGE })
      expect(await material()).toEqual(before)
    }

    // The next page load may try again.
    await loadPage()
    exchange = confirmed
    await state().restoreSession()
    expect(sent('POST /auth/token-exchange')).toBe(2)
    expect(state().user?.id).toBe(account.id)
  })

  it('keeps everything when the Etebase session no longer gets a proof', async () => {
    await remember()
    const before = await material()
    issueBillingLinkProof.mockRejectedValue(new Error('synthetic refusal'))
    await state().restoreSession()

    expect(requests).toEqual(Array(3).fill('POST /auth/refresh'))
    expect(state()).toMatchObject({ user: null, isLoading: false, error: auth.AUTH_REFRESH_RETRY_MESSAGE })
    expect(await material()).toEqual(before)
  })

  it.each(['proof', 'exchange'] as const)('stops waiting after 15 seconds when the %s is never answered', async hung => {
    await remember()
    const before = await material()
    const never = (signal?: AbortSignal | null) => new Promise<never>((_resolve, reject) => {
      signal?.addEventListener('abort', () => reject(signal.reason), { once: true })
    })
    let waiting = false
    if (hung === 'proof') issueBillingLinkProof.mockImplementation((_session, _url, signal) => { waiting = true; return never(signal) })
    else exchange = init => { waiting = true; return never(init.signal) }
    // Only the 15-second limit is faked; storage and stream tasks run for real.
    const timer = globalThis.setTimeout
    let expire: (() => void) | undefined
    vi.spyOn(globalThis, 'setTimeout').mockImplementation(((work: () => void, ms?: number, ...args: unknown[]) => {
      if (ms === 15_000) expire = work
      return timer(work, ms, ...args as [])
    }) as typeof setTimeout)
    const restore = state().restoreSession()
    await vi.waitFor(() => expect(waiting).toBe(true), { timeout: 5_000 })
    expect(state().isLoading).toBe(true)
    expire?.()
    await restore

    expect(lockHeld).toBe(false)
    expect(state()).toMatchObject({ user: null, isLoading: false, error: auth.AUTH_REFRESH_RETRY_MESSAGE })
    expect(await material()).toEqual(before)
  })

  it('a Log out during the exchange stays signed out', async () => {
    await remember()
    auth.useAuthStore.setState({ user: { ...account, rememberDevice: true }, isAuthenticated: true })
    let answer!: (response: Response) => void
    exchange = () => new Promise(resolve => { answer = resolve })
    const restore = state().restoreSession()
    await vi.waitFor(() => expect(sent('POST /auth/token-exchange')).toBe(1), { timeout: 5_000 })

    await state().logout()
    const after = await material()
    answer(await confirmed({}))
    await restore

    expect(state()).toMatchObject({ user: null, isAuthenticated: false })
    expect(state().error).toBeNull()
    expect(after.stored).toBeNull()
    expect(await material()).toEqual(after)
    expect(localStorage.getItem(REMEMBERED_MARKER)).toBeNull()
  })
})

describe('retry while Billing is unavailable', () => {
  /** The first refresh of the page load fails as a dropped connection does. */
  async function openWithoutBilling() {
    await remember()
    refresh = async () => { throw new TypeError('synthetic Failed to fetch') }
    await state().restoreSession()
    expect(state()).toMatchObject({ isAuthenticated: true, subscriptionStatus: 'billing_unavailable' })
    refresh = unconfirmed
    requests = []
  }

  it('recovers the spent cookie without another page load', async () => {
    await openWithoutBilling()
    expect(await state().retryBillingConnection()).toBe(true)

    expect(requests.slice(0, 3)).toEqual(['POST /auth/refresh', 'POST /auth/token-exchange', 'GET /subscription'])
    expect(state()).toMatchObject({ isAuthenticated: true, subscriptionStatus: 'active', user: { id: account.id, email: account.email } })
  })

  it('stays signed in and exchanges only once when recovery fails', async () => {
    await openWithoutBilling()
    exchange = async () => json({ status: 429 }, 429)
    const before = { user: state().user, material: await material() }
    expect(await state().retryBillingConnection()).toBe(false)
    expect(await state().retryBillingConnection()).toBe(false)

    expect(requests).toEqual(['POST /auth/refresh', 'POST /auth/token-exchange', 'POST /auth/refresh'])
    expect(state()).toMatchObject({ isAuthenticated: true, subscriptionStatus: 'billing_unavailable' })
    expect(state().user).toBe(before.user)
    expect(await material()).toEqual(before.material)
  })
})

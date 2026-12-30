/**
 * Renews an expired sync session with the renewal grant saved inside it, after the server answered
 * a request sent with its token with 401. The SDK (and fetchWithSessionRenewal for direct requests)
 * calls renewSyncSession once and re-sends that one request with the token it returns; null keeps
 * the 401, which then reaches the existing refusal path (sync-session-refusal.ts).
 *
 * Each account is bound to its own sign-in: the account epoch and logout boundary current when this
 * tab published it (bindSessionAccount), or for an account never published, when a request of it was
 * first sent here or first refused. Once that sign-in has ended (a sign-out, even if the same account
 * signed in again since) the 401 is kept, so a request sent before a sign-out is never re-sent with a
 * later sign-in's token.
 *
 * One renewal at a time per stored session, across tabs: a Web Lock named after the session's place
 * (device owner or this tab, and server). Without Web Locks nothing is renewed. Inside the lock the
 * stored session is read again: sign-in ended or sign-out pending -> null; another account or server ->
 * null (never adopt another account's token); same account with a different token -> adopt it (another
 * tab renewed it within the same sign-in); otherwise refresh with its grant. The new
 * pair is written only while the stored session is still exactly the one read (compare-and-swap) and
 * no sign-out started; otherwise the new server session is logged out and dropped. Tokens and grants
 * never reach logs or error text.
 */
import { captureSessionBoundary, getAccountEpoch, isCurrentAccountEpoch } from '@/app/lib/account-epoch'
import { androidSdkTransport, isAndroidOwnServer } from '@/app/lib/android-server-transport'
import { isDesktopBundle } from '@/app/lib/desktop-bundle'
import { replaceSessionIfEqual, secureGet } from '@/app/lib/secure-storage'
import { getDeviceOwner, getSessionScope, readTabSession, type SessionScope } from '@/app/lib/session-scope'
import { carriesRenewalGrant, serverBase } from '@/app/lib/sync-session-identity'

// Loaded lazily, as elsewhere: pages that never sync must not load the SDK through this module.
type Core = typeof import('@silentsuite/core')
type Account = Parameters<Core['getAccountFingerprint']>[0]
let loadedCore: Core | null = null
async function loadCore(): Promise<Core> {
  loadedCore ??= await import('@silentsuite/core')
  return loadedCore
}
type LiveAccount = () => Account | null | undefined

const LOCK_PREFIX = 'silentsuite-sync-session-renewal'
/** A tab-only session lives in this tab alone, so its lock is this page's. */
const tabLockId = globalThis.crypto?.randomUUID?.() ?? `${Date.now()}-${Math.random().toString(36).slice(2)}`
const REFRESH_TIMEOUT_MS = 15_000

let liveAccount: LiveAccount = () => null
let renewalOff = false

/**
 * Android Background refresh: the UI-less refresh document never renews or adopts a session and
 * never writes sign-in storage. A 401 keeps its refusal and ends that run as "session expired";
 * the open app renews as today. Never undone: the document is discarded after one run.
 */
export function disableSessionRenewal(): void {
  renewalOff = true
}

/** Android alone renews the session of an account on the user's own server, and never tells the page. */
function neverRenews(): boolean {
  return renewalOff || isAndroidOwnServer()
}

/** Per account: whether the sign-in it belongs to is still current in this tab. */
const bindings = new WeakMap<object, () => boolean>()

function bindingOf(account: Account): () => boolean {
  let bound = bindings.get(account)
  if (!bound) {
    const epoch = getAccountEpoch()
    const boundary = captureSessionBoundary()
    bound = () => boundary() && isCurrentAccountEpoch(epoch)
    bindings.set(account, bound)
  }
  return bound
}

/** Binds `account` to the current sign-in; the store calls it when it publishes the account. */
export function bindSessionAccount(account: Account): void {
  bindingOf(account)
}

/** A committed or adopted renewal: the session of `fingerprint` at `serverUrl` moved from `from` to `token`. */
export interface SessionRotation { serverUrl: string; fingerprint: string; from: string; token: string; saved: string }
const rotationListeners = new Set<(rotation: SessionRotation) => void>()
let rotations = 0

/** Called after every committed or adopted renewal in this tab; returns the unsubscribe function. */
export function onSessionRotated(listener: (rotation: SessionRotation) => void): () => void {
  rotationListeners.add(listener)
  return () => { rotationListeners.delete(listener) }
}

/** Counts renewals seen in this tab (for useSyncExternalStore). */
export function sessionRotationCount(): number {
  return rotations
}

function announce(rotation: SessionRotation): void {
  rotations += 1
  for (const listener of [...rotationListeners]) {
    try {
      listener(rotation)
    } catch {
      // One listener cannot stop the others.
    }
  }
}

function lockName(server: string, scope: SessionScope): string | null {
  // Desktop and iOS keep one account per app; their session scope is known before it is set here.
  if (isDesktopBundle && scope) return `${LOCK_PREFIX}:desktop:${scope === 'tab' ? tabLockId : ''}:${server}`
  if (scope === 'device') return `${LOCK_PREFIX}:device:${getDeviceOwner() ?? ''}:${server}`
  if (scope === 'tab') return `${LOCK_PREFIX}:tab:${tabLockId}:${server}`
  return null
}

/**
 * The stored session of `scope`: the scope this tab runs in reads as secureGet does; an explicit
 * scope given before it is set (desktop and iOS restore) reads that place directly.
 */
async function readStored(scope: SessionScope): Promise<string | null> {
  if (scope === getSessionScope()) return secureGet('etebase_session')
  if (scope === 'device') return secureGet('etebase_session', { storedOnly: true })
  return scope === 'tab' ? readTabSession() : null
}

function fingerprintOf(core: Core, account: Account): string | null {
  try {
    return core.getAccountFingerprint(account) || null
  } catch {
    return null
  }
}

function withRenewalLock<T>(server: string, run: () => Promise<T>, scope: SessionScope = getSessionScope()): Promise<T> | null {
  // WKWebView, Electron and Android WebView builds without Web Locks keep today's behavior.
  const locks = typeof navigator === 'undefined' ? undefined : navigator.locks
  const name = lockName(server, scope)
  if (!locks?.request || !name) return null
  return locks.request(name, {}, run) as Promise<T>
}

/** Puts the stored token and grant on the calling account and the live one, where they still hold `failed`. */
function adopt(core: Core, account: Account, failed: string, stored: Account): void {
  for (const target of new Set([account, liveAccount()])) {
    if (!target || target.authToken !== failed || fingerprintOf(core, target) !== fingerprintOf(core, stored)) continue
    target.authToken = stored.authToken
    ;(target as { refreshToken?: string | null }).refreshToken = core.sessionRefreshToken(stored)
  }
}

/** Best effort: ends a renewed server session nobody will use. */
function logoutUnusedSession(serverUrl: string, token: string): void {
  try {
    void fetch(`${serverBase(serverUrl)}/api/v1/authentication/logout/`, {
      method: 'POST', credentials: 'omit', redirect: 'error', keepalive: true,
      headers: { Accept: 'application/msgpack', 'Content-Type': 'application/msgpack', Authorization: `Token ${token}` },
    }).catch(() => undefined)
  } catch {
    // Nothing to report: the session expires on its own.
  }
}

/**
 * The token to re-send a request with after `failedToken` got a 401, or null for the existing
 * refusal path. Throws (network, timeout, server error) when renewal could not be tried: the grant
 * is kept and the caller reports a temporary failure.
 */
export async function renewSyncSession(account: Account, failedToken: string): Promise<string | null> {
  return (await renewStoredSession(account, failedToken, getSessionScope()))?.token ?? null
}

/** renewSyncSession for a session stored in `scope`, returning the new token with its saved session. */
async function renewStoredSession(account: Account, failedToken: string, scope: SessionScope): Promise<{ token: string; saved: string } | null> {
  if (neverRenews() || !failedToken || typeof account?.serverUrl !== 'string') return null
  const core = await loadCore()
  const server = serverBase(account.serverUrl)
  const fingerprint = fingerprintOf(core, account)
  if (!fingerprint) return null
  // Signed out, sign-out pending, a logout anywhere or another sign-in in this tab since the
  // account's sign-in (not only since the 401).
  const live = bindingOf(account)
  if (!live()) return null
  const renewal = withRenewalLock(server, async (): Promise<{ token: string; saved: string } | null> => {
    if (!live()) return null
    const saved = await readStored(scope)
    if (!saved || !live()) return null
    let stored: Account
    try {
      stored = await core.restoreSession('', saved)
    } catch {
      return null
    }
    if (!live() || serverBase(stored.serverUrl) !== server || fingerprintOf(core, stored) !== fingerprint || !stored.authToken) return null
    if (stored.authToken !== failedToken) {
      adopt(core, account, failedToken, stored)
      announce({ serverUrl: server, fingerprint, from: failedToken, token: stored.authToken, saved })
      return { token: stored.authToken, saved }
    }
    const grant = core.sessionRefreshToken(stored)
    // A grant from an earlier sign-in is never sent over plain http to another host.
    if (!grant || !carriesRenewalGrant(stored.serverUrl)) return null
    const renewed = await core.refreshSession(stored.serverUrl, grant, { signal: AbortSignal.timeout(REFRESH_TIMEOUT_MS) })
    if (!renewed) {
      // The grant is dead: drop it, only while the stored session is still the one this used.
      ;(stored as { refreshToken?: string | null }).refreshToken = null
      await replaceSessionIfEqual(saved, await core.saveSession(stored), live, scope)
      return null
    }
    stored.authToken = renewed.token
    ;(stored as { refreshToken?: string | null }).refreshToken = renewed.refreshToken
    const next = await core.saveSession(stored)
    const committed = live() && await replaceSessionIfEqual(saved, next, live, scope)
    if (!committed) {
      logoutUnusedSession(stored.serverUrl, renewed.token)
      return null
    }
    if (!live()) return null
    adopt(core, account, failedToken, stored)
    announce({ serverUrl: server, fingerprint, from: failedToken, token: renewed.token, saved: next })
    return { token: renewed.token, saved: next }
  }, scope)
  return renewal ?? null
}

/**
 * Desktop and iOS: renew the session saved as `savedSession` (stored in `scope`) after `failedToken`
 * got a 401. Returns the new token and saved session, or null for the existing refusal path; throws
 * on a transient failure. A session another holder already renewed is adopted.
 */
export async function renewSavedSession(savedSession: string, failedToken: string, scope: SessionScope): Promise<{ token: string; saved: string } | null> {
  const core = await loadCore()
  const account = await core.restoreSession('', savedSession).catch(() => null)
  if (!account || account.authToken !== failedToken) return null
  return renewStoredSession(account, failedToken, scope)
}

/**
 * For a check that compares the stored session with this tab's account (purpose keys): when the
 * stored session is the same account and server with another token, another tab renewed it; adopt
 * that token, under the renewal lock and only while it is still what is stored. True when `account`
 * now holds the token of `stored`.
 */
export async function adoptStoredSession(account: Account, stored: Account): Promise<boolean> {
  if (account.authToken === stored.authToken) return true
  if (neverRenews()) return false
  const core = await loadCore()
  const failed = account.authToken
  const fingerprint = fingerprintOf(core, account)
  if (!failed || !fingerprint || fingerprintOf(core, stored) !== fingerprint || serverBase(stored.serverUrl) !== serverBase(account.serverUrl)) return false
  const boundary = bindingOf(account)
  const adopted = withRenewalLock(serverBase(account.serverUrl), async () => {
    if (!boundary()) return false
    const saved = await secureGet('etebase_session')
    if (!saved || !boundary()) return false
    const latest = await core.restoreSession('', saved).catch(() => null)
    if (!boundary() || !latest || !latest.authToken || latest.authToken !== stored.authToken || fingerprintOf(core, latest) !== fingerprint) return false
    adopt(core, account, failed, latest)
    announce({ serverUrl: serverBase(account.serverUrl), fingerprint, from: failed, token: latest.authToken, saved })
    return account.authToken === stored.authToken
  })
  return (await adopted?.catch(() => false)) ?? false
}

/**
 * fetch for a direct request authenticated with `account`'s sync token: `send` builds it for a
 * token. After a 401 the session is renewed once and the request re-sent once with the new token;
 * otherwise the 401 answer is returned as is. Never for Billing requests.
 */
export async function fetchWithSessionRenewal(account: Account, send: (token: string) => Promise<Response>): Promise<Response> {
  const token = account.authToken
  if (!token) return send('')
  // Bound before the first send, so a sign-out while it is out keeps its 401.
  const live = bindingOf(account)
  const first = await send(token)
  if (first.status !== 401) return first
  const renewed = await renewSyncSession(account, token)
  if (!live() || !renewed || renewed === token) return first
  void first.body?.cancel().catch(() => undefined)
  return send(renewed)
}

/** Lets the SDK renew sessions; `live` returns this tab's account so it learns a renewed token too. */
export function installSessionRenewal(live: LiveAccount): void {
  liveAccount = live
  // Every SDK request needs this same import first, and this registration is queued on it at store
  // creation, before any caller's; the SDK also reads the renewer only once an answer is a 401.
  void loadCore().then((core) => {
    if (isAndroidOwnServer()) core.setRequestTransport(androidSdkTransport)
    else core.setSessionRenewer(renewSyncSession)
  }).catch(() => {
    // A core without renewal (or a partial stand-in for it) keeps today's manual sign-in.
  })
}

import { isIOSStore } from './ios-store'
import { BILLING_API_URL, ETEBASE_SERVER_URL } from '@/app/lib/config'
import { parseAccountNotice, type AccountNotice } from '@/app/lib/account-notice'
import { checkWhoami } from '@/app/lib/sync-session-identity'
import { getSessionScope, type SessionIdentity, type SessionScope } from '@/app/lib/session-scope'

const ADMISSION_KEY = 'silentsuite-desktop-admission'
const SIGN_OUT_ERASE_KEY = 'silentsuite-desktop-signout-erase-due'
const REQUEST_TIMEOUT_MS = 15_000
// The sync server issues at most one proof per principal per second.
const FRESH_PROOF_DELAY_MS = 1_100
export const DESKTOP_CHECK_INTERVAL_MS = 6 * 60 * 60 * 1000

export interface DesktopAdmission {
  free?: boolean
  server: string
  accountId: string
  rememberDevice: boolean
  validatedAt: number
}

export function desktopServerBase(server: string): string {
  const url = new URL(server)
  if ((url.protocol !== 'https:' && url.protocol !== 'http:') || url.username || url.password || url.search || url.hash) {
    throw new Error('Invalid sync server URL')
  }
  if (isIOSStore) {
    const hosted = new URL(ETEBASE_SERVER_URL)
    // An alternate spelling of the hosted server must never skip the access check.
    if (url.protocol !== 'https:' || url.hostname.endsWith('.') ||
        (url.hostname === hosted.hostname && url.href !== hosted.href)) {
      throw new Error('Invalid sync server URL')
    }
  }
  // Keep the base path for self-hosted installations behind a reverse proxy.
  return url.href.replace(/\/+$/, '')
}

export function readDesktopAdmission(): DesktopAdmission | null {
  for (const rememberDevice of [false, true]) {
    try {
      const storage = rememberDevice ? localStorage : sessionStorage
      const marker = JSON.parse(storage.getItem(ADMISSION_KEY) ?? 'null') as DesktopAdmission | null
      if (marker && marker.rememberDevice === rememberDevice
        && typeof marker.accountId === 'string' && /^[1-9]\d*$/.test(marker.accountId)
        && Number.isFinite(marker.validatedAt) && marker.validatedAt > 0
        && desktopServerBase(marker.server) === marker.server) return marker
    } catch {
      // An unreadable marker has no admission authority.
    }
  }
  return null
}

export function clearDesktopAdmission(): void {
  for (const name of ['sessionStorage', 'localStorage'] as const) {
    try { window[name].removeItem(ADMISSION_KEY) } catch { /* Best effort. */ }
  }
}

/**
 * On disk from the start of a sign-out until its erase finished, so the next start can finish it.
 * Not the web's pending sign-out (account-epoch.ts): that one refuses to store any new session
 * while it is pending, so an erase that keeps failing would block signing in here.
 */
export function setDesktopSignOutEraseDue(due: boolean): void {
  try {
    if (due) localStorage.setItem(SIGN_OUT_ERASE_KEY, '1')
    else localStorage.removeItem(SIGN_OUT_ERASE_KEY)
  } catch { /* Best effort. */ }
}

export function isDesktopSignOutEraseDue(): boolean {
  try { return localStorage.getItem(SIGN_OUT_ERASE_KEY) !== null } catch { return false }
}

export function markDesktopAdmission(marker: DesktopAdmission): void {
  clearDesktopAdmission()
  // What is stored now belongs to this sign-in: an earlier sign-out must not erase it.
  setDesktopSignOutEraseDue(false)
  try {
    const storage = marker.rememberDevice ? localStorage : sessionStorage
    storage.setItem(ADMISSION_KEY, JSON.stringify(marker))
  } catch {
    // The verified account can still be used for this run.
  }
}

export interface DesktopPrincipal {
  server: string
  token: string
  savedSession: string
  identity: SessionIdentity
  fingerprint: string
}

function requestSignal(signal: AbortSignal): AbortSignal {
  return AbortSignal.any([signal, AbortSignal.timeout(REQUEST_TIMEOUT_MS)])
}

/** Where this app keeps its session: this run's scope, or before it is set, the admission's choice. */
function desktopSessionScope(): SessionScope {
  const scope = getSessionScope()
  if (scope) return scope
  const marker = readDesktopAdmission()
  return marker ? (marker.rememberDevice ? 'device' : 'tab') : null
}

/**
 * Renews `principal` after `failed` (the token a request sent) got a 401 (session-renewal.ts) and puts
 * the new token and saved session on it; the server identity stays the same. False: not renewed
 * (existing refusal path). 'transient': the renewal request got no answer; 'failed': it got an HTTP
 * error or a malformed answer, or failed locally. The grant is kept in both.
 */
export async function renewDesktopPrincipal(principal: { token: string; savedSession: string }, failed = principal.token): Promise<boolean | 'transient' | 'failed'> {
  // Another renewal rotated the principal while that request was out: re-send with the current
  // token rather than spending its grant (or treating the old token's 401 as a refusal).
  if (principal.token !== failed) return true
  try {
    const { renewSavedSession } = await import('./session-renewal')
    const renewed = await renewSavedSession(principal.savedSession, failed, desktopSessionScope())
    if (!renewed) return false
    if (principal.token === failed) Object.assign(principal, { token: renewed.token, savedSession: renewed.saved })
    return principal.token === renewed.token
  } catch (error) {
    // Only a request without an answer counts as offline: on iOS that may open the offline copy,
    // which an HTTP or protocol error must never do (the same rule as a direct HTTP error).
    const name = (error as { name?: unknown } | null)?.name
    return name === 'NetworkError' || name === 'TimeoutError' || name === 'AbortError' ? 'transient' : 'failed'
  }
}

/** whoami for `token`; a 401 is 'refused' unless `renewable` (the principal `token` came from) renews it, or has rotated meanwhile, and the re-check passes. */
export async function checkDesktopIdentity(server: string, token: string, signal: AbortSignal, renewable?: { token: string; savedSession: string }) {
  const check = (current: string) => checkWhoami(server, current, { credentials: 'omit', redirect: 'error', signal: requestSignal(signal) })
  let result = await check(token)
  if (result === 'expired' && renewable && !signal.aborted) {
    const renewed = await renewDesktopPrincipal(renewable, token)
    if (renewed === 'transient') return 'unavailable' as const
    if (renewed === 'failed') return 'invalid' as const
    if (renewed && !signal.aborted) result = await check(renewable.token)
  }
  return result === 'expired' ? 'refused' as const : result
}

export async function verifyDesktopPrincipal(
  server: string, savedSession: string, signal: AbortSignal,
  fallback?: (fingerprint: string, username: string, savedSession: string) => Promise<SessionIdentity | null>,
): Promise<DesktopPrincipal | 'refused' | null> {
  const core = await import('@silentsuite/core')
  const account = await core.restoreSession(server, savedSession)
  // The SDK restores the URL embedded in the session, regardless of its argument.
  if (!account.authToken || desktopServerBase(account.serverUrl) !== server) return null

  const fingerprint = core.getAccountFingerprint(account)
  // An expired token is renewed once (the saved session then holds the new pair) and checked again.
  const session = { token: account.authToken, savedSession }
  const result = await checkDesktopIdentity(server, session.token, signal, session)
  if (signal.aborted || result === 'invalid') return null
  if (result === 'refused') return result
  const identity = result === 'unavailable' ? await fallback?.(fingerprint, account.user?.username, session.savedSession) : result
  return identity && fingerprint ? { server, savedSession: session.savedSession, token: session.token, identity, fingerprint } : null
}

const statuses = new Set(['none', 'trialing', 'active', 'past_due', 'cancelled', 'expired'])
const hostedAccessValues = new Set(['entitled', 'trial_ended', 'unknown'])

export type DesktopSubscription =
  | { kind: 'complete'; hostedPlan?: unknown; status: string; hostedAccess: 'entitled' | 'trial_ended' | 'unknown' | null; readOnly: boolean; notice: AccountNotice | null }
  | { kind: 'unfinished' | 'unavailable' | 'refused' | 'serverUnreachable' | 'transportFailure' | 'superseded' }
  | { kind: 'rateLimited'; retryAt: number }

function retryAt(response: Response): number {
  const now = Date.now()
  const retryAfter = response.headers.get('Retry-After')?.trim()
  if (retryAfter && /^\d+$/.test(retryAfter)) {
    const seconds = Number(retryAfter)
    return Number.isFinite(seconds) ? now + Math.max(seconds, 1) * 1000 : now + 60_000
  }
  const date = retryAfter ? Date.parse(retryAfter) : NaN
  return Number.isFinite(date) ? Math.max(date, now + 1000) : now + 60_000
}

function waitForFreshProof(signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve()
  return new Promise(resolve => {
    const finish = () => {
      clearTimeout(timer)
      signal.removeEventListener('abort', finish)
      resolve()
    }
    const timer = setTimeout(finish, FRESH_PROOF_DELAY_MS)
    signal.addEventListener('abort', finish, { once: true })
  })
}

async function issueStatusProof(principal: DesktopPrincipal, signal: AbortSignal): Promise<string | DesktopSubscription> {
  let sent = principal.token
  const send = () => {
    sent = principal.token
    return fetch(`${principal.server}/api/v1/billing/status-proof/`, {
      method: 'POST', credentials: 'omit', redirect: 'error',
      headers: { Authorization: `Token ${sent}` },
      signal: requestSignal(signal),
    })
  }
  let response: Response
  try {
    response = await send()
    // The sync server answers 401 for an expired token: renew once and re-send (403 is never renewed).
    if (response.status === 401 && !signal.aborted) {
      const renewed = await renewDesktopPrincipal(principal, sent)
      if (renewed === 'transient') return { kind: isIOSStore ? 'transportFailure' : 'serverUnreachable' }
      if (renewed === 'failed') return { kind: 'serverUnreachable' }
      if (renewed && !signal.aborted) response = await send()
    }
  } catch (error) {
    if (signal.aborted) return { kind: 'superseded' }
    if (error instanceof DOMException && error.name === 'AbortError') return { kind: 'serverUnreachable' }
    return { kind: isIOSStore ? 'transportFailure' : 'serverUnreachable' }
  }
  if (isIOSStore && (response.status === 401 || response.status === 403)) return { kind: 'refused' }
  if (response.status === 429) return { kind: 'rateLimited', retryAt: retryAt(response) }
  if (!response.ok) return { kind: 'serverUnreachable' }
  try {
    const data = await response.json() as { statusProof?: unknown } | null
    if (typeof data?.statusProof === 'string' && data.statusProof) return data.statusProof
  } catch {
    // A malformed response is not a transport failure.
  }
  return { kind: 'serverUnreachable' }
}

export async function readDesktopSubscription(
  principal: DesktopPrincipal,
  signal: AbortSignal,
  current: () => boolean,
): Promise<DesktopSubscription> {
  for (let attempt = 0; attempt < 2; attempt++) {
    if (!current()) return { kind: 'superseded' }
    const statusProof = await issueStatusProof(principal, signal)
    if (!current()) return { kind: 'superseded' }
    if (typeof statusProof !== 'string') return statusProof

    let response: Response
    try {
      response = await fetch(`${BILLING_API_URL}/subscription/summary`, {
        method: 'POST', credentials: 'omit', redirect: 'error',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ contractVersion: 2, statusProof }),
        signal: requestSignal(signal),
      })
    } catch {
      return { kind: 'unavailable' }
    }
    if (response.status === 401 && attempt === 0) {
      await waitForFreshProof(signal)
      continue
    }
    if (response.status === 404) return { kind: 'unfinished' }
    if (response.status === 429) return { kind: 'rateLimited', retryAt: retryAt(response) }
    if (response.status >= 500) return { kind: 'unavailable' }
    if (!response.ok) return { kind: 'refused' }

    const data = await response.json().catch(() => null)
    if (data?.contractVersion !== 2) return { kind: 'refused' }
    if (data.signup === 'incomplete') return { kind: 'unfinished' }
    if (data.signup !== 'complete' || !statuses.has(data.status) || typeof data.readOnly !== 'boolean'
      || (data.hostedAccess !== null && !hostedAccessValues.has(data.hostedAccess))) return { kind: 'refused' }
    return {
      kind: 'complete', ...(data.hostedPlan ? { hostedPlan: data.hostedPlan } : {}), status: data.status, hostedAccess: data.hostedAccess,
      readOnly: data.readOnly, notice: parseAccountNotice(data.notice),
    }
  }
  return { kind: 'refused' }
}

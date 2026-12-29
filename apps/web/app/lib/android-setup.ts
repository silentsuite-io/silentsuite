import { ETEBASE_SERVER_URL } from '@/app/lib/config'
import { isAndroidBundle } from '@/app/lib/android-bundle'
import { connectAndroidSettings } from '@/app/lib/android-settings-channel'
import { adoptAndroidServerSession, currentAndroidServer, isAndroidOwnServer } from '@/app/lib/android-server-transport'

/**
 * The Android web sign-in. The app installs this bridge only in its sign-in screen, so its
 * presence is what puts the login page in setup mode. The signed-in session goes to Android
 * once and is never stored by this page: the account's web home gets its own copy later.
 */
const SETUP_BRIDGE = 'silentSuiteAndroidSetup'
const TIMEOUT_MS = 60_000
/** Android may be waiting for the person: a certificate to choose or trust, or a second factor. */
const PERSON_TIMEOUT_MS = 10 * 60_000

interface SetupBridge {
  postMessage(message: string): void
  addEventListener(type: 'message', listener: (event: { data: unknown }) => void): void
  removeEventListener(type: 'message', listener: (event: { data: unknown }) => void): void
}

export type HandoffOutcome = 'committed' | 'rejected' | 'exists' | 'unknown'

export function androidSetupBridge(): SetupBridge | null {
  if (!isAndroidBundle || typeof window === 'undefined') return null
  const bridge = (window as unknown as Record<string, unknown>)[SETUP_BRIDGE] as SetupBridge | undefined
  return bridge && typeof bridge.postMessage === 'function' ? bridge : null
}

function request(bridge: SetupBridge, message: Record<string, unknown>, timeout = TIMEOUT_MS): Promise<Record<string, unknown> | null> {
  return new Promise((resolve) => {
    const done = (value: Record<string, unknown> | null) => {
      clearTimeout(timer)
      bridge.removeEventListener('message', listener)
      resolve(value)
    }
    const listener = (event: { data: unknown }) => {
      try {
        const reply = typeof event.data === 'string' ? JSON.parse(event.data) : null
        done(reply && typeof reply === 'object' && reply.v === 1 ? reply : null)
      } catch {
        done(null)
      }
    }
    const timer = setTimeout(() => done(null), timeout)
    bridge.addEventListener('message', listener)
    bridge.postMessage(JSON.stringify({ v: 1, ...message }))
  })
}

/**
 * Hands one signed-in session to Android. Only an explicit rejection means Android wrote
 * nothing (`exists`: the phone already has this account); then this page ends the session it created. A lost or unclear answer leaves the
 * session alone, because an account may already hold it.
 */
export async function handOffSession(
  bridge: SetupBridge,
  input: { username: string; fingerprint: string; savedSession: string },
): Promise<HandoffOutcome> {
  const begin = await request(bridge, { op: 'begin' })
  const attempt = typeof begin?.attempt === 'string' ? begin.attempt : null
  if (!attempt) {
    await endSession(input.savedSession)
    return 'rejected'
  }
  const reply = await request(bridge, {
    op: 'session',
    attempt,
    username: input.username,
    fingerprint: input.fingerprint,
    session: input.savedSession,
  })
  if (reply?.outcome === 'committed') return 'committed'
  if (reply?.outcome === 'rejected' || reply?.error === 'invalid') {
    await endSession(input.savedSession)
    return reply.reason === 'exists' ? 'exists' : 'rejected'
  }
  return 'unknown'
}

/**
 * Leaves this screen for one Android opens instead: sign-up in the browser.
 * True once Android has taken it over and is closing this page.
 */
export async function leaveSetup(
  bridge: SetupBridge,
  target: { op: 'signup' },
): Promise<boolean> {
  const reply = await request(bridge, target)
  return reply !== null && reply.error === undefined
}

/** The user's own server as Android checked and keeps it, and whether a client certificate is chosen for it. */
export interface OwnServer { server: string; certificate: boolean }

function ownServer(reply: Record<string, unknown> | null): OwnServer | null {
  return typeof reply?.server === 'string' && typeof reply.certificate === 'boolean'
    ? { server: reply.server, certificate: reply.certificate } : null
}

/** `left`: Android's own form signs in there and is closing this page. */
export async function chooseOwnServer(bridge: SetupBridge, server: string): Promise<OwnServer | 'left' | 'invalid' | 'failed'> {
  const reply = await request(bridge, { op: 'server', server })
  if (reply?.error === 'invalid') return 'invalid'
  if (!reply || reply.error !== undefined) return 'failed'
  return ownServer(reply) ?? 'left'
}

/** Opens Android's certificate list, or clears the choice. Null when nothing is known to have changed. */
export async function changeOwnServerCertificate(bridge: SetupBridge, { server }: OwnServer, clear: boolean): Promise<OwnServer | null> {
  return ownServer(await request(bridge, { op: clear ? 'clearCertificate' : 'certificate', server }, PERSON_TIMEOUT_MS))
}

/**
 * Signs in at the user's own server. Android does it, so this page never holds a session or token
 * for it. The answer is `committed`, `unknown`, or the reason Android created nothing.
 */
export async function signInAtOwnServer(
  bridge: SetupBridge, { server }: OwnServer, username: string, password: string,
): Promise<string> {
  const reply = await request(bridge, { op: 'signIn', server, username, password }, PERSON_TIMEOUT_MS)
  if (reply?.outcome === 'committed' || reply?.outcome === 'unknown') return reply.outcome
  return typeof reply?.reason === 'string' ? reply.reason : 'failed'
}

async function endSession(savedSession: string): Promise<void> {
  try {
    const { restoreSession } = await import('@silentsuite/core')
    const account = await restoreSession(ETEBASE_SERVER_URL, savedSession)
    await account.logout()
  } catch {
    // Best effort: an unused token expires on the server after 30 days.
  }
}

/**
 * For the web home of an account made by the web sign-in: the account's own session, once,
 * when this view has none. Null everywhere else, including accounts with a separate web session.
 */
export async function adoptAndroidSession(): Promise<{ savedSession: string; accountFingerprint: string; serverUrl?: string } | null> {
  if (!isAndroidBundle || androidSetupBridge()) return null
  if (isAndroidOwnServer()) return adoptOwnServerSession()
  const client = connectAndroidSettings()
  if (!client) return null
  try {
    const { session } = await client.request({ operation: 'adoptSession', args: {} })
    const { restoreSession, getAccountFingerprint } = await import('@silentsuite/core')
    const accountFingerprint = getAccountFingerprint(await restoreSession(ETEBASE_SERVER_URL, session))
    return accountFingerprint ? { savedSession: session, accountFingerprint } : null
  } catch {
    return null
  } finally {
    client.close()
  }
}

/** The same for an account on the user's own server, whose keys come over the channel that also carries its calls. */
async function adoptOwnServerSession(): Promise<{ savedSession: string; accountFingerprint: string; serverUrl: string } | null> {
  try {
    const { secureGet } = await import('@/app/lib/secure-storage')
    // A session that is there but could not be confirmed is never replaced.
    if (await secureGet('etebase_session', { storedOnly: true })) return null
    const savedSession = await adoptAndroidServerSession()
    const server = currentAndroidServer()
    if (!savedSession || !server) return null
    const { restoreSession, getAccountFingerprint } = await import('@silentsuite/core')
    const accountFingerprint = getAccountFingerprint(await restoreSession(server.server, savedSession))
    return accountFingerprint ? { savedSession, accountFingerprint, serverUrl: server.server } : null
  } catch {
    return null
  }
}

import { serverFetch } from '@/app/lib/android-server-transport'
import { ETEBASE_SERVER_URL } from '@/app/lib/config'
import { isSessionIdentity, type SessionIdentity } from '@/app/lib/session-scope'

export function serverBase(serverUrl: string | null | undefined): string {
  return (serverUrl || ETEBASE_SERVER_URL).replace(/\/+$/, '')
}

const LOOPBACK_HOSTNAMES = new Set(['localhost', '127.0.0.1', '[::1]'])

/**
 * Whether a renewal grant may travel to `serverUrl`: https, or http to this machine. Over plain http
 * to another host a copied grant would outlive the token by its whole renewal window, so such a
 * server gets no renewable sign-in and is never sent a grant.
 */
export function carriesRenewalGrant(serverUrl: string | null | undefined): boolean {
  try {
    const { protocol, hostname } = new URL(serverBase(serverUrl))
    return protocol === 'https:' || (protocol === 'http:' && LOOPBACK_HOSTNAMES.has(hostname))
  } catch {
    return false
  }
}

/** The server's current identity for `token`, or null (older server, dead token, network). */
export async function fetchWhoami(serverUrl: string, token: string, options?: RequestInit): Promise<SessionIdentity | null> {
  const result = await checkWhoami(serverUrl, token, options)
  return typeof result === 'string' ? null : result
}

// A rejected token must never trigger cached admission. 'expired' is a 401 (the session may be
// renewable); 'refused' is a 403.
export async function checkWhoami(serverUrl: string, token: string, options?: RequestInit): Promise<SessionIdentity | 'unavailable' | 'expired' | 'refused' | 'invalid'> {
  let res: Response
  try {
    res = await serverFetch(`${serverBase(serverUrl)}/api/v1/authentication/whoami/`, {
      ...options,
      headers: { Authorization: 'Token ' + token },
    })
  } catch (error) {
    // A cancelled operation must never bootstrap offline access.
    if (error instanceof DOMException && error.name === 'AbortError') return 'invalid'
    return 'unavailable'
  }
  if (res.status === 401) return 'expired'
  if (res.status === 403) return 'refused'
  if (!res.ok) return 'invalid'
  try {
    const body: unknown = await res.json()
    return isSessionIdentity(body) ? { id: body.id, loginVersion: body.loginVersion, username: body.username } : 'invalid'
  } catch {
    return 'invalid'
  }
}

import { BILLING_API_URL } from './config'

// Both requests replace the same cookies. Release the lock before any retry delay.
export async function withSessionLock<T>(work: () => Promise<T>, signal?: AbortSignal): Promise<T> {
  const locks = typeof navigator !== 'undefined' ? navigator.locks : undefined
  return locks?.request ? locks.request('silentsuite-hosted-session', { signal }, work) : work()
}

async function revoked(response: Response) {
  if (response.status !== 401 || !response.json) return false
  const problem = await response.json().catch(() => null)
  return problem?.type === 'https://api.silentsuite.io/errors/session-revoked' && problem.status === 401
}

export function refreshHostedSession(current: () => boolean, signal?: AbortSignal, onDenied?: () => void) {
  return withSessionLock(async () => {
    const refresh = () => {
      if (!current()) throw new Error('Session changed')
      // Let the browser receive the successor cookie even if this tab closes.
      // A spent cookie alone cannot recover a successor lost to a network failure.
      return fetch(`${BILLING_API_URL}/auth/refresh`, {
        method: 'POST', credentials: 'include', keepalive: true, signal,
        headers: {
          'X-Requested-With': 'XMLHttpRequest',
          Accept: 'application/json, application/vnd.silentsuite.session-revoked.v1+json',
        },
      })
    }
    const first = await refresh()
    if (!first.ok) onDenied?.()
    if (!await revoked(first)) return { response: first, revoked: false }
    // A delayed rejection can belong to the cookie before a password change.
    const response = await refresh()
    return { response, revoked: await revoked(response) }
  }, signal)
}

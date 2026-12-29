import { BILLING_API_URL } from '@/app/lib/config'

export type DeletionMode = 'legacy' | 'erasure' | 'unavailable'

// Only a matching, authenticated session with the capability omitted permits
// legacy deletion. A failed lookup must never trigger a backup disconnect.
export async function deletionMode(userId: string | undefined): Promise<DeletionMode> {
  if (!userId) return 'unavailable'
  try {
    const response = await fetch(`${BILLING_API_URL}/auth/session`, {
      method: 'GET', credentials: 'include', cache: 'no-store', redirect: 'error',
      signal: AbortSignal.timeout(15000),
    })
    if (response.status !== 200) return 'unavailable'
    const session = await response.json()
    if (session?.id !== userId) return 'unavailable'
    if (session.hostedErasure === true) return 'erasure'
    if (session.hostedErasure === undefined) return 'legacy'
  } catch { /* No verified session. */ }
  return 'unavailable'
}

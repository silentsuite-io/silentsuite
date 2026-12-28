import { BILLING_API_URL } from './config'
import { hostedErasureEnabled } from '@/app/(app)/settings/security/erasure-enabled'

// A bearer capability. Keep it in this tab across reloads, never in URLs or shared storage.
const key = 'silentsuite-erasure-receipt'
export const operationPattern = /^[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}$/i
type Receipt = { operationId: string; userId: string; until: number }

export function rememberErasure(operationId: string, userId: string) {
  try {
    sessionStorage.setItem(key, JSON.stringify({ operationId, userId, until: Date.now() + 86400000 }))
  } catch { /* The live dialog can still check a lost response. */ }
}

export function readErasure(userId?: string): Receipt | null {
  if (!hostedErasureEnabled) return null
  try {
    const raw = sessionStorage.getItem(key)
    if (!raw) return null
    const receipt = JSON.parse(raw)
    if (typeof receipt?.operationId === 'string' && operationPattern.test(receipt.operationId)
      && typeof receipt.userId === 'string' && (!userId || userId === receipt.userId)
      && typeof receipt.until === 'number' && receipt.until > Date.now()) return receipt
    sessionStorage.removeItem(key)
  } catch { /* Unavailable tab storage. */ }
  return null
}

export function forgetErasure(operationId: string) {
  try {
    if (readErasure()?.operationId === operationId) sessionStorage.removeItem(key)
  } catch { /* Storage was disabled. */ }
}

export async function erasureStatus(operationId: string): Promise<'pending' | 'erased' | 'unknown'> {
  if (!hostedErasureEnabled || !operationPattern.test(operationId)) return 'unknown'
  try {
    const response = await fetch(`${BILLING_API_URL}/account/erasure/status`, {
      method: 'POST', credentials: 'omit', cache: 'no-store', redirect: 'error',
      headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'XMLHttpRequest' },
      body: JSON.stringify({ operationId }), signal: AbortSignal.timeout(15000),
    })
    if (response.status !== 200) return 'unknown'
    const { stage } = await response.json()
    if (stage === 'accepted' || stage === 'erasing') return 'pending'
    if (stage === 'erased') return 'erased'
  } catch { /* Missing evidence says nothing about acceptance or completion. */ }
  return 'unknown'
}

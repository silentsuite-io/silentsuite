import { BILLING_API_URL } from './config'
import { hostedErasureEnabled } from '@/app/(app)/settings/security/erasure-enabled'

// A bearer capability. Keep it in this tab across reloads, never in URLs or shared storage.
const key = 'silentsuite-erasure-receipt'
export const operationPattern = /^[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}$/i
type Receipt = { operationId: string; userId: string; until: number }

// Logout clears the session vault before the status check. This separate store
// holds only a non-extractable browser key. No receipt or user data goes there.
async function receiptKey(): Promise<CryptoKey> {
  const candidate = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt'])
  return new Promise((resolve, reject) => {
    const open = indexedDB.open(key, 1)
    open.onupgradeneeded = () => open.result.createObjectStore('keys').put(candidate, 'wrap')
    open.onerror = () => reject(open.error)
    open.onblocked = () => reject(new Error('Receipt storage blocked'))
    open.onsuccess = () => {
      const db = open.result
      try {
        const tx = db.transaction('keys')
        const request = tx.objectStore('keys').get('wrap')
        tx.oncomplete = () => resolve(request.result)
        tx.onabort = () => reject(tx.error)
      } catch (error) { reject(error) } finally { db.close() }
    }
  })
}

export function storedErasure(): string | null {
  try { return hostedErasureEnabled ? sessionStorage.getItem(key) : null } catch { return null }
}

export function forgetErasure(stored: string) {
  try {
    if (storedErasure() === stored) sessionStorage.removeItem(key)
  } catch { /* Storage was disabled. */ }
}

export async function rememberErasure(operationId: string, userId: string, current: () => boolean) {
  try {
    const wrappingKey = await receiptKey()
    const iv = crypto.getRandomValues(new Uint8Array(12))
    const data = new TextEncoder().encode(JSON.stringify({ operationId, userId, until: Date.now() + 86400000 }))
    const cipher = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, wrappingKey, data)
    const stored = JSON.stringify([Array.from(iv), Array.from(new Uint8Array(cipher))])
    if (!current()) return null
    sessionStorage.setItem(key, stored)
    return stored
  } catch { return null } // The live dialog can still check a lost response.
}

export async function readErasure(userId?: string): Promise<Receipt | null> {
  const stored = storedErasure()
  if (!stored) return null
  try {
    const [iv, cipher] = JSON.parse(stored)
    const plain = await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: new Uint8Array(iv) }, await receiptKey(), new Uint8Array(cipher),
    )
    const receipt = JSON.parse(new TextDecoder().decode(plain))
    if (storedErasure() !== stored) return null
    if (typeof receipt?.operationId === 'string' && operationPattern.test(receipt.operationId)
      && typeof receipt.userId === 'string' && (!userId || userId === receipt.userId)
      && typeof receipt.until === 'number' && receipt.until > Date.now()) return receipt
  } catch { /* Reject legacy, damaged or unreadable receipts. */ }
  forgetErasure(stored)
  return null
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

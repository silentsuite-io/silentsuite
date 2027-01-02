import { erasureStatus, forgetErasure, operationPattern, rememberErasure } from '@/app/lib/erasure-receipt'
import { withSessionLock } from '@/app/lib/hosted-session'
import { deletionMode } from './erasure-enabled'
import { BILLING_API_URL, ETEBASE_SERVER_URL } from '@/app/lib/config'
import { mfaErrorFrom, type MfaError, type MfaFactor } from '@/app/lib/mfa'
import { useEtebaseStore } from '@/app/stores/use-etebase-store'
import { captureAccountOwner, classifyAccountMode, isAccountOwner } from './account-mode'


export function captureErasureOwner() {
  const owner = captureAccountOwner()
  const { account } = useEtebaseStore.getState()
  const email = owner.user?.email.trim().toLowerCase()
  const current = () => isAccountOwner(owner) && classifyAccountMode(owner.user) === 'hosted'
    && !!email && account === useEtebaseStore.getState().account && !!account?.authToken
    && account.user?.username === email
    && account.serverUrl?.replace(/\/+$/, '') === ETEBASE_SERVER_URL.replace(/\/+$/, '')
  return { current, account, email, userId: owner.user?.id }
}

type Owner = ReturnType<typeof captureErasureOwner>
type Challenge = { operationId: string; expiresAt: number }
const holds = ['ownership_review', 'address_cooldown', 'payment_review', 'bitcoin_24_days', 'bitcoin_48_days'] as const
type Failure = Date | typeof holds[number] | 'auth' | 'invalid' | 'passwordError' | 'limited' | 'unavailable' | 'unknown' | 'changed'
export type ErasureResult = Challenge | Failure | 'accepted' | { mfa: MfaError }

export function paymentRetryDate(value: unknown): Date | undefined {
  if (typeof value !== 'string') return
  const date = new Date(value)
  if (!Number.isFinite(date.getTime()) || date.toISOString() !== value) return
  // Never round down into the last minute of the hold.
  return new Date(Math.ceil(date.getTime() / 60000) * 60000)
}

function billingFailure(status: number, error: unknown, retryAt?: unknown): Failure {
  if (status === 401 || status === 403) return 'auth'
  if (status === 429) return 'limited'
  if (status === 409 && (error === 'bitcoin_24_days' || error === 'bitcoin_48_days')) {
    return paymentRetryDate(retryAt) ?? error
  }
  if (status === 409) return holds.find(key => key === error) ?? 'invalid'
  if (status === 400 || status === 422) return 'invalid'
  return 'unavailable'
}

function billing(payload?: { operationId: string; code: string; deletionProof: string }) {
  return fetch(`${BILLING_API_URL}/account/erasure${payload ? '' : '/code'}`, {
    method: payload ? 'DELETE' : 'POST',
    credentials: 'include', signal: AbortSignal.timeout(30000), redirect: 'error', cache: 'no-store',
    headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'XMLHttpRequest' },
    body: JSON.stringify(payload ? { confirmation: 'DELETE', ...payload } : {}),
  })
}

export async function requestErasureCode(owner: Owner): Promise<Challenge | Failure> {
  if (!owner.current()) return 'changed'
  try {
    const response = await withSessionLock(async () => {
      if (await deletionMode(owner.userId) !== 'erasure' || !owner.current()) return null
      return billing()
    })
    if (!response) return 'changed'
    const body = await response.json().catch(() => null)
    if (!owner.current()) return 'changed'
    if (response.status !== 200) return billingFailure(response.status, body?.error, body?.retryAt)
    const expiresAt = Date.parse(body?.expiresAt)
    if (typeof body?.operationId !== 'string' || !operationPattern.test(body.operationId)
      || typeof body.expiresAt !== 'string' || !(expiresAt > Date.now())) return 'unavailable'
    return { operationId: body.operationId, expiresAt }
  } catch {
    return 'unavailable'
  }
}

export async function confirmErasure(
  owner: Owner, challenge: Challenge, password: string, code: string, factor: MfaFactor | undefined, active: () => boolean,
): Promise<ErasureResult> {
  if (!active() || !owner.current()) return 'changed'
  const { operationId, expiresAt } = challenge
  if (!password || !/^[A-F0-9]{16}$/.test(code) || Date.now() >= expiresAt) return 'invalid'
  let submitted = false
  try {
    const core = await import('@silentsuite/core')
    if (!active() || !owner.current()) return 'changed'
    const signed = await core.signAccountDeletion(owner.account, password, operationId, factor)
    if (!active() || !owner.current()) return 'changed'
    const sync = await fetch(`${ETEBASE_SERVER_URL.replace(/\/+$/, '')}/api/v1/billing/deletion/authorize/`, {
      method: 'POST', redirect: 'error', cache: 'no-store', credentials: 'omit',
      headers: { 'Content-Type': 'application/msgpack', Accept: 'application/json', Authorization: 'Token ' + owner.account.authToken },
      body: core.encodeLoginEmailChangeRequest(signed) as BodyInit,
    })
    const proof = await sync.json().catch(() => null)
    if (!active() || !owner.current()) return 'changed'
    if (sync.status !== 200) {
      if (typeof proof?.code === 'string' && proof.code.startsWith('mfa_')) {
        return { mfa: mfaErrorFrom(sync.status, proof.code, sync.headers.get('Retry-After'), proof.methods) }
      }
      if (sync.status === 401) return 'passwordError'
      return billingFailure(sync.status, null)
    }
    if (typeof proof?.deletionProof !== 'string' || !/^[\w-]{43}$/.test(proof.deletionProof)) return 'unavailable'
    if (Date.now() >= expiresAt) return 'invalid'
    const submission = await withSessionLock(async () => {
      if (!active() || !owner.current() || !owner.userId) return null
      if (await deletionMode(owner.userId) !== 'erasure') return null
      if (!active() || !owner.current() || Date.now() >= expiresAt) return null
      const current = () => active() && owner.current() && Date.now() < expiresAt
      const stored = await rememberErasure(operationId, owner.userId, current)
      if (!current()) {
        if (stored) forgetErasure(stored)
        return null
      }
      submitted = true
      return { response: await billing({ operationId, code, deletionProof: proof.deletionProof }), stored }
    })
    if (!submission) return 'changed'
    const { response, stored } = submission
    const body = await response.json().catch(() => null)
    if (!owner.current()) return 'changed'
    if (response.status === 202 && body?.stage === 'accepted' && body.operationId === operationId) return 'accepted'
    // The proof is single-use. A missing receipt cannot establish whether the request committed.
    if (response.status >= 400 && response.status < 500 && response.status !== 408) {
      if (stored) forgetErasure(stored)
      return billingFailure(response.status, body?.error, body?.retryAt)
    }
  } catch {
    if (!submitted) return 'unavailable'
  }
  if (!owner.current()) return 'changed'
  return await erasureStatus(operationId) === 'unknown' ? 'unknown' : 'accepted'
}

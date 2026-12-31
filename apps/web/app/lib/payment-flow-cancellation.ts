/**
 * Closed client for Billing's additive payment-flow cancellation contract.
 *
 * Cancelling a payment authority is the only way to switch providers, and a
 * Bitcoin flow can be settled out-of-band at any moment. The client therefore
 * never guesses: it sends an explicit, closed acknowledgement body and reports
 * only a failure code, which the panel words. Backend `detail`, problem titles,
 * identifiers, checkout URLs, client secrets and exception text are never
 * surfaced — a cancellation error must not become a data-leak surface.
 */
import type { BillingV2Fetch } from './billing-v2'

/** `unknown` covers a local state where the authoritative flow kind is not proven. */
export type PaymentFlowCancellationProvider = 'stripe' | 'btcpay' | 'unknown'

export type PaymentFlowCancellationFailure =
  | 'bitcoin-acknowledgement-required'
  | 'invalid-cancellation-request'
  | 'payment-reconciliation-required'
  | 'provider-cancellation-failed'
  | 'rate-limited'
  | 'unavailable'

export type PaymentFlowCancellationResult =
  | { cancelled: true; flowKind: string | null }
  | { cancelled: false; failure: Exclude<PaymentFlowCancellationFailure, 'rate-limited'> }
  | { cancelled: false; failure: 'rate-limited'; retryAfterMs: number }

/** Known (status, problem slug) pairs. Anything else uses the single generic fallback. */
const KNOWN_FAILURES: ReadonlyArray<readonly [number, string, Exclude<PaymentFlowCancellationFailure, 'rate-limited'>]> = [
  [400, 'bitcoin-cancellation-acknowledgement-required', 'bitcoin-acknowledgement-required'],
  [400, 'invalid-cancellation-request', 'invalid-cancellation-request'],
  [409, 'payment-reconciliation-required', 'payment-reconciliation-required'],
  // Deliberate refusals that keep the flow: held/not cancellable, a different
  // flow than the one displayed, and a flow still being finalized.
  [409, 'flow-not-cancellable', 'payment-reconciliation-required'],
  [409, 'payment-flow-changed', 'invalid-cancellation-request'],
  [409, 'flow-finalization-pending', 'invalid-cancellation-request'],
  [502, 'provider-cancellation-failed', 'provider-cancellation-failed'],
]

function failed(failure: Exclude<PaymentFlowCancellationFailure, 'rate-limited'>): PaymentFlowCancellationResult {
  return { cancelled: false, failure }
}

/**
 * The wait for a 429, derived exactly as billing-v2's `jsonOrThrow` derives
 * it (that module is not shared here): integer seconds or an HTTP date when
 * readable, otherwise a 15-minute fallback.
 */
function retryAfterMs(response: Response): number {
  const retryHeader = response.headers?.get('retry-after') ?? null
  const retryDelay = retryHeader === null ? NaN : /^\d+$/.test(retryHeader.trim())
    ? Number(retryHeader) * 1000 : Date.parse(retryHeader) - Date.now()
  return Number.isFinite(retryDelay) ? Math.max(0, retryDelay) : 15 * 60_000
}

/**
 * Reduce a Problem Details `type` to its trailing slug so the client is not
 * coupled to the absolute problem-type origin, and so `_` and `-` spellings of
 * the same server-owned error are treated identically.
 */
function problemSlug(value: unknown): string | null {
  if (typeof value !== 'string' || value === '') return null
  const tail = value.split(/[/#]/).filter(Boolean).pop()
  if (!tail) return null
  return tail.toLowerCase().replaceAll('_', '-')
}

function isObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

/**
 * Bitcoin cancellation asserts a fact only the user can know, so it is sent
 * only when the user acknowledged it locally. A card flow never carries the
 * assertion at all, and an unproven flow carries it only if the user
 * acknowledged it anyway.
 */
function cancellationBody(provider: PaymentFlowCancellationProvider, confirmNoBitcoinSent: boolean, expectedAuthorityId?: string): string {
  const body: Record<string, unknown> = {}
  if (provider !== 'stripe' && confirmNoBitcoinSent) body.confirmNoBitcoinSent = true
  // Present only when Billing's current-flow reply named the authority, so a
  // cancellation can never release a different flow than the one on screen.
  if (expectedAuthorityId) body.expectedAuthorityId = expectedAuthorityId
  return JSON.stringify(body)
}

export async function cancelPaymentFlow(params: {
  fetcher: BillingV2Fetch
  billingApiUrl: string
  provider: PaymentFlowCancellationProvider
  confirmNoBitcoinSent: boolean
  expectedAuthorityId?: string
}): Promise<PaymentFlowCancellationResult> {
  // A Bitcoin flow without a local acknowledgement is refused before any
  // request leaves the browser: the server would reject it anyway, and an
  // un-acknowledged attempt must never reach the provider.
  if (params.provider === 'btcpay' && params.confirmNoBitcoinSent !== true) {
    return failed('bitcoin-acknowledgement-required')
  }

  const { fetcher } = params

  let response: Response
  try {
    response = await fetcher(`${params.billingApiUrl.replace(/\/$/, '')}/subscription/payment-flows/cancel`, {
      method: 'POST',
      credentials: 'include',
      headers: { 'content-type': 'application/json' },
      body: cancellationBody(params.provider, params.confirmNoBitcoinSent, params.expectedAuthorityId),
    })
  } catch {
    return failed('unavailable')
  }
  // Classified on HTTP status alone: the fine limiter's Problem body, the
  // coarse limiter's Error body and an unparseable body are all the same refusal.
  if (response.status === 429) {
    return { cancelled: false, failure: 'rate-limited', retryAfterMs: retryAfterMs(response) }
  }
  let body: unknown
  try {
    body = await response.json()
  } catch {
    // Transport loss and unparseable replies are indistinguishable from the
    // client's side: neither proves the authority was released.
    return failed('unavailable')
  }

  if (!response.ok) {
    const slug = isObject(body) ? problemSlug(body.type) : null
    const known = KNOWN_FAILURES.find(([status, knownSlug]) => status === response.status && knownSlug === slug)
    return failed(known ? known[2] : 'unavailable')
  }

  if (!isObject(body)) return failed('unavailable')
  // Superseded draft #854: nothing is pending any more (an earlier attempt or
  // a provider webhook already retired it). The caller re-proves the current
  // flow and offer before any new payment can start, so this is resolved.
  if (response.status === 200 && body.cancelled === false && body.reason === 'no_active_flow') return { cancelled: true, flowKind: null }
  if (body.cancelled !== true) return failed('unavailable')
  return { cancelled: true, flowKind: typeof body.flowKind === 'string' ? body.flowKind : null }
}

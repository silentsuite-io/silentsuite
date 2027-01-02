import { BILLING_API_URL } from './config'
import type { BillingV2Fetch } from './billing-v2'

export function isReferralCode(value: unknown): value is string {
  return typeof value === 'string' && /^([A-Z2-7]{10}|[A-Z2-7]{16})$/.test(value)
}

/** The invite document hands off once, in this tab only. */
export function takeSignupInvite(): string {
  try {
    const key = 'silentsuite-signup-invite'
    const raw = sessionStorage.getItem(key)
    sessionStorage.removeItem(key)
    if (!raw) return ''
    const invite = JSON.parse(raw)
    return isReferralCode(invite?.code) && invite.expiresAt > Date.now() ? invite.code : ''
  } catch { return '' }
}

export function referralsAvailable() {
  return availability('availability')
}

export function affiliateAvailable() {
  return availability('affiliate-availability')
}

async function availability(path: string): Promise<boolean | null> {
  try {
    const response = await fetch(`${BILLING_API_URL}/referrals/${path}`, {
      cache: 'no-store', credentials: 'omit', redirect: 'error', referrerPolicy: 'no-referrer',
    })
    if (response.status === 404 || response.status === 410) return false
    if (!response.ok) return null
    return (await response.json())?.enabled === true
  } catch { return null }
}

export interface ReferralSummary {
  canApply?: boolean
  eligible: boolean
  code: string | null
  pendingCount: number
  earnedCount: number
}

export async function fetchReferralSummary(fetcher: BillingV2Fetch, create: boolean): Promise<ReferralSummary | null> {
  const response = await fetcher(`${BILLING_API_URL}/subscription/referrals${create ? '/code' : ''}`, {
    method: create ? 'POST' : 'GET', cache: 'no-store', credentials: 'include', redirect: 'error',
    referrerPolicy: 'no-referrer',
    ...(create ? { headers: { 'Content-Type': 'application/json' }, body: '{}' } : {}),
  })
  if (!response.ok) return null
  const body = await response.json()
  // Billing no longer limits referrals; older Billing still sends `cap`, which is ignored.
  if (typeof body?.eligible !== 'boolean'
    || !(body.code === null || (body.eligible && isReferralCode(body.code)))
    || !Number.isSafeInteger(body.pendingCount) || body.pendingCount < 0
    || !Number.isSafeInteger(body.earnedCount) || body.earnedCount < 0) return null
  return { ...(body.canApply === true && { canApply: true }), eligible: body.eligible, code: body.code, pendingCount: body.pendingCount, earnedCount: body.earnedCount }
}

// Settings › Experimental switch (per browser, off by default) for hosted invitations.
const EXPERIMENT_KEY = 'silentsuite-experimental-referrals-v1'

export function readReferralExperiment(): boolean {
  try {
    return localStorage.getItem(EXPERIMENT_KEY) === 'on'
  } catch {
    return false
  }
}

export function writeReferralExperiment(enabled: boolean): void {
  if (enabled) localStorage.setItem(EXPERIMENT_KEY, 'on')
  else localStorage.removeItem(EXPERIMENT_KEY)
  window.dispatchEvent(new Event('referral-experiment-change'))
}

type AffiliateReward = 'time'
export interface AffiliateSummary {
  reward: AffiliateReward | null
  code: string | null
  percent: number
  months: 3
  termsVersion: 2
  pendingMinor: number
  availableMinor: number
  reservedMinor: number
  paidMinor: number
  earnedMonths: number
  payoutEnabled: false
}

export async function fetchAffiliate(fetcher: BillingV2Fetch, reward?: AffiliateReward): Promise<AffiliateSummary | null> {
  const response = await fetcher(`${BILLING_API_URL}/subscription/affiliate`, {
    method: reward ? 'POST' : 'GET', cache: 'no-store', credentials: 'include', redirect: 'error',
    referrerPolicy: 'no-referrer',
    ...(reward ? { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ reward, termsVersion: 2 }) } : {}),
  })
  if (!response.ok) return null
  const body = await response.json()
  // Do not consent to an unknown revision or show an unverified invitation link.
  if (body?.termsVersion !== 2 || body.months !== 3 || body.payoutEnabled !== false
    || !Number.isSafeInteger(body.percent) || body.percent < 0 || body.percent > 100
    || (reward && reward !== body.reward)
    || !(body.reward === null && body.code === null
      || body.reward === 'time' && (isReferralCode(body.code) || (!reward && body.code === null)))
    || ![body.pendingMinor, body.availableMinor, body.reservedMinor, body.paidMinor, body.earnedMonths]
      .every(n => Number.isSafeInteger(n) && n >= 0)) return null
  return body
}

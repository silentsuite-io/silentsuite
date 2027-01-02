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

export async function invitationsAvailable(): Promise<boolean | null> {
  try {
    const response = await fetch(`${BILLING_API_URL}/referrals/affiliate-availability`, {
      cache: 'no-store', credentials: 'omit', redirect: 'error', referrerPolicy: 'no-referrer',
    })
    if (response.status === 404 || response.status === 410) return false
    if (!response.ok) return null
    return (await response.json())?.enabled === true
  } catch { return null }
}

/** True, false, or the open card payment that has to be cancelled before this account can use a code. */
export async function fetchCanApplyInvitation(fetcher: BillingV2Fetch): Promise<boolean | string> {
  const response = await fetcher(`${BILLING_API_URL}/subscription/referrals`, {
    method: 'GET', cache: 'no-store', credentials: 'include', redirect: 'error', referrerPolicy: 'no-referrer',
  })
  if (!response.ok) return false
  const body = await response.json()
  return body?.canApply === true || (typeof body?.cancelFirst === 'string' && /^[0-9a-f-]{36}$/.test(body.cancelFirst) && body.cancelFirst)
}

type InviteReward = 'time'
export interface InviteSummary {
  reward: InviteReward | null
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

export async function fetchInvite(fetcher: BillingV2Fetch, reward?: InviteReward): Promise<InviteSummary | null> {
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

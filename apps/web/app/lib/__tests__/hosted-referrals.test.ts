import { createHash } from 'node:crypto'
import { runInNewContext } from 'node:vm'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { GET } from '../../invite/route'
import { fetchCanApplyInvitation, invitationsAvailable, takeSignupInvite } from '../hosted-referrals'
import { createTranslator } from 'next-intl'
import messages from '@/messages/en.json'
import { annualOfferText } from '../annual-offer-presentation'

const { referralBenefitCopy } = annualOfferText(
  createTranslator({ locale: 'en', messages, namespace: 'PaymentPanel' }),
  createTranslator({ locale: 'en', messages, namespace: 'SignupPayment' }),
  'en',
)

const code = 'ABCDEFGHIJKLMNOP'
const storageKey = 'silentsuite-signup-invite'

describe('hosted customer invitations', () => {
  beforeEach(() => sessionStorage.clear())

  it('runs only the pinned inline script, strips the URL first and hands the code off once', async () => {
    const response = GET()
    expect(response.headers.get('referrer-policy')).toBe('no-referrer')
    const html = await response.text()
    const script = html.match(/<script>([\s\S]+?)<\/script>/)![1]
    expect(html).not.toMatch(/\bsrc=|https?:|<form/i)
    expect(response.headers.get('content-security-policy')).toContain(`default-src 'none'; script-src 'sha256-${createHash('sha256').update(script).digest('base64')}'`)
    const order: string[] = []
    const location = { hash: '#' + code, replace: (target: string) => order.push(target) }
    const history = { replaceState: (_state: unknown, _title: string, target: string) => order.push(target) }
    runInNewContext(script, {
      location, history, sessionStorage: {
        removeItem: (key: string) => sessionStorage.removeItem(key),
        setItem: (key: string, val: string) => { expect(order).toEqual(['/invite']); sessionStorage.setItem(key, val) },
      },
    })
    expect(order).toEqual(['/invite', '/signup'])
    expect(takeSignupInvite()).toBe(code)
    expect(takeSignupInvite()).toBe('')
    sessionStorage.setItem(storageKey, JSON.stringify({ code, expiresAt: Date.now() - 1 }))
    expect(takeSignupInvite()).toBe('')
    sessionStorage.setItem(storageKey, JSON.stringify({ code, expiresAt: Date.now() + 30_000 }))
    runInNewContext(script, { history, location: { ...location, hash: '#invalid' }, sessionStorage })
    expect(takeSignupInvite()).toBe('')
  })

  it('requires explicit public admission and reads it without account credentials', async () => {
    const fetcher = vi.fn(async () => Response.json({ enabled: true }))
    vi.stubGlobal('fetch', fetcher)
    try {
      expect(await invitationsAvailable()).toBe(true)
      expect(fetcher).toHaveBeenCalledWith(expect.stringMatching(/\/referrals\/affiliate-availability$/),
        expect.objectContaining({ cache: 'no-store', credentials: 'omit', referrerPolicy: 'no-referrer' }))
      fetcher.mockResolvedValueOnce(Response.json({ enabled: 'true' }))
      expect(await invitationsAvailable()).toBe(false)
      fetcher.mockResolvedValueOnce(new Response(null, { status: 404 }))
      expect(await invitationsAvailable()).toBe(false)
    } finally { vi.unstubAllGlobals() }
  })

  it('offers a code only when Billing says the account may still use one', async () => {
    const fetcher = vi.fn(async () => Response.json({ canApply: true }))
    expect(await fetchCanApplyInvitation(fetcher)).toBe(true)
    expect(fetcher).toHaveBeenCalledWith(expect.stringMatching(/\/subscription\/referrals$/),
      expect.objectContaining({ method: 'GET', credentials: 'include', cache: 'no-store' }))
    expect(await fetchCanApplyInvitation(async () => Response.json({ eligible: true }))).toBe(false)
    expect(await fetchCanApplyInvitation(async () => Response.json({ canApply: false, cancelFirst: 'javascript:alert(1)' }))).toBe(false)
    expect(await fetchCanApplyInvitation(async () => new Response(null, { status: 404 }))).toBe(false)
  })

  it('shows only the referral and paid-through date supplied by Billing', () => {
    expect(referralBenefitCopy({})).toBeNull()
    expect(referralBenefitCopy({ referralDays: 0 })).toBeNull()
    expect(referralBenefitCopy({ referralDays: 30, referralEntitlementEndsAt: '2028-03-01T00:00:00.000Z' }))
      .toContain('1 March 2028')
  })
})

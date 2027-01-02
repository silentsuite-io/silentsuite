import { describe, expect, it } from 'vitest'

import {
  buildSignupPageviewPayload,
  buildCheckoutReturnedPayload,
  buildInPageCheckoutReturnedPayload,
  buildPlanSelectedPayload,
  buildSubscriptionManagementEntryPayload,
  canonicalizeReferrer,
  completedPlanStep,
  sanitizedSignupPageUrl,
} from '../public-analytics'

const annualOffer = {
  planId: 'early_annual' as const,
  customerClass: 'early' as const,
  billingInterval: 'annual' as const,
  annualAmountMinor: 3600 as const,
  monthlyEquivalentMinor: 300 as const,
  currency: 'EUR' as const,
  providers: ['stripe', 'btcpay'] as ('stripe' | 'btcpay')[],
  offerRevision: 1,
  offerToken: 'signed-offer',
  expiresAt: '2026-08-11T12:10:00Z',
}

describe('public analytics privacy contract', () => {
  const signup = 'https://app.silentsuite.io/signup'

  it.each([
    ['?utm_source=mastodon&utm_medium=social&utm_campaign=c07&token=secret#private', '?utm_source=mastodon&utm_campaign=c07'],
    ['?utm_campaign=c60&utm_source=ads', '?utm_source=ads&utm_campaign=c60'],
    ['?utm_source=x&utm_campaign=beta-2026-q2', '?utm_source=twitter&utm_campaign=beta-2026-q2'],
    ['?utm_source=USER-48213&utm_campaign=beta-2026-q2', '?utm_campaign=beta-2026-q2'],
    ['?utm_source=max-2&utm_campaign=987654321', '?utm_source=max-2'],
    ['?utm_source=192_0_2_17', ''],
    ['?utm_source=customer--17&utm_campaign=192-0-2-17', ''],
    ['?utm_source=max-2026&utm_campaign=2026-12', '?utm_source=max-2026&utm_campaign=2026-12'],
    ['?utm_source=192.0.2.17&utm_campaign=mail.customer-123456', ''],
    ['?utm_campaign=Account_ID_17&utm_source=customer-2', ''],
    ['?utm_source=selfhst', '?utm_source=selfhst'],
    ['?utm_campaign=c01', '?utm_campaign=c01'],
    ['?utm_source=OpenAlternative.co&utm_campaign=Spring_Issue', '?utm_source=openalternative.co&utm_campaign=spring_issue'],
    // A bad value is dropped without taking the good one with it.
    ['?utm_source=user%40example.com&utm_campaign=c01', '?utm_campaign=c01'],
    // An affiliate link code never reaches analytics.
    ['?via=abcdefgh', ''],
    ['?utm_source=mastodon&via=abcdefgh', '?utm_source=mastodon'],
  ])('keeps only the source and link labels of %s', (search, kept) => {
    expect(sanitizedSignupPageUrl(signup + search)).toBe(signup + kept)
  })

  it.each([
    '?utm_source=mastodon%20', '?utm_source=two%20words', '?utm_source=mastodon&utm_source=mastodon', '?utm_campaign=c07&utm_campaign=c08',
    '?utm_source=user%40example.com&utm_campaign=550e8400-e29b-41d4-a716-446655440000', '?utm_source=soc%EF%BD%89al', '?utm_medium=social',
    `?utm_source=${'a'.repeat(65)}&utm_campaign=__proto__`,
  ])('drops repeated, free-text and identity-shaped labels in %s', (search) => {
    expect(sanitizedSignupPageUrl(signup + search)).toBe(signup)
  })

  it('tags only the signup page of the hosted app', () => {
    expect(sanitizedSignupPageUrl('https://app.silentsuite.io/signup/success?utm_source=mastodon&utm_campaign=c07')).toBe(`${signup}/success`)
    expect(sanitizedSignupPageUrl('https://example.test/signup?utm_source=mastodon&utm_campaign=c07')).toBe(signup)
  })

  it('sends a tagged pageview with the site it came from', () => {
    expect(buildSignupPageviewPayload(`${signup}?utm_source=reddit&utm_campaign=c02`, 'https://www.reddit.com/r/x')).toEqual({
      domain: 'app.silentsuite.io', name: 'pageview', url: `${signup}?utm_source=reddit&utm_campaign=c02`, referrer: 'https://www.reddit.com/',
    })
  })

  it.each([
    ['free', 'none', 'signed_in_free'],
    ['early_annual', 'active', 'signed_in_premium'],
    ['standard_annual', 'active', 'signed_in_premium'],
    ['early_annual', 'trialing_with_card', null],
    [null, 'trialing_no_card', null],
    ['self-hosted', 'active', null],
    ['historical-plan', 'active', null],
    ['free', 'active', null],
  ])('names the finished plan for %s with status %s', (planId, provisionedSubscriptionStatus, step) => {
    expect(completedPlanStep({ provisionedUser: { planId }, provisionedSubscriptionStatus })).toBe(step)
  })

  it('names no finished plan without a provisioned account', () => {
    for (const pending of [null, undefined, {}, { provisionedSubscriptionStatus: 'active' }]) expect(completedPlanStep(pending)).toBeNull()
  })

  it('strips all other query and fragment data from signup page URLs', () => {
    expect(
      sanitizedSignupPageUrl(
        'https://app.silentsuite.io/signup?utm_source=github&utm_medium=referral&utm_content=email@example.com&returnTo=%2Fcalendar#private',
      ),
    ).toBe('https://app.silentsuite.io/signup?utm_source=github')
  })

  it('uses the fixed signup registry URL instead of an arbitrary origin or nested path', () => {
    expect(sanitizedSignupPageUrl('https://previewapp.silentsuite.io/signup/plan?email=user@example.com#private')).toBe(
      'https://app.silentsuite.io/signup',
    )
    expect(sanitizedSignupPageUrl('https://evil.test/signup/customer@example.com')).toBe(
      'https://app.silentsuite.io/signup',
    )
  })

  it('builds the exact identity-free signup pageview payload without custom properties', () => {
    const payload = buildSignupPageviewPayload(
      'https://app.silentsuite.io/signup?utm_content=user@example.com&returnTo=/calendar',
      'https://github.com/silent-suite/silentsuite/issues/123?token=secret',
    )

    expect(payload).toEqual({
      domain: 'app.silentsuite.io',
      name: 'pageview',
      url: 'https://app.silentsuite.io/signup',
      referrer: 'https://github.com/',
    })
    expect(payload).not.toHaveProperty('props')
    expect(Object.keys(payload)).toEqual(['domain', 'name', 'url', 'referrer'])
  })

  it('reports no source for a return from a payment provider', () => {
    expect(buildSignupPageviewPayload(`${signup}/success`, 'https://pay.example/session')).not.toHaveProperty('referrer')
  })

  it('sends the fixed Google referrer for a recognized regional Google source', () => {
    const payload = buildSignupPageviewPayload(
      'https://app.silentsuite.io/signup',
      'https://www.google.co.uk/search?q=silentsuite',
    )

    expect(payload).toEqual({
      domain: 'app.silentsuite.io',
      name: 'pageview',
      url: 'https://app.silentsuite.io/signup',
      referrer: 'https://www.google.com/',
    })
    expect(payload).not.toHaveProperty('props')
  })

  it.each([
    'https://app.silentsuite.io/signup?utm_source=paid&utm_medium=cpc&utm_campaign=beta-2026-q2',
    'https://app.silentsuite.io/signup?utm_source=github',
  ])('never attaches campaign properties to the baseline pageview for %s', (rawUrl) => {
    expect(buildSignupPageviewPayload(rawUrl, '')).not.toHaveProperty('props')
  })

  it.each([
    ['https://www.bing.com/search?q=silentsuite', 'https://www.bing.com/'],
    ['https://duckduckgo.com/?q=silentsuite', 'https://duckduckgo.com/'],
    ['https://search.brave.com/search?q=silentsuite', 'https://search.brave.com/'],
    ['https://www.ecosia.org/search?q=silentsuite', 'https://www.ecosia.org/'],
    ['https://t.co/opaque-id', 'https://x.com/'],
    ['https://old.reddit.com/r/privacy/comments/1/opaque', 'https://www.reddit.com/'],
    ['https://redd.it/opaque-id', 'https://www.reddit.com/'],
    ['https://github.com/silent-suite/silentsuite', 'https://github.com/'],
    ['https://mastodon.social/@silent/opaque', 'https://mastodon.social/'],
    ['https://bsky.app/profile/example/post/opaque', 'https://bsky.app/'],
    ['https://alternativeto.net/software/silentsuite/', 'https://alternativeto.net/'],
    ['https://www.privacyguides.org/en/tools/', 'https://www.privacyguides.org/'],
    ['https://news.ycombinator.com/item?id=1', 'https://news.ycombinator.com/'],
  ])('maps recognized source %s to its fixed Plausible referrer', (raw, referrer) => {
    expect(canonicalizeReferrer(raw)).toBe(referrer)
  })

  it.each([
    ['https://forum.example/thread/1?email=user@example.com#private', 'https://forum.example/'],
    ['http://www.LinuxNews.de/2026/12/post', 'https://www.linuxnews.de/'],
    ['https://google.com.evil.example/search', 'https://google.com.evil.example/'],
    ['https://xn--googl-fsa.com/search', 'https://xn--googl-fsa.com/'],
    ['android-app://com.example.reader', 'android-app://com.example.reader/'],
  ])('reports any other source %s as its bare origin or package', (raw, referrer) => {
    expect(canonicalizeReferrer(raw)).toBe(referrer)
    expect(canonicalizeReferrer(referrer)).toBe(referrer)
  })

  it.each([
    '', 'not a url', 'https://gοogle.com/search', 'https://ｇoogle.com/search',
    'https://google。com/search', 'https://google%E3%80%82com/search', 'https://google%2ecom/search',
    'https:///google%2ecom/search', 'https:////google%2ecom/search',
    'https:google%2ecom/search', 'https:google%E3%80%82com/search', 'https:github.com:443/private',
    'https://.github.com/private', 'https://a..github.com/private',
    'https://-a.github.com/private', 'https://a-.github.com/private',
    'https://user:password@github.com/private', 'https://github.com:443/private',
    ' https://github.com:443/private', 'https://github.com:443\\private', 'https://127.0.0.1/private',
    'https://dev.localhost/', 'https://wiki.corp/', 'https://files.private/',
    'https://localhost/private', 'https://intranet/private', 'https://nas.local/', 'http://cloud.home.arpa/x', 'https://router.lan/', 'android-app://com.example.reader/user', 'ftp://github.com/private', 'javascript://github.com/private',
  ])('omits the referrer for malformed input, ports, credentials and IPs %s', (raw) => {
    expect(canonicalizeReferrer(raw)).toBeUndefined()
    expect(buildSignupPageviewPayload('https://app.silentsuite.io/signup', raw)).not.toHaveProperty('referrer')
  })

  it('creates only fixed commercial-funnel event payloads', () => {
    expect(buildPlanSelectedPayload(annualOffer)).toEqual({
      domain: 'app.silentsuite.io', name: 'Plan Selected', url: 'https://app.silentsuite.io/signup', props: { plan_id: 'early_annual', customer_class: 'early', billing_interval: 'annual', annual_amount_minor: 3600, monthly_equivalent_minor: 300, currency: 'EUR' },
    })
    expect(buildCheckoutReturnedPayload('cancelled', 'btcpay')).toEqual({
      domain: 'app.silentsuite.io', name: 'Checkout Returned', url: 'https://app.silentsuite.io/signup/cancel', props: { outcome: 'cancelled', payment_method: 'btcpay' },
    })
    expect(buildInPageCheckoutReturnedPayload('stripe')).toEqual({
      domain: 'app.silentsuite.io', name: 'Checkout Returned', url: 'https://app.silentsuite.io/signup', props: { outcome: 'returned', payment_method: 'stripe' },
    })
    expect(buildSubscriptionManagementEntryPayload()).toEqual({
      domain: 'app.silentsuite.io', name: 'Subscription Management Entry', url: 'https://app.silentsuite.io/settings/subscription', props: { surface: 'subscription_settings' },
    })
  })
})

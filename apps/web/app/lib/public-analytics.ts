import type { AnnualOffer } from './billing-v2'
import { annualOfferAnalyticsDimensions, type AnnualOfferAnalyticsDimensions } from './annual-offer-presentation'

// The fixed channel and link labels a signup page address may keep in its pageview,
// the same list silentsuite.io uses. Matching is exact and anything else is dropped,
// so no free text, person or account can be named here.
export const CAMPAIGN_SOURCES = [
  'selfhst', 'x', 'twitter', 'hacker-news', 'lobsters', 'reddit', 'alternativeto', 'product-hunt',
  'privacytools', 'indie-media', 'privacy-media', 'silent-suite', 'mastodon', 'nostr', 'bluesky', 'lemmy', 'ads',
] as const
export const CAMPAIGN_NAMES = [
  'beta-2026-q2',
  'c01', 'c02', 'c03', 'c04', 'c05', 'c06', 'c07', 'c08', 'c09', 'c10', 'c11', 'c12',
  'c13', 'c14', 'c15', 'c16', 'c17', 'c18', 'c19', 'c20', 'c21', 'c22', 'c23', 'c24',
  'c25', 'c26', 'c27', 'c28', 'c29', 'c30', 'c31', 'c32', 'c33', 'c34', 'c35', 'c36',
  'c37', 'c38', 'c39', 'c40', 'c41', 'c42', 'c43', 'c44', 'c45', 'c46', 'c47', 'c48',
  'c49', 'c50', 'c51', 'c52', 'c53', 'c54', 'c55', 'c56', 'c57', 'c58', 'c59', 'c60',
] as const

// Baseline pageviews are deliberately property-free: a Plausible site property
// allowlist can discard every pageview that carries an unapproved custom property,
// so a recognized label stays in the page address, with no custom props.
export function taggedSignupUrl(source: string | undefined, campaign: string | undefined): string {
  const tags: string[] = []
  // One name for X, as on silentsuite.io.
  if (source) tags.push(`utm_source=${source === 'x' ? 'twitter' : source}`)
  if (campaign) tags.push(`utm_campaign=${campaign}`)
  return `https://app.silentsuite.io/signup${tags.length ? `?${tags.join('&')}` : ''}`
}

export type SignupPageviewPayload = {
  domain: 'app.silentsuite.io'
  name: 'pageview'
  url: string
  referrer?: CanonicalReferrer
}

export const SIGNUP_ANALYTICS_PATHS = ['/signup', '/signup/pending-payment', '/signup/success', '/signup/cancel'] as const
type SignupAnalyticsPath = typeof SIGNUP_ANALYTICS_PATHS[number]

export type PaymentMethod = 'stripe' | 'btcpay' | 'unknown'
export type CheckoutOutcome = 'returned' | 'cancelled' | 'failed' | 'pending'
export const CANONICAL_REFERRERS = [
  'https://www.google.com/',
  'https://www.bing.com/',
  'https://duckduckgo.com/',
  'https://search.brave.com/',
  'https://www.ecosia.org/',
  'https://x.com/',
  'https://www.reddit.com/',
  'https://github.com/',
  'https://mastodon.social/',
  'https://bsky.app/',
  'https://alternativeto.net/',
  'https://www.privacyguides.org/',
  'https://news.ycombinator.com/',
] as const
export type CanonicalReferrer = typeof CANONICAL_REFERRERS[number]

// Fixed hosted signup milestones, in funnel order. Values name a step only; they
// never carry an email, an identifier, an error or a form value. A finished signup
// sends `completed` and, when it is Free or Premium paid upfront, the matching value.
// Both only say what the browser finished; neither confirms a payment.
export const SIGNUP_STEPS = ['verification_requested', 'email_verified', 'plan_shown', 'account_created', 'completed', 'completed_free', 'completed_premium'] as const
export type SignupStep = typeof SIGNUP_STEPS[number]
// A paid signup can finish on the page the payment provider returns to (card
// after a 3DS redirect, every Bitcoin payment), so its last milestones may
// be recorded there too. Every other milestone happens only on /signup.
export const SIGNUP_PAYMENT_RETURN_PATHS = ['/signup/success', '/signup/pending-payment'] as const
export const SIGNUP_PAYMENT_RETURN_STEPS = ['account_created', 'completed', 'completed_premium'] as const satisfies readonly SignupStep[]
export type SignupStepPath = '/signup' | typeof SIGNUP_PAYMENT_RETURN_PATHS[number]
type PlanSelectedPayload = {
  domain: 'app.silentsuite.io'
  name: 'Plan Selected'
  url: 'https://app.silentsuite.io/signup'
  props: AnnualOfferAnalyticsDimensions
}
type CheckoutInitiatedPayload = {
  domain: 'app.silentsuite.io'
  name: 'Checkout Initiated'
  url: 'https://app.silentsuite.io/signup'
  props: AnnualOfferAnalyticsDimensions & { payment_method: Exclude<PaymentMethod, 'unknown'> }
}
type CheckoutReturnedPayload = {
  domain: 'app.silentsuite.io'
  name: 'Checkout Returned'
  url: 'https://app.silentsuite.io/signup/pending-payment' | 'https://app.silentsuite.io/signup/success' | 'https://app.silentsuite.io/signup/cancel'
  props: { outcome: CheckoutOutcome, payment_method: PaymentMethod }
} | {
  // A card confirmed in Stripe's own dialog and a Bitcoin payment the page saw
  // settle both finish on /signup, with no navigation to a return page.
  domain: 'app.silentsuite.io'
  name: 'Checkout Returned'
  url: 'https://app.silentsuite.io/signup'
  props: { outcome: 'returned', payment_method: Exclude<PaymentMethod, 'unknown'> }
}
type SubscriptionManagementEntryPayload = {
  domain: 'app.silentsuite.io'
  name: 'Subscription Management Entry'
  url: 'https://app.silentsuite.io/settings/subscription'
  props: { surface: 'subscription_settings' }
}
type SignupStepPayload = {
  domain: 'app.silentsuite.io'
  name: 'Signup Step'
  url: `https://app.silentsuite.io${SignupStepPath}`
  props: { step: SignupStep }
}
export type CommercialEventPayload = PlanSelectedPayload | CheckoutInitiatedPayload | CheckoutReturnedPayload | SubscriptionManagementEntryPayload | SignupStepPayload

// A repeated key is ambiguous and dropped; case and encoding variants do not match.
function listedValue(params: URLSearchParams, key: string, allowed: readonly string[]): string | undefined {
  const values = params.getAll(key)
  return values.length === 1 && allowed.includes(values[0]) ? values[0] : undefined
}

export function sanitizedSignupPageUrl(rawUrl: string): string {
  const current = new URL(rawUrl)
  if (current.origin === 'https://app.silentsuite.io' && current.pathname === '/signup') {
    return taggedSignupUrl(
      listedValue(current.searchParams, 'utm_source', CAMPAIGN_SOURCES),
      listedValue(current.searchParams, 'utm_campaign', CAMPAIGN_NAMES),
    )
  }
  const path: SignupAnalyticsPath = SIGNUP_ANALYTICS_PATHS.includes(current.pathname as SignupAnalyticsPath)
    ? current.pathname as SignupAnalyticsPath
    : '/signup'
  return `https://app.silentsuite.io${path}`
}

function hostMatches(host: string, domain: string): boolean {
  return host === domain || host.endsWith(`.${domain}`)
}

const GOOGLE_SEARCH_DOMAINS = [
  'google.com', 'google.co.uk', 'google.de', 'google.fr', 'google.nl', 'google.be',
  'google.ch', 'google.at', 'google.ca', 'google.com.au', 'google.co.nz', 'google.ie',
  'google.es', 'google.it', 'google.pt', 'google.se', 'google.no', 'google.dk',
  'google.fi', 'google.pl', 'google.cz', 'google.co.jp', 'google.co.kr', 'google.co.in',
  'google.com.br', 'google.com.mx', 'google.co.za',
] as const

function hasNonCanonicalRawSyntax(raw: string): boolean {
  return /[\u0000-\u0020\u007f\\]/.test(raw)
}

function rawHttpAuthority(raw: string): string | undefined {
  return raw.match(/^https?:\/\/([^/?#]+)(?:[/?#]|$)/i)?.[1]
}

function hasExplicitPort(raw: string): boolean {
  const authority = rawHttpAuthority(raw)
  return authority ? /:\d*$/.test(authority) : false
}

function isCanonicalDnsAuthority(authority: string): boolean {
  return authority.length <= 253 && authority.split('.').every(
    (label) => label.length >= 1
      && label.length <= 63
      && /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/i.test(label),
  )
}

function hasNonCanonicalAuthoritySyntax(raw: string): boolean {
  const authority = rawHttpAuthority(raw)
  return !authority || !isCanonicalDnsAuthority(authority)
}

export function canonicalizeReferrer(raw: string): CanonicalReferrer | undefined {
  if (!raw) return undefined
  if (hasNonCanonicalRawSyntax(raw)) return undefined
  try {
    const url = new URL(raw)
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return undefined
    const host = url.hostname.toLowerCase()
    if (url.username || url.password || hasExplicitPort(raw) || hasNonCanonicalAuthoritySyntax(raw) || host === 'localhost' || host.includes(':') || /^\d+(?:\.\d+){3}$/.test(host) || host.includes('xn--')) return undefined
    if (GOOGLE_SEARCH_DOMAINS.some((domain) => hostMatches(host, domain))) return 'https://www.google.com/'
    if (hostMatches(host, 'bing.com')) return 'https://www.bing.com/'
    if (hostMatches(host, 'duckduckgo.com')) return 'https://duckduckgo.com/'
    if (hostMatches(host, 'search.brave.com')) return 'https://search.brave.com/'
    if (hostMatches(host, 'ecosia.org')) return 'https://www.ecosia.org/'
    if (hostMatches(host, 'x.com') || hostMatches(host, 'twitter.com') || host === 't.co') return 'https://x.com/'
    if (hostMatches(host, 'reddit.com') || host === 'redd.it') return 'https://www.reddit.com/'
    if (hostMatches(host, 'github.com')) return 'https://github.com/'
    if (host === 'mastodon.social') return 'https://mastodon.social/'
    if (hostMatches(host, 'bsky.app')) return 'https://bsky.app/'
    if (hostMatches(host, 'alternativeto.net')) return 'https://alternativeto.net/'
    if (hostMatches(host, 'privacyguides.org')) return 'https://www.privacyguides.org/'
    if (host === 'news.ycombinator.com') return 'https://news.ycombinator.com/'
    return undefined
  } catch {
    return undefined
  }
}

export function buildSignupPageviewPayload(rawUrl: string, rawReferrer: string): SignupPageviewPayload {
  const url = sanitizedSignupPageUrl(rawUrl)
  // The label already names the channel; without a referrer the relay's list stays short.
  const referrer = url.includes('?') ? undefined : canonicalizeReferrer(rawReferrer)
  return {
    domain: 'app.silentsuite.io',
    name: 'pageview',
    url,
    ...(referrer ? { referrer } : {}),
  }
}

export function buildPlanSelectedPayload(offer: AnnualOffer): PlanSelectedPayload {
  return { domain: 'app.silentsuite.io', name: 'Plan Selected', url: 'https://app.silentsuite.io/signup', props: annualOfferAnalyticsDimensions(offer) }
}

export function buildCheckoutInitiatedPayload(offer: AnnualOffer, paymentMethod: Exclude<PaymentMethod, 'unknown'>): CheckoutInitiatedPayload {
  return { domain: 'app.silentsuite.io', name: 'Checkout Initiated', url: 'https://app.silentsuite.io/signup', props: { ...annualOfferAnalyticsDimensions(offer), payment_method: paymentMethod } }
}

export function buildCheckoutReturnedPayload(outcome: CheckoutOutcome, paymentMethod: PaymentMethod): CheckoutReturnedPayload {
  const url = outcome === 'cancelled'
    ? 'https://app.silentsuite.io/signup/cancel'
    : outcome === 'pending'
      ? 'https://app.silentsuite.io/signup/pending-payment'
      : 'https://app.silentsuite.io/signup/success'
  return { domain: 'app.silentsuite.io', name: 'Checkout Returned', url, props: { outcome, payment_method: paymentMethod } }
}

export function buildInPageCheckoutReturnedPayload(paymentMethod: Exclude<PaymentMethod, 'unknown'>): CheckoutReturnedPayload {
  return { domain: 'app.silentsuite.io', name: 'Checkout Returned', url: 'https://app.silentsuite.io/signup', props: { outcome: 'returned', payment_method: paymentMethod } }
}

export function buildSubscriptionManagementEntryPayload(): SubscriptionManagementEntryPayload {
  return { domain: 'app.silentsuite.io', name: 'Subscription Management Entry', url: 'https://app.silentsuite.io/settings/subscription', props: { surface: 'subscription_settings' } }
}

export function buildSignupStepPayload(step: SignupStep, path: SignupStepPath = '/signup'): SignupStepPayload {
  return { domain: 'app.silentsuite.io', name: 'Signup Step', url: `https://app.silentsuite.io${path}`, props: { step } }
}

/**
 * The plan a finished hosted signup ended on. Billing's own signup answer decides,
 * so a trial, a custom server or an older plan gets no value.
 */
export function completedPlanStep(pending: { provisionedUser?: { planId: string | null }; provisionedSubscriptionStatus?: string } | null | undefined): SignupStep | null {
  const planId = pending?.provisionedUser?.planId
  const status = pending?.provisionedSubscriptionStatus
  if (planId === 'free' && status === 'none') return 'completed_free'
  if ((planId === 'early_annual' || planId === 'standard_annual') && status === 'active') return 'completed_premium'
  return null
}

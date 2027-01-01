import type { AnnualOffer } from './billing-v2'
import { annualOfferAnalyticsDimensions, type AnnualOfferAnalyticsDimensions } from './annual-offer-presentation'

// The source and link labels a signup page address may keep in its pageview, by the
// same rules as silentsuite.io. A value has to look like a label: email addresses,
// UUIDs and free text do not match and are dropped.
const CAMPAIGN_LABEL = /^[a-z0-9][a-z0-9._-]{0,63}$/
const CAMPAIGN_ID = /[0-9a-f]{8}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{12}/
// Keep numbered campaigns and partner names, but drop numbers, IPv4 shapes and labelled account IDs.
const CAMPAIGN_RECIPIENT = /^\d+$|(?:^|[._-])(?:\d{1,3}(?:[._-]\d{1,3}){3}(?:$|[._-])|(?:user|uid|account|acct|customer|client|member|subscriber|recipient|contact|profile|id)[._-]*(?:id[._-]*)?\d)/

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
  referrer?: string
}

export const SIGNUP_ANALYTICS_PATHS = ['/signup', '/signup/pending-payment', '/signup/success', '/signup/cancel'] as const
type SignupAnalyticsPath = typeof SIGNUP_ANALYTICS_PATHS[number]

export type PaymentMethod = 'stripe' | 'btcpay' | 'unknown'
export type CheckoutOutcome = 'returned' | 'cancelled' | 'failed' | 'pending'
// Fixed hosted signup milestones, in funnel order. Values name a step only; they
// never carry an email, an identifier, an error or a form value. A finished signup
// sends `signed_in` and, for Free or prepaid Premium, the matching plan step.
// The retired `completed` series also counted unsuccessful sign-in attempts.
// These steps describe browser sign-in. They do not confirm payment.
export const SIGNUP_STEPS = ['verification_requested', 'email_verified', 'plan_shown', 'account_created', 'signed_in', 'signed_in_free', 'signed_in_premium'] as const
export type SignupStep = typeof SIGNUP_STEPS[number]
// A paid signup can finish on the page the payment provider returns to (card
// after a 3DS redirect, every Bitcoin payment), so its last milestones may
// be recorded there too. Every other milestone happens only on /signup.
export const SIGNUP_PAYMENT_RETURN_PATHS = ['/signup/success', '/signup/pending-payment'] as const
export const SIGNUP_PAYMENT_RETURN_STEPS = ['account_created', 'signed_in', 'signed_in_premium'] as const satisfies readonly SignupStep[]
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

// A repeated key is ambiguous and dropped.
function campaignLabel(params: URLSearchParams, key: string): string | undefined {
  const values = params.getAll(key)
  if (values.length !== 1) return undefined
  const value = values[0].toLowerCase()
  return CAMPAIGN_LABEL.test(value) && !CAMPAIGN_ID.test(value) && !CAMPAIGN_RECIPIENT.test(value) ? value : undefined
}

export function sanitizedSignupPageUrl(rawUrl: string): string {
  const current = new URL(rawUrl)
  if (current.origin === 'https://app.silentsuite.io' && current.pathname === '/signup') {
    return taggedSignupUrl(
      campaignLabel(current.searchParams, 'utm_source'),
      campaignLabel(current.searchParams, 'utm_campaign'),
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

// Exclude IP addresses, single-label hosts and the listed private network suffixes.
const SITE_REFERRER = /^https:\/\/(?!.*\.(?:local|localhost|localdomain|lan|internal|corp|private|home|home\.arpa)\/$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z](?:[a-z0-9-]{0,61}[a-z0-9])\/$/
const APP_REFERRER = /^android-app:\/\/[A-Za-z][A-Za-z0-9_]*(?:\.[A-Za-z0-9_]+)+\/?$/

/**
 * The site or Android app a visit came from: a bare origin or package, never a path,
 * query, credential, port or IP address. Services with several domains share one origin.
 */
export function canonicalizeReferrer(raw: string): string | undefined {
  if (!raw) return undefined
  if (hasNonCanonicalRawSyntax(raw)) return undefined
  if (APP_REFERRER.test(raw)) return raw.endsWith('/') ? raw : `${raw}/`
  try {
    const url = new URL(raw)
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return undefined
    const host = url.hostname.toLowerCase()
    if (url.username || url.password || hasExplicitPort(raw) || hasNonCanonicalAuthoritySyntax(raw)) return undefined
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
    const origin = `https://${host}/`
    return SITE_REFERRER.test(origin) ? origin : undefined
  } catch {
    return undefined
  }
}

export function buildSignupPageviewPayload(rawUrl: string, rawReferrer: string): SignupPageviewPayload {
  const url = sanitizedSignupPageUrl(rawUrl)
  // The other pages are reached from a payment provider, which is not where the visit came from.
  const referrer = new URL(url).pathname === '/signup' ? canonicalizeReferrer(rawReferrer) : undefined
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
  if (planId === 'free' && status === 'none') return 'signed_in_free'
  if ((planId === 'early_annual' || planId === 'standard_annual') && status === 'active') return 'signed_in_premium'
  return null
}

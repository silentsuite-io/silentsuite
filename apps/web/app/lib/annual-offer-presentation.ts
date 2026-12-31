import { useLocale, useTranslations } from 'next-intl'
import type { AnnualDisclosure, AnnualOffer, AnnualProvider, ReferralBenefit } from './billing-v2'

/**
 * Presentation-only helpers for the signed annual offer.  The public client
 * never substitutes a customer class, price, interval, or provider list.
 */
function formatMinorAmount(amountMinor: number, currency: string, locale: string): string {
  return new Intl.NumberFormat(locale === 'en' ? 'en-US' : locale, {
    style: 'currency',
    currency,
  }).format(amountMinor / 100)
}

/** Whole-euro amounts drop the ".00" where a plan is advertised; cents still show when present. */
export function wholeEuros(amountMinor: number, currency: string, locale = 'en-US') {
  return new Intl.NumberFormat(locale, { style: 'currency', currency, minimumFractionDigits: amountMinor % 100 ? 2 : 0 }).format(amountMinor / 100)
}

export function annualOfferClassLabel(offer: AnnualOffer): string {
  return offer.customerClass === 'early' ? 'Early Adopter' : 'Standard'
}

type PanelText = ReturnType<typeof useTranslations<'PaymentPanel'>>
type SignupText = ReturnType<typeof useTranslations<'SignupPayment'>>

/**
 * Wording for a signed offer or disclosure in the reader's language. Amounts are
 * always the signed ones; benefit wording follows the signed rule and never promises
 * an unconditional bonus for the account profile. The prepaid account wording
 * mirrors Billing settlement: a running subscription period is extended from
 * its end without a bonus; otherwise 7-day-trial accounts keep the remaining
 * trial plus 14 days before the year.
 */
export function annualOfferText(t: PanelText, signup: SignupText, locale: string) {
  const amount = (minor: number, currency: string) => formatMinorAmount(minor, currency, locale)
  const guarantee = (disclosure: AnnualDisclosure): string[] => disclosure.refundWindowDays !== 14 ? []
    : [t('guarantee'), ...(disclosure.periodEndRule === 'account_confirmation_rules_v1' ? [t('guarantee30')] : [])]

  const annualOfferPlanLabel = (offer: AnnualOffer) => t('plan', { plan: offer.customerClass })
  const annualOfferAnnualLabel = (offer: AnnualOffer) => t('perYear', { amount: amount(offer.annualAmountMinor, offer.currency) })
  const annualOfferMonthlyLabel = (offer: AnnualOffer) => t('perMonth', { amount: amount(offer.monthlyEquivalentMinor, offer.currency) })
  const annualOfferRenewalCopy = (offer: AnnualOffer) => t('renewal', { year: annualOfferAnnualLabel(offer), month: annualOfferMonthlyLabel(offer) })

  const referralBenefitCopy = (benefit?: ReferralBenefit | null): string | null => {
    if (benefit?.referralDays !== 30) return null
    if (!benefit.referralEntitlementEndsAt) return signup('referral')
    const date = new Intl.DateTimeFormat(locale === 'en' ? 'en-GB' : locale, { dateStyle: 'long', timeZone: 'UTC' }).format(new Date(benefit.referralEntitlementEndsAt))
    return `${signup('referral')} ${signup('referralEnds', { date })}`
  }

  /** Amount charged now under a signed disclosure; never today's offer. */
  const formatDisclosureAmount = (disclosure: AnnualDisclosure) => amount(disclosure.firstChargeAmountMinor, disclosure.currency)

  /** Customer-facing terms rendered only from a signed disclosure. */
  const annualTermsCopy = (disclosure: AnnualDisclosure): string => {
    const first = formatDisclosureAmount(disclosure)
    return [
      disclosure.prepaid
        ? t('termsPrepaid', { amount: amount(disclosure.annualAmountMinor, disclosure.currency) })
        : disclosure.renewalAmountMinor === null
          ? t('termsNow', { amount: first })
          : t('termsYearly', { amount: first, renewal: amount(disclosure.renewalAmountMinor, disclosure.currency) }),
      ...(disclosure.periodEndRule === 'account_confirmation_rules_v1'
        ? [t(disclosure.prepaid ? 'accountPrepaid' : 'accountCard')]
        : disclosure.bonusDays === 14 ? [t('termsBonus')] : []),
      ...(disclosure.refundWindowDays === 30 ? [t('refund30')] : guarantee(disclosure)),
    ].join(' ')
  }

  /** Compact existing-account payment summary; never changes the signed terms. */
  const compactAnnualPaymentCopy = (disclosure: AnnualDisclosure): string => {
    if (disclosure.kind !== 'prepaid' && disclosure.kind !== 'charge_now') return annualTermsCopy(disclosure)
    const charge = disclosure.kind === 'prepaid'
      ? t('prepaid', { amount: amount(disclosure.annualAmountMinor, disclosure.currency) })
      : disclosure.autoRenew && disclosure.renewalAmountMinor !== null
        ? t('nowRenews', { amount: formatDisclosureAmount(disclosure), renewal: amount(disclosure.renewalAmountMinor, disclosure.currency) })
        : t('nowOnce', { amount: formatDisclosureAmount(disclosure) })
    return [charge, ...guarantee(disclosure)].join(' ')
  }

  return {
    annualOfferPlanLabel,
    annualOfferAnnualLabel,
    annualOfferMonthlyLabel,
    annualOfferRenewalCopy,
    annualTermsCopy,
    compactAnnualPaymentCopy,
    formatAnnualOfferAmount: (offer: AnnualOffer) => amount(offer.annualAmountMinor, offer.currency),
    formatDisclosureAmount,
    referralBenefitCopy,
  }
}

export function useAnnualOfferText() {
  return annualOfferText(useTranslations('PaymentPanel'), useTranslations('SignupPayment'), useLocale())
}

export function isAnnualOfferProviderAvailable(
  offer: AnnualOffer,
  provider: AnnualProvider,
  globallyEnabled = true,
): boolean {
  return globallyEnabled && offer.providers.includes(provider)
}

export type AnnualOfferAnalyticsDimensions = {
  plan_id: AnnualOffer['planId']
  customer_class: AnnualOffer['customerClass']
  billing_interval: AnnualOffer['billingInterval']
  annual_amount_minor: AnnualOffer['annualAmountMinor']
  monthly_equivalent_minor: AnnualOffer['monthlyEquivalentMinor']
  currency: AnnualOffer['currency']
}

/** Deliberately excludes offerToken, requestId, and other linkable authority. */
export function annualOfferAnalyticsDimensions(offer: AnnualOffer): AnnualOfferAnalyticsDimensions {
  return {
    plan_id: offer.planId,
    customer_class: offer.customerClass,
    billing_interval: offer.billingInterval,
    annual_amount_minor: offer.annualAmountMinor,
    monthly_equivalent_minor: offer.monthlyEquivalentMinor,
    currency: offer.currency,
  }
}

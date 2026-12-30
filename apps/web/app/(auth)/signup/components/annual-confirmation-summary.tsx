import { useFormatter, useLocale, useTranslations } from 'next-intl'
import type { AnnualDisclosure, ReferralBenefit } from '@/app/lib/billing-v2'

/** Server-disclosed instant as a UTC calendar day, DD.MM.YYYY; null when absent or unparsable so no date is invented. */
const chargeDay = (value: string | null): string | null => {
  if (!value) return null
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return null
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${pad(date.getUTCDate())}.${pad(date.getUTCMonth() + 1)}.${date.getUTCFullYear()}`
}

/** Payment wording and prices in the reader's language, from the server disclosure only. */
export function useAnnualPaymentText() {
  const t = useTranslations('SignupPayment')
  const format = useFormatter()
  const locale = useLocale()
  const money = (minor: number) => format.number(minor / 100, { style: 'currency', currency: 'EUR' })
  return {
    money,
    /** Label for retrying a payment start that did not complete for the same claim. */
    retryAction: (disclosure: AnnualDisclosure) => t(disclosure.kind === 'card_trial' ? 'retryCardSetup'
      : disclosure.kind === 'charge_now' ? 'retryCard'
        : disclosure.kind === 'prepaid' ? 'retryCrypto' : 'toWorkspace'),
    cardSubmitLabel: (disclosure: AnnualDisclosure) => disclosure.kind === 'card_trial'
      ? t('startTrial') : t('payNow', { amount: money(disclosure.firstChargeAmountMinor) }),
    /** One line stating what continuing does on the no-card path; it is the only mutation there. */
    noCardConsequence: (disclosure: AnnualDisclosure) => disclosure.kind === 'no_auto_charge' ? t('noCard') : null,
    referral: (benefit?: ReferralBenefit | null) => {
      if (benefit?.referralDays !== 30) return null
      if (!benefit.referralEntitlementEndsAt) return t('referral')
      const date = new Intl.DateTimeFormat(locale === 'en' ? 'en-GB' : locale, { dateStyle: 'long', timeZone: 'UTC' }).format(new Date(benefit.referralEntitlementEndsAt))
      return `${t('referral')} ${t('referralEnds', { date })}`
    },
  }
}

/**
 * Concise customer terms beside the payable controls. Only the server
 * disclosure kind determines whether, when and how much the next step charges.
 */
export function AnnualTermsSummary({ disclosure }: { disclosure: AnnualDisclosure }) {
  const t = useTranslations('SignupPayment')
  const { money, noCardConsequence } = useAnnualPaymentText()
  if (disclosure.kind === 'no_auto_charge') {
    return <p className="text-sm text-[rgb(var(--muted))]">{noCardConsequence(disclosure)}</p>
  }
  const amount = money(disclosure.firstChargeAmountMinor)
  if (disclosure.kind === 'card_trial') {
    const date = chargeDay(disclosure.firstChargeAt)
    return <p className="text-sm text-[rgb(var(--muted))]">{t('cardTrial', { hasDate: date ? 'yes' : 'no', date: date ?? '', amount })}</p>
  }
  if (disclosure.kind === 'charge_now') {
    return (
      <div className="space-y-1 text-sm text-[rgb(var(--muted))]">
        <p>{t('cardNow', { amount, bonus: disclosure.bonusDays })}</p>
        <p>
          {disclosure.autoRenew ? t('autoRenews', { amount: money(disclosure.renewalAmountMinor ?? disclosure.annualAmountMinor) }) : t('noRenewal')}
          {' '}{disclosure.refundWindowDays === 14 ? t('guarantee') : disclosure.refundWindowDays ? t('refundWindow', { days: disclosure.refundWindowDays }) : ''}
        </p>
      </div>
    )
  }
  return (
    <div className="space-y-1 text-sm text-[rgb(var(--muted))]">
      <p>{t('cryptoNow', { amount, bonus: disclosure.bonusDays })}</p>
      {disclosure.refundWindowDays === 14 && <p>{t('guarantee')}</p>}
      {disclosure.refundWindowDays === 30 && <p>{t('refund30')}</p>}
    </div>
  )
}

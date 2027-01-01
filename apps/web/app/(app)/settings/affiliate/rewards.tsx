import { useLocale, useTranslations } from 'next-intl'
import { wholeEuros } from '@/app/lib/annual-offer-presentation'
import type { AffiliateSummary } from '@/app/lib/hosted-referrals'

const muted = 'text-sm text-[rgb(var(--muted))]'
const threshold = 5000

export function AffiliateRewards({ summary }: { summary: AffiliateSummary }) {
  const t = useTranslations('AffiliatePage')
  const locale = useLocale()
  const euros = (minor: number) => wholeEuros(minor, 'EUR', locale === 'en' ? 'en-US' : locale)
  return <section aria-label={t('rewards')} className="space-y-4 rounded-xl border border-[rgb(var(--border))] bg-[rgb(var(--surface))] p-4">
    <dl className="flex flex-wrap gap-6">
      <div><dt className={muted}>{t('available')}</dt><dd className="text-xl font-semibold">{euros(summary.availableMinor)}</dd></div>
      <div><dt className={muted}>{t('pending')}</dt><dd className="text-xl font-semibold">{euros(summary.pendingMinor)}</dd></div>
    </dl>
    <p className={muted}>{t('clears')}{summary.availableMinor < threshold && ` ${t('more', { amount: euros(threshold - summary.availableMinor) })}`}</p>
    <p className="flex justify-between border-t border-[rgb(var(--border))] pt-3">{t.rich('earned', { count: summary.earnedMonths, b: (chunks) => <strong>{chunks}</strong> })}</p>
  </section>
}

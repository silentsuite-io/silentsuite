import { useTranslations } from 'next-intl'
import type { AffiliateSummary } from '@/app/lib/hosted-referrals'

export function AffiliateRewards({ summary }: { summary: AffiliateSummary }) {
  const t = useTranslations('AffiliatePage')
  return <section aria-label={t('rewards')} className="space-y-4 rounded-xl border border-[rgb(var(--border))] bg-[rgb(var(--surface))] p-4">
    <p className="flex justify-between">{t.rich('earned', { count: summary.earnedMonths, b: (chunks) => <strong>{chunks}</strong> })}</p>
  </section>
}

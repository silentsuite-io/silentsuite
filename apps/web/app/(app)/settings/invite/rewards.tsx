import { useTranslations } from 'next-intl'
import type { InviteSummary } from '@/app/lib/hosted-referrals'

export function InviteRewards({ summary }: { summary: InviteSummary }) {
  const t = useTranslations('InvitePage')
  return <section aria-label={t('rewards')} className="space-y-4 rounded-xl border border-[rgb(var(--border))] bg-[rgb(var(--surface))] p-4">
    <p className="flex justify-between">{t.rich('earned', { count: summary.earnedMonths, b: (chunks) => <strong>{chunks}</strong> })}</p>
  </section>
}

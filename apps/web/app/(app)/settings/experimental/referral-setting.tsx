'use client'

import { useAffiliateAvailability } from '../affiliate/availability'
import { useEffect, useState } from 'react'
import { useTranslations } from 'next-intl'
import { isHostedBillingAccount } from '@/app/hooks/use-trial-countdown'
import { fetchAffiliate, readReferralExperiment, writeReferralExperiment, type AffiliateSummary } from '@/app/lib/hosted-referrals'
import { getAccountEpoch } from '@/app/lib/account-epoch'
import { createAuthenticatedPaymentFetch } from '@/app/lib/authenticated-payment-fetch'
import { useAuthStore } from '@/app/stores/use-auth-store'
import { Button } from '@silentsuite/ui'
import { AffiliateRewards } from '../affiliate/rewards'

/** The hosted invitation switch also controls Affiliate when the program opens. */
export function ReferralSetting() {
  const t = useTranslations('Experiments')
  const text = useTranslations('SettingsTexts')
  const { open, invitations } = useAffiliateAvailability()
  const account = useAuthStore(s => s.user?.id)
  const epoch = getAccountEpoch()
  // Read after mount: both values come from browser storage.
  const [enabled, setEnabled] = useState<boolean | null>(null)
  const [failed, setFailed] = useState(false)
  useEffect(() => {
    // Follows a change made in another tab.
    const read = () => setEnabled(isHostedBillingAccount() ? readReferralExperiment() : null)
    read()
    window.addEventListener('storage', read)
    return () => window.removeEventListener('storage', read)
  }, [])
  if (enabled === null || (!open && !invitations)) return null

  const toggle = () => {
    try {
      writeReferralExperiment(!enabled)
      setEnabled(!enabled)
      setFailed(false)
    } catch {
      setFailed(true)
    }
  }

  return (
    <div className="space-y-3 rounded-lg border border-[rgb(var(--border))] bg-[rgb(var(--surface))] p-4">
      <div className="flex items-center justify-between gap-4">
        <label htmlFor="enable-referrals" className="font-medium text-[rgb(var(--foreground))]">{open ? text('affiliate') : t('referralsTitle')}</label>
        <input
          id="enable-referrals"
          type="checkbox"
          role="switch"
          checked={enabled}
          onChange={toggle}
          aria-describedby="referrals-experiment-description"
          className="h-5 w-5 shrink-0 accent-emerald-600 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[rgb(var(--focus-ring))]"
        />
      </div>
      <p id="referrals-experiment-description" className="text-sm text-[rgb(var(--muted))]">{open ? text('affiliateExperiment') : t('referrals')}</p>
      {open && !enabled && account && <RewardLookup key={JSON.stringify([account, epoch])} account={account} epoch={epoch} />}
      {/* Same "could not save" wording as the other switches here. */}
      {failed && <p role="alert" className="text-sm text-[rgb(var(--foreground))]">{t('iosFilesFailed')}</p>}
    </div>
  )
}

// Turning off the local switch hides enrollment and links. Reading an existing
// balance is an explicit action and never changes the member's reward choice.
function RewardLookup({ account, epoch }: { account: string; epoch: number }) {
  const t = useTranslations('AffiliatePage')
  const [result, setResult] = useState<AffiliateSummary | 'loading' | 'failed' | null>(null)
  async function load() {
    setResult('loading')
    const fetcher = createAuthenticatedPaymentFetch(account, epoch, () => !readReferralExperiment())
    const summary = await fetchAffiliate(fetcher).catch(() => null)
    setResult(summary ?? 'failed')
  }
  if (result && typeof result !== 'string') return <AffiliateRewards summary={result} />
  return <>
    <Button size="sm" variant="outline" disabled={result === 'loading'} onClick={load}>
      {t(result === 'loading' ? 'loading' : result === 'failed' ? 'retry' : 'rewards')}
    </Button>
    {result === 'failed' && <p role="alert">{t('loadFailed')}</p>}
  </>
}

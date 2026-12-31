'use client'

import { useLocale, useTranslations } from 'next-intl'
import { useEffect, useRef, useState } from 'react'
import { Button } from '@silentsuite/ui'
import { getAccountEpoch } from '@/app/lib/account-epoch'
import { wholeEuros } from '@/app/lib/annual-offer-presentation'
import { createAuthenticatedPaymentFetch } from '@/app/lib/authenticated-payment-fetch'
import { fetchAffiliate, readReferralExperiment, type AffiliateReward, type AffiliateSummary } from '@/app/lib/hosted-referrals'
import { useAuthStore } from '@/app/stores/use-auth-store'
import { useAffiliateAvailability } from './availability'

export default function AffiliatePage() {
  const t = useTranslations('AffiliatePage')
  const { enabled, checking } = useAffiliateAvailability()
  const account = useAuthStore(s => s.user?.id)
  const epoch = getAccountEpoch()
  if (checking) return <p role="status">{t('checking')}</p>
  if (!enabled || !account) return <p>{t('unavailable')}</p>
  return <AffiliateSettings key={JSON.stringify([account, epoch])} account={account} epoch={epoch} />
}

const card = 'space-y-4 rounded-xl border border-[rgb(var(--border))] bg-[rgb(var(--surface))] p-4'
const muted = 'text-sm text-[rgb(var(--muted))]'
const threshold = 5000

function AffiliateSettings({ account, epoch }: { account: string; epoch: number }) {
  const t = useTranslations('AffiliatePage')
  const locale = useLocale()
  const euros = (minor: number) => wholeEuros(minor, 'EUR', locale === 'en' ? 'en-US' : locale)
  const [summary, setSummary] = useState<AffiliateSummary | null>(null)
  const [reward, setReward] = useState<AffiliateReward>('cash')
  const [accepted, setAccepted] = useState(false)
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState('')
  const [attempt, setAttempt] = useState(0)
  const linkField = useRef<HTMLInputElement>(null)
  const mounted = useRef(false)
  const current = () => mounted.current && readReferralExperiment() && getAccountEpoch() === epoch
    && useAuthStore.getState().user?.id === account

  useEffect(() => {
    mounted.current = true
    let cancelled = false
    setMessage('')
    const fetcher = createAuthenticatedPaymentFetch(account, epoch, readReferralExperiment)
    void fetchAffiliate(fetcher).then(result => {
      if (cancelled || !current()) return
      if (!result) throw new Error()
      setSummary(result)
      setReward(result.reward ?? 'cash')
    }).catch(() => {
      if (!cancelled && current()) setMessage(t('loadFailed'))
    })
    return () => { cancelled = true; mounted.current = false }
  }, [account, epoch, attempt])

  if (!summary) return message
    ? <div className="space-y-2"><p role="alert">{message}</p><Button onClick={() => setAttempt(n => n + 1)}>{t('retry')}</Button></div>
    : <p role="status">{t('loading')}</p>

  const link = summary.code ? `${window.location.origin}/invite#${summary.code}` : null
  const canSave = !busy && (link ? reward !== summary.reward : accepted)

  async function save() {
    if (!current() || !canSave) return
    setBusy(true)
    setMessage('')
    try {
      const result = await fetchAffiliate(createAuthenticatedPaymentFetch(account, epoch, readReferralExperiment), reward)
      if (!current()) return
      if (!result) throw new Error()
      setSummary(result)
      setMessage(t(link ? 'saved' : 'ready'))
    } catch {
      if (current()) setMessage(t('saveFailed'))
    } finally {
      if (current()) setBusy(false)
    }
  }

  async function copy() {
    if (!current() || !link) return
    try {
      await navigator.clipboard.writeText(link)
      if (current()) setMessage(t('copied'))
    } catch {
      if (!current()) return
      linkField.current?.select()
      setMessage(t('copySelected'))
    }
  }

  return <div className="space-y-4">
    <h2 className="text-lg font-semibold">{t('title')}</h2>
    <section className={card}>
      <fieldset disabled={busy} className="space-y-3">
        <legend className="font-semibold">{t('choose')}</legend>
        <p className={muted}>{t('onlyYou')}</p>
        <div className="grid gap-3 sm:grid-cols-2">
          {(['cash', 'time'] as const).map(option => (
            <label key={option} className="flex items-center gap-3 rounded-lg border border-[rgb(var(--border))] p-3 has-[:checked]:border-emerald-600 has-[:checked]:bg-emerald-500/10">
              <input type="radio" name="reward" checked={reward === option} className="accent-emerald-600"
                onChange={() => { setReward(option); setMessage('') }} />
              <span className="font-medium">
                {option === 'cash' ? t('cash', { percent: summary.percent }) : t('time', { count: summary.months })}
                <span className={`block font-normal ${muted}`}>{t(option === 'cash' ? 'cashHint' : 'timeHint')}</span>
              </span>
            </label>
          ))}
        </div>
        {link ? <p className={muted}>{t('newOnly')}</p> : <>
          <p className={muted}>{t('rules')}</p>
          <label className="flex items-center gap-2 text-sm">
            <input type="checkbox" checked={accepted} onChange={event => setAccepted(event.target.checked)} />
            {t('accept')}
          </label>
        </>}
        {(!link || reward !== summary.reward) && <Button disabled={!canSave} onClick={save}>{t(link ? 'save' : 'get')}</Button>}
      </fieldset>
      {link && <div className="space-y-2 border-t border-[rgb(var(--border))] pt-4">
        <label htmlFor="affiliate-link" className="font-medium">{t('yourLink')}</label>
        <div className="flex flex-wrap gap-2">
          <input ref={linkField} id="affiliate-link" readOnly value={link} className="min-w-0 flex-1 select-all rounded-lg border border-[rgb(var(--border))] bg-transparent px-3 py-2 text-sm" />
          <Button onClick={copy}>{t('copy')}</Button>
        </div>
        <p className={muted}>{t('tell')}</p>
      </div>}
      {message && <p role="status" className="text-sm">{message}</p>}
    </section>
    {link && <section aria-label={t('rewards')} className={card}>
      <dl className="flex flex-wrap gap-6">
        <div><dt className={muted}>{t('available')}</dt><dd className="text-xl font-semibold">{euros(summary.availableMinor)}</dd></div>
        <div><dt className={muted}>{t('pending')}</dt><dd className="text-xl font-semibold">{euros(summary.pendingMinor)}</dd></div>
      </dl>
      <p className={muted}>{t('clears')}{summary.availableMinor < threshold && ` ${t('more', { amount: euros(threshold - summary.availableMinor) })}`}</p>
      <p className="flex justify-between border-t border-[rgb(var(--border))] pt-3">{t.rich('earned', { count: summary.earnedMonths, b: (chunks) => <strong>{chunks}</strong> })}</p>
    </section>}
    <details className="text-sm">
      <summary className="cursor-pointer font-medium">{t('how')}</summary>
      <p className={muted}>{t('howText')}</p>
    </details>
  </div>
}

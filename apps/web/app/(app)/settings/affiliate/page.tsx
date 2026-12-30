'use client'

import { useEffect, useRef, useState } from 'react'
import { Button } from '@silentsuite/ui'
import { getAccountEpoch } from '@/app/lib/account-epoch'
import { wholeEuros } from '@/app/lib/annual-offer-presentation'
import { createAuthenticatedPaymentFetch } from '@/app/lib/authenticated-payment-fetch'
import { fetchAffiliate, readReferralExperiment, type AffiliateReward, type AffiliateSummary } from '@/app/lib/hosted-referrals'
import { useAuthStore } from '@/app/stores/use-auth-store'
import { useAffiliateAvailability } from './availability'

export default function AffiliatePage() {
  const { enabled, checking } = useAffiliateAvailability()
  const account = useAuthStore(s => s.user?.id)
  const epoch = getAccountEpoch()
  if (checking) return <p role="status">Checking availability…</p>
  if (!enabled || !account) return <p>Affiliate is unavailable.</p>
  return <AffiliateSettings key={JSON.stringify([account, epoch])} account={account} epoch={epoch} />
}

const card = 'space-y-4 rounded-xl border border-[rgb(var(--border))] bg-[rgb(var(--surface))] p-4'
const muted = 'text-sm text-[rgb(var(--muted))]'
const threshold = 5000

function AffiliateSettings({ account, epoch }: { account: string; epoch: number }) {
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
      if (!cancelled && current()) setMessage('Could not load Affiliate.')
    })
    return () => { cancelled = true; mounted.current = false }
  }, [account, epoch, attempt])

  if (!summary) return message
    ? <div className="space-y-2"><p role="alert">{message}</p><Button onClick={() => setAttempt(n => n + 1)}>Retry</Button></div>
    : <p role="status">Loading Affiliate…</p>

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
      setMessage(link ? 'Reward saved.' : 'Your link is ready.')
    } catch {
      if (current()) setMessage('Could not save your reward. Try again.')
    } finally {
      if (current()) setBusy(false)
    }
  }

  async function copy() {
    if (!current() || !link) return
    try {
      await navigator.clipboard.writeText(link)
      if (current()) setMessage('Link copied.')
    } catch {
      if (!current()) return
      linkField.current?.select()
      setMessage('Copy the selected link.')
    }
  }

  return <div className="space-y-4">
    <h2 className="text-lg font-semibold">Affiliate</h2>
    <section className={card}>
      <fieldset disabled={busy} className="space-y-3">
        <legend className="font-semibold">Choose your reward</legend>
        <p className={muted}>Only you earn a reward when someone signs up through your link and pays for Premium.</p>
        <div className="grid gap-3 sm:grid-cols-2">
          {(['cash', 'time'] as const).map(option => (
            <label key={option} className="flex items-center gap-3 rounded-lg border border-[rgb(var(--border))] p-3 has-[:checked]:border-emerald-600 has-[:checked]:bg-emerald-500/10">
              <input type="radio" name="reward" checked={reward === option} className="accent-emerald-600"
                onChange={() => { setReward(option); setMessage('') }} />
              <span className="font-medium">
                {option === 'cash' ? `${summary.percent}% in cash` : `${summary.months} months of Premium`}
                <span className={`block font-normal ${muted}`}>{option === 'cash' ? 'Every payment, including renewals. €50 payout minimum.' : 'Added once, after their first payment.'}</span>
              </span>
            </label>
          ))}
        </div>
        {link ? <p className={muted}>Changes apply to new signups only.</p> : <>
          <p className={muted}>You can’t invite yourself. The buyer gets no bonus. You keep all six months of Premium after a refund. Cash payouts are currently unavailable.</p>
          <label className="flex items-center gap-2 text-sm">
            <input type="checkbox" checked={accepted} onChange={event => setAccepted(event.target.checked)} />
            I accept the affiliate rules
          </label>
        </>}
        {(!link || reward !== summary.reward) && <Button disabled={!canSave} onClick={save}>{link ? 'Save reward' : 'Get my link'}</Button>}
      </fieldset>
      {link && <div className="space-y-2 border-t border-[rgb(var(--border))] pt-4">
        <label htmlFor="affiliate-link" className="font-medium">Your link</label>
        <div className="flex flex-wrap gap-2">
          <input ref={linkField} id="affiliate-link" readOnly value={link} className="min-w-0 flex-1 select-all rounded-lg border border-[rgb(var(--border))] bg-transparent px-3 py-2 text-sm" />
          <Button onClick={copy}>Copy link</Button>
        </div>
        <p className={muted}>Tell people you may earn a reward. You won’t see who signs up.</p>
      </div>}
      {message && <p role="status" className="text-sm">{message}</p>}
    </section>
    {link && <section aria-label="Rewards" className={card}>
      <dl className="flex flex-wrap gap-6">
        <div><dt className={muted}>Available</dt><dd className="text-xl font-semibold">{wholeEuros(summary.availableMinor, 'EUR')}</dd></div>
        <div><dt className={muted}>Pending</dt><dd className="text-xl font-semibold">{wholeEuros(summary.pendingMinor, 'EUR')}</dd></div>
      </dl>
      <p className={muted}>Cash clears after 30 days and a refund check. Payouts are currently unavailable.
        {summary.availableMinor < threshold && ` You need ${wholeEuros(threshold - summary.availableMinor, 'EUR')} more to reach €50.`}</p>
      <p className="flex justify-between border-t border-[rgb(var(--border))] pt-3">Premium earned <strong>{summary.earnedMonths} months</strong></p>
    </section>}
    <details className="text-sm">
      <summary className="cursor-pointer font-medium">How rewards work</summary>
      <p className={muted}>Refunds and disputes can reduce your cash balance. You keep all six months of Premium. If you share your link with just one person, a reward could tell you they paid.</p>
    </details>
  </div>
}

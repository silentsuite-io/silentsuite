import { useTranslations } from 'next-intl'
import { useAffiliateAvailability } from '../affiliate/availability'
import { useEffect, useRef, useState } from 'react'
import { InvitationField, useInvitationCode } from '@/app/lib/invitation-field'
import { BILLING_API_URL } from '@/app/lib/config'
import { Button } from '@silentsuite/ui'
import { getAccountEpoch } from '@/app/lib/account-epoch'
import { createAuthenticatedPaymentFetch } from '@/app/lib/authenticated-payment-fetch'
import { fetchReferralSummary, readReferralExperiment, type ReferralSummary } from '@/app/lib/hosted-referrals'
import { useAuthStore } from '@/app/stores/use-auth-store'

/** Off by default: shown only after the Settings › Experimental switch, and Billing is not asked until then. */
export function ReferralSettings(props: { account: string; epoch: number }) {
  const { open, invitations, checking } = useAffiliateAvailability()
  const [enabled, setEnabled] = useState(false)
  useEffect(() => {
    // Turning the switch off in another tab hides an open card too.
    const read = () => setEnabled(readReferralExperiment())
    read()
    window.addEventListener('storage', read)
    return () => window.removeEventListener('storage', read)
  }, [])
  return enabled && !checking && (open || invitations) ? <ReferralCard {...props} totalsOnly={open} /> : null
}

function ReferralCard({ account, epoch, totalsOnly }: { account: string; epoch: number; totalsOnly: boolean }) {
  const t = useTranslations('InviteFriend')
  const [summary, setSummary] = useState<ReferralSummary | null>(null)
  const [message, setMessage] = useState('')
  const [busy, setBusy] = useState(false)
  const mounted = useRef(false)
  const creating = useRef(false)
  const ownsPage = () => mounted.current && getAccountEpoch() === epoch && useAuthStore.getState().user?.id === account

  useEffect(() => {
    mounted.current = true
    let cancelled = false
    const fetcher = createAuthenticatedPaymentFetch(account, epoch, readReferralExperiment)
    void fetchReferralSummary(fetcher, false).then(result => {
      if (!cancelled && getAccountEpoch() === epoch && useAuthStore.getState().user?.id === account) setSummary(result)
    }).catch(() => {})
    return () => { cancelled = true; mounted.current = false }
  }, [account, epoch])

  if (totalsOnly && summary?.canApply) return <ApplyInvitation account={account} epoch={epoch} />
  if (!summary || ((totalsOnly || !summary.eligible) && !summary.pendingCount && !summary.earnedCount)) return null

  async function createCode() {
    if (!ownsPage() || creating.current || !readReferralExperiment()) return
    creating.current = true
    setBusy(true)
    setMessage('')
    try {
      const result = await fetchReferralSummary(createAuthenticatedPaymentFetch(account, epoch, readReferralExperiment), true)
      if (!ownsPage()) return
      if (!result || (result.eligible && !result.code)) throw new Error()
      setSummary(result)
    } catch {
      if (ownsPage()) setMessage(t('failed'))
    } finally {
      creating.current = false
      if (ownsPage()) setBusy(false)
    }
  }

  async function copy(code: string, link: boolean) {
    if (!ownsPage()) return
    try {
      await navigator.clipboard.writeText(link ? `${window.location.origin}/invite#${code}` : code)
      if (ownsPage()) setMessage(link ? t('linkCopied') : t('codeCopied'))
    } catch {
      if (ownsPage()) setMessage(t('copyManually'))
    }
  }

  const code = summary.code
  return <section aria-labelledby="referrals-title" className="space-y-3 rounded-xl border border-[rgb(var(--border))] p-4">
    <h2 id="referrals-title" className="font-semibold">{t('title')}</h2>
    {!totalsOnly && <p className="text-sm">{t('text')}</p>}
    <p className="text-sm">{t('counts', { pending: summary.pendingCount, earned: summary.earnedCount })}</p>
    {!totalsOnly && summary.eligible && (code ? <>
      <p className="text-sm">{t('code')} <code className="select-all">{code}</code></p>
      <div className="flex flex-wrap gap-2">
        <Button size="sm" onClick={() => void copy(code, true)}>{t('copyLink')}</Button>
        <Button size="sm" variant="outline" onClick={() => void copy(code, false)}>{t('copyCode')}</Button>
      </div>
    </> : <Button size="sm" disabled={busy} onClick={() => void createCode()}>{t('get')}</Button>)}
    {message && <p role="status" className="text-sm">{message}</p>}
  </section>
}

function ApplyInvitation({ account, epoch }: { account: string; epoch: number }) {
  const t = useTranslations('InvitationCode')
  const [code, setCode] = useState('')
  const [state, setState] = useState<'idle' | 'busy' | 'saved' | 'unavailable' | 'failed'>('idle')
  const check = useInvitationCode(code, true)
  async function apply() {
    setState('busy')
    try {
      const fetcher = createAuthenticatedPaymentFetch(account, epoch, readReferralExperiment)
      const result = await fetcher(BILLING_API_URL + '/subscription/invitation', {
        method: 'POST', credentials: 'include', cache: 'no-store', redirect: 'error', referrerPolicy: 'no-referrer',
        headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ code }),
      })
      setState(result.ok ? 'saved' : result.status === 409 ? 'unavailable' : 'failed')
    } catch { setState('failed') }
  }
  return <div className="space-y-2 text-sm">
    {state !== 'saved' && <>
      <InvitationField code={code} setCode={value => { setCode(value); setState('idle') }} check={check} disabled={state === 'busy'} />
      {code && <Button onClick={apply} disabled={check.waiting || check.invalid || state === 'busy'}>{t('apply')}</Button>}
    </>}
    {state !== 'idle' && state !== 'busy' && <p role="status">{t(state)}</p>}
  </div>
}

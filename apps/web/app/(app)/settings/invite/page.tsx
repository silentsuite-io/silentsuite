'use client'

import { useTranslations } from 'next-intl'
import { useEffect, useRef, useState } from 'react'
import { Button } from '@silentsuite/ui'
import { getAccountEpoch } from '@/app/lib/account-epoch'
import { InviteRewards } from './rewards'
import { createAuthenticatedPaymentFetch } from '@/app/lib/authenticated-payment-fetch'
import { fetchInvite, type InviteSummary } from '@/app/lib/hosted-referrals'
import { useAuthStore } from '@/app/stores/use-auth-store'
import { useInvitationAvailability } from './availability'

export default function InvitePage() {
  const t = useTranslations('InvitePage')
  const { open, checking } = useInvitationAvailability()
  const account = useAuthStore(s => s.user?.id)
  const epoch = getAccountEpoch()
  if (checking) return <p role="status">{t('checking')}</p>
  if (!open || !account) return <p>{t('unavailable')}</p>
  return <InviteSettings key={JSON.stringify([account, epoch])} account={account} epoch={epoch} />
}

const card = 'space-y-4 rounded-xl border border-[rgb(var(--border))] bg-[rgb(var(--surface))] p-4'
const muted = 'text-sm text-[rgb(var(--muted))]'

function InviteSettings({ account, epoch }: { account: string; epoch: number }) {
  const t = useTranslations('InvitePage')
  const [summary, setSummary] = useState<InviteSummary | null>(null)
  const [accepted, setAccepted] = useState(false)
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState('')
  const [attempt, setAttempt] = useState(0)
  const linkField = useRef<HTMLInputElement>(null)
  const mounted = useRef(false)
  const current = () => mounted.current && getAccountEpoch() === epoch
    && useAuthStore.getState().user?.id === account

  useEffect(() => {
    mounted.current = true
    let cancelled = false
    setMessage('')
    const fetcher = createAuthenticatedPaymentFetch(account, epoch)
    void fetchInvite(fetcher).then(result => {
      if (cancelled || !current()) return
      if (!result) throw new Error()
      setSummary(result)
    }).catch(() => {
      if (!cancelled && current()) setMessage(t('loadFailed'))
    })
    return () => { cancelled = true; mounted.current = false }
  }, [account, epoch, attempt])

  if (!summary) return message
    ? <div className="space-y-2"><p role="alert">{message}</p><Button onClick={() => setAttempt(n => n + 1)}>{t('retry')}</Button></div>
    : <p role="status">{t('loading')}</p>

  const link = summary.code ? `${window.location.origin}/invite#${summary.code}` : null
  const canSave = !busy && !link && accepted

  async function save() {
    if (!current() || !canSave) return
    setBusy(true)
    setMessage('')
    try {
      const result = await fetchInvite(createAuthenticatedPaymentFetch(account, epoch), 'time')
      if (!current()) return
      if (!result) throw new Error()
      setSummary(result)
      setMessage(t('ready'))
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
    {(!summary.reward || link) && <section className={card}>
      <p>{t('onlyYou')}</p>
      {!link && <>
        <p className={muted}>{t('rules')}</p>
        <label className="flex items-center gap-2 text-sm">
          <input type="checkbox" disabled={busy} checked={accepted} onChange={event => setAccepted(event.target.checked)} />
          <span>{t.rich('accept', { terms: text => <a href="https://silentsuite.io/terms" target="_blank" rel="noopener noreferrer" className="underline">{text}</a> })}</span>
        </label>
        <Button disabled={!canSave} onClick={save}>{t('get')}</Button>
      </>}
      {link && <div className="space-y-2 border-t border-[rgb(var(--border))] pt-4">
        <p className="flex justify-between font-medium">{t('code')}<strong className="select-all font-mono tracking-wider">{summary.code}</strong></p>
        <label htmlFor="invite-link" className="block font-medium">{t('yourLink')}</label>
        <div className="flex flex-wrap gap-2">
          <input ref={linkField} id="invite-link" readOnly value={link} className="min-w-0 flex-1 select-all rounded-lg border border-[rgb(var(--border))] bg-transparent px-3 py-2 text-sm" />
          <Button onClick={copy}>{t('copy')}</Button>
        </div>
        <p className={muted}>{t('tell')}</p>
      </div>}
      {message && <p role="status" className="text-sm">{message}</p>}
    </section>}
    {summary.reward && <InviteRewards summary={summary} />}
    <details className="text-sm">
      <summary className="cursor-pointer font-medium">{t('how')}</summary>
      <p className={muted}>{t('howText')}</p>
    </details>
  </div>
}

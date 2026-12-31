'use client'

import { useTranslations } from 'next-intl'
import Link from 'next/link'
import { useEffect, useRef, useState } from 'react'
import { confirmLoginEmailChange, type LoginEmailConfirmResult } from '@/app/lib/login-email-change'

/**
 * Takes the token from the link's fragment (#token=...) and removes it from
 * the address bar before anything else runs, so it never reaches history,
 * referrers or a request URL. Nothing is confirmed until the button is pressed.
 */
function takeTokenFromFragment(): string | null {
  if (typeof window === 'undefined') return null
  const hash = window.location.hash.startsWith('#') ? window.location.hash.slice(1) : window.location.hash
  const token = new URLSearchParams(hash).get('token')
  if (hash) window.history.replaceState(window.history.state, '', `${window.location.pathname}${window.location.search}`)
  return token && token.trim() ? token.trim() : null
}

export default function ConfirmLoginEmailPage() {
  const t = useTranslations('ConfirmLoginEmail')
  const tokenRef = useRef<string | null>(null)
  const [ready, setReady] = useState(false)
  const [busy, setBusy] = useState(false)
  const [result, setResult] = useState<LoginEmailConfirmResult | null>(null)

  useEffect(() => {
    tokenRef.current = takeTokenFromFragment()
    setReady(true)
  }, [])

  const confirm = async () => {
    const token = tokenRef.current
    if (!token || busy) return
    setBusy(true)
    try {
      const outcome = await confirmLoginEmailChange(token)
      setResult(outcome)
      if (outcome.kind !== 'try-again' && outcome.kind !== 'failed') tokenRef.current = null
    } finally {
      setBusy(false)
    }
  }

  let body: React.ReactNode
  if (!ready) {
    body = null
  } else if (result?.kind === 'done') {
    body = (
      <div role="status" className="space-y-2 text-sm text-[rgb(var(--foreground))]">
        <p>{t.rich('done', { email: result.newLogin, b: (chunks) => <strong>{chunks}</strong> })}</p>
        <p className="text-[rgb(var(--muted))]">{t('contact', { state: result.contactState })}</p>
        <p className="text-[rgb(var(--muted))]">{t('device')}</p>
        <Link href="/" className="inline-block text-[rgb(var(--primary-text))] underline">{t('open')}</Link>
      </div>
    )
  } else if (result?.kind === 'expired') {
    body = <p role="alert" className="text-sm text-[rgb(var(--foreground))]">{t('expired')}</p>
  } else if (result?.kind === 'refused') {
    body = <p role="alert" className="text-sm text-[rgb(var(--foreground))]">{t('refused', { reason: result.reason ?? 'none' })}</p>
  } else if (!tokenRef.current) {
    body = <p role="alert" className="text-sm text-[rgb(var(--foreground))]">{t('incomplete')}</p>
  } else {
    body = (
      <div className="space-y-3">
        <p className="text-sm text-[rgb(var(--muted))]">{t('intro')}</p>
        {result?.kind === 'try-again' && (
          <p role="alert" className="text-sm text-[rgb(var(--foreground))]">{t('tryAgain')}</p>
        )}
        {result?.kind === 'failed' && (
          <p role="alert" className="text-sm text-[rgb(var(--foreground))]">{t('failed')}</p>
        )}
        <button
          type="button"
          onClick={() => { void confirm() }}
          disabled={busy}
          className="w-full rounded-md bg-emerald-700 px-4 py-2 text-sm font-medium text-white disabled:opacity-60"
        >
          {t(busy ? 'confirming' : 'confirm')}
        </button>
      </div>
    )
  }

  return (
    <div className="mx-auto max-w-md space-y-4">
      <h2 className="text-xl font-semibold text-[rgb(var(--foreground))]">{t('title')}</h2>
      {body}
    </div>
  )
}

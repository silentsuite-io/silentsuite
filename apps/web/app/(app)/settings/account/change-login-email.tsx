'use client'

import { useTranslations } from 'next-intl'
import { useEffect, useState, type FormEvent } from 'react'
import { isHostedAccount, requestLoginEmailChange, type LoginEmailRequestResult } from '@/app/lib/login-email-change'
import { useAuthStore } from '@/app/stores/use-auth-store'
import { MfaCodeField, mfaFactor, useMfaErrorText, useReauthFailureText } from '@/app/components/mfa-code-field'
import { fetchMfaStatus, type MfaError, type ReauthFailure, type MfaMethod, type MfaStatus } from '@/app/lib/mfa'
import { useEtebaseStore } from '@/app/stores/use-etebase-store'

export function ChangeLoginEmail() {
  const t = useTranslations('ChangeEmail')
  const user = useAuthStore((state) => state.user)
  const [open, setOpen] = useState(false)
  const [email, setEmail] = useState('')
  const [password, setPassword] = useState('')
  const [busy, setBusy] = useState(false)
  const [result, setResult] = useState<LoginEmailRequestResult | null>(null)
  const [mfaStatus, setMfaStatus] = useState<MfaStatus | null>(null)
  const [mfaMethod, setMfaMethod] = useState<MfaMethod>('totp')
  const [mfaCode, setMfaCode] = useState('')
  // The factors the server listed with mfa_required; kept across retries, whose errors list none.
  const [listedMethods, setListedMethods] = useState<MfaMethod[] | undefined>(undefined)
  const [statusRead, setStatusRead] = useState(0)
  // Shown when 2FA is on, or once the server asked for a code (status unknown).
  const mfaResult = typeof result === 'object' && result && 'mfa' in result ? result.mfa : null
  const mfaShown = mfaStatus?.enabled === true || mfaResult !== null || listedMethods !== undefined
  const recoveryOffered = mfaStatus ? mfaStatus.recoveryCodesRemaining > 0 : listedMethods?.includes('recovery') ?? true

  useEffect(() => {
    const account = useEtebaseStore.getState().account as { serverUrl: string; authToken: string | null } | null
    if (!open || !account?.authToken) return
    let cancelled = false
    void fetchMfaStatus(account).then((status) => { if (!cancelled) setMfaStatus(status) })
    return () => { cancelled = true }
  }, [open, statusRead])

  useEffect(() => {
    // No recovery codes left (one was just used up): back to the app code.
    if (!recoveryOffered && mfaMethod === 'recovery') { setMfaMethod('totp'); setMfaCode('') }
  }, [recoveryOffered, mfaMethod])

  if (!isHostedAccount(user)) return null

  const submit = async (event: FormEvent) => {
    event.preventDefault()
    if (busy) return
    const factor = mfaShown ? mfaFactor(mfaMethod, mfaCode) : undefined
    if (factor === null) {
      setResult({ mfa: { kind: 'required' } })
      return
    }
    setBusy(true)
    setResult(null)
    try {
      const outcome = await requestLoginEmailChange(email, password, factor)
      setResult(outcome)
      if (typeof outcome === 'object' && 'mfa' in outcome && outcome.mfa.methods) setListedMethods(outcome.mfa.methods)
      if (outcome === 'sent' || outcome === 'unknown') {
        setPassword('')
      }
      if (factor) setMfaCode('')
      // A recovery code may now be used up: read the count again.
      if (factor?.method === 'recovery') setStatusRead((n) => n + 1)
    } finally {
      setBusy(false)
    }
  }

  if (!open) {
    return (
      <button
        type="button"
        onClick={() => setOpen(true)}
        className="rounded-md border border-[rgb(var(--border))] px-3 py-1.5 text-sm text-[rgb(var(--foreground))] hover:border-[rgb(var(--muted))] max-md:min-h-[44px]"
      >
        {t('change')}
      </button>
    )
  }

  const pending = result === 'sent' || result === 'unknown'

  return (
    <form
      role="dialog"
      aria-labelledby="change-login-email-title"
      onSubmit={submit}
      className="space-y-3 rounded-md border border-[rgb(var(--border))] bg-[rgb(var(--surface))] p-3"
    >
      <p id="change-login-email-title" className="text-sm font-medium text-[rgb(var(--foreground))]">{t('title')}</p>
      <p className="text-xs text-[rgb(var(--muted))]">
        {t('intro')}
      </p>
      <div className="space-y-1">
        <label htmlFor="new-login-email" className="block text-xs text-[rgb(var(--muted))]">{t('new')}</label>
        <input
          id="new-login-email"
          type="email"
          autoComplete="email"
          required
          value={email}
          onChange={(e) => setEmail(e.target.value)}
          className="w-full rounded-md border border-[rgb(var(--border))] bg-[rgb(var(--background))] px-3 py-2 text-sm text-[rgb(var(--foreground))]"
        />
      </div>
      <div className="space-y-1">
        <label htmlFor="login-email-password" className="block text-xs text-[rgb(var(--muted))]">{t('password')}</label>
        <input
          id="login-email-password"
          type="password"
          autoComplete="current-password"
          required
          value={password}
          onChange={(e) => setPassword(e.target.value)}
          className="w-full rounded-md border border-[rgb(var(--border))] bg-[rgb(var(--background))] px-3 py-2 text-sm text-[rgb(var(--foreground))]"
        />
      </div>
      {mfaShown && (
        <MfaCodeField
          id="login-email-mfa-code"
          compact
          method={mfaMethod}
          value={mfaCode}
          onChange={setMfaCode}
          onMethodChange={setMfaMethod}
          recoveryAvailable={recoveryOffered}
        />
      )}
      {result && (
        <p role={pending ? 'status' : 'alert'} className={`text-xs ${pending ? 'text-[rgb(var(--primary-text))]' : 'text-red-400'}`}>
          {typeof result !== 'object' ? t(result) : 'mfa' in result ? <MfaResultText error={result.mfa} /> : <ReauthResultText failure={result.reauth} />}
        </p>
      )}
      <p className="text-xs text-[rgb(var(--muted))]">{t('devices')} {t('receipts')}</p>
      <div className="flex gap-2">
        <button
          type="submit"
          disabled={busy}
          className="rounded-md bg-emerald-700 px-3 py-1.5 text-sm font-medium text-white disabled:opacity-60 max-md:min-h-[44px]"
        >
          {busy ? t('sending') : t('send')}
        </button>
        <button
          type="button"
          onClick={() => { setOpen(false); setResult(null); setPassword(''); setMfaCode(''); setMfaMethod('totp'); setListedMethods(undefined) }}
          className="rounded-md border border-[rgb(var(--border))] px-3 py-1.5 text-sm text-[rgb(var(--foreground))] max-md:min-h-[44px]"
        >
          {t('close')}
        </button>
      </div>
    </form>
  )
}

function MfaResultText({ error }: { error: MfaError }) {
  return <>{useMfaErrorText()(error)}</>
}

function ReauthResultText({ failure }: { failure: ReauthFailure }) {
  return <>{useReauthFailureText()(failure)}</>
}

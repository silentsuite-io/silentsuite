'use client'

import { ErasureStatus } from '@/app/components/erasure-status'
import { useEffect, useRef, useState } from 'react'
import { useLocale, useTranslations } from 'next-intl'
import { Button, Input } from '@silentsuite/ui'
import { ModalDialog } from '@/app/components/modal-dialog'
import { MfaCodeField, mfaFactor, useMfaErrorText } from '@/app/components/mfa-code-field'
import { isDesktopBundle, openDesktopBrowser } from '@/app/lib/desktop-bundle'
import type { MfaMethod } from '@/app/lib/mfa'
import { useAuthStore } from '@/app/stores/use-auth-store'
import { captureAccountOwner, classifyAccountMode, isAccountOwner } from './account-mode'
import { captureErasureOwner, confirmErasure, requestErasureCode, type ErasureResult } from './hosted-erasure'

export function usePaymentHoldMessage() {
  const locale = useLocale()
  const t = useTranslations('Erasure')
  return (date: Date) => t('bitcoin_retry', {
    date: date.toLocaleString(locale, { dateStyle: 'long', timeStyle: 'short' }),
  })
}

export function HostedErasure({ mfaEnabled }: { mfaEnabled?: boolean }) {
  const t = useTranslations('Erasure')
  const user = useAuthStore(s => s.user)
  const [owner, setOwner] = useState<ReturnType<typeof captureErasureOwner> | null>(null)
  const handoff = useRef<ReturnType<typeof captureAccountOwner> | null>(null)
  useEffect(() => {
    if (!isDesktopBundle) return
    const check = () => {
      const account = handoff.current
      if (!account || document.visibilityState !== 'visible') return
      handoff.current = null
      if (isAccountOwner(account)) void useAuthStore.getState().checkDesktopAccount()
    }
    window.addEventListener('focus', check)
    return () => window.removeEventListener('focus', check)
  }, [])

  function open() {
    const account = captureAccountOwner()
    if (account.user !== user || !isAccountOwner(account) || classifyAccountMode(user) !== 'hosted') return
    if (isDesktopBundle) {
      handoff.current = account
      openDesktopBrowser('https://app.silentsuite.io/settings/security/')
    } else {
      setOwner(captureErasureOwner())
    }
  }

  return (
    <section className="space-y-3 rounded-lg border border-red-500/30 bg-red-500/5 p-4 text-sm">
      <h2 className="font-semibold">{t('title')}</h2>
      <p className="break-all">{user?.email}</p>
      <p>{isDesktopBundle ? t('browser') : t('summary')}</p>
      {!owner && user && (
        <ErasureStatus key={user.id} userId={user.id}>
          <Button variant="destructive" size="sm" className="max-md:min-h-[44px]" onClick={open}>{t('open')}</Button>
        </ErasureStatus>
      )}
      {owner && <Confirmation owner={owner} mfaEnabled={mfaEnabled} close={() => setOwner(null)} />}
    </section>
  )
}

function Confirmation({ owner, mfaEnabled, close }: {
  owner: ReturnType<typeof captureErasureOwner>
  mfaEnabled?: boolean
  close: () => void
}) {
  const t = useTranslations('Erasure')
  const mfaText = useMfaErrorText()
  const paymentHoldMessage = usePaymentHoldMessage()
  const [challenge, setChallenge] = useState<Extract<ErasureResult, { operationId: string }> | null>(null)
  const [password, setPassword] = useState('')
  const [code, setCode] = useState('')
  const [asked, setAsked] = useState(false)
  const [method, setMethod] = useState<MfaMethod>('totp')
  const [factorCode, setFactorCode] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [uncertain, setUncertain] = useState(false)
  const needsFactor = asked || mfaEnabled
  const factor = needsFactor ? mfaFactor(method, factorCode) : undefined
  const ready = password && /^[A-F0-9]{16}$/.test(code) && factor !== null
  const mounted = useRef(true)
  useEffect(() => {
    mounted.current = true
    return () => { mounted.current = false }
  }, [])

  async function proceed() {
    if (busy || uncertain || (challenge && !ready)) return
    if (!owner.current()) return setError(t('changed'))
    setBusy(true)
    setError(null)
    const result = challenge
      ? await confirmErasure(owner, challenge, password, code, factor ?? undefined, () => mounted.current)
      : await requestErasureCode(owner)
    if (!owner.current()) {
      close()
      return
    }
    if (result === 'accepted') {
      // logout clears the captured account synchronously. Carry only the notice to sign-in.
      const logout = useAuthStore.getState().logout()
      if (!useAuthStore.getState().user) useAuthStore.setState({ deletionAccepted: true })
      await logout
      return
    }
    if (!mounted.current) return
    setBusy(false)
    setFactorCode('')
    if (typeof result === 'object' && !(result instanceof Date)) {
      if ('operationId' in result) setChallenge(result)
      else {
        setAsked(true)
        setError(mfaText(result.mfa))
      }
      return
    }
    setError(result instanceof Date ? paymentHoldMessage(result) : t(result))
    setPassword('')
    if (result !== 'passwordError') {
      setCode('')
      if (result === 'unknown') setUncertain(true)
      else setChallenge(null)
    }
  }

  return (
    <ModalDialog title={t('title')} description={t('summary')} onClose={close} closeOnEscape={!busy}
      className="max-h-[90dvh] overflow-y-auto space-y-4 text-sm">
      <p className="break-all font-semibold">{owner.email}</p>
      <p>{t('summary')}</p>
      <p>{t('effects')}</p>
      <p>{t('refund')}</p>
      {challenge && !uncertain && <>
        <label className="block space-y-1">
          <span>{t('code')}</span>
          <Input autoFocus autoComplete="one-time-code" spellCheck={false} disabled={busy} value={code}
            onChange={event => setCode(event.target.value.toUpperCase().replace(/\s/g, ''))} />
        </label>
        <label className="block space-y-1">
          <span>{t('password')}</span>
          <Input type="password" autoComplete="current-password" disabled={busy} value={password}
            onChange={event => setPassword(event.target.value)} />
        </label>
        {needsFactor && <MfaCodeField compact id="erasure-factor" method={method} onMethodChange={setMethod}
          value={factorCode} onChange={setFactorCode} disabled={busy} />}
      </>}
      {error && <p role="alert" className="text-red-700 dark:text-red-300">{error}</p>}
      <div className="flex flex-wrap justify-end gap-2">
        <Button variant="ghost" disabled={busy} onClick={close}>{uncertain ? t('close') : t('cancel')}</Button>
        {!uncertain && <Button variant="destructive" disabled={busy || (!!challenge && !ready)} onClick={proceed}>
          {busy ? t('waiting') : challenge ? t('confirm') : t('send')}
        </Button>}
      </div>
    </ModalDialog>
  )
}

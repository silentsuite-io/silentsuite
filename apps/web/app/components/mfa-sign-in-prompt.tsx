'use client'

import { useEffect, useState, type FormEvent } from 'react'
import { useTranslations } from 'next-intl'
import { Button } from '@silentsuite/ui'
import { requestSecurityKey, SECURITY_KEYS, securityKeysEnabled } from '@/app/lib/webauthn'
import { ModalDialog } from '@/app/components/modal-dialog'
import { MfaCodeField, mfaFactor, useMfaErrorText } from '@/app/components/mfa-code-field'
import { useMfaPromptStore, type MfaChallenge, type MfaMethod } from '@/app/lib/mfa'

/**
 * The sign-in code step. Shown over whatever started the sign-in while the
 * server waits for a second factor (see completeMfaLogin).
 */
export function MfaSignInPrompt() {
  const challenge = useMfaPromptStore((state) => state.challenge)
  return challenge ? <MfaCodeStep challenge={challenge} /> : null
}

function MfaCodeStep({ challenge }: { challenge: MfaChallenge }) {
  const t = useTranslations('TwoFactor')
  const errorText = useMfaErrorText()
  const [method, setMethod] = useState<MfaMethod>('totp')
  const [value, setValue] = useState('')
  const [typed, setTyped] = useState(false)
  const [locked, setLocked] = useState(false)
  const [busy, setBusy] = useState(false)

  // Each new challenge (first ask or a retry after an error) re-enables the form.
  useEffect(() => {
    setValue('')
    setTyped(false)
    setMethod('totp')
    setBusy(false)
    setLocked(challenge.error?.kind === 'locked')
    if (challenge.error?.kind === 'locked') {
      const timer = setTimeout(() => setLocked(false), (challenge.error.retryAfterSeconds ?? 60) * 1000)
      return () => clearTimeout(timer)
    }
  }, [challenge])

  const expired = challenge.error?.kind === 'expired'
  const factor = mfaFactor(method, value)

  const submit = (event: FormEvent) => {
    event.preventDefault()
    if (!factor || busy || locked || expired) return
    setBusy(true)
    challenge.answer(factor)
  }

  const error = errorText(challenge.error)
  return (
    <ModalDialog title={t('title')} description={method === 'totp' ? t('enterTotp') : t('enterRecovery')}>
      <form onSubmit={submit} className="mt-4 space-y-4">
        {!expired && (
          <MfaCodeField
            id="mfa-sign-in-code"
            method={method}
            value={value}
            onChange={v => { setTyped(true); setValue(v) }}
            onMethodChange={setMethod}
            recoveryAvailable={challenge.methods.includes('recovery')}
            autoFocus
            disabled={busy}
          />
        )}
        {!expired && !locked && !typed && !busy && challenge.loadOptions && (
          <KeyButton challenge={challenge} onSubmit={() => setBusy(true)} />
        )}
        {error && <p role="alert" className="text-sm text-red-400">{error}</p>}
        <div className="flex justify-end gap-2">
          {/* Disabled while a code is checked: a late success must not sign in after Back. */}
          <Button type="button" variant="secondary" size="sm" className="max-md:min-h-[44px]" disabled={busy} onClick={() => challenge.answer(null)}>
            {t('back')}
          </Button>
          {!expired && (
            <Button type="submit" size="sm" className="max-md:min-h-[44px]" disabled={!factor || busy || locked}>
              {t('verify')}
            </Button>
          )}
        </div>
      </form>
    </ModalDialog>
  )
}

function KeyButton({ challenge, onSubmit }: { challenge: MfaChallenge; onSubmit: () => void }) {
  const t = useTranslations('TwoFactor')
  const [ready, setReady] = useState<{ options: PublicKeyCredentialRequestOptionsJSON; signal: AbortSignal } | null>(null)
  const [waiting, setWaiting] = useState(false)
  const [failed, setFailed] = useState(false)

  useEffect(() => {
    const controller = new AbortController()
    const { signal } = controller
    setReady(null)
    setFailed(false)
    setWaiting(false)
    void challenge.loadOptions?.(signal).then(options => {
      if (options && !signal.aborted) setReady({ options, signal })
    }).catch(() => { /* An old or unreachable server still accepts codes. */ })
    function changed(event: StorageEvent) {
      if (event.key === SECURITY_KEYS || !event.key) {
        controller.abort()
        setReady(null)
      }
    }
    window.addEventListener('storage', changed)
    return () => {
      controller.abort()
      window.removeEventListener('storage', changed)
    }
  }, [challenge])

  if (!ready) return null
  const touch = async () => {
    const { signal, options } = ready
    if (signal.aborted || waiting) return
    setWaiting(true)
    setFailed(false)
    try {
      const assertion = await requestSecurityKey(options, signal)
      if (signal.aborted || !securityKeysEnabled() || useMfaPromptStore.getState().challenge !== challenge) return
      onSubmit()
      challenge.answer({ method: 'webauthn', assertion })
    } catch {
      if (!signal.aborted) { setFailed(true); setWaiting(false) }
    }
  }
  return (
    <div className="space-y-2">
      <Button type="button" size="sm" variant="secondary" disabled={waiting} onClick={touch}>
        {waiting ? t('touchKey') : t('useKey')}
      </Button>
      {failed && <p role="alert" className="text-sm text-red-400">{t('keyFailed')}</p>}
    </div>
  )
}

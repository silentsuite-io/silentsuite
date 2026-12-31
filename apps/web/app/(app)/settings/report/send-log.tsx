'use client'

import { useState } from 'react'
import { useTranslations } from 'next-intl'
import { PRIVACY_POLICY_URL, SUPPORT_EMAIL } from '@/app/lib/problem-report'
import { Row, TextButton } from '../android/rows'

/** The tap itself sends, on Android and on the web. [send] answers with the reference code, or fails. */
export function SendLog({ send, disabled, fallback, onFallback }: {
  send: () => Promise<string>; disabled?: boolean; fallback: string; onFallback: () => void
}) {
  const t = useTranslations('SettingsReport')
  const [details, setDetails] = useState(false)
  const [state, setState] = useState<'idle' | 'sending' | 'sent' | 'failed'>('idle')
  const [reference, setReference] = useState('')

  async function tap() {
    setState('sending')
    try {
      setReference(await send())
      setState('sent')
    } catch {
      setState('failed')
    }
  }

  return (
    <div className="text-sm text-[rgb(var(--foreground))]">
      <Row label={t('sendLog')} value={state === 'sending' ? t('sending') : undefined}
        disabled={disabled || state === 'sending'} onClick={() => void tap()} />
      <div className="space-y-2 px-4 pb-3 text-xs text-[rgb(var(--muted))]">
        <p>{t('logRecipient')}{' '}
          <button type="button" aria-expanded={details} onClick={() => setDetails(!details)}
            className="touch-target text-[rgb(var(--primary-text))] underline">{t('logDetails')}</button>
        </p>
        {details && (
          <p>{t('disclosure', { email: SUPPORT_EMAIL })}{' '}
            <a href={PRIVACY_POLICY_URL} target="_blank" rel="noopener noreferrer" className="underline">{t('privacyLink')}</a>
          </p>
        )}
      </div>
      {state === 'sent' && (
        <p role="status" className="select-text px-4 pb-3">
          {t('logSent')}{reference && ` · ${t('reference', { reference })}`}
        </p>
      )}
      {state === 'failed' && (
        <div className="flex flex-wrap items-center gap-x-2 gap-y-4 px-4 pb-4">
          <p role="alert" className="w-full">{t('logFailed')}</p>
          <span className="-ml-2 flex flex-wrap gap-x-2 gap-y-4">
            <TextButton onClick={() => void tap()}>{t('logRetry')}</TextButton>
            <TextButton onClick={onFallback}>{fallback}</TextButton>
          </span>
        </div>
      )}
    </div>
  )
}

import { useEffect, useState } from 'react'
import { useTranslations } from 'next-intl'
import { Input } from '@silentsuite/ui'
import { BILLING_API_URL } from './config'
import { isReferralCode } from './hosted-referrals'

export function useInvitationCode(code: string, enabled: boolean, legacy = false) {
  const [checked, setChecked] = useState<{ code: string; message: 'bonus' | 'valid' | 'unknown' | 'failed' }>()
  const old = legacy && code.length === 16 && isReferralCode(code)
  const complete = /^([A-Z2-7]{8}|[A-Z2-7]{10})$/.test(code)
  useEffect(() => {
    setChecked(undefined)
    if (!enabled || !complete) return
    const controller = new AbortController()
    const timer = setTimeout(async () => {
      try {
        const response = await fetch(BILLING_API_URL + '/referrals/check', {
          method: 'POST', credentials: 'omit', cache: 'no-store', redirect: 'error', referrerPolicy: 'no-referrer',
          headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ code }), signal: controller.signal,
        })
        const months = response.ok ? (await response.json()).months : null
        if (!controller.signal.aborted) setChecked({ code, message: response.status === 404 ? 'unknown'
          : months === 3 ? 'bonus' : months === 0 ? 'valid' : 'failed' })
      } catch {
        if (!controller.signal.aborted) setChecked({ code, message: 'failed' })
      }
    }, 350)
    return () => { clearTimeout(timer); controller.abort() }
  }, [code, enabled, complete])
  const message = checked?.code === code ? checked.message : undefined
  return { message, invalid: !!code && !old && (!complete || message === 'unknown'),
    waiting: !!code && !old && complete && (!message || (!legacy && message === 'failed')) }
}

export function InvitationField({ code, setCode, check, disabled }: {
  code: string; setCode: (code: string) => void; check: ReturnType<typeof useInvitationCode>; disabled?: boolean
}) {
  const t = useTranslations('InvitationCode')
  const [expanded, setExpanded] = useState(false)
  if (!expanded && !code) return <button type="button" className="text-sm underline underline-offset-4"
    onClick={() => setExpanded(true)}>{t('open')}</button>
  return <div className="space-y-2">
    <label htmlFor="signup-invite" className="text-sm">{t('label')}</label>
    <Input id="signup-invite" autoComplete="off" autoCapitalize="characters" spellCheck={false} disabled={disabled}
      value={code} onChange={event => setCode(event.target.value.trim().toUpperCase())}
      aria-invalid={check.invalid} aria-describedby="signup-invite-help" />
    <p id="signup-invite-help" role="status" className="text-sm text-[rgb(var(--muted))]">
      {check.message ? t(check.message) : check.invalid ? t('unknown') : check.waiting ? t('checking') : ''}
    </p>
  </div>
}

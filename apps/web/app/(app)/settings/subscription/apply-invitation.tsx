import { useTranslations } from 'next-intl'
import { useEffect, useImperativeHandle, useRef, useState, type RefObject } from 'react'
import { Button } from '@silentsuite/ui'
import { getAccountEpoch } from '@/app/lib/account-epoch'
import { createAuthenticatedPaymentFetch } from '@/app/lib/authenticated-payment-fetch'
import { BILLING_API_URL } from '@/app/lib/config'
import { fetchCanApplyInvitation } from '@/app/lib/hosted-referrals'
import { InvitationField, useInvitationCode } from '@/app/lib/invitation-field'
import { useInvitationAvailability } from '../invite/availability'

type Apply = (() => Promise<boolean>) | null
type Props = {
  account: string; epoch: number
  /** Applies a typed code that isn't applied yet. Answers whether it worked. */
  pending?: RefObject<Apply>
}

/** A code before the first payment. Billing decides whether this account may still use one. */
export function ApplyInvitation(props: Props) {
  const { open } = useInvitationAvailability()
  const { account, epoch } = props
  const [allowed, setAllowed] = useState(false)
  useEffect(() => {
    if (!open) return
    let current = true
    void fetchCanApplyInvitation(createAuthenticatedPaymentFetch(account, epoch)).then(result => {
      if (current && getAccountEpoch() === epoch) setAllowed(result)
    }).catch(() => {})
    return () => { current = false; setAllowed(false) }
  }, [open, account, epoch])
  return open && allowed ? <ApplyForm {...props} /> : null
}

function ApplyForm({ account, epoch, pending }: Props) {
  const t = useTranslations('InvitationCode')
  const [code, setCode] = useState('')
  const [state, setState] = useState<'idle' | 'busy' | 'bonus' | 'valid' | 'unknown' | 'unavailable' | 'failed'>('idle')
  const check = useInvitationCode(code, true)
  const running = useRef<Promise<boolean> | null>(null)
  // A refused code has its message and holds up nothing.
  const open = !!code && !check.invalid && (state === 'idle' || state === 'busy' || state === 'failed')
  useImperativeHandle<Apply, Apply>(pending, () => open ? apply : null)
  function apply() {
    return running.current ??= send().finally(() => { running.current = null })
  }
  async function send() {
    setState('busy')
    try {
      const result = await createAuthenticatedPaymentFetch(account, epoch)(BILLING_API_URL + '/subscription/invitation', {
        method: 'POST', credentials: 'include', cache: 'no-store', redirect: 'error', referrerPolicy: 'no-referrer',
        headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ code }),
      })
      setState(result.ok ? (await result.json()).months === 3 ? 'bonus' : 'valid'
        : result.status === 409 ? 'unavailable' : result.status === 404 ? 'unknown' : 'failed')
      return result.ok
    } catch {
      setState('failed')
      return false
    }
  }
  if (state === 'bonus' || state === 'valid') return <p role="status" className="text-sm text-[rgb(var(--primary-text))]">
    {t('saved')}{state === 'bonus' && ' ' + t('bonus')}
  </p>
  return <InvitationField code={code} setCode={value => { setCode(value); setState('idle') }} check={check} disabled={state === 'busy'}
    error={state === 'unknown' || state === 'unavailable' || state === 'failed' ? t(state) : undefined}
    action={<Button type="button" onClick={apply} disabled={!code || check.waiting || check.invalid || state === 'busy'}>{t('apply')}</Button>} />
}

import { useTranslations } from 'next-intl'
import { useEffect, useState } from 'react'
import { Button } from '@silentsuite/ui'
import { getAccountEpoch } from '@/app/lib/account-epoch'
import { createAuthenticatedPaymentFetch } from '@/app/lib/authenticated-payment-fetch'
import { BILLING_API_URL } from '@/app/lib/config'
import { fetchCanApplyInvitation } from '@/app/lib/hosted-referrals'
import { InvitationField, useInvitationCode } from '@/app/lib/invitation-field'
import { useInvitationAvailability } from '../invite/availability'

/** A code before the first payment. Billing decides whether this account may still use one. */
export function ApplyInvitation(props: { account: string; epoch: number }) {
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

function ApplyForm({ account, epoch }: { account: string; epoch: number }) {
  const t = useTranslations('InvitationCode')
  const [code, setCode] = useState('')
  const [state, setState] = useState<'idle' | 'busy' | 'saved' | 'unavailable' | 'failed'>('idle')
  const check = useInvitationCode(code, true)
  async function apply() {
    setState('busy')
    try {
      const result = await createAuthenticatedPaymentFetch(account, epoch)(BILLING_API_URL + '/subscription/invitation', {
        method: 'POST', credentials: 'include', cache: 'no-store', redirect: 'error', referrerPolicy: 'no-referrer',
        headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ code }),
      })
      setState(result.ok ? 'saved' : result.status === 409 ? 'unavailable' : 'failed')
    } catch { setState('failed') }
  }
  if (state === 'saved') return <p role="status" className="text-sm text-[rgb(var(--primary-text))]">
    {t('saved')}{check.message === 'bonus' && ' ' + t('bonus')}
  </p>
  return <InvitationField code={code} setCode={value => { setCode(value); setState('idle') }} check={check} disabled={state === 'busy'}
    error={state === 'unavailable' || state === 'failed' ? t(state) : undefined}
    action={<Button type="button" onClick={apply} disabled={!code || check.waiting || check.invalid || state === 'busy'}>{t('apply')}</Button>} />
}

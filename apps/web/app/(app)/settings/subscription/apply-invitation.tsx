import { useTranslations } from 'next-intl'
import { useEffect, useImperativeHandle, useRef, useState, type RefObject } from 'react'
import { Button } from '@silentsuite/ui'
import { getAccountEpoch } from '@/app/lib/account-epoch'
import { createAuthenticatedPaymentFetch } from '@/app/lib/authenticated-payment-fetch'
import { BILLING_API_URL } from '@/app/lib/config'
import { fetchCanApplyInvitation } from '@/app/lib/hosted-referrals'
import { CodeRow, InvitationField, useInvitationCode } from '@/app/lib/invitation-field'
import { cancelPaymentFlow } from '@/app/lib/payment-flow-cancellation'
import { useInvitationAvailability } from '../invite/availability'

type Apply = (() => Promise<boolean>) | null
type Props = {
  account: string; epoch: number
  /** Applies a typed code that isn't applied yet. Answers whether it worked. */
  pending?: RefObject<Apply>
  /** While the checkout is open, a payment can start or end there. */
  checkoutOpen?: boolean
}

/** A code before the first payment. Billing decides whether this account may still use one. */
export function ApplyInvitation(props: Props) {
  const { open } = useInvitationAvailability()
  const { account, epoch, checkoutOpen } = props
  const [allowed, setAllowed] = useState<boolean | string>(false)
  const [applied, setApplied] = useState(false)
  // Counts the questions to Billing that an answer on this row caused, so the next row opens.
  const [asked, setAsked] = useState(0)
  useEffect(() => {
    if (!open || applied || checkoutOpen) return
    let current = true
    void fetchCanApplyInvitation(createAuthenticatedPaymentFetch(account, epoch)).then(result => {
      // After a refusal the field stays, so its message can be read.
      if (current && getAccountEpoch() === epoch) setAllowed(before => result || (asked > 0 && before === true))
    }).catch(() => {})
    return () => { current = false }
  }, [open, account, epoch, applied, checkoutOpen, asked])
  if (!open || !allowed) return null
  const again = () => setAsked(n => n + 1)
  return typeof allowed === 'string'
    ? <CancelFirst key={allowed} payment={allowed} account={account} epoch={epoch} expanded={asked > 0} onCancelled={again} />
    : <ApplyForm {...props} focus={asked > 0} onApplied={() => setApplied(true)} onRefused={again} />
}

/** Billing takes no code while a card payment may still go through. */
function CancelFirst({ payment, account, epoch, expanded, onCancelled }: {
  payment: string; account: string; epoch: number; expanded: boolean; onCancelled: () => void
}) {
  const t = useTranslations('InvitationCode')
  const panel = useTranslations('PaymentPanel')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  async function cancel() {
    setBusy(true)
    setError('')
    const result = await cancelPaymentFlow({ fetcher: createAuthenticatedPaymentFetch(account, epoch), billingApiUrl: BILLING_API_URL,
      provider: 'stripe', confirmNoBitcoinSent: false, expectedAuthorityId: payment })
    setBusy(false)
    if (result.cancelled) onCancelled()
    else setError(result.failure === 'rate-limited' ? panel('cancelWait', { minutes: Math.max(1, Math.ceil(result.retryAfterMs / 60_000)) })
      : panel(result.failure === 'unavailable' ? 'cancelUnavailable' : result.failure))
  }
  return <CodeRow open={expanded}>
    <div className="flex flex-wrap items-center justify-between gap-2">
      <p role="status" className="text-sm text-[rgb(var(--foreground))]">{t('cancelFirst')}</p>
      <Button type="button" variant="outline" size="sm" className="min-h-11" onClick={cancel} disabled={busy}>
        {panel(busy ? 'cancelling' : 'cancelCard')}
      </Button>
    </div>
    {error && <p role="alert" className="mt-1.5 text-xs text-red-600 dark:text-red-400">{error}</p>}
  </CodeRow>
}

function ApplyForm({ account, epoch, pending, focus, onApplied, onRefused }: Props & {
  focus: boolean; onApplied: () => void; onRefused: () => void
}) {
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
        headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ code }), signal: AbortSignal.timeout(10_000),
      })
      setState(result.ok ? (await result.json()).months === 3 ? 'bonus' : 'valid'
        : result.status === 409 ? 'unavailable' : result.status === 404 ? 'unknown' : 'failed')
      if (result.ok) onApplied()
      // A payment opened in the meantime refuses the code too.
      if (result.status === 409) onRefused()
      return result.ok
    } catch {
      setState('failed')
      return false
    }
  }
  if (state === 'bonus' || state === 'valid') return <p role="status" className="text-sm text-[rgb(var(--primary-text))]">
    {t('saved')}{state === 'bonus' && ' ' + t('bonus')}
  </p>
  return <InvitationField focus={focus} code={code} setCode={value => { setCode(value); setState('idle') }} check={check} disabled={state === 'busy'}
    error={state === 'unknown' || state === 'unavailable' || state === 'failed' ? t(state) : undefined}
    action={<Button type="button" onClick={apply} disabled={!code || check.waiting || check.invalid || state === 'busy'}>{t('apply')}</Button>} />
}

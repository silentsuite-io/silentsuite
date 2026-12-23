'use client'

import { useEffect, useRef, useState } from 'react'
import { useTranslations } from 'next-intl'
import { Button } from '@silentsuite/ui'
import { getAccountEpoch } from '@/app/lib/account-epoch'
import type { FreeOffer } from '@/app/lib/account-notice'
import { createAuthenticatedPaymentFetch } from '@/app/lib/authenticated-payment-fetch'
import { BILLING_API_URL } from '@/app/lib/config'
import { secureGet } from '@/app/lib/secure-storage'
import { useAuthStore } from '@/app/stores/use-auth-store'

/** What moving to Free means, one sentence group per paragraph. */
export function useFreeOfferText(offer: FreeOffer): string[] {
  const t = useTranslations('NowFree')
  return [t('keep'), t('limits'), ...(offer === 'running' ? [t('trial')] : [])]
}

interface ContinueFreeProps {
  offer: FreeOffer
  /** Billing answered: the plan it moved the account to, or null if the offer is gone. Runs for the same account only. */
  onSettled: (plan: 'free' | 'premium' | null) => void
  /** Set by the pop-up, whose dialog description already reads the text to screen readers. */
  dialog?: { onNotNow: () => void; onBusyChange: (busy: boolean) => void }
}

/** The Free plan offer with its action, shared by the pop-up and Settings. Nothing moves without the click. */
export function ContinueFree({ offer, onSettled, dialog }: ContinueFreeProps) {
  const t = useTranslations('NowFree')
  const text = useFreeOfferText(offer)
  const [{ account, epoch }] = useState(() => ({ account: useAuthStore.getState().user?.id, epoch: getAccountEpoch() }))
  const running = useRef(false)
  const mounted = useRef(false)
  const [state, setState] = useState<'idle' | 'busy' | 'failed'>('idle')
  const owned = () => getAccountEpoch() === epoch && useAuthStore.getState().user?.id === account

  useEffect(() => {
    mounted.current = true
    return () => { mounted.current = false }
  }, [])

  function show(next: 'busy' | 'failed' | 'idle') {
    running.current = next === 'busy'
    if (!mounted.current) return
    setState(next)
    dialog?.onBusyChange(next === 'busy')
  }

  async function move() {
    if (!account || !owned() || running.current) return
    show('busy')
    let plan: 'free' | 'premium' | null
    try {
      const savedSession = await secureGet('etebase_session')
      if (!savedSession) throw new Error('No saved session')
      const { issueBillingLinkProof } = await import('@/app/lib/etebase-auth')
      const etebaseLinkProof = await issueBillingLinkProof(savedSession)
      const response = await createAuthenticatedPaymentFetch(account, epoch)(`${BILLING_API_URL}/subscription/continue-free`, {
        method: 'POST',
        credentials: 'include',
        headers: { 'Content-Type': 'application/json', 'X-Account-Id': account },
        body: JSON.stringify({ etebaseLinkProof }),
      })
      const result = response.ok ? await response.json() : null
      plan = result?.hostedPlan === 'free' || result?.hostedPlan === 'premium' ? result.hostedPlan : null
      if (plan === null && response.status !== 409) throw new Error('Unconfirmed plan')
    } catch {
      if (owned()) show('failed')
      return
    }
    if (!owned()) return
    if (plan === null) {
      // A refusal ends the offer only if Billing also stopped sending it.
      await useAuthStore.getState().fetchSubscription()
      if (!owned()) return
      if (useAuthStore.getState().freeOffer) { show('failed'); return }
    }
    show('idle')
    onSettled(plan)
  }

  return (
    <div className="space-y-3 text-sm text-[rgb(var(--foreground))]">
      <div aria-hidden={dialog ? true : undefined} className="space-y-3">
        {text.map((line) => <p key={line}>{line}</p>)}
      </div>
      {state === 'failed' && <p role="alert" className="text-red-600 dark:text-red-400">{t('failed')}</p>}
      <div className={`flex flex-wrap items-center gap-3 ${dialog ? 'justify-end pt-3' : ''}`}>
        {dialog && (
          <Button type="button" size="sm" variant="outline" className="min-h-11" disabled={state === 'busy'} onClick={dialog.onNotNow}>
            {t('notNow')}
          </Button>
        )}
        <Button type="button" size="sm" className={dialog ? 'min-h-11' : 'min-h-11 w-full sm:w-auto'} disabled={state === 'busy'} onClick={() => { void move() }}>
          {state === 'busy' ? t('switching') : t('continue')}
        </Button>
      </div>
    </div>
  )
}

'use client'

import { useEffect, useRef, useState } from 'react'
import { Button } from '@silentsuite/ui'
import { getAccountEpoch } from '@/app/lib/account-epoch'
import { createAuthenticatedPaymentFetch } from '@/app/lib/authenticated-payment-fetch'
import { BILLING_API_URL } from '@/app/lib/config'
import { useAuthStore } from '@/app/stores/use-auth-store'

export function FreeTrialButton({ onStarted }: { onStarted: () => void }) {
  const [{ account, epoch }] = useState(() => ({
    account: useAuthStore.getState().user?.id, epoch: getAccountEpoch(),
  }))
  const mounted = useRef(false)
  const [state, setState] = useState<'idle' | 'starting' | 'started' | 'unavailable' | 'error'>('idle')
  const ownsPage = () => getAccountEpoch() === epoch && useAuthStore.getState().user?.id === account

  useEffect(() => {
    mounted.current = true
    return () => { mounted.current = false }
  }, [])

  async function start() {
    if (!account || !mounted.current || !ownsPage() || (state !== 'idle' && state !== 'error')) return
    setState('starting')
    try {
      const response = await createAuthenticatedPaymentFetch(account, epoch)(
        `${BILLING_API_URL}/subscription/start-free-trial`,
        { method: 'POST', credentials: 'include', headers: { 'X-Account-Id': account } },
      )
      if (!mounted.current || !ownsPage()) return
      if (response.status === 409) return setState('unavailable')
      const result = response.ok && await response.json()
      if (typeof result?.trialEndsAt !== 'string' || !Number.isFinite(Date.parse(result.trialEndsAt))) {
        throw new Error('Unconfirmed trial')
      }
    } catch {
      if (mounted.current && ownsPage()) setState('error')
      return
    }
    if (!mounted.current || !ownsPage()) return
    setState('started')
    onStarted()
  }

  if (!account || !ownsPage()) return null
  return (
    <div className="space-y-2">
      <Button type="button" className="min-h-11 w-full sm:w-auto" onClick={start}
        disabled={state !== 'idle' && state !== 'error'}>
        {state === 'starting' ? 'Starting trial…' : state === 'started' ? 'Trial started' : 'Try Premium for 7 days'}
      </Button>
      <p role="status" className="text-sm text-[rgb(var(--muted))]">
        {state === 'unavailable' ? 'This trial is unavailable. Refresh to check your subscription.'
          : state === 'error' ? 'Couldn’t confirm your trial. Check your subscription or try again.'
            : 'No card needed. You’ll return to Free unless you subscribe.'}
      </p>
    </div>
  )
}

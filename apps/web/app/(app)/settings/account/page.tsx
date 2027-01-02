'use client'

import { FreePlanDetails } from '@/app/components/free-plan'
import { isIOSStore } from '@/app/lib/ios-store'
import { isDesktopBundle } from '@/app/lib/desktop-bundle'
import { useLocale, useTranslations } from 'next-intl'
import { useEffect, useMemo, useState } from 'react'
import { useAuthStore } from '@/app/stores/use-auth-store'
import { usePreferencesStore } from '@/app/stores/use-preferences-store'
import { formatDate, formatLocale } from '@/app/lib/date'
import { getAccountEpoch } from '@/app/lib/account-epoch'
import { createAuthenticatedPaymentFetch } from '@/app/lib/authenticated-payment-fetch'
import { isSelfHosted } from '@/app/lib/self-hosted'
import { normalizeServerUrl } from '@/app/lib/server-url'
import { BILLING_API_URL, ETEBASE_SERVER_URL } from '@/app/lib/config'
import { ChangeLoginEmail } from '@/app/(app)/settings/account/change-login-email'
import { isAndroidBundle } from '@/app/lib/android-bundle'
import { AndroidAccount } from '../android/account'

interface AccountDetails {
  id: string
  email: string
  isAdmin: boolean
  provisioningStatus: string
  createdAt: string
}

export default function AccountPage() {
  const labels = useTranslations('SettingsAccountOptions')
  const subscription = useTranslations('SubscriptionPage')
  const locale = useLocale()
  const nav = useTranslations('SettingsNavigation')
  const android = useTranslations('AndroidSettings')
  const { user, hostedPlan } = useAuthStore()
  const ownServer = isSelfHosted || user?.id === 'self-hosted'
  const [account, setAccount] = useState<AccountDetails | null>(null)
  const [loading, setLoading] = useState(true)
  const dateFormat = usePreferencesStore((s) => s.dateFormat)

  useEffect(() => {
    if (ownServer) {
      setLoading(false)
      return
    }
    // Bound to the account this page opened for; an expired access token gets one refresh and retry.
    const billingFetch = createAuthenticatedPaymentFetch(useAuthStore.getState().user?.id ?? null, getAccountEpoch())
    async function fetchAccount() {
      try {
        const res = await billingFetch(`${BILLING_API_URL}/account`, {
          credentials: 'include',
        })
        if (res.ok) {
          setAccount(await res.json())
        }
      } catch {
        // API may not be running in dev
      } finally {
        setLoading(false)
      }
    }
    fetchAccount()
  }, [ownServer])

  const connectedServer = useMemo(() => {
    if (!ownServer) return 'silentsuite.io'
    return normalizeServerUrl(localStorage.getItem('silentsuite-server-url') ?? ETEBASE_SERVER_URL)
  }, [ownServer])

  const email = (account?.email ?? user?.email) || '—'
  const createdAt = account?.createdAt
    ? (() => {
        const d = new Date(account.createdAt)
        return dateFormat === 'system'
          ? formatDate(d, 'system', { year: 'numeric', month: 'long', day: 'numeric' }, formatLocale(locale))
          : formatDate(d, dateFormat)
      })()
    : '—'
  const provisioning = account?.provisioningStatus
  const status = hostedPlan === 'free' ? 'Free' : ownServer ? labels('own')
    : provisioning && ['active', 'trialing', 'past_due', 'cancelled', 'expired', 'trial_ended'].includes(provisioning)
      ? subscription('status', { status: provisioning })
      : (provisioning ?? (isAndroidBundle ? android('unavailable') : labels('trial')))

  if (isAndroidBundle) return (
    <AndroidAccount email={email} plan={loading ? '' : status.replace(/_/g, ' ')} createdAt={createdAt} server={connectedServer}
      freePlan={hostedPlan === 'free' && <FreePlanDetails />} />
  )

  return (
    <div className="space-y-6">
      {hostedPlan === 'free' && (isIOSStore || isDesktopBundle) && <FreePlanDetails />}
      {loading ? (
        <p className="text-sm text-[rgb(var(--muted))]">{labels('loading')}</p>
      ) : (
        <section className="rounded-lg border border-[rgb(var(--border))] p-4 space-y-4">
          <h2 className="text-sm font-semibold text-[rgb(var(--foreground))]">{nav('accountHint')}</h2>

          <div className="space-y-3">
            <div>
              <p className="text-xs text-[rgb(var(--muted))]">{labels('email')}</p>
              <p className="text-sm text-[rgb(var(--foreground))]">{email}</p>
              <div className="mt-2">
                <ChangeLoginEmail />
              </div>
            </div>

            <div>
              <p className="text-xs text-[rgb(var(--muted))]">{android('memberSince')}</p>
              <p className="text-sm text-[rgb(var(--foreground))]">{createdAt}</p>
            </div>

            <div>
              <p className="text-xs text-[rgb(var(--muted))]">{labels('status')}</p>
              <p className="text-sm text-[rgb(var(--foreground))] capitalize">{status.replace(/_/g, ' ')}</p>
            </div>

            <div>
              <p className="text-xs text-[rgb(var(--muted))]">{labels('server')}</p>
              <p className="text-sm text-[rgb(var(--foreground))]">{connectedServer}</p>
            </div>
          </div>
        </section>
      )}
    </div>
  )
}

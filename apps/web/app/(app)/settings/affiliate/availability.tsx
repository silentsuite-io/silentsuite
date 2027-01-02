'use client'

import { createContext, useContext, useEffect, useState, useSyncExternalStore } from 'react'
import { usePathname } from 'next/navigation'
import { isHostedBillingAccount } from '@/app/hooks/use-trial-countdown'
import { isAndroidBundle } from '@/app/lib/android-bundle'
import { isDesktopBundle } from '@/app/lib/desktop-bundle'
import { isIOSStore } from '@/app/lib/ios-store'
import { affiliateAvailable, referralsAvailable, readReferralExperiment } from '@/app/lib/hosted-referrals'
import { useAuthStore } from '@/app/stores/use-auth-store'

const Availability = createContext({ open: false, invitations: false, enabled: false, checking: false })
export const useAffiliateAvailability = () => useContext(Availability)

function subscribe(notify: () => void) {
  window.addEventListener('storage', notify)
  window.addEventListener('referral-experiment-change', notify)
  return () => {
    window.removeEventListener('storage', notify)
    window.removeEventListener('referral-experiment-change', notify)
  }
}

function hostedAccount() {
  try { return isHostedBillingAccount() } catch { return false }
}

// Only the invitation switch and subscription card need the older program’s availability.
export function AffiliateAvailability({ children }: { children: React.ReactNode }) {
  const account = useAuthStore(s => s.user?.isAdmin ? null : s.user?.id)
  const optedIn = useSyncExternalStore(subscribe, readReferralExperiment, () => false)
  const path = usePathname()
  const experimental = path === '/settings/experimental'
  const check = !isIOSStore && !isAndroidBundle && !isDesktopBundle && account && account !== 'self-hosted'
    && (experimental || optedIn) && hostedAccount() ? account : null
  const [result, setResult] = useState<{ account: string; open: boolean | null } | null>(null)
  useEffect(() => {
    if (!check) {
      setResult(null)
      return
    }
    let current = true
    void affiliateAvailable().then(open => {
      if (current) setResult({ account: check, open })
    })
    return () => { current = false }
  }, [check])
  const open = result?.account === check && result.open === true
  const legacy = (experimental || path === '/settings/subscription') && result?.account === check && result.open === false ? check : null
  const [invited, setInvited] = useState<string | null>(null)
  useEffect(() => {
    if (!legacy) return
    let current = true
    void referralsAvailable().then(available => {
      if (current) setInvited(available ? legacy : null)
    })
    return () => { current = false; setInvited(null) }
  }, [legacy])
  return <Availability.Provider value={{ open, invitations: !!legacy && invited === legacy, enabled: open && optedIn, checking: !!check && result?.account !== check }}>
    {children}
  </Availability.Provider>
}

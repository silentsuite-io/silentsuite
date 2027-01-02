'use client'

import { createContext, useContext, useEffect, useState } from 'react'
import { isHostedBillingAccount } from '@/app/hooks/use-trial-countdown'
import { isAndroidBundle } from '@/app/lib/android-bundle'
import { isDesktopBundle } from '@/app/lib/desktop-bundle'
import { isIOSStore } from '@/app/lib/ios-store'
import { invitationsAvailable } from '@/app/lib/hosted-referrals'
import { useAuthStore } from '@/app/stores/use-auth-store'

const Availability = createContext({ open: false, checking: false })
export const useInvitationAvailability = () => useContext(Availability)

function hostedAccount() {
  try { return isHostedBillingAccount() } catch { return false }
}

// Like Subscription, invitations stay out of the store apps. The desktop app opens
// Subscription in the browser, and Billing refuses this request from its origin.
export function InvitationAvailability({ children }: { children: React.ReactNode }) {
  const account = useAuthStore(s => s.user?.isAdmin ? null : s.user?.id)
  // Read the browser's server address after mount.
  const [mounted, setMounted] = useState(false)
  useEffect(() => setMounted(true), [])
  const check = mounted && !isIOSStore && !isAndroidBundle && !isDesktopBundle && account && account !== 'self-hosted'
    && hostedAccount() ? account : null
  const [result, setResult] = useState<{ account: string; open: boolean } | null>(null)
  useEffect(() => {
    if (!check) return
    let current = true
    void invitationsAvailable().then(open => {
      if (current) setResult({ account: check, open: open === true })
    })
    return () => { current = false; setResult(null) }
  }, [check])
  const known = result?.account === check ? result : null
  return <Availability.Provider value={{ open: known?.open === true, checking: !mounted || (!!check && !known) }}>
    {children}
  </Availability.Provider>
}

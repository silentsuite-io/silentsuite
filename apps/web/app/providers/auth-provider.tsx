'use client'

import { useState, useEffect, useRef } from 'react'
import { isAndroidBundle } from '@/app/lib/android-bundle'
import { AndroidOpening } from '@/app/components/android-opening'
import { BrandName } from '@/app/components/brand-name'
import { isIOSStore } from '@/app/lib/ios-store'
import { isDesktopBundle } from '@/app/lib/desktop-bundle'
import { useAuthStore, watchSignedOutElsewhere } from '@/app/stores/use-auth-store'

const DEGRADED_RETRY_INTERVAL_MS = 60_000 // retry billing every 60s in degraded mode

function LoadingSpinner() {
  return (
    <div className="flex min-h-screen flex-col items-center justify-center gap-4 bg-[rgb(var(--background))]">
      <div className="flex h-12 w-12 items-center justify-center rounded-xl">
        <span className="h-11 w-11 bg-contain bg-center bg-no-repeat" style={{ backgroundImage: "url('/logo-shield.svg')" }} aria-hidden="true" />
      </div>
      <div className="flex flex-col items-center gap-2">
        <span className="text-sm font-semibold tracking-[-0.04em]">
          <BrandName accent="text-[rgb(var(--primary))]" name="text-[rgb(var(--foreground))]" />
        </span>
        <div className="flex items-center gap-2">
          <div className="h-1.5 w-1.5 animate-pulse rounded-full bg-[rgb(var(--primary))]" />
          <span className="text-xs text-[rgb(var(--muted))]">Decrypting your workspace...</span>
        </div>
      </div>
    </div>
  )
}

export function AuthProvider({ children }: { children: React.ReactNode }) {
  const restoreSession = useAuthStore((s) => s.restoreSession)
  const fetchSubscription = useAuthStore((s) => s.fetchSubscription)
  const retryBillingConnection = useAuthStore((s) => s.retryBillingConnection)
  // A subscription read can succeed while the restored user still lacks a confirmed identity.
  const retryUser = useAuthStore((s) => s.isAuthenticated && (s.isDegraded() || (s.user?.planId === 'unknown' && !s.user.email)) ? s.user : null)
  const desktopCheckAt = useAuthStore((s) => s.desktopCheckAt)
  const [isInitialized, setIsInitialized] = useState(false)
  const retryTimerRef = useRef<ReturnType<typeof setInterval> | null>(null)

  useEffect(() => {
    restoreSession()
      // iOS restore already checked access. Don't delay offline launch with a second network timeout.
      .then(() => {
        if (isIOSStore) return
        if (isAndroidBundle) {
          const state = useAuthStore.getState()
          // No plan to check after sign-out. Offline admission already has
          // its own proof and expiry, so don't wait out a second timeout.
          if (!state.isAuthenticated) return
          if (state.isDegraded()) { void fetchSubscription(); return }
        }
        // An unknown plan allows writes. Keep editors behind this first read.
        return fetchSubscription()
      })
      .finally(() => setIsInitialized(true))
  }, [restoreSession, fetchSubscription])

  // A logout in another tab ends this tab's account too.
  useEffect(() => watchSignedOutElsewhere(), [])

  useEffect(() => {
    if (!isDesktopBundle || desktopCheckAt == null) return
    const check = () => { void fetchSubscription() }
    const onVisibility = () => { if (document.visibilityState === 'visible') check() }
    const timer = setTimeout(check, Math.min(Math.max(0, desktopCheckAt - Date.now()), 2_147_483_647))
    window.addEventListener('focus', check)
    window.addEventListener('pageshow', check)
    window.addEventListener('online', check)
    document.addEventListener('visibilitychange', onVisibility)
    return () => {
      clearTimeout(timer)
      window.removeEventListener('focus', check)
      window.removeEventListener('pageshow', check)
      window.removeEventListener('online', check)
      document.removeEventListener('visibilitychange', onVisibility)
    }
  }, [desktopCheckAt, fetchSubscription])

  // Auto-retry billing connection when in degraded mode
  useEffect(() => {
    if (!isDesktopBundle && retryUser && isInitialized) {
      retryTimerRef.current = setInterval(() => {
        if (useAuthStore.getState().user === retryUser) void retryBillingConnection()
      }, DEGRADED_RETRY_INTERVAL_MS)
    }
    return () => {
      if (retryTimerRef.current) {
        clearInterval(retryTimerRef.current)
        retryTimerRef.current = null
      }
    }
  }, [retryUser, isInitialized, retryBillingConnection])

  if (isAndroidBundle) return <AndroidOpening pending={!isInitialized}>{children}</AndroidOpening>
  if (!isInitialized) {
    return <LoadingSpinner />
  }

  return <>{children}</>
}

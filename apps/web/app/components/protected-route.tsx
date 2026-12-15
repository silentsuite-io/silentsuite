'use client'

import { createContext, useEffect, useLayoutEffect, useState } from 'react'
import { useRouter, usePathname } from 'next/navigation'
import { useTranslations } from 'next-intl'
import { useAuthStore } from '@/app/stores/use-auth-store'
import { androidBoundAccount, checkAndroidSession, isAndroidBundle } from '@/app/lib/android-bundle'
import { connectAndroidSettings } from '@/app/lib/android-settings-channel'
import { offlineGeneration } from '@/app/lib/offline-generation'
import type { verifyAndroidOfflineAccount } from '@/app/lib/offline-admission'

type OfflineProof = Awaited<ReturnType<typeof verifyAndroidOfflineAccount>>
export const AndroidOfflineAccount = createContext<OfflineProof>(null)

export function ProtectedRoute({ children }: { children: React.ReactNode }) {
  const t = useTranslations('SharedAccess')
  const { isAuthenticated, isLoading, user, subscriptionStatus } = useAuthStore()
  const email = useAuthStore((s) => s.user?.email)
  const invalidateAndroidSession = useAuthStore((s) => s.invalidateAndroidSession)
  const restoreSession = useAuthStore((s) => s.restoreSession)
  const fetchSubscription = useAuthStore((s) => s.fetchSubscription)
  const [retrying, setRetrying] = useState(false)
  // Inside the Android app a session is shown only for the account the view was
  // opened for, however it was restored. While the session's account is not
  // known it stays hidden and signed in; only a confirmed other account is signed out.
  const androidSession = isAndroidBundle && isAuthenticated ? checkAndroidSession(email, androidBoundAccount()) : 'allowed'

  const [proof, setProof] = useState<OfflineProof>(null)
  const [checking, setChecking] = useState(false)
  const offline = androidSession === 'unknown' && proof?.current() ? proof : null
  // Start the local check before the first paint to avoid flashing the retry prompt.
  useLayoutEffect(() => {
    if (androidSession !== 'unknown' || subscriptionStatus !== 'billing_unavailable' || !user?.rememberDevice || retrying) return
    const account = androidBoundAccount()
    if (!account) return
    try { if (!offlineGeneration()) return } catch { return }
    const client = connectAndroidSettings()
    if (!client) return
    let active = true
    let request = 0
    const confirm = async () => {
      const id = ++request
      const current = () => active && id === request
      setChecking(true)
      try {
        const { offlineBinding } = await client.request({ operation: 'readPresentation', args: {} })
        if (!current() || !offlineBinding) return
        const { verifyAndroidOfflineAccount } = await import('@/app/lib/offline-admission')
        const verified = await verifyAndroidOfflineAccount(offlineBinding, account)
        if (current() && verified?.current()) {
          client.close()
          setProof(verified)
          window.removeEventListener('focus', confirm)
        }
      } catch { /* Missing or unverifiable data keeps the existing retry screen. */ }
      finally {
        if (current()) setChecking(false)
      }
    }
    // A first request can race the native document commit, which sends focus.
    window.addEventListener('focus', confirm)
    void confirm()
    return () => {
      active = false
      setProof(null)
      client.close()
      window.removeEventListener('focus', confirm)
      setChecking(false)
    }
  }, [androidSession, subscriptionStatus, user, retrying])

  useEffect(() => {
    if (androidSession === 'mismatch') void invalidateAndroidSession()
  }, [androidSession, invalidateAndroidSession])
  const router = useRouter()
  const pathname = usePathname()

  useEffect(() => {
    if (!isLoading && !isAuthenticated) {
      router.replace(`/login?returnTo=${encodeURIComponent(pathname)}`)
    }
  }, [isAuthenticated, isLoading, router, pathname])

  if (!isAuthenticated || androidSession === 'mismatch') return null
  if (androidSession === 'unknown' && checking && !offline) {
    return <p role="status" className="p-6 text-center text-sm text-[rgb(var(--foreground))]">{t('checkingAccount')}</p>
  }
  if ((androidSession === 'unknown' && !offline) || (isAndroidBundle && retrying)) {
    const retry = async () => {
      if (retrying || isLoading) return
      setRetrying(true)
      try {
        await restoreSession()
        await fetchSubscription()
      } finally {
        setRetrying(false)
      }
    }
    return (
      <div className="p-6 text-center text-sm text-[rgb(var(--muted))]">
        <p role="status">{t('accountUnconfirmed')}</p>
        <button
          type="button"
          onClick={() => { void retry() }}
          disabled={retrying || isLoading}
          className="mt-3 min-h-11 rounded-lg border border-current px-4 font-medium text-[rgb(var(--foreground))] disabled:opacity-50"
        >
          {retrying || isLoading ? t('retrying') : t('retry')}
        </button>
      </div>
    )
  }
  return <AndroidOfflineAccount.Provider value={offline}>{children}</AndroidOfflineAccount.Provider>
}

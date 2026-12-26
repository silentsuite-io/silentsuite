'use client'

import { useMemo } from 'react'
import type { restoreSession } from '@silentsuite/core'
import { getAccountEpoch, isCurrentAccountEpoch } from '@/app/lib/account-epoch'
import { useAuthStore } from '@/app/stores/use-auth-store'
import { useEtebaseStore } from '@/app/stores/use-etebase-store'
import { useSyncStore } from '@/app/stores/use-sync-store'
import { verifiedNativeOrigin } from './native-origin'

type NativeAccount = Awaited<ReturnType<typeof restoreSession>>

export interface CalendarSession {
  account: NativeAccount
  fingerprint: string
  epoch: number
  origin: string
  userId: string
}

export function useHydratedNativeAccount() {
  return useEtebaseStore((s) => s.isInitialized && !s.restoreBlocked ? s.account as NativeAccount | null : null)
}

export function useCalendarSession() {
  const account = useHydratedNativeAccount()
  const fingerprint = useEtebaseStore((s) => s.accountFingerprint)
  const user = useAuthStore((s) => s.isAuthenticated ? s.user?.id : null)
  const epoch = getAccountEpoch()
  const origin = typeof window !== 'undefined' && window.isSecureContext && account && verifiedNativeOrigin(account.serverUrl)
  return useMemo((): CalendarSession | null => account && fingerprint && origin && user
    ? { account, fingerprint, epoch, origin, userId: user }
    : null, [account, fingerprint, epoch, origin, user])
}

export function holdsSession({ epoch, account, fingerprint, origin, userId }: CalendarSession) {
  const auth = useAuthStore.getState()
  const native = useEtebaseStore.getState()
  return window.isSecureContext && isCurrentAccountEpoch(epoch) && native.account === account && native.accountFingerprint === fingerprint
    && native.isInitialized && !native.restoreBlocked && auth.isAuthenticated && auth.user?.id === userId
    && verifiedNativeOrigin(account.serverUrl) === origin
}

// Keep browser-only outbound approval code out of the shared Android session path.
export function openCalendarScope(session: CalendarSession, options: {
  write: boolean
  enabled: () => boolean
  subscribe?: (check: () => void) => () => void
}) {
  const controller = new AbortController()
  const allowed = () => holdsSession(session) && !!session.account.authToken && navigator.onLine
    && useSyncStore.getState().isOnline && options.enabled()
    && (!options.write || useAuthStore.getState().canWrite())
  const check = () => { if (!allowed()) controller.abort() }
  const assertCurrent = () => {
    check()
    if (controller.signal.aborted) throw new DOMException('Calendar session ended', 'AbortError')
  }
  const unsubscribe = [useEtebaseStore.subscribe(check), useAuthStore.subscribe(check), useSyncStore.subscribe(check), ...(options.subscribe ? [options.subscribe(check)] : [])]
  window.addEventListener('offline', check)
  check()
  return {
    signal: controller.signal,
    assertCurrent,
    close() {
      controller.abort()
      for (const remove of unsubscribe) remove()
      window.removeEventListener('offline', check)
    },
  }
}

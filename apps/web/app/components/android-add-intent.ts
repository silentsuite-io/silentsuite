import { createContext, useContext, useEffect, type MutableRefObject, type RefObject } from 'react'
import { captureSessionBoundary, getAccountEpoch } from '@/app/lib/account-epoch'
import { androidBoundAccount, checkAndroidSession } from '@/app/lib/android-bundle'
import { useAuthStore } from '@/app/stores/use-auth-store'
import { AndroidOfflineAccount } from './protected-route'

export type Intent = { path: string; current: () => boolean }
export const Opening = createContext<MutableRefObject<Intent | null> | null>(null)
export const LoadedPage = createContext<string | null>(null)

export function createIntent(path: string): Intent | null {
  const bound = androidBoundAccount()
  const valid = captureSessionBoundary()
  if (!bound || !valid()) return null
  return { path, current: () => valid() && androidBoundAccount() === bound }
}

// Only the actual page button can consume an early tap. Its usual permission
// checks, notebook/list selection and editor behavior still apply.
export function useEarlyAdd(button: RefObject<HTMLButtonElement | null>, disabled?: boolean) {
  const intent = useContext(Opening)
  const path = useContext(LoadedPage)
  const offline = useContext(AndroidOfflineAccount)
  const epoch = getAccountEpoch()
  useEffect(() => {
    const tap = intent?.current
    if (!tap || !path || disabled || !button.current) return
    const delivery = intent
    const observer = new MutationObserver(deliver)
    function deliver() {
      if (document.querySelector('[role="dialog"],dialog[open]')) return
      observer.disconnect()
      if (!tap || delivery.current !== tap || !button.current || button.current.disabled) return
      delivery.current = null
      const { user, isAuthenticated, canWrite } = useAuthStore.getState()
      if (tap.path === path && tap.current() && epoch === getAccountEpoch() && isAuthenticated && canWrite()
        && checkAndroidSession(user?.email || (offline?.current() ? offline.email : null), androidBoundAccount()) === 'allowed') button.current.click()
    }
    // A release notice may be on top. Recheck ownership after it closes.
    observer.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ['open', 'role'] })
    deliver()
    return () => observer.disconnect()
  }, [intent, path, disabled, button, epoch, offline])
  // A manual tap before the snapshot lands replaces the queued one.
  return () => { if (intent) intent.current = null }
}

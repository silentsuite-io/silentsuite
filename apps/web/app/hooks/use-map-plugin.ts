import { useSyncExternalStore } from 'react'
import { isAndroidBundle } from '@/app/lib/android-bundle'
import { isDesktopBundle } from '@/app/lib/desktop-bundle'
import { isIOSStore } from '@/app/lib/ios-store'
import { useAuthStore } from '@/app/stores/use-auth-store'
import { useEtebaseStore } from '@/app/stores/use-etebase-store'

// Data only. Withdrawing the entry (null) also invalidates existing grants.
const entry = { version: 1, operation: 'selected-city-totals', view: 'city-map' }

export function supportedMapEntry(value: unknown): boolean {
  if (!value || typeof value !== 'object' || Object.getPrototypeOf(value) !== Object.prototype) return false
  const fields = value as Record<string, unknown>
  return Object.keys(fields).length === 3 && fields.version === 1 &&
    fields.operation === 'selected-city-totals' && fields.view === 'city-map'
}

const change = 'silentsuite-plugins'
type Preference = 'off' | 'catalog' | 'added' | 'enabled'

function subscribe(update: () => void) {
  window.addEventListener(change, update)
  window.addEventListener('storage', update)
  return () => {
    window.removeEventListener(change, update)
    window.removeEventListener('storage', update)
  }
}

export function useMapPlugin() {
  const account = useEtebaseStore(s => s.accountFingerprint)
  const locked = useEtebaseStore(s => s.restoreBlocked)
  const free = useAuthStore(s => s.hostedPlan === 'free')
  const available = !!account && !locked && !free && !isAndroidBundle && !isDesktopBundle && !isIOSStore && supportedMapEntry(entry)
  // Consent belongs only to this operation and version in this browser.
  const key = `${change}/selected-city-totals/v1/${account}`
  const state = useSyncExternalStore(subscribe, (): Preference => {
    if (!available) return 'off'
    try {
      const value = localStorage.getItem(key)
      if (value === 'catalog' || value === 'added' || value === 'enabled') return value
    } catch { /* Storage is unavailable. */ }
    return 'off'
  }, () => 'off' as const)

  function save(next: Preference) {
    if (!available) return
    if (next === 'off') localStorage.removeItem(key)
    else localStorage.setItem(key, next)
    window.dispatchEvent(new Event(change))
  }
  return { available, state, save }
}

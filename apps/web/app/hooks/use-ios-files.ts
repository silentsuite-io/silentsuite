import { useSyncExternalStore } from 'react'
import { useEtebaseStore } from '@/app/stores/use-etebase-store'
import { isIOSStore } from '@/app/lib/ios-store'

const key = 'silentsuite-ios-files:'

function subscribe(change: () => void) {
  window.addEventListener(key, change)
  return () => window.removeEventListener(key, change)
}

export function useIOSFiles() {
  const account = useEtebaseStore(s => s.accountFingerprint)
  const enabled = useSyncExternalStore(subscribe, () => {
    try { return isIOSStore && !!account && localStorage.getItem(key + account) === 'on' }
    catch { return false }
  }, () => false)
  function toggle() {
    if (!account || !isIOSStore) return
    if (enabled) localStorage.removeItem(key + account)
    else localStorage.setItem(key + account, 'on')
    window.dispatchEvent(new Event(key))
  }
  return { enabled, toggle, account }
}

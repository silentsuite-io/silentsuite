'use client'

import { useMemo, useSyncExternalStore } from 'react'
import { z } from 'zod'
import { tabScopedStateStorage } from '@/app/lib/session-scope'
import { useEtebaseStore } from '@/app/stores/use-etebase-store'

// View names follow the same remember-device and sign-out rules as calendar names.
const key = 'silentsuite-calendar-views'
const view = z.object({
  name: z.string().trim().min(1).max(40),
  days: z.number().int().min(1).max(31),
  calendars: z.array(z.string().min(1)),
})
const schema = z.object({ fingerprint: z.string(), enabled: z.boolean(), views: z.array(view) })
type Preferences = Pick<z.infer<typeof schema>, 'enabled' | 'views'>
const off: Preferences = { enabled: false, views: [] }

function subscribe(refresh: () => void) {
  window.addEventListener('storage', refresh)
  window.addEventListener(key, refresh)
  return () => {
    window.removeEventListener('storage', refresh)
    window.removeEventListener(key, refresh)
  }
}

function read() {
  const raw = tabScopedStateStorage.getItem(key)
  return typeof raw === 'string' ? raw : null
}

export function useCalendarViews() {
  const fingerprint = useEtebaseStore(state => state.accountFingerprint)
  const raw = useSyncExternalStore(subscribe, read, () => null)
  const preferences = useMemo(() => {
    if (!raw || !fingerprint) return off
    try {
      const saved = schema.safeParse(JSON.parse(raw))
      return saved.success && saved.data.fingerprint === fingerprint ? saved.data : off
    } catch {
      return off
    }
  }, [fingerprint, raw])

  function save(next: Preferences) {
    if (!fingerprint || fingerprint !== useEtebaseStore.getState().accountFingerprint || read() !== raw) return false
    const value = JSON.stringify({ ...next, fingerprint })
    tabScopedStateStorage.setItem(key, value)
    window.dispatchEvent(new Event(key))
    return read() === value
  }

  return { ...preferences, save }
}

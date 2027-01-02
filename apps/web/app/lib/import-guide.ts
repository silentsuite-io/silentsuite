import { useSyncExternalStore } from 'react'

// Only a confirmed signup can arm the first visit. Never infer it from a blank
// calendar, a new browser, an upgrade or a missing local preference.
let signup: { user: string; epoch: number; desktop: boolean } | undefined

export function markNewSignup(user: string, epoch: number, desktop = window.location.hash === '#desktop') {
  signup = { user, epoch, desktop }
}

export function claimNewSignup(user: string, epoch: number, onDesktop?: () => void) {
  const pending = signup
  signup = undefined
  if (pending?.user !== user || pending.epoch !== epoch) return false
  if (pending.desktop) onDesktop?.()
  return true
}

export type GuideStatus = 'pending' | 'closed'
const key = 'silentsuite-import-guide:'

export function readGuide(owner: string | null) {
  if (!owner) return null
  try {
    const value = localStorage.getItem(key + owner)
    if (value === 'pending' || value === 'closed') return value
  } catch {}
  return null
}

export function saveGuide(owner: string, value: GuideStatus) {
  try {
    localStorage.setItem(key + owner, value)
    window.dispatchEvent(new Event(key))
  } catch {}
}

function subscribe(update: () => void) {
  window.addEventListener(key, update)
  window.addEventListener('storage', update)
  return () => {
    window.removeEventListener(key, update)
    window.removeEventListener('storage', update)
  }
}

export function useGuideStatus(owner: string | null) {
  return useSyncExternalStore(subscribe, () => readGuide(owner), () => null)
}

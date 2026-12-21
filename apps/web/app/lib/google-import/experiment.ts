import { useSyncExternalStore } from 'react'

const KEY = 'silentsuite-experimental-google-import-v1'

function read(): boolean {
  try {
    return localStorage.getItem(KEY) === 'on'
  } catch {
    return false
  }
}

export function writeGoogleImportExperiment(enabled: boolean) {
  if (enabled) localStorage.setItem(KEY, 'on')
  else localStorage.removeItem(KEY)
  // Browsers only send storage events to other tabs.
  window.dispatchEvent(new Event(KEY))
}

function subscribe(update: () => void) {
  window.addEventListener(KEY, update)
  window.addEventListener('storage', update)
  return () => {
    window.removeEventListener(KEY, update)
    window.removeEventListener('storage', update)
  }
}

export function useGoogleImportExperiment() {
  return useSyncExternalStore(subscribe, read, () => false)
}

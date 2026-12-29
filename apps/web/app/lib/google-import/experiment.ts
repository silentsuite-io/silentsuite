import { useSyncExternalStore } from 'react'

const KEY = 'silentsuite-experimental-google-import-v1'
const TASKS_KEY = 'silentsuite-experimental-google-tasks-v1'

// Tasks needs its own Google permission. An existing opt-in cannot enable it in other builds.
export function googleTasksAvailable() {
  return process.env.NEXT_PUBLIC_GOOGLE_TASKS_IMPORT === 'true'
}

function read(): boolean {
  try {
    return localStorage.getItem(KEY) === 'on'
  } catch {
    return false
  }
}

function readTasks(): boolean {
  try {
    return googleTasksAvailable() && read() && localStorage.getItem(TASKS_KEY) === 'on'
  } catch {
    return false
  }
}

export function writeGoogleImportExperiment(enabled: boolean, kind?: 'tasks') {
  const key = kind === 'tasks' ? TASKS_KEY : KEY
  if (enabled) localStorage.setItem(key, 'on')
  else localStorage.removeItem(key)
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

export function useGoogleImportExperiment(kind?: 'tasks') {
  return useSyncExternalStore(subscribe, kind === 'tasks' ? readTasks : read, () => false)
}

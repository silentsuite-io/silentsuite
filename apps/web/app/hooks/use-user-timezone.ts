'use client'

import { useSyncExternalStore } from 'react'
import { resolveUserTimezone } from '@/app/lib/tz'
import { usePreferencesStore } from '@/app/stores/use-preferences-store'

function onReturn(notify: () => void): () => void {
  document.addEventListener('visibilitychange', notify)
  return () => document.removeEventListener('visibilitychange', notify)
}

/** Zone the calendar shows times in. Browsers send no time zone event, so it is read again
 *  when the app comes back to the front, for example after travelling. */
export function useUserTimezone(): string {
  const preferred = usePreferencesStore((s) => s.defaultTimezone)
  const read = () => resolveUserTimezone(preferred)
  return useSyncExternalStore(onReturn, read, read)
}

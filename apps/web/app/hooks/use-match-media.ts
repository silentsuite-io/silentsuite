'use client'

import { useCallback, useSyncExternalStore } from 'react'

/** Whether a media query matches now; false where the browser has no matchMedia. */
export function useMatchMedia(query: string): boolean {
  // One subscribe function per query, so a render does not drop and add the listener again.
  const subscribe = useCallback((notify: () => void) => {
    if (typeof window.matchMedia !== 'function') return () => {}
    const list = window.matchMedia(query)
    list.addEventListener('change', notify)
    return () => list.removeEventListener('change', notify)
  }, [query])
  return useSyncExternalStore(
    subscribe,
    () => typeof window.matchMedia === 'function' && window.matchMedia(query).matches,
    () => false,
  )
}

export function usePhoneLayout() {
  return useMatchMedia('(max-width: 767.98px)')
}

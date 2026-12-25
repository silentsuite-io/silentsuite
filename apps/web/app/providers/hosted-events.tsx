'use client'

import { useLayoutEffect, useRef } from 'react'
import { useAndroidPresentation } from '../lib/android-presentation'
import { isAndroidBundle } from '../lib/android-bundle'
import { subscribeHostedChanges, useHostedEnabled, useHostedSession } from '../lib/hosted-caldav/client'
import { purge } from '../lib/hosted-events/proposals'
import { hostedEvents, resetHostedEvents, startHostedEvents } from '../stores/hosted-events'
import { useSyncStore } from '../stores/use-sync-store'

export function HostedEvents() {
  const session = useHostedSession()
  const enabled = useHostedEnabled(session)
  const admitted = useRef<string | null>(null)
  const { calendar } = useAndroidPresentation()
  useLayoutEffect(() => {
    if (!session) return
    if (!enabled || !calendar) {
      // The native preference is false while readPresentation is still pending.
      if (isAndroidBundle && admitted.current !== session.fingerprint) return
      admitted.current = null
      try { purge(session) } catch { /* Storage is unavailable. */ }
      return
    }
    admitted.current = session.fingerprint
    const owner = startHostedEvents(session)
    const refresh = () => owner.poll()
    const returned = () => owner.poll(true)
    const unsubscribe = subscribeHostedChanges(sourceId => {
      owner.clear(sourceId)
      void owner.refresh()
    })
    const sync = useSyncStore.subscribe((next, old) => {
      if (next.isOnline && (!old.isOnline || next.lastSyncedAt !== old.lastSyncedAt)) owner.poll(!old.isOnline)
    })
    const timer = setInterval(refresh, 60000)
    window.addEventListener('focus', returned)
    return () => {
      clearInterval(timer)
      unsubscribe()
      sync()
      window.removeEventListener('focus', returned)
      if (hostedEvents() === owner) resetHostedEvents()
    }
  }, [session, enabled, calendar])
  return null
}

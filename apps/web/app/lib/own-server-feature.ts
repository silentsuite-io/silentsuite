'use client'

import { useEffect, useState } from 'react'
import { useAuthStore } from '@/app/stores/use-auth-store'
import type { CalendarSession } from './calendar-session'

/**
 * True until the user's own server confirms an optional feature. Any failure counts as missing: a
 * server without the feature sends no cross-origin headers, so the hosted app sees a network error
 * and not its 404. Hosted accounts are not asked. `ask` must be a stable function.
 */
export function useOwnServerLacks(session: CalendarSession | null, ask: (session: CalendarSession) => Promise<unknown>) {
  const own = useAuthStore((s) => s.user?.id === 'self-hosted')
  const [confirmed, setConfirmed] = useState<CalendarSession | null>(null)
  useEffect(() => {
    if (!own || !session) return
    let current = true
    void ask(session).then(() => { if (current) setConfirmed(session) }, () => undefined)
    return () => { current = false }
  }, [own, session, ask])
  return own && (!session || confirmed !== session)
}

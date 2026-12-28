'use client'

import { useEffect, useState } from 'react'
import { connectAndroidSettings, type AndroidSettingsResult } from '@/app/lib/android-settings-channel'

type Navigation = AndroidSettingsResult<'readNavigation'>
export type SystemLabel = NonNullable<Navigation['calendar']['label']>
export type SyncTone = 'synced' | 'busy' | 'off' | 'attention'

const progress: SystemLabel[] = ['SYNCING', 'SETTLING', 'QUEUED', 'REQUESTED']

export function systemTone(label: SystemLabel): SyncTone {
  if (label === 'SYNCED') return 'synced'
  if (progress.includes(label)) return 'busy'
  return label === 'CHECKING' || label === 'MANUAL' || label === 'NEVER_SYNCED' || label === 'SYNC_PAUSED' ? 'off' : 'attention'
}

const severity: SyncTone[] = ['synced', 'busy', 'off', 'attention']
export const worseTone = (a: SyncTone, b: SyncTone) => severity.indexOf(a) > severity.indexOf(b) ? a : b

// The halo and the hollow ring tell busy and off apart from synced without color or motion.
export const busyDot = 'bg-[rgb(var(--primary))] ring-4 ring-[rgb(var(--primary))]/25 motion-safe:animate-pulse'
const dots: Record<SyncTone, string> = {
  synced: 'bg-success-600 dark:bg-success-400',
  busy: busyDot,
  off: 'border-2 border-[rgb(var(--muted))]',
  attention: 'bg-amber-600 dark:bg-amber-400',
}

/** Decorative: the caller gives the status in words to screen readers. */
export function StatusDot({ tone }: { tone: SyncTone }) {
  return <span aria-hidden="true" data-tone={tone} className={`h-2.5 w-2.5 shrink-0 rounded-full ${dots[tone]}`} />
}

/** The device's sync state per type; null outside the Android app. */
export function useNavigationStatus() {
  const [data, setData] = useState<Navigation | null>(null)
  useEffect(() => {
    let generation = 0
    async function refresh() {
      const current = ++generation
      // A client belongs to one session. The header outlives a session restore, so it connects each time.
      const client = connectAndroidSettings()
      if (!client) return
      const result = await client.request({ operation: 'readNavigation', args: {} }).catch(() => null)
      client.close()
      if (current === generation) setData(result)
    }
    void refresh()
    window.addEventListener('systemsyncchange', refresh)
    window.addEventListener('focus', refresh)
    return () => {
      generation++
      window.removeEventListener('systemsyncchange', refresh)
      window.removeEventListener('focus', refresh)
    }
  }, [])
  return data
}

/** What the device is syncing right now, most active first, or undefined. */
export function useSystemSyncProgress(): SystemLabel | undefined {
  const data = useNavigationStatus()
  return data ? progress.find(label => Object.values(data).some(entry => entry.label === label)) : undefined
}

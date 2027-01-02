import { useEffect, useRef, useState } from 'react'
import { useTranslations } from 'next-intl'
import { getAccountEpoch, isCurrentAccountEpoch } from '@/app/lib/account-epoch'
import type { AndroidServiceStatus } from '@/app/lib/android-settings-channel'

type Step = 'repair' | 'sync'

// Pausing automatic sync does not invalidate a completed manual sync.
export function calendarSyncComplete(status?: AndroidServiceStatus) {
  return !!status?.lastSuccessAt && ['SYNCED', 'MANUAL', 'SYNC_PAUSED'].includes(status.label)
}

/** The bridge acknowledges a launch or enqueue before Android reports the result. */
export function useCalendarOpen(status: AndroidServiceStatus | undefined, fixing: boolean,
  busy: boolean, failed: boolean, open: () => void, sync: () => void, repair: () => void, ready = true) {
  const t = useTranslations('SystemSync')
  const [pending, setPending] = useState<Step | null>(null)
  const epoch = useRef(0)
  const requested = useRef<AndroidServiceStatus | undefined>(undefined)
  const first = status?.lastSuccessAt === null
  const active = status && ['CHECKING', 'SYNCING', 'SETTLING', 'QUEUED', 'REQUESTED'].includes(status.label)

  useEffect(() => {
    if (!pending) return
    // A background job that finishes much later must not take over the screen.
    const cancel = () => setPending(null)
    const timeout = window.setTimeout(cancel, 60000)
    if (pending === 'sync') document.addEventListener('visibilitychange', cancel)
    return () => {
      clearTimeout(timeout)
      document.removeEventListener('visibilitychange', cancel)
    }
  }, [pending])

  useEffect(() => {
    if (!pending || busy) return
    if (!status || failed || !isCurrentAccountEpoch(epoch.current)) return setPending(null)
    if (requested.current === status) return
    if (active) {
      requested.current = status
      return
    }
    // The settings refresh immediately after enqueue can still see the previous result.
    if (pending === 'sync' && !fixing && !status.lastSuccessAt && status.label === requested.current?.label) return
    const succeeded = !fixing && calendarSyncComplete(status)
    // First-use setup also needs a provider baseline before launching the calendar.
    if (succeeded && !ready) return
    setPending(null)
    if (succeeded && document.visibilityState === 'visible') open()
  }, [pending, busy, failed, status, active, fixing, open, ready])

  return {
    label: fixing ? t('fixPermissions') : first ? t('syncNow') : t('open.calendar'),
    syncing: !!active,
    disabled: busy || (!fixing && first && (!!active || pending === 'sync')),
    onClick: () => {
      if (!fixing && !first) return open()
      epoch.current = getAccountEpoch()
      requested.current = status
      setPending(fixing ? 'repair' : 'sync')
      if (fixing) repair()
      else sync()
    },
  }
}

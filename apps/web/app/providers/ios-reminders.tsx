'use client'

import { useEffect, useState, useSyncExternalStore } from 'react'
import { useTranslations } from 'next-intl'
import { reminderOccurrences } from '@silentsuite/core'
import { captureSessionBoundary, getAccountEpoch, isCurrentAccountEpoch } from '@/app/lib/account-epoch'
import { MS_PER_MINUTE, NOTIFICATION_MAX_FUTURE_MS } from '@/app/lib/constants'
import { clearIOSReminders, remindersBridge, remindersOwner, setRemindersOwner, watchReminders } from '@/app/lib/ios-reminders'
import { useCalendarStore } from '@/app/stores/use-calendar-store'
import { useTaskStore } from '@/app/stores/use-task-store'
import { useEtebaseStore } from '@/app/stores/use-etebase-store'

function useOwner() {
  return useSyncExternalStore(watchReminders, remindersOwner, () => null)
}

export function IOSReminders() {
  const fingerprint = useEtebaseStore(s => s.accountFingerprint)
  const owner = useOwner()
  useEffect(() => {
    if (fingerprint && remindersOwner() !== fingerprint) void clearIOSReminders().catch(() => {})
  }, [fingerprint])
  return fingerprint && owner === fingerprint ? <Schedule key={owner} owner={owner} /> : null
}

function Schedule({ owner }: { owner: string }) {
  const events = useCalendarStore(s => s.events)
  const tasks = useTaskStore(s => s.tasks)
  const loaded = useEtebaseStore(s => s.domainLoadState.calendar === 'loaded' && s.domainLoadState.tasks === 'loaded')
  useEffect(() => {
    if (!loaded) return
    const epoch = getAccountEpoch()
    const active = captureSessionBoundary()
    const current = () => active() && isCurrentAccountEpoch(epoch) && remindersOwner() === owner
      && useEtebaseStore.getState().accountFingerprint === owner
    const schedule = async () => {
      if (!current()) return
      const now = Date.now()
      const alerts = new Map<string, { time: number; title: string }>()
      for (const item of [...events, ...tasks]) {
        try {
          for (const alarm of reminderOccurrences(item, now, now + NOTIFICATION_MAX_FUTURE_MS)) {
            const title = Array.from(alarm.occurrence.title.trim()).slice(0, 160).join('')
            alerts.set(alarm.id, { time: alarm.triggerAt, title })
          }
        } catch {
          // A malformed imported alarm must not block other reminders.
        }
      }
      try {
        const ok = await remindersBridge()?.postMessage([...alerts.values()].sort((a, b) => a.time - b.time).slice(0, 64))
        if (!ok && current()) await clearIOSReminders()
      } catch {
        // Retry on resume or the next refresh.
      }
    }
    void schedule()
    const interval = setInterval(schedule, 60 * MS_PER_MINUTE)
    const resume = () => { if (document.visibilityState === 'visible') void schedule() }
    document.addEventListener('visibilitychange', resume)
    return () => {
      clearInterval(interval)
      document.removeEventListener('visibilitychange', resume)
    }
  }, [events, tasks, owner, loaded])
  return null
}

export function IOSRemindersSetting() {
  const t = useTranslations('Experiments')
  const fingerprint = useEtebaseStore(s => s.accountFingerprint)
  const owner = useOwner()
  const enabled = !!fingerprint && owner === fingerprint
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  async function toggle() {
    if (!fingerprint || busy) return
    setBusy(true)
    setError('')
    try {
      if (enabled) return await clearIOSReminders()
      const epoch = getAccountEpoch()
      const active = captureSessionBoundary()
      const granted = await remindersBridge()?.postMessage('enable')
      if (!active() || !isCurrentAccountEpoch(epoch) || useEtebaseStore.getState().accountFingerprint !== fingerprint) return
      if (granted) setRemindersOwner(fingerprint)
      else setError(t('iosRemindersPermission'))
    } catch {
      setError(t('iosRemindersError'))
    } finally {
      setBusy(false)
    }
  }
  return (
    <div className="space-y-3 rounded-lg border border-[rgb(var(--border))] bg-[rgb(var(--surface))] p-4">
      <label className="flex items-center justify-between gap-4 font-medium text-[rgb(var(--foreground))]">
        {t('iosRemindersTitle')}
        <input type="checkbox" role="switch" checked={enabled} disabled={!fingerprint || busy}
          onChange={toggle} aria-describedby="ios-reminders-description" className="h-5 w-5 shrink-0 accent-emerald-600" />
      </label>
      <p id="ios-reminders-description" className="text-sm text-[rgb(var(--muted))]">{t('iosRemindersDescription')}</p>
      {error && <p role="alert" className="text-sm text-[rgb(var(--foreground))]">{error}</p>}
    </div>
  )
}

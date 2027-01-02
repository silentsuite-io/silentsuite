'use client'

import { createContext, useCallback, useContext, useEffect, useRef, useState } from 'react'
import { useLocale, useTranslations } from 'next-intl'
import { sendReminderSchedule } from '@/app/lib/reminder-schedule'
import { reminderNotificationActions, reminderNotificationOptions, type SnoozeMinutes } from '@/app/lib/notification-actions'
import { useCalendarStore } from '@/app/stores/use-calendar-store'
import { useTaskStore } from '@/app/stores/use-task-store'
import { useTimeFormat } from '@/app/hooks/use-time-format'
import { formatLocale } from '@/app/lib/date'
import { usePreferencesStore } from '@/app/stores/use-preferences-store'
import { NOTIFICATION_LOOKAHEAD_MS, NOTIFICATION_MAX_FUTURE_MS, MS_PER_MINUTE } from '@/app/lib/constants'
import { reminderOccurrences, checkOverdue } from '@silentsuite/core'
import type { CalendarEvent, ReminderOccurrence, Task } from '@silentsuite/core'

interface NotificationContextValue {
  permission: NotificationPermission | 'unsupported'
  requestPermission: () => Promise<NotificationPermission>
}

const NotificationContext = createContext<NotificationContextValue>({
  permission: 'unsupported',
  requestPermission: async () => 'denied',
})

export function useNotifications() {
  return useContext(NotificationContext)
}

interface ReminderText {
  locale: string | undefined
  hour12: boolean
  eventIn: (when: string) => string
}

/** "in 15 minutes", in the app's language. */
function timeUntil(ms: number, locale: string | undefined): string {
  const minutes = ms / MS_PER_MINUTE
  const [value, unit] = minutes >= 1440 ? [minutes / 1440, 'day' as const]
    : minutes >= 60 ? [minutes / 60, 'hour' as const] : [minutes, 'minute' as const]
  return new Intl.RelativeTimeFormat(locale).format(value, unit)
}

/** Play a notification sound using the Web Audio API */
function playNotificationSound(): void {
  try {
    const ctx = new (window.AudioContext || (window as any).webkitAudioContext)()
    const oscillator = ctx.createOscillator()
    const gain = ctx.createGain()

    oscillator.connect(gain)
    gain.connect(ctx.destination)

    // Two-tone chime: C5 then E5
    oscillator.type = 'sine'
    oscillator.frequency.setValueAtTime(523.25, ctx.currentTime) // C5
    oscillator.frequency.setValueAtTime(659.25, ctx.currentTime + 0.15) // E5

    gain.gain.setValueAtTime(0.2, ctx.currentTime)
    gain.gain.exponentialRampToValueAtTime(0.01, ctx.currentTime + 0.4)

    oscillator.start(ctx.currentTime)
    oscillator.stop(ctx.currentTime + 0.4)

    // Clean up
    oscillator.onended = () => {
      gain.disconnect()
      oscillator.disconnect()
      ctx.close()
    }
  } catch {
    // AudioContext may not be available or may be blocked by autoplay policy
  }
}

const REMINDER_REFRESH_MS = 60 * MS_PER_MINUTE

interface Reminder extends ReminderOccurrence {
  item: CalendarEvent | Task
  title: string
  body: string
}

type PendingReminder = { reminder: Reminder; handle: ReturnType<typeof setTimeout> }

function notification(item: CalendarEvent | Task, reminder: ReminderOccurrence, { locale, hour12, eventIn }: ReminderText): Reminder {
  const { absoluteAt, offset, relatedEnd, occurrence: { start, end, title } } = reminder
  const task = 'completed' in item
  if (task || item.allDay) {
    // These reminders can come days early, so the day is shown, with the time a task is due.
    const time = task && item.due_ical?.kind !== 'date' ? { hour: 'numeric', minute: '2-digit', hour12 } as const : {}
    const day = task ? item.due_date && end : start
    return { ...reminder, item, title, body: day ? day.toLocaleString(locale, { weekday: 'short', day: 'numeric', month: 'short', ...time }) : '' }
  }
  const time = (absoluteAt !== undefined ? new Date(absoluteAt) : start).toLocaleTimeString(locale, { hour: 'numeric', minute: '2-digit', hour12 })
  return {
    ...reminder, item,
    title: offset < 0 && !relatedEnd ? eventIn(timeUntil(-offset, locale)) : title,
    body: `${title} · ${time}`,
  }
}

function matchesNotification(a: Reminder, b: Reminder): boolean {
  return a.triggerAt === b.triggerAt && a.title === b.title && a.body === b.body
    && a.occurrence.start.getTime() === b.occurrence.start.getTime()
}

export function NotificationProvider({ children, disabled = false }: { children: React.ReactNode; disabled?: boolean }) {
  const events = useCalendarStore((s) => s.events)
  const tasks = useTaskStore((s) => s.tasks)
  const notificationSound = usePreferencesStore((s) => s.notificationSound)
  const notificationSnoozeMinutes = usePreferencesStore((s) => s.notificationSnoozeMinutes)
  const locale = useLocale()
  const hour12 = useTimeFormat() !== '24h'
  const t = useTranslations('Notifications')
  const [permission, setPermission] = useState<NotificationPermission | 'unsupported'>('unsupported')
  const pending = useRef(new Map<string, PendingReminder>())
  const snoozeTimers = useRef(new Map<string, ReturnType<typeof setTimeout>>())
  const itemsRef = useRef<(CalendarEvent | Task)[]>([])
  const lifecycle = useRef(0)
  const revision = useRef(0)
  const handles = useRef(new Map<string, string>())
  const notificationSoundRef = useRef(notificationSound)
  const localeRef = useRef(locale)
  const snoozeMinutesRef = useRef<SnoozeMinutes>(5)
  const actionLabelsRef = useRef({ snooze: '', dismiss: '' })
  actionLabelsRef.current = {
    snooze: t(notificationSnoozeMinutes === 60 ? 'snooze1Hour'
      : notificationSnoozeMinutes === 10 ? 'snooze10Minutes' : 'snooze5Minutes'),
    dismiss: t('dismiss'),
  }
  const textRef = useRef<ReminderText>(null!)
  textRef.current = { locale: formatLocale(locale), hour12, eventIn: (when) => t('eventIn', { when }) }

  // Keep sound preference ref in sync
  useEffect(() => {
    notificationSoundRef.current = notificationSound
  }, [notificationSound])

  useEffect(() => {
    localeRef.current = locale
  }, [locale])

  useEffect(() => {
    snoozeMinutesRef.current = notificationSnoozeMinutes
  }, [notificationSnoozeMinutes])

  // Check notification support
  useEffect(() => {
    if (typeof window !== 'undefined' && 'Notification' in window) {
      setPermission(Notification.permission)
    }
  }, [])

  const requestPermission = useCallback(async () => {
    if (typeof window === 'undefined' || !('Notification' in window)) {
      return 'denied' as NotificationPermission
    }
    const result = await Notification.requestPermission()
    setPermission(result)
    return result
  }, [])

  const schedule = useCallback(() => {
    if (Notification.permission !== 'granted') {
      setPermission(Notification.permission)
      return
    }
    const now = Date.now()
    const desired = new Map<string, Reminder>()
    const swAlarmData = []
    const nextHandles = new Map<string, string>()
    const currentItems = new Map<string, CalendarEvent | Task>()

    for (const item of itemsRef.current) {
      currentItems.set(item.id, item)
      for (const reminder of reminderOccurrences(item, now, now + NOTIFICATION_MAX_FUTURE_MS)) {
        // Tasks.org adds "when due" to tasks without a time. Here that would mean midnight.
        if ('completed' in item && reminder.relatedEnd && item.due_ical?.kind === 'date') continue
        const { id, triggerAt, occurrence } = reminder
        if (triggerAt < now + NOTIFICATION_LOOKAHEAD_MS) desired.set(id, notification(item, reminder, textRef.current))
        const handle = handles.current.get(id) ?? crypto.randomUUID()
        nextHandles.set(id, handle)
        swAlarmData.push({ id: handle, title: occurrence.title, triggerAt })
      }
    }

    // A timer may be queued by the browser but waiting to run. Keep it if the
    // same alarm still exists. Only previously pending alarms can fire overdue.
    const timers = pending.current
    for (const [id, entry] of timers) {
      if (entry.reminder.triggerAt <= now && !desired.has(id)) {
        const item = currentItems.get(entry.reminder.item.id)
        if (item === entry.reminder.item) desired.set(id, entry.reminder)
        else if (item) {
          const current = checkOverdue(entry.reminder, item)
          if (current) desired.set(id, notification(item, current, textRef.current))
        }
      }
      const current = desired.get(id)
      if (current && matchesNotification(entry.reminder, current)) {
        entry.reminder = current
        desired.delete(id)
      } else {
        clearTimeout(entry.handle)
        timers.delete(id)
      }
    }

    for (const [id, reminder] of desired) {
      const generation = lifecycle.current
      const tag = nextHandles.get(id) ?? handles.current.get(id) ?? crypto.randomUUID()
      const handle = setTimeout(async () => {
        const entry = timers.get(id)
        if (!entry || entry.handle !== handle) return
        timers.delete(id)
        const { title, body } = entry.reminder
        const canDeliver = () => lifecycle.current === generation && Notification.permission === 'granted'
        if (!canDeliver()) return
        const options = reminderNotificationOptions({ body, tag, timestamp: entry.reminder.triggerAt, locale: localeRef.current, silent: !notificationSoundRef.current })
        let chimed = false
        if ('serviceWorker' in navigator) {
          try {
            const registration = await navigator.serviceWorker.ready
            // After sleep the worker can be first, often without the event's name. Put the full text
            // in its place without alerting a second time.
            const shown = await registration.getNotifications?.({ tag }).catch(() => [])
            if (!canDeliver()) return
            const alerted = shown?.some((other) => other.data?.triggerAt === entry.reminder.triggerAt)
            if (notificationSoundRef.current && !alerted) playNotificationSound()
            chimed = true
            await registration.showNotification(title, {
              ...options,
              ...(alerted ? { silent: true, renotify: false, vibrate: undefined } : {}),
              actions: reminderNotificationActions(actionLabelsRef.current, snoozeMinutesRef.current, (Notification as typeof Notification & { maxActions?: number }).maxActions ?? 2),
              data: { alarmId: tag, triggerAt: entry.reminder.triggerAt },
            } as NotificationOptions)
            navigator.serviceWorker?.controller?.postMessage({ type: 'MARK_ALARM_FIRED', alarmId: tag })
            return
          } catch {
            // Fall back to the basic browser notification.
          }
        }
        if (canDeliver()) {
          if (notificationSoundRef.current && !chimed) playNotificationSound()
          new Notification(title, options)
          navigator.serviceWorker?.controller?.postMessage({ type: 'MARK_ALARM_FIRED', alarmId: tag })
        }
      }, Math.max(0, reminder.triggerAt - now))
      timers.set(id, { reminder, handle })
    }

    handles.current = nextHandles
    const worker = navigator.serviceWorker?.controller
    const version = ++revision.current
    if (worker) {
      void sendReminderSchedule(worker, swAlarmData, () => revision.current === version,
        localeRef.current, snoozeMinutesRef.current, !notificationSoundRef.current).catch(() => {
        // The active page still owns its timers if the worker has gone away.
      })
      worker.postMessage({ type: 'SYNC_SNOOZES' })
    }
  }, [])

  useEffect(() => {
    if (disabled || permission !== 'granted') return
    const timers = pending.current
    const activeSnoozeTimers = snoozeTimers.current
    const interval = setInterval(schedule, REMINDER_REFRESH_MS)
    const onVisible = () => { if (document.visibilityState === 'visible') schedule() }
    document.addEventListener('visibilitychange', onVisible)

    const onWorkerMessage = (event: MessageEvent) => {
      if (event.data?.type !== 'ALARM_SNOOZED') return
      const { alarmId, snoozeUntil } = event.data as { alarmId?: string; snoozeUntil?: number }
      if (typeof alarmId !== 'string' || typeof snoozeUntil !== 'number' || !Number.isSafeInteger(snoozeUntil)) return
      const existing = snoozeTimers.current.get(alarmId)
      if (existing) clearTimeout(existing)
      const generation = lifecycle.current
      const handle = setTimeout(() => {
        snoozeTimers.current.delete(alarmId)
        if (lifecycle.current !== generation || Notification.permission !== 'granted') return
        navigator.serviceWorker?.controller?.postMessage({ type: 'CHECK_ALARMS' })
      }, Math.max(0, snoozeUntil - Date.now()))
      snoozeTimers.current.set(alarmId, handle)
    }
    const sw = navigator.serviceWorker
    // On startup the page has no overdue timers of its own. Ask the worker to
    // recover missed alarms inside a message event before it can go idle.
    sw?.controller?.postMessage({ type: 'CHECK_ALARMS' })
    sw?.addEventListener?.('controllerchange', schedule)
    sw?.addEventListener?.('message', onWorkerMessage)
    let active = true
    void sw?.ready.then(async (registration) => {
      if (!active || !('periodicSync' in registration)) return
      await (registration as any).periodicSync.register('check-alarms', { minInterval: MS_PER_MINUTE })
    }).catch(() => {
      // Periodic sync is optional and may be denied.
    })

    return () => {
      active = false
      sw?.removeEventListener?.('controllerchange', schedule)
      sw?.removeEventListener?.('message', onWorkerMessage)
      lifecycle.current++
      revision.current++
      handles.current.clear()
      clearInterval(interval)
      document.removeEventListener('visibilitychange', onVisible)
      for (const { handle } of timers.values()) clearTimeout(handle)
      timers.clear()
      for (const handle of activeSnoozeTimers.values()) clearTimeout(handle)
      activeSnoozeTimers.clear()
    }
  }, [disabled, permission, schedule])

  useEffect(() => {
    itemsRef.current = [...events, ...tasks]
    if (!disabled && permission === 'granted') schedule()
  }, [disabled, events, tasks, permission, schedule, locale, hour12, notificationSound, notificationSnoozeMinutes])

  return (
    <NotificationContext.Provider value={{ permission, requestPermission }}>
      {children}
    </NotificationContext.Provider>
  )
}

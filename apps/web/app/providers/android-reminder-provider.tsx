'use client'

import { useEffect, useState, type ReactNode } from 'react'
import { useRouter } from 'next/navigation'
import { useTranslations } from 'next-intl'
import { getAccountEpoch, isCurrentAccountEpoch } from '@/app/lib/account-epoch'
import { allowsAndroidQueueReplay, androidBoundAccount, checkAndroidSession } from '@/app/lib/android-bundle'
import { connectAndroidSettings } from '@/app/lib/android-settings-channel'
import { hasOpenEditor } from '@/app/lib/open-editor'
import { askReminderTarget, findReminderTarget } from '@/app/lib/android-reminder-target'
import { publishReminderProblems } from '@/app/lib/android-reminder-problem'
import { publishReminders, reminderItemKey, type ReminderDomain, type ReminderItem } from '@/app/lib/android-reminders'
import { useAuthStore } from '@/app/stores/use-auth-store'
import { showWarningToast } from '@/app/stores/use-toast-store'
import { useCalendarStore } from '@/app/stores/use-calendar-store'
import { useTaskStore } from '@/app/stores/use-task-store'
import { hydratedReminderRows, useDomainSnapshotStore } from '@/app/stores/use-domain-snapshot-store'
import { useEtebaseStore } from '@/app/stores/use-etebase-store'
import { NotificationProvider } from './notification-provider'

export function AndroidReminderProvider({ children }: { children: ReactNode }) {
  // A failed bridge cannot transfer ownership back to the page.
  const [native, setNative] = useState(true)
  const router = useRouter()
  const t = useTranslations('AndroidSettings')
  const epoch = getAccountEpoch()
  useEffect(() => {
    const client = connectAndroidSettings()
    if (!client) { setNative(false); return }
    const bound = androidBoundAccount()
    let fingerprint: string | null = null
    let disposed = false
    let serial = 0
    let running = false
    let enabled: boolean | undefined
    const dirty = { calendar: new Set<string>(), tasks: new Set<string>() }
    function current() {
      const auth = useAuthStore.getState()
      const state = useEtebaseStore.getState()
      if (disposed || !isCurrentAccountEpoch(epoch) || !auth.isAuthenticated || !bound ||
          androidBoundAccount() !== bound || checkAndroidSession(auth.user?.email, bound) !== 'allowed' ||
          !state.accountFingerprint || !state.account || !allowsAndroidQueueReplay(epoch, state.accountFingerprint)) return false
      fingerprint ??= state.accountFingerprint
      return fingerprint === state.accountFingerprint
    }
    const refresh = () => {
      serial++
      if (running) return
      running = true
      queueMicrotask(async () => {
        const version = serial
        const valid = () => version === serial && current()
        try {
          if (!valid()) return
          const status = await client.request({ operation: 'readReminders', args: { takeRoute: true } })
          if (!current()) return
          publishReminderProblems(status)
          if (status.destination) {
            // Leave an open editor and its draft alone.
            if (hasOpenEditor()) showWarningToast(t('finishEditing'))
            else {
              if (status.item && status.at !== undefined) askReminderTarget(status.destination, status.item, status.at)
              router.push(status.destination === 'tasks' ? '/tasks/' : '/calendar/')
              void findReminderTarget('calendar', useCalendarStore.getState().events)
              void findReminderTarget('tasks', useTaskStore.getState().tasks)
            }
          }
          if (!valid()) return
          enabled = status.enabled
          setNative(enabled)
          if (!enabled) {
            dirty.calendar.clear()
            dirty.tasks.clear()
            return
          }
          for (const type of ['calendar', 'tasks'] as const) {
            if (!valid() || !status[type]) continue
            const items: ReminderItem[] = type === 'calendar' ? useCalendarStore.getState().events : useTaskStore.getState().tasks
            const state = useEtebaseStore.getState()
            if (state.domainLoadState[type] === 'loaded' &&
                useDomainSnapshotStore.getState().serverEpoch[type] === epoch) {
              if (await publishReminders(client, type, status[type], items, '', valid) && valid()) dirty[type].clear()
            } else {
              // An offline cache can be older than native state. Replace only explicitly changed rows.
              const shown = new Map(items.map(item => [reminderItemKey(item), item]))
              for (const key of dirty[type]) {
                const item = shown.get(key)
                if (!valid()) return
                if (await publishReminders(client, type, status[type], item ? [item] : [], key, valid) && valid())
                  dirty[type].delete(key)
              }
            }
          }
        } catch {
          // A route change or pause invalidates a transfer. Retry on the next verified focus.
        } finally {
          running = false
          if (!disposed && serial !== version) refresh()
        }
      })
    }
    function changed(type: ReminderDomain, before: ReminderItem[], after: ReminderItem[]) {
      if (enabled === false || after === before || hydratedReminderRows.has(after) || !current()) return
      const old = new Map(before.map(item => [reminderItemKey(item), item]))
      for (const item of after) {
        const key = reminderItemKey(item)
        if (old.get(key) !== item) dirty[type].add(key)
        old.delete(key)
      }
      for (const key of old.keys()) dirty[type].add(key)
      refresh()
    }
    const stop = [
      useCalendarStore.subscribe((s, p) => {
        if (s.events !== p.events) void findReminderTarget('calendar', s.events)
        changed('calendar', p.events, s.events)
      }),
      useTaskStore.subscribe((s, p) => {
        if (s.tasks !== p.tasks) void findReminderTarget('tasks', s.tasks)
        changed('tasks', p.tasks, s.tasks)
      }),
      useDomainSnapshotStore.subscribe((s, p) => {
        if (enabled !== false && (s.appliedEpoch.calendar !== p.appliedEpoch.calendar ||
          s.appliedEpoch.tasks !== p.appliedEpoch.tasks || s.serverEpoch.calendar !== p.serverEpoch.calendar ||
          s.serverEpoch.tasks !== p.serverEpoch.tasks)) refresh()
      }),
      useEtebaseStore.subscribe((s, p) => {
        if (s.accountFingerprint !== p.accountFingerprint || s.isInitialized !== p.isInitialized) refresh()
      }),
    ]
    const interval = setInterval(refresh, 60 * 60 * 1000)
    const onVisible = () => { if (document.visibilityState === 'visible') refresh() }
    document.addEventListener('visibilitychange', onVisible)
    window.addEventListener('focus', refresh)
    refresh()
    return () => {
      disposed = true
      publishReminderProblems(null)
      stop.forEach(unsubscribe => unsubscribe())
      clearInterval(interval)
      document.removeEventListener('visibilitychange', onVisible)
      window.removeEventListener('focus', refresh)
      client.close()
    }
  }, [epoch, router, t])
  return <NotificationProvider disabled={native}>{children}</NotificationProvider>
}

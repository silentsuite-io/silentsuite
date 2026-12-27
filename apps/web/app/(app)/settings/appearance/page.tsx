'use client'

import { isDesktopBundle } from '@/app/lib/desktop-bundle'
import { AppearanceSetting } from '../experimental/appearance-setting'
import { usePreferencesStore } from '@/app/stores/use-preferences-store'
import { useTranslations } from 'next-intl'
import { useNotifications } from '@/app/providers/notification-provider'

export default function AppearancePage() {
  const notificationSound = usePreferencesStore((s) => s.notificationSound)
  const setNotificationSound = usePreferencesStore((s) => s.setNotificationSound)
  const snoozeMinutes = usePreferencesStore((s) => s.notificationSnoozeMinutes)
  const setSnoozeMinutes = usePreferencesStore((s) => s.setNotificationSnoozeMinutes)
  const t = useTranslations('Notifications')
  const { permission, requestPermission } = useNotifications()

  if (isDesktopBundle) return <AppearanceSetting />

  return (
    <div className="space-y-4">
      <AppearanceSetting />
      <div className="space-y-2 rounded-lg border border-[rgb(var(--border))] p-4">
        <p className="text-xs text-[rgb(var(--muted))]">Notification sound</p>
        <label className="flex items-center justify-between cursor-pointer">
          <span className="text-sm text-[rgb(var(--foreground))]">
            Play sound when reminders fire
          </span>
          <input
            type="checkbox"
            checked={notificationSound}
            onChange={(e) => setNotificationSound(e.target.checked)}
            className="h-4 w-4 rounded border-[rgb(var(--border))] accent-emerald-500"
          />
        </label>
        <label className="flex flex-col gap-2 cursor-pointer sm:flex-row sm:items-center sm:justify-between sm:gap-4">
          <span>
            <span className="block text-sm text-[rgb(var(--foreground))]">{t('snoozeDuration')}</span>
            <span className="block text-xs text-[rgb(var(--muted))]">{t('snoozeDurationDescription')}</span>
          </span>
          <select
            aria-label={t('snoozeDuration')}
            value={snoozeMinutes}
            onChange={(e) => setSnoozeMinutes(Number(e.target.value) as 5 | 10 | 60)}
            className="min-h-12 w-full shrink-0 rounded-lg border border-[rgb(var(--border))] bg-transparent px-2 text-sm text-[rgb(var(--foreground))] sm:w-auto"
          >
            <option value={5}>{t('minutes5')}</option>
            <option value={10}>{t('minutes10')}</option>
            <option value={60}>{t('hour1')}</option>
          </select>
        </label>
        <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between sm:gap-4">
          <p className="text-xs text-[rgb(var(--muted))]" role="status">
            {t(permission === 'granted' ? 'permissionGranted'
              : permission === 'denied' ? 'permissionDenied'
              : permission === 'unsupported' ? 'permissionUnsupported' : 'permissionDefault')}
          </p>
          {permission === 'default' && (
            <button
              type="button"
              onClick={() => void requestPermission()}
              className="min-h-12 shrink-0 rounded-lg border border-[rgb(var(--border))] px-4 text-sm text-[rgb(var(--foreground))]"
            >
              {t('enableNotifications')}
            </button>
          )}
        </div>
      </div>
    </div>
  )
}

'use client'

import { isDesktopBundle } from '@/app/lib/desktop-bundle'
import { AppearanceSetting } from '../experimental/appearance-setting'
import { usePreferencesStore } from '@/app/stores/use-preferences-store'

export default function AppearancePage() {
  const notificationSound = usePreferencesStore((s) => s.notificationSound)
  const setNotificationSound = usePreferencesStore((s) => s.setNotificationSound)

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
      </div>
    </div>
  )
}

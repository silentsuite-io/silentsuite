'use client'

import { useTranslations } from 'next-intl'
import { useNotifications } from '@/app/providers/notification-provider'

/** Asks for browser notifications next to a reminder, until the browser has an answer. */
export function NotificationPrompt() {
  const t = useTranslations('CalendarEditorReminders')
  const { permission, requestPermission } = useNotifications()
  if (permission !== 'default') return null
  return (
    <div className="flex flex-col gap-2 rounded-xl border border-amber-500/25 bg-amber-500/10 px-3 py-3 sm:flex-row sm:items-center sm:justify-between">
      <span className="text-sm text-amber-700 dark:text-amber-300">
        {t('allowPrompt')}
      </span>
      <button
        type="button"
        onClick={() => void requestPermission()}
        className="rounded-full bg-amber-500 px-3 py-1.5 text-xs font-semibold text-white transition-colors hover:bg-amber-600 focus:outline-none focus-visible:ring-2 focus-visible:ring-emerald-500/[var(--accent-soft-alpha)] focus-visible:ring-offset-2 focus-visible:ring-offset-[rgb(var(--background))]"
      >
        {t('allow')}
      </button>
    </div>
  )
}

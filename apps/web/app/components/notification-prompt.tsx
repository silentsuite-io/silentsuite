'use client'

import { useTranslations } from 'next-intl'
import { isAndroidBundle } from '@/app/lib/android-bundle'
import { repairReminders, useAndroidReminderProblem } from '@/app/lib/android-reminder-problem'
import { connectAndroidSettings } from '@/app/lib/android-settings-channel'
import { useNotifications } from '@/app/providers/notification-provider'

/** Asks for browser notifications next to a reminder, until the browser has an answer. */
export function NotificationPrompt() {
  return isAndroidBundle ? <AndroidReminderPrompt /> : <BrowserNotificationPrompt />
}

/** In the Android app: says next to the reminder that it will not ring, and repairs it with one tap. */
function AndroidReminderPrompt() {
  const t = useTranslations('CalendarEditorReminders')
  const type = window.location.pathname.startsWith('/tasks') ? 'tasks' : 'calendar'
  const problem = useAndroidReminderProblem(state => state[type])
  if (!problem) return null
  return <Prompt text={t(problem === 'copies' ? 'silentCopies' : 'silent')} action={t(problem === 'copies' ? 'removeCopies' : 'turnOn')} onClick={() => {
    const client = connectAndroidSettings()
    if (!client) return
    // Android answers with its own question or screen; the state is read again afterwards.
    void client.request(repairReminders(type, problem)).catch(() => undefined).finally(() => {
      client.close()
      window.dispatchEvent(new Event('focus'))
    })
  }} />
}

function BrowserNotificationPrompt() {
  const t = useTranslations('CalendarEditorReminders')
  const { permission, requestPermission } = useNotifications()
  if (permission !== 'default') return null
  return <Prompt text={t('allowPrompt')} action={t('allow')} onClick={() => void requestPermission()} />
}

function Prompt({ text, action, onClick }: { text: string; action: string; onClick: () => void }) {
  return (
    <div className="flex flex-col gap-2 rounded-xl border border-amber-500/25 bg-amber-500/10 px-3 py-3 sm:flex-row sm:items-center sm:justify-between">
      <span className="text-sm text-amber-700 dark:text-amber-300">
        {text}
      </span>
      <button
        type="button"
        onClick={onClick}
        className="rounded-full bg-amber-500 px-3 py-1.5 text-xs font-semibold text-white transition-colors hover:bg-amber-600 focus:outline-none focus-visible:ring-2 focus-visible:ring-emerald-500/[var(--accent-soft-alpha)] focus-visible:ring-offset-2 focus-visible:ring-offset-[rgb(var(--background))]"
      >
        {action}
      </button>
    </div>
  )
}

import type { useTranslations } from 'next-intl'

type Reminders = ReturnType<typeof useTranslations<'CalendarEditorReminders'>>

// Keep the stored offset in minutes, even when a larger unit fits exactly.
export function reminderLabel(minutes: number, tr: Reminders): string {
  if (minutes === 0) return tr('atStart')
  if (minutes === 10080) return tr('weekBefore')
  if (minutes === 1440) return tr('dayBefore')
  if (minutes === 60) return tr('hourBefore')
  if (minutes % 10080 === 0) return tr('weeksBefore', { count: minutes / 10080 })
  if (minutes % 1440 === 0) return tr('daysBefore', { count: minutes / 1440 })
  if (minutes % 60 === 0) return tr('hoursBefore', { count: minutes / 60 })
  return tr('minutesBefore', { count: minutes })
}

'use client'

import { CalendarDisplaySettings } from './display-settings'
import { useMemo } from 'react'
import { useTranslations } from 'next-intl'
import type { DayBoundaryHour, DefaultReminder } from '@silentsuite/core'
import { usePreferencesStore } from '@/app/stores/use-preferences-store'

export default function CalendarPage() {
  const labels = useTranslations('SettingsCalendarOptions')
  const reminders = useTranslations('CalendarEditorReminders')
  const android = useTranslations('AndroidSettings')
  const t = useTranslations('Navigation')
  const firstDayOfWeek = usePreferencesStore((s) => s.firstDayOfWeek)
  const defaultReminder = usePreferencesStore((s) => s.defaultReminder)
  const dayStartHour = usePreferencesStore((s) => s.dayStartHour)
  const dayEndHour = usePreferencesStore((s) => s.dayEndHour)
  const setFirstDayOfWeek = usePreferencesStore((s) => s.setFirstDayOfWeek)
  const setDefaultReminder = usePreferencesStore((s) => s.setDefaultReminder)
  const setDayBounds = usePreferencesStore((s) => s.setDayBounds)

  const hourOptions = useMemo(() => Array.from({ length: 25 }, (_, hour) => hour as DayBoundaryHour), [])

  return (
    <section className="rounded-lg border border-[rgb(var(--border))] p-4 space-y-4">
      <h2 className="text-base font-semibold text-[rgb(var(--foreground))]">{t('calendar')}</h2>
      {/* First Day of Week */}
      <div className="space-y-2">
        <p className="text-xs text-[rgb(var(--muted))]">{android('firstDay')}</p>
        <div className="flex gap-2">
          <button
            type="button"
            onClick={() => setFirstDayOfWeek('monday')}
            className={`flex-1 rounded-md border px-3 py-2 text-sm font-medium transition-colors ${
              firstDayOfWeek === 'monday'
                ? 'border-emerald-700 bg-emerald-700 text-white'
                : 'border-[rgb(var(--border))] bg-[rgb(var(--surface))] text-[rgb(var(--foreground))] hover:border-[rgb(var(--muted))]'
            }`}
          >
            {labels('monday')}
          </button>
          <button
            type="button"
            onClick={() => setFirstDayOfWeek('sunday')}
            className={`flex-1 rounded-md border px-3 py-2 text-sm font-medium transition-colors ${
              firstDayOfWeek === 'sunday'
                ? 'border-emerald-700 bg-emerald-700 text-white'
                : 'border-[rgb(var(--border))] bg-[rgb(var(--surface))] text-[rgb(var(--foreground))] hover:border-[rgb(var(--muted))]'
            }`}
          >
            {labels('sunday')}
          </button>
        </div>
      </div>

      {/* Visible Day Bounds */}
      <div className="space-y-2">
        <p className="text-xs text-[rgb(var(--muted))]">{labels('hours')}</p>
        <div className="grid grid-cols-2 gap-2">
          <label className="space-y-1 text-xs text-[rgb(var(--muted))]">
            <span>{labels('start')}</span>
            <select
              value={dayStartHour}
              onChange={(e) => setDayBounds(Number(e.target.value) as DayBoundaryHour, dayEndHour)}
              className="w-full rounded-md border border-[rgb(var(--border))] bg-[rgb(var(--surface))] px-3 py-2 text-sm text-[rgb(var(--foreground))] focus:outline-none focus:ring-2 focus:ring-emerald-500"
            >
              {hourOptions.slice(0, 24).map((hour) => (
                <option key={hour} value={hour} disabled={hour >= dayEndHour}>
                  {String(hour).padStart(2, '0')}:00
                </option>
              ))}
            </select>
          </label>
          <label className="space-y-1 text-xs text-[rgb(var(--muted))]">
            <span>{labels('end')}</span>
            <select
              value={dayEndHour}
              onChange={(e) => setDayBounds(dayStartHour, Number(e.target.value) as DayBoundaryHour)}
              className="w-full rounded-md border border-[rgb(var(--border))] bg-[rgb(var(--surface))] px-3 py-2 text-sm text-[rgb(var(--foreground))] focus:outline-none focus:ring-2 focus:ring-emerald-500"
            >
              {hourOptions.slice(1).map((hour) => (
                <option key={hour} value={hour} disabled={hour <= dayStartHour}>
                  {String(hour).padStart(2, '0')}:00
                </option>
              ))}
            </select>
          </label>
        </div>
        <p className="text-xs text-[rgb(var(--muted))]">{labels('hint')}</p>
      </div>

      {/* Default Reminder */}
      <div className="space-y-2">
        <p className="text-xs text-[rgb(var(--muted))]">{labels('defaultReminder')}</p>
        <select
          aria-label={labels('defaultReminder')}
          value={defaultReminder}
          onChange={(e) => setDefaultReminder(e.target.value as DefaultReminder)}
          className="w-full rounded-md border border-[rgb(var(--border))] bg-[rgb(var(--surface))] px-3 py-2 text-sm text-[rgb(var(--foreground))] focus:outline-none focus:ring-2 focus:ring-emerald-500"
        >
          <option value="none">{labels('none')}</option>
          <option value="5">{reminders('minutesBefore', { count: 5 })}</option>
          <option value="15">{reminders('minutesBefore', { count: 15 })}</option>
          <option value="30">{reminders('minutesBefore', { count: 30 })}</option>
          <option value="60">{reminders('hourBefore')}</option>
          <option value="1440">{reminders('dayBefore')}</option>
        </select>
      </div>
      <div className="-mx-4 border-t border-[rgb(var(--border))] pt-2">
        <CalendarDisplaySettings />
      </div>
    </section>
  )
}

'use client'

import { useMemo } from 'react'
import { useTranslations } from 'next-intl'
import type { DayBoundaryHour, DefaultReminder } from '@silentsuite/core'
import { usePreferencesStore } from '@/app/stores/use-preferences-store'
import { isHolidayCountry } from '@/app/lib/public-holidays'
import { usePublicHolidaysSetting } from '@/app/lib/use-public-holidays-setting'

export default function CalendarPage() {
  const t = useTranslations('Navigation')
  const firstDayOfWeek = usePreferencesStore((s) => s.firstDayOfWeek)
  const defaultReminder = usePreferencesStore((s) => s.defaultReminder)
  const dayStartHour = usePreferencesStore((s) => s.dayStartHour)
  const dayEndHour = usePreferencesStore((s) => s.dayEndHour)
  const setFirstDayOfWeek = usePreferencesStore((s) => s.setFirstDayOfWeek)
  const setDefaultReminder = usePreferencesStore((s) => s.setDefaultReminder)
  const setDayBounds = usePreferencesStore((s) => s.setDayBounds)
  const { holidayCountry, setHolidayCountry, options: holidayCountryOptions, nextHoliday } = usePublicHolidaysSetting()

  const hourOptions = useMemo(() => Array.from({ length: 25 }, (_, hour) => hour as DayBoundaryHour), [])


  return (
    <section className="rounded-lg border border-[rgb(var(--border))] p-4 space-y-4">
      <h2 className="text-base font-semibold text-[rgb(var(--foreground))]">{t('calendar')}</h2>
      {/* First Day of Week */}
      <div className="space-y-2">
        <p className="text-xs text-[rgb(var(--muted))]">First day of week</p>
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
            Monday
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
            Sunday
          </button>
        </div>
      </div>

      {/* Visible Day Bounds */}
      <div className="space-y-2">
        <p className="text-xs text-[rgb(var(--muted))]">Visible calendar day</p>
        <div className="grid grid-cols-2 gap-2">
          <label className="space-y-1 text-xs text-[rgb(var(--muted))]">
            <span>Start</span>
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
            <span>End</span>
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
        <p className="text-xs text-[rgb(var(--muted))]">Choose 00:00–24:00 to show the full day.</p>
      </div>

      {/* Public Holidays */}
      <div className="space-y-3">
        <label htmlFor="public-holidays-country" className="block text-sm font-semibold text-[rgb(var(--foreground))]">{t('publicHolidays')}</label>
        <select
          id="public-holidays-country"
          aria-describedby="public-holidays-description"
          value={holidayCountry ?? ''}
          onChange={(e) => setHolidayCountry(isHolidayCountry(e.target.value) ? e.target.value : null)}
          className="min-h-12 w-full rounded-md border border-[rgb(var(--border))] bg-[rgb(var(--surface))] px-3 py-2 text-sm text-[rgb(var(--foreground))] focus:outline-none focus:ring-2 focus:ring-emerald-500"
        >
          <option value="">{t('publicHolidaysNone')}</option>
          {holidayCountryOptions.map((country) => (
            <option key={country.code} value={country.code}>{country.name}</option>
          ))}
        </select>
        <p id="public-holidays-description" className="max-w-prose text-sm leading-6 text-[rgb(var(--foreground)/0.86)]">{t('publicHolidaysDescription')}</p>
        {nextHoliday && <p className="text-sm font-semibold leading-6 text-[rgb(var(--foreground))]">{nextHoliday}</p>}
      </div>

      {/* Default Reminder */}
      <div className="space-y-2">
        <p className="text-xs text-[rgb(var(--muted))]">Default reminder for new events</p>
        <select
          aria-label="Default reminder for new events"
          value={defaultReminder}
          onChange={(e) => setDefaultReminder(e.target.value as DefaultReminder)}
          className="w-full rounded-md border border-[rgb(var(--border))] bg-[rgb(var(--surface))] px-3 py-2 text-sm text-[rgb(var(--foreground))] focus:outline-none focus:ring-2 focus:ring-emerald-500"
        >
          <option value="none">None</option>
          <option value="5">5 minutes before</option>
          <option value="15">15 minutes before</option>
          <option value="30">30 minutes before</option>
          <option value="60">1 hour before</option>
          <option value="1440">1 day before</option>
        </select>
      </div>
    </section>
  )
}

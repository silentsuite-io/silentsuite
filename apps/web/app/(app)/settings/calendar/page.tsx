'use client'

import { useMemo } from 'react'
import { useLocale, useTranslations } from 'next-intl'
import type { DayBoundaryHour, DefaultReminder } from '@silentsuite/core'
import { usePreferencesStore } from '@/app/stores/use-preferences-store'
import { HOLIDAY_COUNTRIES, isHolidayCountry, nextPublicHoliday } from '@/app/lib/public-holidays'
import { formatLocale } from '@/app/lib/date'

export default function CalendarPage() {
  const labels = useTranslations('SettingsCalendarOptions')
  const reminders = useTranslations('CalendarEditorReminders')
  const android = useTranslations('AndroidSettings')
  const t = useTranslations('Navigation')
  const locale = useLocale()
  const firstDayOfWeek = usePreferencesStore((s) => s.firstDayOfWeek)
  const defaultReminder = usePreferencesStore((s) => s.defaultReminder)
  const dayStartHour = usePreferencesStore((s) => s.dayStartHour)
  const dayEndHour = usePreferencesStore((s) => s.dayEndHour)
  const setFirstDayOfWeek = usePreferencesStore((s) => s.setFirstDayOfWeek)
  const setDefaultReminder = usePreferencesStore((s) => s.setDefaultReminder)
  const setDayBounds = usePreferencesStore((s) => s.setDayBounds)
  const holidayCountry = usePreferencesStore((s) => s.holidayCountry)
  const setHolidayCountry = usePreferencesStore((s) => s.setHolidayCountry)

  const hourOptions = useMemo(() => Array.from({ length: 25 }, (_, hour) => hour as DayBoundaryHour), [])

  // Country names in the user's language, sorted the way that language
  // sorts, with the English name as fallback where Intl has no answer.
  const holidayCountryOptions = useMemo(() => {
    let displayNames: Intl.DisplayNames | null = null
    try {
      displayNames = new Intl.DisplayNames([formatLocale(locale) ?? 'en'], { type: 'region' })
    } catch {
      displayNames = null
    }
    const collator = new Intl.Collator(formatLocale(locale) ?? 'en')
    // Scope qualifiers, so a bare country name never claims more than the
    // list holds: England and Wales only for GB, federal holidays for the
    // US, and dates that differ by state, province, or canton for AU, CA,
    // and CH, whose lists mix national and regional days.
    const scope: Partial<Record<string, string>> = {
      GB: t('publicHolidaysScopeEnglandWales'),
      US: t('publicHolidaysScopeFederal'),
      AU: t('publicHolidaysScopeVaries'),
      CA: t('publicHolidaysScopeVaries'),
      CH: t('publicHolidaysScopeVaries'),
    }
    return HOLIDAY_COUNTRIES
      .map((country) => {
        const name = displayNames?.of(country.code) ?? country.name
        const qualifier = scope[country.code]
        return { code: country.code, name: qualifier ? `${name} (${qualifier})` : name }
      })
      .sort((a, b) => collator.compare(a.name, b.name))
  }, [locale, t])

  // One line of proof the setting works: the next holiday it will show.
  const nextHoliday = useMemo(() => {
    if (!isHolidayCountry(holidayCountry)) return null
    const now = new Date()
    const today = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`
    const next = nextPublicHoliday(holidayCountry, today)
    if (!next) return null
    const [y, m, d] = next.date.split('-').map(Number)
    const date = new Date(y, m - 1, d).toLocaleDateString(formatLocale(locale), {
      weekday: 'short', month: 'short', day: 'numeric', year: 'numeric',
    })
    return t('publicHolidaysNext', { name: next.name, date })
  }, [holidayCountry, locale, t])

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
    </section>
  )
}

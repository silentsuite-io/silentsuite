'use client'

import { useMemo } from 'react'
import { useLocale, useTranslations } from 'next-intl'
import { usePreferencesStore } from '@/app/stores/use-preferences-store'
import { localDate, holidayYears } from '@/app/lib/public-holidays'
import { usePublicHolidays } from '@/app/lib/use-public-holidays'
import { formatLocale } from '@/app/lib/date'
import { PublicHolidayControls } from '@/app/components/public-holiday-controls'

export function PublicHolidaysSetting() {
  const t = useTranslations('Navigation')
  const locale = useLocale()
  const showCalendarControls = usePreferencesStore((s) => s.showCalendarControls) === true
  const setShowCalendarControls = usePreferencesStore((s) => s.setShowCalendarControls)
  const highlightHolidays = usePreferencesStore(s => s.highlightHolidays === true)
  const setHighlightHolidays = usePreferencesStore(s => s.setHighlightHolidays)
  const rows = usePublicHolidays()
  const years = holidayYears(rows)

  const nextHoliday = useMemo(() => {
    const today = localDate(new Date())
    const next = rows.find(row => row.date >= today)
    if (!next) return null
    const [y, m, d] = next.date.split('-').map(Number)
    const date = new Date(y, m - 1, d).toLocaleDateString(formatLocale(locale), {
      weekday: 'short', month: 'short', day: 'numeric', year: 'numeric',
    })
    return t('publicHolidaysNext', { name: next.name, date })
  }, [rows, locale, t])

  return (
    <section className="space-y-3 rounded-lg border border-[rgb(var(--border))] bg-[rgb(var(--surface))] p-4">
      <PublicHolidayControls idPrefix="public-holidays" describedBy="public-holidays-description" />
      <p id="public-holidays-description" className="max-w-prose text-sm leading-6 text-[rgb(var(--foreground)/0.86)]">
        {years && `${years.label} · `}{t('publicHolidaysDescription')}
      </p>
      {years && years.last < 2028 && (
        <p role="status" className="text-sm text-[rgb(var(--muted))]">
          {t('publicHolidaysMissing', { years: years.last === 2026 ? '2027–2028' : '2028' })}
        </p>
      )}
      {nextHoliday && <p className="text-sm font-semibold leading-6 text-[rgb(var(--foreground))]">{nextHoliday}</p>}
      <label className="flex min-h-11 items-center justify-between gap-4 text-sm font-medium">
        {t('highlightHolidays')}
        <input type="checkbox" role="switch" className="h-5 w-5 shrink-0 accent-emerald-600"
          checked={highlightHolidays} onChange={event => setHighlightHolidays(event.target.checked)} />
      </label>
      <div className="border-t border-[rgb(var(--border))] pt-3">
        <label className="flex min-h-11 items-center justify-between gap-4 text-sm font-medium text-[rgb(var(--foreground))]">
          {t('calendarViewButtons')}
          <input
            type="checkbox"
            role="switch"
            className="h-5 w-5 shrink-0 accent-emerald-600"
            checked={showCalendarControls}
            aria-describedby="calendar-view-buttons-description"
            onChange={(event) => setShowCalendarControls(event.target.checked)}
          />
        </label>
        <p id="calendar-view-buttons-description" className="max-w-prose text-sm leading-6 text-[rgb(var(--muted))]">
          {t('calendarViewButtonsDescription')}
        </p>
      </div>
    </section>
  )
}

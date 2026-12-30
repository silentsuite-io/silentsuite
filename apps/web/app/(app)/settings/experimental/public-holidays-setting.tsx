'use client'

import { useMemo } from 'react'
import { useLocale, useTranslations } from 'next-intl'
import { usePreferencesStore } from '@/app/stores/use-preferences-store'
import { regions, isHolidayCountry, localDate, holidayYears } from '@/app/lib/public-holidays'
import { usePublicHolidays } from '@/app/lib/use-public-holidays'
import { formatLocale } from '@/app/lib/date'

export function PublicHolidaysSetting() {
  const t = useTranslations('Navigation')
  const locale = useLocale()
  const holidayCountry = usePreferencesStore((s) => s.holidayCountry)
  const setHolidayCountry = usePreferencesStore((s) => s.setHolidayCountry)

  const holidayRegion = usePreferencesStore(s => s.holidayRegion)
  const rows = usePublicHolidays()
  const years = holidayYears(rows)
  const choices = isHolidayCountry(holidayCountry) ? Object.entries(regions[holidayCountry]) : []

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
    return Object.keys(regions)
      .map(code => ({ code, name: displayNames?.of(code) ?? code }))
      .sort((a, b) => collator.compare(a.name, b.name))
  }, [locale])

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
      <label htmlFor="public-holidays-country" className="block text-sm font-semibold text-[rgb(var(--foreground))]">{t('publicHolidays')}</label>
      <select
        id="public-holidays-country"
        aria-describedby="public-holidays-description"
        value={holidayCountry ?? ''}
        onChange={(e) => setHolidayCountry(isHolidayCountry(e.target.value) ? e.target.value : null)}
        className="min-h-12 w-full min-w-0 rounded-md border border-[rgb(var(--border))] bg-[rgb(var(--surface))] px-3 py-2 text-sm text-[rgb(var(--foreground))] focus:outline-none focus:ring-2 focus:ring-emerald-500"
      >
        <option value="">{t('publicHolidaysNone')}</option>
        {holidayCountryOptions.map((country) => (
          <option key={country.code} value={country.code}>{country.name}</option>
        ))}
      </select>
      {choices.length > 0 && (
        <>
          <label htmlFor="public-holidays-region" className="block text-sm font-medium">{t('publicHolidaysRegion')}</label>
          <select id="public-holidays-region" required value={holidayRegion ?? ''}
            onChange={event => setHolidayCountry(holidayCountry, event.target.value)}
            className="min-h-12 w-full min-w-0 rounded-md border border-[rgb(var(--border))] bg-[rgb(var(--surface))] px-3 py-2 text-sm text-[rgb(var(--foreground))] focus:outline-none focus:ring-2 focus:ring-emerald-500" >
            <option value="">{t('publicHolidaysChoose')}</option>
            {choices.map(([code, name]) => <option key={code} value={code}>{code === 'MET' ? t('publicHolidaysMainland') : name}</option>)}
          </select>
        </>
      )}
      <p id="public-holidays-description" className="max-w-prose text-sm leading-6 text-[rgb(var(--foreground)/0.86)]">
        {years && `${years.label} · `}{t('publicHolidaysDescription')}
      </p>
      {years && years.last < 2028 && (
        <p role="status" className="text-sm text-[rgb(var(--muted))]">
          {t('publicHolidaysMissing', { years: years.last === 2026 ? '2027–2028' : '2028' })}
        </p>
      )}
      {nextHoliday && <p className="text-sm font-semibold leading-6 text-[rgb(var(--foreground))]">{nextHoliday}</p>}
    </section>
  )
}

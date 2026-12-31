'use client'

import { useMemo } from 'react'
import { useLocale, useTranslations } from 'next-intl'
import { usePreferencesStore } from '@/app/stores/use-preferences-store'
import { regions, isHolidayCountry } from '@/app/lib/public-holidays'
import { formatLocale } from '@/app/lib/date'

/**
 * The one country and state or region choice for public holidays. Settings and
 * Calendar both render this, so the two places always read and write the same
 * local preference and cannot drift apart.
 */
export function PublicHolidayControls({ idPrefix, compact = false, describedBy }: {
  idPrefix: string
  compact?: boolean
  describedBy?: string
}) {
  const t = useTranslations('Navigation')
  const locale = useLocale()
  const holidayCountry = usePreferencesStore((s) => s.holidayCountry)
  const holidayRegion = usePreferencesStore((s) => s.holidayRegion)
  const setHolidayCountry = usePreferencesStore((s) => s.setHolidayCountry)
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

  const selectClassName = compact
    ? 'min-h-11 min-w-0 max-w-52 flex-1 rounded-xl border border-[rgb(var(--border))] bg-[rgb(var(--surface))] px-3 py-2 text-sm text-[rgb(var(--foreground))] focus:outline-none focus:ring-2 focus:ring-[rgb(var(--focus-ring))]'
    : 'min-h-12 w-full min-w-0 rounded-md border border-[rgb(var(--border))] bg-[rgb(var(--surface))] px-3 py-2 text-sm text-[rgb(var(--foreground))] focus:outline-none focus:ring-2 focus:ring-emerald-500'
  const labelClassName = compact
    ? 'shrink-0 text-sm font-medium text-[rgb(var(--foreground))]'
    : 'block text-sm font-semibold text-[rgb(var(--foreground))]'

  return (
    <div className={compact ? 'flex min-w-0 flex-wrap items-center gap-x-4 gap-y-2' : 'space-y-3'}>
      <div className={compact ? 'flex min-w-0 flex-1 basis-64 items-center gap-2' : 'space-y-3'}>
      <label htmlFor={`${idPrefix}-country`} className={labelClassName}>{t('publicHolidays')}</label>
      <select
        id={`${idPrefix}-country`}
        aria-describedby={describedBy}
        value={holidayCountry ?? ''}
        onChange={(e) => setHolidayCountry(isHolidayCountry(e.target.value) ? e.target.value : null)}
        className={selectClassName}
      >
        <option value="">{t('publicHolidaysNone')}</option>
        {holidayCountryOptions.map((country) => (
          <option key={country.code} value={country.code}>{country.name}</option>
        ))}
      </select>
      </div>
      {choices.length > 0 && (
        <div className={compact ? 'flex min-w-0 flex-1 basis-64 items-center gap-2' : 'space-y-3'}>
          <label htmlFor={`${idPrefix}-region`} className={compact ? labelClassName : 'block text-sm font-medium'}>
            {t('publicHolidaysRegion')}
          </label>
          <select
            id={`${idPrefix}-region`}
            required
            value={holidayRegion ?? ''}
            onChange={event => setHolidayCountry(holidayCountry, event.target.value)}
            className={selectClassName}
          >
            <option value="">{t('publicHolidaysChoose')}</option>
            {choices.map(([code, name]) => (
              <option key={code} value={code}>{code === 'MET' ? t('publicHolidaysMainland') : name}</option>
            ))}
          </select>
        </div>
      )}
      {choices.length > 0 && !holidayRegion && (
        <p role="status" className="basis-full text-sm text-[rgb(var(--muted))] sm:basis-auto">
          {t('publicHolidaysRegionNeeded')}
        </p>
      )}
    </div>
  )
}

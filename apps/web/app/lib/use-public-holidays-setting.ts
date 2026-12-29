'use client'

import { useMemo } from 'react'
import { useLocale, useTranslations } from 'next-intl'
import { formatLocale } from '@/app/lib/date'
import { HOLIDAY_COUNTRIES, isHolidayCountry, nextPublicHoliday } from '@/app/lib/public-holidays'
import { usePreferencesStore } from '@/app/stores/use-preferences-store'

/**
 * Shared state for the Public holidays country setting. The web settings
 * page and the Android settings screen render different controls, but both
 * must offer the same countries, the same scope qualifiers, and the same
 * next-holiday proof line, so that logic lives here once.
 */
export function usePublicHolidaysSetting() {
  const t = useTranslations('Navigation')
  const locale = useLocale()
  const holidayCountry = usePreferencesStore((s) => s.holidayCountry)
  const setHolidayCountry = usePreferencesStore((s) => s.setHolidayCountry)

  // Country names in the user's language, sorted the way that language
  // sorts, with the English name as fallback where Intl has no answer.
  const options = useMemo(() => {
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

  return { holidayCountry, setHolidayCountry, options, nextHoliday }
}

import { useEffect, useMemo, useState } from 'react'
import { useTranslations } from 'next-intl'
import { usePreferencesStore } from '@/app/stores/use-preferences-store'
import { isHolidayCountry, regions, selectHolidays, tables, validRegion, type HolidayCountry, type PublicHoliday } from './public-holidays'

type Table = Awaited<ReturnType<typeof tables[HolidayCountry]>>['default']

export function usePublicHolidays() {
  const country = usePreferencesStore(s => s.holidayCountry)
  const region = usePreferencesStore(s => s.holidayRegion)
  const t = useTranslations('Holidays')
  const [loaded, setLoaded] = useState<{ country: HolidayCountry, rows: Table }>()
  const selected = isHolidayCountry(country) && (!Object.keys(regions[country]).length || validRegion(country, region)) ? country : null

  useEffect(() => {
    if (!selected) return
    let active = true
    tables[selected]().then(module => {
      if (active) setLoaded({ country: selected, rows: module.default })
    }).catch(() => { if (active) setLoaded(undefined) })
    return () => { active = false }
  }, [selected])

  return useMemo<PublicHoliday[]>(() => {
    if (!selected || loaded?.country !== selected) return []
    return selectHolidays(loaded.rows, selected, region).map(({ date, name }) => ({ date, name: t(name) }))
  }, [loaded, selected, region, t])
}

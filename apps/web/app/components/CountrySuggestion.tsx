'use client'

import { useEffect, useState } from 'react'
import { useLocale, useTranslations } from 'next-intl'
import { loadCityData } from '@/app/lib/contacts-map/cities'
import { normalise, regionNames } from '@/app/lib/contacts-map/resolve'

export function CountrySuggestion({ city, onSelect }: {
  city: string
  onSelect: (country: string) => void
}) {
  const locale = useLocale()
  const t = useTranslations('ContactsPage')
  const [countries, setCountries] = useState<Map<string, string>>()
  const key = normalise(city ?? '')
  const enabled = !!key
  useEffect(() => {
    if (!enabled) return
    let active = true
    loadCityData().then(({ countries }) => {
      if (active) setCountries(countries)
    }, () => { /* Manual entry still works offline. */ })
    return () => { active = false }
  }, [enabled])

  const code = countries?.get(key)
  if (!code) return null
  // Without region names the button offers the ISO code, which the map also reads.
  const country = regionNames(locale, 'long')?.of(code) ?? code
  return (
    <button type="button" className="mt-1 text-sm font-medium text-emerald-700 hover:underline dark:text-emerald-400"
      onClick={() => onSelect(country)}>
      {t('addCountry', { country })}
    </button>
  )
}

import { useEffect, useMemo } from 'react'
import { useLocale, useTranslations } from 'next-intl'
import { loadCountries, loadOutlines, useBundledData } from './ContactsMap'
import { ModalDialog } from './modal-dialog'
import { loadCityData } from '@/app/lib/contacts-map/cities'
import { buildCityIndex, buildCountryIndex, placeContacts, type AddressPlace } from '@/app/lib/contacts-map/resolve'
import { showErrorToast } from '@/app/stores/use-toast-store'

type Selection = { addresses: AddressPlace[] }[]

// The pending imports hold only public map data, never a selection.
const loadPlaces = () => Promise.all([loadCountries(), loadCityData(), loadOutlines()])

function totals(selection: Selection, [countries, cities, outlines]: Awaited<ReturnType<typeof loadPlaces>>, locale: string) {
  const countryIndex = buildCountryIndex(countries.countries, [locale, ...navigator.languages])
  const cityIndex = buildCityIndex(cities.rows)
  const land = outlines.flat().map(ring => 'M' + ring.join('L') + 'Z').join('')
  const placed = new Set<number>()
  const counts = new Map<number, number>()
  for (const { contact, city } of placeContacts(selection, countryIndex, cityIndex, cities.countries)) {
    if (city === null) continue
    placed.add(contact)
    counts.set(city, (counts.get(city) ?? 0) + 1)
  }
  const pins = Array.from(counts, ([id, count]) => {
    const [country, city, lon, lat] = cities.rows[id]!
    return { id, label: `${city}, ${country}`, lon, lat, count }
  }).sort((a, b) => b.count - a.count || a.label.localeCompare(b.label))
  return { pins, unplaced: selection.length - placed.size, land }
}

export function SelectedCities({ selection, onClose }: { selection: Selection; onClose: () => void }) {
  const t = useTranslations('MapPlugin')
  const map = useTranslations('ContactsMap')
  const locale = useLocale()
  const places = useBundledData(loadPlaces)
  const result = useMemo(() => {
    if (places.state !== 'ready') return null
    try {
      return totals(selection, places.data, locale)
    } catch {
      return null
    }
  }, [selection, places, locale])
  useEffect(() => {
    if (places.state !== 'loading' && !result) {
      onClose()
      showErrorToast(map('loadFailed'))
    }
  }, [places, result, onClose, map])

  return (
    <ModalDialog title={t('title')} description={t('permission')} onClose={onClose} closeOnEscape closeOnBackdrop
      className="!mx-0 max-h-[90dvh] !max-w-xl overflow-auto">
      {!result ? <p role="status">{map('loading')}</p> : (
        <>
          {result.pins.length > 0 && <CityMap {...result} />}
          <p role="status" className="mt-3 flex justify-between text-sm">{t('unplaced')}<strong>{result.unplaced}</strong></p>
        </>
      )}
      <button type="button" className="mt-4 min-h-11 rounded-lg bg-emerald-700 px-4 text-sm font-medium text-white"
        onClick={onClose}>{map('close')}</button>
    </ModalDialog>
  )
}

function CityMap({ pins, land }: ReturnType<typeof totals>) {
  const map = useTranslations('ContactsMap')
  const t = useTranslations('MapPlugin')
  const xs = pins.map(p => p.lon)
  const ys = pins.map(p => p.lat)
  const west = Math.min(...xs), east = Math.max(...xs)
  const south = Math.min(...ys), north = Math.max(...ys)
  const scale = Math.min(12, 316 / (east - west), 156 / (north - south))
  const cx = (west + east) / 2, cy = (south + north) / 2
  return (
    <>
      <svg aria-hidden="true" viewBox="0 0 360 200" className="mt-4 w-full rounded-lg bg-sky-100 dark:bg-slate-950">
        <path d={land} fillRule="evenodd" transform={`translate(180 100) scale(${scale} ${-scale}) translate(${-cx} ${-cy})`}
          className="fill-white stroke-slate-400 dark:fill-slate-700" strokeWidth={0.6 / scale} />
        {pins.map(({ id, lon, lat, count }) => (
          <g key={id} transform={`translate(${180 + scale * (lon - cx)} ${100 - scale * (lat - cy)})`}>
            <circle r={Math.max(11, String(count).length * 4)} fill="#047857" stroke="white" />
            <text textAnchor="middle" y="4" fill="white" fontSize="12" fontWeight="bold">{count}</text>
          </g>
        ))}
      </svg>
      <p className="mt-1 text-xs text-[rgb(var(--muted))]">{map('attribution')}</p>
      <ul tabIndex={0} aria-label={t('totals')}
        className="mt-3 max-h-[26dvh] divide-y divide-[rgb(var(--border))] overflow-auto text-sm focus-visible:outline focus-visible:outline-2 focus-visible:outline-[rgb(var(--focus-ring))]">
        {pins.map(pin => (
          <li key={pin.id} className="flex justify-between gap-2 py-2">{pin.label}<strong>{pin.count}</strong></li>
        ))}
      </ul>
    </>
  )
}

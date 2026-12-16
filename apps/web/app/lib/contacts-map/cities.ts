import { buildCityCountries, type CityRow } from './resolve'

const loadCities = () => import(/* webpackChunkName: "contacts-map-cities" */ '@/app/lib/contacts-map/data/cities.json').then((m) => m.default.cities as unknown as CityRow[])

async function readCities() {
  const rows = await loadCities()
  return { rows, countries: buildCityCountries(rows) }
}

// Share the offline lookup across address fields and the map. Allow retries after a failed chunk load.
let pending: ReturnType<typeof readCities> | undefined
export function loadCityData() {
  return pending ??= readCities().catch((error) => {
    pending = undefined
    throw error
  })
}

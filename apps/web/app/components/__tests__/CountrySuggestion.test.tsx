import { fireEvent, screen } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { CountrySuggestion } from '../CountrySuggestion'
import { renderWithIntl } from '@/src/__tests__/render-with-intl'

vi.mock('@/app/lib/contacts-map/cities', () => ({
  loadCityData: async () => ({ rows: [], countries: new Map([['milano', 'IT']]) }),
}))

afterEach(() => { vi.unstubAllGlobals() })

it.each([
  ['the country name', true, 'Italy'],
  ['the country code in a browser without Intl.DisplayNames', false, 'IT'],
])('offers %s for a matching city', async (_case, hasDisplayNames, country) => {
  if (!hasDisplayNames) vi.stubGlobal('Intl', Object.create(Intl, { DisplayNames: { value: undefined } }))
  const onSelect = vi.fn()
  renderWithIntl(<CountrySuggestion city="Milano" onSelect={onSelect} />)
  fireEvent.click(await screen.findByRole('button', { name: `Add ${country}` }))
  expect(onSelect).toHaveBeenCalledWith(country)
})

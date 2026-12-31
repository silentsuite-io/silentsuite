import { fireEvent, screen, waitFor, within } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { PublicHolidayControls } from '../public-holiday-controls'
import { regions } from '@/app/lib/public-holidays'
import { usePreferencesStore } from '@/app/stores/use-preferences-store'
import { renderWithIntl } from '@/src/__tests__/render-with-intl'

describe('PublicHolidayControls country flags', () => {
  beforeEach(() => {
    usePreferencesStore.setState({ holidayCountry: null, holidayRegion: null })
  })

  it('shows the selected flag and a flag for every supported country', () => {
    usePreferencesStore.setState({ holidayCountry: 'DE', holidayRegion: 'BE' })
    const { container } = renderWithIntl(<PublicHolidayControls idPrefix="test" />)

    const picker = screen.getByRole('combobox', { name: 'Public holidays Germany' })
    expect(picker.querySelector('[data-country-flag="DE"]')).not.toBeNull()
    expect(picker).toHaveAttribute('aria-expanded', 'false')
    expect(container.querySelectorAll('[data-country-flag]')).toHaveLength(1)

    fireEvent.click(picker)
    expect(picker).toHaveAttribute('aria-expanded', 'true')
    expect(screen.getByRole('listbox', { name: 'Public holidays' })).toBeInTheDocument()
    expect(within(screen.getByRole('listbox')).getAllByRole('option')).toHaveLength(Object.keys(regions).length + 1)
    for (const code of Object.keys(regions)) {
      expect(container.querySelector(`[role="option"] [data-country-flag="${code}"]`)).not.toBeNull()
    }
    expect(screen.getByRole('option', { name: 'Germany' })).toHaveAttribute('aria-selected', 'true')
    expect(screen.getByRole('option', { name: 'None' })).toHaveAttribute('aria-selected', 'false')
    expect(container.querySelectorAll('[data-country-flag]')).toHaveLength(Object.keys(regions).length + 1)
  })

  it('supports arrows, typeahead, Enter, Escape and focus return', async () => {
    renderWithIntl(<PublicHolidayControls idPrefix="test" />)
    const picker = screen.getByRole('combobox', { name: 'Public holidays None' })

    fireEvent.keyDown(picker, { key: 'ArrowDown' })
    await waitFor(() => expect(screen.getByRole('option', { name: 'None' })).toHaveFocus())
    fireEvent.keyDown(document.activeElement!, { key: 'g' })
    await waitFor(() => expect(screen.getByRole('option', { name: 'Germany' })).toHaveFocus())
    fireEvent.keyDown(document.activeElement!, { key: 'Enter' })
    expect(usePreferencesStore.getState().holidayCountry).toBe('DE')
    expect(screen.getByRole('combobox', { name: 'Public holidays Germany' })).toHaveAttribute('aria-expanded', 'false')
    await waitFor(() => expect(screen.queryByRole('listbox')).toBeNull())
    expect(screen.getByRole('combobox', { name: 'Public holidays Germany' })).toHaveFocus()

    fireEvent.click(screen.getByRole('combobox', { name: 'Public holidays Germany' }))
    fireEvent.keyDown(document.activeElement!, { key: 'Escape' })
    await waitFor(() => expect(screen.queryByRole('listbox')).toBeNull())
    expect(screen.getByRole('combobox', { name: 'Public holidays Germany' })).toHaveFocus()
  })

  it('keeps the region picker and clears the country through None', async () => {
    usePreferencesStore.setState({ holidayCountry: 'DE', holidayRegion: 'BE' })
    renderWithIntl(<PublicHolidayControls idPrefix="test" compact />)
    expect(screen.getByRole('combobox', { name: 'State or region' })).toHaveValue('BE')

    fireEvent.click(screen.getByRole('combobox', { name: 'Public holidays Germany' }))
    fireEvent.click(screen.getByRole('option', { name: 'None' }))
    expect(usePreferencesStore.getState().holidayCountry).toBeNull()
    expect(screen.getByRole('combobox', { name: 'State or region' })).toBeDisabled()
    await waitFor(() => expect(screen.queryByRole('combobox', { name: 'State or region' })).toBeNull())
  })
})


describe('PublicHolidayControls motion', () => {
  beforeEach(() => {
    usePreferencesStore.setState({ holidayCountry: 'DE', holidayRegion: 'BE' })
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  it('uses the scoped picker, value and region motion classes', () => {
    const { container } = renderWithIntl(<PublicHolidayControls idPrefix="motion" compact />)
    expect(container.querySelector('.holiday-country-value')).not.toBeNull()
    expect(container.querySelector('.holiday-region-control')).not.toBeNull()
    fireEvent.click(screen.getByRole('combobox', { name: 'Public holidays Germany' }))
    expect(screen.getByRole('listbox')).toHaveClass('holiday-country-listbox')
    expect(screen.getByRole('option', { name: 'Germany' })).toHaveClass('holiday-country-option')
  })

  it('closes without an exit delay when reduced motion is preferred', () => {
    vi.stubGlobal('matchMedia', (query: string) => ({
      matches: query.includes('prefers-reduced-motion'),
      media: query,
      onchange: null,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      addListener: vi.fn(),
      removeListener: vi.fn(),
      dispatchEvent: vi.fn(),
    }))
    renderWithIntl(<PublicHolidayControls idPrefix="reduced" />)
    fireEvent.click(screen.getByRole('combobox', { name: 'Public holidays Germany' }))
    fireEvent.keyDown(screen.getByRole('option', { name: 'Germany' }), { key: 'Escape' })
    expect(screen.queryByRole('listbox')).toBeNull()
    expect(screen.getByRole('combobox', { name: 'Public holidays Germany' })).toHaveFocus()
  })
})

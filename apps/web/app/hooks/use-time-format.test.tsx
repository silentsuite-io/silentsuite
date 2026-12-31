import { act, screen } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'
import { renderWithIntl } from '@/src/__tests__/render-with-intl'
import { usePreferencesStore } from '@/app/stores/use-preferences-store'
import { useTimeFormat } from './use-time-format'

function Shown() {
  return <p>{useTimeFormat()}</p>
}

describe('useTimeFormat', () => {
  afterEach(() => act(() => usePreferencesStore.getState().resetSyncedPreferences()))

  it.each(['de', 'it', 'ru'] as const)('shows 24 hours in %s until a format is chosen', (locale) => {
    renderWithIntl(<Shown />, { locale })
    expect(screen.getByText('24h')).toBeInTheDocument()
    act(() => usePreferencesStore.getState().setTimeFormat('12h'))
    expect(screen.getByText('12h')).toBeInTheDocument()
  })

  it('keeps 12 hours in English until a format is chosen', () => {
    renderWithIntl(<Shown />)
    expect(screen.getByText('12h')).toBeInTheDocument()
    act(() => usePreferencesStore.getState().setTimeFormat('24h'))
    expect(screen.getByText('24h')).toBeInTheDocument()
  })

  it('never saves the format the language brings', () => {
    renderWithIntl(<Shown />, { locale: 'de' })
    expect(usePreferencesStore.getState().toSyncedPreferences().fields.timeFormat).toEqual({ value: '12h', updatedAt: 0 })
  })
})

import { cleanup, fireEvent, screen } from '@testing-library/react'
import { afterEach, expect, it } from 'vitest'
import { SYSTEM_TIMEZONE } from '@silentsuite/core'
import { renderWithIntl } from '@/src/__tests__/render-with-intl'
import { usePreferencesStore } from '@/app/stores/use-preferences-store'
import { CalendarSettings, DateTimeSettings } from '../calendar-contacts'

afterEach(cleanup)

it('shows the working hours in the chosen time format', () => {
  usePreferencesStore.setState({ timeFormat: '12h', dayStartHour: 7, dayEndHour: 23 })
  const view = renderWithIntl(<CalendarSettings />)
  expect(screen.getByText('7:00 AM')).toBeInTheDocument()
  expect(screen.getByText('11:00 PM')).toBeInTheDocument()
  view.unmount()
  usePreferencesStore.setState({ timeFormat: '24h' })
  renderWithIntl(<CalendarSettings />)
  expect(screen.getByText('07:00')).toBeInTheDocument()
})

it('names the phone time zone like the other system choices', () => {
  usePreferencesStore.setState({ defaultTimezone: SYSTEM_TIMEZONE, dateFormat: 'DD/MM/YYYY' })
  renderWithIntl(<DateTimeSettings />)
  expect(screen.getByText('System')).toBeInTheDocument()
  expect(screen.queryByText('system')).toBeNull()
})

it('offers the public holidays country on the Android calendar screen', () => {
  // jsdom does not implement modal dialogs.
  Object.defineProperty(HTMLDialogElement.prototype, 'showModal', {
    configurable: true, value(this: HTMLDialogElement) { this.open = true },
  })
  Object.defineProperty(HTMLDialogElement.prototype, 'close', {
    configurable: true, value(this: HTMLDialogElement) { this.open = false },
  })
  usePreferencesStore.setState({ holidayCountry: null })
  renderWithIntl(<CalendarSettings />)
  fireEvent.click(screen.getByRole('button', { name: 'Public holidays' }))
  fireEvent.click(screen.getByRole('button', { name: 'Bangladesh' }))
  expect(usePreferencesStore.getState().holidayCountry).toBe('BD')
  expect(screen.getByText(/^Next: /)).toBeInTheDocument()
  Reflect.deleteProperty(HTMLDialogElement.prototype, 'showModal')
  Reflect.deleteProperty(HTMLDialogElement.prototype, 'close')
})

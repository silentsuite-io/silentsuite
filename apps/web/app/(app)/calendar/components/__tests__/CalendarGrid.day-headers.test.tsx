import { act, render, waitFor } from '@testing-library/react'
import { NextIntlClientProvider } from 'next-intl'
import { beforeAll, describe, expect, it, vi } from 'vitest'
import { getMessagesForLocale } from '@/i18n/messages'
import { useCalendarStore } from '@/app/stores/use-calendar-store'
import { usePreferencesStore } from '@/app/stores/use-preferences-store'
import { CalendarGrid } from '../CalendarGrid'

// Uses the real Schedule-X: its header elements are what a mock would hide.
const weekdays = {
  en: ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'],
  de: ['Mo', 'Di', 'Mi', 'Do', 'Fr', 'Sa', 'So'],
  it: ['lun', 'mar', 'mer', 'gio', 'ven', 'sab', 'dom'],
}
const selector = { week: '.sx__week-grid__day-name', month: '.sx__month-grid-day__header-day-name' }

function grid(locale: 'en' | 'de' | 'it', view: 'week' | 'month') {
  return (
    <NextIntlClientProvider locale={locale} messages={getMessagesForLocale(locale)}>
      <CalendarGrid events={[]} displayView={view} />
    </NextIntlClientProvider>
  )
}

describe('CalendarGrid weekday headers', () => {
  beforeAll(() => {
    vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} })
    vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener() {}, removeEventListener() {} }))
  })

  it.each(['week', 'month'] as const)('follow the language and survive a live time format change in the %s view', async (view) => {
    useCalendarStore.setState({ currentDate: new Date(2026, 11, 23, 12) })
    usePreferencesStore.setState({ timeFormat: '12h', firstDayOfWeek: 'monday' })
    const { container, rerender } = render(grid('de', view))
    const names = () => [...container.querySelectorAll(selector[view])].map(element => element.textContent)
    await waitFor(() => expect(names()).toEqual(weekdays.de))

    for (const timeFormat of ['24h', '12h'] as const) {
      // Schedule-X redraws after the change, so an immediate check would see the old header.
      await act(async () => {
        usePreferencesStore.setState({ timeFormat })
        await new Promise(resolve => setTimeout(resolve, 50))
      })
      expect(names()).toEqual(weekdays.de)
    }

    for (const locale of ['it', 'en', 'de'] as const) {
      rerender(grid(locale, view))
      await waitFor(() => expect(names()).toEqual(weekdays[locale]))
    }
  })
})

import { fireEvent, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { renderWithIntl } from '@/src/__tests__/render-with-intl'
import { MonthYearPicker } from '../components/MonthYearPicker'

describe('MonthYearPicker', () => {
  it('opens a month and year dialog, changes date, returns focus after selection and Escape', () => {
    const onSelectDate = vi.fn()
    renderWithIntl(
      <MonthYearPicker
        label="December 2026"
        currentDate={new Date(2026, 11, 15)}
        locale="en"
        onSelectDate={onSelectDate}
      />,
    )

    const trigger = screen.getByRole('button', { name: 'December 2026' })
    expect(trigger.getAttribute('aria-expanded')).toBe('false')

    fireEvent.click(trigger)
    expect(trigger.getAttribute('aria-expanded')).toBe('true')
    expect(screen.getByRole('dialog', { name: 'December 2026' })).toBeInTheDocument()

    const yearSelect = screen.getByLabelText('Year')
    fireEvent.change(yearSelect, { target: { value: '2027' } })
    expect(onSelectDate).toHaveBeenCalledWith(new Date(2027, 11, 1))

    fireEvent.click(screen.getByRole('button', { name: 'Mar' }))
    expect(onSelectDate).toHaveBeenCalledWith(new Date(2026, 2, 1))
    expect(trigger.getAttribute('aria-expanded')).toBe('false')
    expect(trigger).toHaveFocus()

    fireEvent.click(trigger)
    const reopenedYear = screen.getByLabelText('Year')
    reopenedYear.focus()
    expect(document.activeElement).toBe(reopenedYear)
    fireEvent.keyDown(document, { key: 'Escape' })
    expect(trigger.getAttribute('aria-expanded')).toBe('false')
    expect(trigger).toHaveFocus()
  })

  it('renders a plain heading when disabled', () => {
    renderWithIntl(
      <MonthYearPicker
        label="Custom view"
        currentDate={new Date(2026, 11, 15)}
        locale="en"
        disabled
        onSelectDate={vi.fn()}
      />,
    )
    expect(screen.getByRole('heading', { name: 'Custom view' })).toBeInTheDocument()
    expect(screen.queryByRole('button')).not.toBeInTheDocument()
  })

  it.each([
    ['de', 'Jahr'],
    ['it', 'Anno'],
  ] as const)('translates the year selector label for %s', (locale, expectedLabel) => {
    renderWithIntl(
      <MonthYearPicker
        label="December 2026"
        currentDate={new Date(2026, 11, 15)}
        locale={locale}
        onSelectDate={vi.fn()}
      />,
      { locale },
    )
    fireEvent.click(screen.getByRole('button', { name: 'December 2026' }))
    expect(screen.getByLabelText(expectedLabel)).toBeInTheDocument()
  })
})

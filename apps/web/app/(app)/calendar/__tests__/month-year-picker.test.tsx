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
    // The toolbar date stays a heading for screen-reader navigation while
    // remaining an activatable button.
    expect(screen.getByRole('heading', { name: 'December 2026' })).toContainElement(trigger)
    expect(trigger.getAttribute('aria-expanded')).toBe('false')

    fireEvent.click(trigger)
    expect(trigger.getAttribute('aria-expanded')).toBe('true')
    expect(screen.getByRole('dialog', { name: 'December 2026' })).toBeInTheDocument()

    const yearSelect = screen.getByLabelText('Year')
    fireEvent.change(yearSelect, { target: { value: '2027' } })
    expect(onSelectDate).toHaveBeenCalledWith(new Date(2027, 11, 1))

    fireEvent.click(screen.getByRole('button', { name: 'March 2026' }))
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

  it('closes when disabled and does not reopen when enabled again', () => {
    const props = {
      label: 'December 2026',
      currentDate: new Date(2026, 11, 15),
      locale: 'en',
      onSelectDate: vi.fn(),
    }
    const { rerender } = renderWithIntl(<MonthYearPicker {...props} />)
    fireEvent.click(screen.getByRole('button', { name: 'December 2026' }))
    expect(screen.getByRole('dialog', { name: 'December 2026' })).toBeInTheDocument()

    // Switching to a saved custom view disables the picker.
    rerender(<MonthYearPicker {...props} disabled />)
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    expect(screen.getByRole('heading', { name: 'December 2026' })).toBeInTheDocument()

    // Returning to the normal view must not reopen it by itself.
    rerender(<MonthYearPicker {...props} />)
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'December 2026' }).getAttribute('aria-expanded')).toBe('false')
  })

  it('closes when focus leaves the picker and names months in full', () => {
    renderWithIntl(
      <>
        <MonthYearPicker
          label="December 2026"
          currentDate={new Date(2026, 11, 15)}
          locale="en"
          onSelectDate={vi.fn()}
        />
        <button type="button">Custom views</button>
      </>,
    )
    const trigger = screen.getByRole('button', { name: 'December 2026' })
    fireEvent.click(trigger)
    // The displayed month is current, and month buttons read in full.
    expect(screen.getByRole('button', { name: 'December 2026', current: 'date' })).toBeInTheDocument()
    const january = screen.getByRole('button', { name: 'January 2026' })
    january.focus()
    // Tabbing on to the custom view selector leaves the picker behind.
    fireEvent.focusOut(january, { relatedTarget: screen.getByRole('button', { name: 'Custom views' }) })
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    expect(trigger.getAttribute('aria-expanded')).toBe('false')
  })

  it('stays open when focus clears during an inside click and returns focus on Escape', () => {
    renderWithIntl(
      <MonthYearPicker
        label="December 2026"
        currentDate={new Date(2026, 11, 15)}
        locale="en"
        onSelectDate={vi.fn()}
      />,
    )
    const trigger = screen.getByRole('button', { name: 'December 2026' })
    fireEvent.click(trigger)
    const yearSelect = screen.getByLabelText('Year')
    yearSelect.focus()

    // Clicking empty dialog space (or a month button in Safari) fires focusout
    // with relatedTarget === null and moves focus to body; the dialog must stay
    // open and Escape must still return focus to the trigger button.
    fireEvent.focusOut(yearSelect, { relatedTarget: null })
    yearSelect.blur()
    expect(document.activeElement).toBe(document.body)
    expect(screen.getByRole('dialog', { name: 'December 2026' })).toBeInTheDocument()
    expect(trigger.getAttribute('aria-expanded')).toBe('true')

    fireEvent.keyDown(document, { key: 'Escape' })
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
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

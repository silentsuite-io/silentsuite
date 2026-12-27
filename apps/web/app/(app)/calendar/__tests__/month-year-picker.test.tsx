import { fireEvent, render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { MonthYearPicker } from '../components/MonthYearPicker'

describe('MonthYearPicker', () => {
  it('opens a month and year dialog, changes date, and closes on Escape', () => {
    const onSelectDate = vi.fn()
    render(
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

    fireEvent.change(screen.getByLabelText('Year'), { target: { value: '2027' } })
    expect(onSelectDate).toHaveBeenCalledWith(new Date(2027, 11, 1))

    fireEvent.click(screen.getByRole('button', { name: 'Mar' }))
    expect(onSelectDate).toHaveBeenCalledWith(new Date(2026, 2, 1))
    expect(trigger.getAttribute('aria-expanded')).toBe('false')

    fireEvent.click(trigger)
    fireEvent.keyDown(document, { key: 'Escape' })
    expect(trigger.getAttribute('aria-expanded')).toBe('false')
  })

  it('renders a plain heading when disabled', () => {
    render(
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
})

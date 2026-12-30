import { fireEvent, screen } from '@testing-library/react'
import { renderWithIntl } from '@/src/__tests__/render-with-intl'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { TaskDateInput } from '../TaskDateInput'
import { usePreferencesStore } from '@/app/stores/use-preferences-store'

function openPicker() {
  fireEvent.click(screen.getByRole('button', { name: 'Open calendar: Due date' }))
  return screen.getByRole('dialog')
}

describe('TaskDatePicker calendar popover', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date(2026, 10, 20, 12, 0, 0))
  })
  afterEach(() => {
    vi.useRealTimers()
    usePreferencesStore.setState({ dateFormat: 'system' })
  })

  it('opens on the selected month with today and the selected day marked', () => {
    renderWithIntl(<TaskDateInput value="2026-11-25" onChange={() => {}} aria-label="Due date" />)
    openPicker()
    expect(screen.getByRole('grid', { name: /November 2026/ })).toBeInTheDocument()
    expect(screen.getByRole('gridcell', { name: /November 25, 2026/ })).toHaveAttribute('aria-selected', 'true')
    expect(screen.getByRole('gridcell', { name: /November 20, 2026/ })).toHaveAttribute('aria-current', 'date')
  })

  it('keeps every day inside its column without shrinking the touch height', () => {
    renderWithIntl(<TaskDateInput value="2026-01-06" onChange={() => {}} aria-label="Due date" />)
    openPicker()
    for (const cell of screen.getAllByRole('gridcell')) {
      expect(cell).toHaveClass('max-w-full', 'max-sm:h-11')
    }
  })

  it('picking a day reports the exact ISO day and shows it in the date-format preference', () => {
    usePreferencesStore.setState({ dateFormat: 'DD.MM.YYYY' })
    const onChange = vi.fn()
    renderWithIntl(<TaskDateInput value="" onChange={onChange} aria-label="Due date" />)
    openPicker()
    fireEvent.click(screen.getByRole('gridcell', { name: /December 5, 2026/ }))
    expect(onChange).toHaveBeenCalledWith('2026-12-05')
    expect(screen.getByLabelText('Due date')).toHaveValue('05.12.2026')
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('navigates months with buttons and jumps by month and year selects', () => {
    renderWithIntl(<TaskDateInput value="2026-11-20" onChange={() => {}} aria-label="Due date" />)
    openPicker()
    fireEvent.click(screen.getByRole('button', { name: 'Next month' }))
    expect(screen.getByRole('grid', { name: /December 2026/ })).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Previous month' }))
    fireEvent.click(screen.getByRole('button', { name: 'Previous month' }))
    expect(screen.getByRole('grid', { name: /October 2026/ })).toBeInTheDocument()
    fireEvent.change(screen.getByLabelText('Year'), { target: { value: '2030' } })
    fireEvent.change(screen.getByLabelText('Month'), { target: { value: '0' } })
    expect(screen.getByRole('grid', { name: /January 2030/ })).toBeInTheDocument()
  })

  it('quick picks report today, tomorrow and next week as local ISO days', () => {
    const onChange = vi.fn()
    renderWithIntl(<TaskDateInput value="" onChange={onChange} aria-label="Due date" />)
    openPicker()
    fireEvent.click(screen.getByRole('button', { name: 'Today' }))
    expect(onChange).toHaveBeenLastCalledWith('2026-11-20')
    openPicker()
    fireEvent.click(screen.getByRole('button', { name: 'Tomorrow' }))
    expect(onChange).toHaveBeenLastCalledWith('2026-11-21')
    openPicker()
    fireEvent.click(screen.getByRole('button', { name: 'Next week' }))
    expect(onChange).toHaveBeenLastCalledWith('2026-11-27')
  })

  it('clear reports no date, including with commitOnBlur', () => {
    const onChange = vi.fn()
    renderWithIntl(<TaskDateInput value="2026-11-20" onChange={onChange} commitOnBlur aria-label="Due date" />)
    openPicker()
    fireEvent.click(screen.getByRole('button', { name: 'Clear date' }))
    expect(onChange).toHaveBeenCalledWith('')
    expect(screen.getByLabelText('Due date')).toHaveValue('')
  })

  it('a pick commits immediately even with commitOnBlur', () => {
    const onChange = vi.fn()
    renderWithIntl(<TaskDateInput value="2026-11-20" onChange={onChange} commitOnBlur aria-label="Due date" />)
    openPicker()
    fireEvent.click(screen.getByRole('gridcell', { name: /November 26, 2026/ }))
    expect(onChange).toHaveBeenCalledTimes(1)
    expect(onChange).toHaveBeenCalledWith('2026-11-26')
  })

  it('arrow keys move the focused day across weeks and months, Esc closes', () => {
    renderWithIntl(<TaskDateInput value="2026-11-20" onChange={() => {}} aria-label="Due date" />)
    openPicker()
    const start = screen.getByRole('gridcell', { name: /November 20, 2026/ })
    start.focus()
    fireEvent.keyDown(start, { key: 'ArrowRight' })
    expect(screen.getByRole('gridcell', { name: /November 21, 2026/ })).toHaveFocus()
    fireEvent.keyDown(document.activeElement!, { key: 'ArrowDown' })
    expect(screen.getByRole('gridcell', { name: /November 28, 2026/ })).toHaveFocus()
    fireEvent.keyDown(document.activeElement!, { key: 'ArrowRight' })
    fireEvent.keyDown(document.activeElement!, { key: 'ArrowRight' })
    fireEvent.keyDown(document.activeElement!, { key: 'ArrowRight' })
    expect(screen.getByRole('grid', { name: /December 2026/ })).toBeInTheDocument()
    expect(screen.getByRole('gridcell', { name: /December 1, 2026/ })).toHaveFocus()
    fireEvent.keyDown(document.activeElement!, { key: 'Escape' })
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(screen.getByRole('button', { name: 'Open calendar: Due date' })).toHaveFocus()
  })

  it.each([
    ['2026-01-31', 'PageDown', false, 'February 28, 2026'],
    ['2024-03-31', 'PageUp', false, 'February 29, 2024'],
    ['2024-02-29', 'PageDown', true, 'February 28, 2025'],
    ['2026-12-31', 'PageDown', false, 'January 31, 2027'],
  ] as const)('clamps the day when paging from %s with %s', (value, key, shiftKey, expected) => {
    const onChange = vi.fn()
    renderWithIntl(<TaskDateInput value={value} onChange={onChange} aria-label="Due date" />)
    openPicker()
    fireEvent.keyDown(document.activeElement!, { key, shiftKey })
    expect(screen.getByRole('gridcell', { name: new RegExp(expected) })).toHaveFocus()
    expect(onChange).not.toHaveBeenCalled()
  })

  it('Escape closes only the calendar and never reaches a document listener', () => {
    const onDocumentEscape = vi.fn()
    document.addEventListener('keydown', onDocumentEscape)
    try {
      renderWithIntl(<TaskDateInput value="2026-11-20" onChange={() => {}} aria-label="Due date" />)
      openPicker()
      fireEvent.keyDown(document.activeElement!, { key: 'Escape' })
      expect(screen.queryByRole('dialog')).toBeNull()
      expect(onDocumentEscape).not.toHaveBeenCalled()
    } finally {
      document.removeEventListener('keydown', onDocumentEscape)
    }
  })

  it('tapping the backdrop closes the calendar without activating anything underneath', () => {
    const underneath = vi.fn()
    renderWithIntl(
      <>
        <button type="button" onClick={underneath}>Underneath</button>
        <TaskDateInput value="2026-11-20" onChange={() => {}} aria-label="Due date" />
      </>,
    )
    openPicker()
    const backdrop = screen.getByTestId('task-date-picker-backdrop')
    // Pointer down must not remove the backdrop, or the click that follows
    // could land on a button underneath.
    // WebKit needs the default pointer action to deliver a tap as a click.
    expect(fireEvent.pointerDown(backdrop)).toBe(true)
    expect(screen.getByRole('dialog')).toBeInTheDocument()
    fireEvent.click(backdrop)
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(underneath).not.toHaveBeenCalled()
    expect(screen.getByRole('button', { name: 'Open calendar: Due date' })).toHaveFocus()
  })

  it('Tab and Shift+Tab cycle inside the picker instead of leaving it', () => {
    renderWithIntl(
      <>
        <button type="button">Cancel</button>
        <TaskDateInput value="2026-11-20" onChange={() => {}} aria-label="Due date" />
      </>,
    )
    openPicker()
    const first = screen.getByRole('button', { name: 'Previous month' })
    const last = screen.getByRole('button', { name: 'Clear date' })
    last.focus()
    fireEvent.keyDown(last, { key: 'Tab' })
    expect(first).toHaveFocus()
    fireEvent.keyDown(first, { key: 'Tab', shiftKey: true })
    expect(last).toHaveFocus()
    // From a focused day, Tab stays among picker controls and Enter on the
    // wrapped control never reaches the button behind the calendar.
    const day = screen.getByRole('gridcell', { name: /November 20, 2026/ })
    day.focus()
    fireEvent.keyDown(day, { key: 'Tab' })
    expect(screen.getByRole('dialog').contains(document.activeElement)).toBe(true)
  })

  it('the panel is height capped and scrollable on small screens', () => {
    renderWithIntl(<TaskDateInput value="2026-11-20" onChange={() => {}} aria-label="Due date" />)
    const panel = openPicker()
    expect(panel.className).toContain('overflow-y-auto')
    expect(panel.className).toContain('max-h-[calc(100dvh-1rem)]')
    expect(panel.className).toContain('max-sm:max-h-[calc(100dvh-1.5rem)]')
  })

  it('quick picks use the current date at selection time, not at mount', () => {
    const onChange = vi.fn()
    renderWithIntl(<TaskDateInput value="" onChange={onChange} aria-label="Due date" />)
    // The editor stays open past midnight.
    vi.setSystemTime(new Date(2026, 10, 21, 0, 30, 0))
    openPicker()
    fireEvent.click(screen.getByRole('button', { name: 'Today' }))
    expect(onChange).toHaveBeenLastCalledWith('2026-11-21')
    vi.setSystemTime(new Date(2026, 10, 22, 0, 30, 0))
    openPicker()
    fireEvent.click(screen.getByRole('button', { name: 'Tomorrow' }))
    expect(onChange).toHaveBeenLastCalledWith('2026-11-23')
    openPicker()
    fireEvent.click(screen.getByRole('button', { name: 'Next week' }))
    expect(onChange).toHaveBeenLastCalledWith('2026-11-29')
  })

  it('the grid stays keyboard reachable after changing months', () => {
    renderWithIntl(<TaskDateInput value="2026-11-20" onChange={() => {}} aria-label="Due date" />)
    openPicker()
    fireEvent.click(screen.getByRole('button', { name: 'Next month' }))
    expect(screen.getByRole('grid', { name: /December 2026/ })).toBeInTheDocument()
    const tabStop = screen.getByRole('gridcell', { name: /December 20, 2026/ })
    expect(tabStop).toHaveAttribute('tabIndex', '0')
    tabStop.focus()
    fireEvent.keyDown(tabStop, { key: 'ArrowRight' })
    expect(screen.getByRole('gridcell', { name: /December 21, 2026/ })).toHaveFocus()
    fireEvent.change(screen.getByLabelText('Month'), { target: { value: '1' } })
    expect(screen.getByRole('gridcell', { name: /February 21, 2026/ })).toHaveAttribute('tabIndex', '0')
  })

  it('read-only fields cannot open the picker', () => {
    renderWithIntl(<TaskDateInput value="2026-11-20" onChange={() => {}} readOnly aria-label="Due date" />)
    expect(screen.getByRole('button', { name: 'Open calendar: Due date' })).toBeDisabled()
  })
})

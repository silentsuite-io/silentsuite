import { fireEvent, render, screen } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { NotebookFilterLabel } from '../NotebookFilterLabel'
import { usePreferencesStore } from '@/app/stores/use-preferences-store'

vi.mock('next-intl', () => ({
  useTranslations: () => (key: string) => key,
}))

describe('NotebookFilterLabel cross', () => {
  const vibrate = vi.fn(() => true)

  beforeEach(() => {
    usePreferencesStore.setState({ hapticFeedback: true })
    vibrate.mockClear()
    vi.stubGlobal('navigator', { ...navigator, vibrate })
    vi.stubGlobal('matchMedia', vi.fn(() => ({ matches: false })))
  })

  it('ticks once on the first press and never repeats while held', () => {
    const onClear = vi.fn()
    render(
      <NotebookFilterLabel
        notebooks={[{ id: '1', name: 'Household', color: '#10b981' } as never]}
        onClear={onClear}
      />,
    )
    const cross = screen.getByRole('button', { name: 'clearNotebookFilter' })

    fireEvent.click(cross)
    expect(vibrate).toHaveBeenCalledTimes(1)
    expect(vibrate).toHaveBeenLastCalledWith(8)

    // A held press repeating the click, with no release in between.
    fireEvent.click(cross)
    fireEvent.click(cross)
    fireEvent.click(cross)
    expect(vibrate).toHaveBeenCalledTimes(1)

    // After release, a fresh press may tick again.
    fireEvent.keyUp(cross)
    usePreferencesStore.setState({ hapticFeedback: true })
    fireEvent.click(cross)
    expect(vibrate).toHaveBeenCalledTimes(2)
  })
})

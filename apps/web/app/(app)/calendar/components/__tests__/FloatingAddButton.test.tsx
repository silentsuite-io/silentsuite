import { act, fireEvent, screen } from '@testing-library/react'
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import { renderWithIntl } from '@/src/__tests__/render-with-intl'

const auth = vi.hoisted(() => ({ canWrite: true }))

vi.mock('@/app/stores/use-auth-store', () => ({
  useAuthStore: (selector: (state: { canWrite: () => boolean }) => unknown) => selector({ canWrite: () => auth.canWrite }),
}))
vi.mock('../EventDialog', () => ({ EventDialog: ({ mode, startDate }: { mode: string; startDate: Date }) => <div role="dialog">{mode} {startDate.toISOString()}</div> }))

import { FloatingAddButton } from '../FloatingAddButton'

describe('FloatingAddButton', () => {
  it('opens the event editor directly when the account can write', () => {
    auth.canWrite = true
    renderWithIntl(<FloatingAddButton />)

    fireEvent.click(screen.getByRole('button', { name: 'New event' }))
    expect(screen.getByRole('dialog')).toHaveTextContent('create')
  })

  it('starts at the next half hour of the time it is given', () => {
    renderWithIntl(<FloatingAddButton now={() => new Date('2026-06-09T09:10:00Z')} />)

    fireEvent.click(screen.getByRole('button', { name: 'New event' }))
    expect(screen.getByRole('dialog')).toHaveTextContent('create 2026-06-09T09:30:00.000Z')
  })

  it('stays clear of the keyboard and returns when it closes', () => {
    const viewport = Object.assign(new EventTarget(), { height: window.innerHeight, scale: 1 })
    vi.stubGlobal('visualViewport', viewport)
    onTestFinished(() => vi.unstubAllGlobals())
    renderWithIntl(<FloatingAddButton />)
    const button = screen.getByRole('button', { name: 'New event' })
    viewport.height -= 260
    act(() => { viewport.dispatchEvent(new Event('resize')) })
    expect(button).not.toBeVisible()
    viewport.height = window.innerHeight
    act(() => { viewport.dispatchEvent(new Event('resize')) })
    expect(button).toBeVisible()
  })

  it('hides the + button while the account is read-only', () => {
    auth.canWrite = false
    renderWithIntl(<FloatingAddButton />)

    expect(screen.queryByRole('button', { name: 'New event' })).not.toBeInTheDocument()
    auth.canWrite = true
  })
})

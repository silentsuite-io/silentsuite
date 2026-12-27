import { fireEvent, screen } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { renderWithIntl } from '@/src/__tests__/render-with-intl'
import { markNewSignup, claimNewSignup, readGuide, saveGuide } from '@/app/lib/import-guide'
import { ImportGuide } from '../import-guide'

const confirm = vi.fn()
vi.mock('@/app/lib/onboarding-import', () => ({ recordImport: (...args: unknown[]) => confirm(...args) }))
vi.mock('../import/CalendarImport', () => ({
  default: ({ onImportComplete, guided }: { onImportComplete: (n: number) => void; guided: boolean }) =>
    <button disabled={!guided} onClick={() => onImportComplete(2)}>Save events</button>,
}))
vi.mock('../import/TaskImport', () => ({ default: () => <div>Task picker</div> }))
vi.mock('../import/ContactImport', () => ({ default: () => <div>Contact picker</div> }))

describe('first workspace', () => {
  beforeEach(() => { localStorage.clear(); confirm.mockClear() })

  it('only claims an explicit signup once for the matching session', () => {
    expect(claimNewSignup('existing', 1)).toBe(false)
    markNewSignup('new', 2)
    expect(claimNewSignup('other', 2)).toBe(false)
    markNewSignup('new', 2)
    expect(claimNewSignup('new', 3)).toBe(false)
    markNewSignup('new', 4)
    expect(claimNewSignup('new', 4)).toBe(true)
    expect(claimNewSignup('new', 4)).toBe(false)
  })

  it('remembers dismissal and resume per account', () => {
    saveGuide('a', 'closed')
    saveGuide('b', 'pending')
    expect(readGuide('a')).toBe('closed')
    expect(readGuide('b')).toBe('pending')
    expect(readGuide('c')).toBeNull()
  })

  it('guides file import in order without marking skipped data imported', () => {
    const exit = vi.fn()
    renderWithIntl(<ImportGuide initial="source" onExit={exit} />)
    fireEvent.click(screen.getByText('I have a file'))
    expect(confirm).not.toHaveBeenCalled()
    fireEvent.click(screen.getByText('Save events'))
    expect(confirm).toHaveBeenCalledWith(expect.any(Number), 'calendar', 2)
    fireEvent.click(screen.getByText('Continue to contacts'))
    expect(screen.getByText('Contact picker')).toBeVisible()
    fireEvent.click(screen.getByText('Skip to tasks'))
    expect(screen.getByText('Task picker')).toBeVisible()
    fireEvent.click(screen.getByText('Not now'))
    expect(exit).toHaveBeenCalledWith('pending')
    expect(confirm).toHaveBeenCalledTimes(1)
  })

  it('offers the public Android QR and an empty start', () => {
    const exit = vi.fn()
    renderWithIntl(<ImportGuide initial="source" onExit={exit} />)
    fireEvent.click(screen.getByText('On my Android phone'))
    expect(screen.getByRole('link', { name: 'Android installation options' })).toHaveAttribute('href', 'https://docs.silentsuite.io/user-guide/apps/android')
    expect(screen.getByText(/Settings → Import and export/)).toBeVisible()
    expect(screen.getByText(/From an account on this phone/)).toBeVisible()
    expect(screen.queryByText(/Account → Get started/)).not.toBeInTheDocument()
    fireEvent.click(screen.getByText('Back'))
    fireEvent.click(screen.getByText('Start empty'))
    expect(screen.getByText('On your computer')).toBeVisible()
    fireEvent.click(screen.getByText('Finish'))
    expect(exit).toHaveBeenCalledWith('closed')
  })
})

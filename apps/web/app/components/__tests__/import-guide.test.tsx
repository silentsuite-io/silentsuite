import { fireEvent, screen } from '@testing-library/react'
import { beforeEach, describe, onTestFinished, expect, it, vi } from 'vitest'
import { renderWithIntl } from '@/src/__tests__/render-with-intl'
import { markNewSignup, claimNewSignup, readGuide, saveGuide } from '@/app/lib/import-guide'
import { ImportGuide } from '../import-guide'
import { writeGoogleImportExperiment } from '@/app/lib/google-import/experiment'

const config = vi.hoisted(() => ({ GOOGLE_IMPORT_CLIENT_ID: '', MICROSOFT_IMPORT_CLIENT_ID: '' }))
vi.mock('@/app/lib/config', () => config)
const confirm = vi.fn()
vi.mock('@/app/lib/onboarding-import', () => ({ recordImport: (...args: unknown[]) => confirm(...args) }))
vi.mock('../import/CalendarImport', () => ({
  default: ({ onImportComplete, guided, source }: { source: string; onImportComplete: (n: number) => void; guided: boolean }) =>
    <button data-source={source} disabled={!guided} onClick={() => onImportComplete(2)}>Save events</button>,
}))
vi.mock('../import/TaskImport', () => ({ default: ({ source }: { source: string }) => <div data-source={source}>Task picker</div> }))
vi.mock('../import/ContactImport', () => ({ default: ({ source }: { source: string }) => <div data-source={source}>Contact picker</div> }))

describe('first workspace', () => {
  beforeEach(() => {
    localStorage.clear()
    confirm.mockClear()
    config.GOOGLE_IMPORT_CLIENT_ID = ''
    config.MICROSOFT_IMPORT_CLIENT_ID = ''
  })

  it.each(['en', 'de', 'it', 'ru'] as const)('keeps Outlook help on the file path in %s', locale => {
    for (const step of ['calendar', 'contacts'] as const) {
      const view = renderWithIntl(<ImportGuide initial={step} onExit={vi.fn()} />, { locale })
      const hint = screen.getByText('Outlook').parentElement
      expect(hint).toHaveTextContent(step === 'calendar' ? '.ics' : '.vcf')
      expect(hint).not.toHaveTextContent(/Microsoft/i)
      view.unmount()
    }
  })

  it('lets a returning contact importer choose an account without going through calendars', () => {
    config.GOOGLE_IMPORT_CLIENT_ID = 'google'
    writeGoogleImportExperiment(true)
    renderWithIntl(<ImportGuide initial="contacts" onExit={vi.fn()} />)
    fireEvent.click(screen.getByText('From an account'))
    expect(screen.getByText('Contact picker')).toHaveAttribute('data-source', 'account')
    fireEvent.click(screen.getByText('Back'))
    fireEvent.click(screen.getByText('From a file'))
    expect(screen.getByText('Contact picker')).toHaveAttribute('data-source', 'file')
  })

  it.each([
    ['', '', false, false],
    ['google', '', false, false],
    [' ', ' ', true, false],
    ['google', '', true, true],
    ['', 'microsoft', false, true],
  ] as const)('checks Google %s, Microsoft %s and opt-in %s', (google, microsoft, enabled, available) => {
    config.GOOGLE_IMPORT_CLIENT_ID = google
    config.MICROSOFT_IMPORT_CLIENT_ID = microsoft
    writeGoogleImportExperiment(enabled)
    renderWithIntl(<ImportGuide initial="source" onExit={vi.fn()} />)
    const account = screen.queryByText('From an account')
    expect(Boolean(account)).toBe(available)
    if (account) {
      fireEvent.click(account)
      expect(screen.getByText('Save events')).toHaveAttribute('data-source', 'account')
      fireEvent.click(screen.getByText('Back'))
    }
    fireEvent.click(screen.getByText('From a file'))
    expect(screen.getByText('Save events')).toHaveAttribute('data-source', 'file')
  })

  it.each([
    ['From an account', true, 'account', true],
    ['From an account', true, 'file', false],
    ['From an account', false, 'file', true],
    ['From a file', true, 'file', true],
  ] as const)('routes %s with Tasks enabled %s to %s with build flag %s', (source, enabled, expected, available) => {
    vi.stubEnv('NEXT_PUBLIC_GOOGLE_TASKS_IMPORT', available ? 'true' : undefined)
    onTestFinished(() => { vi.unstubAllEnvs() })
    config.GOOGLE_IMPORT_CLIENT_ID = 'google'
    writeGoogleImportExperiment(true)
    writeGoogleImportExperiment(enabled, 'tasks')
    renderWithIntl(<ImportGuide initial="source" onExit={vi.fn()} />)
    fireEvent.click(screen.getByText(source))
    fireEvent.click(screen.getByText('Skip to contacts'))
    fireEvent.click(screen.getByText('Skip to tasks'))
    expect(screen.getByText('Task picker')).toHaveAttribute('data-source', expected)
  })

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
    fireEvent.click(screen.getByText('From a file'))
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

  it('offers the public Android QR and a way to dismiss it', () => {
    const exit = vi.fn()
    renderWithIntl(<ImportGuide initial="source" onExit={exit} />)
    fireEvent.click(screen.getByText('On my Android phone'))
    expect(screen.getByRole('link', { name: 'Android installation options' })).toHaveAttribute('href', 'https://docs.silentsuite.io/user-guide/apps/android')
    expect(screen.getByText(/Settings → Import and export/)).toBeVisible()
    expect(screen.getByText(/From an account on this phone/)).toBeVisible()
    expect(screen.queryByText(/Account → Get started/)).not.toBeInTheDocument()
    fireEvent.click(screen.getByText('Back'))
    fireEvent.click(screen.getByText('Not now'))
    expect(exit).toHaveBeenCalledWith('pending')
  })
})

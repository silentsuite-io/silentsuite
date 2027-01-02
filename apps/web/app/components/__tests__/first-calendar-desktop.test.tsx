import { fireEvent, screen } from '@testing-library/react'
import { beforeEach, expect, it, vi } from 'vitest'
import { renderWithIntl } from '@/src/__tests__/render-with-intl'
import { getAccountEpoch } from '@/app/lib/account-epoch'
import { markNewSignup, readGuide } from '@/app/lib/import-guide'
import { ImportGuideEntry } from '../import-guide-entry'

vi.mock('@/app/lib/desktop-bundle', () => ({ isDesktopBundle: true }))
const state = {
  user: { id: 'alice' }, hostedPlan: 'free', canWrite: () => true,
  accountFingerprint: 'vault', isInitialized: true, createCollection: vi.fn(),
  domainLoadState: { calendar: 'loaded', tasks: 'loaded', notes: 'loaded', contacts: 'loaded' },
  itemTypeMap: new Map<string, string>(),
}
vi.mock('@/app/stores/use-auth-store', () => ({
  useAuthStore: Object.assign((select: (s: typeof state) => unknown) => select(state), { getState: () => state }),
}))
vi.mock('@/app/stores/use-etebase-store', () => ({ useEtebaseStore: Object.assign((select: (s: typeof state) => unknown) => select(state), { getState: () => state }) }))
vi.mock('@/app/stores/use-calendar-store', () => ({ useCalendarStore: vi.fn() }))
const setDefaultCalendar = vi.fn()
vi.mock('@/app/stores/use-calendar-list-store', () => ({ useCalendarListStore: { getState: () => ({ setDefaultCalendar }) } }))
vi.mock('../import/CalendarImport', () => ({ default: ({ onDestination, onImportComplete }: { onDestination: (id: string) => void; onImportComplete: (n: number) => void }) =>
  <button onClick={() => { onDestination('imported'); onImportComplete(1) }}>Complete file import</button> }))
vi.mock('@/app/(app)/calendar/components/EventDialog', () => ({ EventDialog: ({ initialCalendarId }: { initialCalendarId: string }) => <div>New event editor for {initialCalendarId}</div> }))

const page = <ImportGuideEntry>Workspace</ImportGuideEntry>
beforeEach(() => localStorage.clear())

it('skips the device question, including when returning from Google, and closes once', async () => {
  markNewSignup('alice', getAccountEpoch())
  renderWithIntl(page)
  // The Android web bundle includes public files at the root, not arbitrary subdirectories.
  for (const source of ['Google', 'Apple', 'Outlook']) {
    const row = await screen.findByText(source)
    expect(row.querySelector('span')?.style.mask).toContain(`/calendar-${source.toLowerCase()}.svg`)
  }
  fireEvent.click(await screen.findByText('Google'))
  expect(screen.getByText(/This copies your events once/)).toBeVisible()
  fireEvent.click(screen.getByRole('button', { name: 'Back' }))
  expect(screen.getAllByRole('button').map(button => button.textContent)).toEqual([
    '', 'Google', 'Apple', 'Outlook', 'Other app', 'File (.ics)', 'Start a new calendar',
  ])
  fireEvent.click(screen.getByRole('button', { name: 'Close guide' }))
  expect(readGuide('vault')).toBe('closed')
  expect(screen.getByText('Workspace')).toBeVisible()
})

it('offers the in-app event editor after a file import', async () => {
  markNewSignup('alice', getAccountEpoch())
  renderWithIntl(page)
  fireEvent.click(await screen.findByText('File (.ics)'))
  fireEvent.click(screen.getByText('Complete file import'))
  fireEvent.click(screen.getByText('Add an event'))
  expect(setDefaultCalendar).not.toHaveBeenCalled()
  expect(await screen.findByText('New event editor for imported')).toBeVisible()
})

it('never offers setup on an ordinary desktop login or another account’s signup', () => {
  markNewSignup('bob', getAccountEpoch())
  renderWithIntl(page)
  expect(screen.getByText('Workspace')).toBeVisible()
  expect(readGuide('vault')).toBeNull()
})

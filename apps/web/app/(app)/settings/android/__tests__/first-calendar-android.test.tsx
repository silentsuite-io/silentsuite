import { fireEvent, screen, waitFor } from '@testing-library/react'
import { beforeEach, expect, it, vi } from 'vitest'
import { renderWithIntl } from '@/src/__tests__/render-with-intl'
import { AndroidSettingsError, type AndroidSettingsClient } from '@/app/lib/android-settings-channel'
import { useCalendarListStore } from '@/app/stores/use-calendar-list-store'
import { AndroidCalendarSetup } from '../first-calendar-android'

vi.mock('next/navigation', () => ({ useRouter: () => ({ replace: vi.fn() }) }))
const request = vi.fn()
const client = { request, close: vi.fn() } as AndroidSettingsClient
const repair = vi.fn()
const sync = vi.fn()
const props = { client, repair, sync, repeat: true, busy: false, error: '', close: vi.fn(), enableApp: vi.fn() }
const calendar = { mode: 'both', availability: 'ready', automatic: true, status: { label: 'SYNCED', lastSuccessAt: 123 } } as const
beforeEach(() => {
  vi.clearAllMocks()
  useCalendarListStore.setState({ calendars: [{ id: 'personal', name: 'Personal', color: '#10b981', visible: true, accessLevel: 1 }] })
  request.mockResolvedValue({ ready: true, name: 'Personal' })
})

it('waits after opening or cancelling until a confirmed event arrives in the selected calendar', async () => {
  renderWithIntl(<AndroidCalendarSetup {...props} calendar={calendar} />)
  fireEvent.click(await screen.findByText('Open your calendar app'))
  await waitFor(() => expect(request).toHaveBeenCalledWith({ operation: 'openSystemApp', args: { type: 'calendar' } }))
  await screen.findByText(/Still waiting/)
  const tip = 'No + button? Try a calendar app like Fossify Calendar.'
  expect(screen.queryByText(tip)).toBeNull()
  fireEvent.focus(window)
  expect(await screen.findByText(tip)).toBeVisible()
  expect(screen.getByRole('status')).toHaveTextContent('Waiting')
  expect(screen.getByText(/Still waiting/)).toHaveTextContent('Personal')
  request.mockResolvedValue({ ready: true, name: 'Personal', title: 'Dinner' })
  await waitFor(() => { fireEvent.focus(window); expect(screen.getByRole('status')).toHaveTextContent('Dinner') })
  expect(screen.queryByText(tip)).toBeNull()
  expect(request).toHaveBeenLastCalledWith({ operation: 'readFirstCalendarEvent', args: { uid: 'personal', token: expect.any(String) } })
})

it('repairs permission before reading any events', () => {
  renderWithIntl(<AndroidCalendarSetup {...props} calendar={{ ...calendar, availability: 'permissionRequired' }} />)
  fireEvent.click(screen.getByText(/Fix permissions/))
  expect(repair).toHaveBeenCalledOnce()
  expect(request).not.toHaveBeenCalled()
})

it('offers the event editor when a compatible app cannot be opened', async () => {
  renderWithIntl(<AndroidCalendarSetup {...props} calendar={calendar} />)
  const button = await screen.findByText('Open your calendar app')
  request.mockRejectedValueOnce(new AndroidSettingsError('unavailable'))
  fireEvent.click(button)
  expect(await screen.findByText('Add an event')).toBeVisible()
})

it('keeps app-only mode inside SilentSuite', () => {
  renderWithIntl(<AndroidCalendarSetup {...props} calendar={{ ...calendar, mode: 'webOnly' }} />)
  expect(screen.getByText('Add an event')).toBeVisible()
  expect(request).not.toHaveBeenCalled()
})

it('takes the baseline after the initial download and waits after cancelling the editor', async () => {
  const view = (status: typeof calendar.status | { label: 'MANUAL' | 'SYNCING'; lastSuccessAt: number | null }) =>
    <AndroidCalendarSetup {...props} calendar={{ ...calendar, status }} />
  const { rerender } = renderWithIntl(view({ label: 'MANUAL', lastSuccessAt: null }))
  expect(request).not.toHaveBeenCalled()
  fireEvent.click(screen.getByText('Sync now'))
  expect(sync).toHaveBeenCalledOnce()
  rerender(view({ label: 'SYNCING', lastSuccessAt: 123 }))
  expect(request).not.toHaveBeenCalled()
  rerender(view(calendar.status))
  await waitFor(() => expect(request).toHaveBeenCalledWith({ operation: 'openSystemApp', args: { type: 'calendar' } }))
  expect(request.mock.calls[0][0].operation).toBe('readFirstCalendarEvent')
  fireEvent.focus(window)
  expect(screen.getByRole('status')).toHaveTextContent('Waiting')
})

it('requires a collection sync while the phone still shows the old Free calendar name', async () => {
  useCalendarListStore.setState({ calendars: [{ id: 'personal', name: 'Family', color: '#10b981', visible: true, accessLevel: 1 }] })
  request.mockResolvedValue({ ready: true, name: 'My Calendar' })
  const setup = (lastSuccessAt: number) => <AndroidCalendarSetup {...props}
    calendar={{ ...calendar, mode: 'androidOnly', status: { ...calendar.status, lastSuccessAt } }} />
  const { rerender } = renderWithIntl(setup(123))
  await waitFor(() => expect(request).toHaveBeenCalledOnce())
  expect(screen.queryByText('Open your calendar app')).toBeNull()
  fireEvent.click(screen.getByText('Sync now'))
  expect(sync).toHaveBeenCalledOnce()
  rerender(setup(123))
  expect(screen.queryByText('Open your calendar app')).toBeNull()
  request.mockResolvedValue({ ready: true, name: 'Family' })
  rerender(setup(456))
  fireEvent.focus(window)
  expect(await screen.findByText('Open your calendar app')).toBeVisible()
  expect(screen.getByText(/Create an event and pick/)).toHaveTextContent('Family')
})

it('allows retry after a transient launch failure without claiming the app is missing', async () => {
  renderWithIntl(<AndroidCalendarSetup {...props} calendar={calendar} />)
  const button = await screen.findByText('Open your calendar app')
  request.mockRejectedValueOnce(new AndroidSettingsError('failed'))
  fireEvent.click(button)
  expect(await screen.findByRole('alert')).toBeVisible()
  expect(screen.getByText('Open your calendar app')).toBeEnabled()
  fireEvent.click(screen.getByText('Open your calendar app'))
  expect(await screen.findByText(/Still waiting/)).toBeVisible()
})

it('allows retry after a failed sync even when an older sync succeeded', () => {
  renderWithIntl(<AndroidCalendarSetup {...props} calendar={{ ...calendar, status: { label: 'NETWORK', lastSuccessAt: 123 } }} />)
  fireEvent.click(screen.getByText('Sync now'))
  expect(sync).toHaveBeenCalledOnce()
  expect(request).not.toHaveBeenCalled()
})

it('opens after a successful manual sync with Android auto-sync still paused', async () => {
  const view = (lastSuccessAt: number | null) => <AndroidCalendarSetup {...props}
    calendar={{ ...calendar, automatic: false, status: { label: 'SYNC_PAUSED', lastSuccessAt } }} />
  const { rerender } = renderWithIntl(view(null))
  fireEvent.click(screen.getByText('Sync now'))
  expect(sync).toHaveBeenCalledOnce()
  expect(request).not.toHaveBeenCalled()
  rerender(view(456))
  await waitFor(() => expect(request).toHaveBeenCalledWith({ operation: 'openSystemApp', args: { type: 'calendar' } }))
  expect(screen.getByText('Open your calendar app')).toBeEnabled()
})

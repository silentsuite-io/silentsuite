import { fireEvent, screen, waitFor } from '@testing-library/react'
import { beforeEach, expect, it, vi } from 'vitest'
import { renderWithIntl } from '@/src/__tests__/render-with-intl'
import type { AndroidSettingsClient } from '@/app/lib/android-settings-channel'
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
  request.mockResolvedValue({ ready: true })
})

it('waits after opening or cancelling until a confirmed event arrives in the selected calendar', async () => {
  renderWithIntl(<AndroidCalendarSetup {...props} calendar={calendar} />)
  fireEvent.click(await screen.findByText('Open your calendar app'))
  await waitFor(() => expect(request).toHaveBeenCalledWith({ operation: 'openSystemApp', args: { type: 'calendar' } }))
  fireEvent.focus(window)
  expect(screen.getByRole('status')).toHaveTextContent('Waiting')
  expect(screen.getByText(/Still waiting/)).toHaveTextContent('Personal')
  request.mockResolvedValue({ ready: true, title: 'Dinner' })
  await waitFor(() => { fireEvent.focus(window); expect(screen.getByRole('status')).toHaveTextContent('Dinner') })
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
  request.mockRejectedValueOnce(new Error())
  fireEvent.click(button)
  expect(await screen.findByText('Add an event')).toBeVisible()
})

it('keeps app-only mode inside SilentSuite', () => {
  renderWithIntl(<AndroidCalendarSetup {...props} calendar={{ ...calendar, mode: 'webOnly' }} />)
  expect(screen.getByText('Add an event')).toBeVisible()
  expect(request).not.toHaveBeenCalled()
})

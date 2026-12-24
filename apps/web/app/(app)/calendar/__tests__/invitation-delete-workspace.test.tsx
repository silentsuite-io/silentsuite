import { fireEvent, screen, waitFor, within } from '@testing-library/react'
import type { ReactNode } from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { withInvitation, type CalendarEvent } from '@silentsuite/core'
import CalendarPage from '../calendar-workspace'
import { renderWithIntl } from '@/src/__tests__/render-with-intl'
import { useCalendarStore } from '@/app/stores/use-calendar-store'
import { useEtebaseStore } from '@/app/stores/use-etebase-store'
import { closeInvitationFollowUp } from '@/app/lib/event-invitations/follow-up'

// Deleting an event removes it from the calendar before the server answers, which closes its
// editor. This renders the real workspace on the real calendar store, with the real editor, to
// check that the cancellations for the guests are still offered once the delete is acknowledged.

const mocks = vi.hoisted(() => ({
  billing: vi.fn(),
  auth: { hostedPlan: 'premium' as const, user: { id: 'user-1', email: 'host@example.com' }, canWrite: () => true },
}))

vi.mock('@/app/lib/android-bundle', () => ({ isAndroidBundle: false }))
vi.mock('@/app/hooks/use-trial-countdown', () => ({ isHostedBillingAccount: () => true }))
vi.mock('@/app/lib/authenticated-payment-fetch', () => ({ createAuthenticatedPaymentFetch: () => mocks.billing }))
vi.mock('@/app/stores/use-auth-store', () => {
  const useAuthStore = <T,>(selector: (s: typeof mocks.auth) => T): T => selector(mocks.auth)
  useAuthStore.getState = () => mocks.auth
  return { useAuthStore }
})
vi.mock('@/app/stores/use-calendar-list-store', () => {
  const listState = {
    calendars: [{ id: 'cal-a', name: 'Personal', color: '#10b981', visible: true, accessLevel: 1 }],
    defaultCalendarId: 'cal-a',
  }
  const useCalendarListStore = <T,>(selector: (state: typeof listState) => T): T => selector(listState)
  useCalendarListStore.getState = () => listState
  return { useCalendarListStore }
})
vi.mock('@/app/stores/use-preferences-store', () => {
  const preferences = { defaultReminder: 'none', timeFormat: '24h', defaultTimezone: 'UTC', dateFormat: 'system' as const, firstDayOfWeek: 'monday' as const }
  const usePreferencesStore = <T,>(selector: (state: typeof preferences) => T): T => selector(preferences)
  usePreferencesStore.getState = () => preferences
  return { usePreferencesStore }
})
vi.mock('@/app/stores/use-preferences-sync-store', () => ({
  usePreferencesSyncStore: (selector: (state: { status: 'ready' }) => unknown) => selector({ status: 'ready' }),
}))
vi.mock('@/app/providers/notification-provider', () => ({ useNotifications: () => ({ permission: 'granted', requestPermission: vi.fn() }) }))
vi.mock('@/app/lib/sync-timing', () => ({ logCalendarPaintTiming: vi.fn() }))
vi.mock('@/app/components/PullToRefresh', () => ({ PullToRefresh: ({ children }: { children: ReactNode }) => <div>{children}</div> }))
vi.mock('../components/CalendarViewSwitcher', () => ({ CalendarViewSwitcher: () => null }))
vi.mock('../components/CalendarGrid', () => ({ CalendarGrid: () => null }))
vi.mock('../components/AgendaView', () => ({ AgendaView: () => null }))
vi.mock('../components/FloatingAddButton', () => ({ FloatingAddButton: () => null }))
vi.mock('@/app/components/MobileCollectionSheet', () => ({ MobileCollectionSheet: () => null }))

const START = new Date('2027-01-12T09:00:00Z')

function invited(): CalendarEvent {
  return {
    id: 'item-1',
    uid: 'event-uid',
    title: 'Planning',
    description: '',
    location: '',
    startDate: START,
    endDate: new Date('2027-01-12T10:00:00Z'),
    allDay: false,
    recurrenceRule: null,
    exceptions: [],
    alarms: [],
    categories: [],
    calendarId: 'cal-a',
    timezone: 'UTC',
    unknownProperties: withInvitation([], { organizer: 'host@example.com', guests: ['a@example.com'], sequence: 0, stamp: '20261220T090000Z' }),
    created: START,
    updated: START,
  }
}

function json(status: number, body: unknown) {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })
}

beforeEach(() => {
  mocks.billing.mockReset()
  mocks.billing.mockImplementation(async (_url: string, init: RequestInit) => {
    if (init.method === 'GET') return json(200, { enabled: true, organizer: 'host@example.com', maxGuests: 10 })
    const body = JSON.parse(init.body as string)
    return json(200, { results: body.recipients.map((r: { requestId: string }) => ({ requestId: r.requestId, outcome: 'accepted' })) })
  })
  localStorage.clear()
  localStorage.setItem('silentsuite-experimental-event-invitations-v1', 'on')
  closeInvitationFollowUp()
  useEtebaseStore.setState(useEtebaseStore.getInitialState(), true)
  useEtebaseStore.setState((state) => ({ domainLoadState: { ...state.domainLoadState, calendar: 'loaded' } }))
  useCalendarStore.setState(useCalendarStore.getInitialState(), true)
  useCalendarStore.setState({ events: [invited()], currentDate: START, currentView: 'week', selectedEventId: 'item-1' })
})

describe('deleting an invited event from the calendar page', () => {
  it('offers the cancellation after the editor closed, once the delete is acknowledged', async () => {
    let acknowledge!: (value: 'saved') => void
    // As the store does: the event leaves the calendar at once, the server answers later.
    useCalendarStore.setState({
      deleteEvent: (id: string) => {
        useCalendarStore.setState((state) => ({ events: state.events.filter((e) => e.id !== id) }))
        return new Promise<'saved'>((resolve) => { acknowledge = resolve })
      },
    } as never)
    renderWithIntl(<CalendarPage />)
    await waitFor(() => expect(mocks.billing).toHaveBeenCalledTimes(1))

    fireEvent.click(screen.getByRole('button', { name: 'Delete event' }))
    fireEvent.click(within(screen.getByRole('dialog', { name: /Delete/ })).getByRole('button', { name: 'Delete event' }))
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Edit event' })).toBeNull())
    expect(screen.queryByTestId('invitation-send')).toBeNull()

    acknowledge('saved')
    const panel = await screen.findByTestId('invitation-send')
    expect(within(panel).getByText('a@example.com')).toBeVisible()
    fireEvent.click(within(panel).getByRole('button', { name: /Send \(1\)/ }))
    await within(panel).findByText('Sent')
    const post = mocks.billing.mock.calls.map(([, init]) => init as RequestInit).find((init) => init.method === 'POST')!
    expect(JSON.parse(post.body as string)).toMatchObject({ method: 'CANCEL', event: { cancelScope: 'event', sequence: 1 } })
    fireEvent.click(within(panel).getByRole('button', { name: 'Done' }))
    expect(screen.queryByTestId('invitation-send')).toBeNull()
  })
})

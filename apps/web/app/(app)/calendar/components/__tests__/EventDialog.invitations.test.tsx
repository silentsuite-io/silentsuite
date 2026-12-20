import { fireEvent, screen, waitFor, within } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { readInvitation, withInvitation, type CalendarEvent } from '@silentsuite/core'
import { EventDialog } from '../EventDialog'
import { renderWithIntl } from '@/src/__tests__/render-with-intl'

const env = vi.hoisted(() => ({ android: false, hosted: true }))
vi.mock('@/app/lib/android-bundle', () => ({ get isAndroidBundle() { return env.android } }))
vi.mock('@/app/hooks/use-trial-countdown', () => ({ isHostedBillingAccount: () => env.hosted }))

const mocks = vi.hoisted(() => ({
  createEvent: vi.fn(),
  updateEvent: vi.fn(),
  deleteEvent: vi.fn(),
  updateRecurringEvent: vi.fn(),
  deleteRecurringEvent: vi.fn(),
  onClose: vi.fn(),
  billing: vi.fn(),
  warning: vi.fn(),
  auth: { hostedPlan: 'premium' as 'premium' | 'free' | null, user: { id: 'user-1', email: 'host@example.com' }, canWrite: () => true },
  calendars: [
    { id: 'own', name: 'Personal', color: '#10b981', visible: true, accessLevel: 1 },
    { id: 'shared', name: 'Team', color: '#ef4444', visible: true, accessLevel: 2 },
  ],
}))

vi.mock('@/app/stores/use-calendar-store', () => {
  const state = () => ({
    createEvent: mocks.createEvent,
    updateEvent: mocks.updateEvent,
    deleteEvent: mocks.deleteEvent,
    updateRecurringEvent: mocks.updateRecurringEvent,
    deleteRecurringEvent: mocks.deleteRecurringEvent,
    events: [],
  })
  const useCalendarStore = <T,>(selector: (s: ReturnType<typeof state>) => T): T => selector(state())
  useCalendarStore.getState = state
  return { useCalendarStore }
})
vi.mock('@/app/stores/use-auth-store', () => {
  const useAuthStore = <T,>(selector: (s: typeof mocks.auth) => T): T => selector(mocks.auth)
  useAuthStore.getState = () => mocks.auth
  return { useAuthStore }
})
vi.mock('@/app/stores/use-calendar-list-store', () => ({
  useCalendarListStore: <T,>(selector: (s: { calendars: typeof mocks.calendars; defaultCalendarId: string }) => T): T =>
    selector({ calendars: mocks.calendars, defaultCalendarId: 'own' }),
}))
vi.mock('@/app/stores/use-preferences-store', () => {
  const prefs = { defaultReminder: 'none', timeFormat: '24h', defaultTimezone: 'UTC', dateFormat: 'system' }
  const usePreferencesStore = <T,>(selector: (s: typeof prefs) => T): T => selector(prefs)
  usePreferencesStore.getState = () => prefs
  return { usePreferencesStore }
})
vi.mock('@/app/providers/notification-provider', () => ({ useNotifications: () => ({ permission: 'granted', requestPermission: vi.fn() }) }))
vi.mock('@/app/stores/use-toast-store', () => ({ showErrorToast: vi.fn(), showWarningToast: mocks.warning }))
vi.mock('@/app/lib/use-focus-trap', () => ({ useFocusTrap: vi.fn() }))
vi.mock('@/app/lib/authenticated-payment-fetch', () => ({ createAuthenticatedPaymentFetch: () => mocks.billing }))

const ORGANIZER = 'host@example.com'
const STAMP = '20261220T090000Z'

function makeEvent(overrides?: Partial<CalendarEvent> & { revision?: string }): CalendarEvent & { revision?: string } {
  return {
    id: 'item-1',
    uid: 'event-uid',
    title: 'Planning',
    description: 'Private notes',
    location: 'Room 1',
    startDate: new Date('2027-01-12T09:00:00Z'),
    endDate: new Date('2027-01-12T10:00:00Z'),
    allDay: false,
    recurrenceRule: null,
    exceptions: [],
    alarms: [],
    calendarId: 'own',
    timezone: 'UTC',
    created: new Date('2026-12-01T00:00:00Z'),
    updated: new Date('2026-12-01T00:00:00Z'),
    revision: 'rev-1',
    ...overrides,
  }
}

function json(status: number, body: unknown) {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })
}

/** A fake hosted service: GET answers the verified sender; POST answers per recipient. */
function fakeBilling(outcome: (address: string) => string) {
  mocks.billing.mockImplementation(async (_url: string, init: RequestInit) => {
    if (init.method === 'GET') return json(200, { enabled: true, organizer: ORGANIZER, maxGuests: 10 })
    const body = JSON.parse(init.body as string)
    return json(200, { results: body.recipients.map((r: { email: string; requestId: string }) => ({ requestId: r.requestId, outcome: outcome(r.email) })) })
  })
}

function posts() {
  return mocks.billing.mock.calls.filter(([, init]) => (init as RequestInit).method === 'POST').map(([, init]) => JSON.parse((init as RequestInit).body as string))
}

function addGuest(address: string) {
  const input = screen.getByRole('textbox', { name: 'Email address' })
  fireEvent.change(input, { target: { value: address } })
  fireEvent.keyDown(input, { key: 'Enter' })
}

beforeEach(() => {
  for (const fn of [mocks.createEvent, mocks.updateEvent, mocks.deleteEvent, mocks.updateRecurringEvent, mocks.deleteRecurringEvent, mocks.onClose, mocks.billing, mocks.warning]) fn.mockReset()
  Object.assign(env, { android: false, hosted: true })
  mocks.auth.hostedPlan = 'premium'
  localStorage.clear()
  localStorage.setItem('silentsuite-experimental-event-invitations-v1', 'on')
})

describe('guards', () => {
  it('shows nothing and asks no service while the experiment is off', async () => {
    localStorage.clear()
    renderWithIntl(<EventDialog mode="edit" event={makeEvent()} onClose={mocks.onClose} />)
    await Promise.resolve()
    expect(screen.queryByText('Invite people')).toBeNull()
    expect(mocks.billing).not.toHaveBeenCalled()
  })

  it('gives hosted Free a Premium tag, no field and no service request', async () => {
    mocks.auth.hostedPlan = 'free'
    renderWithIntl(<EventDialog mode="edit" event={makeEvent()} onClose={mocks.onClose} />)
    expect(screen.getByText('Invite people')).toBeVisible()
    expect(screen.getByText('Premium')).toBeVisible()
    expect(screen.queryByRole('textbox', { name: 'Email address' })).toBeNull()
    await Promise.resolve()
    expect(mocks.billing).not.toHaveBeenCalled()
  })

  it('offers nothing in a calendar this account does not own', () => {
    renderWithIntl(<EventDialog mode="edit" event={makeEvent({ calendarId: 'shared' })} onClose={mocks.onClose} />)
    expect(screen.queryByText('Invite people')).toBeNull()
  })

  it('never takes over an event organized elsewhere', () => {
    renderWithIntl(<EventDialog mode="edit" event={makeEvent({ unknownProperties: ['ORGANIZER:mailto:boss@example.com', 'ATTENDEE:mailto:x@example.com'] })} onClose={mocks.onClose} />)
    expect(screen.queryByText('Invite people')).toBeNull()
  })

  it('self-hosted: never asks the hosted service and offers only the email app', async () => {
    env.hosted = false
    mocks.updateEvent.mockResolvedValue(true)
    renderWithIntl(<EventDialog mode="edit" event={makeEvent()} onClose={mocks.onClose} />)
    addGuest('guest@example.com')
    fireEvent.click(screen.getByRole('button', { name: 'Done' }))
    const panel = await screen.findByTestId('invitation-send')
    expect(within(panel).queryByRole('radio')).toBeNull()
    expect(within(panel).getByRole('button', { name: /Download|Share/ })).toBeVisible()
    expect(within(panel).getByRole('link', { name: 'Email' })).toHaveAttribute('href', 'mailto:guest%40example.com?subject=Invitation')
    expect(within(panel).getByText('Attach invite.ics')).toBeVisible()
    expect(mocks.billing).not.toHaveBeenCalled()
  })
})

describe('send after an acknowledged save', () => {
  it('stores the guests, then offers "Send invitation" by default with the disclosure', async () => {
    fakeBilling(() => 'accepted')
    mocks.updateEvent.mockResolvedValue(true)
    renderWithIntl(<EventDialog mode="edit" event={makeEvent()} onClose={mocks.onClose} />)
    await waitFor(() => expect(mocks.billing).toHaveBeenCalledTimes(1))
    addGuest('Guest@Example.com')
    expect(screen.getByText('Guest@example.com')).toBeVisible()
    fireEvent.click(screen.getByRole('button', { name: 'Done' }))

    const panel = await screen.findByTestId('invitation-send')
    const [id, patch] = mocks.updateEvent.mock.calls[0]!
    expect(id).toBe('item-1')
    expect(readInvitation(patch)).toEqual({ managed: true, organizer: ORGANIZER, guests: ['Guest@example.com'], sequence: 0, stamp: expect.stringMatching(/^\d{8}T\d{6}Z$/) })
    expect(within(panel).getByRole('radio', { name: /Send invitation/ })).toBeChecked()
    expect(within(panel).getByText('Not end-to-end encrypted.')).toBeVisible()
    expect(within(panel).getByRole('checkbox', { name: 'Include description' })).not.toBeChecked()
    expect(posts()).toHaveLength(0)

    fireEvent.click(within(panel).getByRole('button', { name: /Send invitation \(1\)/ }))
    expect(await within(panel).findByText('Sent')).toBeVisible()
    const [body] = posts()
    expect(body).toMatchObject({ version: 1, method: 'REQUEST', organizer: ORGANIZER, locale: 'en', recipients: [{ email: 'Guest@example.com' }] })
    expect(body.event.uid).toBe('event-uid')
    expect(body.event.description).toBeUndefined()
  })

  it('sends nothing when the save was only queued', async () => {
    fakeBilling(() => 'accepted')
    mocks.updateEvent.mockResolvedValue(false)
    renderWithIntl(<EventDialog mode="edit" event={makeEvent()} onClose={mocks.onClose} />)
    addGuest('guest@example.com')
    fireEvent.click(screen.getByRole('button', { name: 'Done' }))
    await waitFor(() => expect(mocks.onClose).toHaveBeenCalled())
    expect(screen.queryByTestId('invitation-send')).toBeNull()
    expect(mocks.warning).toHaveBeenCalledWith('Saved. Open the event again once it has synced to send invitations.')
    expect(posts()).toHaveLength(0)
  })

  it('shows each outcome and retries with the same request ID', async () => {
    let first = true
    fakeBilling((address) => address.startsWith('b') && first ? (first = false, 'unknown') : 'accepted')
    mocks.updateEvent.mockResolvedValue(true)
    renderWithIntl(<EventDialog mode="edit" event={makeEvent()} onClose={mocks.onClose} />)
    addGuest('a@example.com')
    addGuest('b@example.com')
    fireEvent.click(screen.getByRole('button', { name: 'Done' }))
    const panel = await screen.findByTestId('invitation-send')
    fireEvent.click(within(panel).getByRole('button', { name: /Send invitation \(2\)/ }))
    expect(await within(panel).findByText('Delivery unknown')).toBeVisible()
    expect(within(panel).getByText('Sent')).toBeVisible()
    fireEvent.click(within(panel).getByRole('button', { name: 'Retry' }))
    await waitFor(() => expect(within(panel).getAllByText('Sent')).toHaveLength(2))
    const [all, retry] = posts()
    expect(retry.recipients).toEqual([all.recipients[1]])
    expect(retry.event).toEqual(all.event)
  })

  it('cancels a removed guest and counts the revision up', async () => {
    fakeBilling(() => 'accepted')
    mocks.updateEvent.mockResolvedValue(true)
    const invited = makeEvent({ unknownProperties: withInvitation([], { organizer: ORGANIZER, guests: ['a@example.com', 'b@example.com'], sequence: 2, stamp: STAMP }) })
    renderWithIntl(<EventDialog mode="edit" event={invited} onClose={mocks.onClose} />)
    fireEvent.click(screen.getByRole('button', { name: 'Remove b@example.com' }))
    fireEvent.click(screen.getByRole('button', { name: 'Done' }))
    const panel = await screen.findByTestId('invitation-send')
    expect(readInvitation(mocks.updateEvent.mock.calls[0]![1]).sequence).toBe(3)
    expect(within(panel).getByText('b@example.com')).toBeVisible()
    expect(within(panel).getByText('Cancellation')).toBeVisible()
    expect(within(panel).queryByText('a@example.com')).toBeNull()
    fireEvent.click(within(panel).getByRole('button', { name: /Send \(1\)/ }))
    await within(panel).findByText('Sent')
    expect(posts()[0]).toMatchObject({ method: 'CANCEL', recipients: [{ email: 'b@example.com' }], event: { sequence: 3, cancelScope: 'attendee' } })
  })

  it('in the Android app offers only "Send invitation"', async () => {
    env.android = true
    fakeBilling(() => 'accepted')
    mocks.updateEvent.mockResolvedValue(true)
    renderWithIntl(<EventDialog mode="edit" event={makeEvent()} onClose={mocks.onClose} />)
    await waitFor(() => expect(mocks.billing).toHaveBeenCalled())
    addGuest('guest@example.com')
    fireEvent.click(screen.getByRole('button', { name: 'Done' }))
    const panel = await screen.findByTestId('invitation-send')
    expect(within(panel).queryByText('Use my email app')).toBeNull()
    expect(within(panel).queryByRole('button', { name: /Download|Share/ })).toBeNull()
    expect(within(panel).getByText('Not end-to-end encrypted.')).toBeVisible()
  })

  it('cancels every guest after an acknowledged delete', async () => {
    fakeBilling(() => 'accepted')
    mocks.deleteEvent.mockResolvedValue(true)
    const invited = makeEvent({ unknownProperties: withInvitation([], { organizer: ORGANIZER, guests: ['a@example.com'], sequence: 0, stamp: STAMP }) })
    renderWithIntl(<EventDialog mode="edit" event={invited} onClose={mocks.onClose} />)
    fireEvent.click(screen.getByRole('button', { name: 'Delete event' }))
    fireEvent.click(within(screen.getByRole('dialog', { name: /Delete/ })).getByRole('button', { name: 'Delete event' }))
    const panel = await screen.findByTestId('invitation-send')
    fireEvent.click(within(panel).getByRole('button', { name: /Send \(1\)/ }))
    await within(panel).findByText('Sent')
    expect(posts()[0]).toMatchObject({ method: 'CANCEL', event: { cancelScope: 'event', sequence: 1 } })
  })
})

describe('recurring events', () => {
  it('asks "This event" or "All events", never "this and following"', async () => {
    fakeBilling(() => 'accepted')
    renderWithIntl(<EventDialog mode="edit" event={makeEvent({ recurrenceRule: 'FREQ=WEEKLY' })} instanceDate={new Date('2027-01-19T09:00:00Z')} onClose={mocks.onClose} />)
    addGuest('guest@example.com')
    fireEvent.click(screen.getByRole('button', { name: 'Done' }))
    const scope = await screen.findByRole('dialog', { name: 'Edit recurring event' })
    expect(within(scope).getByRole('button', { name: /This event/ })).toBeVisible()
    expect(within(scope).getByRole('button', { name: /All events/ })).toBeVisible()
    expect(within(scope).queryByRole('button', { name: /following|future/i })).toBeNull()
  })

  it('"This event" on an uninvited series detaches that date under a new UID', async () => {
    fakeBilling(() => 'accepted')
    mocks.updateRecurringEvent.mockResolvedValue('saved')
    renderWithIntl(<EventDialog mode="edit" event={makeEvent({ recurrenceRule: 'FREQ=WEEKLY' })} instanceDate={new Date('2027-01-19T09:00:00Z')} onClose={mocks.onClose} />)
    addGuest('guest@example.com')
    fireEvent.click(screen.getByRole('button', { name: 'Done' }))
    fireEvent.click(within(await screen.findByRole('dialog', { name: 'Edit recurring event' })).getByRole('button', { name: /This event/ }))
    await screen.findByTestId('invitation-send')
    const [id, patch, scope, instance] = mocks.updateRecurringEvent.mock.calls[0]!
    expect([id, scope, instance]).toEqual(['item-1', 'this', new Date('2027-01-19T09:00:00Z')])
    expect(patch.uid).toMatch(/^[0-9a-f-]{36}$/)
    expect(readInvitation(patch).guests).toEqual(['guest@example.com'])
  })
})

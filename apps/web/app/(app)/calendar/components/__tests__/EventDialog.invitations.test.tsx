import { fireEvent, screen, waitFor, within } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { readInvitation, withInvitation, withOccurrenceOverride, type CalendarEvent } from '@silentsuite/core'
import { EventDialog } from '../EventDialog'
import { InvitationFollowUpDialog } from '../InvitationFollowUpDialog'
import { closeInvitationFollowUp } from '@/app/lib/event-invitations/follow-up'
import { useFreeSelection } from '@/app/lib/hosted-plan'
import { getAccountEpoch } from '@/app/lib/account-epoch'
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
  error: vi.fn(),
  auth: { hostedPlan: 'premium' as 'premium' | 'free' | null, user: { id: 'user-1', email: 'host@example.com' }, canWrite: () => true },
  calendars: [
    { id: 'own', name: 'Personal', color: '#10b981', visible: true, accessLevel: 1 },
    { id: 'shared', name: 'Team', color: '#ef4444', visible: true, accessLevel: 2 },
    { id: 'incoming', name: 'Family', color: '#6366f1', visible: true, accessLevel: 1 },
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
vi.mock('@/app/stores/use-toast-store', () => ({ showErrorToast: mocks.error, showWarningToast: mocks.warning }))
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
function fakeBilling(outcome: (address: string) => string, sender = ORGANIZER) {
  mocks.billing.mockImplementation(async (_url: string, init: RequestInit) => {
    if (init.method === 'GET') return json(200, { enabled: true, organizer: sender, maxGuests: 10 })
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
  for (const fn of [mocks.createEvent, mocks.updateEvent, mocks.deleteEvent, mocks.updateRecurringEvent, mocks.deleteRecurringEvent, mocks.onClose, mocks.billing, mocks.warning, mocks.error]) fn.mockReset()
  Object.assign(env, { android: false, hosted: true })
  mocks.auth.hostedPlan = 'premium'
  localStorage.clear()
  localStorage.setItem('silentsuite-experimental-event-invitations-v1', 'on')
  useFreeSelection.setState({ epoch: -1, usage: null, notes: null })
  closeInvitationFollowUp()
})

/** A weekly series with guests a and b, whose 19 January date has its own guests a and c. */
function seriesWithChangedDate() {
  const series = makeEvent({
    recurrenceRule: 'FREQ=WEEKLY',
    unknownProperties: withInvitation([], { organizer: ORGANIZER, guests: ['a@example.com', 'b@example.com'], sequence: 1, stamp: STAMP }),
  })
  const slot = new Date('2027-01-19T09:00:00Z')
  const occurrence = {
    ...series, recurrenceRule: null, startDate: slot, endDate: new Date('2027-01-19T10:00:00Z'),
    unknownProperties: withInvitation(series.unknownProperties, { organizer: ORGANIZER, guests: ['a@example.com', 'c@example.com'], sequence: 4, stamp: STAMP }),
  }
  return { series: { ...series, ...withOccurrenceOverride(series, slot, occurrence) }, slot }
}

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

  it('offers nothing in a share received with admin rights', () => {
    useFreeSelection.setState({
      epoch: getAccountEpoch(),
      usage: { revision: 1, storagePercent: null, editableCollections: [], ownedCollections: ['own'], incomingCollections: ['incoming'] },
      notes: null,
    })
    renderWithIntl(<EventDialog mode="edit" event={makeEvent({ calendarId: 'incoming' })} onClose={mocks.onClose} />)
    expect(screen.queryByText('Invite people')).toBeNull()
  })

  it('refuses to move an event with guests into a shared calendar, also with the switch off', async () => {
    localStorage.clear()
    const invited = makeEvent({ unknownProperties: withInvitation([], { organizer: ORGANIZER, guests: ['a@example.com'], sequence: 0, stamp: STAMP }) })
    renderWithIntl(<EventDialog mode="edit" event={invited} onClose={mocks.onClose} />)
    fireEvent.click(screen.getByRole('button', { name: 'Team' }))
    fireEvent.click(screen.getByRole('button', { name: 'Done' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('Events with guests can’t move to a shared calendar.')
    expect(mocks.updateEvent).not.toHaveBeenCalled()
  })

  it('does not use a hosted sender that is not the signed-in account', async () => {
    fakeBilling(() => 'accepted', 'someone-else@example.com')
    mocks.updateEvent.mockResolvedValue('saved')
    renderWithIntl(<EventDialog mode="edit" event={makeEvent()} onClose={mocks.onClose} />)
    await waitFor(() => expect(mocks.billing).toHaveBeenCalledTimes(1))
    addGuest('guest@example.com')
    fireEvent.click(screen.getByRole('button', { name: 'Done' }))
    const panel = await screen.findByTestId('invitation-send')
    expect(within(panel).queryByRole('radio')).toBeNull()
    expect(within(panel).queryByText('Not end-to-end encrypted.')).toBeNull()
    expect(within(panel).getByRole('button', { name: /Download|Share/ })).toBeVisible()
    expect(readInvitation(mocks.updateEvent.mock.calls[0]![1]).organizer).toBe(ORGANIZER)
    expect(posts()).toHaveLength(0)
  })

  it('never takes over an event organized elsewhere', () => {
    renderWithIntl(<EventDialog mode="edit" event={makeEvent({ unknownProperties: ['ORGANIZER:mailto:boss@example.com', 'ATTENDEE:mailto:x@example.com'] })} onClose={mocks.onClose} />)
    expect(screen.queryByText('Invite people')).toBeNull()
  })

  it('self-hosted: never asks the hosted service and offers only the email app', async () => {
    env.hosted = false
    mocks.updateEvent.mockResolvedValue('saved')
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
    mocks.updateEvent.mockResolvedValue('saved')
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
    mocks.updateEvent.mockResolvedValue('queued')
    renderWithIntl(<EventDialog mode="edit" event={makeEvent()} onClose={mocks.onClose} />)
    addGuest('guest@example.com')
    fireEvent.click(screen.getByRole('button', { name: 'Done' }))
    await waitFor(() => expect(mocks.onClose).toHaveBeenCalled())
    expect(screen.queryByTestId('invitation-send')).toBeNull()
    expect(mocks.warning).toHaveBeenCalledWith('Saved. Open the event again once it has synced to send invitations.')
    expect(posts()).toHaveLength(0)
  })

  it.each([
    ['failed', 'Event not saved. Please try again.'],
    ['conflict', 'Event not saved. Copy your changes, then close and reopen the event before editing again.'],
  ])('keeps the editor open and says so when the save %s, without the "once synced" message', async (outcome, message) => {
    fakeBilling(() => 'accepted')
    mocks.updateEvent.mockResolvedValue(outcome)
    const event = makeEvent()
    renderWithIntl(<EventDialog mode="edit" event={event} onClose={mocks.onClose} />)
    addGuest('guest@example.com')
    fireEvent.click(screen.getByRole('button', { name: 'Done' }))
    expect(await screen.findByRole('alert')).toHaveTextContent(message)
    expect(screen.getByText('guest@example.com')).toBeVisible()
    expect(mocks.updateEvent.mock.calls[0]![2]).toBe(event)
    expect(mocks.onClose).not.toHaveBeenCalled()
    expect(mocks.warning).not.toHaveBeenCalled()
    expect(screen.queryByTestId('invitation-send')).toBeNull()
  })

  it('sends no cancellation when the delete did not happen, and says so', async () => {
    fakeBilling(() => 'accepted')
    mocks.deleteEvent.mockResolvedValue('failed')
    const invited = makeEvent({ unknownProperties: withInvitation([], { organizer: ORGANIZER, guests: ['a@example.com'], sequence: 0, stamp: STAMP }) })
    renderWithIntl(<><EventDialog mode="edit" event={invited} onClose={mocks.onClose} /><InvitationFollowUpDialog /></>)
    fireEvent.click(screen.getByRole('button', { name: 'Delete event' }))
    fireEvent.click(within(screen.getByRole('dialog', { name: /Delete/ })).getByRole('button', { name: 'Delete event' }))
    await waitFor(() => expect(mocks.error).toHaveBeenCalledWith('Deletion could not be saved. Reopen the event to check its current version.'))
    expect(mocks.deleteEvent).toHaveBeenCalledWith('item-1', invited)
    expect(screen.queryByTestId('invitation-send')).toBeNull()
    expect(mocks.warning).not.toHaveBeenCalled()
  })

  it('previews the saved series on resend even with unsaved title and time edits', async () => {
    fakeBilling(() => 'accepted')
    const event = makeEvent({
      timezone: 'Europe/Berlin',
      recurrenceRule: 'FREQ=WEEKLY',
      unknownProperties: withInvitation([], { organizer: ORGANIZER, guests: ['a@example.com'], sequence: 1, stamp: STAMP }),
    })
    renderWithIntl(<EventDialog mode="edit" event={event} onClose={mocks.onClose} />)
    fireEvent.change(screen.getByLabelText('Event title'), { target: { value: 'Draft' } })
    fireEvent.change(screen.getByLabelText('Start time'), { target: { value: '08:00' } })
    fireEvent.click(screen.getByRole('button', { name: 'Send again' }))
    const panel = await screen.findByTestId('invitation-send')
    for (const text of ['Planning', ORGANIZER, 'Whole series', '10:00', '11:00', 'Europe/Berlin']) {
      expect(panel).toHaveTextContent(text)
    }
    expect(screen.getByRole('dialog')).not.toHaveTextContent(/Draft|08:00/)
    expect(mocks.updateEvent).not.toHaveBeenCalled()
  })

  it('shows the inclusive dates without a zone for an all-day invitation', async () => {
    fakeBilling(() => 'accepted')
    const event = makeEvent({
      allDay: true, timezone: 'Europe/Berlin',
      startDate: new Date(2027, 0, 12), endDate: new Date(2027, 0, 14),
      unknownProperties: withInvitation([], { organizer: ORGANIZER, guests: ['a@example.com'], sequence: 1, stamp: STAMP }),
    })
    renderWithIntl(<EventDialog mode="edit" event={event} onClose={mocks.onClose} />)
    fireEvent.click(screen.getByRole('button', { name: 'Send again' }))
    const panel = await screen.findByTestId('invitation-send')
    expect(panel).toHaveTextContent(/12.*13/)
    expect(panel).not.toHaveTextContent(/14|Berlin/)
  })

  it('shows each outcome and retries with the same request ID', async () => {
    let first = true
    fakeBilling((address) => address.startsWith('b') && first ? (first = false, 'unknown') : 'accepted')
    mocks.updateEvent.mockResolvedValue('saved')
    renderWithIntl(<EventDialog mode="edit" event={makeEvent()} onClose={mocks.onClose} />)
    addGuest('a@example.com')
    addGuest('b@example.com')
    fireEvent.click(screen.getByRole('button', { name: 'Done' }))
    const panel = await screen.findByTestId('invitation-send')
    fireEvent.click(within(panel).getByRole('button', { name: /Send invitation \(2\)/ }))
    expect(panel).toHaveTextContent('One date')
    expect(panel).not.toHaveTextContent('UTC')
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
    mocks.updateEvent.mockResolvedValue('saved')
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
    mocks.updateEvent.mockResolvedValue('saved')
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
    mocks.deleteEvent.mockResolvedValue('saved')
    const invited = makeEvent({ unknownProperties: withInvitation([], { organizer: ORGANIZER, guests: ['a@example.com'], sequence: 0, stamp: STAMP }) })
    renderWithIntl(<><EventDialog mode="edit" event={invited} onClose={mocks.onClose} /><InvitationFollowUpDialog /></>)
    await waitFor(() => expect(mocks.billing).toHaveBeenCalled())
    fireEvent.click(screen.getByRole('button', { name: 'Delete event' }))
    fireEvent.click(within(screen.getByRole('dialog', { name: /Delete/ })).getByRole('button', { name: 'Delete event' }))
    const panel = await screen.findByTestId('invitation-send')
    fireEvent.click(within(panel).getByRole('button', { name: /Send \(1\)/ }))
    await within(panel).findByText('Sent')
    expect(posts()[0]).toMatchObject({ method: 'CANCEL', event: { cancelScope: 'event', sequence: 1 } })
  })
})

describe('Premium ends while the send step is open', () => {
  it('blocks stale compose and failed-share downloads when access ends', async () => {
    env.hosted = false
    const download = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {})
    const share = vi.fn(async () => {
      localStorage.removeItem('silentsuite-experimental-event-invitations-v1')
      throw new Error('share failed')
    })
    vi.stubGlobal('navigator', { language: navigator.language, canShare: () => true, share })
    try {
      mocks.updateEvent.mockResolvedValue('saved')
      renderWithIntl(<EventDialog mode="edit" event={makeEvent()} onClose={mocks.onClose} />)
      addGuest('guest@example.com')
      fireEvent.click(screen.getByRole('button', { name: 'Done' }))
      const panel = await screen.findByTestId('invitation-send')
      fireEvent.click(within(panel).getByRole('button', { name: /Share/ }))
      await waitFor(() => expect(share).toHaveBeenCalledOnce())
      expect(download).not.toHaveBeenCalled()
      expect(fireEvent.click(within(panel).getByRole('link'))).toBe(false)
    } finally {
      vi.unstubAllGlobals()
      download.mockRestore()
    }
  })

  it('drops the controls and sends nothing more, also on a click that came first', async () => {
    fakeBilling(() => 'accepted')
    mocks.updateEvent.mockResolvedValue('saved')
    const view = renderWithIntl(<EventDialog mode="edit" event={makeEvent()} onClose={mocks.onClose} />)
    await waitFor(() => expect(mocks.billing).toHaveBeenCalledTimes(1))
    addGuest('guest@example.com')
    fireEvent.click(screen.getByRole('button', { name: 'Done' }))
    const panel = await screen.findByTestId('invitation-send')
    mocks.auth.hostedPlan = 'free'
    // Before the panel shows it: the click itself is refused.
    fireEvent.click(within(panel).getByRole('button', { name: /Send invitation \(1\)/ }))
    fireEvent.click(within(panel).getByRole('radio', { name: 'Use my email app' }))
    expect(posts()).toHaveLength(0)
    view.rerender(<EventDialog mode="edit" event={makeEvent()} onClose={mocks.onClose} />)
    const ended = await screen.findByTestId('invitation-send')
    expect(within(ended).getByText('Invitations can’t be sent right now.')).toBeVisible()
    expect(within(ended).queryByRole('radio')).toBeNull()
    expect(within(ended).queryByRole('button', { name: /Send|Download|Share/ })).toBeNull()
  })

  it('offers nothing while the plan is not known', async () => {
    mocks.auth.hostedPlan = null
    renderWithIntl(<EventDialog mode="edit" event={makeEvent()} onClose={mocks.onClose} />)
    await Promise.resolve()
    expect(screen.queryByText('Invite people')).toBeNull()
    expect(mocks.billing).not.toHaveBeenCalled()
  })
})

describe('an event without a time zone', () => {
  it('is not saved with guests until a zone is chosen, the shown one included', async () => {
    env.hosted = false
    mocks.updateEvent.mockResolvedValue('saved')
    renderWithIntl(<EventDialog mode="edit" event={makeEvent({ timezone: undefined, floating: true })} onClose={mocks.onClose} />)
    const zone = screen.getByRole('combobox', { name: 'Event timezone' })
    expect(zone).toHaveValue('UTC')
    addGuest('guest@example.com')
    expect(zone).toHaveValue('')
    fireEvent.click(screen.getByRole('button', { name: 'Done' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('Choose a time zone to invite people.')
    expect(mocks.updateEvent).not.toHaveBeenCalled()

    fireEvent.change(zone, { target: { value: 'UTC' } })
    fireEvent.click(screen.getByRole('button', { name: 'Done' }))
    await screen.findByTestId('invitation-send')
    const patch = mocks.updateEvent.mock.calls[0]![1]
    expect(patch).toMatchObject({ timezone: 'UTC', floating: undefined })
    expect('floating' in patch).toBe(true)
  })

  it('is saved as before without guests', async () => {
    mocks.updateEvent.mockResolvedValue('saved')
    renderWithIntl(<EventDialog mode="edit" event={makeEvent({ timezone: undefined, floating: true })} onClose={mocks.onClose} />)
    fireEvent.change(screen.getByDisplayValue('Planning'), { target: { value: 'Renamed' } })
    fireEvent.click(screen.getByRole('button', { name: 'Done' }))
    await waitFor(() => expect(mocks.updateEvent).toHaveBeenCalledWith('item-1', { title: 'Renamed' }))
  })
})

describe('recurring events', () => {
  it('cancels a series for more than ten guests in requests of at most ten', async () => {
    fakeBilling(() => 'accepted')
    mocks.deleteRecurringEvent.mockResolvedValue('saved')
    const guests = (prefix: string, count: number) => Array.from({ length: count }, (_, i) => `${prefix}${i}@example.com`)
    const series = makeEvent({
      recurrenceRule: 'FREQ=WEEKLY',
      unknownProperties: withInvitation([], { organizer: ORGANIZER, guests: guests('a', 9), sequence: 1, stamp: STAMP }),
    })
    const slot = new Date('2027-01-19T09:00:00Z')
    const own = {
      ...series, recurrenceRule: null, startDate: slot, endDate: new Date('2027-01-19T10:00:00Z'),
      unknownProperties: withInvitation([], { organizer: ORGANIZER, guests: guests('b', 3), sequence: 2, stamp: STAMP }),
    }
    renderWithIntl(<><EventDialog mode="edit" event={{ ...series, ...withOccurrenceOverride(series, slot, own) }} instanceDate={slot} onClose={mocks.onClose} /><InvitationFollowUpDialog /></>)
    await waitFor(() => expect(mocks.billing).toHaveBeenCalled())
    fireEvent.click(screen.getByRole('button', { name: 'Delete event' }))
    fireEvent.click(within(await screen.findByRole('dialog', { name: /Delete recurring event/ })).getByRole('button', { name: /All events/ }))
    const panel = await screen.findByTestId('invitation-send')
    fireEvent.click(within(panel).getByRole('button', { name: /Send \(12\)/ }))
    await waitFor(() => expect(within(panel).getAllByText('Sent')).toHaveLength(12))
    expect(posts().map((body) => body.recipients.length)).toEqual([10, 2])
    expect(new Set(posts().flatMap((body) => body.recipients.map((r: { email: string }) => r.email))).size).toBe(12)
  })

  it('offers no invitation for a series with more changed dates than one can carry', async () => {
    env.hosted = false
    mocks.updateRecurringEvent.mockResolvedValue('saved')
    let series: CalendarEvent = makeEvent({
      recurrenceRule: 'FREQ=DAILY',
      unknownProperties: withInvitation([], { organizer: ORGANIZER, guests: ['a@example.com'], sequence: 1, stamp: STAMP }),
    })
    for (let day = 1; day <= 51; day++) {
      const at = new Date(series.startDate.getTime() + day * 24 * 60 * 60 * 1000)
      series = { ...series, ...withOccurrenceOverride(series, at, { ...series, title: `Day ${day}`, recurrenceRule: null, startDate: at, endDate: new Date(at.getTime() + 3600_000), overrides: undefined }) }
    }
    renderWithIntl(<EventDialog mode="edit" event={series} instanceDate={series.startDate} onClose={mocks.onClose} />)
    fireEvent.change(screen.getByDisplayValue('Planning'), { target: { value: 'Renamed' } })
    fireEvent.click(screen.getByRole('button', { name: 'Done' }))
    fireEvent.click(within(await screen.findByRole('dialog', { name: 'Edit recurring event' })).getByRole('button', { name: /All events/ }))
    const panel = await screen.findByTestId('invitation-send')
    expect(within(panel).getByText('Invitations can’t be sent right now.')).toBeVisible()
    expect(within(panel).queryByRole('button', { name: /Download|Share/ })).toBeNull()
  })

  it.each([['queued', 'Saved. Open the event again once it has synced to send invitations.'], ['conflict', null]])('one date of a series: %s', async (outcome, warning) => {
    fakeBilling(() => 'accepted')
    mocks.updateRecurringEvent.mockResolvedValue(outcome)
    const { series, slot } = seriesWithChangedDate()
    renderWithIntl(<EventDialog mode="edit" event={series} instanceDate={slot} onClose={mocks.onClose} />)
    addGuest('d@example.com')
    fireEvent.click(screen.getByRole('button', { name: 'Done' }))
    fireEvent.click(within(await screen.findByRole('dialog', { name: 'Edit recurring event' })).getByRole('button', { name: /This event/ }))
    if (warning) await waitFor(() => expect(mocks.warning).toHaveBeenCalledWith(warning))
    else expect(await screen.findByRole('alert')).toHaveTextContent('close and reopen the event')
    expect(mocks.onClose).toHaveBeenCalledTimes(warning ? 1 : 0)
    expect(screen.queryByTestId('invitation-send')).toBeNull()
  })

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

  it('"All events" from a date with its own guests changes the series list, not replaces it', async () => {
    fakeBilling(() => 'accepted')
    mocks.updateRecurringEvent.mockResolvedValue('saved')
    const { series, slot } = seriesWithChangedDate()
    renderWithIntl(<EventDialog mode="edit" event={series} instanceDate={slot} onClose={mocks.onClose} />)
    expect(screen.getByText('c@example.com')).toBeVisible()
    addGuest('d@example.com')
    fireEvent.click(screen.getByRole('button', { name: 'Done' }))
    fireEvent.click(within(await screen.findByRole('dialog', { name: 'Edit recurring event' })).getByRole('button', { name: /All events/ }))
    await waitFor(() => expect(mocks.updateRecurringEvent).toHaveBeenCalled())
    const [, patch, scope] = mocks.updateRecurringEvent.mock.calls[0]!
    expect(scope).toBe('all')
    // b stays, c (a guest of that date only) is not invited to the series, d is added.
    expect(readInvitation(patch).guests).toEqual(['a@example.com', 'b@example.com', 'd@example.com'])
    // Built on the highest SEQUENCE of the series and its changed date (4); adding a guest keeps it.
    expect(readInvitation(patch).sequence).toBe(4)
  })

  it('cancels a series at a SEQUENCE above every changed date', async () => {
    fakeBilling(() => 'accepted')
    mocks.deleteRecurringEvent.mockResolvedValue('saved')
    const { series, slot } = seriesWithChangedDate()
    renderWithIntl(<><EventDialog mode="edit" event={series} instanceDate={slot} onClose={mocks.onClose} /><InvitationFollowUpDialog /></>)
    await waitFor(() => expect(mocks.billing).toHaveBeenCalled())
    fireEvent.click(screen.getByRole('button', { name: 'Delete event' }))
    fireEvent.click(within(await screen.findByRole('dialog', { name: /Delete recurring event/ })).getByRole('button', { name: /All events/ }))
    const panel = await screen.findByTestId('invitation-send')
    expect(panel).toHaveTextContent('Whole series')
    expect(panel).toHaveTextContent(series.title)
    expect(panel).toHaveTextContent(ORGANIZER)
    fireEvent.click(within(panel).getByRole('button', { name: /Send \(3\)/ }))
    await waitFor(() => expect(within(panel).getAllByText('Sent')).toHaveLength(3))
    expect(posts().every((body) => body.method === 'CANCEL' && body.event.sequence === 5)).toBe(true)
  })

  it('shows "can\u2019t be sent" in the Android app when the hosted service cannot carry the event', async () => {
    env.android = true
    fakeBilling(() => 'accepted')
    mocks.updateRecurringEvent.mockResolvedValue('saved')
    renderWithIntl(<EventDialog mode="edit" event={makeEvent({ recurrenceRule: 'FREQ=MONTHLY;BYDAY=MO,TU;BYSETPOS=1' })} instanceDate={new Date('2027-01-12T09:00:00Z')} onClose={mocks.onClose} />)
    await waitFor(() => expect(mocks.billing).toHaveBeenCalled())
    addGuest('guest@example.com')
    fireEvent.click(screen.getByRole('button', { name: 'Done' }))
    fireEvent.click(within(await screen.findByRole('dialog', { name: 'Edit recurring event' })).getByRole('button', { name: /All events/ }))
    const panel = await screen.findByTestId('invitation-send')
    expect(within(panel).getByText('Invitations can’t be sent right now.')).toBeVisible()
    expect(within(panel).queryByRole('button', { name: /Download|Share|Send/ })).toBeNull()
    expect(within(panel).queryByRole('link')).toBeNull()
  })

  it('"All events" from a date every guest was removed from still updates and tells the series', async () => {
    fakeBilling(() => 'accepted')
    mocks.updateRecurringEvent.mockResolvedValue('saved')
    const series = makeEvent({
      recurrenceRule: 'FREQ=WEEKLY',
      unknownProperties: withInvitation([], { organizer: ORGANIZER, guests: ['a@example.com', 'b@example.com'], sequence: 1, stamp: STAMP }),
    })
    const slot = new Date('2027-01-19T09:00:00Z')
    const emptied = {
      ...series, recurrenceRule: null, startDate: slot, endDate: new Date('2027-01-19T10:00:00Z'),
      unknownProperties: withInvitation([], { organizer: ORGANIZER, guests: [], sequence: 2, stamp: STAMP, keepEmpty: true }),
    }
    const event = { ...series, ...withOccurrenceOverride(series, slot, emptied) }
    renderWithIntl(<EventDialog mode="edit" event={event} instanceDate={slot} onClose={mocks.onClose} />)
    await waitFor(() => expect(mocks.billing).toHaveBeenCalled())
    expect(screen.queryByText('a@example.com')).toBeNull()
    fireEvent.change(screen.getByDisplayValue('Planning'), { target: { value: 'Planning moved' } })
    fireEvent.click(screen.getByRole('button', { name: 'Done' }))
    fireEvent.click(within(await screen.findByRole('dialog', { name: 'Edit recurring event' })).getByRole('button', { name: /All events/ }))
    const panel = await screen.findByTestId('invitation-send')
    const [, patch, scope] = mocks.updateRecurringEvent.mock.calls[0]!
    expect(scope).toBe('all')
    expect(readInvitation(patch)).toMatchObject({ guests: ['a@example.com', 'b@example.com'], sequence: 3 })
    fireEvent.click(within(panel).getByRole('button', { name: /Send invitation \(2\)/ }))
    await waitFor(() => expect(within(panel).getAllByText('Sent')).toHaveLength(2))
    const [body] = posts()
    expect(body).toMatchObject({ method: 'REQUEST', event: { sequence: 3, summary: 'Planning moved' } })
    // The emptied date stays out of the series' invitation.
    expect(JSON.stringify(body.event.exdates)).toContain('2027-01-19')
  })

  it('"This event" keeps the date\'s own retained lines, not the series\'', async () => {
    fakeBilling(() => 'accepted')
    mocks.updateRecurringEvent.mockResolvedValue('saved')
    const series = makeEvent({
      recurrenceRule: 'FREQ=WEEKLY',
      unknownProperties: ['X-SERIES-ONLY:1', ...withInvitation([], { organizer: ORGANIZER, guests: ['a@example.com'], sequence: 1, stamp: STAMP })],
    })
    const slot = new Date('2027-01-19T09:00:00Z')
    const own = {
      ...series, recurrenceRule: null, startDate: slot, endDate: new Date('2027-01-19T10:00:00Z'),
      unknownProperties: ['X-DATE-ONLY:1', ...withInvitation([], { organizer: ORGANIZER, guests: ['a@example.com'], sequence: 1, stamp: STAMP })],
    }
    const event = { ...series, ...withOccurrenceOverride(series, slot, own) }
    renderWithIntl(<EventDialog mode="edit" event={event} instanceDate={slot} onClose={mocks.onClose} />)
    fireEvent.change(screen.getByDisplayValue('Planning'), { target: { value: 'Planning moved' } })
    fireEvent.click(screen.getByRole('button', { name: 'Done' }))
    fireEvent.click(within(await screen.findByRole('dialog', { name: 'Edit recurring event' })).getByRole('button', { name: /This event/ }))
    await waitFor(() => expect(mocks.updateRecurringEvent).toHaveBeenCalled())
    const [, patch, scope] = mocks.updateRecurringEvent.mock.calls[0]!
    expect(scope).toBe('this')
    expect(patch.unknownProperties).toContain('X-DATE-ONLY:1')
    expect(patch.unknownProperties).not.toContain('X-SERIES-ONLY:1')
    expect(readInvitation(patch).guests).toEqual(['a@example.com'])
  })

  for (const switchOn of [true, false]) {
    describe(`one date's own reminders (switch ${switchOn ? 'on' : 'off'})`, () => {
      const reminder = { action: 'DISPLAY', trigger: '-PT15M', description: 'Planning' }
      function seriesWithDateAlarms(seriesAlarms: CalendarEvent['alarms'], dateAlarms: CalendarEvent['alarms']) {
        const series = makeEvent({
          recurrenceRule: 'FREQ=WEEKLY', alarms: seriesAlarms,
          unknownProperties: withInvitation([], { organizer: ORGANIZER, guests: ['a@example.com'], sequence: 1, stamp: STAMP }),
        })
        const slot = new Date('2027-01-19T09:00:00Z')
        const own = { ...series, recurrenceRule: null, startDate: slot, endDate: new Date('2027-01-19T10:00:00Z'), alarms: dateAlarms }
        return { event: { ...series, ...withOccurrenceOverride(series, slot, own) }, slot }
      }

      beforeEach(() => {
        if (!switchOn) localStorage.clear()
        fakeBilling(() => 'accepted')
        mocks.updateRecurringEvent.mockResolvedValue('saved')
      })

      it('opens with that date\'s reminder and removes it there', async () => {
        const { event, slot } = seriesWithDateAlarms([], [reminder])
        renderWithIntl(<EventDialog mode="edit" event={event} instanceDate={slot} onClose={mocks.onClose} />)
        expect(screen.getByRole('combobox', { name: 'Reminder 1' })).toHaveValue('15')
        fireEvent.click(screen.getByRole('button', { name: 'Remove reminder' }))
        fireEvent.click(screen.getByRole('button', { name: 'Done' }))
        fireEvent.click(within(await screen.findByRole('dialog', { name: 'Edit recurring event' })).getByRole('button', { name: /This event/ }))
        await waitFor(() => expect(mocks.updateRecurringEvent).toHaveBeenCalled())
        const [, patch, scope] = mocks.updateRecurringEvent.mock.calls[0]!
        expect(scope).toBe('this')
        expect(patch.alarms).toEqual([])
      })

      it('opens a date without reminders as having none, not the series\'', () => {
        const { event, slot } = seriesWithDateAlarms([reminder], [])
        renderWithIntl(<EventDialog mode="edit" event={event} instanceDate={slot} onClose={mocks.onClose} />)
        expect(screen.getByText('No reminders')).toBeVisible()
        expect(screen.queryByRole('combobox', { name: 'Reminder 1' })).toBeNull()
      })
    })
  }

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

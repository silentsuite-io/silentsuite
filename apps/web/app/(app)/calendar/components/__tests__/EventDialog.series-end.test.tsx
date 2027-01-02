import { fireEvent, screen, waitFor, within } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { CalendarEvent } from '@silentsuite/core'
import type { useEtebaseStore } from '@/app/stores/use-etebase-store'
import { useCalendarStore, type StoredCalendarEvent } from '@/app/stores/use-calendar-store'
import { renderWithIntl } from '@/src/__tests__/render-with-intl'
import { expandEventsForRange } from '../../lib/calendar-grid-events'
import { EventDialog } from '../EventDialog'

// The real dialog on the real calendar store: what the picker sends is what the store saves.

// A failed write restores the previous series. Acknowledge both the cut and later edits.
vi.mock('@/app/stores/use-etebase-store', () => {
  type Store = ReturnType<typeof useEtebaseStore.getState>
  const state = {
    account: {}, accountFingerprint: 'series-test', itemCache: new Map([['series', {}]]), itemCollectionMap: new Map(),
    updateItem: async (...args: Parameters<Store['updateItem']>) => {
      args[3]?.onSaved?.('updated')
      return 'remote'
    },
    saveScopedCalendarEdit: async (request: Parameters<Store['saveScopedCalendarEdit']>[0]) => ({
      kind: 'saved',
      master: { uid: request.masterUid, content: request.masterContent, collectionUid: request.sourceCalendarUid, revision: 'cut' },
      copy: { uid: request.intent, content: request.copyContent, collectionUid: request.targetCalendarUid, revision: 'future' },
      moveUnconfirmed: false,
    }),
  }
  return { useEtebaseStore: Object.assign(<T,>(selector: (s: typeof state) => T) => selector(state), { getState: () => state }) }
})

vi.mock('@/app/stores/use-auth-store', () => {
  const state = { canWrite: () => true }
  return { useAuthStore: Object.assign(<T,>(selector: (s: typeof state) => T): T => selector(state), { getState: () => state }) }
})

vi.mock('@/app/stores/use-calendar-list-store', () => {
  const state = { calendars: [{ id: 'cal-a', name: 'Work', color: '#10b981', visible: true, accessLevel: 2 }], defaultCalendarId: 'cal-a' }
  return { useCalendarListStore: Object.assign(<T,>(selector: (s: typeof state) => T): T => selector(state), { getState: () => state }) }
})

vi.mock('@/app/stores/use-preferences-store', () => {
  const state = { defaultReminder: 'none', timeFormat: '24h', defaultTimezone: 'Europe/Berlin', dateFormat: 'YYYY-MM-DD' }
  return { usePreferencesStore: Object.assign(<T,>(selector: (s: typeof state) => T): T => selector(state), { getState: () => state }) }
})

vi.mock('@/app/providers/notification-provider', () => ({
  useNotifications: () => ({ permission: 'granted', requestPermission: vi.fn() }),
}))

vi.mock('@/app/lib/use-focus-trap', () => ({ useFocusTrap: vi.fn() }))

const at11 = (day: number) => new Date(Date.UTC(2026, 5, day, 9))
const local = (day: number) => new Date(2026, 5, day)

function series(over: Partial<CalendarEvent> = {}): StoredCalendarEvent {
  return {
    revision: 'original', id: 'series', uid: 'series', title: 'Standup', description: '', location: '',
    startDate: at11(1), endDate: new Date(+at11(1) + 3_600_000), allDay: false, timezone: 'Europe/Berlin',
    recurrenceRule: 'FREQ=DAILY;COUNT=10', exceptions: [], alarms: [], calendarId: 'cal-a',
    created: at11(1), updated: at11(1), ...over,
  }
}
const allDaySeries = () => series({ allDay: true, timezone: undefined, startDate: local(1), endDate: local(2) })

const events = () => useCalendarStore.getState().events

/** The June days on which each saved series shows, in its own zone. */
const days = () => events().map((event) => expandEventsForRange([event], { start: new Date(2026, 4, 1), end: new Date(2026, 7, 1) })
  .map(({ startDate }) => Number(event.allDay
    ? startDate.getDate()
    : new Intl.DateTimeFormat('en', { day: 'numeric', timeZone: event.timezone }).format(startDate)))
  .sort((a, b) => a - b))

/** Open the first saved series on `instance`, make `change`, and confirm it for `scope`. */
async function inDialog(instance: Date, change: () => void, scope: RegExp, button: string | RegExp = 'Done') {
  const before = events()
  const onClose = vi.fn()
  const view = renderWithIntl(<EventDialog mode="edit" event={before[0]!} instanceDate={instance} onClose={onClose} />)
  change()
  fireEvent.click(screen.getByRole('button', { name: button }))
  const dialog = await screen.findByRole('dialog', { name: /(Edit|Delete) recurring event/ })
  fireEvent.click(within(dialog).getByRole('button', { name: scope }))
  await waitFor(() => expect(onClose).toHaveBeenCalled())
  expect(events()).not.toBe(before)
  view.unmount()
}

const retitle = () => fireEvent.change(screen.getByLabelText('Event title'), { target: { value: 'Later' } })
const zone = (name: string) => () => fireEvent.change(screen.getByLabelText('Event timezone'), { target: { value: name } })
const toggleAllDay = () => fireEvent.click(screen.getByLabelText('All day'))
const startOn = (date: string) => () => {
  const input = screen.getByLabelText('Start date')
  fireEvent.change(input, { target: { value: date } })
  fireEvent.blur(input)
}
const endOn = (date: string) => () => {
  fireEvent.click(screen.getByRole('button', { name: 'Custom' }))
  fireEvent.click(screen.getAllByRole('radio')[2]!)
  fireEvent.change(document.querySelector('input[type="date"]')!, { target: { value: date } })
}

const cuts = {
  edit: { cut: (slot: Date) => inDialog(slot, retitle, /This and all future/), rest: [[6, 7, 8, 9, 10]] },
  delete: { cut: (slot: Date) => inDialog(slot, () => {}, /This and all future/, /Delete event/), rest: [] },
}

const changes = [
  ['a zone further west', zone('America/New_York')],
  ['a zone further east', zone('Asia/Tokyo')],
  ['a zone close by', zone('Europe/London')],
  ['all day', toggleAllDay],
] as const

describe.each(['edit', 'delete'] as const)('a series cut on 6 June by "this and all future", %s', (action) => {
  const { cut, rest } = cuts[action]
  beforeEach(() => useCalendarStore.setState({ events: [series()] }))

  it.each(changes)('all events to %s: the cut date stays out', async (_name, change) => {
    await cut(at11(6))
    expect(days()).toEqual([[1, 2, 3, 4, 5], ...rest])
    await inDialog(events()[0]!.startDate, change, /All events/)
    expect(days()).toEqual([[1, 2, 3, 4, 5], ...rest])
  })

  it.each(changes)('a later cut to %s: the first cut date stays out', async (_name, change) => {
    await cut(at11(6))
    await inDialog(at11(4), change, /This and all future/)
    expect(days()).toEqual([[1, 2, 3], ...rest, [4, 5]])
  })

  it('an all-day series that gets a time', async () => {
    useCalendarStore.setState({ events: [allDaySeries()] })
    await cut(local(6))
    await inDialog(local(1), toggleAllDay, /All events/)
    expect(events()[0]!.allDay).toBe(false)
    expect(days()).toEqual([[1, 2, 3, 4, 5], ...rest])
  })

  it.each(changes)('to %s and a day later: every date moves along', async (_name, change) => {
    await cut(at11(6))
    await inDialog(at11(1), () => { change(); startOn('2026-06-02')() }, /All events/)
    expect(days()).toEqual([[2, 3, 4, 5, 6], ...rest])
  })

  it.each(changes)('a last day picked together with %s is included', async (_name, change) => {
    await cut(at11(6))
    await inDialog(at11(1), () => { endOn('2026-06-07')(); change() }, /All events/)
    expect(days()).toEqual([[1, 2, 3, 4, 5, 6, 7], ...rest])
  })

  it('picking the cut date itself as the last day includes it', async () => {
    await cut(at11(6))
    await inDialog(at11(1), endOn('2026-06-06'), /All events/)
    expect(days()).toEqual([[1, 2, 3, 4, 5, 6], ...rest])
  })
})

describe('a series cut on a date whose time the clock change skips', () => {
  // 02:30 does not exist on 29 March 2026 in Berlin; that date shows at 03:30.
  const at = (date: string) => new Date(`2026-03-${date}Z`)
  it.each([
    ['another zone', zone('Asia/Tokyo')],
    ['an earlier time', () => {
      const input = screen.getByLabelText('Start time')
      fireEvent.change(input, { target: { value: '01:30' } })
      fireEvent.blur(input)
    }],
  ])('%s: the cut date stays out', async (_name, change) => {
    useCalendarStore.setState({ events: [series({ startDate: at('26T01:30'), endDate: at('26T02:30') })] })
    await inDialog(at('29T01:30'), () => {}, /This and all future/, /Delete event/)
    await inDialog(at('26T01:30'), change, /All events/)
    expect(expandEventsForRange(events(), { start: at('01T00:00'), end: at('31T23:00') })).toHaveLength(3)
  })
})

it('an all-day series opened on a date with its own time keeps its end when that date gets a zone', async () => {
  const master = series({
    allDay: true, timezone: undefined, startDate: local(1), endDate: local(2), recurrenceRule: 'FREQ=DAILY;UNTIL=20260605',
    overrides: [['BEGIN:VEVENT', 'UID:series', 'RECURRENCE-ID;VALUE=DATE:20260603', 'DTSTART;TZID=Europe/Berlin:20260603T110000', 'DTEND;TZID=Europe/Berlin:20260603T120000', 'SUMMARY:Moved', 'END:VEVENT']],
    overridesForm: 'date',
  })
  useCalendarStore.setState({ events: [master] })
  await inDialog(local(3), () => { zone('America/New_York')(); retitle() }, /All events/)
  expect(events()[0]).toMatchObject({ title: 'Later', recurrenceRule: 'FREQ=DAILY;UNTIL=20260605' })
})

describe('an event with extra dates and no repeat rule', () => {
  beforeEach(() => useCalendarStore.setState({
    events: [series({ recurrenceRule: null, unknownProperties: ['RDATE;TZID=Europe/Berlin:20260603T110000,20260608T110000'] })],
  }))

  it('moves the clicked date only', async () => {
    await inDialog(at11(3), startOn('2026-06-05'), /This event/)
    expect(days()).toEqual([[1, 8], [5]])
  })

  it('moves every date by the same days', async () => {
    await inDialog(at11(3), startOn('2026-06-05'), /All events/)
    expect(days()).toEqual([[3, 5, 10]])
  })

  it('offers no split, which needs a repeat rule', async () => {
    renderWithIntl(<EventDialog mode="edit" event={events()[0]!} instanceDate={at11(3)} onClose={() => {}} />)
    fireEvent.click(screen.getByRole('button', { name: /Delete event/ }))
    const dialog = await screen.findByRole('dialog', { name: /Delete recurring event/ })
    expect(within(dialog).queryByRole('button', { name: /This and all future/ })).toBeNull()
  })
})

it('offers no split at an extra date of a series', async () => {
  useCalendarStore.setState({ events: [series({ unknownProperties: ['RDATE;TZID=Europe/Berlin:20260603T150000'] })] })
  const extra = new Date(at11(3).getTime() + 4 * 3_600_000)
  renderWithIntl(<EventDialog mode="edit" event={events()[0]!} instanceDate={extra} onClose={() => {}} />)
  fireEvent.click(screen.getByRole('button', { name: /Delete event/ }))
  const dialog = await screen.findByRole('dialog', { name: /Delete recurring event/ })
  expect(within(dialog).queryByRole('button', { name: /This and all future/ })).toBeNull()
})

it('a move of an extra date for all events leaves the dates of the repeat rule where they are', async () => {
  useCalendarStore.setState({ events: [series({ recurrenceRule: 'FREQ=WEEKLY;BYDAY=MO;COUNT=2', unknownProperties: ['RDATE;TZID=Europe/Berlin:20260603T110000'] })] })
  await inDialog(at11(3), () => { startOn('2026-06-05')(); retitle() }, /All events/)
  expect(events()[0]!.title).toBe('Later')
  expect(days()).toEqual([[1, 3, 8]])
})

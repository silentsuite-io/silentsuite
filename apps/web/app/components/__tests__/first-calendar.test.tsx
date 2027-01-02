import { act, fireEvent, screen } from '@testing-library/react'
import { beforeEach, expect, it, vi } from 'vitest'
import { renderWithIntl } from '@/src/__tests__/render-with-intl'
import { useCalendarStore, type StoredCalendarEvent } from '@/app/stores/use-calendar-store'
import { useCalendarListStore } from '@/app/stores/use-calendar-list-store'
import { useEtebaseStore } from '@/app/stores/use-etebase-store'
import FirstCalendar from '../first-calendar'

vi.mock('../import/CalendarImport', () => ({ default: () => null, guideDestination: () => 'mine' }))
const calendar = { id: 'mine', name: 'Personal Calendar', color: '#10b981', visible: true, accessLevel: 1, birthdayMarker: 'none' } as const
const update = vi.fn().mockResolvedValue(true)
function event(id: string, calendarId: string) {
  return { id, calendarId, title: id } as StoredCalendarEvent
}
beforeEach(() => {
  vi.clearAllMocks()
  useCalendarListStore.setState({ calendars: [calendar, { ...calendar, id: 'shared', accessLevel: 2 },
    { ...calendar, id: 'birthdays', birthdayMarker: 'active' }] })
  useCalendarStore.setState({ events: [] })
  useEtebaseStore.setState(s => ({ domainLoadState: { ...s.domainLoadState, calendar: 'loaded' },
    itemCollectionMap: new Map(), updateCollectionMeta: update, createCollection: vi.fn().mockResolvedValue(null) }))
})

it('only acknowledges a new synced item in an owned ordinary calendar', () => {
  useEtebaseStore.setState({ itemCollectionMap: new Map([['old', 'mine']]) })
  renderWithIntl(<FirstCalendar close={vi.fn()} />)
  fireEvent.click(screen.getByText('On your Android phone'))
  expect(screen.getByText('Google Play')).toHaveAttribute('href', 'https://play.google.com/store/apps/details?id=io.silentsuite.android')
  expect(screen.getByText('F-Droid')).toHaveAttribute('href', 'https://f-droid.org/packages/io.silentsuite.android')
  act(() => {
    useEtebaseStore.setState({ itemCollectionMap: new Map([['old', 'mine'], ['a', 'shared'], ['b', 'birthdays']]) })
    useCalendarStore.setState({ events: [event('old', 'mine'), event('a', 'shared'), event('b', 'birthdays'), event('draft', 'mine')] })
  })
  expect(screen.getByRole('status')).toHaveTextContent('Waiting')
  act(() => {
    useEtebaseStore.setState({ itemCollectionMap: new Map([['Dinner', 'mine']]) })
    useCalendarStore.setState({ events: [event('Dinner', 'mine')] })
  })
  expect(screen.getByRole('status')).toHaveTextContent('Dinner')
})

it('names the unused Free calendar instead of requesting a second slot', async () => {
  renderWithIntl(<FirstCalendar close={vi.fn()} />)
  fireEvent.click(screen.getByText('On this computer'))
  fireEvent.click(screen.getByText('Start a new calendar'))
  fireEvent.change(screen.getByRole('textbox'), { target: { value: 'Family' } })
  fireEvent.click(screen.getByRole('button', { name: 'Create' }))
  expect(await screen.findByText('Add an event')).toBeVisible()
  expect(update).toHaveBeenCalledWith('calendar', 'mine', { name: 'Family', color: '#10b981' })
})

it('targets the selected calendar without persisting it as the default on cancel', async () => {
  useCalendarListStore.setState({ defaultCalendarId: 'original' })
  renderWithIntl(<FirstCalendar initialId="mine" close={vi.fn()} />)
  fireEvent.click(screen.getByText('Add an event'))
  expect(useCalendarListStore.getState().defaultCalendarId).toBe('original')
  expect(await screen.findByText('Editor for mine')).toBeVisible()
})

vi.mock('@/app/(app)/calendar/components/EventDialog', () => ({
  EventDialog: ({ initialCalendarId }: { initialCalendarId: string }) => <p>Editor for {initialCalendarId}</p>,
}))

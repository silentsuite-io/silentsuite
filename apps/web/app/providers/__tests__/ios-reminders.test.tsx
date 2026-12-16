import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { deserializeCalendarEvent, deserializeTask } from '@silentsuite/core'
import { bumpAccountEpoch } from '@/app/lib/account-epoch'
import { clearScheduledAlarms } from '@/app/lib/notification-alarms'
import { remindersOwner } from '@/app/lib/ios-reminders'
import { IOSReminders, IOSRemindersSetting } from '../ios-reminders'

const account = { accountFingerprint: 'owner', domainLoadState: { tasks: 'loaded', calendar: 'loaded' } }
const alarm = ['BEGIN:VALARM', 'ACTION:DISPLAY', 'TRIGGER:-PT15M', 'END:VALARM']
const event = deserializeCalendarEvent([
  'BEGIN:VEVENT', 'UID:E', 'SUMMARY:Private event', 'DTSTART:20260307T120000Z', 'DTEND:20260307T130000Z',
  ...alarm, 'END:VEVENT',
].join('\r\n'))
const task = deserializeTask([
  'BEGIN:VTODO', 'UID:T', 'SUMMARY:Private task', 'DTSTART:20260307T100000Z', ...alarm, 'END:VTODO',
].join('\r\n'))
const data = { events: [event], tasks: [task] }

vi.mock('@/app/lib/ios-store', () => ({ isIOSStore: true }))
vi.mock('next-intl', () => ({ useTranslations: () => (key: string) => key }))
vi.mock('@/app/stores/use-etebase-store', () => ({
  useEtebaseStore: Object.assign((select: (s: typeof account) => unknown) => select(account), { getState: () => account }),
}))
vi.mock('@/app/stores/use-calendar-store', () => ({ useCalendarStore: (select: (s: typeof data) => unknown) => select(data) }))
vi.mock('@/app/stores/use-task-store', () => ({ useTaskStore: (select: (s: typeof data) => unknown) => select(data) }))

const postMessage = vi.fn()
const view = () => <><IOSReminders /><IOSRemindersSetting /></>
beforeEach(() => {
  vi.spyOn(Date, 'now').mockReturnValue(Date.parse('2026-03-07T08:00:00Z'))
  account.accountFingerprint = 'owner'
  data.tasks = [task]
  data.events = [event]
  postMessage.mockReset().mockResolvedValue(true)
  vi.stubGlobal('webkit', { messageHandlers: { reminders: { postMessage } } })
})

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  localStorage.clear()
})

it('opts in explicitly and sends only titles and times, updates when a task completes, then clears on switching accounts', async () => {
  localStorage.setItem('silentsuite-ios-reminders', 'owner') // Earlier consent covered generic alerts only.
  const { rerender } = render(view())
  expect(screen.getByRole('switch')).not.toBeChecked()
  expect(postMessage.mock.calls).toEqual([['clear']])
  fireEvent.click(screen.getByRole('switch'))
  const taskTime = Date.parse('2026-03-07T09:45:00Z')
  const eventTime = Date.parse('2026-03-07T11:45:00Z')
  await waitFor(() => expect(postMessage.mock.calls).toEqual([['clear'], ['enable'], [[
    { time: taskTime, title: 'Private task' }, { time: eventTime, title: 'Private event' },
  ]]]))
  data.tasks = [{ ...task, completed: true }]
  rerender(view())
  expect(postMessage).toHaveBeenLastCalledWith([{ time: eventTime, title: 'Private event' }])
  account.accountFingerprint = 'another'
  rerender(view())
  expect(postMessage).toHaveBeenLastCalledWith('clear')
  expect(remindersOwner()).toBeNull()
})

it('explains denied permission and keeps scheduling off', async () => {
  render(view())
  postMessage.mockResolvedValueOnce(false)
  fireEvent.click(screen.getByRole('switch'))
  expect(await screen.findByRole('alert')).toHaveTextContent('iosRemindersPermission')
  expect(remindersOwner()).toBeNull()
})

it('rejects a permission response that arrives after sign-out', async () => {
  render(view())
  let grant!: (ok: boolean) => void
  postMessage.mockImplementationOnce(() => new Promise(resolve => { grant = resolve }))
  fireEvent.click(screen.getByRole('switch'))
  bumpAccountEpoch()
  await act(async () => { await clearScheduledAlarms(); grant(true) })
  expect(postMessage).toHaveBeenLastCalledWith('clear')
  expect(remindersOwner()).toBeNull()
})

it('keeps the earliest 64 reminders and clears them when switched off', async () => {
  const start = Date.parse('2026-03-07T10:00:00Z')
  data.events = Array.from({ length: 70 }, (_, index) => ({
    ...event, id: String(index),
    startDate: new Date(start + (70 - index) * 60000),
    endDate: new Date(start + (71 - index) * 60000),
  }))
  data.events.push({ ...data.events[69], id: 'same-time', title: 'Second event' })
  render(view())
  fireEvent.click(screen.getByRole('switch'))
  const expected = Array.from({ length: 63 }, (_, i) => ({
    time: start + (i - 15) * 60000, title: i ? 'Private event' : 'Private task',
  }))
  expected.splice(2, 0, { time: start - 14 * 60000, title: 'Second event' })
  await waitFor(() => expect(postMessage).toHaveBeenLastCalledWith(expected))
  fireEvent.click(screen.getByRole('switch'))
  await waitFor(() => expect(screen.getByRole('switch')).not.toBeChecked())
  expect(postMessage).toHaveBeenLastCalledWith('clear')
  expect(remindersOwner()).toBeNull()
})

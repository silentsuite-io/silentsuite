import { act, waitFor } from '@testing-library/react'
import { renderWithIntl as render } from '@/src/__tests__/render-with-intl'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { webcrypto } from 'node:crypto'
import { fromVEvent, deserializeTask } from '@silentsuite/core'
import type { AndroidSettingsCommand } from '@/app/lib/android-settings-channel'
import { androidReminderRows, publishReminders } from '@/app/lib/android-reminders'
import { getAccountEpoch } from '@/app/lib/account-epoch'
import { useCalendarStore } from '@/app/stores/use-calendar-store'
import { useTaskStore } from '@/app/stores/use-task-store'
import { hydratedReminderRows, useDomainSnapshotStore } from '@/app/stores/use-domain-snapshot-store'
import { digest, reminderItemKey } from '@/app/lib/android-reminders'
import { useReminderTarget } from '@/app/lib/android-reminder-target'
import { useToastStore } from '@/app/stores/use-toast-store'
import { AndroidReminderProvider } from '../android-reminder-provider'

const bridge = vi.hoisted(() => ({ request: vi.fn(), close: vi.fn() }))
vi.mock('@/app/lib/android-settings-channel', () => ({ connectAndroidSettings: () => bridge }))
vi.mock('@/app/lib/android-bundle', () => ({
  androidBoundAccount: () => 'example', checkAndroidSession: () => 'allowed', allowsAndroidQueueReplay: () => true,
}))
vi.mock('@/app/stores/use-auth-store', () => ({ useAuthStore: { getState: () => ({ isAuthenticated: true }) } }))
vi.mock('@/app/stores/use-etebase-store', () => ({ useEtebaseStore: {
  getState: () => ({ account: {}, accountFingerprint: 'profile', domainLoadState: { tasks: 'loaded', calendar: 'loaded' } }),
  subscribe: () => () => {},
} }))
vi.mock('@/app/stores/use-calendar-store', async () => ({
  useCalendarStore: (await import('zustand')).create(() => ({ events: [] })),
}))
vi.mock('@/app/stores/use-task-store', async () => ({
  useTaskStore: (await import('zustand')).create(() => ({ tasks: [] })),
}))
vi.mock('../notification-provider', () => ({ NotificationProvider: ({ disabled }: { disabled: boolean }) =>
  <span>{disabled ? 'native' : 'page'}</span> }))
vi.mock('next/navigation', () => {
  const router = { push: vi.fn() }
  return { useRouter: () => router }
})

const event = fromVEvent('BEGIN:VEVENT\r\nUID:EV\r\nDTSTART:20260310T090000Z\r\nBEGIN:VALARM\r\nACTION:DISPLAY\r\nTRIGGER:PT0S\r\nEND:VALARM\r\nEND:VEVENT')
const task = deserializeTask('BEGIN:VTODO\r\nUID:T\r\nDTSTART:20260310T090000Z\r\nBEGIN:VALARM\r\nACTION:DISPLAY\r\nTRIGGER:PT0S\r\nEND:VALARM\r\nEND:VTODO')
const now = Date.parse('2026-03-10T08:30:00Z')
const calls = (op: string) => bridge.request.mock.calls.map(([command]) => command).filter(c => c.operation === op)

beforeEach(() => {
  vi.stubGlobal('crypto', webcrypto)
  vi.spyOn(Date, 'now').mockReturnValue(now)
  bridge.request.mockReset().mockImplementation(async (command: AndroidSettingsCommand) => {
    if (command.operation === 'readReminders') return { enabled: true, calendar: 'v1', tasks: 'v1' }
    if (command.operation === 'beginReminders') return { lease: 'lease' }
    return null
  })
  useDomainSnapshotStore.setState({ serverEpoch: {}, appliedEpoch: {} })
  useCalendarStore.setState({ events: [] })
  useTaskStore.setState({ tasks: [] })
})

afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks() })

it('keeps offline hydration silent, patches completion and rollback, then replaces from authoritative stores', async () => {
  render(<AndroidReminderProvider>Child</AndroidReminderProvider>)
  await waitFor(() => expect(calls('readReminders')).toHaveLength(1))
  const tasks = [task]
  hydratedReminderRows.add(tasks)
  await act(async () => {
    useTaskStore.setState({ tasks })
    useDomainSnapshotStore.getState().markApplied('tasks', getAccountEpoch(), true)
  })
  expect(calls('beginReminders')).toHaveLength(0)
  act(() => useTaskStore.setState({ tasks: [{ ...task, completed: true }] }))
  await waitFor(() => expect(calls('commitReminders')).toHaveLength(1))
  expect(calls('beginReminders')[0].args).toMatchObject({ type: 'tasks', count: 0, item: expect.stringMatching(/^[a-f0-9]{64}$/) })
  act(() => useTaskStore.setState({ tasks: [task] }))
  await waitFor(() => expect(calls('commitReminders')).toHaveLength(2))
  expect(calls('stageReminder')[0].args.at).toBe(task.start_date!.getTime())
  act(() => {
    useCalendarStore.setState({ events: [event] })
    useDomainSnapshotStore.getState().markApplied('calendar', getAccountEpoch())
    useDomainSnapshotStore.getState().markApplied('tasks', getAccountEpoch())
  })
  await waitFor(() => expect(calls('commitReminders')).toHaveLength(4))
  expect(calls('beginReminders').slice(-2).map(c => [c.args.type, c.args.item])).toEqual([['calendar', ''], ['tasks', '']])
})

it('rejects a stale transfer before commit and leaves system owned schedules alone', async () => {
  bridge.request.mockImplementationOnce(async () => ({ enabled: true, calendar: '', tasks: '' }))
  useDomainSnapshotStore.getState().markApplied('calendar', getAccountEpoch())
  render(<AndroidReminderProvider>Child</AndroidReminderProvider>)
  await waitFor(() => expect(calls('readReminders')).toHaveLength(1))
  expect(calls('beginReminders')).toHaveLength(0)
  expect(await publishReminders(bridge, 'calendar', 'v1', [event], '', () => !calls('beginReminders').length)).toBe(false)
  expect(calls('commitReminders')).toHaveLength(0)
})

it('limits by time, scopes identical IDs to their collection and bounds Unicode titles', () => {
  const rows = androidReminderRows(Array.from({ length: 270 }, (_, i) => ({
    ...event, calendarId: String(i), title: '📅'.repeat(200), startDate: new Date(now + (270 - i) * 1000),
  })), now)
  expect(rows.limited).toBe(true)
  expect(rows.entries).toHaveLength(128)
  expect(rows.entries[0]!.at).toBe(now + 1000)
  expect(new TextEncoder().encode(rows.entries[0]!.title)).toHaveLength(512)
  expect(new Set(rows.entries.map(r => r.item)).size).toBe(128)
})

it('uses the full native two-week window without relying on a remembered browser session', () => {
  const day = 86_400_000
  const rows = androidReminderRows([8, 13, 15].map(days => ({
    ...event, startDate: new Date(now + days * day),
  })), now)
  expect(rows.entries.map(row => row.at)).toEqual([now + 8 * day, now + 13 * day])
})

function Opened({ open }: { open: (target: { id: string; instance?: Date }) => void }) {
  useReminderTarget('calendar', open)
  return null
}

it('opens the event of a tapped reminder once it is loaded, at the occurrence that rang', async () => {
  const daily = fromVEvent('BEGIN:VEVENT\r\nUID:EV\r\nDTSTART:20260301T090000Z\r\nRRULE:FREQ=DAILY\r\nBEGIN:VALARM\r\nACTION:DISPLAY\r\nTRIGGER:-PT15M\r\nEND:VALARM\r\nEND:VEVENT')
  const item = await digest(reminderItemKey(daily))
  bridge.request.mockImplementationOnce(async () => ({ enabled: true, calendar: '', tasks: '',
    destination: 'calendar', item, at: Date.parse('2026-03-10T08:45:00Z') }))
  const open = vi.fn()
  render(<><AndroidReminderProvider>Child</AndroidReminderProvider><Opened open={open} /></>)
  await waitFor(() => expect(calls('readReminders')).toHaveLength(1))
  expect(open).not.toHaveBeenCalled()
  act(() => useCalendarStore.setState({ events: [event, daily].map((e, i) => i ? e : { ...e, id: 'other' }) }))
  await waitFor(() => expect(open).toHaveBeenCalledWith(expect.objectContaining({ id: daily.id, instance: new Date('2026-03-10T09:00:00Z') })))
  act(() => useCalendarStore.setState({ events: [daily] }))
  await act(async () => {})
  expect(open).toHaveBeenCalledTimes(1)
})

it('keeps an open form when a reminder is tapped and says so', async () => {
  useCalendarStore.setState({ events: [event] })
  const item = await digest(reminderItemKey(event))
  bridge.request.mockImplementationOnce(async () => ({ enabled: true, calendar: '', tasks: '', destination: 'calendar', item, at: event.startDate.getTime() }))
  const open = vi.fn()
  render(<><AndroidReminderProvider>Child</AndroidReminderProvider><div role="dialog" /><Opened open={open} /></>)
  await waitFor(() => expect(useToastStore.getState().toasts.some(toast => /^Finish or close/.test(toast.message))).toBe(true))
  expect(open).not.toHaveBeenCalled()
})

import { act, render } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { deserializeCalendarEvent, deserializeTask } from '@silentsuite/core'
import type { CalendarEvent, Task } from '@silentsuite/core'
import { NOTIFICATION_LOOKAHEAD_MS, NOTIFICATION_MAX_FUTURE_MS } from '@/app/lib/constants'
import { NotificationProvider } from '../notification-provider'

// #886 / plan-v2 §7 item 8 as superseded by plan-v2-alarm-amendment.md (cases A and B).
// Real provider; stubbed boundaries only: calendar/preferences store selectors, window.Notification,
// navigator.serviceWorker (controller.postMessage + ready registration with showNotification and
// NO periodicSync). Fake clock. Semantic RED counts only after the real SCHEDULE_ALARMS_V2 post.

const state = vi.hoisted(() => ({
  events: [] as CalendarEvent[],
  tasks: [] as Task[],
  notificationSound: false,
  locale: 'en',
  notificationSnoozeMinutes: 5 as 5 | 10 | 60,
}))

vi.mock('next-intl', () => ({
  useLocale: () => state.locale,
  useTranslations: () => (key: string, values?: { when: string }) => ({
    eventIn: `${state.locale === 'de' ? 'Termin' : 'Event'} ${values?.when}`,
    snooze5Minutes: 'Snooze 5 min', snooze10Minutes: 'Snooze 10 min', snooze1Hour: 'Snooze 1 hour', dismiss: 'Dismiss',
  } as Record<string, string>)[key] ?? key,
}))

vi.mock('@/app/stores/use-calendar-store', () => ({
  useCalendarStore: (selector: (s: { events: CalendarEvent[] }) => unknown) => selector({ events: state.events }),
}))

vi.mock('@/app/stores/use-task-store', () => ({
  useTaskStore: (selector: (s: { tasks: Task[] }) => unknown) => selector({ tasks: state.tasks }),
}))

vi.mock('@/app/stores/use-preferences-store', () => ({
  usePreferencesStore: (selector: (s: object) => unknown) =>
    selector({ timeFormat: '12h', notificationSound: state.notificationSound, notificationSnoozeMinutes: state.notificationSnoozeMinutes }),
}))

const SERIES_ICS = [
  'BEGIN:VEVENT',
  'UID:E',
  'SUMMARY:Synthetic alarm series',
  'DTSTART:20260223T180000Z',
  'DTEND:20260223T190000Z',
  'RRULE:FREQ=WEEKLY',
  'EXDATE:20260316T180000Z',
  'BEGIN:VALARM',
  'ACTION:DISPLAY',
  'TRIGGER:-PT15M',
  'END:VALARM',
  'END:VEVENT',
].join('\r\n')

const postMessage = vi.fn()
const showNotification = vi.fn(async (..._args: unknown[]) => undefined)
const notificationConstructed = vi.fn()

class FakeNotification {
  static permission: NotificationPermission = 'granted'
  static maxActions = 2
  static requestPermission = vi.fn(async () => 'granted' as NotificationPermission)
  constructor(...args: unknown[]) {
    notificationConstructed(...args)
  }
}

type ScheduledAlarm = { id: string; triggerAt: number; locale?: string; snoozeMinutes?: number }

function scheduleMessages(): ScheduledAlarm[][] {
  return postMessage.mock.calls
    .map(([message]) => message as { type?: string; alarms?: ScheduledAlarm[] })
    .filter((message) => message?.type === 'SCHEDULE_ALARMS_V2')
    .map((message) => message.alarms ?? [])
}

const ms = (iso: string) => Date.parse(iso)

/** Let the timer callback's awaited serviceWorker.ready / showNotification chain settle. */
async function flushAsync() {
  await act(async () => {
    for (let i = 0; i < 5; i++) await Promise.resolve()
  })
}

describe('NotificationProvider schedules zone-correct alarms for a UTC-anchored series (#886)', () => {
  let originalNotification: PropertyDescriptor | undefined
  let originalServiceWorker: PropertyDescriptor | undefined

  beforeEach(() => {
    originalNotification = Object.getOwnPropertyDescriptor(window, 'Notification')
    originalServiceWorker = Object.getOwnPropertyDescriptor(navigator, 'serviceWorker')
    postMessage.mockReset()
    showNotification.mockReset().mockResolvedValue(undefined)
    notificationConstructed.mockReset()
    FakeNotification.permission = 'granted'
    Object.defineProperty(window, 'Notification', { configurable: true, writable: true, value: FakeNotification })
    Object.defineProperty(navigator, 'serviceWorker', {
      configurable: true,
      value: {
        controller: { postMessage },
        ready: Promise.resolve({ showNotification }),
      },
    })
    state.events = [deserializeCalendarEvent(SERIES_ICS)]
    state.notificationSound = false
    state.locale = 'en'
    state.notificationSnoozeMinutes = 5
    vi.useFakeTimers()
  })

  afterEach(() => {
    vi.useRealTimers()
    if (originalNotification) Object.defineProperty(window, 'Notification', originalNotification)
    else delete (window as { Notification?: unknown }).Notification
    if (originalServiceWorker) Object.defineProperty(navigator, 'serviceWorker', originalServiceWorker)
    else delete (navigator as { serviceWorker?: unknown }).serviceWorker
    state.events = []
    state.tasks = []
  })

  it('setup: fixture and real scheduler constants match the amendment', () => {
    expect(NOTIFICATION_LOOKAHEAD_MS).toBe(86_400_000)
    expect(NOTIFICATION_MAX_FUTURE_MS).toBe(1_209_600_000)
    const [event] = state.events
    expect(event!.id).toBe('E')
    expect(event!.startDate.toISOString()).toBe('2026-02-23T18:00:00.000Z')
    expect(event!.exceptions.map((d) => d.toISOString())).toEqual(['2026-03-16T18:00:00.000Z'])
    expect(event!.alarms.map((a) => a.trigger)).toEqual(['-PT15M'])
  })

  it('shows a task reminder with its due time, and none after the task is done', async () => {
    vi.setSystemTime(new Date('2026-03-09T12:00:00.000Z'))
    const task = deserializeTask(['BEGIN:VTODO', 'UID:T', 'SUMMARY:Call the dentist', 'DUE:20260309T150000Z',
      'BEGIN:VALARM', 'ACTION:DISPLAY', 'TRIGGER;RELATED=END:-PT1H', 'END:VALARM', 'END:VTODO'].join('\r\n'))
    state.events = []
    state.tasks = [task, { ...task, id: 'done', completed: true, status: 'completed' },
      // A task without a time does not notify at midnight.
      { ...task, id: 'day', due_date: new Date(2026, 2, 11), due_ical: { kind: 'date', value: '20260311' } }]
    let view!: ReturnType<typeof render>
    await act(async () => { view = render(<NotificationProvider>{null}</NotificationProvider>) })
    expect(scheduleMessages().at(-1)!.map((alarm) => alarm.triggerAt)).toEqual([ms('2026-03-09T14:00:00.000Z')])

    await act(async () => { await vi.advanceTimersByTimeAsync(2 * 60 * 60 * 1000) })
    await flushAsync()
    const body = task.due_date!.toLocaleString([], { weekday: 'short', day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' })
    expect(showNotification.mock.calls.map(([title, options]) => [title, (options as { body: string }).body])).toEqual([['Call the dentist', body]])
    // Existing flow is preserved: default 5 minute Snooze, then Dismiss.
    expect((showNotification.mock.calls[0]?.[1] as NotificationOptions).actions).toEqual([
      { action: 'snooze-5', title: 'Snooze 5 min' },
      { action: 'dismiss', title: 'Dismiss' },
    ])
    expect(showNotification.mock.calls[0]?.[1]).toMatchObject({
      icon: '/icon-192.png', badge: '/notification-badge.svg',
      renotify: true, requireInteraction: true, timestamp: ms('2026-03-09T14:00:00.000Z'),
    })

    // Moving the due time replaces the reminder.
    state.tasks = [{ ...task, due_date: new Date('2026-03-09T17:00:00.000Z'), due_ical: { kind: 'utc', value: '20260309T170000Z' } }]
    await act(async () => { view.rerender(<NotificationProvider>{null}</NotificationProvider>) })
    expect(scheduleMessages().at(-1)!.map((alarm) => alarm.triggerAt)).toEqual([ms('2026-03-09T16:00:00.000Z')])
    view.unmount()
  })

  it('delivers only the second weekly END reminder after a clock change for a task without a start', async () => {
    vi.setSystemTime(new Date('2027-03-29T07:40:00Z'))
    state.events = []
    state.tasks = [deserializeTask(['BEGIN:VTODO', 'UID:weekly', 'SUMMARY:Weekly call',
      'DUE;TZID=Europe/Berlin:20270322T100000', 'RRULE:FREQ=WEEKLY;COUNT=3',
      'EXDATE;TZID=Europe/Berlin:20270405T100000',
      'BEGIN:VALARM', 'ACTION:DISPLAY', 'TRIGGER;RELATED=END:-PT5M', 'END:VALARM',
      'BEGIN:VALARM', 'ACTION:DISPLAY', 'TRIGGER:-PT15M', 'END:VALARM', 'END:VTODO'].join('\r\n'))]
    const view = render(<NotificationProvider>{null}</NotificationProvider>)
    await flushAsync()
    expect(scheduleMessages().at(-1)!.map(alarm => alarm.triggerAt)).toEqual([ms('2027-03-29T07:55:00Z')])

    await act(async () => { await vi.advanceTimersByTimeAsync(15 * 60 * 1000) })
    await flushAsync()
    expect(showNotification).toHaveBeenCalledTimes(1)
    expect(showNotification).toHaveBeenCalledWith('Weekly call', expect.objectContaining({
      body: new Date('2027-03-29T08:00:00Z').toLocaleString([], {
        weekday: 'short', day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit',
      }),
    }))
    view.unmount()
  })

  it('names the day of an all-day event instead of the hours until midnight', async () => {
    vi.setSystemTime(new Date(2026, 2, 9, 12))
    state.events = [deserializeCalendarEvent(['BEGIN:VEVENT', 'UID:D', 'SUMMARY:Birthday', 'DTSTART;VALUE=DATE:20260310', 'DTEND;VALUE=DATE:20260311',
      'BEGIN:VALARM', 'ACTION:DISPLAY', 'TRIGGER:-PT6H', 'END:VALARM', 'END:VEVENT'].join('\r\n'))]
    let view!: ReturnType<typeof render>
    await act(async () => { view = render(<NotificationProvider>{null}</NotificationProvider>) })
    expect(scheduleMessages().at(-1)!.map(alarm => alarm.triggerAt)).toEqual([new Date(2026, 2, 9, 18).getTime()])
    await act(async () => { await vi.advanceTimersByTimeAsync(6 * 60 * 60 * 1000) })
    await flushAsync()
    expect(showNotification).toHaveBeenCalledWith('Birthday', expect.objectContaining({
      body: new Date(2026, 2, 10).toLocaleString([], { weekday: 'short', day: 'numeric', month: 'short' }),
    }))
    view.unmount()
  })

  it('refreshes worker reminders when only language or sound changes', async () => {
    vi.setSystemTime(new Date('2026-03-09T12:00:00Z'))
    const view = render(<NotificationProvider>{null}</NotificationProvider>)
    await flushAsync()
    const id = scheduleMessages().at(-1)![0]!.id
    state.locale = 'it'
    view.rerender(<NotificationProvider>{null}</NotificationProvider>)
    await flushAsync()
    expect(scheduleMessages().at(-1)![0]).toMatchObject({ id, locale: 'it', silent: true })
    state.notificationSound = true
    view.rerender(<NotificationProvider>{null}</NotificationProvider>)
    await flushAsync()
    expect(scheduleMessages().at(-1)![0]).not.toHaveProperty('silent', true)
    view.unmount()
  })

  it('case A (clock 2026-03-09T12:00Z): one alarm for 03-09 18:00Z, 03-16 excluded, 03-23 outside the window', async () => {
    vi.setSystemTime(new Date('2026-03-09T12:00:00.000Z'))
    let view: ReturnType<typeof render> | undefined
    await act(async () => {
      view = render(<NotificationProvider>{null}</NotificationProvider>)
    })

    const messages = scheduleMessages()
    expect(messages.length).toBeGreaterThan(0) // setup boundary: the real post happened
    const alarms = messages[messages.length - 1]!

    expect(alarms).toEqual([{ id: expect.stringMatching(/^[0-9a-f-]{36}$/), triggerAt: ms('2026-03-09T17:45:00.000Z'), locale: 'en', snoozeMinutes: 5, silent: true }])
    const id = alarms[0]!.id

    // Page timer: fires once at 17:45Z (5 h 45 min after the clock).
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5 * 60 * 60 * 1000 + 45 * 60 * 1000)
    })
    await flushAsync()
    expect(showNotification).toHaveBeenCalledTimes(1)
    expect(showNotification).toHaveBeenCalledWith(
      'Event in 15 minutes',
      expect.objectContaining({ tag: id, data: { alarmId: id, triggerAt: ms('2026-03-09T17:45:00.000Z') } }),
    )
    expect(notificationConstructed).not.toHaveBeenCalled()

    // Nothing else fires before the end of the one-day lookahead.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(NOTIFICATION_LOOKAHEAD_MS - (5 * 60 * 60 * 1000 + 45 * 60 * 1000))
    })
    expect(showNotification).toHaveBeenCalledTimes(1)

    view!.unmount()
  })

  it('writes the reminder in the language of the app', async () => {
    vi.setSystemTime(new Date('2026-03-09T12:00:00.000Z'))
    state.locale = 'de'
    const view = render(<NotificationProvider>{null}</NotificationProvider>)
    await flushAsync()
    await act(async () => { await vi.advanceTimersByTimeAsync(5 * 60 * 60 * 1000 + 45 * 60 * 1000) })
    await flushAsync()
    const time = new Date('2026-03-09T18:00:00Z').toLocaleTimeString('de', { hour: 'numeric', minute: '2-digit' })
    expect(showNotification).toHaveBeenCalledWith('Termin in 15 Minuten',
      expect.objectContaining({ body: `Synthetic alarm series · ${time}` }))
    view.unmount()
  })

  it.each([
    ['this reminder', 0, { silent: true, renotify: false, vibrate: undefined }],
    ['an earlier time of the same event', 60_000, { silent: false, renotify: true, vibrate: [200, 100, 200] }],
  ])('with %s already on screen (%i ms earlier), it shows the full text with %o', async (_, earlier, alert) => {
    vi.setSystemTime(new Date('2026-03-09T12:00:00.000Z'))
    state.notificationSound = true
    const getNotifications = vi.fn(async () => [{ data: { triggerAt: ms('2026-03-09T17:45:00.000Z') - earlier } }])
    Object.defineProperty(navigator, 'serviceWorker', {
      configurable: true, value: { controller: { postMessage }, ready: Promise.resolve({ showNotification, getNotifications }) },
    })
    const view = render(<NotificationProvider>{null}</NotificationProvider>)
    await flushAsync()
    await act(async () => { await vi.advanceTimersByTimeAsync(5 * 60 * 60 * 1000 + 45 * 60 * 1000) })
    await flushAsync()
    expect(getNotifications).toHaveBeenCalledWith({ tag: scheduleMessages().at(-1)![0]!.id })
    expect(showNotification).toHaveBeenCalledTimes(1)
    expect(showNotification).toHaveBeenCalledWith('Event in 15 minutes', expect.objectContaining(alert))
    expect(notificationConstructed).not.toHaveBeenCalled()
    view.unmount()
  })

  it('case B (clock 2026-03-15T12:00Z): one alarm for 03-23 18:00Z, 03-16 excluded, 03-30 outside the window', async () => {
    vi.setSystemTime(new Date('2026-03-15T12:00:00.000Z'))
    let view: ReturnType<typeof render> | undefined
    await act(async () => {
      view = render(<NotificationProvider>{null}</NotificationProvider>)
    })

    const messages = scheduleMessages()
    expect(messages.length).toBeGreaterThan(0) // setup boundary: the real post happened
    const alarms = messages[messages.length - 1]!

    expect(alarms).toHaveLength(1)
    expect(alarms[0]?.triggerAt).toBe(ms('2026-03-23T17:45:00.000Z'))

    // Timer control (passes before and after the repair): no page notification within 31 h.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(31 * 60 * 60 * 1000)
    })
    expect(showNotification).not.toHaveBeenCalled()
    expect(notificationConstructed).not.toHaveBeenCalled()

    view!.unmount()
  })
  it.each([
    ['TRIGGER:-PT1H30M', '2026-11-17T13:30:00Z', 'Event in 1.5 hours'],
    ['TRIGGER:PT0S', '2026-11-17T15:00:00Z', 'Reminder title'],
    ['TRIGGER:PT15M', '2026-11-17T15:15:00Z', 'Reminder title'],
    ['TRIGGER;RELATED=END:-PT15M', '2026-11-17T15:45:00Z', 'Reminder title'],
    ['TRIGGER;VALUE=DATE-TIME:20261117T090000Z', '2026-11-17T09:00:00Z', 'Reminder title'],
  ])('schedules %s at its actual anchor', async (trigger, expected, title) => {
    vi.setSystemTime(new Date('2026-11-17T08:00:00Z'))
    state.events = [deserializeCalendarEvent(['BEGIN:VEVENT', 'UID:anchored', 'SUMMARY:Reminder title', 'DTSTART:20261117T150000Z', 'DTEND:20261117T160000Z',
      'RRULE:FREQ=DAILY;COUNT=3', 'BEGIN:VALARM', 'ACTION:DISPLAY', trigger, 'END:VALARM', 'END:VEVENT'].join('\r\n'))]
    const view = render(<NotificationProvider>{null}</NotificationProvider>)
    await flushAsync()
    const alarms = scheduleMessages().at(-1)!
    expect(alarms[0]?.triggerAt).toBe(ms(expected))
    if (trigger.includes('DATE-TIME')) expect(alarms).toHaveLength(1)
    await act(async () => { await vi.advanceTimersByTimeAsync(ms(expected) - Date.now()) })
    expect(showNotification).toHaveBeenCalledTimes(1)
    expect(showNotification.mock.calls[0]?.[0]).toBe(title)
    view.unmount()
  })

  it('schedules an absolute reminder without an occurrence in range and does not repeat after rerender', async () => {
    vi.setSystemTime(new Date('2026-11-17T08:00:00Z'))
    state.events = [deserializeCalendarEvent(['BEGIN:VEVENT', 'UID:absolute', 'DTSTART:20270101T150000Z', 'DTEND:20270101T160000Z',
      'RRULE:FREQ=DAILY', 'BEGIN:VALARM', 'ACTION:DISPLAY', 'TRIGGER;VALUE=DATE-TIME:20261117T090000Z', 'END:VALARM', 'END:VEVENT'].join('\r\n'))]
    const view = render(<NotificationProvider>{null}</NotificationProvider>)
    await flushAsync()
    expect(scheduleMessages().at(-1)).toHaveLength(1)
    state.events = [...state.events]
    view.rerender(<NotificationProvider>{null}</NotificationProvider>)
    await act(async () => { await vi.advanceTimersByTimeAsync(3600000) })
    expect(showNotification).toHaveBeenCalledTimes(1)
    state.events = [...state.events]
    view.rerender(<NotificationProvider>{null}</NotificationProvider>)
    await flushAsync()
    expect(scheduleMessages().at(-1)).toHaveLength(0)
    view.unmount()
  })

  it('finds an end reminder after the start has passed and uses nominal duration over DST', async () => {
    vi.setSystemTime(new Date('2026-03-08T12:00:00Z'))
    state.events = [deserializeCalendarEvent(['BEGIN:VEVENT', 'UID:nominal', 'DTSTART;TZID=America/New_York:20260307T100000', 'DURATION:P1D',
      'RRULE:FREQ=DAILY;COUNT=2', 'BEGIN:VALARM', 'ACTION:DISPLAY', 'TRIGGER;RELATED=END:-PT15M', 'END:VALARM', 'END:VEVENT'].join('\r\n'))]
    const view = render(<NotificationProvider>{null}</NotificationProvider>)
    await flushAsync()
    expect(scheduleMessages().at(-1)?.map(a => a.triggerAt)).toEqual([ms('2026-03-08T13:45:00Z'), ms('2026-03-09T13:45:00Z')])
    view.unmount()
  })

  it('skips the reminder of a detached cancelled occurrence the calendar hides', async () => {
    vi.setSystemTime(new Date('2026-11-17T08:00:00Z'))
    const occurrence = (status: string) => deserializeCalendarEvent(['BEGIN:VEVENT', `UID:detached-${status}`, 'RECURRENCE-ID:20261117T150000Z',
      `STATUS:${status}`, 'DTSTART:20261117T150000Z', 'DTEND:20261117T160000Z',
      'BEGIN:VALARM', 'ACTION:DISPLAY', 'TRIGGER:-PT15M', 'END:VALARM', 'END:VEVENT'].join('\r\n'))
    state.events = [occurrence('CANCELLED'), occurrence('CONFIRMED')]
    const view = render(<NotificationProvider>{null}</NotificationProvider>)
    await flushAsync()
    expect(scheduleMessages().at(-1)?.map(a => a.triggerAt)).toEqual([ms('2026-11-17T14:45:00Z')])
    view.unmount()
  })

  it('does not turn an email alarm into a browser notification', async () => {
    vi.setSystemTime(new Date('2026-03-09T12:00:00Z'))
    state.events = [deserializeCalendarEvent(SERIES_ICS.replace('ACTION:DISPLAY', 'ACTION:EMAIL'))]
    const view = render(<NotificationProvider>{null}</NotificationProvider>)
    await flushAsync()
    expect(scheduleMessages().at(-1)).toEqual([])
    view.unmount()
  })

  it('schedules an end alarm for a shortened override of a long series', async () => {
    vi.setSystemTime(new Date('2026-05-05T08:00:00Z'))
    state.events = [deserializeCalendarEvent(['BEGIN:VCALENDAR', 'VERSION:2.0',
      'BEGIN:VEVENT', 'UID:long', 'DTSTART:20260501T090000Z', 'DTEND:20260521T090000Z',
      'RRULE:FREQ=MONTHLY;COUNT=2', 'BEGIN:VALARM', 'ACTION:DISPLAY', 'TRIGGER;RELATED=END:-PT15M', 'END:VALARM', 'END:VEVENT',
      'BEGIN:VEVENT', 'UID:long', 'RECURRENCE-ID:20260501T090000Z', 'DTSTART:20260505T090000Z', 'DTEND:20260505T100000Z',
      'END:VEVENT', 'END:VCALENDAR'].join('\r\n'))]
    const view = render(<NotificationProvider>{null}</NotificationProvider>)
    await flushAsync()
    expect(scheduleMessages().at(-1)?.map(a => a.triggerAt)).toContain(ms('2026-05-05T09:45:00Z'))
    view.unmount()
  })

  it('follows a moved occurrence and skips a cancelled one', async () => {
    vi.setSystemTime(new Date('2026-03-09T12:00:00Z'))
    state.events = [deserializeCalendarEvent(['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//Other Client//EN',
      'BEGIN:VEVENT', 'UID:moved', 'SUMMARY:Daily', 'DTSTART:20260309T180000Z', 'DTEND:20260309T190000Z',
      'RRULE:FREQ=DAILY;COUNT=3', 'BEGIN:VALARM', 'ACTION:DISPLAY', 'TRIGGER:-PT15M', 'END:VALARM', 'END:VEVENT',
      'BEGIN:VEVENT', 'UID:moved', 'RECURRENCE-ID:20260310T180000Z', 'DTSTART:20260310T200000Z', 'DTEND:20260310T210000Z',
      'SUMMARY:Moved', 'BEGIN:VALARM', 'ACTION:DISPLAY', 'TRIGGER:-PT15M', 'END:VALARM', 'END:VEVENT',
      'BEGIN:VEVENT', 'UID:moved', 'RECURRENCE-ID:20260311T180000Z', 'STATUS:CANCELLED', 'END:VEVENT',
      'END:VCALENDAR'].join('\r\n'))]
    const view = render(<NotificationProvider>{null}</NotificationProvider>)
    await flushAsync()
    expect(scheduleMessages().at(-1)?.map(a => a.triggerAt)).toEqual([
      ms('2026-03-09T17:45:00Z'),
      ms('2026-03-10T19:45:00Z'),
    ])
    view.unmount()
  })

  it('keeps a moved occurrence apart from the occurrence it lands on', async () => {
    vi.setSystemTime(new Date('2026-03-09T12:00:00Z'))
    state.events = [deserializeCalendarEvent(['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//Other Client//EN',
      'BEGIN:VEVENT', 'UID:collide', 'SUMMARY:Daily', 'DTSTART:20260309T180000Z', 'DTEND:20260309T190000Z',
      'RRULE:FREQ=DAILY;COUNT=3', 'BEGIN:VALARM', 'ACTION:DISPLAY', 'TRIGGER:-PT15M', 'END:VALARM', 'END:VEVENT',
      'BEGIN:VEVENT', 'UID:collide', 'RECURRENCE-ID:20260310T180000Z', 'DTSTART:20260311T180000Z', 'DTEND:20260311T190000Z',
      'SUMMARY:Moved', 'BEGIN:VALARM', 'ACTION:DISPLAY', 'TRIGGER:-PT15M', 'END:VALARM', 'END:VEVENT',
      'END:VCALENDAR'].join('\r\n'))]
    const view = render(<NotificationProvider>{null}</NotificationProvider>)
    await flushAsync()
    const alarms = scheduleMessages().at(-1) ?? []
    expect(alarms.map(a => a.triggerAt).sort()).toEqual([
      ms('2026-03-09T17:45:00Z'),
      ms('2026-03-11T17:45:00Z'),
      ms('2026-03-11T17:45:00Z'),
    ].sort())
    expect(new Set(alarms.map(a => a.id)).size).toBe(3)
    view.unmount()
  })


  const hour = 60 * 60 * 1000
  function visible() {
    expect(document.visibilityState).toBe('visible')
    act(() => { document.dispatchEvent(new Event('visibilitychange')) })
  }

  it('brings a reminder into the foreground window without an event change or worker', async () => {
    Reflect.deleteProperty(navigator, 'serviceWorker')
    vi.setSystemTime(new Date('2026-03-08T16:45:00Z'))
    const view = render(<NotificationProvider>{null}</NotificationProvider>)
    await act(async () => { await vi.advanceTimersByTimeAsync(25 * hour - 1) })
    expect(notificationConstructed).not.toHaveBeenCalled()
    await act(async () => { await vi.advanceTimersByTimeAsync(1) })
    expect(notificationConstructed).toHaveBeenCalledTimes(1)
    visible()
    await act(async () => { await vi.advanceTimersByTimeAsync(hour) })
    expect(notificationConstructed).toHaveBeenCalledTimes(1)
    view.unmount()
  })

  it.each(['unchanged', 'cancelled', 'renamed'] as const)(
    'rechecks a queued overdue callback for an occurrence that is %s',
    async (change) => {
      Reflect.deleteProperty(navigator, 'serviceWorker')
      vi.setSystemTime(new Date('2026-03-09T17:30:00Z'))
      const timeout = vi.spyOn(globalThis, 'setTimeout')
      try {
        const view = render(<NotificationProvider>{null}</NotificationProvider>)
        const callback = timeout.mock.calls.find(([, delay]) => delay === 15 * 60 * 1000)?.[0]
        expect(callback).toBeTypeOf('function')
        vi.setSystemTime(new Date('2026-03-09T17:45:01Z'))
        if (change === 'cancelled') {
          state.events = [{ ...state.events[0]!, exceptions: [...state.events[0]!.exceptions, new Date('2026-03-09T18:00:00Z')] }]
        } else if (change === 'renamed') {
          state.events = [{ ...state.events[0]!, title: 'Updated occurrence title' }]
        }
        if (change !== 'unchanged') view.rerender(<NotificationProvider>{null}</NotificationProvider>)
        visible()
        await act(async () => {
          if (typeof callback === 'function') callback()
          await vi.advanceTimersByTimeAsync(1)
        })
        expect(notificationConstructed).toHaveBeenCalledTimes(change === 'cancelled' ? 0 : 1)
        if (change === 'renamed') {
          expect(notificationConstructed).toHaveBeenCalledWith(
            'Event in 15 minutes',
            expect.objectContaining({ body: expect.stringContaining('Updated occurrence title') }),
          )
        }
        visible()
        await act(async () => { await vi.advanceTimersByTimeAsync(hour) })
        expect(notificationConstructed).toHaveBeenCalledTimes(change === 'cancelled' ? 0 : 1)
        view.unmount()
      } finally {
        timeout.mockRestore()
      }
    },
  )

  it('replaces a pending end-relative callback when the event end changes', async () => {
    Reflect.deleteProperty(navigator, 'serviceWorker')
    vi.setSystemTime(new Date('2026-03-09T17:45:00Z'))
    state.events = [deserializeCalendarEvent(SERIES_ICS.replace('TRIGGER:', 'TRIGGER;RELATED=END:'))]
    const timeout = vi.spyOn(globalThis, 'setTimeout')
    try {
      const view = render(<NotificationProvider>{null}</NotificationProvider>)
      const oldCallback = timeout.mock.calls.find(([, delay]) => delay === hour)?.[0]
      expect(oldCallback).toBeTypeOf('function')
      state.events = [{ ...state.events[0]!, endDate: new Date(state.events[0]!.endDate.getTime() + hour) }]
      view.rerender(<NotificationProvider>{null}</NotificationProvider>)
      if (typeof oldCallback === 'function') oldCallback()
      await act(async () => { await vi.advanceTimersByTimeAsync(2 * hour - 1) })
      expect(notificationConstructed).not.toHaveBeenCalled()
      await act(async () => { await vi.advanceTimersByTimeAsync(1) })
      expect(notificationConstructed).toHaveBeenCalledTimes(1)
      view.unmount()
    } finally {
      timeout.mockRestore()
    }
  })

  it('refreshes the worker horizon and stops scheduling when permission is revoked', async () => {
    vi.setSystemTime(new Date('2026-03-09T12:00:00Z'))
    const register = vi.fn(async () => {})
    Object.defineProperty(navigator, 'serviceWorker', {
      configurable: true,
      value: { controller: { postMessage }, ready: Promise.resolve({ showNotification, periodicSync: { register } }) },
    })
    const view = render(<NotificationProvider>{null}</NotificationProvider>)
    await flushAsync()
    expect(register).toHaveBeenCalledTimes(1)
    expect(scheduleMessages().at(-1)?.some((a) => a.triggerAt === ms('2026-03-23T17:45:00Z'))).toBe(false)

    await act(async () => { await vi.advanceTimersByTimeAsync(6 * hour) })
    expect(scheduleMessages().at(-1)?.some((a) => a.triggerAt === ms('2026-03-23T17:45:00Z'))).toBe(true)
    expect(register).toHaveBeenCalledTimes(1)
    showNotification.mockClear()
    FakeNotification.permission = 'denied'
    visible()
    expect(vi.getTimerCount()).toBe(0)
    const messageCount = scheduleMessages().length
    visible()
    await act(async () => { await vi.advanceTimersByTimeAsync(24 * hour) })
    expect(scheduleMessages()).toHaveLength(messageCount)
    expect(showNotification).not.toHaveBeenCalled()
    view.unmount()
  })

  it('checks missed alarms once on startup, not when a page timer is overdue', async () => {
    vi.setSystemTime(new Date('2026-03-09T17:44:00Z'))
    const view = render(<NotificationProvider>{null}</NotificationProvider>)
    await flushAsync()
    const checks = () => postMessage.mock.calls.filter(([data]) => data.type === 'CHECK_ALARMS')
    expect(checks()).toHaveLength(1)
    vi.setSystemTime(new Date('2026-03-09T17:46:00Z'))
    visible()
    await flushAsync()
    expect(checks()).toHaveLength(1)
    view.unmount()
  })

  it('restores a five-minute snooze when the worker first takes control after reload', async () => {
    vi.setSystemTime(new Date('2026-03-09T12:00:00Z'))
    const sw = Object.assign(new EventTarget(), {
      controller: null as { postMessage: typeof postMessage } | null,
      ready: Promise.resolve({ showNotification }),
    })
    Object.defineProperty(navigator, 'serviceWorker', { configurable: true, value: sw })
    const view = render(<NotificationProvider>{null}</NotificationProvider>)
    await flushAsync()
    expect(postMessage).not.toHaveBeenCalled()
    sw.controller = { postMessage }
    sw.dispatchEvent(new Event('controllerchange'))
    await flushAsync()
    expect(postMessage).toHaveBeenCalledWith({ type: 'SYNC_SNOOZES' })
    const alarmId = '11111111-1111-4111-8111-111111111111'
    sw.dispatchEvent(new MessageEvent('message', { data: {
      type: 'ALARM_SNOOZED', alarmId, snoozeUntil: Date.now() + 300000,
    } }))
    await act(async () => { await vi.advanceTimersByTimeAsync(299999) })
    expect(postMessage).not.toHaveBeenCalledWith({ type: 'CHECK_ALARMS' })
    await act(async () => { await vi.advanceTimersByTimeAsync(1) })
    expect(postMessage).toHaveBeenCalledWith({ type: 'CHECK_ALARMS' })
    view.unmount()
  })

  it('records a browser fallback so the worker does not repeat it on wake', async () => {
    vi.setSystemTime(new Date('2026-03-09T17:44:00Z'))
    showNotification.mockRejectedValueOnce(new Error('unavailable'))
    const view = render(<NotificationProvider>{null}</NotificationProvider>)
    await flushAsync()
    const alarmId = scheduleMessages().at(-1)![0]!.id
    await act(async () => { await vi.advanceTimersByTimeAsync(60000) })
    expect(notificationConstructed).toHaveBeenCalledTimes(1)
    expect(postMessage).toHaveBeenCalledWith({ type: 'MARK_ALARM_FIRED', alarmId })
    view.unmount()
  })

  it('posts MARK_ALARM_FIRED when showing a notification and schedules a page timer on ALARM_SNOOZED', async () => {
    vi.setSystemTime(new Date('2026-03-09T17:44:00Z'))
    let swMessageHandler: ((event: MessageEvent) => void) | undefined
    Object.defineProperty(navigator, 'serviceWorker', {
      configurable: true,
      value: {
        controller: { postMessage },
        ready: Promise.resolve({ showNotification }),
        addEventListener: (type: string, fn: (event: MessageEvent) => void) => {
          if (type === 'message') swMessageHandler = fn
        },
        removeEventListener: () => {},
      },
    })
    const view = render(<NotificationProvider>{null}</NotificationProvider>)
    await flushAsync()

    await act(async () => { await vi.advanceTimersByTimeAsync(60 * 1000) })
    await flushAsync()
    expect(showNotification).toHaveBeenCalledTimes(1)
    expect(postMessage).toHaveBeenCalledWith(expect.objectContaining({
      type: 'MARK_ALARM_FIRED',
      alarmId: expect.any(String),
    }))

    postMessage.mockClear()
    const snoozeUntil = Date.now() + 10 * 60 * 1000
    swMessageHandler?.({ data: { type: 'ALARM_SNOOZED', alarmId: '11111111-1111-4111-8111-111111111111', snoozeUntil } } as MessageEvent)
    await act(async () => { await vi.advanceTimersByTimeAsync(10 * 60 * 1000 - 1) })
    expect(postMessage).not.toHaveBeenCalledWith({ type: 'CHECK_ALARMS' })
    await act(async () => { await vi.advanceTimersByTimeAsync(1) })
    expect(postMessage).toHaveBeenCalledWith({ type: 'CHECK_ALARMS' })
    view.unmount()
  })
})

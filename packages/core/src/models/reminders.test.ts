import { afterAll, expect, it } from 'vitest'
import vectors from '../../fixtures/reminders.json'
import { deserializeCalendarEvent, fromVEvent, serializeCalendarEvent } from './calendar-event.js'
import { fromVTodo, serializeTask } from './task.js'
import { cancelledReminderIds, checkOverdue, reminderOccurrences, taskAlarms } from './reminders.js'

const previousTZ = process.env.TZ
process.env.TZ = vectors.timeZone
afterAll(() => {
  if (previousTZ === undefined) delete process.env.TZ
  else process.env.TZ = previousTZ
})

const now = Date.parse(vectors.now)
const until = Date.parse(vectors.until)
const times = (pairs: string[][]) => pairs.map(([id, iso]) => ({ id, triggerAt: Date.parse(iso!) }))

it.each(vectors.cases)('$name', ({ ics, previous, expected, cancel }) => {
  const item = ics && (ics.includes('BEGIN:VTODO') ? fromVTodo(ics) : fromVEvent(ics))
  const next = item ? reminderOccurrences(item, now, until) : []
  expect(next.map(({ id, triggerAt }) => ({ id, triggerAt }))).toEqual(times(expected))
  expect(cancelledReminderIds(times(previous ?? []), next)).toEqual(cancel ?? [])
})

it('repeats END alarms for a due-only task across a clock change without inventing START alarms', () => {
  const task = fromVTodo(['BEGIN:VTODO', 'UID:weekly', 'DUE;TZID=Europe/Berlin:20270322T100000',
    'RRULE:FREQ=WEEKLY;COUNT=3', 'EXDATE;TZID=Europe/Berlin:20270405T100000',
    'BEGIN:VALARM', 'ACTION:DISPLAY', 'TRIGGER;RELATED=END:-PT5M', 'END:VALARM',
    'BEGIN:VALARM', 'ACTION:DISPLAY', 'TRIGGER:-PT15M', 'END:VALARM', 'END:VTODO'].join('\r\n'))
  const alarms = reminderOccurrences(task, Date.parse('2027-03-20'), Date.parse('2027-04-10'))
  expect(alarms.map(a => new Date(a.triggerAt).toISOString())).toEqual(['2027-03-22T08:55:00.000Z', '2027-03-29T07:55:00.000Z'])
})

it('uses the moved due time for a due-only exception without creating a start reminder', () => {
  const task = fromVTodo(['BEGIN:VCALENDAR', 'VERSION:2.0', 'BEGIN:VTODO', 'UID:daily', 'DUE:20270322T100000Z',
    'RRULE:FREQ=DAILY;COUNT=2', 'BEGIN:VALARM', 'ACTION:DISPLAY', 'TRIGGER;RELATED=END:-PT5M', 'END:VALARM',
    'BEGIN:VALARM', 'ACTION:DISPLAY', 'TRIGGER:-PT15M', 'END:VALARM', 'END:VTODO',
    'BEGIN:VTODO', 'UID:daily', 'RECURRENCE-ID:20270323T100000Z', 'DUE:20270323T120000Z', 'END:VTODO',
    'END:VCALENDAR'].join('\r\n'))
  const alarms = reminderOccurrences(task, Date.parse('2027-03-23'), Date.parse('2027-03-24'))
  expect(alarms.map(a => a.triggerAt)).toEqual([Date.parse('2027-03-23T11:55:00Z')])
})

it('keeps the start of a started task when only its due time changes', () => {
  const task = fromVTodo(['BEGIN:VCALENDAR', 'VERSION:2.0', 'BEGIN:VTODO', 'UID:daily',
    'DTSTART:20270322T090000Z', 'DUE:20270322T100000Z', 'RRULE:FREQ=DAILY;COUNT=2',
    'BEGIN:VALARM', 'ACTION:DISPLAY', 'TRIGGER:-PT15M', 'END:VALARM',
    'BEGIN:VALARM', 'ACTION:DISPLAY', 'TRIGGER;RELATED=END:-PT5M', 'END:VALARM', 'END:VTODO',
    'BEGIN:VTODO', 'UID:daily', 'RECURRENCE-ID:20270323T090000Z', 'DUE:20270323T120000Z', 'END:VTODO',
    'END:VCALENDAR'].join('\r\n'))
  const alarms = reminderOccurrences(task, Date.parse('2027-03-23'), Date.parse('2027-03-24'))
  expect(alarms.map(a => a.triggerAt)).toEqual([Date.parse('2027-03-23T08:45:00Z'), Date.parse('2027-03-23T11:55:00Z')])
  for (const alarm of alarms) expect(checkOverdue(alarm, task)?.triggerAt).toBe(alarm.triggerAt)
})

it('reads supported alarms without rewriting vendor fields or unsupported components on edit', () => {
  const task = fromVTodo([
    'BEGIN:VTODO', 'UID:T', 'DTSTART:20260307T100000Z',
    'BEGIN:VALARM', 'ACTION:EMAIL', 'TRIGGER:-PT1H', 'X-KEEP:one', 'END:VALARM',
    'BEGIN:X-OTHER', 'X-KEEP:two', 'END:X-OTHER',
    'BEGIN:VALARM', 'ACTION:DISPLAY', 'TRIGGER:-PT15M', 'X-KEEP:three', 'END:VALARM',
    'END:VTODO',
  ].join('\r\n'))
  const original = structuredClone(task.unknownComponents)
  expect(taskAlarms(task).map(a => a.action)).toEqual(['EMAIL', 'DISPLAY'])
  expect(reminderOccurrences(task, now, until).map(r => r.triggerAt)).toEqual([Date.parse('2026-03-07T09:45:00Z')])
  expect(fromVTodo(serializeTask({ ...task, title: 'Edited' })).unknownComponents).toEqual(original)
})

it('a pending task reminder is overdue only while the task still has it', () => {
  const task = fromVTodo(['BEGIN:VTODO', 'UID:T', 'DUE:20260307T100000Z',
    'BEGIN:VALARM', 'ACTION:DISPLAY', 'TRIGGER;RELATED=END:PT0S', 'END:VALARM', 'END:VTODO'].join('\r\n'))
  const [pending] = reminderOccurrences(task, Date.parse('2026-03-07T09:00:00Z'), Date.parse('2026-03-08T00:00:00Z'))
  expect(checkOverdue(pending!, { ...task, title: 'Edited' })?.triggerAt).toBe(pending!.triggerAt)
  expect(checkOverdue(pending!, { ...task, status: 'completed', completed: true })).toBeNull()
  expect(checkOverdue(pending!, { ...task, due_date: null, due_ical: undefined })).toBeNull()
  expect(checkOverdue(pending!, { ...task, due_date: new Date('2026-03-07T12:00:00Z') })).toBeNull()
})

it.each([
  ['20260308', 'PT9H', '2026-03-08T13:00:00Z'],
  ['20261101', 'PT9H', '2026-11-01T14:00:00Z'],
  ['20260311', '-PT159H', '2026-03-04T14:00:00Z'],
  ['20261104', '-PT159H', '2026-10-28T13:00:00Z'],
])('keeps 09:00 local for %s with %s, including a narrow recurrence window', (day, trigger, expected) => {
  const at = Date.parse(expected)
  for (const repeat of [[], ['RRULE:FREQ=DAILY;COUNT=3']]) {
    const event = fromVEvent(['BEGIN:VEVENT', 'UID:day', `DTSTART;VALUE=DATE:${day}`, ...repeat,
      'BEGIN:VALARM', 'ACTION:DISPLAY', `TRIGGER;X-SILENTSUITE-LOCAL=TRUE:${trigger}`, 'END:VALARM', 'END:VEVENT'].join('\r\n'))
    const pending = reminderOccurrences(event, at - 1000, at + 1000)
    expect(pending.map(r => r.triggerAt)).toEqual([at])
    expect(checkOverdue(pending[0]!, event)?.triggerAt).toBe(at)
  }
})

it('keeps the elapsed duration of an imported alarm across a clock change', () => {
  const event = fromVEvent(['BEGIN:VEVENT', 'UID:import', 'DTSTART;VALUE=DATE:20260308',
    'BEGIN:VALARM', 'ACTION:DISPLAY', 'TRIGGER:PT9H', 'END:VALARM', 'END:VEVENT'].join('\r\n'))
  expect(reminderOccurrences(event, now, until).map(r => r.triggerAt)).toEqual([Date.parse('2026-03-08T14:00:00Z')])
})

it('resolves each local reminder after a calendar round trip', () => {
  const event = fromVEvent(['BEGIN:VEVENT', 'UID:daily', 'DTSTART;VALUE=DATE:20260307',
    'DTEND;VALUE=DATE:20260308', 'RRULE:FREQ=DAILY;COUNT=3', 'BEGIN:VALARM', 'ACTION:DISPLAY',
    'TRIGGER;X-SILENTSUITE-LOCAL=TRUE:PT9H', 'END:VALARM', 'END:VEVENT'].join('\r\n'))
  const saved = deserializeCalendarEvent(serializeCalendarEvent(event))
  expect(reminderOccurrences(saved, now, until).map(r => new Date(r.triggerAt).toISOString())).toEqual([
    '2026-03-07T14:00:00.000Z', '2026-03-08T13:00:00.000Z', '2026-03-09T13:00:00.000Z',
  ])
})

it('schedules only the first 16 alarms per series without dropping stored alarms', () => {
  const event = fromVEvent(['BEGIN:VEVENT', 'UID:E', 'DTSTART:20260307T100000Z', 'RRULE:FREQ=DAILY',
    ...Array.from({ length: 20 }, (_, i) => 'BEGIN:VALARM\r\nACTION:DISPLAY\r\nTRIGGER:-PT' + i + 'M\r\nEND:VALARM'),
    'END:VEVENT'].join('\r\n'))
  const reminders = reminderOccurrences(event, Date.parse('2026-03-07T09:00:00Z'), Date.parse('2026-03-07T11:00:00Z'))
  expect(reminders.map(r => r.alarmIndex)).toEqual(Array.from({ length: 16 }, (_, i) => i))
  expect(event.alarms).toHaveLength(20)
})

it('revalidates date-only due reminders, including a moved occurrence at the window boundary', () => {
  const task = fromVTodo(['BEGIN:VCALENDAR', 'VERSION:2.0', 'BEGIN:VTODO', 'UID:daily',
    'DUE;VALUE=DATE:20270322', 'RRULE:FREQ=DAILY;COUNT=2',
    'BEGIN:VALARM', 'ACTION:DISPLAY', 'TRIGGER;RELATED=END:-PT5M', 'END:VALARM', 'END:VTODO',
    'BEGIN:VTODO', 'UID:daily', 'RECURRENCE-ID;VALUE=DATE:20270323', 'DUE;VALUE=DATE:20270324', 'END:VTODO',
    'END:VCALENDAR'].join('\r\n'))
  const alarms = reminderOccurrences(task, Date.parse('2027-03-20'), Date.parse('2027-03-25'))
  expect(alarms.map(a => a.occurrence.end.getDate())).toEqual([22, 24])
  for (const alarm of alarms) expect(checkOverdue(alarm, task)?.triggerAt).toBe(alarm.triggerAt)
})

it('keeps the first reminder if a series has an invalid end date', () => {
  const event = deserializeCalendarEvent([
    'BEGIN:VCALENDAR', 'VERSION:2.0', 'BEGIN:VEVENT', 'UID:daily',
    'DTSTART;TZID=Europe/Berlin:20261201T100000', 'DTEND;TZID=Europe/Berlin:20261201T110000',
    'RRULE:FREQ=DAILY;UNTIL=2027', 'SUMMARY:Meeting',
    'BEGIN:VALARM', 'ACTION:DISPLAY', 'TRIGGER:-PT15M', 'END:VALARM',
    'END:VEVENT', 'END:VCALENDAR',
  ].join('\r\n'))
  const alarms = reminderOccurrences(event, Date.parse('2026-12-01'), Date.parse('2026-12-02'))
  expect(alarms.map(alarm => alarm.triggerAt)).toEqual([Date.parse('2026-12-01T08:45:00Z')])
  expect(checkOverdue(alarms[0]!, event)).toBeNull()
})

it('rings at a changed date’s own reminders instead of the series’', () => {
  const alarm = (trigger: string) => ['BEGIN:VALARM', 'ACTION:DISPLAY', `TRIGGER${trigger}`, 'END:VALARM']
  const changed = (day: string, ...lines: string[]) => ['BEGIN:VEVENT', 'UID:daily', `RECURRENCE-ID:202701${day}T090000Z`,
    `DTSTART:202701${day}T090000Z`, `DTEND:202701${day}T100000Z`, `SUMMARY:Changed ${day}`, ...lines, 'END:VEVENT']
  const event = fromVEvent(['BEGIN:VCALENDAR', 'VERSION:2.0', 'BEGIN:VEVENT', 'UID:daily', 'DTSTART:20270104T090000Z', 'DTEND:20270104T100000Z',
    'RRULE:FREQ=DAILY;COUNT=5', 'SUMMARY:Daily', ...alarm(':-PT15M'), 'END:VEVENT',
    ...changed('06', ...alarm(':-P1D'), ...alarm(';RELATED=END:PT0S')),
    ...changed('07'),
    ...changed('08', ...alarm(':-PT15M')),
    'END:VCALENDAR'].join('\r\n'))
  const from = Date.parse('2027-01-01')
  const rows = reminderOccurrences(event, from, Date.parse('2027-02-01')).sort((a, b) => a.triggerAt - b.triggerAt)
  expect(rows.map(r => [new Date(r.triggerAt).toISOString(), r.occurrence.title])).toEqual([
    ['2027-01-04T08:45:00.000Z', 'Daily'],
    ['2027-01-05T08:45:00.000Z', 'Daily'],
    ['2027-01-05T09:00:00.000Z', 'Changed 06'],
    ['2027-01-06T10:00:00.000Z', 'Changed 06'],
    ['2027-01-08T08:45:00.000Z', 'Changed 08'],
  ])
  expect(new Set(rows.map(r => r.id)).size).toBe(rows.length)
  // An unchanged reminder keeps the id it is already scheduled under.
  expect(rows.at(-1)!.id).toBe(`daily_${Date.parse('2027-01-08T09:00:00Z')}_-PT15M`)
  for (const row of rows) expect(checkOverdue(row, event)).toEqual(row)
  // A reminder scheduled from the series before the date got its own is no longer due.
  const before = reminderOccurrences({ ...event, overrides: undefined }, from, Date.parse('2027-02-01'))
  expect(before.map(r => checkOverdue(r, event)?.occurrence.title)).toEqual(['Daily', 'Daily', undefined, undefined, 'Changed 08'])
})

it.each([
  ['alone', ['20270103T120000Z'], ['20270103T120000Z']],
  ['without the other reminder', ['-PT15M', '20270103T120000Z'], ['20270103T120000Z']],
  ['in another order', ['-PT15M', '20270103T120000Z'], ['20270103T120000Z', '-PT15M']],
])('rings once for a fixed time that a changed date repeats %s', (_, series, own) => {
  const alarms = (triggers: string[]) => triggers.flatMap(trigger =>
    ['BEGIN:VALARM', 'ACTION:DISPLAY', `TRIGGER${trigger.startsWith('2') ? ';VALUE=DATE-TIME' : ''}:${trigger}`, 'END:VALARM'])
  const event = fromVEvent(['BEGIN:VCALENDAR', 'VERSION:2.0', 'BEGIN:VEVENT', 'UID:daily', 'DTSTART:20270104T090000Z', 'RRULE:FREQ=DAILY;COUNT=5',
    'SUMMARY:Daily', ...alarms(series), 'END:VEVENT', 'BEGIN:VEVENT', 'UID:daily', 'RECURRENCE-ID:20270106T090000Z', 'DTSTART:20270106T110000Z',
    'SUMMARY:Daily', ...alarms(own), 'END:VEVENT', 'END:VCALENDAR'].join('\r\n'))
  const rows = reminderOccurrences(event, Date.parse('2027-01-01'), Date.parse('2027-02-01'))
  expect(rows.filter(r => r.triggerAt === Date.parse('2027-01-03T12:00:00Z'))).toHaveLength(1)
})

it('reminds of every extra date of an event without a repeat rule', () => {
  const event = fromVEvent(['BEGIN:VCALENDAR', 'VERSION:2.0', 'BEGIN:VEVENT', 'UID:course', 'DTSTART:20270104T090000Z', 'DTEND:20270104T100000Z',
    'RDATE:20270106T090000Z,20270108T090000Z', 'SUMMARY:Course', 'BEGIN:VALARM', 'ACTION:DISPLAY', 'TRIGGER:-PT15M', 'END:VALARM',
    'END:VEVENT', 'END:VCALENDAR'].join('\r\n'))
  const rows = reminderOccurrences(event, Date.parse('2027-01-05'), Date.parse('2027-02-01'))
  expect(rows.map(r => new Date(r.triggerAt).toISOString())).toEqual(['2027-01-06T08:45:00.000Z', '2027-01-08T08:45:00.000Z'])
  for (const row of rows) expect(checkOverdue(row, event)?.triggerAt).toBe(row.triggerAt)
})

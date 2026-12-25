import { afterAll, expect, it } from 'vitest'
import vectors from '../../fixtures/reminders.json'
import { fromVEvent } from './calendar-event.js'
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

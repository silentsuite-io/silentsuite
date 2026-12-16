import { afterAll, expect, it } from 'vitest'
import vectors from '../../fixtures/reminders.json'
import { fromVEvent } from './calendar-event.js'
import { fromVTodo, serializeTask } from './task.js'
import { cancelledReminderIds, reminderOccurrences, taskAlarms } from './reminders.js'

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

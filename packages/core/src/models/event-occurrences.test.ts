import { expect, it } from 'vitest'
import { deserializeCalendarEvent } from './calendar-event.js'
import { expandEventsForRange, expandGridEventsForRange } from './event-occurrences.js'

it('keeps neighbouring events when a series has an invalid end date', () => {
  const good = deserializeCalendarEvent([
    'BEGIN:VCALENDAR', 'VERSION:2.0', 'BEGIN:VEVENT', 'UID:good',
    'DTSTART;TZID=Europe/Berlin:20261201T100000', 'DTEND;TZID=Europe/Berlin:20261201T110000',
    'SUMMARY:Meeting', 'END:VEVENT', 'END:VCALENDAR',
  ].join('\r\n'))
  const range = { start: new Date('2026-12-01'), end: new Date('2026-12-02') }
  const input = [{ ...good, id: 'broken', recurrenceRule: 'FREQ=DAILY;UNTIL=2027' }, good]
  const expected = expandEventsForRange([good], range)
  expect(expected).toHaveLength(1)
  expect(expandGridEventsForRange(input, range)).toEqual({ events: expected, droppedCount: 1 })
  expect(expandEventsForRange(input, range)).toEqual(expected)
})

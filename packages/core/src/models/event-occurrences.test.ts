import { expect, it } from 'vitest'
import { deserializeCalendarEvent } from './calendar-event.js'
import { expandEventsForRange, expandGridEventsForRange } from './event-occurrences.js'

it('keeps noon when a timed override inherits a day across a skipped midnight', () => {
  const previous = process.env.TZ
  try {
    process.env.TZ = 'America/Santiago'
    const event = deserializeCalendarEvent([
      'BEGIN:VCALENDAR', 'VERSION:2.0', 'BEGIN:VEVENT', 'UID:day',
      'DTSTART;VALUE=DATE:20260830', 'DURATION:P1D', 'RRULE:FREQ=WEEKLY', 'END:VEVENT',
      'BEGIN:VEVENT', 'UID:day', 'RECURRENCE-ID;VALUE=DATE:20260906', 'DTSTART:20260906T120000',
      'END:VEVENT', 'END:VCALENDAR',
    ].join('\r\n'))
    const shown = expandEventsForRange([event], { start: new Date(2026, 8, 6), end: new Date(2026, 8, 7) })
    expect(shown).toHaveLength(1)
    expect(shown[0]!.startDate).toEqual(new Date(2026, 8, 6, 12))
    expect(shown[0]!.endDate).toEqual(new Date(2026, 8, 7, 12))
  } finally {
    if (previous === undefined) delete process.env.TZ
    else process.env.TZ = previous
  }
})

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

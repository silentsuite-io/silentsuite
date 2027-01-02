import { expect, it } from 'vitest'
import { deserializeCalendarEvent } from './calendar-event.js'
import { expandEventsForRange, expandGridEventsForRange, overriddenOccurrence } from './event-occurrences.js'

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

const item = (...lines: string[]) => deserializeCalendarEvent(['BEGIN:VCALENDAR', 'VERSION:2.0', ...lines, 'END:VCALENDAR'].join('\r\n'))
const starts = (event: ReturnType<typeof item>, start = '2027-01-01', end = '2027-02-01') => {
  const range = { start: new Date(start), end: new Date(end) }
  const shown = expandGridEventsForRange([event], range).events
  expect(expandEventsForRange([event], range)).toEqual(shown)
  return shown.map(({ startDate, endDate, title }) => `${startDate.toISOString()} ${(+endDate - +startDate) / 60000} ${title}`)
}

it('shows the extra dates of an event without a repeat rule', () => {
  const event = item('BEGIN:VEVENT', 'UID:course', 'DTSTART:20270104T090000Z', 'DTEND:20270104T100000Z',
    'RDATE:20270108T090000Z,20270106T090000Z', 'RDATE;TZID=Europe/Berlin:20270112T100000', 'EXDATE:20270108T090000Z',
    'SUMMARY:Course', 'END:VEVENT')
  expect(starts(event)).toEqual(['2027-01-04T09:00:00.000Z 60 Course', '2027-01-06T09:00:00.000Z 60 Course', '2027-01-12T09:00:00.000Z 60 Course'])
  const [first, second] = expandEventsForRange([event], { start: new Date('2027-01-01'), end: new Date('2027-02-01') })
  expect(second).toMatchObject({ masterId: event.id, isRecurring: true, instanceDate: new Date('2027-01-06T09:00:00Z') })
  expect(first!.id).not.toBe(second!.id)
  expect(starts(event, '2027-01-05', '2027-01-07')).toHaveLength(1)
})

it('shows extra dates next to those of a repeat rule, once each', () => {
  const event = item('BEGIN:VEVENT', 'UID:weekly', 'DTSTART;VALUE=DATE:20270104', 'RRULE:FREQ=WEEKLY;COUNT=2',
    'RDATE;VALUE=DATE:20270107,20270111', 'SUMMARY:Weekly', 'END:VEVENT')
  const shown = expandEventsForRange([event], { start: new Date(2027, 0, 1), end: new Date(2027, 1, 1) })
  expect(shown.map(e => e.startDate)).toEqual([new Date(2027, 0, 4), new Date(2027, 0, 7), new Date(2027, 0, 11)])
})

it('shows the changed version of an extra date', () => {
  const event = item('BEGIN:VEVENT', 'UID:course', 'DTSTART:20270104T090000Z', 'DTEND:20270104T100000Z', 'RDATE:20270106T090000Z',
    'SUMMARY:Course', 'END:VEVENT', 'BEGIN:VEVENT', 'UID:course', 'RECURRENCE-ID:20270106T090000Z', 'DTSTART:20270106T140000Z',
    'DTEND:20270106T160000Z', 'SUMMARY:Moved', 'END:VEVENT')
  expect(starts(event)).toEqual(['2027-01-04T09:00:00.000Z 60 Course', '2027-01-06T14:00:00.000Z 120 Moved'])
})

it('opens a changed date with its own reminders', () => {
  const alarm = (trigger: string) => ['BEGIN:VALARM', 'ACTION:DISPLAY', `TRIGGER:${trigger}`, 'END:VALARM']
  const event = item('BEGIN:VEVENT', 'UID:daily', 'DTSTART:20270104T090000Z', 'DTEND:20270104T100000Z', 'RRULE:FREQ=DAILY;COUNT=4',
    'SUMMARY:Daily', ...alarm('-PT15M'), 'END:VEVENT',
    'BEGIN:VEVENT', 'UID:daily', 'RECURRENCE-ID:20270105T090000Z', 'DTSTART:20270105T090000Z', 'SUMMARY:Daily', ...alarm('-P1D'), 'END:VEVENT',
    'BEGIN:VEVENT', 'UID:daily', 'RECURRENCE-ID:20270106T090000Z', 'DTSTART:20270106T090000Z', 'SUMMARY:Daily', 'END:VEVENT',
    'BEGIN:VEVENT', 'UID:daily', 'RECURRENCE-ID:20270107T090000Z', 'DTSTART:20270107T110000Z', 'END:VEVENT')
  const triggers = (day: string) => overriddenOccurrence(event, new Date(`2027-01-${day}T09:00:00Z`))?.alarms.map(a => a.trigger)
  expect(triggers('05')).toEqual(['-P1D'])
  expect(triggers('06')).toEqual([])
  // Only the time is stored for this date; everything else is the series'.
  expect(triggers('07')).toEqual(['-PT15M'])
})

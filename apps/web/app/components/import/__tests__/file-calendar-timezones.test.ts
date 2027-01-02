import { describe, expect, it } from 'vitest'
import { parseVCalendar, serializeCalendarEvent, deserializeCalendarEvent, expandEventRecurrence } from '@silentsuite/core'
import { vEventToImportEvent } from '../import-mappers'

function imported(text: string) {
  const payload = vEventToImportEvent(parseVCalendar(text)[0]!, 'calendar')
  const now = new Date('2026-11-17T00:00:00Z')
  return serializeCalendarEvent({ ...payload, id: 'item', uid: payload.uid ?? 'item', created: now, updated: now })
}

describe('file time zone preservation', () => {
  const definition = (id: string, offset = '+0100') => [
    'BEGIN:VTIMEZONE', `TZID:${id}`, 'BEGIN:STANDARD', 'DTSTART:19701025T030000',
    'TZOFFSETFROM:+0200', `TZOFFSETTO:${offset}`, 'END:STANDARD', 'END:VTIMEZONE',
  ].join('\r\n')
  const meeting = (uid: string, zone: string) => [
    'BEGIN:VEVENT', `UID:${uid}`, `DTSTART;TZID=${zone}:20261117T100000`,
    `DTEND;TZID=${zone}:20261117T110000`, 'END:VEVENT',
  ].join('\r\n')

  it('stores one referenced definition per event when a file repeats a zone 360 times', () => {
    const zone = definition('Europe/Berlin')
    const file = ['BEGIN:VCALENDAR', ...Array(360).fill(zone), definition('Custom/Unused'),
      meeting('one', 'Europe/Berlin'), meeting('two', 'Europe/Berlin'), 'END:VCALENDAR'].join('\r\n')
    expect(parseVCalendar(file).map(event => event.vtimezones?.length)).toEqual([1, 1])
    expect(imported(file).match(/BEGIN:VTIMEZONE/g)).toHaveLength(1)
  })

  it('prefers both seasonal rules for Berlin and keeps the first custom definition used by an override', () => {
    const winter = definition('Europe/Berlin')
    const both = winter.replace('END:VTIMEZONE', ['BEGIN:DAYLIGHT', 'DTSTART:19700329T020000',
      'TZOFFSETFROM:+0100', 'TZOFFSETTO:+0200', 'END:DAYLIGHT', 'END:VTIMEZONE'].join('\r\n'))
    // An offset no known zone uses, so the definition has to stay with the event.
    const custom = definition('Custom/Work', '+0117')
    const override = meeting('one', 'Custom/Work').replace('UID:one', 'UID:one\r\nRECURRENCE-ID;TZID=Europe/Berlin:20261117T100000')
    const file = ['BEGIN:VCALENDAR', winter, custom, both, definition('Custom/Work', '+0300'), winter,
      meeting('one', 'Europe/Berlin'), override, 'END:VCALENDAR'].join('\r\n')
    expect(parseVCalendar(file)[0]?.vtimezones?.map(block => block.join('\r\n'))).toEqual([both, custom])
  })

  describe('a zone with a name of its own', () => {
    const seasonal = (winter: string, summer: string, standard: string, daylight: string, start = '1601') => [
      'BEGIN:VTIMEZONE', 'TZID:Customized Time Zone', 'BEGIN:STANDARD', `DTSTART:${start}1028T${standard.slice(0, 6)}`, `TZOFFSETFROM:${summer}`, `TZOFFSETTO:${winter}`,
      `RRULE:${standard.slice(7)}`, 'END:STANDARD', 'BEGIN:DAYLIGHT', `DTSTART:${start}0325T${daylight.slice(0, 6)}`, `TZOFFSETFROM:${winter}`, `TZOFFSETTO:${summer}`,
      `RRULE:${daylight.slice(7)}`, 'END:DAYLIGHT', 'END:VTIMEZONE',
    ].join('\r\n')
    const europe = seasonal('+0100', '+0200', '030000 FREQ=YEARLY;BYDAY=-1SU;BYMONTH=10', '020000 FREQ=YEARLY;BYDAY=-1SU;BYMONTH=3')
    const weekly = (zone: string, first: string) => ['BEGIN:VCALENDAR', zone, 'BEGIN:VEVENT', 'UID:weekly',
      `DTSTART;TZID=Customized Time Zone:${first}T090000`, `DTEND;TZID=Customized Time Zone:${first}T100000`, 'RRULE:FREQ=WEEKLY;COUNT=3',
      `EXDATE;TZID=Customized Time Zone:20300101T090000`, 'END:VEVENT', 'END:VCALENDAR'].join('\r\n')
    const starts = (text: string, from: string, to: string) => expandEventRecurrence(deserializeCalendarEvent(text), { start: new Date(from), end: new Date(to) }).map(date => date.toISOString())

    it('keeps the hour of a weekly event when the clocks change', () => {
      const saved = imported(weekly(europe, '20260322'))
      expect(saved).not.toContain('Customized Time Zone')
      expect(starts(saved, '2026-03-21Z', '2026-04-06Z')).toEqual(['2026-03-22T08:00:00.000Z', '2026-03-29T07:00:00.000Z', '2026-04-05T07:00:00.000Z'])
    })

    it('follows rules of the southern half of the year', () => {
      const auckland = seasonal('+1200', '+1300', '030000 FREQ=YEARLY;BYDAY=1SU;BYMONTH=4', '020000 FREQ=YEARLY;BYDAY=-1SU;BYMONTH=9')
      expect(starts(imported(weekly(auckland, '20260329')), '2026-03-27Z', '2026-04-13Z'))
        .toEqual(['2026-03-28T20:00:00.000Z', '2026-04-04T21:00:00.000Z', '2026-04-11T21:00:00.000Z'])
    })

    it('looks at the rules in the years of the extra dates too', () => {
      // Los Angeles and Tijuana had the same rules in 2006, but not in March 2007.
      const part = (kind: string, start: string, from: string, to: string, rule: string) => [`BEGIN:${kind}`, `DTSTART:${start}T020000`,
        `TZOFFSETFROM:${from}`, `TZOFFSETTO:${to}`, `RRULE:FREQ=YEARLY;${rule}`, `END:${kind}`]
      const pacific = ['BEGIN:VTIMEZONE', 'TZID:Customized Time Zone',
        ...part('DAYLIGHT', '19870405', '-0800', '-0700', 'BYMONTH=4;BYDAY=1SU;UNTIL=20060402T100000Z'),
        ...part('STANDARD', '19871025', '-0700', '-0800', 'BYMONTH=10;BYDAY=-1SU;UNTIL=20061029T090000Z'),
        ...part('DAYLIGHT', '20070311', '-0800', '-0700', 'BYMONTH=3;BYDAY=2SU'),
        ...part('STANDARD', '20071104', '-0700', '-0800', 'BYMONTH=11;BYDAY=1SU'), 'END:VTIMEZONE'].join('\r\n')
      const saved = imported(['BEGIN:VCALENDAR', pacific, 'BEGIN:VEVENT', 'UID:extra', 'DTSTART;TZID=Customized Time Zone:20060320T090000',
        'DTEND;TZID=Customized Time Zone:20060320T100000', 'RDATE;TZID=Customized Time Zone:20070320T090000', 'END:VEVENT', 'END:VCALENDAR'].join('\r\n'))
      expect(starts(saved, '2006-03-19Z', '2007-03-22Z')).toEqual(['2006-03-20T17:00:00.000Z', '2007-03-20T16:00:00.000Z'])
    })

    it('reads a fixed offset', () => {
      const saved = imported(weekly(['BEGIN:VTIMEZONE', 'TZID:Customized Time Zone', 'BEGIN:STANDARD', 'DTSTART:16010101T000000',
        'TZOFFSETFROM:+0200', 'TZOFFSETTO:+0200', 'END:STANDARD', 'END:VTIMEZONE'].join('\r\n'), '20260322'))
      expect(starts(saved, '2026-03-21Z', '2026-04-06Z')).toEqual(['2026-03-22T07:00:00.000Z', '2026-03-29T07:00:00.000Z', '2026-04-05T07:00:00.000Z'])
    })

    it.each([
      ['rules that no known zone follows', europe.replace('BYMONTH=3', 'BYMONTH=6')],
      ['a rule this reader does not understand', europe.replace('FREQ=YEARLY;BYDAY=-1SU;BYMONTH=3', 'FREQ=MONTHLY;BYDAY=-1SU')],
    ])('keeps the name and the definition for %s', (_, zone) => {
      const saved = imported(weekly(zone, '20260322'))
      expect(saved).toContain('DTSTART;TZID=Customized Time Zone:20260322T090000')
      expect(saved).toContain(zone)
    })
  })

  it('maps undefined Windows references, including recurrence dates, to IANA', () => {
    const saved = imported(['BEGIN:VCALENDAR', 'BEGIN:VEVENT', 'UID:zone', 'DTSTART;TZID=W. Europe Standard Time:20261117T100000', 'DTEND;TZID=W. Europe Standard Time:20261117T110000',
      'EXDATE;TZID=W. Europe Standard Time:20261118T100000', 'RDATE;TZID=W. Europe Standard Time:20261119T100000', 'END:VEVENT', 'END:VCALENDAR'].join('\r\n'))
    expect(saved).not.toContain('W. Europe Standard Time')
    expect(saved).toContain('DTSTART;TZID=Europe/Berlin:20261117T100000')
    expect(saved).toContain('RDATE;TZID=Europe/Berlin:20261119T100000')
  })

  it('carries the definition of a quoted custom zone through file import and title editing', () => {
    const zone = '(UTC+01:00) Amsterdam, Berlin; custom'
    const definition = ['BEGIN:VTIMEZONE', `TZID:${zone}`, 'END:VTIMEZONE'].join('\r\n')
    const saved = imported(['BEGIN:VCALENDAR', definition, 'BEGIN:VEVENT', 'UID:custom', `DTSTART;TZID="${zone}":20261117T100000`, `DTEND;TZID="${zone}":20261117T110000`, 'END:VEVENT', 'END:VCALENDAR'].join('\r\n'))
    expect(saved).toContain(definition)
    const edited = serializeCalendarEvent({ ...deserializeCalendarEvent(saved), title: 'New title' })
    expect(edited).toContain(`DTSTART;TZID="${zone}":20261117T100000`)
    expect(edited).toContain(definition)
  })
  it.each(['Custom/Absent', 'bad"zone', 'bad\u0001zone', 'bad\u007fzone'])('refuses %s while retaining valid siblings', (zone) => {
    const parsed = parseVCalendar(['BEGIN:VCALENDAR', 'BEGIN:VEVENT', 'UID:bad', `DTSTART;TZID=${zone}:20261117T100000`, 'END:VEVENT',
      'BEGIN:VEVENT', 'UID:good', 'DTSTART:20261117T100000Z', 'END:VEVENT', 'END:VCALENDAR'].join('\r\n'))
    expect(parsed).toHaveLength(2)
    expect(vEventToImportEvent(parsed[0]!, 'calendar')).toHaveProperty('importError')
    expect(vEventToImportEvent(parsed[1]!, 'calendar')).not.toHaveProperty('importError')
  })

  it('rejects an undefined zone appearing only on RDATE', () => {
    const [event] = parseVCalendar('BEGIN:VCALENDAR\r\nBEGIN:VEVENT\r\nUID:bad-rdate\r\nDTSTART:20261117T100000Z\r\nRDATE;TZID=Custom/Absent:20261118T100000\r\nEND:VEVENT\r\nEND:VCALENDAR')
    expect(vEventToImportEvent(event!, 'calendar')).toHaveProperty('importError')
  })

})

it('keeps valid siblings in a guided import when a zoned date lacks seconds', async () => {
  const { qualifyCalendarFile } = await import('../calendar-matches')
  const parsed = parseVCalendar(['BEGIN:VCALENDAR', 'BEGIN:VEVENT', 'UID:bad',
    'DTSTART;TZID=Europe/Berlin:20261117T1000', 'END:VEVENT', 'BEGIN:VEVENT', 'UID:good',
    'DTSTART:20261117T100000Z', 'END:VEVENT', 'END:VCALENDAR'].join('\r\n'))
  const events = await qualifyCalendarFile(parsed, 'meetings.ics', 'Meetings')
  expect(events[0]?.importError).toBeTruthy()
  expect(events[1]?.uid).toBe('good')
  expect(events[1]?.importError).toBeUndefined()
})

import { describe, expect, it } from 'vitest';
import {
  deserializeCalendarEvent, expandEventRecurrence, movedSeriesTimes, recurrenceMovedWith, serializeCalendarEvent, shiftRecurrenceExclusions,
} from './calendar-event.js';
import type { CalendarEvent } from './calendar-event.js';
import { overridesMovedWith } from './event-invitation.js';

const DAY = 86_400_000;
const year = { start: new Date('2025-12-01T00:00:00Z'), end: new Date('2027-06-01T00:00:00Z') };

function series(recurrenceRule: string, start: string, overrides?: Partial<CalendarEvent>): CalendarEvent {
  const startDate = new Date(`${start}T09:00:00Z`);
  return {
    id: 'series', uid: 'series', title: 'Series', description: '', location: '', startDate, endDate: new Date(+startDate + DAY / 24),
    allDay: false, recurrenceRule, exceptions: [], alarms: [], timezone: 'UTC', created: startDate, updated: startDate, ...overrides,
  };
}

/** "All events" as the editor saves it: the series start takes the days and time the occurrence moved by. */
function moveAll(before: CalendarEvent, slot: Date, to: Date): CalendarEvent {
  const shift = +to - +slot;
  const after = { ...before, startDate: new Date(+before.startDate + shift), endDate: new Date(+before.endDate + shift) };
  const move = recurrenceMovedWith(before, after, slot);
  return {
    ...after,
    exceptions: shiftRecurrenceExclusions(before, before, after, before.exceptions, move),
    ...overridesMovedWith(before, after, move),
    ...(move ? movedSeriesTimes(after, move) : {}),
  };
}

const at = (day: string) => new Date(`${day}T09:00:00Z`);
const days = (event: CalendarEvent, range = year) => expandEventRecurrence(event, range).map((date) => date.toISOString().slice(0, 10));
const inSummer = (dates: string[]) => dates.map((date) => `2026-${date}`);

describe('one weekday of a weekly series moves', () => {
  // 1 June 2026 is a Monday.
  it.each([
    ['Wednesday to Thursday', 'COUNT=9', '06-10', '06-11', 'MO,TH,FR;COUNT=9', ['06-01', '06-04', '06-05', '06-08', '06-11', '06-12', '06-15', '06-18', '06-19']],
    ['the last date, to the next day', 'UNTIL=20260610T090000Z', '06-10', '06-11', 'MO,TH,FR;UNTIL=20260611T090000Z', ['06-01', '06-04', '06-05', '06-08', '06-11']],
    ['a day before the last date', 'UNTIL=20260615T235959Z', '06-10', '06-11', 'MO,TH,FR;UNTIL=20260615T235959Z', ['06-01', '06-04', '06-05', '06-08', '06-11', '06-12', '06-15']],
    // Mondays go to Saturday, so Wednesday is the first date.
    ['the first day, behind the others', 'UNTIL=20260612T235959Z', '06-08', '06-13', 'SA,WE,FR;UNTIL=20260613T235959Z', ['06-03', '06-05', '06-06', '06-10', '06-12', '06-13']],
    // Three weeks of three dates become three weeks of two; with a number of dates it keeps that number.
    ['Wednesday onto Friday, to an end date', 'UNTIL=20260619T235959Z', '06-10', '06-12', 'MO,FR;UNTIL=20260619T235959Z', ['06-01', '06-05', '06-08', '06-12', '06-15', '06-19']],
    ['Wednesday onto Friday, for a number of dates', 'COUNT=5', '06-10', '06-12', 'MO,FR;COUNT=5', ['06-01', '06-05', '06-08', '06-12', '06-15']],
  ])('%s', (_name, end, slot, to, rule, expected) => {
    const moved = moveAll(series(`FREQ=WEEKLY;BYDAY=MO,WE,FR;${end}`, '2026-06-01'), at(`2026-${slot}`), at(`2026-${to}`));
    expect(moved.recurrenceRule).toBe(`FREQ=WEEKLY;BYDAY=${rule}`);
    expect(days(moved)).toEqual(inSummer(expected));
    expect(moved.startDate).toEqual(at(days(moved)[0]!));
  });

  it('Friday to the next Tuesday: the other dates stay and no Tuesday appears in the first week', () => {
    const moved = moveAll(series('FREQ=WEEKLY;BYDAY=MO,WE,FR;COUNT=6', '2026-06-01'), at('2026-06-05'), at('2026-06-09'));
    expect(days(moved)).toEqual(inSummer(['06-01', '06-03', '06-08', '06-09', '06-10', '06-16']));
  });

  it('Sunday to Monday every two weeks: the Fridays stay, and the Monday is the one after its Sunday', () => {
    const moved = moveAll(series('FREQ=WEEKLY;INTERVAL=2;BYDAY=FR,SU', '2026-06-05'), at('2026-06-21'), at('2026-06-22'));
    expect(moved.recurrenceRule).toBe('FREQ=WEEKLY;INTERVAL=2;BYDAY=FR,MO;WKST=FR');
    expect(days(moved).slice(0, 6)).toEqual(inSummer(['06-05', '06-08', '06-19', '06-22', '07-03', '07-06']));
  });

  it('every two weeks, too far apart for one rule: the date is where it was dropped and the others follow by a week', () => {
    const moved = moveAll(series('FREQ=WEEKLY;INTERVAL=2;BYDAY=MO,WE,FR', '2026-06-01'), at('2026-06-19'), at('2026-06-23'));
    expect(moved.recurrenceRule).toBe('FREQ=WEEKLY;INTERVAL=2;BYDAY=MO,WE,TU');
    expect(days(moved).slice(0, 6)).toEqual(inSummer(['06-08', '06-09', '06-10', '06-22', '06-23', '06-24']));
  });

  it('the week start of the rule decides which week a Sunday belongs to', () => {
    const moved = moveAll(series('FREQ=WEEKLY;INTERVAL=2;BYDAY=SU,WE;WKST=SU', '2026-06-07'), at('2026-06-07'), at('2026-06-08'));
    expect(moved.recurrenceRule).toBe('FREQ=WEEKLY;INTERVAL=2;BYDAY=MO,WE;WKST=SU');
    expect(days(moved).slice(0, 4)).toEqual(inSummer(['06-08', '06-10', '06-22', '06-24']));
  });

  it('a daily rule on workdays changes only the moved one', () => {
    const moved = moveAll(series('FREQ=DAILY;BYDAY=MO,TU,WE,TH,FR;COUNT=6', '2026-06-01'), at('2026-06-03'), at('2026-06-06'));
    expect(moved.recurrenceRule).toBe('FREQ=DAILY;BYDAY=MO,TU,SA,TH,FR;COUNT=6');
    expect(days(moved)).toEqual(inSummer(['06-01', '06-02', '06-04', '06-05', '06-06', '06-08']));
  });

  it('has exactly the old dates, with those of one weekday moved', () => {
    const weekday = (date: string) => new Date(`${date}T00:00:00Z`).getUTCDay();
    const starts = ['2026-06-01', '2026-06-04'];
    for (const byday of ['MO,WE,FR', 'FR,SU', 'SU,MO,TU']) {
      for (const end of ['UNTIL=20260625T120000Z', 'COUNT=7', '']) {
        for (const head of ['FREQ=WEEKLY', 'FREQ=WEEKLY;INTERVAL=2', 'FREQ=WEEKLY;WKST=SU']) {
          for (const first of starts) {
            const probe = series(`${head};BYDAY=${byday}`, first);
            const start = days(probe).find((date) => date > first)!; // A real date of the rule.
            const before = series([head, `BYDAY=${byday}`, end].filter(Boolean).join(';'), start);
            const old = days(before);
            for (const slot of old.slice(1, 3)) {
              for (const by of [-9, -3, -1, 1, 4, 10]) {
                const label = `${before.recurrenceRule} from ${start}: ${slot} by ${by}`;
                const moved = moveAll(before, at(slot), new Date(+at(slot) + by * DAY));
                const target = new Date(+at(slot) + by * DAY).toISOString().slice(0, 10);
                const got = days(moved);
                expect(got, label).toContain(target);
                expect(got[0], label).toBe(moved.startDate.toISOString().slice(0, 10));
                const image = [...new Set(old.map((date) => weekday(date) === weekday(slot)
                  ? new Date(+at(date) + by * DAY).toISOString().slice(0, 10) : date))].sort();
                if (head.includes('INTERVAL')) {
                  // The others may have to follow by whole weeks; days that fall together leave fewer dates before an end date.
                  const merged = old.some((date) => weekday(date) === weekday(target) && weekday(date) !== weekday(slot));
                  if (end.startsWith('COUNT') || (end && !merged)) expect(got, label).toHaveLength(old.length);
                } else if (end.startsWith('UNTIL')) expect(got, label).toEqual(image);
                else if (end) {
                  expect(got.slice(0, image.length), label).toEqual(image);
                  expect(got, label).toHaveLength(old.length);
                } else expect(got.slice(0, 40), label).toEqual(image.slice(0, 40));
              }
            }
          }
        }
      }
    }
  }, 30_000);
});

describe('a monthly or yearly series moves', () => {
  it.each([
    ['day 10 to day 12', 'FREQ=MONTHLY;BYMONTHDAY=10', '2026-01-10', '2026-03-10', '2026-03-12', 'FREQ=MONTHLY;BYMONTHDAY=12', ['2026-01-12', '2026-02-12', '2026-03-12']],
    ['one of two days', 'FREQ=MONTHLY;BYMONTHDAY=10,20', '2026-01-10', '2026-03-10', '2026-03-12', 'FREQ=MONTHLY;BYMONTHDAY=12,20', ['2026-01-12', '2026-01-20', '2026-02-12']],
    ['the last day to the day before', 'FREQ=MONTHLY;BYMONTHDAY=-1', '2026-01-31', '2026-02-28', '2026-02-27', 'FREQ=MONTHLY;BYMONTHDAY=-2', ['2026-01-30', '2026-02-27', '2026-03-30']],
    ['the last day to a day in the middle', 'FREQ=MONTHLY;BYMONTHDAY=-1', '2026-01-31', '2026-02-28', '2026-02-10', 'FREQ=MONTHLY;BYMONTHDAY=10', ['2026-01-10', '2026-02-10', '2026-03-10']],
    ['the start date, over the end of a short month', 'FREQ=MONTHLY', '2026-01-28', '2026-02-28', '2026-03-02', 'FREQ=MONTHLY', ['2026-02-02', '2026-03-02', '2026-04-02']],
    ['the second Tuesday to the Wednesday after', 'FREQ=MONTHLY;BYDAY=2TU', '2026-01-13', '2026-03-10', '2026-03-11', 'FREQ=MONTHLY;BYDAY=2WE', ['2026-01-14', '2026-02-11', '2026-03-11']],
    ['the second Tuesday, spelled with a position', 'FREQ=MONTHLY;BYDAY=TU;BYSETPOS=2', '2026-01-13', '2026-03-10', '2026-03-18', 'FREQ=MONTHLY;BYDAY=WE;BYSETPOS=3', ['2026-01-21', '2026-02-18', '2026-03-18']],
    ['the last Friday to the last Saturday', 'FREQ=MONTHLY;BYDAY=-1FR', '2026-01-30', '2026-03-27', '2026-03-28', 'FREQ=MONTHLY;BYDAY=-1SA', ['2026-01-31', '2026-02-28', '2026-03-28']],
    ['the last Friday to a day that is not a last one', 'FREQ=MONTHLY;BYDAY=-1FR', '2026-01-30', '2026-03-27', '2026-03-23', 'FREQ=MONTHLY;BYDAY=4MO', ['2026-01-26', '2026-02-23', '2026-03-23']],
    ['the fourth Friday to a fifth weekday', 'FREQ=MONTHLY;BYDAY=4FR', '2026-01-23', '2026-03-27', '2026-03-30', 'FREQ=MONTHLY;BYDAY=-1MO', ['2026-01-26', '2026-02-23', '2026-03-30']],
    ['one of two weekdays', 'FREQ=MONTHLY;BYDAY=1TU,3TU', '2026-01-06', '2026-02-17', '2026-02-19', 'FREQ=MONTHLY;BYDAY=1TU,3TH', ['2026-01-06', '2026-01-15', '2026-02-03']],
    ['a yearly date over a month', 'FREQ=YEARLY;BYMONTH=3;BYMONTHDAY=31', '2026-03-31', '2026-03-31', '2026-04-02', 'FREQ=YEARLY;BYMONTH=4;BYMONTHDAY=2', ['2026-04-02', '2027-04-02']],
    ['a yearly weekday', 'FREQ=YEARLY;BYMONTH=5;BYDAY=2SU', '2026-05-10', '2027-05-09', '2027-05-10', 'FREQ=YEARLY;BYMONTH=5;BYDAY=2MO', ['2026-05-11', '2027-05-10']],
  ])('%s', (_name, rule, start, slot, to, expectedRule, expected) => {
    const moved = moveAll(series(rule, start), at(slot), at(to));
    expect(moved.recurrenceRule).toBe(expectedRule);
    expect(days(moved).slice(0, expected.length)).toEqual(expected);
    expect(moved.startDate).toEqual(at(expected[0]!));
  });

  it.each([
    ['UNTIL=20260310T090000Z', '2026-01-13', 3],
    ['UNTIL=20260407T235959Z', '2026-01-13', 3],
    ['COUNT=3', '2026-01-13', 3],
  ])('the second Tuesday to a Wednesday keeps the number of dates with %s', (end, start, count) => {
    const before = series(`FREQ=MONTHLY;BYDAY=2TU;${end}`, start);
    expect(days(before)).toHaveLength(count);
    expect(days(moveAll(before, at('2026-02-10'), at('2026-02-11')))).toEqual(['2026-01-14', '2026-02-11', '2026-03-11']);
  });

  it('removed dates go to the new day of their own month', () => {
    // In September 2026 the second Wednesday is a day later than the second Tuesday, in July six days earlier.
    const before = series('FREQ=MONTHLY;BYDAY=2TU;COUNT=9', '2026-01-13', { exceptions: [at('2026-07-14')] });
    const moved = moveAll(before, at('2026-02-10'), at('2026-02-11'));
    expect(moved.exceptions).toEqual([at('2026-07-08')]);
    expect(days(moved)).toHaveLength(8);
  });

  it.each([
    ['the last working day', 'FREQ=MONTHLY;BYDAY=MO,TU,WE,TH,FR;BYSETPOS=-1', '2026-01-30'],
    ['several month days with a position', 'FREQ=MONTHLY;BYMONTHDAY=10,20;BYSETPOS=1', '2026-01-10'],
    ['every Friday the 13th', 'FREQ=MONTHLY;BYDAY=FR;BYMONTHDAY=13', '2026-02-13'],
    ['every Tuesday of a month', 'FREQ=MONTHLY;BYDAY=TU', '2026-01-06'],
    ['a week of the year', 'FREQ=YEARLY;BYWEEKNO=20;BYDAY=MO', '2026-05-11'],
    ['a position in several months, moved to another month', 'FREQ=YEARLY;BYMONTH=1,7;BYMONTHDAY=31', '2026-01-31'],
  ])('control: %s has no single new meaning and keeps its rule', (_name, rule, start) => {
    const moved = moveAll(series(rule, start), at(start), new Date(+at(start) + DAY));
    expect(moved.recurrenceRule).toBe(rule);
    expect(moved.startDate).toEqual(new Date(+at(start) + DAY));
  });
});

describe('removed and changed dates when one weekday moves', () => {
  const item = (...rest: string[]) => ({
    ...deserializeCalendarEvent([
      'BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//Other Client//EN',
      // Summer time starts in Berlin on 29 March 2026. 16 March is a Monday.
      'BEGIN:VEVENT', 'UID:series', 'DTSTART;TZID=Europe/Berlin:20260316T100000', 'DTEND;TZID=Europe/Berlin:20260316T110000',
      'RRULE:FREQ=WEEKLY;BYDAY=MO,WE,FR;UNTIL=20260410T215959Z', 'SUMMARY:Series', ...rest, 'END:VCALENDAR',
    ].join('\r\n')),
  });
  const changed = (slot: string, title: string, ...more: string[]) => [
    'BEGIN:VEVENT', 'UID:series', `RECURRENCE-ID;TZID=Europe/Berlin:${slot}T100000`,
    `DTSTART;TZID=Europe/Berlin:${slot}T150000`, `DTEND;TZID=Europe/Berlin:${slot}T160000`, `SUMMARY:${title}`, ...more, 'END:VEVENT',
  ];
  const lines = (event: CalendarEvent, name: string) => serializeCalendarEvent(event).split('\r\n').filter((line) => line.startsWith(name));

  it('those of the moved weekday move, the others follow only the new time, across a clock change', () => {
    const before = item(
      'EXDATE;TZID=Europe/Berlin:20260325T100000,20260403T100000', 'END:VEVENT',
      ...changed('20260401', 'Moved weekday'), ...changed('20260330', 'Other weekday'),
    );
    const moved = moveAll(before, new Date('2026-03-18T09:00:00Z'), new Date('2026-03-19T11:00:00Z'));
    expect(moved.recurrenceRule).toBe('FREQ=WEEKLY;BYDAY=MO,TH,FR;UNTIL=20260410T215959Z');
    expect(lines(moved, 'EXDATE')).toEqual(['EXDATE;TZID=Europe/Berlin:20260326T120000,20260403T120000']);
    expect(lines(moved, 'RECURRENCE-ID').map((line) => line.split(':')[1])).toEqual(['20260402T120000', '20260330T120000']);
    expect(expandEventRecurrence(moved, year).map((date) => date.toISOString().slice(5, 16))).toEqual([
      '03-16T11:00', '03-19T11:00', '03-20T11:00', '03-23T11:00', '03-27T11:00', '03-30T10:00', '04-02T10:00', '04-06T10:00', '04-09T10:00', '04-10T10:00',
    ]);
  });

  it('merged days: a removed date does not remove the date that stays, and one changed date is kept per day', () => {
    const before = item(
      'EXDATE;TZID=Europe/Berlin:20260325T100000', 'END:VEVENT',
      ...changed('20260318', 'Wednesday only'),
      ...changed('20260401', 'Wednesday'), ...changed('20260403', 'Friday'),
      ...changed('20260408', 'Cancelled Wednesday', 'STATUS:CANCELLED'),
    );
    const moved = moveAll(before, new Date('2026-03-18T09:00:00Z'), new Date('2026-03-20T09:00:00Z'));
    expect(moved.recurrenceRule).toBe('FREQ=WEEKLY;BYDAY=MO,FR;UNTIL=20260410T215959Z');
    expect(moved.exceptions).toEqual([]);
    expect(moved.overrides!.map((block) => block.find((line) => line.startsWith('SUMMARY')))).toEqual(['SUMMARY:Wednesday only', 'SUMMARY:Friday']);
  });

  it('merged days: a date that was removed on both stays removed', () => {
    const before = item('EXDATE;TZID=Europe/Berlin:20260325T100000,20260327T100000', 'END:VEVENT');
    const moved = moveAll(before, new Date('2026-03-18T09:00:00Z'), new Date('2026-03-20T09:00:00Z'));
    expect(lines(moved, 'EXDATE')).toEqual(['EXDATE;TZID=Europe/Berlin:20260327T100000']);
  });

  it('an all-day series keeps its length when it starts on another of its days', () => {
    // Host-local dates around the end of summer time; the Saturday goes behind the Sunday.
    const before: CalendarEvent = {
      ...series('FREQ=WEEKLY;BYDAY=SA,SU;UNTIL=20261108', '2026-10-24'), allDay: true, timezone: undefined,
      startDate: new Date(2026, 9, 24), endDate: new Date(2026, 9, 25), exceptions: [new Date(2026, 9, 31), new Date(2026, 10, 1)],
    };
    const after = { ...before, startDate: new Date(2026, 9, 27), endDate: new Date(2026, 9, 28) };
    const move = recurrenceMovedWith(before, after, new Date(2026, 9, 24))!;
    const moved = { ...after, exceptions: shiftRecurrenceExclusions(before, before, after, before.exceptions, move), ...movedSeriesTimes(after, move) };
    expect(lines(moved, 'DTSTART')).toEqual(['DTSTART;VALUE=DATE:20261025']);
    expect(lines(moved, 'DTEND')).toEqual(['DTEND;VALUE=DATE:20261026']);
    expect(lines(moved, 'RRULE')).toEqual(['RRULE:FREQ=WEEKLY;BYDAY=TU,SU;UNTIL=20261110']);
    expect(expandEventRecurrence(moved, year).map((date) => [date.getMonth() + 1, date.getDate()])).toEqual([[10, 25], [10, 27], [11, 8], [11, 10]]);
  });
});

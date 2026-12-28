import { expect, it } from 'vitest';
import examples from '../../fixtures/series-split.json';
import { fromVEvent, recurrenceRuleFrom, recurrenceTimeZone } from './calendar-event.js';
import { untilDateBefore, untilTimeBefore } from '../utils/recurrence.js';

for (const [start, rule, day, until, remaining] of examples as [string, string, number, string, string][]) {
  it(`splits ${start} on June ${day}`, () => {
    const event = fromVEvent(['BEGIN:VEVENT', 'UID:split', start, 'RRULE:' + rule, 'END:VEVENT'].join('\r\n'));
    const zone = recurrenceTimeZone(event);
    const cut = new Date(event.startDate);
    if (zone) cut.setUTCDate(day);
    else cut.setDate(day);
    expect(event.allDay ? untilDateBefore(cut, zone) : untilTimeBefore(cut, zone)).toBe(until);
    expect(recurrenceRuleFrom(event, cut)).toBe(remaining);
  });
}

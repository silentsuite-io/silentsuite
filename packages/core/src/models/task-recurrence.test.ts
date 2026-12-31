import { expect, it } from 'vitest';
import { deserializeTask, serializeTask } from './task.js';
import { nextTaskOccurrence } from './task-recurrence.js';

function task(...lines: string[]) {
  return deserializeTask(['BEGIN:VCALENDAR', 'VERSION:2.0', 'BEGIN:VTODO', 'UID:t', 'SUMMARY:Walk',
    ...lines, 'END:VTODO', 'END:VCALENDAR', ''].join('\r\n'));
}

const due = 'DUE;VALUE=DATE:20261229';
it('moves a due-only weekly task without inventing a start', () => {
  const t = task(due, 'RRULE:FREQ=WEEKLY');
  const next = Object.assign({}, t, nextTaskOccurrence(t));
  expect(serializeTask(next)).toContain('DUE;VALUE=DATE:20270105');
  expect(next.start_date).toBeFalsy();
  expect(serializeTask(t)).toContain(due);
});

it('counts skipped dates and leaves unrelated properties alone', () => {
  const t = task(due, 'RRULE:FREQ=WEEKLY;COUNT=4', 'EXDATE;VALUE=DATE:20270105,20270112', 'X-TEST:a');
  const next = Object.assign({}, t, nextTaskOccurrence(t));
  expect(next.due_ical?.value).toBe('20270119');
  expect(serializeTask(next)).toContain('RRULE:FREQ=WEEKLY;COUNT=1');
  expect(serializeTask(next)).toContain('X-TEST:a');
  expect(nextTaskOccurrence(next)).toBe('last');
});

it('keeps both wall times across DST and includes the exact UNTIL instant', () => {
  const t = task('DTSTART;TZID=Europe/Berlin:20260322T090000', 'DUE;TZID=Europe/Berlin:20260323T110000',
    'RRULE:FREQ=WEEKLY;BYDAY=SU;UNTIL=20260329T070000Z');
  const next = Object.assign({}, t, nextTaskOccurrence(t));
  expect(next.start_date?.toISOString()).toBe('2026-03-29T07:00:00.000Z');
  expect(serializeTask(next)).toContain('DUE;TZID=Europe/Berlin:20260330T110000');
  expect(nextTaskOccurrence(next)).toBe('last');
});

it('recognizes exhausted and unsafe rules separately', () => {
  expect(nextTaskOccurrence(task(due, 'RRULE:FREQ=WEEKLY;UNTIL=20270104'))).toBe('last');
  for (const line of ['RDATE:20270105', 'RRULE:FREQ=HOURLY', 'RRULE:FREQ=DAILY;COUNT=0', 'RRULE:FREQ=DAILY;BYHOUR=10']) {
    expect(nextTaskOccurrence(task(due, line))).toBe('confirm');
  }
});

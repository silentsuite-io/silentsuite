import { describe, expect, it } from 'vitest';
import { itemKey, storedItemKey } from '../utils/ical-parser.js';
import { serializeTask, tasksFromFile } from './task.js';

const todo = (...lines: string[]) => ['BEGIN:VTODO', ...lines, 'END:VTODO'];
const calendar = (...blocks: string[][]) => ['BEGIN:VCALENDAR', 'VERSION:2.0', ...blocks.flat(), 'END:VCALENDAR'].join('\r\n');
const moved = todo('UID:s', 'RECURRENCE-ID:20260608T090000Z', 'SUMMARY:Moved', 'DUE:20260609T090000Z');
const read = (...blocks: string[][]) => tasksFromFile(calendar(...blocks));

describe('changed dates of repeating tasks in a file', () => {
  it.each([
    ['DTSTART', ['DTSTART:20260601T090000Z']],
    ['only DUE', ['DUE:20260601T090000Z']],
  ])('stay with a series that has %s', (_label, dates) => {
    const found = read(moved, todo('UID:s', 'SUMMARY:Series', ...dates, 'RRULE:FREQ=WEEKLY'));
    expect(found).toHaveLength(1);
    expect(found[0]).toMatchObject({ separated: false, incomplete: false });
    const written = serializeTask(found[0]!.task).split('\r\n');
    for (const line of ['RRULE:FREQ=WEEKLY', ...moved]) expect(written).toContain(line);
  });

  it.each([
    ['has no rule', moved, ['DTSTART:20260601T090000Z'], false],
    ['has no date', moved, ['RRULE:FREQ=WEEKLY'], true],
    ['has a rule that cannot be stored', moved, ['DUE:20260601T090000Z', 'RRULE:FREQ=WEEKLY;UNTIL=20261220'], true],
    ['is all-day while the changed date is timed', moved, ['DUE;VALUE=DATE:20260601', 'RRULE:FREQ=WEEKLY'], false],
    ['cannot keep a malformed line', [...moved.slice(0, -1), 'BROKEN', 'END:VTODO'], ['DUE:20260601T090000Z', 'RRULE:FREQ=WEEKLY'], false],
  ])('become tasks of their own when the series %s', (_label, change, lines, incomplete) => {
    const found = read(todo('UID:s', 'SUMMARY:Series', ...lines), change);
    expect(found.map(({ task, separated }) => [task.uid, task.title, separated])).toEqual([['s', 'Series', false], ['', 'Moved', true]]);
    expect(found[0]!.incomplete).toBe(incomplete);
    expect(found[0]!.task.overrides ?? []).toEqual([]);
    const written = serializeTask(found[1]!.task);
    expect(written).toContain('DUE:20260609T090000Z');
    expect(written).not.toContain('RECURRENCE-ID');
  });

  it('separates only the changed date the series cannot carry', () => {
    const other = todo('UID:s', 'RECURRENCE-ID;VALUE=DATE:20260615', 'SUMMARY:Other');
    const found = read(todo('UID:s', 'SUMMARY:Series', 'DUE:20260601T090000Z', 'RRULE:FREQ=WEEKLY'), moved, other);
    expect(found.map(({ task }) => task.title)).toEqual(['Series', 'Other']);
    expect(found[0]!.task.overrides).toEqual([moved]);
  });

  it('does not call an ordinary task incomplete', () => {
    const [found] = read(todo('UID:a', 'DTSTAMP:20260601T090000Z', 'SEQUENCE:2', 'SUMMARY:Plain', 'CLASS:PRIVATE'));
    expect(found).toMatchObject({ separated: false, incomplete: false });
  });
});

describe('task keys', () => {
  const change = (slot: string, ...lines: string[]) => todo('UID:s', `RECURRENCE-ID${slot}`, 'SUMMARY:Changed', ...lines);
  const key = (block: string[]) => {
    const [found] = read(block);
    expect(storedItemKey(serializeTask(found!.task), 'VTODO') ?? '').toBe(itemKey(found!.task));
    return itemKey(found!.task);
  };

  it.each([
    ['only DUE', change(':20260608T090000Z', 'DUE:20260609T090000Z')],
    ['DTSTART', change(':20260608T090000Z', 'DTSTART:20260609T090000Z')],
    ['an all-day DUE', change(';VALUE=DATE:20260608', 'DUE;VALUE=DATE:20260609')],
    ['a floating DUE', change(':20260608T090000', 'DUE:20260609T090000')],
    ['a DUE in a time zone', change(';TZID=Europe/Berlin:20260608T090000', 'DUE;TZID=Europe/Berlin:20260609T090000')],
  ])('are the same in the file and when stored for a lone changed date with %s', (_label, block) => {
    expect(key(block)).toMatch(/^s\n20260608/);
    expect(read(block)[0]!.separated).toBe(false);
  });

  it.each([
    ['no date', change(':20260608T090000Z')],
    ['a DUE of another form', change(':20260608T090000Z', 'DUE;VALUE=DATE:20260609')],
    ['an unreadable DUE', change(':20260608T090000Z', 'DUE:unreadable')],
  ])('never stand for the series when a lone changed date has %s', (_label, block) => {
    expect(key(block)).toBe('');
    expect(read(block)[0]!.separated).toBe(true);
  });

  it('are the same for a series and for a task without a UID', () => {
    expect(key(todo('UID:s', 'DUE:20260601T090000Z', 'RRULE:FREQ=WEEKLY'))).toBe('s');
    expect(key(todo('SUMMARY:No UID'))).toBe('');
  });
});

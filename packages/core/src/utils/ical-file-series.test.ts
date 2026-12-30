import { describe, expect, it } from 'vitest';
import { itemKey, parseVCalendar, storedItemKey } from './ical-parser.js';

const master = ['BEGIN:VEVENT', 'UID:series', 'DTSTART:20261117T100000Z', 'DTEND:20261117T110000Z', 'RRULE:FREQ=DAILY;COUNT=3', 'STATUS:CONFIRMED', 'TRANSP:TRANSPARENT', 'END:VEVENT'];
const moved = ['BEGIN:VEVENT', 'UID:series', 'RECURRENCE-ID:20261118T100000Z', 'DTSTART:20261118T120000Z', 'DTEND:20261118T130000Z', 'X-KEPT:value', 'END:VEVENT'];
const cancelled = ['BEGIN:VEVENT', 'UID:series', 'RECURRENCE-ID:20261119T100000Z', 'DTSTART:20261119T100000Z', 'STATUS:CANCELLED', 'END:VEVENT'];
const calendar = (...blocks: string[][]) => ['BEGIN:VCALENDAR', ...blocks.flat(), 'END:VCALENDAR'].join('\r\n');

describe('file recurrence units', () => {
  it.each(['VEVENT', 'VTODO'] as const)('recognizes complete stored %s items with controls in text', (type) => {
    for (const value of ['one\u000btwo', 'one\r\\ntwo']) {
      const item = [`BEGIN:${type}`, 'UID:kept', `DESCRIPTION:${value}`, `END:${type}`];
      expect(storedItemKey(calendar(item), type)).toBe('kept');
      expect(storedItemKey(item.join('\n'), type)).toBe('kept');
    }
  });

  it.each(['VEVENT', 'VTODO'] as const)('only trusts a complete stored %s of the requested type', (type) => {
    const other = type === 'VEVENT' ? 'VTODO' : 'VEVENT';
    const item = [`BEGIN:${type}`, 'UID:recover', `END:${type}`];
    expect(storedItemKey(item.join('\n'), type)).toBe('recover');
    expect(storedItemKey(item.join('\n'), other)).toBeNull();
    expect(storedItemKey(item.slice(0, 2).join('\n'), type)).toBeNull();
    expect(storedItemKey(calendar([...item.slice(0, 2), `END:${other}`]), type)).toBeNull();
    expect(storedItemKey(calendar(item).replace('END:VCALENDAR', ''), type)).toBeNull();
    expect(storedItemKey([...item, ...item].join('\n'), type)).toBeNull();
  });

  it.each([
    ['RECURRENCE-ID;TZID=Europe/Berlin:garbage', 'FREQ=DAILY'],
    ['RECURRENCE-ID:', 'FREQ=DAILY'],
    ['RECURRENCE-ID:20261118T100000Z', 'FREQ=DAILY;UNTIL=forever'],
  ])('isolates malformed repeated copies (%s, %s) from other events', (id, rule) => {
    const zoned = master.map(line => line.startsWith('DTSTART') ? 'DTSTART;TZID=Europe/Berlin:20261117T110000'
      : line.startsWith('RRULE') ? 'RRULE:' + rule : line);
    const change = moved.map(line => line.startsWith('RECURRENCE-ID') ? id : line);
    const other = master.map(line => line.replace('UID:series', 'UID:other'));
    const events = parseVCalendar(calendar(zoned, change, zoned, other));
    expect(events.map(event => [event.uid, !!event.importError])).toEqual([['series', true], ['series', true], ['other', false]]);
  });
  it('does not let an invalid UTC slot mask a misplaced edit', () => {
    const second = master.map(line => line.replace('T100000Z', 'T140000Z'));
    const bad = cancelled.map(line => line.replace('20261119T100000Z', 'garbage'));
    expect(parseVCalendar(calendar(master, second, moved, bad)).every(event => event.importError)).toBe(true);
  });
  it('checks both generated and explicitly added dates even when the adjacent copy has RDATE', () => {
    const first = [...master.slice(0, -1), 'RDATE:20261129T100000Z', 'RDATE:20261130T100000Z,20261201T100000Z', 'END:VEVENT'];
    const second = [...master.slice(0, -1).map(line => line.replace('T100000Z', 'T140000Z')),
      'RDATE:20261130T140000Z', 'END:VEVENT'];
    const extra = moved.map(line => line.replace('20261118T100000Z', '20261201T100000Z'));
    const later = cancelled.map(line => line.replace('T100000Z', 'T140000Z'));
    for (const edit of [moved, extra]) {
      expect(parseVCalendar(calendar(first, edit, second, later)).map(event => event.overrides)).toEqual([[edit], [later]]);
      expect(parseVCalendar(calendar(first, second, edit, later)).every(event => event.importError)).toBe(true);
    }
  });
  it('groups overrides before or after their master and keeps raw override data', () => {
    const events = parseVCalendar(calendar(moved, master, cancelled));
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ uid: 'series', status: 'CONFIRMED', transp: 'TRANSPARENT', overrides: [moved, cancelled] });
  });
  it('keeps orphan overrides as separate events', () => {
    const events = parseVCalendar(calendar(moved, cancelled));
    expect(events).toHaveLength(2);
    expect(events[0]?.unknownProperties).toContain('RECURRENCE-ID:20261118T100000Z');
    expect(events[1]?.status).toBe('CANCELLED');
  });
  it('keeps distinct source slots for detached dates that lose their recurrence ID', () => {
    const day = ['DTSTART;VALUE=DATE:20261120', 'DTEND;VALUE=DATE:20261121', 'END:VEVENT'];
    const file = calendar([...moved.slice(0, 3), ...day], [...cancelled.slice(0, 3), ...day]);
    const events = parseVCalendar(file, { keepMissingUid: true });
    expect(events.map(event => event.uid)).toEqual(['', '']);
    expect(events.map(event => event.detachedSource)).toEqual(['series\n20261118T100000Z', 'series\n20261119T100000Z']);
    const [withoutUid] = parseVCalendar(calendar([moved[0]!, moved[2]!, ...day]), { keepMissingUid: true });
    expect(withoutUid?.detachedSource).toBeUndefined();
    expect(parseVCalendar(file).every(event => event.uid && event.uid !== 'series')).toBe(true);
  });
  it('rejects an entire unit with an undefined zone only in its override', () => {
    const bad = moved.map(line => line.replace('RECURRENCE-ID:', 'RECURRENCE-ID;TZID=Custom/Missing:'));
    const events = parseVCalendar(calendar(master, bad, master.map(line => line.replace('UID:series', 'UID:other'))));
    expect(events).toHaveLength(2);
    expect(events[0]?.importError).toBeTruthy();
    expect(events[1]?.importError).toBeUndefined();
  });
  it('normalizes every Windows reference across a whole series without definitions', () => {
    const windows = (block: string[]) => block.map(line => line.replace(/^(DTSTART|DTEND|RECURRENCE-ID):(.+)Z$/, '$1;TZID=W. Europe Standard Time:$2'));
    const [event] = parseVCalendar(calendar(windows(master), windows(moved)));
    expect(event?.overrides?.[0]).toContain('RECURRENCE-ID;TZID=Europe/Berlin:20261118T100000');
    expect(event?.overrides?.[0]).toContain('DTSTART;TZID=Europe/Berlin:20261118T120000');
    expect(event?.dtstartParams?.TZID).toBe('Europe/Berlin');
  });
  it('does not cross-attach distinct UIDs or combine separate files with the same UID', () => {
    const other = (block: string[]) => block.map(line => line.replace('UID:series', 'UID:other'));
    const events = parseVCalendar(calendar(master, other(master), moved, other(cancelled)));
    expect(events.map(event => event.overrides)).toEqual([[moved], [other(cancelled)]]);
    expect([...parseVCalendar(calendar(master, moved)), ...parseVCalendar(calendar(master, cancelled))].map(event => event.overrides)).toEqual([[moved], [cancelled]]);
  });
  it.each([
    ['blank line', ['']],
    ['trailing alarm marker whitespace', ['BEGIN:VALARM', 'ACTION:DISPLAY', 'TRIGGER:-PT15M', 'END:VALARM ']],
    ['stray property', ['BROKEN']],
    ['odd quote', ['X-ODD;LABEL="unfinished:value']],
  ])('keeps the existing lenient master import for a %s', (_label, extra) => {
    const source = [...master.slice(0, -1), ...extra, 'END:VEVENT '];
    const [event] = parseVCalendar(calendar(source));
    expect(event?.importError).toBeUndefined();
    expect(event?.dtstart).toBe('20261117T100000Z');
  });
  it('normalizes blank lines and component marker whitespace in retained overrides', () => {
    const source = [...moved.slice(0, -1), '', 'BEGIN:VALARM ', 'ACTION:DISPLAY', 'TRIGGER:-PT15M', 'END:VALARM ', 'END:VEVENT '];
    const [event] = parseVCalendar(calendar(master, source));
    expect(event?.importError).toBeUndefined();
    expect(event?.overrides?.[0]).toContain('END:VALARM');
    expect(event?.overrides?.[0]).not.toContain('');
    expect(event?.overrides?.[0]?.at(-1)).toBe('END:VEVENT');
  });
  it('still refuses malformed retained override properties and undefined time zones', () => {
    for (const extra of ['BROKEN', 'RDATE;TZID=Unknown/Zone:20261119T100000']) {
      const [event] = parseVCalendar(calendar(master, [...moved.slice(0, -1), extra, 'END:VEVENT']));
      expect(event?.importError).toBeTruthy();
    }
  });
  it.each([
    'RECURRENCE-ID;TZID=W. Europe Standard Time:20261118T110000',
    'RECURRENCE-ID;TZID="Europe/Berlin":20261118T110000',
    'RECURRENCE-ID;VALUE=DATE-TIME;TZID=Europe/Berlin:20261118T110000',
    'RECURRENCE-ID:20261118T100000Z',
    'RECURRENCE-ID;TZID=Europe/Berlin:20261118T110000 ',
    'RECURRENCE-ID:20261118T110000',
  ])('refuses two changes for one slot even when written as %s', id => {
    const zoned = master.map(line => line.replace('DTSTART:20261117T100000Z', 'DTSTART;TZID=Europe/Berlin:20261117T110000'));
    const change = (slot: string) => moved.map(line => line.startsWith('RECURRENCE-ID') ? slot : line);
    const events = parseVCalendar(calendar(zoned, zoned, change('RECURRENCE-ID;TZID=Europe/Berlin:20261118T110000'), change(id)));
    expect(events).toHaveLength(2);
    expect(events.every(event => event.importError)).toBe(true);
  });
  it('rejects reordered changes matching another copy but keeps grouped and off-rule changes', () => {
    const later = (block: string[]) => block.map(line => line.replace('T100000Z', 'T140000Z').replace('T110000Z', 'T150000Z'));
    const old = moved.map(line => line.replace('T100000Z', 'T080000Z'));
    const grouped = parseVCalendar(calendar(master, moved, later(master), later(cancelled), old));
    expect(grouped.map(event => event.overrides)).toEqual([[moved], [later(cancelled), old]]);
    const reordered = parseVCalendar(calendar(master, later(master), moved, later(cancelled)));
    expect(reordered).toHaveLength(2);
    expect(reordered.every(event => event.importError)).toBe(true);
  });
  it('keeps every copy of a series the file holds more than once, each with the overrides after it', () => {
    const events = parseVCalendar(calendar(master, moved, master, master, moved, cancelled));
    expect(events.map(event => [event.importError, event.overrides])).toEqual([
      [undefined, [moved]], [undefined, undefined], [undefined, [moved, cancelled]],
    ]);
  });
  it.each([
    ['an override comes before them', [moved, master, master]],
    ['the overrides of all copies follow the last one', [master, master, moved, moved]],
    ['the overrides of all copies follow the first one', [master, moved, moved, master]],
  ])('reports duplicate masters as failed units when %s', (_, blocks) => {
    const events = parseVCalendar(calendar(...blocks));
    expect(events).toHaveLength(2);
    expect(events.every(event => event.importError)).toBe(true);
  });
});

describe('item keys', () => {
  it('gives a stored event the key of the same event in a file', () => {
    for (const blocks of [[master, moved, cancelled], [moved], [cancelled]]) {
      const [event] = parseVCalendar(calendar(...blocks));
      expect(storedItemKey(calendar(...blocks), 'VEVENT')).toBe(itemKey(event!));
    }
    expect(storedItemKey(calendar(moved, master), 'VEVENT')).toBe('series');
    expect(storedItemKey(calendar(moved), 'VEVENT')).not.toBe(storedItemKey(calendar(cancelled), 'VEVENT'));
    expect(storedItemKey(master.join('\r\n'), 'VEVENT')).toBe('series');
    expect(storedItemKey('not a calendar', 'VEVENT')).toBeNull();
  });
  it('leaves a missing UID empty only when asked', () => {
    const source = calendar(master.filter((line) => !line.startsWith('UID')));
    expect(parseVCalendar(source, { keepMissingUid: true })[0]?.uid).toBe('');
    expect(parseVCalendar(source)[0]?.uid).toBeTruthy();
  });
});

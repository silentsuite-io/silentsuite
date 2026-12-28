import { describe, expect, it } from 'vitest';
import { deserializeCalendarEvent, serializeCalendarEvent } from './calendar-event.js';
import type { CalendarEvent } from './calendar-event.js';
import {
  buildInvitationIcs,
  canManageInvitation,
  distinctMailboxes,
  generateVTimezone,
  generateLastingVTimezone,
  applyGuestChanges,
  assertInvitationSendable,
  InvitationUnsupportedError,
  invitationOverrides,
  invitationSequence,
  isGuestVisiblePatch,
  isInvitedEvent,
  normalizeMailbox,
  occurrenceInvitation,
  overridesMovedWith,
  plannedDeliveries,
  readInvitation,
  withInvitation,
  withOccurrenceOverride,
} from './event-invitation.js';

const ORGANIZER = 'host@example.com';
const STAMP = '20261220T090000Z';

function event(overrides: Partial<CalendarEvent> = {}): CalendarEvent {
  return {
    id: 'item-1',
    uid: 'uid-1@example.com',
    title: 'Planning',
    description: 'Private notes',
    location: 'Room 1',
    startDate: new Date(Date.UTC(2027, 0, 12, 9, 0)),
    endDate: new Date(Date.UTC(2027, 0, 12, 10, 0)),
    allDay: false,
    recurrenceRule: null,
    exceptions: [],
    alarms: [{ action: 'DISPLAY', trigger: '-PT15M', description: 'Planning' }],
    categories: ['Work'],
    created: new Date(Date.UTC(2026, 11, 1)),
    updated: new Date(Date.UTC(2026, 11, 1)),
    ...overrides,
  };
}

/** The unfolded logical lines of an iCalendar text. */
function logicalLines(ics: string): string[] {
  return ics.replace(/\r\n[ \t]/g, '').split('\r\n').filter(Boolean);
}

describe('mailboxes', () => {
  it('accepts one bare mailbox and lowercases its domain', () => {
    expect(normalizeMailbox('  Ada.Lovelace+cal@Example.ORG ')).toBe('Ada.Lovelace+cal@example.org');
    expect(normalizeMailbox('mailto:guest@example.com')).toBe('guest@example.com');
  });

  it.each([
    'Ada <ada@example.com>', 'a@example.com, b@example.com', 'a@b', '@example.com', 'a@@example.com',
    'a b@example.com', 'a@example.com\r\nBcc: x@example.com', '"quoted"@example.com', 'a@[127.0.0.1]',
    'ä@example.com', `${'a'.repeat(65)}@example.com`, 'a;x@example.com', 'a:b@example.com',
    // Refused by the hosted service as well, which would turn the whole batch down.
    'a#b@example.com', 'a%b@example.com', 'a?b@example.com', 'a^b@example.com', 'a`b@example.com', 'a{b}@example.com', 'a|b@example.com',
    'a@example.c', 'a@example.c0m', 'a@example.co-m', 'a@example.xn--', 'a@-example.com',
  ])('rejects %j', (value) => {
    expect(normalizeMailbox(value)).toBeNull();
  });

  it.each([`o'neil+cal@example.com`, 'a!$&*/=_~-b@example.com', 'a@xn--bcher-kva.example', 'a@example.xn--p1ai'])('accepts %j', (value) => {
    expect(normalizeMailbox(value)).toBe(value);
  });

  it('deduplicates case-insensitively and leaves out the organizer', () => {
    expect(distinctMailboxes(['A@example.com', 'a@EXAMPLE.com', 'host@example.com', 'bad', 'b@example.com'], ORGANIZER))
      .toEqual(['A@example.com', 'b@example.com']);
  });
});

describe('stored projection', () => {
  it('writes the scheduling fields once and keeps unrelated retained lines', () => {
    const lines = withInvitation(['CLASS:PRIVATE', 'X-OTHER:keep', 'SEQUENCE:3', 'DTSTAMP:20200101T000000Z'], {
      organizer: ORGANIZER, guests: ['a@example.com', 'b@example.com'], sequence: 4, stamp: STAMP,
    });
    expect(lines).toEqual([
      'CLASS:PRIVATE',
      'X-OTHER:keep',
      'ORGANIZER:mailto:host@example.com',
      'ATTENDEE;ROLE=REQ-PARTICIPANT;PARTSTAT=NEEDS-ACTION;RSVP=TRUE:mailto:a@example.com',
      'ATTENDEE;ROLE=REQ-PARTICIPANT;PARTSTAT=NEEDS-ACTION;RSVP=TRUE:mailto:b@example.com',
      'SEQUENCE:4',
      `DTSTAMP:${STAMP}`,
      'X-SILENTSUITE-INVITE:1',
    ]);
  });

  it('round-trips through the encrypted item and reads back', () => {
    const invited = event({
      unknownProperties: withInvitation(['CLASS:PRIVATE'], { organizer: ORGANIZER, guests: ['a@example.com'], sequence: 0, stamp: STAMP }),
    });
    const read = deserializeCalendarEvent(serializeCalendarEvent(invited));
    expect(isInvitedEvent(read)).toBe(true);
    expect(readInvitation(read)).toEqual({ managed: true, organizer: ORGANIZER, guests: ['a@example.com'], sequence: 0, stamp: STAMP });
    expect(read.unknownProperties).toContain('CLASS:PRIVATE');
  });

  it('drops guests, organizer and marker when the last guest goes, keeping SEQUENCE', () => {
    const lines = withInvitation(withInvitation([], { organizer: ORGANIZER, guests: ['a@example.com'], sequence: 1, stamp: STAMP }), {
      organizer: ORGANIZER, guests: [], sequence: 2, stamp: STAMP,
    });
    expect(lines).toEqual(['SEQUENCE:2']);
    expect(isInvitedEvent({ unknownProperties: lines })).toBe(false);
  });

  it('never takes over imported scheduling fields', () => {
    expect(canManageInvitation(event())).toBe(true);
    expect(canManageInvitation(event({ unknownProperties: ['ATTENDEE:mailto:x@example.com'] }))).toBe(false);
    expect(canManageInvitation(event({ unknownProperties: ['ORGANIZER:mailto:boss@example.com'] }))).toBe(false);
    expect(canManageInvitation(event({ unknownProperties: ['RDATE:20270101T090000Z'] }))).toBe(false);
    expect(canManageInvitation(event({
      unknownProperties: withInvitation([], { organizer: ORGANIZER, guests: ['a@example.com'], sequence: 0, stamp: STAMP }),
    }))).toBe(true);
  });
});

describe('invitation file', () => {
  it('writes one guest, no other guests, alarms, labels or notes unless chosen', () => {
    const invited = event({
      unknownProperties: withInvitation(['X-PRIVATE:secret'], { organizer: ORGANIZER, guests: ['a@example.com', 'other@example.com'], sequence: 2, stamp: STAMP }),
    });
    const ics = buildInvitationIcs({ method: 'REQUEST', event: invited, organizer: ORGANIZER, guest: 'a@example.com', sequence: 2, stamp: STAMP, includeDescription: false });
    expect(ics.endsWith('\r\n')).toBe(true);
    expect(ics.split('\r\n').every((line) => new TextEncoder().encode(line).length <= 75)).toBe(true);
    const lines = logicalLines(ics);
    expect(lines.slice(0, 5)).toEqual(['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//SilentSuite//Event invitation//EN', 'CALSCALE:GREGORIAN', 'METHOD:REQUEST']);
    expect(lines).toContain('UID:uid-1@example.com');
    expect(lines).toContain('SEQUENCE:2');
    expect(lines).toContain(`DTSTAMP:${STAMP}`);
    expect(lines).toContain('DTSTART:20270112T090000Z');
    expect(lines).toContain('DTEND:20270112T100000Z');
    expect(lines).toContain('ORGANIZER:mailto:host@example.com');
    expect(lines.filter((line) => line.startsWith('ATTENDEE'))).toEqual([
      'ATTENDEE;ROLE=REQ-PARTICIPANT;PARTSTAT=NEEDS-ACTION;RSVP=TRUE:mailto:a@example.com',
    ]);
    expect(ics).not.toContain('other@example.com');
    expect(ics).not.toContain('Private notes');
    expect(ics).not.toContain('VALARM');
    expect(ics).not.toContain('X-PRIVATE');
    expect(ics).not.toContain('CATEGORIES');
    expect(ics).not.toContain('X-SILENTSUITE');

    const withNotes = buildInvitationIcs({ method: 'REQUEST', event: invited, organizer: ORGANIZER, guest: 'a@example.com', sequence: 2, stamp: STAMP, includeDescription: true });
    expect(logicalLines(withNotes)).toContain('DESCRIPTION:Private notes');
  });

  it('escapes text and folds long lines on code point boundaries', () => {
    const title = `Lunch; with, friends\\ and a\nsecond line ${'€'.repeat(40)}`;
    const ics = buildInvitationIcs({
      method: 'REQUEST', event: event({ title }), organizer: ORGANIZER, guest: 'a@example.com', sequence: 0, stamp: STAMP, includeDescription: false,
    });
    expect(logicalLines(ics)).toContain(`SUMMARY:Lunch\\; with\\, friends\\\\ and a\\nsecond line ${'€'.repeat(40)}`);
    for (const physical of ics.split('\r\n')) {
      expect(new TextEncoder().encode(physical).length).toBeLessThanOrEqual(75);
      expect(physical).not.toContain('�');
    }
  });

  it('writes an all-day event with DATE values and an exclusive end', () => {
    const ics = buildInvitationIcs({
      method: 'REQUEST',
      event: event({ allDay: true, startDate: new Date(2027, 1, 3), endDate: new Date(2027, 1, 5) }),
      organizer: ORGANIZER, guest: 'a@example.com', sequence: 0, stamp: STAMP, includeDescription: false,
    });
    const lines = logicalLines(ics);
    expect(lines).toContain('DTSTART;VALUE=DATE:20270203');
    expect(lines).toContain('DTEND;VALUE=DATE:20270205');
    expect(ics).not.toContain('VTIMEZONE');
  });

  it('writes a zoned series across a DST change with local times and a VTIMEZONE', () => {
    // Weekly at 09:00 Berlin from 15 March 2027, across the 28 March change to summer time.
    const series = event({
      timezone: 'Europe/Berlin',
      startDate: new Date(Date.UTC(2027, 2, 15, 8, 0)),
      endDate: new Date(Date.UTC(2027, 2, 15, 9, 0)),
      recurrenceRule: 'FREQ=WEEKLY;UNTIL=20270430T070000Z',
      exceptions: [new Date(Date.UTC(2027, 3, 5, 7, 0))],
    });
    const lines = logicalLines(buildInvitationIcs({
      method: 'REQUEST', event: series, organizer: ORGANIZER, guest: 'a@example.com', sequence: 1, stamp: STAMP, includeDescription: false,
    }));
    expect(lines).toContain('DTSTART;TZID=Europe/Berlin:20270315T090000');
    expect(lines).toContain('RRULE:FREQ=WEEKLY;UNTIL=20270430T070000Z');
    // The excluded date is 09:00 summer time, in the series' own wall clock.
    expect(lines).toContain('EXDATE;TZID=Europe/Berlin:20270405T090000');
    const tz = lines.slice(lines.indexOf('BEGIN:VTIMEZONE'), lines.indexOf('END:VTIMEZONE') + 1);
    expect(tz).toContain('TZID:Europe/Berlin');
    const daylight = tz.indexOf('BEGIN:DAYLIGHT');
    expect(tz.slice(daylight, daylight + 5)).toEqual([
      'BEGIN:DAYLIGHT', 'DTSTART:20270328T020000', 'TZOFFSETFROM:+0100', 'TZOFFSETTO:+0200', 'END:DAYLIGHT',
    ]);
  });

  it('bounds the zone data of an open series', () => {
    const tz = generateVTimezone('Europe/Berlin', Date.UTC(2027, 0, 1), Date.UTC(2037, 0, 1));
    expect(tz.filter((line) => line === 'BEGIN:DAYLIGHT')).toHaveLength(10);
    expect(tz.filter((line) => line === 'BEGIN:STANDARD')).toHaveLength(11);
  });

  it('writes a lasting definition as yearly rules without an end', () => {
    expect(generateLastingVTimezone('W. Europe Standard Time', 'Europe/Berlin', 2026)).toEqual([
      'BEGIN:VTIMEZONE', 'TZID:W. Europe Standard Time',
      'BEGIN:STANDARD', 'DTSTART:20000101T010000', 'TZOFFSETFROM:+0100', 'TZOFFSETTO:+0100', 'END:STANDARD',
      'BEGIN:DAYLIGHT', 'DTSTART:20000326T020000', 'TZOFFSETFROM:+0100', 'TZOFFSETTO:+0200',
      'RRULE:FREQ=YEARLY;BYMONTH=3;BYDAY=-1SU', 'END:DAYLIGHT',
      'BEGIN:STANDARD', 'DTSTART:20001029T030000', 'TZOFFSETFROM:+0200', 'TZOFFSETTO:+0100',
      'RRULE:FREQ=YEARLY;BYMONTH=10;BYDAY=-1SU', 'END:STANDARD',
      'END:VTIMEZONE',
    ]);
  });

  it('lists the dates of a lasting definition that follow no yearly rule', () => {
    // Clock changes follow Ramadan, so no rule may be claimed and the list must stay compact.
    const tz = generateLastingVTimezone('Africa/Casablanca', 'Africa/Casablanca', 2026);
    expect(tz.filter((line) => line.startsWith('RRULE'))).toEqual([]);
    expect(tz.filter((line) => line.startsWith('BEGIN:')).length).toBeLessThan(10);
    // New York moved its changes in 2007: dates before, rules after.
    const newYork = generateLastingVTimezone('America/New_York', 'America/New_York', 2026);
    expect(newYork.filter((line) => line.startsWith('RDATE'))).toHaveLength(14);
    const rule = newYork.indexOf('RRULE:FREQ=YEARLY;BYMONTH=3;BYDAY=2SU');
    expect(newYork[rule - 3]).toBe('DTSTART:20070311T020000');
  });

  it('lists every clock change separately, including the first, for readers that use one date per RDATE', () => {
    const zone = generateLastingVTimezone('America/Sao_Paulo', 'America/Sao_Paulo', 2026);
    const dates = zone.filter((line) => line.startsWith('RDATE:'));
    expect(dates).toContain('RDATE:20190217T000000');
    for (const date of dates) expect(date).toMatch(/^RDATE:\d{8}T\d{6}$/);
    expect(dates).toContain('RDATE:20000227T000000');
    expect(dates).toContain('RDATE:20001008T000000');
  });

  it('writes a removed guest a cancellation of their place only, without notes or RSVP', () => {
    const lines = logicalLines(buildInvitationIcs({
      method: 'CANCEL', event: event(), organizer: ORGANIZER, guest: 'gone@example.com', sequence: 3, stamp: STAMP, includeDescription: true,
    }));
    expect(lines).toContain('METHOD:CANCEL');
    expect(lines).toContain('ATTENDEE;ROLE=REQ-PARTICIPANT:mailto:gone@example.com');
    expect(lines.some((line) => line.startsWith('STATUS'))).toBe(false);
    expect(lines.join('\n')).not.toContain('RSVP');
    expect(lines.join('\n')).not.toContain('DESCRIPTION');
  });

  it('cancels a deleted event as a whole', () => {
    const lines = logicalLines(buildInvitationIcs({
      method: 'CANCEL', event: event(), organizer: ORGANIZER, guest: 'a@example.com', sequence: 4, stamp: STAMP, includeDescription: false, cancelled: true,
    }));
    expect(lines).toContain('STATUS:CANCELLED');
    expect(lines).toContain('SEQUENCE:4');
  });

  it('refuses floating times and unknown zones', () => {
    const send = (e: CalendarEvent) => buildInvitationIcs({ method: 'REQUEST', event: e, organizer: ORGANIZER, guest: 'a@example.com', sequence: 0, stamp: STAMP, includeDescription: false });
    expect(() => send(event({ floating: true }))).toThrow(InvitationUnsupportedError);
    expect(() => send(event({ timezone: 'Mars/Olympus' }))).toThrow(InvitationUnsupportedError);
    expect(() => send(event({ recurrenceRule: 'FREQ=DAILY', unknownProperties: ['RDATE:20270201T090000Z'] }))).toThrow(InvitationUnsupportedError);
  });
});

describe('one occurrence of a series', () => {
  const series = event({
    timezone: 'Europe/Berlin',
    startDate: new Date(Date.UTC(2027, 2, 15, 8, 0)),
    endDate: new Date(Date.UTC(2027, 2, 15, 9, 0)),
    recurrenceRule: 'FREQ=WEEKLY',
    unknownProperties: withInvitation([], { organizer: ORGANIZER, guests: ['a@example.com', 'b@example.com'], sequence: 1, stamp: STAMP }),
  });
  // The 29 March slot (09:00 summer time), moved to 11:00 with a third guest and without b.
  const slot = new Date(Date.UTC(2027, 2, 29, 7, 0));
  const moved = {
    ...series,
    recurrenceRule: null,
    startDate: new Date(Date.UTC(2027, 2, 29, 9, 0)),
    endDate: new Date(Date.UTC(2027, 2, 29, 10, 0)),
    unknownProperties: withInvitation(series.unknownProperties, { organizer: ORGANIZER, guests: ['a@example.com', 'c@example.com'], sequence: 2, stamp: STAMP }),
  };

  it('stores a same-UID override that the item keeps and reads back', () => {
    const updated = { ...series, ...withOccurrenceOverride(series, slot, moved) };
    const read = deserializeCalendarEvent(serializeCalendarEvent(updated));
    expect(read.uid).toBe(series.uid);
    expect(read.overrides).toHaveLength(1);
    expect(read.overrides![0]).toContain('RECURRENCE-ID;TZID=Europe/Berlin:20270329T090000');
    expect(read.overrides![0]).toContain('DTSTART;TZID=Europe/Berlin:20270329T110000');
    expect(readInvitation(read).guests).toEqual(['a@example.com', 'b@example.com']);
    expect(occurrenceInvitation(read, slot).guests).toEqual(['a@example.com', 'c@example.com']);
    expect(occurrenceInvitation(read, series.startDate).guests).toEqual(['a@example.com', 'b@example.com']);
  });

  it('moves a RECURRENCE-ID with the series and keeps its other parameters', () => {
    const { overrides, overridesForm } = withOccurrenceOverride(series, slot, moved);
    const before = {
      ...series, overridesForm,
      overrides: overrides!.map((block) => block.map((line) => line.replace('RECURRENCE-ID;', 'RECURRENCE-ID;RANGE=THISANDFUTURE;'))),
    };
    const after = { ...before, startDate: new Date(Date.UTC(2027, 2, 15, 9, 0)), endDate: new Date(Date.UTC(2027, 2, 15, 10, 0)) };
    expect(overridesMovedWith(before, after)!.overrides![0]).toContain('RECURRENCE-ID;RANGE=THISANDFUTURE;TZID=Europe/Berlin:20270329T100000');
  });

  it('sends the occurrence with its original RECURRENCE-ID and no rule', () => {
    const lines = logicalLines(buildInvitationIcs({
      method: 'REQUEST', event: moved, series, recurrenceId: slot, organizer: ORGANIZER, guest: 'c@example.com', sequence: 2, stamp: STAMP, includeDescription: false,
    }));
    expect(lines).toContain('RECURRENCE-ID;TZID=Europe/Berlin:20270329T090000');
    expect(lines).toContain('DTSTART;TZID=Europe/Berlin:20270329T110000');
    expect(lines.some((line) => line.startsWith('RRULE'))).toBe(false);
  });

  it('shows a series guest left out of an occurrence that occurrence as cancelled', () => {
    const updated = { ...series, ...withOccurrenceOverride(series, slot, moved) };
    const forB = invitationOverrides(updated, 'b@example.com');
    expect(forB).toHaveLength(1);
    expect(forB[0]!.cancelled).toBe(true);
    expect(invitationOverrides(updated, 'a@example.com')[0]!.cancelled).toBe(false);
    const lines = logicalLines(buildInvitationIcs({
      method: 'REQUEST', event: updated, organizer: ORGANIZER, guest: 'b@example.com', sequence: 2, stamp: STAMP,
      includeDescription: false, overrides: forB,
    }));
    // Left out of that date: it is excluded for this guest, not sent as a changed occurrence.
    expect(lines.filter((line) => line === 'BEGIN:VEVENT')).toHaveLength(1);
    expect(lines).toContain('EXDATE;TZID=Europe/Berlin:20270329T090000');
    const forA = logicalLines(buildInvitationIcs({
      method: 'REQUEST', event: updated, organizer: ORGANIZER, guest: 'a@example.com', sequence: 2, stamp: STAMP,
      includeDescription: false, overrides: invitationOverrides(updated, 'a@example.com'),
    }));
    expect(forA.filter((line) => line === 'BEGIN:VEVENT')).toHaveLength(2);
    expect(forA).toContain('RECURRENCE-ID;TZID=Europe/Berlin:20270329T090000');
    expect(forA).toContain('DTSTART;TZID=Europe/Berlin:20270329T110000');
    expect(forA.some((line) => line.startsWith('EXDATE'))).toBe(false);
  });
});

describe('more changed dates than one invitation carries', () => {
  const START = Date.UTC(2027, 0, 4, 9, 0);
  const DAY = 24 * 60 * 60 * 1000;
  const series = event({ timezone: 'UTC', startDate: new Date(START), endDate: new Date(START + 3600_000), recurrenceRule: 'FREQ=DAILY' });
  const request = (changed: number, left = 0) => ({
    method: 'REQUEST' as const, event: series, organizer: ORGANIZER, guest: 'a@example.com', sequence: 1, stamp: STAMP, includeDescription: false,
    overrides: Array.from({ length: changed + left }, (_, i) => {
      const at = new Date(START + (i + 1) * DAY);
      return { recurrenceId: at, event: { ...series, recurrenceRule: null, startDate: at, endDate: new Date(at.getTime() + 3600_000) }, cancelled: i >= changed };
    }),
  });

  it('are refused, not cut short', () => {
    const lines = logicalLines(buildInvitationIcs(request(50, 5)));
    expect(lines.filter((line) => line === 'BEGIN:VEVENT')).toHaveLength(51);
    expect(() => assertInvitationSendable(request(50, 5))).not.toThrow();
    expect(() => assertInvitationSendable(request(51))).toThrow(InvitationUnsupportedError);
    expect(() => buildInvitationIcs(request(51))).toThrow(InvitationUnsupportedError);
  });
});

describe('changed dates keep what was edited', () => {
  const series = event({
    timezone: 'Europe/Berlin',
    startDate: new Date(Date.UTC(2027, 2, 15, 8, 0)),
    endDate: new Date(Date.UTC(2027, 2, 15, 9, 0)),
    recurrenceRule: 'FREQ=WEEKLY',
    unknownProperties: withInvitation([], { organizer: ORGANIZER, guests: ['a@example.com', 'b@example.com'], sequence: 1, stamp: STAMP }),
  });
  const slot = new Date(Date.UTC(2027, 2, 29, 7, 0));
  const occurrence = (guests: string[], extra: Partial<CalendarEvent> = {}) => ({
    ...series,
    recurrenceRule: null,
    startDate: new Date(Date.UTC(2027, 2, 29, 9, 0)),
    endDate: new Date(Date.UTC(2027, 2, 29, 10, 0)),
    unknownProperties: withInvitation(series.unknownProperties, { organizer: ORGANIZER, guests, sequence: 4, stamp: STAMP, keepEmpty: true }),
    ...extra,
  });

  it('writes labels, reminders and kept subcomponents of the date, and sends none of them', () => {
    const edited = occurrence(['a@example.com'], {
      categories: ['Offsite'],
      alarms: [{ action: 'DISPLAY', trigger: '-PT1H', description: 'Planning' }],
      unknownComponents: [['BEGIN:X-NOTE', 'X-TEXT:kept', 'END:X-NOTE']],
    });
    const updated = { ...series, ...withOccurrenceOverride(series, slot, edited) };
    const read = deserializeCalendarEvent(serializeCalendarEvent(updated));
    const block = read.overrides![0]!;
    expect(block).toContain('CATEGORIES:Offsite');
    expect(block).toContain('TRIGGER:-PT1H');
    expect(block).toContain('X-TEXT:kept');
    expect(block).toContain('RECURRENCE-ID;TZID=Europe/Berlin:20270329T090000');
    const sent = logicalLines(buildInvitationIcs({
      method: 'REQUEST', event: read, organizer: ORGANIZER, guest: 'a@example.com', sequence: 5, stamp: STAMP,
      includeDescription: false, overrides: invitationOverrides(read, 'a@example.com'),
    }));
    expect(sent.some((line) => /^(CATEGORIES|BEGIN:VALARM|X-TEXT)/.test(line))).toBe(false);
  });

  it('keeps a date that every guest was removed from managed, so series guests stay excluded', () => {
    const updated = { ...series, ...withOccurrenceOverride(series, slot, occurrence([])) };
    const read = deserializeCalendarEvent(serializeCalendarEvent(updated));
    expect(occurrenceInvitation(read, slot)).toMatchObject({ managed: true, guests: [] });
    expect(invitationOverrides(read, 'a@example.com')[0]!.cancelled).toBe(true);
    expect(invitationOverrides(read, 'b@example.com')[0]!.cancelled).toBe(true);
    // Without keepEmpty the last guest's removal clears the invitation of a single event.
    expect(isInvitedEvent({ unknownProperties: withInvitation([], { organizer: ORGANIZER, guests: [], sequence: 2, stamp: STAMP }) })).toBe(false);
  });

  it('builds the next SEQUENCE on the highest of the series and its changed dates', () => {
    expect(invitationSequence(series)).toBe(1);
    const updated = { ...series, ...withOccurrenceOverride(series, slot, occurrence(['a@example.com'])) };
    expect(readInvitation(updated).sequence).toBe(1);
    expect(invitationSequence(updated)).toBe(4);
  });

  it('applies the guest changes of one date to the series list, not that list itself', () => {
    // Opened on a date with its own list [a, c]; c removed and d added, saved for all dates.
    expect(applyGuestChanges(['a@example.com', 'b@example.com'], ['a@example.com', 'c@example.com'], ['a@example.com', 'D@example.com']))
      .toEqual(['a@example.com', 'b@example.com', 'D@example.com']);
    expect(applyGuestChanges(['a@example.com', 'b@example.com'], ['a@example.com', 'b@example.com'], ['b@example.com']))
      .toEqual(['b@example.com']);
  });
});

describe('what a saved change sends', () => {
  it('requests new guests, updates continuing ones only on visible changes and cancels removed ones', () => {
    expect(plannedDeliveries(['a@example.com', 'b@example.com'], ['A@example.com', 'c@example.com'], false)).toEqual([
      { guest: 'c@example.com', method: 'REQUEST', cancelled: false },
      { guest: 'b@example.com', method: 'CANCEL', cancelled: false },
    ]);
    expect(plannedDeliveries(['a@example.com'], ['a@example.com'], true)).toEqual([
      { guest: 'a@example.com', method: 'REQUEST', cancelled: false },
    ]);
  });

  it('counts time, place, title, notes and recurrence as visible, not alarms or labels', () => {
    expect(isGuestVisiblePatch({ startDate: new Date() })).toBe(true);
    expect(isGuestVisiblePatch({ description: '' })).toBe(true);
    expect(isGuestVisiblePatch({ alarms: [], categories: [] })).toBe(false);
  });
});

it('bounds generated zone transitions around the start even with distant exceptions', () => {
  const series = event({ timezone: 'Europe/Berlin', recurrenceRule: 'FREQ=WEEKLY',
    exceptions: [new Date('2000-01-01T09:00:00Z'), new Date('2060-01-01T09:00:00Z')] });
  const ics = buildInvitationIcs({ method: 'REQUEST', event: series, organizer: ORGANIZER, guest: 'a@example.com', sequence: 1, stamp: STAMP, includeDescription: false });
  expect(ics).toContain('DTSTART:20270328T020000');
  expect(ics.match(/BEGIN:DAYLIGHT/g)!.length).toBeLessThanOrEqual(21);
});

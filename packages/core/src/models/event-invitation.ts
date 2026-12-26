/**
 * Email invitations for one event (iTIP over email, RFC 5546 and RFC 6047).
 *
 * The scheduling fields live inside the encrypted event as ordinary retained properties: one
 * ORGANIZER, one ATTENDEE per guest, SEQUENCE and DTSTAMP, and the marker `X-SILENTSUITE-INVITE:1`
 * that says this app manages them. Nothing else is stored: no recipient index, no outbox.
 *
 * What is sent is never the stored item. {@link buildInvitationIcs} writes a fresh VCALENDAR with
 * METHOD:REQUEST or METHOD:CANCEL for one guest, with only the fields a guest needs, so other
 * guests, alarms, labels and private extensions never leave the device.
 */
import { escapeText, foldRetainedLine, parseProperty, topLevelProperty } from '../utils/ical-parser.js';
import { isUtcTimeZone, resolveTimeZone, wallTimeInZone, zoneOffsetMs } from '../utils/zoned-time.js';
import { fromVEvent, inUtcForm, movedOccurrence, parseICalDateValue, shiftRecurrenceExclusions, toVEvent } from './calendar-event.js';
import type { CalendarEvent } from './calendar-event.js';
import type { RecurrenceMove } from '../utils/recurrence.js';

export const INVITATION_MARKER = 'X-SILENTSUITE-INVITE';
/** Guests per event, and recipients per hosted request. */
export const MAX_INVITATION_GUESTS = 10;
/** Changed occurrences written into one invitation. */
const MAX_INVITATION_OVERRIDES = 50;

/** The properties this module owns on a managed event; any other retained line is kept as it is. */
const MANAGED_PROPERTIES = new Set(['ORGANIZER', 'ATTENDEE', 'SEQUENCE', 'DTSTAMP', INVITATION_MARKER]);

export interface InvitationState {
  /** The event carries the marker: its scheduling fields were written by this app. */
  managed: boolean;
  /** Organizer mailbox, or null. */
  organizer: string | null;
  /** Guest mailboxes in stored order (normalized, deduplicated). */
  guests: string[];
  /** Highest SEQUENCE on the event (0 when none). */
  sequence: number;
  /** DTSTAMP as stored (`YYYYMMDDTHHMMSSZ`), or null. */
  stamp: string | null;
}

/** The scheduling fields to store for one revision of an invitation. */
export interface InvitationRevision {
  organizer: string;
  guests: readonly string[];
  sequence: number;
  stamp: string;
  /**
   * Keep the invitation managed when no guest is left. A changed date of an invited series that
   * every guest was removed from needs this: without the marker it would count the series' guests
   * as invited to it again.
   */
  keepEmpty?: boolean;
}

// ── Mailboxes ──

// The same alphabet and top-level label as the hosted service: an address it would refuse with the
// whole batch is refused here, while it is typed.
const LOCAL_PART = /^[A-Za-z0-9!$&'*+/=_~-]+(\.[A-Za-z0-9!$&'*+/=_~-]+)*$/;
const DOMAIN = /^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+([a-z]{2,63}|xn--[a-z0-9-]{0,58}[a-z0-9])$/i;

/**
 * One bare mailbox (`local@domain`), with the domain lowercased; null for anything else: display
 * names, lists, quoted local parts, IP literals, non-ASCII or control characters. The narrow form
 * keeps an address safe in a `mailto:` value, a mail header and a URL.
 */
export function normalizeMailbox(input: string): string | null {
  const value = input.trim().replace(/^mailto:/i, '');
  if (value.length === 0 || value.length > 254) return null;
  const at = value.lastIndexOf('@');
  if (at <= 0 || at > 64) return null;
  const local = value.slice(0, at);
  const domain = value.slice(at + 1);
  if (!LOCAL_PART.test(local) || !DOMAIN.test(domain)) return null;
  return `${local}@${domain.toLowerCase()}`;
}

/** Comparison key for deduplication: the whole address, case-insensitive. */
export function mailboxKey(mailbox: string): string {
  return mailbox.toLowerCase();
}

/** Valid, distinct mailboxes from `inputs`, in order, without `exclude` (the organizer). */
export function distinctMailboxes(inputs: readonly string[], exclude?: string | null): string[] {
  const seen = new Set<string>(exclude ? [mailboxKey(exclude)] : []);
  const result: string[] = [];
  for (const input of inputs) {
    const mailbox = normalizeMailbox(input);
    if (!mailbox || seen.has(mailboxKey(mailbox))) continue;
    seen.add(mailboxKey(mailbox));
    result.push(mailbox);
  }
  return result;
}

function mailboxFromCalAddress(value: string): string | null {
  return /^mailto:/i.test(value.trim()) ? normalizeMailbox(value) : null;
}

// ── Stored projection ──

function propertyName(line: string): string {
  return parseProperty(line).name;
}

/** The scheduling fields of an event or of one override block's retained lines. */
export function readInvitation(event: Pick<CalendarEvent, 'unknownProperties'>): InvitationState {
  return readInvitationLines(event.unknownProperties ?? []);
}

function readInvitationLines(lines: readonly string[]): InvitationState {
  const state: InvitationState = { managed: false, organizer: null, guests: [], sequence: 0, stamp: null };
  const guestKeys = new Set<string>();
  for (const line of lines) {
    const { name, value } = parseProperty(line);
    switch (name) {
      case INVITATION_MARKER:
        state.managed = state.managed || value.trim() === '1';
        break;
      case 'ORGANIZER':
        state.organizer ??= mailboxFromCalAddress(value);
        break;
      case 'ATTENDEE': {
        const guest = mailboxFromCalAddress(value);
        if (guest && !guestKeys.has(mailboxKey(guest))) {
          guestKeys.add(mailboxKey(guest));
          state.guests.push(guest);
        }
        break;
      }
      case 'SEQUENCE': {
        const sequence = /^\d{1,9}$/.test(value.trim()) ? Number(value.trim()) : 0;
        state.sequence = Math.max(state.sequence, sequence);
        break;
      }
      case 'DTSTAMP':
        if (/^\d{8}T\d{6}Z$/.test(value.trim())) state.stamp = value.trim();
        break;
    }
  }
  if (state.organizer && state.managed) {
    const organizer = mailboxKey(state.organizer);
    state.guests = state.guests.filter((guest) => mailboxKey(guest) !== organizer);
  }
  return state;
}

/** True when this app manages the event's invitation (the marker is set). */
export function isInvitedEvent(event: Pick<CalendarEvent, 'unknownProperties'>): boolean {
  return (event.unknownProperties ?? []).some(
    (line) => propertyName(line) === INVITATION_MARKER && parseProperty(line).value.trim() === '1',
  );
}

/**
 * Whether the organizer may manage invitations on this event: it is already managed, or it carries
 * no scheduling fields at all. An event that arrived with another organizer or with attendees (an
 * import, another client) is never taken over: imported attendees are not consent to send.
 */
export function canManageInvitation(event: Pick<CalendarEvent, 'unknownProperties' | 'overrides'>): boolean {
  if (isInvitedEvent(event)) return true;
  const lines = event.unknownProperties ?? [];
  if (lines.some((line) => {
    const name = propertyName(line);
    return name === 'ORGANIZER' || name === 'ATTENDEE' || name === 'RDATE';
  })) return false;
  // Changed occurrences from another client may carry their own scheduling.
  return !(event.overrides ?? []).some((block) => topLevelProperty(block, 'ORGANIZER') || topLevelProperty(block, 'ATTENDEE'));
}

/**
 * The event's retained lines with the scheduling fields of `revision`: the managed properties are
 * consumed once and written again; every other line is kept in order. With no guests left the
 * organizer, attendees and marker go, and SEQUENCE stays so a later invitation still counts up.
 */
export function withInvitation(unknownProperties: readonly string[] | undefined, revision: InvitationRevision): string[] | undefined {
  const kept = (unknownProperties ?? []).filter((line) => !MANAGED_PROPERTIES.has(propertyName(line)));
  const guests = distinctMailboxes(revision.guests, revision.organizer);
  const organizer = normalizeMailbox(revision.organizer);
  if (!organizer) throw new Error('Invalid organizer');
  if (!Number.isSafeInteger(revision.sequence) || revision.sequence < 0) throw new Error('Invalid sequence');
  if (!/^\d{8}T\d{6}Z$/.test(revision.stamp)) throw new Error('Invalid timestamp');
  const managed = guests.length === 0 && !revision.keepEmpty
    ? [`SEQUENCE:${revision.sequence}`]
    : [
      `ORGANIZER:mailto:${organizer}`,
      ...guests.map((guest) => `ATTENDEE;ROLE=REQ-PARTICIPANT;PARTSTAT=NEEDS-ACTION;RSVP=TRUE:mailto:${guest}`),
      `SEQUENCE:${revision.sequence}`,
      `DTSTAMP:${revision.stamp}`,
      `${INVITATION_MARKER}:1`,
    ];
  const lines = [...kept, ...managed];
  return lines.length > 0 ? lines : undefined;
}

/** `date` as an iCalendar UTC DATE-TIME (`YYYYMMDDTHHMMSSZ`), to the second. */
export function invitationStamp(date: Date): string {
  return utcValue(date);
}

// ── Transport file ──

export type InvitationMethod = 'REQUEST' | 'CANCEL';

export interface InvitationIcsInput {
  method: InvitationMethod;
  /** The saved event (a series master, a single event, or for a removed guest the event as it was). */
  event: CalendarEvent;
  organizer: string;
  guest: string;
  sequence: number;
  stamp: string;
  /** Notes are sent only when the organizer chose to include them. */
  includeDescription: boolean;
  /**
   * One occurrence of a series: the instant of its original slot. `event` is then that
   * occurrence's own fields (times, title), written without the series rule.
   */
  recurrenceId?: Date;
  /** The series `event` belongs to, for the RECURRENCE-ID form of an occurrence. */
  series?: CalendarEvent;
  /** The whole event (or occurrence) is cancelled, not only this guest's place in it. */
  cancelled?: boolean;
  /** Changed occurrences of a series to write after it (see {@link invitationOverrides}). */
  overrides?: readonly InvitationOverride[];
}

/** A changed occurrence of a series as one guest sees it. */
export interface InvitationOverride {
  recurrenceId: Date;
  event: CalendarEvent;
  /** The guest is not part of this occurrence, or it was cancelled. */
  cancelled: boolean;
}

export class InvitationUnsupportedError extends Error {
  constructor(readonly reason: 'floating' | 'zone' | 'recurrence') {
    super(`Invitation unsupported: ${reason}`);
    this.name = 'InvitationUnsupportedError';
  }
}

type TimeForm = { kind: 'date' } | { kind: 'utc' } | { kind: 'zone'; zone: string };

/** How an event's times are written: DATE, UTC, or local time with an IANA zone. Throws for forms a guest could misread. */
export function invitationTimeForm(event: Pick<CalendarEvent, 'allDay' | 'timezone' | 'floating'>): TimeForm {
  if (event.allDay) return { kind: 'date' };
  if (event.timezone) {
    const zone = resolveTimeZone(event.timezone);
    if (!zone) throw new InvitationUnsupportedError('zone');
    return isUtcTimeZone(zone) ? { kind: 'utc' } : { kind: 'zone', zone };
  }
  // A floating time means "the reader's own clock": each guest would see another instant.
  if (event.floating === true) throw new InvitationUnsupportedError('floating');
  return { kind: 'utc' };
}

/**
 * Throws when an occurrence cannot share its series' form: dates and times do not mix. A UTC and a
 * zoned time do, since both name an instant.
 */
function assertSameValueType(occurrence: TimeForm, series: TimeForm): void {
  if ((occurrence.kind === 'date') !== (series.kind === 'date')) throw new InvitationUnsupportedError('recurrence');
}

/** Throws {@link InvitationUnsupportedError} when the event cannot be sent as it is stored. */
export function assertInvitable(event: CalendarEvent): void {
  invitationTimeForm(event);
  if ((event.unknownProperties ?? []).some((line) => propertyName(line) === 'RDATE')) {
    throw new InvitationUnsupportedError('recurrence');
  }
  if (event.recurrenceRule && !isPlainRule(event.recurrenceRule)) throw new InvitationUnsupportedError('recurrence');
}

function isPlainRule(rule: string): boolean {
  return /^[A-Z0-9=;,+\-:]+$/i.test(rule) && /(^|;)FREQ=/i.test(rule) && rule.length <= 512;
}

function pad(n: number, width = 2): string {
  return String(n).padStart(width, '0');
}

function civilValue(civilMs: number, withTime: boolean): string {
  const d = new Date(civilMs);
  const date = `${pad(d.getUTCFullYear(), 4)}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}`;
  return withTime ? `${date}T${pad(d.getUTCHours())}${pad(d.getUTCMinutes())}${pad(d.getUTCSeconds())}` : date;
}

function utcValue(date: Date): string {
  return `${civilValue(Math.floor(date.getTime() / 1000) * 1000, true)}Z`;
}

/** All-day dates are stored as host-local midnights. */
function localDateValue(date: Date): string {
  return `${pad(date.getFullYear(), 4)}${pad(date.getMonth() + 1)}${pad(date.getDate())}`;
}

function timeProperty(name: string, date: Date, form: TimeForm): string {
  switch (form.kind) {
    case 'date':
      return `${name};VALUE=DATE:${localDateValue(date)}`;
    case 'utc':
      return `${name}:${utcValue(date)}`;
    case 'zone':
      return `${name};TZID=${form.zone}:${civilValue(wallTimeInZone(form.zone, Math.floor(date.getTime() / 1000) * 1000), true)}`;
  }
}

function textProperty(name: string, value: string): string {
  // Line breaks become \n; other control characters have no place in a text value.
  const clean = value.replace(/\r\n?/g, '\n').replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, '');
  return `${name}:${escapeText(clean)}`;
}

function ruleUntil(rule: string): number | null {
  const until = /(?:^|;)UNTIL=([0-9TZ]+)/i.exec(rule)?.[1];
  if (!until) return null;
  const at = parseICalDateValue(until).date.getTime();
  return Number.isFinite(at) ? at : null;
}

const DAY_MS = 24 * 60 * 60 * 1000;
const YEAR_MS = 365.25 * 24 * 60 * 60 * 1000;
const WEEK_MS = 7 * 24 * 60 * 60 * 1000;

function offsetValue(ms: number): string {
  const sign = ms < 0 ? '-' : '+';
  const total = Math.round(Math.abs(ms) / 1000);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  return `${sign}${pad(h)}${pad(m)}${s ? pad(s) : ''}`;
}

interface OffsetChange { at: number; before: number; after: number }

/** Every offset change of `zone` after `from` up to `to` (whole seconds, ms), from the platform's zone data. */
function offsetChanges(zone: string, from: number, to: number): OffsetChange[] {
  const changes: OffsetChange[] = [];
  let at = from;
  let offset = zoneOffsetMs(zone, from);
  while (at < to) {
    const next = Math.min(at + WEEK_MS, to);
    const nextOffset = zoneOffsetMs(zone, next);
    if (nextOffset !== offset) {
      // Narrow the change to the second.
      let lo = at;
      let hi = next;
      while (hi - lo > 1000) {
        const mid = Math.floor((lo + hi) / 2000) * 1000;
        if (zoneOffsetMs(zone, mid) === offset) lo = mid;
        else hi = mid;
      }
      changes.push({ at: hi, before: offset, after: nextOffset });
      offset = nextOffset;
    }
    at = next;
  }
  return changes;
}

function observance({ at, before, after }: OffsetChange, recurrence: string[] = []): string[] {
  const kind = after > before ? 'DAYLIGHT' : 'STANDARD';
  return [
    `BEGIN:${kind}`,
    `DTSTART:${civilValue(at + before, true)}`,
    `TZOFFSETFROM:${offsetValue(before)}`,
    `TZOFFSETTO:${offsetValue(after)}`,
    ...recurrence,
    `END:${kind}`,
  ];
}

/**
 * A VTIMEZONE for `zone` from the platform's zone data, valid from `fromMs` to `toMs`: one
 * observance at the start and one per offset change, each with an explicit start (no rule), so it
 * holds for past and announced future changes alike.
 */
export function generateVTimezone(zone: string, fromMs: number, toMs: number): string[] {
  const from = Math.floor(fromMs / 1000) * 1000;
  const offset = zoneOffsetMs(zone, from);
  return [
    'BEGIN:VTIMEZONE',
    `TZID:${zone}`,
    ...observance({ at: from, before: offset, after: offset }),
    ...offsetChanges(zone, from, toMs).flatMap((change) => observance(change)),
    'END:VTIMEZONE',
  ];
}

const WEEKDAYS = ['SU', 'MO', 'TU', 'WE', 'TH', 'FR', 'SA'];
const ZONE_YEARS_AHEAD = 20;
/** Any date falls on a given weekday again within 12 years, so a rule that is only nearly right fails by then. */
const MIN_RULE_YEARS = 12;

/** The yearly rule the last of `changes` follow through `lastYear`, and the index it starts at; null without one. */
function yearlyTail(changes: OffsetChange[], lastYear: number): { start: number; rule: string } | null {
  const local = changes.map(({ at, before }) => new Date(at + before));
  const last = local.at(-1)!;
  let ordinals: number[] | undefined;
  let start = changes.length;
  while (start > 0) {
    const date = local[start - 1]!;
    if (date.getUTCFullYear() !== lastYear - (changes.length - start)
      || date.getUTCMonth() !== last.getUTCMonth()
      || date.getUTCDay() !== last.getUTCDay()
      || date.getTime() % DAY_MS !== last.getTime() % DAY_MS) break;
    const day = date.getUTCDate();
    const days = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 0)).getUTCDate();
    const possible = [Math.ceil(day / 7), ...(day + 7 > days ? [-1] : [])];
    const common: number[] = ordinals ? ordinals.filter((n) => possible.includes(n)) : possible;
    if (common.length === 0) break;
    ordinals = common;
    start--;
  }
  if (!ordinals || changes.length - start < MIN_RULE_YEARS) return null;
  return { start, rule: `RRULE:FREQ=YEARLY;BYMONTH=${last.getUTCMonth() + 1};BYDAY=${ordinals[0]}${WEEKDAYS[last.getUTCDay()]}` };
}

/**
 * A VTIMEZONE named `tzid` with the rules of `zone`, for a calendar file that is kept: from the
 * year before `firstYear` (2000 at the latest) with no end where the zone has a yearly rule, else
 * for the next 20 years. An imported event keeps this definition, also when it is moved later, so
 * it must not end with the exported dates as {@link generateVTimezone} does. It is kept once per
 * event, hence yearly rules and date lists instead of one observance per change.
 */
export function generateLastingVTimezone(tzid: string, zone: string, firstYear: number): string[] {
  const from = Date.UTC(Math.max(1900, Math.min(2000, firstYear - 1)), 0, 1);
  const endYear = new Date().getUTCFullYear() + ZONE_YEARS_AHEAD;
  const offset = zoneOffsetMs(zone, from);
  const lines = ['BEGIN:VTIMEZONE', `TZID:${tzid}`, ...observance({ at: from, before: offset, after: offset })];
  const groups = new Map<string, OffsetChange[]>();
  for (const change of offsetChanges(zone, from, Date.UTC(endYear, 0, 1))) {
    const key = `${change.before}|${change.after}`;
    groups.set(key, [...(groups.get(key) ?? []), change]);
  }
  for (const changes of groups.values()) {
    const tail = yearlyTail(changes, endYear - 1);
    const listed = tail ? changes.slice(0, tail.start) : changes;
    const first = listed[0];
    if (first) {
      // ical.js 2.2.1 reads only the first value per RDATE and skips DTSTART when RDATE is present.
      const dates = listed.length > 1
        ? listed.map(({ at, before }) => `RDATE:${civilValue(at + before, true)}`)
        : [];
      lines.push(...observance(first, dates));
    }
    if (tail) lines.push(...observance(changes[tail.start]!, [tail.rule]));
  }
  lines.push('END:VTIMEZONE');
  return lines;
}

/** The span the VTIMEZONE of an invitation must cover, bounded so an open series is never expanded. */
function zoneSpan(input: InvitationIcsInput): [number, number] {
  const times = [input.event.startDate.getTime(), input.event.endDate.getTime()];
  if (input.recurrenceId) times.push(input.recurrenceId.getTime());
  for (const override of input.overrides ?? []) {
    times.push(override.recurrenceId.getTime(), override.event.startDate.getTime(), override.event.endDate.getTime());
  }
  for (const date of input.event.exceptions) times.push(date.getTime());
  const start = Math.min(...times);
  let end = Math.max(...times);
  const rule = input.recurrenceId ? null : input.event.recurrenceRule;
  if (rule) {
    // An open series is covered for ten years; the last observance continues after that.
    const until = ruleUntil(rule);
    end = Math.max(end, Math.min(until ?? Infinity, start + 10 * YEAR_MS));
  }
  return [start - 24 * 60 * 60 * 1000, end + 24 * 60 * 60 * 1000];
}

function eventLines(input: InvitationIcsInput, form: TimeForm, part: {
  event: CalendarEvent;
  recurrenceId?: Date;
  series: boolean;
  cancelled: boolean;
}): string[] {
  const { event } = part;
  const request = input.method === 'REQUEST';
  const lines = [
    'BEGIN:VEVENT',
    `UID:${event.uid}`,
    `DTSTAMP:${input.stamp}`,
    `SEQUENCE:${input.sequence}`,
  ];
  if (part.recurrenceId) lines.push(timeProperty('RECURRENCE-ID', part.recurrenceId, form));
  lines.push(timeProperty('DTSTART', event.startDate, form));
  lines.push(timeProperty('DTEND', event.endDate, form));
  if (part.series && event.recurrenceRule) {
    lines.push(`RRULE:${event.recurrenceRule.toUpperCase()}`);
    // A date this guest is not part of (or that was cancelled) is excluded for them, as the
    // hosted service writes it too.
    const left = request ? (input.overrides ?? []).filter((o) => o.cancelled).map((o) => o.recurrenceId) : [];
    const exdates = [...event.exceptions, ...left].sort((a, b) => a.getTime() - b.getTime());
    for (const date of exdates) lines.push(timeProperty('EXDATE', date, form));
  }
  lines.push(textProperty('SUMMARY', event.title));
  if (event.location) lines.push(textProperty('LOCATION', event.location));
  if (request && input.includeDescription && event.description) lines.push(textProperty('DESCRIPTION', event.description));
  lines.push(`ORGANIZER:mailto:${input.organizer}`);
  lines.push(request
    ? `ATTENDEE;ROLE=REQ-PARTICIPANT;PARTSTAT=NEEDS-ACTION;RSVP=TRUE:mailto:${input.guest}`
    : `ATTENDEE;ROLE=REQ-PARTICIPANT:mailto:${input.guest}`);
  // Only a whole cancellation says so; a removed guest's cancellation leaves the event's status alone.
  if (part.cancelled) lines.push('STATUS:CANCELLED');
  lines.push('END:VEVENT');
  return lines;
}

/**
 * Throws {@link InvitationUnsupportedError} when no invitation file can be written for `input`: a
 * time form or rule a guest could misread, or more changed dates than one invitation carries.
 */
export function assertInvitationSendable(input: InvitationIcsInput): void {
  // An occurrence takes the series' time form, which its RECURRENCE-ID must share.
  const form = invitationTimeForm(input.series ?? input.event);
  if (input.recurrenceId) {
    // A moved occurrence keeps its series' form; anything else cannot be named by RECURRENCE-ID.
    assertSameValueType(invitationTimeForm(input.event), form);
    return;
  }
  assertInvitable(input.event);
  // Refused rather than cut short: a guest would silently keep the old time of the dates left out.
  if (input.method === 'REQUEST' && (input.overrides ?? []).filter((o) => !o.cancelled).length > MAX_INVITATION_OVERRIDES) {
    throw new InvitationUnsupportedError('recurrence');
  }
}

/**
 * A fresh invitation file for one guest: VCALENDAR with METHOD, a generated VTIMEZONE when the
 * event is in a zone, and the event (or one occurrence), CRLF line ends, folded at 75 octets.
 */
export function buildInvitationIcs(input: InvitationIcsInput): string {
  assertInvitationSendable(input);
  const organizer = normalizeMailbox(input.organizer);
  const guest = normalizeMailbox(input.guest);
  if (!organizer || !guest) throw new Error('Invalid mailbox');
  if (!Number.isSafeInteger(input.sequence) || input.sequence < 0) throw new Error('Invalid sequence');
  if (!/^\d{8}T\d{6}Z$/.test(input.stamp)) throw new Error('Invalid timestamp');
  if (!/^[\x21-\x7e]{1,255}$/.test(input.event.uid)) throw new Error('Invalid UID');
  const normalized = { ...input, organizer, guest };
  const form = invitationTimeForm(input.series ?? input.event);

  const lines = [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//SilentSuite//Event invitation//EN',
    'CALSCALE:GREGORIAN',
    `METHOD:${input.method}`,
  ];
  if (form.kind === 'zone') lines.push(...generateVTimezone(form.zone, ...zoneSpan(input)));
  lines.push(...eventLines(normalized, form, {
    event: input.event,
    recurrenceId: input.recurrenceId,
    series: !input.recurrenceId,
    cancelled: input.cancelled === true,
  }));
  if (!input.recurrenceId && input.method === 'REQUEST') {
    for (const override of (input.overrides ?? []).filter((o) => !o.cancelled)) {
      lines.push(...eventLines(normalized, form, {
        event: { ...override.event, uid: input.event.uid },
        recurrenceId: override.recurrenceId,
        series: false,
        cancelled: override.cancelled,
      }));
    }
  }
  lines.push('END:VCALENDAR');
  return `${lines.map(foldRetainedLine).join('\r\n')}\r\n`;
}

// ── Occurrences of a series (one invited date, partial membership) ──

/** Form of a series' DTSTART, which a RECURRENCE-ID shares. */
function recurrenceIdLine(series: CalendarEvent, instance: Date): string {
  const form = invitationTimeForm(series);
  return timeProperty('RECURRENCE-ID', instance, form);
}

/** The instant a stored override's RECURRENCE-ID names, or null. */
export function overrideRecurrenceId(series: CalendarEvent, block: readonly string[]): Date | null {
  const rid = topLevelProperty(block, 'RECURRENCE-ID');
  if (!rid) return null;
  const tzid = rid.params['TZID']?.replace(/^"(.*)"$/, '$1') ?? (series.allDay ? undefined : series.timezone);
  const date = parseICalDateValue(rid.value, tzid).date;
  return Number.isFinite(date.getTime()) ? date : null;
}

/** The stored override block for the occurrence at `instance`, if any. */
export function overrideBlockAt(series: CalendarEvent, instance: Date): string[] | undefined {
  return (series.overrides ?? []).find((block) => overrideRecurrenceId(series, block)?.getTime() === instance.getTime());
}

/** A component's own property lines, without those of its subcomponents (an alarm's ATTENDEE). */
function ownLines(block: readonly string[]): string[] {
  let depth = 0;
  return block.filter((line) => {
    if (/^BEGIN:/i.test(line)) { depth++; return false; }
    if (/^END:/i.test(line)) { depth--; return false; }
    return depth === 1;
  });
}

/** The scheduling fields of one occurrence: its own when the override is managed, else the series'. */
export function occurrenceInvitation(series: CalendarEvent, instance: Date): InvitationState {
  const block = overrideBlockAt(series, instance);
  const own = block ? readInvitationLines(ownLines(block)) : null;
  return own?.managed ? own : readInvitation(series);
}

/**
 * The series with `occurrence` stored as a same-UID override of the slot at `instance`, written
 * by the normal event writer: its own times, text, labels, reminders, retained lines (its
 * scheduling fields) and retained subcomponents, with RECURRENCE-ID in the series' DTSTART form.
 * Any earlier override of that slot is replaced; the master keeps its UID, rule and guests.
 */
export function withOccurrenceOverride(series: CalendarEvent, instance: Date, occurrence: CalendarEvent): Pick<CalendarEvent, 'overrides' | 'overridesForm'> {
  const form = invitationTimeForm(series);
  assertSameValueType(invitationTimeForm(occurrence), form);
  const stored = inUtcForm(occurrence);
  const retained = (stored.unknownProperties ?? []).filter((line) => {
    const name = propertyName(line);
    return name !== 'RECURRENCE-ID' && name !== 'RRULE' && name !== 'RDATE' && name !== 'EXRULE' && name !== 'EXDATE';
  });
  const written = toVEvent({
    ...stored,
    uid: series.uid,
    recurrenceRule: null,
    exceptions: [],
    duration: undefined,
    unknownProperties: [recurrenceIdLine(series, instance), ...retained],
    overrides: undefined,
    overridesForm: undefined,
    vtimezones: undefined,
  });
  // Stored overrides are unfolded lines, as the item reader keeps them.
  const lines = written.replace(/\r?\n[ \t]/g, '').split(/\r?\n/).filter((line) => line.length > 0);
  const others = (series.overrides ?? []).filter((block) => overrideRecurrenceId(series, block)?.getTime() !== instance.getTime());
  return { overrides: [...others, lines], overridesForm: storedForm(form) };
}

function storedForm(form: TimeForm): CalendarEvent['overridesForm'] {
  return form.kind === 'date' ? 'date' : form.kind === 'zone' ? 'tzid' : 'utc';
}

/**
 * The changed dates of an invited series whose start moved from `before` to `after`: each
 * override's RECURRENCE-ID moves with its slot, by the same steps as the series' EXDATEs, so a date
 * keeps its own guests (or its emptied list) instead of naming a slot the series no longer has.
 * Only that line is rewritten; the date's own DTSTART and fields stay. Undefined when nothing
 * moved or the series changed between dates and times (the existing form handling applies).
 *
 * With `move` (one of the series' days moved) each date follows its own day. When two of them fall
 * together the one that stayed keeps its changes, and a cancelled date cancels no other.
 */
export function overridesMovedWith(before: CalendarEvent, after: CalendarEvent, move?: RecurrenceMove): Pick<CalendarEvent, 'overrides' | 'overridesForm'> | undefined {
  if (!before.overrides?.length) return undefined;
  let form: TimeForm;
  try {
    form = invitationTimeForm(after);
    if (invitationTimeForm(before).kind === 'date' ? form.kind !== 'date' : form.kind === 'date') return undefined;
  } catch {
    return undefined;
  }
  let moved = false;
  /** With `move`: the override kept for each slot, by its instant. */
  const kept = new Map<number, number>();
  const dropped = new Set<number>();
  const overrides = before.overrides.map((block, blockIndex) => {
    const at = overrideRecurrenceId(before, block);
    let depth = 0;
    const index = block.findIndex((line) => {
      if (/^BEGIN:/i.test(line)) depth++;
      else if (/^END:/i.test(line)) depth--;
      else return depth === 1 && /^RECURRENCE-ID[;:]/i.test(line);
      return false;
    });
    if (!at || index === -1) return block;
    let shifted: Date;
    if (move) {
      const slot = movedOccurrence(before, after, at, move);
      shifted = slot.date;
      const other = kept.get(shifted.getTime());
      if (slot.isLive && topLevelProperty(block, 'STATUS')?.value.toUpperCase() === 'CANCELLED') dropped.add(blockIndex);
      else if (other !== undefined && !slot.stayed) dropped.add(blockIndex);
      else {
        if (other !== undefined) dropped.add(other);
        kept.set(shifted.getTime(), blockIndex);
      }
    } else {
      shifted = shiftRecurrenceExclusions(before, before, after, [at])[0]!;
    }
    if (shifted.getTime() !== at.getTime()) moved = true;
    // Other parameters (RANGE=THISANDFUTURE) say which dates the override is for: they stay.
    const params = Object.entries(topLevelProperty(block, 'RECURRENCE-ID')!.params)
      .filter(([name]) => name !== 'TZID' && name !== 'VALUE')
      .map(([name, value]) => `;${name}=${value}`);
    const next = [...block];
    next[index] = timeProperty(`RECURRENCE-ID${params.join('')}`, shifted, form);
    return next;
  });
  return moved || dropped.size > 0 ? { overrides: overrides.filter((_, index) => !dropped.has(index)), overridesForm: storedForm(form) } : undefined;
}

/** Every guest of a series: its own, and those invited to one of its dates only. */
export function allInvitedGuests(series: CalendarEvent): string[] {
  const guests = [...readInvitation(series).guests];
  for (const block of series.overrides ?? []) {
    const own = readInvitationLines(ownLines(block));
    if (!own.managed) continue;
    for (const guest of own.guests) if (!guests.some((g) => mailboxKey(g) === mailboxKey(guest))) guests.push(guest);
  }
  return guests;
}

/**
 * The SEQUENCE the next invitation message of `series` builds on: the highest of the series' own
 * and its managed changed dates'. A date edited on its own counts up only its override, and a
 * later message for the whole series must not be older than what its guests already hold.
 */
export function invitationSequence(series: Pick<CalendarEvent, 'unknownProperties' | 'overrides'>): number {
  let sequence = readInvitation(series).sequence;
  for (const block of series.overrides ?? []) {
    const own = readInvitationLines(ownLines(block));
    if (own.managed) sequence = Math.max(sequence, own.sequence);
  }
  return sequence;
}

/**
 * `base` with the guests added to and removed from `opened` in `edited`. An edit opened on one
 * date's own guest list and saved for all dates changes the series' list by the same steps, not
 * by replacing it with that date's list.
 */
export function applyGuestChanges(base: readonly string[], opened: readonly string[], edited: readonly string[]): string[] {
  const openedKeys = new Set(opened.map(mailboxKey));
  const editedKeys = new Set(edited.map(mailboxKey));
  const kept = base.filter((guest) => !openedKeys.has(mailboxKey(guest)) || editedKeys.has(mailboxKey(guest)));
  const keptKeys = new Set(kept.map(mailboxKey));
  return [...kept, ...edited.filter((guest) => !openedKeys.has(mailboxKey(guest)) && !keptKeys.has(mailboxKey(guest)))];
}

/** The series' changed occurrences as `guest` sees them, for a whole-series request. */
export function invitationOverrides(series: CalendarEvent, guest: string): InvitationOverride[] {
  const key = mailboxKey(guest);
  const result: InvitationOverride[] = [];
  for (const block of series.overrides ?? []) {
    const recurrenceId = overrideRecurrenceId(series, block);
    if (!recurrenceId) continue;
    let event: CalendarEvent;
    try {
      event = fromVEvent(block.join('\r\n'));
    } catch {
      continue;
    }
    const own = readInvitationLines(ownLines(block));
    const member = !own.managed || own.guests.some((g) => mailboxKey(g) === key);
    result.push({ recurrenceId, event, cancelled: !member || event.status?.toUpperCase() === 'CANCELLED' });
  }
  return result;
}

// ── What a saved change sends ──

export interface InvitationDelivery {
  guest: string;
  method: InvitationMethod;
  /** For CANCEL: the whole event or occurrence is gone, not only this guest. */
  cancelled: boolean;
}

/**
 * Who gets what after a saved change. New guests get a request; continuing guests get one only
 * when something they see changed; removed guests get a cancellation of their place alone.
 */
export function plannedDeliveries(before: readonly string[], after: readonly string[], guestVisibleChange: boolean): InvitationDelivery[] {
  const beforeKeys = new Set(before.map(mailboxKey));
  const afterKeys = new Set(after.map(mailboxKey));
  return [
    ...after
      .filter((guest) => guestVisibleChange || !beforeKeys.has(mailboxKey(guest)))
      .map((guest) => ({ guest, method: 'REQUEST' as const, cancelled: false })),
    ...before
      .filter((guest) => !afterKeys.has(mailboxKey(guest)))
      .map((guest) => ({ guest, method: 'CANCEL' as const, cancelled: false })),
  ];
}

/** The fields whose change a guest sees, and that therefore count up SEQUENCE. */
export const GUEST_VISIBLE_FIELDS = [
  'title', 'location', 'description', 'startDate', 'endDate', 'allDay', 'timezone', 'floating',
  'recurrenceRule', 'exceptions', 'startWallClock', 'duration',
] as const satisfies readonly (keyof CalendarEvent)[];

export function isGuestVisiblePatch(patch: Partial<CalendarEvent>): boolean {
  return GUEST_VISIBLE_FIELDS.some((field) => field in patch);
}

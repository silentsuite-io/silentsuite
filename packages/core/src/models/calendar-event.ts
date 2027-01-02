import { parseICalDateValue, parseVEvent, generateVEvent, partitionRetainedRDates, recurrenceIdMatchesStart, splitCalendarItem, topLevelProperty, generateRetainedComponent } from '../utils/ical-parser.js';
import type { VEvent, VAlarm } from '../utils/ical-parser.js';
import { resolveTimeZone, decodeTimeZone, encodeTimeZone, formatterFor, isKnownTimeZone, isUtcTimeZone, wallTimeInZone, wallTimeToInstant } from '../utils/zoned-time.js';
import { expandRecurrence, recurrenceSlots, moveRecurrence, occurrenceWallClock, occurrencesBefore, retimeUntil, untilLastDay } from '../utils/recurrence.js';
import type { RecurrenceMove } from '../utils/recurrence.js';
import type { DateRange } from './types.js';
import { parseICalDurationSeconds } from '../utils/ical-duration.js';

export interface CalendarEvent {
  id: string;
  uid: string;
  title: string;
  description: string;
  descriptionLine?: string;
  location: string;
  startDate: Date;
  endDate: Date;
  allDay: boolean;
  recurrenceRule: string | null;
  exceptions: Date[];
  alarms: VAlarm[];
  /** User-defined labels/categories for grouping and filtering.
   *  Round-tripped via the ICS CATEGORIES property (comma-separated).
   *  Optional so existing callers keep compiling; deserialize paths default to []. */
  categories?: string[];
  calendarId?: string;
  /** Source timezone label (IANA, Windows or custom). Computation resolves it separately. When absent,
   *  falls back to user default timezone, then local system timezone. */
  timezone?: string;
  /** True only when a timed DTSTART was read as RFC 5545 floating time (no Z, no TZID).
   *  Such events keep host-local semantics and are written back floating. Omitted otherwise.
   *  `allDay` and `timezone` take precedence over this flag. */
  floating?: true;
  /** Intended DTSTART wall clock (`YYYYMMDDTHHMMSS`) of a timed TZID event whose wall time does
   *  not exist in its zone (a DST gap), so it cannot be recovered from `startDate`. Present only
   *  in that case. Used only while it still resolves to `startDate` in `timezone`. */
  startWallClock?: string;
  /** The source DURATION of an event read without DTEND. Written back instead of DTEND while
   *  it still gives `endDate` from `startDate`, so nominal days and weeks keep their meaning
   *  for every occurrence. Omitted otherwise. */
  duration?: string;
  /** STATUS and TRANSP from the source, written back unchanged. Omitted when absent. */
  status?: string;
  transp?: string;
  /** Unsupported VEVENT property lines and subcomponents, kept so a web save does not
   *  drop them (attendees, organizer, CLASS, SEQUENCE, X-properties and the like).
   *  Revalidated when written. Omitted when there are none. */
  unknownProperties?: string[];
  unknownComponents?: string[][];
  /** The item's VTIMEZONE blocks (unfolded lines), written back unchanged. Omitted when none. */
  vtimezones?: string[][];
  /** VEVENTs of the same UID with a RECURRENCE-ID (changed occurrences), as unfolded lines,
   *  written back after the event. Omitted when none. See {@link serializeCalendarEvent}. */
  overrides?: string[][];
  /** The DTSTART form (`date`, `utc`, `floating` or `tzid`) the overrides were read with. Set
   *  with `overrides`. */
  overridesForm?: StartForm;
  created: Date;
  updated: Date;
}

function formatICalDate(date: Date, allDay: boolean): string {
  if (allDay) {
    const y = date.getFullYear();
    const m = String(date.getMonth() + 1).padStart(2, '0');
    const d = String(date.getDate()).padStart(2, '0');
    return `${y}${m}${d}`;
  }
  return formatICalDateTime(date);
}

/** Format a Date as a local wall-clock iCal datetime string (no Z suffix) for
 * use with DTSTART;TZID=... properties. This preserves the local time in the
 * given timezone rather than converting to UTC.
 */
function formatICalDateTimeLocal(date: Date, tzid: string): string {
  const parts = formatterFor(resolveTimeZone(tzid) ?? 'UTC').formatToParts(date);
  const p = (type: string) => parts.find((x) => x.type === type)?.value ?? '00';
  const year = p('year');
  const month = p('month');
  const day = p('day');
  const hour = p('hour') === '24' ? '00' : p('hour'); // midnight edge case
  const minute = p('minute');
  const second = p('second');
  return `${year}${month}${day}T${hour}${minute}${second}`;
}

/** Host-local wall clock without Z or TZID, for events that were read as floating. */
function formatICalDateTimeFloating(date: Date): string {
  const y = date.getFullYear();
  const mo = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  const h = String(date.getHours()).padStart(2, '0');
  const mi = String(date.getMinutes()).padStart(2, '0');
  const s = String(date.getSeconds()).padStart(2, '0');
  return `${y}${mo}${d}T${h}${mi}${s}`;
}

function formatICalDateTime(date: Date): string {
  // Emit UTC with Z suffix so events have a timezone anchor across all sync
  // clients and timezones. Floating-time (no Z, no TZID) would cause events
  // to shift when viewed from a different timezone.
  const y = date.getUTCFullYear();
  const mo = String(date.getUTCMonth() + 1).padStart(2, '0');
  const d = String(date.getUTCDate()).padStart(2, '0');
  const h = String(date.getUTCHours()).padStart(2, '0');
  const mi = String(date.getUTCMinutes()).padStart(2, '0');
  const s = String(date.getUTCSeconds()).padStart(2, '0');
  return `${y}${mo}${d}T${h}${mi}${s}Z`;
}

export { parseICalDateValue };

/**
 * True for an RFC 5545 floating DATE-TIME: a timed value with neither a TZID parameter nor a
 * trailing Z. DATE values (VALUE=DATE or 8 digits) are never floating.
 */
export function isFloatingICalDateTime(value: string, params?: Record<string, string>): boolean {
  if (params?.['VALUE']?.toUpperCase() === 'DATE') return false;
  const clean = value.replace(/[^0-9TZ]/g, '');
  if (clean.length <= 8) return false;
  if (clean.endsWith('Z')) return false;
  return !params?.['TZID'];
}

/** Decode a `YYYYMMDDTHHMMSS` wall clock to civil ms (`Date.UTC(fields)`), or null. */
function wallClockToCivil(wall: string): number | null {
  const m = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})$/.exec(wall);
  if (!m) return null;
  return Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4]), Number(m[5]), Number(m[6]));
}

function civilToWallClock(civil: number): string {
  const d = new Date(civil);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}T${pad(d.getUTCHours())}${pad(d.getUTCMinutes())}${pad(d.getUTCSeconds())}`;
}

/**
 * For a timed iCalendar wall-clock value (Z-less DATE-TIME text) in a zone Intl knows: returns the
 * normalized `YYYYMMDDTHHMMSS` value when that wall time does not round-trip through its resolved
 * instant (it lies in a DST gap); otherwise undefined.
 */
export function gapWallClock(timeZone: string | undefined, value: string): string | undefined {
  if (!timeZone) return undefined;
  timeZone = resolveTimeZone(timeZone);
  if (!timeZone) return undefined;
  const clean = value.replace(/[^0-9TZ]/g, '');
  if (clean.length < 15 || clean.endsWith('Z')) return undefined;
  const wall = clean.slice(0, 15);
  const civil = wallClockToCivil(wall);
  if (civil === null) return undefined;
  const instant = wallTimeToInstant(timeZone, civil);
  if (instant === null) return undefined;
  return civilToWallClock(wallTimeInZone(timeZone, instant)) === wall ? undefined : wall;
}

/**
 * The event's `startWallClock` if it is still consistent with the event: timed, with a known
 * `timezone`, and resolving to exactly `startDate`. Otherwise undefined (callers then derive the
 * wall clock from `startDate`).
 */
export function validStartWallClock(
  event: Pick<CalendarEvent, 'allDay' | 'timezone' | 'startDate' | 'startWallClock'>,
): string | undefined {
  const wall = event.startWallClock;
  const timeZone = event.timezone ? resolveTimeZone(event.timezone) : undefined;
  if (!wall || event.allDay || !timeZone || !isKnownTimeZone(timeZone)) return undefined;
  const civil = wallClockToCivil(wall);
  if (civil === null) return undefined;
  return wallTimeToInstant(timeZone, civil) === event.startDate.getTime() ? wall : undefined;
}

/**
 * The series wall clock (`YYYYMMDDTHHMMSS`) of the occurrence of a recurring TZID event at
 * `instance`, derived from the series' own recurrence stepping. Undefined when the event is not a
 * timed recurring event in a known zone, or `instance` is not exactly one generated occurrence.
 */
export function eventOccurrenceWallClock(master: CalendarEvent, instance: Date): string | undefined {
  const timeZone = master.timezone ? resolveTimeZone(master.timezone) : undefined;
  if (!master.recurrenceRule || master.allDay || !timeZone || !isKnownTimeZone(timeZone)) return undefined;
  return occurrenceWallClock(master.recurrenceRule, master.startDate, instance, {
    timeZone,
    startWallClock: validStartWallClock(master),
  });
}

/**
 * The zone in which an event's recurrence repeats DTSTART's wall clock.
 * Precedence: all-day (host-local dates) > TZID > floating (host-local) > explicit UTC.
 * Returns undefined for host-local expansion.
 */
export function recurrenceTimeZone(
  event: Pick<CalendarEvent, 'allDay' | 'timezone' | 'floating'>,
): string | undefined {
  if (event.allDay) return undefined;
  if (event.timezone) return resolveTimeZone(event.timezone) ?? 'UTC';
  if (event.floating === true) return undefined;
  return 'UTC';
}

/**
 * The RRULE for a series that continues `master` from its occurrence at `instance` (a "this and
 * future" split). A COUNT keeps only the occurrences still to come from `instance` on, so the two
 * series together have as many occurrences as the original; other rules are returned unchanged.
 */
export function recurrenceRuleFrom(master: CalendarEvent, instance: Date): string | null {
  const rule = master.recurrenceRule;
  if (!rule) return rule;
  const parts = rule.split(';');
  const countIndex = parts.findIndex((part) => /^COUNT=/i.test(part));
  if (countIndex === -1) return rule;
  const count = Number.parseInt(parts[countIndex]!.slice('COUNT='.length), 10);
  if (!Number.isFinite(count)) return rule;
  const before = occurrencesBefore(rule, master.startDate, instance, {
    timeZone: recurrenceTimeZone(master),
    startWallClock: validStartWallClock(master),
  });
  parts[countIndex] = `COUNT=${Math.max(1, count - before)}`;
  return parts.join(';');
}

/** Whether the event has more than one date: a repeat rule or extra dates (RDATE). */
export function isRepeating(event: Pick<CalendarEvent, 'recurrenceRule' | 'unknownProperties'>): boolean {
  return !!event.recurrenceRule || event.unknownProperties?.some((line) => /^RDATE[;:]/i.test(line)) === true;
}

/** The event's extra dates, kept as retained RDATE lines. A period counts from its start. */
export function extraDates(event: Pick<CalendarEvent, 'allDay' | 'timezone' | 'unknownProperties'>): Date[] {
  return [...splitRetainedRecurrenceDates(event, new Date(-8.64e15)).fromInstants].map((at) => new Date(at));
}

/**
 * Expand a repeating event's occurrences within `range`, in the event's own anchor zone,
 * with its extra dates and without its EXDATEs. Returns [] for an event with a single date.
 */
export function expandEventRecurrence(event: CalendarEvent, range: DateRange): Date[] {
  if (!isRepeating(event)) return [];
  const ruled = event.recurrenceRule
    ? expandRecurrence(event.recurrenceRule, event.startDate, range, event.exceptions, {
      timeZone: recurrenceTimeZone(event),
      startWallClock: validStartWallClock(event),
    })
    : [];
  const extra = extraDates(event);
  if (!event.recurrenceRule) extra.push(event.startDate);
  if (extra.length === 0) return ruled;
  const excluded = new Set(event.exceptions.map((date) => date.getTime()));
  const dates = new Set(ruled.map((date) => date.getTime()));
  for (const date of extra) {
    if (date >= range.start && date <= range.end && !excluded.has(date.getTime())) dates.add(date.getTime());
  }
  return [...dates].sort((a, b) => a - b).map((at) => new Date(at));
}

/**
 * End of an event that has DURATION instead of DTEND (RFC 5545 §3.3.6). Weeks and days are
 * nominal: they keep the wall clock in `timeZone` (host-local when undefined, as for all-day and
 * floating events), so P1D across a DST change is 23 or 25 hours. Hours, minutes and seconds are
 * exact. Null for a missing, negative, zero or unreadable duration, or a timed part on an all-day
 * event.
 */
export function addICalDuration(start: Date, duration: string, allDay: boolean, timeZone: string | undefined): Date | null {
  const match = duration.match(/^\+?P(?:(\d+)W)?(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?$/i);
  if (!match) return null;
  const [weeks, days, hours, minutes, seconds] = match.slice(1, 6).map((v) => Number(v ?? 0)) as [
    number, number, number, number, number,
  ];
  if (weeks + days + hours + minutes + seconds === 0) return null;
  if (allDay && hours + minutes + seconds !== 0) return null;
  const nominalDays = weeks * 7 + days;
  let afterDays: number;
  if (timeZone === 'UTC' || nominalDays === 0) {
    afterDays = start.getTime() + nominalDays * 86_400_000;
  } else if (timeZone && isKnownTimeZone(timeZone)) {
    const wall = wallTimeInZone(timeZone, start.getTime()) + nominalDays * 86_400_000;
    const instant = wallTimeToInstant(timeZone, wall);
    if (instant === null) return null;
    afterDays = instant;
  } else {
    const local = new Date(start);
    local.setDate(local.getDate() + nominalDays);
    // A skipped midnight can start a date at 01:00. Its exclusive end is still a date boundary.
    if (allDay) local.setHours(0, 0, 0, 0);
    afterDays = local.getTime();
  }
  return new Date(afterDays + ((hours * 60 + minutes) * 60 + seconds) * 1000);
}

/** The event's source DURATION while it still gives `endDate` from `startDate`; otherwise undefined. */
function currentDuration(
  event: Pick<CalendarEvent, 'allDay' | 'timezone' | 'floating' | 'duration' | 'startDate' | 'endDate'>,
): string | undefined {
  if (event.duration === undefined) return undefined;
  const end = addICalDuration(event.startDate, event.duration, event.allDay, recurrenceTimeZone(event));
  return end?.getTime() === event.endDate.getTime() ? event.duration : undefined;
}

/**
 * Convert a CalendarEvent to an iCalendar VEVENT string.
 */
export function toVEvent(event: CalendarEvent): string {
  const tzid = event.allDay ? undefined : event.timezone;
  // Precedence: all-day > TZID > floating > explicit UTC. A floating source is written back
  // floating instead of being converted to a UTC instant.
  const floating = !event.allDay && !tzid && event.floating === true;
  const formatTimed = (d: Date): string =>
    tzid
      ? formatICalDateTimeLocal(d, tzid)
      : floating
        ? formatICalDateTimeFloating(d)
        : formatICalDate(d, event.allDay);

  // Keep the source DURATION while it still describes the event's length; otherwise write DTEND.
  const keepDuration = currentDuration(event) !== undefined;

  // An exclusion whose wall clock in the zone does not read back as the same instant (the
  // repeated hour of a DST change) is written in UTC on its own EXDATE line, so it keeps its
  // instant. RFC 5545 allows UTC EXDATE values with a TZID DTSTART.
  const exdateUtc = tzid
    ? event.exceptions.map((d) => {
      const second = Math.floor(d.getTime() / 1000) * 1000;
      return parseICalDateValue(formatICalDateTimeLocal(d, tzid), tzid).date.getTime() !== second;
    })
    : [];
  const anyExdateUtc = exdateUtc.some(Boolean);

  const vevent: VEvent = {
    uid: event.uid,
    // A DST-gap DTSTART is written with its intended wall clock, which the instant cannot recover.
    dtstart: validStartWallClock(event) ?? formatTimed(event.startDate),
    dtend: keepDuration ? undefined : formatTimed(event.endDate),
    duration: keepDuration ? event.duration : undefined,
    summary: event.title,
    description: event.description,
    descriptionLine: event.descriptionLine,
    location: event.location || undefined,
    rrule: event.recurrenceRule ?? undefined,
    exdate:
      event.exceptions.length > 0
        ? event.exceptions.map((d, i) => (exdateUtc[i] ? formatICalDateTime(d) : formatTimed(d)))
        : undefined,
    exdateParams:
      event.exceptions.length > 0
        ? event.allDay ? { VALUE: 'DATE' } : tzid ? { TZID: tzid } : undefined
        : undefined,
    exdateTzids: anyExdateUtc ? exdateUtc.map((utc) => (utc ? undefined : tzid)) : undefined,
    valarms: event.alarms.length > 0 ? event.alarms : undefined,
    categories: event.categories && event.categories.length > 0 ? event.categories : undefined,
    status: event.status,
    transp: event.transp,
    unknownProperties: event.unknownProperties,
    unknownComponents: event.unknownComponents,
    created: formatICalDateTime(event.created),
    lastModified: formatICalDateTime(event.updated),
  };

  if (event.allDay) {
    vevent.dtstartParams = { VALUE: 'DATE' };
    if (vevent.dtend) vevent.dtendParams = { VALUE: 'DATE' };
  } else if (tzid) {
    vevent.dtstartParams = { TZID: tzid };
    if (vevent.dtend) vevent.dtendParams = { TZID: tzid };
  }

  return generateVEvent(vevent);
}

/**
 * Parse an iCalendar VEVENT string into a CalendarEvent. A VCALENDAR item is read from its series
 * VEVENT; its VTIMEZONE blocks and same-UID RECURRENCE-ID overrides are kept for writing back.
 */
export function fromVEvent(veventStr: string): CalendarEvent {
  const item = splitCalendarItem(veventStr);
  const event = readVEvent(item ? item.main : veventStr);
  if (item && item.vtimezones.length > 0) event.vtimezones = item.vtimezones;
  if (item && item.overrides.length > 0) {
    event.overrides = item.overrides;
    event.overridesForm = startForm(event);
  }
  return event;
}

/**
 * Names UTC as the event's own zone beside a UTC value. `...Z` alone cannot tell a chosen UTC from
 * the plain instant most apps write, which the web app shows in the user's zone.
 */
const UTC_ZONE_PROPERTY = 'X-SILENTSUITE-TZID';
const UTC_ZONE_LINE = new RegExp(`^${UTC_ZONE_PROPERTY}:(.*)$`, 'i');

function readVEvent(veventStr: string): CalendarEvent {
  const vevent = parseVEvent(veventStr);

  const isAllDay =
    vevent.dtstartParams?.['VALUE'] === 'DATE' || vevent.dtstart.length === 8;

  const startTzid = vevent.dtstartParams?.['TZID'] ? decodeTimeZone(vevent.dtstartParams['TZID']) : undefined;
  const endTzid = vevent.dtendParams?.['TZID'] ?? startTzid;
  const startParsed = parseICalDateValue(vevent.dtstart, startTzid);
  const startIsFloating = !isAllDay && isFloatingICalDateTime(vevent.dtstart, vevent.dtstartParams);
  const endFromDuration = !vevent.dtend && vevent.duration
    ? addICalDuration(
      startParsed.date,
      vevent.duration,
      isAllDay,
      recurrenceTimeZone({ allDay: isAllDay, timezone: startTzid, floating: startIsFloating || undefined }),
    )
    : null;
  const endParsed = vevent.dtend
    ? parseICalDateValue(vevent.dtend, endTzid)
    : {
      date: endFromDuration
        ?? (isAllDay && !vevent.duration ? addICalDuration(startParsed.date, 'P1D', true, undefined) : null)
        ?? new Date(startParsed.date),
      allDay: startParsed.allDay,
    };

  const noZoneTzid = isAllDay ? undefined : startTzid;
  const exdateTzid = vevent.exdateParams?.['TZID'] ?? noZoneTzid;
  const exceptions = (vevent.exdate ?? []).map(
    (d, i) => parseICalDateValue(d, vevent.exdateTzids ? vevent.exdateTzids[i] || noZoneTzid : exdateTzid).date,
  );

  // Captured from the wire value before parsing: a gap wall time cannot be recovered later.
  const startWallClock = isAllDay ? undefined : gapWallClock(startTzid, vevent.dtstart);

  // The marker counts only for a UTC start: another app may have moved the event to another form.
  const utcLabel = (vevent.unknownProperties ?? []).map((line) => UTC_ZONE_LINE.exec(line)?.[1]).find(Boolean);
  const utcZone = !isAllDay && !startTzid && /Z$/i.test(vevent.dtstart) && utcLabel && isUtcTimeZone(utcLabel) ? utcLabel : undefined;
  const unknownProperties = (vevent.unknownProperties ?? []).filter((line) => !UTC_ZONE_LINE.test(line));

  const now = new Date();

  return {
    id: vevent.uid,
    uid: vevent.uid,
    title: vevent.summary ?? '',
    description: vevent.description ?? '',
    ...(vevent.descriptionLine ? { descriptionLine: vevent.descriptionLine } : {}),
    location: vevent.location ?? '',
    startDate: startParsed.date,
    endDate: endParsed.date,
    allDay: isAllDay,
    recurrenceRule: vevent.rrule ?? null,
    exceptions,
    alarms: vevent.valarms ?? [],
    // Preserve CATEGORIES for round-trip; default to [] for legacy records
    categories: vevent.categories ?? [],
    // Preserve the TZID from DTSTART so we can round-trip it correctly
    timezone: startTzid ?? utcZone,
    ...(startIsFloating ? { floating: true as const } : {}),
    ...(startWallClock ? { startWallClock } : {}),
    ...(endFromDuration ? { duration: vevent.duration! } : {}),
    ...(vevent.status ? { status: vevent.status } : {}),
    ...(vevent.transp ? { transp: vevent.transp } : {}),
    ...(unknownProperties.length > 0 ? { unknownProperties } : {}),
    ...(vevent.unknownComponents
      ? { unknownComponents: vevent.unknownComponents.map((block) => [...block]) }
      : {}),
    created: vevent.created ? parseICalDateValue(vevent.created).date : now,
    updated: vevent.lastModified ? parseICalDateValue(vevent.lastModified).date : now,
  };
}

/**
 * End of the occurrence of `event` that starts at `start`: for an all-day event as many calendar
 * days later as the event has (a day can last 23 or 25 hours), otherwise its source DURATION
 * applied with nominal days and weeks in the event's own zone while that DURATION still matches
 * the event, otherwise its fixed length.
 */
export function occurrenceEnd(
  event: Pick<CalendarEvent, 'allDay' | 'timezone' | 'floating' | 'duration' | 'startDate' | 'endDate'>,
  start: Date,
  timedOverride = false,
): Date {
  if (event.allDay) {
    const days = (recurrenceCivil(event.endDate, undefined, true) - recurrenceCivil(event.startDate, undefined, true)) / 86_400_000;
    // A synced task can start on a date but still have a due hour. Keep that local
    // hour across clock changes, plus any time shift from a changed occurrence.
    const end = event.endDate;
    const dayStart = (date: Date) => new Date(date.getFullYear(), date.getMonth(), date.getDate());
    const due = new Date(start.getFullYear(), start.getMonth(), start.getDate() + days);
    // Midnight can be skipped. The first instant of a date is still a day boundary.
    if (end.getTime() !== dayStart(end).getTime()) {
      due.setHours(end.getHours(), end.getMinutes(), end.getSeconds(), end.getMilliseconds());
    } else if (timedOverride) {
      // Inherit calendar days from the override's clock, even when midnight was skipped.
      const moved = new Date(start);
      moved.setDate(moved.getDate() + days);
      return moved;
    }
    // Expansion repeats the first day's clock even when that day began at 01:00.
    // Only a different start time represents a moved occurrence.
    const first = event.startDate;
    const usual = dayStart(start).setHours(first.getHours(), first.getMinutes(), first.getSeconds(), first.getMilliseconds());
    return start.getTime() === usual ? due : new Date(due.getTime() + (start.getTime() - dayStart(start).getTime()));
  }
  const duration = currentDuration(event);
  const nominal = duration !== undefined
    ? addICalDuration(start, duration, event.allDay, recurrenceTimeZone(event))
    : null;
  return nominal ?? new Date(start.getTime() + (event.endDate.getTime() - event.startDate.getTime()));
}

/** An instant read in the calendar's recurrence frame, using UTC fields for civil arithmetic. */
function recurrenceCivil(date: Date, zone: string | undefined, allDay: boolean): number {
  if (zone === 'UTC') return date.getTime();
  if (zone) return wallTimeInZone(zone, date.getTime());
  const y = date.getFullYear();
  const m = date.getMonth();
  const d = date.getDate();
  return allDay ? Date.UTC(y, m, d) : Date.UTC(y, m, d, date.getHours(), date.getMinutes(), date.getSeconds(), date.getMilliseconds());
}

/** The event's first wall clock in its recurrence frame, as civil ms. */
function startCivil(event: CalendarEvent): number {
  const wall = validStartWallClock(event);
  return (wall ? wallClockToCivil(wall) : null) ?? recurrenceCivil(event.startDate, recurrenceTimeZone(event), event.allDay);
}

/** The wall clock of the date of `master` at `date` in `zone`, its recurrence frame, as civil ms. */
function occurrenceCivil(master: CalendarEvent, date: Date, zone: string | undefined, allDay: boolean): number {
  // A normalized gap instant can otherwise look like an hour later than its original slot.
  const wall = zone && zone !== 'UTC' && !master.allDay
    ? eventOccurrenceWallClock(master, date)
    : master.floating && master.recurrenceRule
      ? occurrenceWallClock(master.recurrenceRule, master.startDate, date)
      : undefined;
  return (wall ? wallClockToCivil(wall) : null) ?? recurrenceCivil(date, zone, allDay);
}

/** The instant of a wall clock (civil ms) in the event's recurrence frame. */
function civilInstant(event: CalendarEvent, civil: number): Date {
  const zone = recurrenceTimeZone(event);
  if (zone === 'UTC') return new Date(civil);
  if (zone) return new Date(wallTimeToInstant(zone, civil) ?? civil);
  const local = new Date(civil);
  return event.allDay
    ? new Date(local.getUTCFullYear(), local.getUTCMonth(), local.getUTCDate())
    : new Date(local.getUTCFullYear(), local.getUTCMonth(), local.getUTCDate(),
      local.getUTCHours(), local.getUTCMinutes(), local.getUTCSeconds(), local.getUTCMilliseconds());
}

const ruleUntil = (rule: string): string | undefined => /(?:^|;)UNTIL=([^;]*)/i.exec(rule)?.[1];

/** The last day (YYYY-MM-DD) on which the UNTIL of a series lets in one of its dates. */
export function recurrenceLastDay(event: CalendarEvent): string | undefined {
  return event.recurrenceRule ? untilLastDay(event.recurrenceRule, startCivil(event), recurrenceTimeZone(event)) : undefined;
}

/** The rule of `after`, an edit of `before` to another time or zone, ending with the same date. An end changed in the same edit is kept as chosen. */
export function retimedRecurrenceRule(before: CalendarEvent, after: CalendarEvent): string | null {
  const rule = after.recurrenceRule;
  if (!rule || !before.recurrenceRule || before.allDay || after.allDay || ruleUntil(before.recurrenceRule) !== ruleUntil(rule)) return rule;
  const from = startCivil(before);
  const to = startCivil(after);
  const zones = [recurrenceTimeZone(before), recurrenceTimeZone(after)] as const;
  if ((to - from) % 86_400_000 === 0 && zones[0] === zones[1]) return rule;
  return retimeUntil(rule, from, to, ...zones);
}

/**
 * How the series `before` changes when its date at `instance` moved to another day in the edit
 * `after`, whose start moved by the same days (see {@link moveRecurrence}). An end changed in the
 * same edit is kept as chosen. `earlier` is the part of the series that stays on its own, for "this
 * and future". Undefined when the rule and its dates stay as they are.
 */
export function recurrenceMovedWith(
  before: CalendarEvent,
  after: CalendarEvent,
  instance: Date,
  earlier?: CalendarEvent,
): RecurrenceMove | undefined {
  if (!before.recurrenceRule || !after.recurrenceRule) return undefined;
  const civil = (event: CalendarEvent) => (date: Date) => occurrenceCivil(event, date, recurrenceTimeZone(event), event.allDay);
  const isCancelled = (block: readonly string[]) => topLevelProperty(block, 'STATUS')?.value.toUpperCase() === 'CANCELLED';
  /** The slots of the changed dates of `event` that pass `keep`. */
  const slots = (event: CalendarEvent, keep: (block: readonly string[]) => boolean) => (event.overrides ?? [])
    .filter(keep)
    .map((block) => overrideInstant(block, overrideZone(event)))
    .filter((at): at is number => at !== null);
  const cancelled = slots(before, isCancelled);
  // A move back can only meet dates between the new and the old day. A slot whose own date was
  // cancelled or shows at another time is free.
  const shownDates = (event: CalendarEvent) => {
    const free = new Set(slots(event, (block) => isCancelled(block)
      || overrideInstant(block, overrideZone(event), 'DTSTART') !== overrideInstant(block, overrideZone(event))));
    return expandEventRecurrence(event, { start: after.startDate, end: before.startDate }).filter((date) => !free.has(date.getTime()));
  };
  // The editor writes the same last day anew for another zone or an all-day switch: that end was not chosen.
  const rewritten = ruleUntil(before.recurrenceRule) !== ruleUntil(after.recurrenceRule);
  return moveRecurrence(after.recurrenceRule, startCivil(before), startCivil(after), civil(before)(instance), recurrenceTimeZone(after), {
    keepUntil: rewritten && recurrenceLastDay(before) !== recurrenceLastDay(after),
    untilFrom: startCivil(rewritten ? after : before),
    removed: [...before.exceptions, ...cancelled.map((at) => new Date(at))].map(civil(before)),
    taken: earlier && after.startDate < before.startDate ? shownDates(earlier).map(civil(after)) : [],
  });
}

/** Where the date of `before` at `date` goes, whether it stays on its day, and whether a date that was not removed goes there. */
export function movedOccurrence(before: CalendarEvent, after: CalendarEvent, date: Date, move: RecurrenceMove): { date: Date; stayed: boolean; isLive: boolean } {
  const from = occurrenceCivil(before, date, recurrenceTimeZone(before), before.allDay);
  const to = move.at(from);
  return { date: civilInstant(after, to), stayed: Math.floor(from / 86_400_000) === Math.floor(to / 86_400_000), isLive: move.isLive(to) };
}

/** The rule, start and end of `after` as the moved series has them. */
export function movedSeriesTimes(
  after: CalendarEvent,
  move: RecurrenceMove,
): Pick<CalendarEvent, 'recurrenceRule' | 'startDate' | 'endDate' | 'startWallClock'> {
  const shift = move.start - startCivil(after);
  if (shift === 0) return { recurrenceRule: move.rule, startDate: after.startDate, endDate: after.endDate, startWallClock: after.startWallClock };
  const startDate = civilInstant(after, move.start);
  return {
    recurrenceRule: move.rule,
    startDate,
    endDate: after.allDay
      ? civilInstant(after, recurrenceCivil(after.endDate, undefined, true) + shift)
      : occurrenceEnd(after, startDate),
    startWallClock: after.allDay ? undefined : gapWallClock(after.timezone, civilToWallClock(move.start)),
  };
}

/**
 * Move the original exclusions with the new series' start. The source is the
 * original recurrence slot, including when an override shows at another time. With `move` each
 * one goes where its own date went, and the dates the new rule must not have are added.
 */
export function shiftRecurrenceExclusions(
  master: CalendarEvent,
  slot: CalendarEvent,
  continuation: CalendarEvent,
  exclusions: Date[],
  move?: RecurrenceMove,
): Date[] {
  const sourceZone = recurrenceTimeZone(slot);
  const civil = (date: Date) => occurrenceCivil(master, date, sourceZone, slot.allDay);
  if (move) {
    // A removed date that fell together with another one no longer removes anything.
    const moved = exclusions.map((date) => move.at(civil(date))).filter((at) => !move.isLive(at));
    return [...new Set([...moved, ...move.extra])].map((at) => civilInstant(continuation, at));
  }
  if (exclusions.length === 0) return exclusions;
  const shift = startCivil(continuation) - startCivil(slot);
  if (shift === 0 && sourceZone === recurrenceTimeZone(continuation) && startForm(slot) === startForm(continuation)) return exclusions;
  return exclusions.map((date) => civilInstant(continuation, civil(date) + shift));
}

/**
 * The retained lines of `after`, an edit of `before` without a repeat rule, with the extra dates
 * moved along with its start. They are all the dates such an event has, so they move like a rule's.
 */
export function movedExtraDates(before: CalendarEvent, after: CalendarEvent): string[] | undefined {
  const dates = extraDates(before);
  const moved = shiftRecurrenceExclusions(before, before, after, dates);
  if (moved === dates) return after.unknownProperties;
  // EXDATE and RDATE values share the form of DTSTART.
  const lines = toVEvent({ ...after, exceptions: moved, unknownProperties: undefined, unknownComponents: undefined })
    .replace(/\r\n[ \t]/g, '').split('\r\n').filter((line) => /^EXDATE[;:]/.test(line));
  return [...(after.unknownProperties ?? []).filter((line) => !/^RDATE[;:]/i.test(line)),
    ...lines.map((line) => line.replace('EXDATE', 'RDATE'))];
}

/**
 * Split an event's retained RDATE values at `cutoff`, for ending a series there. `before` is the
 * event's retained property lines without RDATE values at or after `cutoff`; `from` holds those
 * later RDATE lines. A value is compared as an instant, read with its own TZID, else the event's
 * zone for timed values, else host-local. Either is undefined when empty.
 */
export function splitRetainedRecurrenceDates(
  event: Pick<CalendarEvent, 'allDay' | 'timezone' | 'unknownProperties'>,
  cutoff: Date,
): { before?: string[]; from?: string[]; fromInstants: Set<number> } {
  const fromInstants = new Set<number>();
  const { rest, from } = partitionRetainedRDates(event.unknownProperties ?? [], (value, params) => {
    const isDate = (params['VALUE'] ?? '').toUpperCase() === 'DATE' || /^\d{8}$/.test(value);
    const tzid = unquote(params['TZID']) ?? (isDate || event.allDay ? undefined : event.timezone);
    const at = parseICalDateValue(value, tzid).date.getTime();
    if (at >= cutoff.getTime()) fromInstants.add(at);
    return at >= cutoff.getTime();
  });
  return {
    fromInstants,
    ...(rest.length > 0 ? { before: rest } : {}),
    ...(from.length > 0 ? { from } : {}),
  };
}

/**
 * Build a VALARM trigger string from a number of minutes before the event.
 * E.g. 15 → '-PT15M', 60 → '-PT1H', 1440 → '-P1D'. A negative number means after the start:
 * -540 → 'PT9H', 09:00 on the day of an all-day event.
 */
export function buildAlarmTrigger(minutes: number): string {
  if (minutes === 0) return 'PT0S';
  if (minutes < 0) return buildAlarmTrigger(-minutes).slice(1);
  if (minutes >= 1440 && minutes % 1440 === 0) return `-P${minutes / 1440}D`;
  if (minutes >= 60 && minutes % 60 === 0) return `-PT${minutes / 60}H`;
  return `-PT${minutes}M`;
}

/**
 * Parse a VALARM trigger string like '-PT15M', '-PT1H', '-P1D' into minutes.
 * Returns null if the trigger cannot be parsed; zero means at start.
 */
export function parseAlarmTriggerMinutes(trigger: string): number | null {
  const seconds = parseICalDurationSeconds(trigger);
  return seconds === null ? null : seconds === 0 ? 0 : -seconds / 60;
}

/** The form of an event's DTSTART value, which RECURRENCE-ID values of its overrides share. */
export type StartForm = 'date' | 'utc' | 'floating' | 'tzid';

export function startForm(event: Pick<CalendarEvent, 'allDay' | 'timezone' | 'floating'>): StartForm {
  if (event.allDay) return 'date';
  // A UTC zone is stored in the UTC form, see inUtcForm.
  if (event.timezone) return isUtcTimeZone(event.timezone) ? 'utc' : 'tzid';
  return event.floating === true ? 'floating' : 'utc';
}

/** A parameter value without its surrounding DQUOTEs (RFC 5545 allows quoting any parameter). */
function unquote(value: string | undefined): string | undefined {
  return value !== undefined && /^".*"$/.test(value) ? value.slice(1, -1) : value;
}

/** The index of a component's own `name` line, or -1. */
function propertyIndex(block: readonly string[], name: string): number {
  const start = new RegExp(`^${name}[;:]`, 'i');
  let depth = 0;
  for (let i = 0; i < block.length; i++) {
    const line = block[i]!;
    if (/^BEGIN:/i.test(line)) { depth++; continue; }
    if (/^END:/i.test(line)) { depth--; continue; }
    if (depth === 1 && start.test(line)) return i;
  }
  return -1;
}

/**
 * The instant an override's RECURRENCE-ID (or its own DTSTART) names: with its own TZID, else in `zone` for a
 * floating value (host-local when undefined); a DATE is host-local midnight. Null if unreadable.
 */
function overrideInstant(block: readonly string[], zone: string | undefined, name = 'RECURRENCE-ID'): number | null {
  const rid = topLevelProperty(block, name);
  if (!rid) return null;
  const isDate = (rid.params['VALUE'] ?? '').toUpperCase() === 'DATE' || /^\d{8}$/.test(rid.value);
  const tzid = unquote(rid.params['TZID']) ?? (isDate ? undefined : zone);
  const at = parseICalDateValue(rid.value, tzid).date.getTime();
  return Number.isFinite(at) ? at : null;
}

/** The zone a floating RECURRENCE-ID of `event`'s overrides is read in (host-local when undefined). */
function overrideZone(event: Pick<CalendarEvent, 'allDay' | 'timezone'>): string | undefined {
  return event.allDay ? undefined : event.timezone;
}

/** Overrides as {@link serializeCalendarEvent} writes them: same UID, in the event's DTSTART form. */
function writtenOverrides(event: CalendarEvent): string[][] {
  const form = event.overridesForm ?? startForm(event);
  return (event.overrides ?? [])
    .filter((block) => topLevelProperty(block, 'UID')?.value === event.uid)
    .map((block) => overrideInForm(block, form, event, undefined))
    .filter((block): block is string[] => block !== null);
}

type OverrideFields = Pick<CalendarEvent, 'overrides' | 'overridesForm'>;

function overrideFields(overrides: string[][], event: CalendarEvent): OverrideFields {
  return overrides.length > 0
    ? { overrides, overridesForm: startForm(event) }
    : { overrides: undefined, overridesForm: undefined };
}

/** The written overrides whose RECURRENCE-ID passes `keep`, read the way they are written. */
function keepOverrides(event: CalendarEvent, keep: (at: number | null) => boolean): OverrideFields {
  const zone = overrideZone(event);
  return overrideFields(writtenOverrides(event).filter((block) => keep(overrideInstant(block, zone))), event);
}

/**
 * The event's overrides without the one for the occurrence at `instance`, for a web action that
 * removes that occurrence from the series (an EXDATE): its override would otherwise remain.
 */
export function overridesWithout(event: CalendarEvent, instance: Date): OverrideFields {
  return keepOverrides(event, (at) => at !== instance.getTime());
}

/**
 * The event's overrides for occurrences before `cutoff`, for ending the series there (a "this and
 * future" split or delete). An override whose RECURRENCE-ID cannot be read is kept.
 */
export function overridesBefore(event: CalendarEvent, cutoff: Date): OverrideFields {
  return keepOverrides(event, (at) => at === null || at < cutoff.getTime());
}

/** Reject ambiguous IDs before interpreting them in the browser’s local time zone. */
export function hasMismatchedRecurrenceId(event: CalendarEvent): boolean {
  const expected = event.allDay ? 'DATE' : 'DATE-TIME';
  return (event.overrides ?? []).some((block) => {
    const id = topLevelProperty(block, 'RECURRENCE-ID');
    if (!id) return true;
    const declared = id.params['VALUE']?.toUpperCase();
    if (declared !== undefined && declared !== expected) return true;
    if (/^\d{8}$/.test(id.value) !== event.allDay) return true;
    return !recurrenceIdMatchesStart(id.value, id.params, { date: event.allDay, floating: startForm(event) === 'floating' });
  });
}

/**
 * An earlier edit or another client may have left changes outside the original
 * rule. A split cannot remove a date it cannot prove belonged to that rule.
 */
export function fixedOverrideDates(
  event: CalendarEvent,
  cutoff: Date,
  added: ReadonlySet<number>,
  editingRule: boolean,
): Set<number> {
  const fixed = new Set<number>();
  if (!editingRule && !added.size) return fixed;
  const zone = overrideZone(event);
  for (const block of event.overrides ?? []) {
    const at = overrideInstant(block, zone);
    if (at !== null && at > cutoff.getTime() && (editingRule || added.has(at))) fixed.add(at);
  }
  if (!event.recurrenceRule || !fixed.size) return fixed;
  const timing = { timeZone: recurrenceTimeZone(event), startWallClock: validStartWallClock(event) };
  if (editingRule) {
    for (const at of recurrenceSlots(event.recurrenceRule, event.startDate, fixed, timing, 'confirmed')) {
      if (!added.has(at)) fixed.delete(at);
    }
  }
  return fixed;
}

/** A fixed cancellation or edit must neither leave its old slot nor mask a new one. */
export function conflictsWithFixedDates(
  before: CalendarEvent,
  after: CalendarEvent,
  cutoff: Date,
  fixed: ReadonlySet<number>,
): boolean {
  if (!fixed.size) return false;
  const slots = (event: CalendarEvent) => event.recurrenceRule
    ? recurrenceSlots(event.recurrenceRule, event.startDate, fixed, {
      timeZone: recurrenceTimeZone(event),
      startWallClock: validStartWallClock(event),
    }, 'possible')
    : new Set<number>();
  const original = slots(before);
  const edited = slots(after);
  // A time change can separate an override from its occurrence. Even without
  // a time change, a new pattern can put a live appointment under an old cancellation.
  if (+after.startDate !== +cutoff || after.timezone !== before.timezone) return original.size > 0 || edited.size > 0;
  for (const at of edited) if (!original.has(at)) return true;
  return false;
}

/** Keep changes to dates generated by the edited rule or explicitly added to the continuation. */
export function overridesInSeries(event: CalendarEvent, added: ReadonlySet<number>): OverrideFields {
  // Check the final RECURRENCE-ID. The replacement itself may start beyond the new end.
  const blocks = writtenOverrides(event);
  const zone = overrideZone(event);
  const slots = blocks.map((block) => overrideInstant(block, zone));
  const candidates = new Set(slots.filter((at): at is number => at !== null && !added.has(at)));
  const retained = event.recurrenceRule ? recurrenceSlots(event.recurrenceRule, event.startDate, candidates, {
    timeZone: recurrenceTimeZone(event),
    startWallClock: validStartWallClock(event),
  }, 'possible') : new Set<number>();
  return overrideFields(blocks.filter((_, index) => {
    const at = slots[index];
    return at == null || added.has(at) || retained.has(at);
  }), event);
}

/**
 * The event's overrides for occurrences after `cutoff`, for the new series `uid` that continues it
 * there. Like that series they name no organizer or guests: those were invited to the original.
 */
export function overridesAfter(event: CalendarEvent, cutoff: Date, uid: string): OverrideFields {
  const { overrides, overridesForm } = keepOverrides(event, (at) => at !== null && at > cutoff.getTime());
  return {
    overrides: overrides?.map((block) => {
      let depth = 0;
      return block.flatMap((line) => {
        if (/^BEGIN:/i.test(line)) depth++;
        else if (/^END:/i.test(line)) depth--;
        else if (depth === 1 && /^(?:ORGANIZER|ATTENDEE)[;:]/i.test(line)) return [];
        else if (depth === 1 && /^UID[;:]/i.test(line)) return [`UID:${uid}`];
        return [line];
      });
    }),
    overridesForm,
  };
}

/**
 * `before`'s overrides for `after`, an edit of it: each RECURRENCE-ID is read as `before` reads it
 * and written in `after`'s DTSTART form, so the edited event holds them in its own form. Empty
 * when `before` has no overrides.
 */
export function overridesInForm(before: CalendarEvent, after: CalendarEvent): Partial<OverrideFields> {
  if (!before.overrides) return {};
  const form = before.overridesForm ?? startForm(before);
  const zone = overrideZone(before);
  const converted = before.overrides
    .map((block) => overrideInForm(block, form, after, zone))
    .filter((block): block is string[] => block !== null);
  return overrideFields(converted, after);
}

/**
 * An override written for an event whose DTSTART form changed since it was read. RFC 5545 makes a
 * RECURRENCE-ID take DTSTART's form. Between timed forms the value names one instant (a floating
 * value read in `zone`, host-local when undefined), so it is rewritten to the new form.
 * Between a date and a time there is no single matching occurrence, so the override is dropped.
 */
function overrideInForm(block: string[], from: StartForm, event: CalendarEvent, zone: string | undefined): string[] | null {
  const to = startForm(event);
  if (from === to) return block;
  if (from === 'date' || to === 'date') return null;
  if (to === 'tzid' && !isKnownTimeZone(event.timezone!)) return null;
  const index = propertyIndex(block, 'RECURRENCE-ID');
  const at = overrideInstant(block, zone);
  if (index === -1 || at === null) return null;
  const next = [...block];
  next[index] = recurrenceIdLine(block, new Date(at), event);
  return next;
}

/** The RECURRENCE-ID line of `block` naming `date` in `event`'s DTSTART form. Other parameters (RANGE) stay. */
function recurrenceIdLine(block: readonly string[], date: Date, event: CalendarEvent): string {
  const form = startForm(event);
  const params = Object.entries(topLevelProperty(block, 'RECURRENCE-ID')!.params)
    .filter(([name]) => name !== 'TZID' && name !== 'VALUE')
    .map(([name, value]) => `;${name}=${value}`);
  if (form === 'date') params.push(';VALUE=DATE');
  if (form === 'tzid') params.push(`;TZID=${encodeTimeZone(event.timezone!)}`);
  const value = form === 'tzid'
    ? formatICalDateTimeLocal(date, event.timezone!)
    : form === 'floating'
      ? formatICalDateTimeFloating(date)
      : formatICalDate(date, form === 'date');
  return `RECURRENCE-ID${params.join('')}:${value}`;
}

/** `block` moved to the slot at `date` of `event`, whose overrides then have its DTSTART form. */
export function overrideAt(block: readonly string[], date: Date, event: CalendarEvent): string[] {
  const next = [...block];
  next[propertyIndex(block, 'RECURRENCE-ID')] = recurrenceIdLine(block, date, event);
  return next;
}

/** An override's own times with `TZID=UTC`, as earlier versions stored them, in the UTC form. */
function overrideInUtcForm(block: string[]): string[] {
  const next = [...block];
  for (const name of ['RECURRENCE-ID', 'DTSTART', 'DTEND']) {
    const prop = topLevelProperty(next, name);
    const zone = prop?.params['TZID'];
    if (!prop || !zone || !isUtcTimeZone(zone) || !/^\d{8}T\d{6}Z?$/i.test(prop.value)) continue;
    const params = Object.entries(prop.params).filter(([key]) => key !== 'TZID').map(([key, value]) => `;${key}=${value}`);
    const line = `${name}${params.join('')}:${prop.value.replace(/Z$/i, '')}Z`;
    const marker = name === 'DTSTART' && propertyIndex(next, UTC_ZONE_PROPERTY) === -1;
    next.splice(propertyIndex(next, name), 1, line, ...(marker ? [`${UTC_ZONE_PROPERTY}:${decodeTimeZone(zone)}`] : []));
  }
  return next;
}

/**
 * `event` with times in the UTC zone in the UTC form (`...Z`), as it is stored. `TZID=UTC` would
 * need a VTIMEZONE, and the Bridge serves such values as `TZID=UTC:...Z`, which RFC 5545 forbids.
 * The zone itself is kept in {@link UTC_ZONE_PROPERTY}, so the event still reads as a UTC event.
 * Not part of `toVEvent`: a connected calendar's times are compared in the form its provider uses.
 */
export function inUtcForm(event: CalendarEvent): CalendarEvent {
  if (event.allDay || !event.timezone || !isUtcTimeZone(event.timezone)) return event;
  return {
    ...event,
    timezone: undefined,
    floating: undefined,
    startWallClock: undefined,
    unknownProperties: [
      ...(event.unknownProperties ?? []).filter((line) => !UTC_ZONE_LINE.test(line)),
      `${UTC_ZONE_PROPERTY}:${event.timezone}`,
    ],
    // The overrides still have the form they were read with, so they are rewritten to match.
    ...(event.overrides ? { overridesForm: event.overridesForm ?? startForm(event) } : {}),
  };
}

/**
 * Serialize a CalendarEvent to a string for Etebase item content.
 * Produces a complete VCALENDAR document (RFC 5545 compliant).
 *
 * The item's VTIMEZONE blocks and same-UID overrides are written back. Overrides are not checked
 * against the series' occurrences: a changed start or RRULE keeps them as they are, since losing
 * another client's changes is worse than an override that names no occurrence. Web actions that
 * remove occurrences drop the matching overrides themselves ({@link overridesWithout},
 * {@link overridesBefore}, {@link overridesInSeries}). Only a changed DTSTART form rewrites or drops them (see
 * `overrideInForm`).
 */
export function serializeCalendarEvent(source: CalendarEvent): string {
  const event = inUtcForm(source);
  const vevent = toVEvent(event);
  const vtimezones = (event.vtimezones ?? []).map((block) => generateRetainedComponent(block, 'VTIMEZONE'));
  const overrides = writtenOverrides(event).map((block) => generateRetainedComponent(overrideInUtcForm(block), 'VEVENT'));
  return [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//SilentSuite//EN',
    ...vtimezones,
    vevent,
    ...overrides,
    'END:VCALENDAR',
  ].filter((part): part is string => part !== null).join('\r\n');
}

/**
 * Deserialize Etebase item content to a CalendarEvent.
 */
export function deserializeCalendarEvent(content: string): CalendarEvent {
  return fromVEvent(content);
}

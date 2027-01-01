import type { DateRange } from '../models/types.js';
import { resolveTimeZone, wallTimeInZone, wallTimeToInstant } from './zoned-time.js';

/**
 * Options for {@link expandRecurrence}.
 */
export interface RecurrenceOptions {
  /** IANA zone or 'UTC' in which DTSTART's wall clock repeats. Omitted = host-local
   *  (floating and all-day events, and legacy callers). Windows labels resolve through CLDR;
   *  an unknown explicit label uses the parser's deterministic UTC approximation. */
  timeZone?: string;
  /** DTSTART's intended wall clock (`YYYYMMDDTHHMMSS`) in `timeZone`, for a DTSTART inside a DST
   *  gap whose wall time cannot be recovered from the instant. Used only with an IANA zone and only
   *  when it resolves exactly to `dtstart`; otherwise ignored. */
  startWallClock?: string;
}

/**
 * Parse an RRULE string into its component parts.
 */
interface RRuleParts {
  freq: string;
  interval: number;
  count?: number;
  /** Raw UNTIL value; resolved in the expansion zone. */
  until?: string;
  byday?: string[];
  bymonth?: number[];
  bymonthday?: number[];
  bysetpos?: number[];
  wkst?: string;
}

function parseRRule(rrule: string): RRuleParts {
  // Strip "RRULE:" prefix if present
  const rule = rrule.replace(/^RRULE:/i, '');
  const parts: Record<string, string> = {};
  for (const segment of rule.split(';')) {
    const eqIdx = segment.indexOf('=');
    if (eqIdx !== -1) {
      parts[segment.slice(0, eqIdx).toUpperCase()] = segment.slice(eqIdx + 1);
    }
  }

  // Selectors are revisited for every period. Use the unsupported-rule fallback
  // instead of expanding a partial list and inventing dates.
  for (const key of ['BYDAY', 'BYMONTH', 'BYMONTHDAY', 'BYSETPOS']) {
    const list = parts[key];
    if (list && (list.length > 1024 || list.split(',', 129).length > 128)) {
      return { freq: 'UNSUPPORTED', interval: 1 };
    }
  }

  const result: RRuleParts = {
    freq: parts['FREQ'] ?? 'DAILY',
    interval: parts['INTERVAL'] ? parseInt(parts['INTERVAL'], 10) : 1,
  };

  if (parts['COUNT']) {
    result.count = parseInt(parts['COUNT'], 10);
  }
  if (parts['UNTIL']) {
    result.until = parts['UNTIL'];
  }
  if (parts['BYDAY']) {
    result.byday = parts['BYDAY'].split(',');
  }
  if (parts['BYMONTH']) {
    result.bymonth = parts['BYMONTH'].split(',').map((m) => parseInt(m, 10));
  }
  if (parts['BYMONTHDAY']) {
    result.bymonthday = parts['BYMONTHDAY'].split(',').map((d) => parseInt(d, 10));
  }

  if (parts['BYSETPOS']) result.bysetpos = parts['BYSETPOS'].split(',').map(Number);
  result.wkst = parts['WKST']?.toUpperCase() ?? 'MO';
  result.freq = result.freq.toUpperCase();
  if (!Number.isSafeInteger(result.interval) || result.interval < 1) result.interval = 1;
  return result;
}

// ── Zone adapter ──
//
// The loop works on "civil" values: the wall clock in the expansion zone encoded as
// Date.UTC(fields) milliseconds, manipulated only with UTC getters/setters. A Zone converts
// between instants and civil values.

const DAY_MS = 24 * 60 * 60 * 1000;

interface Zone {
  toCivil(instantMs: number): number;
  fromCivil(civilMs: number): number;
}

/** Host-local zone: today's Date semantics (a wall time in a host DST gap moves past the gap). */
const HOST_ZONE: Zone = {
  toCivil(instantMs) {
    const d = new Date(instantMs);
    return Date.UTC(d.getFullYear(), d.getMonth(), d.getDate(), d.getHours(), d.getMinutes(), d.getSeconds(), d.getMilliseconds());
  },
  fromCivil(civilMs) {
    const c = new Date(civilMs);
    return new Date(
      c.getUTCFullYear(), c.getUTCMonth(), c.getUTCDate(),
      c.getUTCHours(), c.getUTCMinutes(), c.getUTCSeconds(), c.getUTCMilliseconds(),
    ).getTime();
  },
};

const UTC_ZONE: Zone = {
  toCivil: (instantMs) => instantMs,
  fromCivil: (civilMs) => civilMs,
};

const msPart = (ms: number): number => ((ms % 1000) + 1000) % 1000;

function ianaZone(timeZone: string): Zone {
  return {
    toCivil(instantMs) {
      const ms = msPart(instantMs);
      return wallTimeInZone(timeZone, instantMs - ms) + ms;
    },
    fromCivil(civilMs) {
      const ms = msPart(civilMs);
      const instant = wallTimeToInstant(timeZone, civilMs - ms);
      return instant === null ? HOST_ZONE.fromCivil(civilMs) : instant + ms;
    },
  };
}

function resolveZone(timeZone: string | undefined): Zone {
  if (timeZone === undefined) return HOST_ZONE;
  if (timeZone.toUpperCase() === 'UTC') return UTC_ZONE;
  const resolved = resolveTimeZone(timeZone);
  return resolved ? ianaZone(resolved) : UTC_ZONE;
}

/**
 * The civil date (YYYYMMDD) of the day before `instance`, taken in `timeZone` (an IANA zone or
 * 'UTC'; omitted = host-local). Used as a date-only UNTIL that ends a series before an occurrence.
 * The day is computed on the zone's calendar, so a host DST change cannot move it.
 */
export function untilDateBefore(instance: Date, timeZone?: string): string {
  const civil = new Date(resolveZone(timeZone).toCivil(instance.getTime()));
  civil.setUTCDate(civil.getUTCDate() - 1);
  const y = civil.getUTCFullYear();
  const m = String(civil.getUTCMonth() + 1).padStart(2, '0');
  const d = String(civil.getUTCDate()).padStart(2, '0');
  return `${y}${m}${d}`;
}

/**
 * A date-time UNTIL that ends a timed series before the occurrence at `instance`, so the
 * occurrence on the previous day stays in the series. With a zone (an IANA zone or 'UTC') it is
 * the UTC instant one second before the occurrence (`…Z`), as RFC 5545 requires for a zoned
 * DTSTART. Without one (floating) it is 23:59:59 on the previous day as a floating wall clock;
 * pass the occurrence's own `wallClock` (YYYYMMDDTHHMMSS, see occurrenceWallClock) so a host DST
 * gap cannot move it to another date. A floating series with several occurrences a day also
 * loses the earlier ones on the selected day.
 */
export function untilTimeBefore(instance: Date, timeZone?: string, wallClock?: string): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  const date = (c: Date) => `${c.getUTCFullYear()}${pad(c.getUTCMonth() + 1)}${pad(c.getUTCDate())}`;
  if (timeZone !== undefined) {
    const c = new Date(Math.floor(instance.getTime() / 1000) * 1000 - 1000);
    return `${date(c)}T${pad(c.getUTCHours())}${pad(c.getUTCMinutes())}${pad(c.getUTCSeconds())}Z`;
  }
  const c = new Date(parseWallClock(wallClock) ?? HOST_ZONE.toCivil(instance.getTime()));
  c.setUTCDate(c.getUTCDate() - 1);
  return `${date(c)}T235959`;
}

/** UNTIL as an instant: `…Z` is absolute; a date or floating value is a wall clock in the zone. */
function parseUntil(value: string, zone: Zone): number {
  // Formats: 20260313, 20260313T120000, 20260313T120000Z
  const clean = value.replace(/[^0-9TZ]/g, '');
  const year = parseInt(clean.slice(0, 4), 10);
  const month = parseInt(clean.slice(4, 6), 10) - 1;
  const day = parseInt(clean.slice(6, 8), 10);

  if (clean.length <= 8) {
    return zone.fromCivil(Date.UTC(year, month, day));
  }

  const hour = parseInt(clean.slice(9, 11), 10);
  const minute = parseInt(clean.slice(11, 13), 10);
  const second = parseInt(clean.slice(13, 15), 10);

  if (clean.endsWith('Z')) {
    return Date.UTC(year, month, day, hour, minute, second);
  }
  return zone.fromCivil(Date.UTC(year, month, day, hour, minute, second));
}

const DAY_MAP: Record<string, number> = {
  SU: 0,
  MO: 1,
  TU: 2,
  WE: 3,
  TH: 4,
  FR: 5,
  SA: 6,
};

/**
 * The last civil day on which `until` lets in a date at the time of day of `from`; NaN if it is
 * unreadable. Compared as instants, since a time skipped by a clock change shows later that day.
 */
function lastDay(until: string, from: number, zone: Zone): number {
  const end = parseUntil(until, zone);
  if (!Number.isFinite(end)) return NaN;
  const day = dayOf(zone.toCivil(end));
  return zone.fromCivil(day * DAY_MS + from - dayOf(from) * DAY_MS) <= end ? day : day - 1;
}

/**
 * The last day (YYYY-MM-DD) on which the UNTIL of `rrule` lets in a date of a series with the
 * first wall clock `from` (civil ms). A series cut just before a date ends the day before it.
 */
export function untilLastDay(rrule: string, from: number, timeZone: string | undefined): string | undefined {
  const { until } = parseRRule(rrule);
  const day = until === undefined ? NaN : lastDay(until, from, resolveZone(timeZone));
  return Number.isFinite(day) ? new Date(day * DAY_MS).toISOString().slice(0, 10) : undefined;
}

/** UNTIL moved by whole `days`. `before` is the zone of the series before the move. */
function moveUntil(value: string, days: number, from: number, to: number, zone: Zone, before = zone): string {
  const utc = /Z$/i.test(value);
  const end = parseUntil(value, before);
  if (!Number.isFinite(end)) return value; // Unreadable or empty in an imported rule: keep it.
  let civil = before.toCivil(end) + days * DAY_MS;
  // Its time of day still includes (or excludes) an occurrence on its date at the series' new time.
  const dayStart = Math.floor(civil / DAY_MS) * DAY_MS;
  const timeOfDay = (at: number) => at - Math.floor(at / DAY_MS) * DAY_MS;
  civil = lastDay(value, from, before) + days === dayOf(civil)
    ? Math.max(civil, dayStart + timeOfDay(to))
    : Math.min(civil, dayStart + timeOfDay(to) - 1000);
  // A DATE means midnight. Dropping the adjusted clock would lose the final occurrence
  // when a series moves from midnight to later that day.
  const dateOnly = !/T/i.test(value);
  if (dateOnly && (timeOfDay(to) === 0 || civil <= dayStart)) return new Date(civil).toISOString().slice(0, 10).replace(/-/g, '');
  const absolute = utc || (dateOnly && zone !== HOST_ZONE);
  const text = new Date(absolute ? zone.fromCivil(civil) : civil).toISOString().replace(/[-:]|\.\d{3}Z$/g, '');
  return absolute ? `${text}Z` : text;
}

const dayOf = (civil: number): number => Math.floor(civil / DAY_MS);
const weekdayOf = (day: number): string => Object.keys(DAY_MAP)[new Date(day * DAY_MS).getUTCDay()]!;

/** A rule's new BY parts after one of its dates moved, and where each of its dates goes. Dates are civil day numbers. */
interface MovedSelectors {
  parts: string[];
  /** Undefined when the moved date does not exist in that month (a 31st). */
  target: (day: number) => number | undefined;
  /** The rule names several days, and only one of them moved. */
  several: boolean;
  /** Days (at most) by which the days that did not move follow. */
  others: number;
}

/** `parts` with the `name` part set in place, or added. */
function withPart(parts: string[], name: string, value: string): string[] {
  const own = (part: string) => part.toUpperCase().startsWith(`${name}=`);
  return parts.some(own) ? parts.map((part) => (own(part) ? `${name}=${value}` : part)) : [...parts, `${name}=${value}`];
}

/** Weekly rules (and daily ones on named weekdays): only the weekday of `slot` changes. */
function moveWeekday(parts: string[], rule: RRuleParts, slot: number, days: number): MovedSelectors | undefined {
  const named = [...new Set(rule.byday!.map((value) => value.toUpperCase()))];
  const from = weekdayOf(slot);
  if (named.some((value) => !(value in DAY_MAP)) || !named.includes(from)) return undefined;
  // The same weekdays in another week: the whole series moves there.
  if (days % 7 === 0) return { parts, target: (day) => day + days, several: false, others: 0 };
  const others = named.filter((value) => value !== from);
  let next = withPart(parts, 'BYDAY', [...new Set(named.map((value) => (value === from ? weekdayOf(slot + days) : value)))].join(','));
  let otherDays = 0;
  if (rule.interval > 1 && others.length > 0) {
    // "Every second week" counts weeks from WKST, so one repetition must stay inside one such week.
    const inWeek = (value: string) => (DAY_MAP[value]! - (DAY_MAP[rule.wkst!] ?? 1) + 7) % 7;
    const moved = inWeek(from) + days;
    const first = Math.min(moved, ...others.map(inWeek));
    const last = Math.max(moved, ...others.map(inWeek));
    // A week that starts on the first of the days keeps the others on their dates. When the days no
    // longer fit in seven, the others follow to the week the date was moved to.
    if (last - first > 6) otherDays = Math.floor(moved / 7) * 7;
    else if (first < 0 || last > 6) next = withPart(next, 'WKST', weekdayOf(slot + days + first - moved));
  }
  return {
    parts: next,
    target: (day) => day + (weekdayOf(day) === from ? days : named.includes(weekdayOf(day)) ? otherDays : 0),
    several: others.length > 0,
    others: otherDays,
  };
}

/**
 * `rrule` for a series whose first wall clock `from` in `before` became `to` in `after`, on the
 * same days: its UNTIL lets in the dates it did before. An end one second before a removed date
 * would otherwise let that date in again at an earlier time.
 */
export function retimeUntil(rrule: string, from: number, to: number, before: string | undefined, after: string | undefined): string {
  const { until } = parseRRule(rrule);
  if (until === undefined) return rrule;
  return withPart(rrule.split(';'), 'UNTIL', moveUntil(until, 0, from, to, resolveZone(after), resolveZone(before))).join(';');
}

/** A day of the month (negative from its end), or with `weekday` its nth such weekday. */
interface MonthDay { n: number; weekday?: string }

const monthOf = (day: number): number => {
  const date = new Date(day * DAY_MS);
  return date.getUTCFullYear() * 12 + date.getUTCMonth();
};
const monthStart = (month: number): number => dayOf(civilAt(Math.floor(month / 12), month - Math.floor(month / 12) * 12, 1));

function monthDayIn({ n, weekday }: MonthDay, month: number): number | undefined {
  const first = monthStart(month);
  const end = monthStart(month + 1);
  let day = n > 0 ? first + n - 1 : end + n;
  if (weekday !== undefined) {
    const ahead = (from: number) => (DAY_MAP[weekday]! - new Date(from * DAY_MS).getUTCDay() + 7) % 7;
    day = n > 0 ? first + ahead(first) + (n - 1) * 7 : end - 7 + ahead(end - 7) + (n + 1) * 7;
  }
  return n !== 0 && day >= first && day < end ? day : undefined;
}

/** What `old` becomes on the date `day`: the same kind of day, still counted from the month's end where that fits. */
function monthDayAt(old: MonthDay, day: number): MonthDay {
  const n = day - monthStart(monthOf(day)) + 1;
  const left = monthStart(monthOf(day) + 1) - day;
  if (old.weekday === undefined) return { n: old.n < 0 && left <= 7 ? -left : n };
  const nth = Math.ceil(n / 7);
  // Most months have no fifth weekday, so a move onto one means the last.
  const last = nth === 5 && old.n !== 5;
  return { n: last ? -1 : old.n < 0 && Math.ceil(left / 7) === -old.n ? old.n : nth, weekday: weekdayOf(day) };
}

/** Monthly and yearly rules on days of the month or on nth weekdays: only the one on `slot` changes. */
function moveMonthDay(parts: string[], rule: RRuleParts, start: number, slot: number, days: number): MovedSelectors | undefined {
  const months = monthOf(slot + days) - monthOf(slot);
  const yearly = rule.freq === 'YEARLY';
  const setpos = rule.bysetpos;
  let items: MonthDay[];
  if (rule.byday) {
    if (rule.bymonthday || (setpos && (setpos.length !== 1 || rule.byday.length !== 1))) return undefined;
    items = rule.byday.map((value) => {
      const match = /^([+-]?\d+)?(SU|MO|TU|WE|TH|FR|SA)$/i.exec(value);
      // "BYDAY=TU;BYSETPOS=2" is another spelling of "BYDAY=2TU".
      return { n: setpos && match?.[1] ? NaN : Number(setpos ? setpos[0] : match?.[1]), weekday: match?.[2]?.toUpperCase() ?? '' };
    });
  } else {
    if (setpos) return undefined;
    items = (rule.bymonthday ?? [new Date(start * DAY_MS).getUTCDate()]).map((n) => ({ n }));
  }
  if (items.some(({ n }) => !Number.isInteger(n))) return undefined;
  // Without BYMONTH a yearly rule's days are counted in the year or repeat every month.
  if (yearly && !rule.bymonth && (rule.byday || rule.bymonthday)) return undefined;
  let next = parts;
  if (rule.bymonth && months !== 0) {
    if (!yearly || rule.bymonth.length > 1) return undefined;
    next = withPart(next, 'BYMONTH', String(new Date((slot + days) * DAY_MS).getUTCMonth() + 1));
  }
  const isOn = (item: MonthDay, day: number) => monthDayIn(item, monthOf(day)) === day;
  const old = items.find((item) => isOn(item, slot));
  if (!old) return undefined;
  const moved = monthDayAt(old, slot + days);
  const text = (item: MonthDay) => `${setpos ? '' : item.n}${item.weekday ?? ''}`;
  const values = [...new Set(items.map((item) => text(item === old ? moved : item)))].join(',');
  if (rule.byday) next = withPart(next, 'BYDAY', values);
  else if (rule.bymonthday) next = withPart(next, 'BYMONTHDAY', values);
  if (setpos) next = withPart(next, 'BYSETPOS', String(moved.n));
  // The other days stay in their months unless the rule only has the months it was moved to.
  const otherMonths = yearly || rule.interval > 1 ? months : 0;
  return {
    parts: next,
    target: (day) => {
      if (isOn(old, day)) return monthDayIn(moved, monthOf(day) + months);
      const other = items.find((item) => isOn(item, day));
      return other ? monthDayIn(other, monthOf(day) + otherMonths) : day;
    },
    several: items.length > 1,
    others: otherMonths * 31,
  };
}

function moveSelectors(rrule: string, start: number, slot: number, days: number): MovedSelectors | undefined {
  const rule = parseRRule(rrule);
  const parts = rrule.split(';');
  const selectors = parts.filter((part) => /^BY/i.test(part)).map((part) => part.split('=')[0]!.toUpperCase());
  if (rule.freq === 'MONTHLY' || rule.freq === 'YEARLY') {
    return selectors.every((name) => ['BYMONTH', 'BYMONTHDAY', 'BYDAY', 'BYSETPOS'].includes(name))
      ? moveMonthDay(parts, rule, start, slot, days)
      : undefined;
  }
  if (selectors.length === 0) return { parts, target: (day) => day + days, several: false, others: 0 };
  const weekdays = selectors.length === 1 && rule.byday && (rule.freq === 'WEEKLY' || (rule.freq === 'DAILY' && rule.interval === 1));
  return weekdays ? moveWeekday(parts, rule, slot, days) : undefined;
}

/** A series after one of its dates was moved to another day. Times are civil ms. */
export interface RecurrenceMove {
  rule: string;
  /** The first date of the new series, a date of `rule`. */
  start: number;
  /** Where the date at `civil` goes. */
  at: (civil: number) => number;
  /** Whether a date that was not removed goes to the day of `civil`, possibly together with a removed one. */
  isLive: (civil: number) => boolean;
  /** Dates `rule` has beyond the moved ones, at either end of the series: they must be removed. */
  extra: number[];
}

/**
 * The series `rrule` when its date at `slot` moved to another day, by the days between its first
 * wall clock `from` and `to`. A rule that names several days changes only the moved one, and the
 * other dates stay. With `keepUntil` the end is not touched. `untilFrom` is the wall clock the end
 * was written for, when not `from`. `removed` are the dates taken out of
 * the series, and `taken` those that already exist outside it, which it must not repeat. Undefined
 * when the day did not change, or when the rule names its days in a way that has no single meaning
 * after the move ("the last working day").
 */
export function moveRecurrence(
  rrule: string,
  from: number,
  to: number,
  slot: number,
  timeZone: string | undefined,
  { keepUntil = false, untilFrom = from, removed = [], taken = [] }: { keepUntil?: boolean; untilFrom?: number; removed?: number[]; taken?: number[] },
): RecurrenceMove | undefined {
  const start = dayOf(from);
  const days = dayOf(to) - start;
  const moved = days ? moveSelectors(rrule, start, dayOf(slot), days) : undefined;
  if (!moved) return undefined;
  const { target, several, others } = moved;
  const zone = resolveZone(timeZone);
  const { until, count } = parseRRule(rrule);
  const time = from - start * DAY_MS;
  const newTime = to - dayOf(to) * DAY_MS;
  const datesOf = (parts: string[], first: number, begin: number, end: number) => expandRecurrence(
    parts.join(';'), new Date(first * DAY_MS), { start: new Date(begin * DAY_MS), end: new Date(end * DAY_MS) }, [], { timeZone: 'UTC' },
  ).map((date) => dayOf(date.getTime()));

  // The last day an occurrence can have.
  const end = until === undefined ? NaN : lastDay(until, untilFrom, zone);
  const finite = Number.isFinite(count) || Number.isFinite(end);

  // Every date of a series that ends; otherwise enough of them to see where it starts, and which
  // removed dates another date is moved onto.
  const through = Number.isFinite(end) ? end
    : finite ? dayOf(Date.UTC(9999, 0))
      : Math.max(start, ...removed.map(dayOf)) + 3 * Math.abs(days) + 80;
  const old = datesOf(rrule.split(';').filter((part) => !/^UNTIL=/i.test(part)), start, start, through);
  const gone = new Set(removed.map(dayOf));
  const elsewhere = new Set(taken);
  const dates = new Set<number>();
  const live = new Set<number>();
  for (const day of old) {
    const next = target(day);
    if (next === undefined) continue;
    dates.add(next);
    if (!gone.has(day)) live.add(next);
  }
  const own = [...dates].filter((day) => !elsewhere.has(day * DAY_MS + newTime));
  const sorted = (own.length > 0 ? own : [...dates]).sort((a, b) => a - b);
  if (sorted.length === 0) return undefined;
  const first = sorted[0]!;
  const last = sorted.at(-1)!;

  let { parts } = moved;
  const endless = parts.filter((part) => !/^(?:UNTIL|COUNT)=/i.test(part));
  if (Number.isFinite(end) && !keepUntil) {
    // The end keeps its distance to the last date, or its day when only one of several days moved,
    // but never admits a date the series did not have.
    const wanted = Math.max(end + (several ? 0 : days), last);
    const next = datesOf(endless, first, last + 1, wanted)[0];
    parts = withPart(parts, 'UNTIL', moveUntil(until!, (next === undefined ? wanted : next - 1) - end, untilFrom, to, zone));
  }
  let extra: number[] = [];
  // A split can start on a free date and then overlap dates still in the old series.
  // EXDATE consumes a COUNT slot, so keep the last occurrence by extending the count.
  if (!several && own.length > 0 && own.length < dates.size) {
    if (count !== undefined && Number.isFinite(count)) {
      // A replacement can itself land on a kept date. Each kept date can consume at
      // most one slot, so expand once and stop as soon as the count is satisfied.
      const candidates = datesOf(withPart(endless, 'COUNT', String(count + elsewhere.size)), first, first, through);
      for (const [index, day] of candidates.entries()) {
        if (index >= count + extra.length) break;
        if (dates.has(day) && !live.has(day)) continue; // Already removed by the moved series.
        const at = day * DAY_MS + newTime;
        if (elsewhere.has(at)) extra.push(at);
      }
      parts = withPart(parts, 'COUNT', String(count + extra.length));
    } else {
      extra = [...live].filter((day) => day >= first).map((day) => day * DAY_MS + newTime).filter((at) => elsewhere.has(at));
    }
  }
  if (several) {
    // A finite series can also gain dates inside the range, e.g. moving the 31st to the 28th.
    const lead = start + Math.max(0, days, others) + 7;
    const tail = old.at(-1)! + Math.min(0, days, others) - 7;
    const generated = datesOf(endless, first, first, finite ? last : lead);
    const known = new Set(sorted);
    extra = generated.filter((day) => !known.has(day) && (finite || day < lead || day > tail)).map((day) => day * DAY_MS + newTime);
    // COUNT also counts removed dates. Dates that fell together are made up for at the end.
    if (Number.isFinite(count)) parts = withPart(parts, 'COUNT', String(generated.length + old.length - sorted.length));
  }
  return {
    rule: parts.join(';'),
    start: first * DAY_MS + newTime,
    at: (civil) => civil + ((target(dayOf(civil)) ?? dayOf(civil) + days) - dayOf(civil)) * DAY_MS + newTime - time,
    isLive: (civil) => live.has(dayOf(civil)),
    extra,
  };
}

/**
 * Civil and instant orderings can disagree only when two values are closer than the largest
 * possible difference of two UTC offsets (-12h..+14h, so 26h). Beyond this margin a civil
 * comparison is decisive and no Intl conversion is needed.
 */
const CIVIL_MARGIN_MS = 36 * 60 * 60 * 1000;

/**
 * Civil ms for the given fields. Unlike `Date.UTC`, a year 0-99 is not read as 1900-1999, so a
 * civil year stays the year given (as the previous `setUTCFullYear` stepping kept it). Fields
 * out of range roll over as with `Date.UTC` (day 0 is the last day of the previous month).
 */
function civilAt(year: number, month: number, day: number, h = 0, mi = 0, s = 0, ms = 0): number {
  const c = new Date(0);
  c.setUTCFullYear(year, month, day);
  c.setUTCHours(h, mi, s, ms);
  return c.getTime();
}

/** Calendar-period start, independent of DTSTART's weekday/day of month. */
function periodStart(rule: RRuleParts, start: Date, index: number): number {
  const year = start.getUTCFullYear();
  const month = start.getUTCMonth();
  const day = start.getUTCDate();
  const step = index * rule.interval;
  switch (rule.freq) {
    case 'YEARLY': return civilAt(year + step, 0, 1);
    case 'MONTHLY': return civilAt(year, month + step, 1);
    case 'WEEKLY': {
      const weekStart = DAY_MAP[rule.wkst ?? 'MO'] ?? 1;
      return civilAt(year, month, day - (start.getUTCDay() - weekStart + 7) % 7 + step * 7);
    }
    default: return civilAt(year, month, day + step);
  }
}

function matchesWeekday(day: Date, values: string[], ordinalYear: boolean): boolean {
  return values.some(value => {
    const match = /^([+-]?\d+)?(SU|MO|TU|WE|TH|FR|SA)$/i.exec(value);
    if (!match || DAY_MAP[match[2]!.toUpperCase()] !== day.getUTCDay()) return false;
    if (!match[1]) return true;
    const ordinal = Number(match[1]);
    if (!ordinal) return false;
    const year = day.getUTCFullYear();
    const first = ordinalYear ? civilAt(year, 0, 1) : civilAt(year, day.getUTCMonth(), 1);
    const after = ordinalYear ? civilAt(year + 1, 0, 1) : civilAt(year, day.getUTCMonth() + 1, 1);
    const at = civilAt(year, day.getUTCMonth(), day.getUTCDate());
    return ordinal > 0 ? Math.floor((at - first) / DAY_MS / 7) + 1 === ordinal
      : Math.floor((after - DAY_MS - at) / DAY_MS / 7) + 1 === -ordinal;
  });
}

/** Sorted, unique candidates for one frequency period; BYSETPOS is applied last. */
function periodCandidates(rule: RRuleParts, start: Date, first: number, zone: Zone): number[] {
  const date = new Date(first);
  const year = date.getUTCFullYear();
  const month = date.getUTCMonth();
  const time = start.getUTCHours() * 3600000 + start.getUTCMinutes() * 60000 + start.getUTCSeconds() * 1000 + start.getUTCMilliseconds();
  const possible: number[] = [];
  if (rule.freq === 'YEARLY' || rule.freq === 'MONTHLY') {
    // Select months and month days before allocating dates or resolving host-zone gaps.
    // Birthdays anchored decades ago need only one candidate per year.
    const months = rule.freq === 'MONTHLY' ? [month]
      : rule.bymonth?.length ? [...new Set(rule.bymonth.filter(value => value >= 1 && value <= 12).map(value => value - 1))].sort((a, b) => a - b)
        : !rule.byday?.length && !rule.bymonthday?.length ? [start.getUTCMonth()]
          : Array.from({ length: 12 }, (_, index) => index);
    for (const candidateMonth of months) {
      if (rule.bymonth?.length && !rule.bymonth.includes(candidateMonth + 1)) continue;
      const monthStart = civilAt(year, candidateMonth, 1);
      const last = new Date(civilAt(year, candidateMonth + 1, 0)).getUTCDate();
      const days = rule.bymonthday?.length
        ? [...new Set(rule.bymonthday.map(value => value < 0 ? last + value + 1 : value))].sort((a, b) => a - b)
        : rule.byday?.length ? Array.from({ length: last }, (_, index) => index + 1) : [start.getUTCDate()];
      for (const day of days) {
        if (day >= 1 && day <= last) possible.push(monthStart + (day - 1) * DAY_MS + time);
      }
    }
  } else {
    for (let i = 0; i < (rule.freq === 'WEEKLY' ? 7 : 1); i++) possible.push(first + i * DAY_MS + time);
  }
  const matches = (at: number): boolean => {
    const day = new Date(at);
    if (rule.bymonth?.length && !rule.bymonth.includes(day.getUTCMonth() + 1)) return false;
    if (rule.freq === 'YEARLY' && !rule.bymonth?.length && !rule.byday?.length && !rule.bymonthday?.length
      && day.getUTCMonth() !== start.getUTCMonth()) return false;
    if (rule.bymonthday?.length) {
      const last = new Date(civilAt(day.getUTCFullYear(), day.getUTCMonth() + 1, 0)).getUTCDate();
      if (!rule.bymonthday.some(value => (value < 0 ? last + value + 1 : value) === day.getUTCDate())) return false;
    }
    if (rule.byday?.length) return matchesWeekday(day, rule.byday, rule.freq === 'YEARLY' && !rule.bymonth?.length);
    return rule.freq !== 'WEEKLY' || day.getUTCDay() === start.getUTCDay();
  };
  const candidates: number[] = [];
  for (let at of possible) {
    if (!matches(at)) continue;
    if (zone === HOST_ZONE && !hostDateExists(at)) {
      at = HOST_ZONE.toCivil(HOST_ZONE.fromCivil(at));
      // A skipped civil date may resolve onto a different weekday or month.
      if (!matches(at)) continue;
    }
    candidates.push(at);
  }
  if (!rule.bysetpos?.length) return [...new Set(candidates)];
  return [...new Set(rule.bysetpos.map(position => candidates[position > 0 ? position - 1 : candidates.length + position])
    .filter((value): value is number => value !== undefined))].sort((a, b) => a - b);
}

/**
 * Expand an RRULE into occurrence dates within a given DateRange.
 * Filters out EXDATE exceptions.
 *
 * Occurrences repeat DTSTART's wall clock in `options.timeZone` (or host-local when omitted).
 * BYDAY/BYMONTH/BYMONTHDAY are evaluated on that zone's calendar. Each occurrence is computed
 * from the wall clock, so a time in a DST gap moves past the gap on that day only.
 */
export function expandRecurrence(
  rrule: string,
  dtstart: Date,
  range: DateRange,
  exdates?: Date[],
  options?: RecurrenceOptions,
): Date[] {
  // Each occurrence instant is emitted once. In a zone that skipped a whole date, a missing civil
  // day can resolve onto the next day's instant; COUNT has already counted both civil candidates.
  const seen = new Set<number>();
  const out: Date[] = [];
  for (const o of expandWithCivil(rrule, dtstart, range, exdates, options)) {
    if (seen.has(o.at)) continue;
    seen.add(o.at);
    out.push(new Date(o.at));
  }
  return out;
}

/**
 * The series wall clock (`YYYYMMDDTHHMMSS`, in `options.timeZone`) of the occurrence generated at
 * exactly `instance`, taken from the same recurrence stepping as {@link expandRecurrence} (EXDATEs
 * ignored). Undefined unless exactly one generated occurrence has that instant.
 */
export function occurrenceWallClock(
  rrule: string,
  dtstart: Date,
  instance: Date,
  options?: RecurrenceOptions,
): string | undefined {
  const matches = expandWithCivil(rrule, dtstart, { start: instance, end: instance }, [], options)
    .filter((o) => o.at === instance.getTime());
  if (matches.length !== 1) return undefined;
  const c = new Date(matches[0]!.civil);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${c.getUTCFullYear()}${pad(c.getUTCMonth() + 1)}${pad(c.getUTCDate())}T${pad(c.getUTCHours())}${pad(c.getUTCMinutes())}${pad(c.getUTCSeconds())}`;
}

/**
 * How many RRULE occurrences the series generates before `instance`, counted the way COUNT counts
 * them: EXDATEs do not reduce it, and a date the host skipped still counts once per candidate.
 */
export function occurrencesBefore(
  rrule: string,
  dtstart: Date,
  instance: Date,
  options?: RecurrenceOptions,
): number {
  if (instance.getTime() <= dtstart.getTime()) return 0;
  return expandWithCivil(rrule, dtstart, { start: dtstart, end: new Date(instance.getTime() - 1) }, [], options).length;
}

/** Decode a `YYYYMMDDTHHMMSS` wall clock to civil ms, or undefined. */
function parseWallClock(wall: string | undefined): number | undefined {
  if (!wall) return undefined;
  const m = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})$/.exec(wall);
  if (!m) return undefined;
  return Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4]), Number(m[5]), Number(m[6]));
}

interface CivilOccurrence {
  /** Occurrence instant (ms). */
  at: number;
  /** Occurrence wall clock in the expansion zone, as civil ms. */
  civil: number;
}

/**
 * True when the host calendar has the civil date of `civil` (civil ms). A host that skipped an
 * entire day (e.g. Pacific/Apia on 2011-12-30) resolves that date's midnight to a later date;
 * hour gaps, including a gap at midnight, resolve within the same date.
 */
function hostDateExists(civil: number): boolean {
  const day = Math.floor(civil / DAY_MS);
  return Math.floor(HOST_ZONE.toCivil(HOST_ZONE.fromCivil(day * DAY_MS)) / DAY_MS) === day;
}

function canClassifyRecurrence(rrule: string): boolean {
  const supported = /^(FREQ|INTERVAL|COUNT|UNTIL|BYDAY|BYMONTH|BYMONTHDAY|BYSETPOS|WKST)=/i;
  return rrule.replace(/^RRULE:/i, '').split(';').every((part) => supported.test(part))
    && /^(DAILY|WEEKLY|MONTHLY|YEARLY)$/.test(parseRRule(rrule).freq);
}

/**
 * When saving a split, discard only slots we can rule out. Never use a partial
 * display expansion as proof that a changed occurrence no longer exists.
 */
export function recurrenceSlots(
  rrule: string,
  start: Date,
  slots: ReadonlySet<number>,
  options: RecurrenceOptions,
  mode: 'confirmed' | 'possible',
): Set<number> {
  const retained = new Set<number>();
  if (!slots.size) return retained;
  if (!canClassifyRecurrence(rrule)) {
    const rule = parseRRule(rrule);
    if (mode === 'confirmed') return retained;
    const end = rule.until ? parseUntil(rule.until, resolveZone(options.timeZone)) : Infinity;
    for (const at of slots) if (!Number.isFinite(end) || at <= end) retained.add(at);
    return retained;
  }
  let last = start.getTime();
  for (const at of slots) last = Math.max(last, at);
  expandWithCivil(rrule, start, { start, end: new Date(last) }, [], options, { slots, retained, mode });
  return retained;
}

function expandWithCivil(
  rrule: string,
  dtstart: Date,
  range: DateRange,
  exdates?: Date[],
  options?: RecurrenceOptions,
  check?: { slots: ReadonlySet<number>; retained: Set<number>; mode: 'confirmed' | 'possible' },
): CivilOccurrence[] {
  const zone = resolveZone(options?.timeZone);
  const rule = parseRRule(rrule);
  const results: CivilOccurrence[] = [];
  const exdateSet = new Set(exdates?.map((d) => d.getTime()) ?? []);
  const MAX_ITERATIONS = 10000; // safety limit

  const untilMs = rule.until !== undefined ? parseUntil(rule.until, zone) : undefined;
  const untilCivil = untilMs !== undefined ? zone.toCivil(untilMs) : undefined;
  const rangeStartMs = range.start.getTime();
  const rangeEndMs = range.end.getTime();
  const rangeStartCivil = zone.toCivil(rangeStartMs);
  const rangeEndCivil = zone.toCivil(rangeEndMs);

  // A DST-gap DTSTART's intended wall clock cannot be recovered from the instant; when supplied
  // and consistent with DTSTART, later occurrences repeat it instead of the normalized clock.
  const suppliedCivil = zone !== HOST_ZONE && zone !== UTC_ZONE ? parseWallClock(options?.startWallClock) : undefined;
  const civilDtstart = new Date(
    suppliedCivil !== undefined && zone.fromCivil(suppliedCivil) === dtstart.getTime()
      ? suppliedCivil
      : zone.toCivil(dtstart.getTime()),
  );
  const firstCivil = civilDtstart.getTime();
  if (!Number.isFinite(firstCivil) || !Number.isFinite(rangeEndCivil)) return [];
  const supportedFrequency = ['DAILY', 'WEEKLY', 'MONTHLY', 'YEARLY'].includes(rule.freq);
  let count = 0;
  let previousCivil: number | undefined;

  for (let period = 0; period < (supportedFrequency ? MAX_ITERATIONS : 1); period++) {
    const first = periodStart(rule, civilDtstart, period);
    if (!Number.isFinite(first) || first > rangeEndCivil + CIVIL_MARGIN_MS) return results;
    if (untilCivil !== undefined && first > untilCivil + CIVIL_MARGIN_MS) return results;
    // Preserve the seed-only fallback for frequencies this engine does not expand.
    const candidates = supportedFrequency ? periodCandidates(rule, civilDtstart, first, zone).filter(civil => civil >= firstCivil) : [firstCivil];
    // DTSTART always counts first, even when an imported rule does not match its seed.
    if (period === 0 && !candidates.includes(firstCivil)) candidates.unshift(firstCivil);
    for (const civil of candidates) {
      // A date absent from the host calendar is not a second candidate for its next day.
      if (civil === previousCivil) continue;
      previousCivil = civil;
      let instant: number | undefined = civil === firstCivil ? dtstart.getTime() : undefined;
      const instantOf = (): number => (instant ??= zone.fromCivil(civil));
      if (untilMs !== undefined && untilCivil !== undefined) {
        if (civil > untilCivil + CIVIL_MARGIN_MS) return results;
        if (civil >= untilCivil - CIVIL_MARGIN_MS && instantOf() > untilMs) return results;
      }
      if (civil > rangeEndCivil + CIVIL_MARGIN_MS) return results;
      if (civil >= rangeEndCivil - CIVIL_MARGIN_MS && instantOf() > rangeEndMs) return results;
      count++;
      if (civil >= rangeStartCivil - CIVIL_MARGIN_MS) {
        const at = instantOf();
        if (at >= rangeStartMs && !exdateSet.has(at)) {
          if (!check) results.push({ at, civil });
          else if (check.slots.has(at)) check.retained.add(at);
        }
      }
      if (rule.count !== undefined && count >= rule.count) return results;
    }
  }
  if (check?.mode === 'possible') {
    // COUNT, UNTIL and the requested range return above. Reaching the safety cap
    // leaves later periods undecided, though an explicit UNTIL still applies.
    const unchecked = periodStart(rule, civilDtstart, MAX_ITERATIONS);
    for (const at of check.slots) {
      if (untilMs !== undefined && at > untilMs) continue;
      if (zone.toCivil(at) >= unchecked) check.retained.add(at);
    }
  }
  return results;
}

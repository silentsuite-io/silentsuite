import { topLevelProperty } from './ical-parser.js';
import { WINDOWS_TO_IANA } from './windows-zones.js';
import { zoneOffsetMs } from './zoned-time.js';

/**
 * Some programs give their zones names of their own and put the rules only into the file, for
 * example "Customized Time Zone". Every client computes times from the zone name, so finding the
 * IANA zone that follows the same rules is what keeps such an event at the right hour.
 */

const MINUTE_MS = 60_000;
const WEEKDAYS = ['SU', 'MO', 'TU', 'WE', 'TH', 'FR', 'SA'];

interface Change { at: number; from: number; to: number }

function offsetMs(value: string | undefined): number | undefined {
  const match = /^([+-])(\d\d)(\d\d)(\d\d)?$/.exec(value?.trim() ?? '');
  if (!match) return undefined;
  const seconds = Number(match[2]) * 3600 + Number(match[3]) * 60 + Number(match[4] ?? 0);
  return (match[1] === '-' ? -seconds : seconds) * 1000;
}

function wallMs(value: string): number | undefined {
  const match = /^(\d{4})(\d\d)(\d\d)T(\d\d)(\d\d)(\d\d)Z?$/.exec(value.trim());
  if (!match) return undefined;
  const [year, month, day, hour, minute, second] = match.slice(1).map(Number) as [number, number, number, number, number, number];
  return Date.UTC(year, month - 1, day, hour, minute, second);
}

/** The day in `year` named by BYMONTH and BYDAY, such as the last Sunday in March. */
function yearlyDay(year: number, month: number, nth: number, weekday: number): number {
  if (nth > 0) {
    const first = new Date(Date.UTC(year, month - 1, 1)).getUTCDay();
    return Date.UTC(year, month - 1, 1 + ((weekday - first + 7) % 7) + (nth - 1) * 7);
  }
  const last = new Date(Date.UTC(year, month, 0));
  return Date.UTC(year, month - 1, last.getUTCDate() - ((last.getUTCDay() - weekday + 7) % 7) + (nth + 1) * 7);
}

/** When the definition changes its offset up to the end of `toYear`; undefined for rules not read here. */
function offsetChanges(definition: readonly string[], toYear: number): Change[] | undefined {
  const changes: Change[] = [];
  for (let index = 1; index < definition.length - 1; index++) {
    if (!/^BEGIN:(STANDARD|DAYLIGHT)\s*$/i.test(definition[index]!)) continue;
    const end = definition.findIndex((line, at) => at > index && /^END:(STANDARD|DAYLIGHT)\s*$/i.test(line));
    const part = definition.slice(index, end + 1);
    const from = offsetMs(topLevelProperty(part, 'TZOFFSETFROM')?.value);
    const to = offsetMs(topLevelProperty(part, 'TZOFFSETTO')?.value);
    const start = wallMs(topLevelProperty(part, 'DTSTART')?.value ?? '');
    if (from === undefined || to === undefined || start === undefined || topLevelProperty(part, 'RDATE')) return undefined;
    changes.push({ at: start - from, from, to });
    const rule = topLevelProperty(part, 'RRULE')?.value;
    if (rule) {
      const fields = new Map(rule.toUpperCase().split(';').map(field => field.split('=', 2) as [string, string]));
      const day = /^([+-]?[1-5])(SU|MO|TU|WE|TH|FR|SA)$/.exec(fields.get('BYDAY') ?? '');
      const month = Number(fields.get('BYMONTH'));
      const until = fields.get('UNTIL') === undefined ? Infinity : wallMs(fields.get('UNTIL')!);
      if (fields.get('FREQ') !== 'YEARLY' || !day || !(month >= 1 && month <= 12) || until === undefined
        || [...fields.keys()].some(key => !['FREQ', 'BYDAY', 'BYMONTH', 'UNTIL', 'WKST'].includes(key)
          && !(key === 'INTERVAL' && fields.get(key) === '1'))) return undefined;
      // Outlook dates its rules from 1601. Only the years around the event are compared.
      for (let year = Math.max(new Date(start).getUTCFullYear(), toYear - 100); year <= toYear; year++) {
        const at = yearlyDay(year, month, Number(day[1]), WEEKDAYS.indexOf(day[2]!)) + (((start % 86_400_000) + 86_400_000) % 86_400_000) - from;
        if (at > start - from && at <= until) changes.push({ at, from, to });
      }
    }
    index = end;
  }
  return changes.sort((a, b) => a.at - b.at);
}

const matches = new WeakMap<readonly string[], Map<string, string | undefined>>();

/** The IANA zone with the same offsets as `definition` from `fromYear` through `toYear`, if there is one. */
export function zoneWithSameRules(definition: readonly string[], fromYear: number, toYear: number): string | undefined {
  const key = `${fromYear}-${toYear}`;
  let known = matches.get(definition);
  if (!known) matches.set(definition, known = new Map());
  if (!known.has(key)) known.set(key, findZone(definition, fromYear, toYear));
  return known.get(key);
}

function findZone(definition: readonly string[], fromYear: number, toYear: number): string | undefined {
  const changes = offsetChanges(definition, toYear);
  if (!changes?.length) return undefined;
  const offsetAt = (at: number) => changes.filter(change => change.at <= at).at(-1)?.to ?? changes[0]!.from;
  const instants: number[] = [];
  for (let year = fromYear; year <= toYear; year++) {
    // January and July first, because they already rule out most zones.
    for (const month of [0, 6, 1, 2, 3, 4, 5, 7, 8, 9, 10, 11]) instants.push(Date.UTC(year, month, 15));
  }
  for (const { at } of changes) {
    const year = new Date(at).getUTCFullYear();
    if (year >= fromYear && year <= toYear) instants.push(at - MINUTE_MS, at);
  }
  const fixed = offsetAt(instants[0]!) / 3_600_000;
  const candidates = new Set([
    // The person's own zone is the name they expect to see.
    Intl.DateTimeFormat().resolvedOptions().timeZone,
    ...(Number.isInteger(fixed) && fixed !== 0 && fixed >= -12 && fixed <= 14 ? [`Etc/GMT${fixed > 0 ? '-' : '+'}${Math.abs(fixed)}`] : []),
    ...Object.values(WINDOWS_TO_IANA),
  ]);
  for (const zone of candidates) {
    try {
      if (instants.every(at => zoneOffsetMs(zone, at) === offsetAt(at))) return zone;
    } catch {
      // This browser does not know the zone.
    }
  }
  return undefined;
}

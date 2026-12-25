import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { afterAll, expect, it } from 'vitest';
import { expandRecurrence, occurrenceWallClock, occurrencesBefore, untilDateBefore, untilTimeBefore } from './recurrence.js';
import { resolveTimeZone, wallTimeInZone, wallTimeToInstant } from './zoned-time.js';

// The desktop core (native/core/src/recurrence.rs) is a port of recurrence.ts. Its tests read the
// same file, so a change here that alters a result also has to be made there. After an intended
// change, write the new results with:
//   UPDATE_RECURRENCE_VECTORS=1 pnpm --filter @silentsuite/core exec vitest run recurrence-vectors
const FILE = fileURLToPath(new URL('../../fixtures/recurrence-vectors.json', import.meta.url));

interface Series {
  /** The time zone of the device. */
  host: string;
  rule: string;
  start: string;
  zone?: string;
  startWallClock?: string;
}
interface Vectors {
  expand: (Series & { from: string; to: string; exdates?: string[]; result?: string[] })[];
  occurrence: (Series & { instance: string; wallClock?: string | null; before?: number })[];
  until: { host: string; instance: string; zone?: string; wallClock?: string; date?: string; time?: string }[];
  zones: { name: string; result?: string | null }[];
  wallTimes: { zone: string; wall: string; instant?: string; shown?: string }[];
}

const previousTZ = process.env.TZ;
afterAll(() => {
  if (previousTZ === undefined) delete process.env.TZ;
  else process.env.TZ = previousTZ;
});

const iso = (value: Date | number) => new Date(value).toISOString();
const options = (series: Series) => ({ timeZone: series.zone, startWallClock: series.startWallClock });

function withResults(vectors: Vectors): Vectors {
  return {
    expand: vectors.expand.map((c) => {
      process.env.TZ = c.host;
      const range = { start: new Date(c.from), end: new Date(c.to) };
      const exdates = c.exdates?.map((value) => new Date(value));
      return { ...c, result: expandRecurrence(c.rule, new Date(c.start), range, exdates, options(c)).map(iso) };
    }),
    occurrence: vectors.occurrence.map((c) => {
      process.env.TZ = c.host;
      const series = [c.rule, new Date(c.start), new Date(c.instance), options(c)] as const;
      return { ...c, wallClock: occurrenceWallClock(...series) ?? null, before: occurrencesBefore(...series) };
    }),
    until: vectors.until.map((c) => {
      process.env.TZ = c.host;
      const instance = new Date(c.instance);
      return { ...c, date: untilDateBefore(instance, c.zone), time: untilTimeBefore(instance, c.zone, c.wallClock) };
    }),
    zones: vectors.zones.map((c) => ({ ...c, result: resolveTimeZone(c.name) ?? null })),
    wallTimes: vectors.wallTimes.map((c) => {
      const instant = wallTimeToInstant(c.zone, Date.parse(c.wall))!;
      return { ...c, instant: iso(instant), shown: iso(wallTimeInZone(c.zone, instant)) };
    }),
  };
}

/** One case on each line, so that a change is readable in a diff. */
function format(vectors: Vectors): string {
  const sections = Object.entries(vectors).map(([name, cases]) =>
    `${JSON.stringify(name)}: [\n${(cases as object[]).map((c) => `  ${JSON.stringify(c)}`).join(',\n')}\n]`);
  return `{\n${sections.join(',\n')}\n}\n`;
}

it('gives the results the desktop core is tested against', () => {
  const stored = readFileSync(FILE, 'utf8');
  const results = withResults(JSON.parse(stored) as Vectors);
  if (process.env.UPDATE_RECURRENCE_VECTORS) writeFileSync(FILE, format(results));
  else expect(results).toEqual(JSON.parse(stored));
});

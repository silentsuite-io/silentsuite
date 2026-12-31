import { parseProperty } from '../utils/ical-parser.js';
import { expandRecurrence } from '../utils/recurrence.js';
import { resolveTimeZone } from '../utils/zoned-time.js';
import { taskICalDateFromProperty, type Task, type TaskICalDate } from './task.js';

// Step on a civil calendar. Adding elapsed hours instead would change the due time at DST.
function day(value: string) {
  return Date.UTC(+value.slice(0, 4), +value.slice(4, 6) - 1, +value.slice(6, 8));
}

function shift(source: TaskICalDate, delta: number) {
  const date = new Date(day(source.value) + delta).toISOString().slice(0, 10).replaceAll('-', '');
  return taskICalDateFromProperty(date + source.value.slice(8), source.tzid ? { TZID: source.tzid } : undefined);
}

function valid(source?: TaskICalDate): source is TaskICalDate {
  return !!source && (!source.tzid || !!resolveTimeZone(source.tzid))
    && /^\d{8}(T([01]\d|2[0-3])[0-5]\d[0-5]\dZ?)?$/.test(source.value)
    && shift(source, 0).source?.value === source.value;
}

/** Only re-anchor rules we can reproduce. Calendar display can tolerate a partial expansion,
 * but saving it could silently remove future tasks. */
export function nextTaskOccurrence(task: Task): Partial<Task> | 'last' | 'confirm' {
  const lines = task.unknownProperties ?? [];
  const rules = lines.filter(line => /^RRULE[;:]/i.test(line));
  const rule = rules[0];
  const anchor = task.start_ical ?? task.due_ical;
  if (!rule || rules.length !== 1 || !/^RRULE:/i.test(rule) || task.overrides?.length
    || lines.some(line => /^(RDATE|EXRULE|RECURRENCE-ID)[;:]/i.test(line))
    || !valid(anchor) || !!task.start_date !== !!task.start_ical || !!task.due_date !== !!task.due_ical
    || (task.due_ical && (!valid(task.due_ical) || task.due_ical.kind !== anchor.kind || task.due_ical.tzid !== anchor.tzid))) return 'confirm';

  const parts = rule.slice(6).toUpperCase().split(';');
  const keys = new Set(parts.map(part => part.split('=')[0]));
  if (keys.size !== parts.length || !keys.has('FREQ') || (keys.has('COUNT') && keys.has('UNTIL'))) return 'confirm';
  const selectors: string[] = [];
  let count = Infinity;
  let until = Infinity;
  for (const part of parts) {
    if (/^COUNT=[1-9]\d{0,8}$/.test(part)) count = Number(part.slice(6));
    else if (part.startsWith('UNTIL=')) {
      const end = taskICalDateFromProperty(part.slice(6));
      if (!valid(end.source) || end.source.kind !== (anchor.kind === 'tzid' ? 'utc' : anchor.kind)) return 'confirm';
      until = end.date.getTime();
    } else if (/^(FREQ=(DAILY|WEEKLY|MONTHLY|YEARLY)|INTERVAL=[1-9]\d{0,3}|WKST=(MO|TU|WE|TH|FR|SA|SU))$/.test(part)
      || /^BYDAY=(MO|TU|WE|TH|FR|SA|SU)(,(MO|TU|WE|TH|FR|SA|SU)){0,6}$/.test(part)
      || (/^BYMONTHDAY=-?([1-9]|[12]\d|3[01])$/.test(part) && parts.includes('FREQ=MONTHLY'))) selectors.push(part);
    else return 'confirm';
  }

  const excluded = new Set<number>();
  for (const line of lines.filter(line => /^EXDATE[;:]/i.test(line))) {
    const { value, params } = parseProperty(line);
    for (const raw of value.split(',')) {
      const ex = taskICalDateFromProperty(raw, params);
      if (!valid(ex.source) || (ex.source.kind !== anchor.kind && !(anchor.kind === 'tzid' && ex.source.kind === 'utc'))) return 'confirm';
      excluded.add(ex.date.getTime());
    }
  }

  // COUNT includes the seed and excluded slots. Ask for at most one more than can be skipped.
  const start = new Date(day(anchor.value));
  selectors.push('COUNT=' + Math.min(count, excluded.size + 2));
  const dates = expandRecurrence(selectors.join(';'), start, { start, end: new Date('9999-12-31') }, [], { timeZone: 'UTC' });
  for (let i = 1; i < dates.length; i++) {
    const delta = dates[i]!.getTime() - start.getTime();
    const at = shift(anchor, delta).date.getTime();
    if (at > until) return 'last';
    if (excluded.has(at)) continue;
    const patch: Partial<Task> = { completed: false, status: 'needs-action', percent_complete: 0, completed_at: undefined };
    if (task.start_ical) {
      const next = shift(task.start_ical, delta);
      patch.start_date = next.date;
      patch.start_ical = next.source;
    }
    if (task.due_ical) {
      const next = shift(task.due_ical, delta);
      patch.due_date = next.date;
      patch.due_ical = next.source;
    }
    if (Number.isFinite(count)) patch.unknownProperties = lines.map(line => line === rule ? line.replace(/COUNT=\d+/i, 'COUNT=' + (count - i)) : line);
    return patch;
  }
  return dates.length === count ? 'last' : 'confirm';
}

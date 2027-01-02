import { recurrenceSlots } from './recurrence.js';
import { decodeTimeZone, encodeTimeZone, isKnownTimeZone, resolveTimeZone, wallTimeToInstant, zoneOffsetMs } from './zoned-time.js';
import { utf8Size } from './utf8.js';
import { zoneWithSameRules } from './zone-rules.js';
/**
 * Lightweight iCalendar (RFC 5545) parser/generator.
 * Supports VEVENT components with common properties.
 */

export interface VEvent {
  uid: string;
  /** File-import context; supplied definitions travel with each stored item. */
  vtimezones?: string[][];
  overrides?: string[][];
  importError?: string;
  /** File-only input to the generated UID when a detached slot cannot be stored. */
  detachedSource?: string;
  dtstart: string;
  dtend?: string;
  duration?: string;
  summary?: string;
  description?: string;
  descriptionLine?: string;
  location?: string;
  rrule?: string;
  exdate?: string[];
  /** EXDATE parameters (e.g., TZID); for mixed zones, the first TZID seen */
  exdateParams?: Record<string, string>;
  /** Per-value EXDATE TZID (absent entry: no TZID on that line), aligned with `exdate`.
   *  Set only when the EXDATE lines do not all share one TZID; it then wins over `exdateParams`. */
  exdateTzids?: (string | undefined)[];
  created?: string;
  lastModified?: string;
  transp?: string;
  status?: string;
  valarms?: VAlarm[];
  /** CATEGORIES (RFC 5545) — comma-separated user labels */
  categories?: string[];
  /** Raw DTSTART parameters like TZID or VALUE */
  dtstartParams?: Record<string, string>;
  /** Raw DTEND parameters */
  dtendParams?: Record<string, string>;
  /** Unsupported VEVENT property lines (logical, unfolded), kept for round trip.
   *  Absent when there are none. Revalidated when generating. */
  unknownProperties?: string[];
  /** Unsupported VEVENT subcomponents other than VALARM (which is modelled):
   *  one array of logical lines per complete BEGIN..END block. Absent when there are none. */
  unknownComponents?: string[][];
}

export interface VTodo {
  uid: string;
  summary?: string;
  description?: string;
  dtstart?: string;
  dtstartParams?: Record<string, string>;
  due?: string;
  dueParams?: Record<string, string>;
  priority?: number;
  status?: string;
  completed?: string;
  created?: string;
  lastModified?: string;
  percentComplete?: number;
  location?: string;
  url?: string;
  /** CATEGORIES (RFC 5545) — comma-separated user labels */
  categories?: string[];
  /** Unsupported VTODO property lines (logical, unfolded), kept for round trip.
   *  Absent when there are none. Revalidated when generating. */
  unknownProperties?: string[];
  /** Unsupported VTODO subcomponents such as VALARM: one array of logical
   *  lines per complete BEGIN..END block. Absent when there are none. */
  unknownComponents?: string[][];
}

export interface VAlarm {
  action: string;
  trigger: string;
  description?: string;
  triggerParams?: Record<string, string>;
  /** Complete source block, retained only while its editable fields still match. */
  source?: string[];
}

// ── Escaping ──

export function escapeText(text: string): string {
  return text
    .replace(/\\/g, '\\\\')
    .replace(/;/g, '\\;')
    .replace(/,/g, '\\,')
    .replace(/\r\n|\r|\n/g, '\\n');
}

/** In one pass, so an escaped backslash before "n" (C:\\new) is not read as a line break. */
export function unescapeText(text: string): string {
  return text.replace(/\\([nN,;\\])/g, (_, ch: string) => /n/i.test(ch) ? '\n' : ch);
}

/** Split a multi-valued iCalendar text property on unescaped commas, then
 *  unescape each value. Used for CATEGORIES and similar list properties. */
function splitCommaValues(value: string): string[] {
  const parts: string[] = [];
  let current = '';
  let escaped = false;
  for (const ch of value) {
    if (ch === ',' && !escaped) {
      parts.push(current);
      current = '';
    } else {
      current += ch;
    }
    escaped = ch === '\\' && !escaped;
  }
  parts.push(current);
  return parts.map((p) => unescapeText(p));
}

// ── Line folding ──

function foldLine(line: string): string {
  const parts: string[] = [];
  let current = '';
  let octets = 0;
  for (const character of line) {
    const size = utf8Size(character);
    if (octets + size > 75) {
      parts.push(current);
      current = ' '; // The continuation marker counts towards the next line's limit.
      octets = 1;
    }
    current += character;
    octets += size;
  }
  parts.push(current);
  return parts.join('\r\n');
}

function unfoldLines(text: string): string {
  // Unfold: CRLF followed by a single space or tab
  return text.replace(/\r?\n[ \t]/g, '');
}

// ── Parsing ──

interface ParsedProperty {
  name: string;
  params: Record<string, string>;
  value: string;
}

export function parseProperty(line: string): ParsedProperty {
  // property format: NAME;PARAM=VALUE;...:value
  const colonIdx = findPropertyColon(line);
  const left = line.slice(0, colonIdx);
  const value = line.slice(colonIdx + 1);

  const semiIdx = left.indexOf(';');
  const name = (semiIdx === -1 ? left : left.slice(0, semiIdx)).toUpperCase();
  const params: Record<string, string> = {};

  if (semiIdx !== -1) {
    const paramStr = left.slice(semiIdx + 1);
    for (const part of splitParams(paramStr)) {
      const eqIdx = part.indexOf('=');
      if (eqIdx !== -1) {
        params[part.slice(0, eqIdx).toUpperCase()] = part.slice(eqIdx + 1);
      }
    }
  }

  return { name, params, value };
}

function findPropertyColon(line: string): number {
  // Find the colon that separates property name+params from value.
  // Must not be inside a quoted param value.
  let inQuotes = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === '"') {
      inQuotes = !inQuotes;
    } else if (ch === ':' && !inQuotes) {
      return i;
    }
  }
  return line.length;
}

function splitParams(paramStr: string): string[] {
  const parts: string[] = [];
  let current = '';
  let inQuotes = false;
  for (const ch of paramStr) {
    if (ch === '"') {
      inQuotes = !inQuotes;
      current += ch;
    } else if (ch === ';' && !inQuotes) {
      parts.push(current);
      current = '';
    } else {
      current += ch;
    }
  }
  if (current) parts.push(current);
  return parts;
}

/** Read ACTION, TRIGGER and DESCRIPTION from one complete VALARM block's own lines. */
export function parseVAlarmBlock(block: string[]): VAlarm {
  const alarm: VAlarm = { action: '', trigger: '' };
  let depth = 0;
  for (const line of block) {
    if (/^BEGIN:/i.test(line)) { depth++; continue; }
    if (/^END:/i.test(line)) { depth--; continue; }
    if (depth !== 1) continue;
    const prop = parseProperty(line);
    switch (prop.name) {
      case 'ACTION':
        alarm.action = prop.value;
        break;
      case 'TRIGGER':
        alarm.trigger = prop.value;
        if (Object.keys(prop.params).length) alarm.triggerParams = prop.params;
        break;
      case 'DESCRIPTION':
        alarm.description = unescapeText(prop.value);
        break;
    }
  }
  const canonical = ['BEGIN:VALARM', `ACTION:${alarm.action}`, `TRIGGER:${alarm.trigger}`,
    ...(alarm.description ? [`DESCRIPTION:${escapeText(alarm.description)}`] : []), 'END:VALARM'];
  if (block.join('\r\n') !== canonical.join('\r\n')) alarm.source = [...block];
  return alarm;
}

/**
 * Parse a VEVENT block (content lines between BEGIN:VEVENT and END:VEVENT).
 * Also accepts a full VCALENDAR document — the first VEVENT inside will be extracted.
 */
export function parseVEvent(ical: string): VEvent {
  // Same extraction as parseVTodo: the wrapper is found on the first logical
  // line, and the first VEVENT by whole logical lines after unfolding, so a
  // marker-like substring inside a value cannot end the component early.
  const all = unfoldLines(ical.trimStart()).split(/\r?\n/);
  let lines: string[];
  if (/^BEGIN:VCALENDAR\s*$/i.test(all[0] ?? '')) {
    const start = all.findIndex((l) => /^BEGIN:VEVENT\s*$/i.test(l));
    const end = start === -1 ? -1 : all.findIndex((l, i) => i > start && /^END:VEVENT\s*$/i.test(l));
    if (end === -1) {
      throw new Error('VCALENDAR contains no VEVENT component');
    }
    lines = all.slice(start, end + 1).filter((l) => l.length > 0);
  } else {
    lines = unfoldLines(ical).split(/\r?\n/).filter((l) => l.length > 0);
  }

  const event: VEvent = { uid: '', dtstart: '' };
  const valarms: VAlarm[] = [];
  const unknownProperties: string[] = [];
  const unknownComponents: string[][] = [];
  const exdateTzids: (string | undefined)[] = [];

  // Lines inside a nested component belong to that component, never to the
  // VEVENT. A complete top-level VALARM is read into the alarm model; any
  // other complete top-level block is kept whole if it is valid. An unclosed
  // VALARM is still read, as before; other unclosed blocks hide the rest.
  let depth = 0;
  let block: string[] = [];
  for (const line of lines) {
    const marker = /^(BEGIN|END):/i.exec(line)?.[1]?.toUpperCase();
    if (depth > 0) {
      block.push(line);
      if (marker === 'BEGIN') depth++;
      else if (marker === 'END') depth--;
      if (depth === 0) {
        if (/^BEGIN:VALARM\s*$/i.test(block[0]!)) valarms.push(parseVAlarmBlock(block));
        else if (isRetainableComponent(block, EVENT_FORBIDDEN_COMPONENTS)) unknownComponents.push(block);
      }
      continue;
    }
    if (/^(BEGIN|END):VEVENT\s*$/i.test(line)) continue;
    if (marker === 'BEGIN') {
      depth++;
      block = [line];
      continue;
    }

    const prop = parseProperty(line);
    switch (prop.name) {
      case 'UID':
        event.uid = prop.value;
        break;
      case 'DTSTART':
        event.dtstart = prop.value;
        if (Object.keys(prop.params).length > 0) {
          event.dtstartParams = prop.params;
        }
        break;
      case 'DTEND':
        event.dtend = prop.value;
        if (Object.keys(prop.params).length > 0) {
          event.dtendParams = prop.params;
        }
        break;
      case 'DURATION':
        event.duration = prop.value;
        break;
      case 'SUMMARY':
        event.summary = unescapeText(prop.value);
        break;
      case 'DESCRIPTION':
        event.description = unescapeText(prop.value);
        if (prop.params['ALTREP']) event.descriptionLine = line;
        else delete event.descriptionLine;
        break;
      case 'LOCATION':
        event.location = unescapeText(prop.value);
        break;
      case 'RRULE':
        event.rrule = prop.value;
        break;
      case 'EXDATE': {
        if (!event.exdate) event.exdate = [];
        if (prop.params['VALUE']?.toUpperCase() === 'DATE') {
          event.exdateParams = { VALUE: 'DATE' };
        } else if (prop.params['TZID'] && !event.exdateParams) {
          event.exdateParams = { TZID: prop.params['TZID'] };
        }
        // EXDATE can have multiple comma-separated values
        const dates = prop.value.split(',').map((d) => d.trim());
        event.exdate.push(...dates);
        exdateTzids.push(...dates.map(() => prop.params['TZID']));
        break;
      }
      case 'CREATED':
        event.created = prop.value;
        break;
      case 'LAST-MODIFIED':
        event.lastModified = prop.value;
        break;
      case 'TRANSP':
        event.transp = prop.value;
        break;
      case 'STATUS':
        event.status = prop.value;
        break;
      case 'CATEGORIES':
        (event.categories ??= []).push(...splitCommaValues(prop.value).map((c) => c.trim()).filter((c) => c.length > 0));
        break;
      default:
        if (isRetainableProperty(line, EVENT_MODELLED_PROPERTIES)) unknownProperties.push(line);
    }
  }
  if (depth > 0 && /^BEGIN:VALARM\s*$/i.test(block[0]!)) valarms.push(parseVAlarmBlock(block));

  if (valarms.length > 0) {
    event.valarms = valarms;
  }
  if (unknownProperties.length > 0) event.unknownProperties = unknownProperties;
  if (unknownComponents.length > 0) event.unknownComponents = unknownComponents;
  if (exdateTzids.some((zone) => zone !== exdateTzids[0])) event.exdateTzids = exdateTzids;

  // Input validation
  if (!event.uid) {
    event.uid = crypto.randomUUID();
  }
  if (!event.dtstart) {
    throw new Error('VEVENT missing required DTSTART property');
  }
  if (!event.summary) {
    event.summary = 'Untitled';
  }

  return event;
}

/**
 * Generate an iCalendar VEVENT string from properties.
 */
export function generateVEvent(event: VEvent): string {
  const lines: string[] = [];
  lines.push('BEGIN:VEVENT');

  lines.push(foldLine(`UID:${event.uid}`));

  // DTSTART
  if (event.dtstartParams && Object.keys(event.dtstartParams).length > 0) {
    const paramStr = Object.entries(event.dtstartParams)
      .map(([k, v]) => `${k}=${k.toUpperCase() === 'TZID' ? encodeTimeZone(decodeTimeZone(v)) : v}`)
      .join(';');
    lines.push(foldLine(`DTSTART;${paramStr}:${event.dtstart}`));
  } else {
    lines.push(foldLine(`DTSTART:${event.dtstart}`));
  }

  // DTEND
  if (event.dtend) {
    if (event.dtendParams && Object.keys(event.dtendParams).length > 0) {
      const paramStr = Object.entries(event.dtendParams)
        .map(([k, v]) => `${k}=${k.toUpperCase() === 'TZID' ? encodeTimeZone(decodeTimeZone(v)) : v}`)
        .join(';');
      lines.push(foldLine(`DTEND;${paramStr}:${event.dtend}`));
    } else {
      lines.push(foldLine(`DTEND:${event.dtend}`));
    }
  }

  if (event.duration) lines.push(foldLine(`DURATION:${event.duration}`));
  if (event.summary) lines.push(foldLine(`SUMMARY:${escapeText(event.summary)}`));
  // Other editors can supply HTML alongside the text. An edit to the text invalidates that copy.
  const original = event.descriptionLine;
  const property = isRetainableProperty(original, null) ? parseProperty(original) : undefined;
  if (original && property?.name === 'DESCRIPTION' && property.params['ALTREP']
      && unescapeText(property.value) === event.description) {
    lines.push(foldLine(original));
  } else if (event.description) {
    lines.push(foldLine(`DESCRIPTION:${escapeText(event.description)}`));
  }
  if (event.location) lines.push(foldLine(`LOCATION:${escapeText(event.location)}`));
  if (event.rrule) lines.push(foldLine(`RRULE:${event.rrule}`));

  if (event.exdate?.length && event.exdateParams?.VALUE?.toUpperCase() === 'DATE' && event.exdate.every((date) => /^\d{8}$/.test(date))) {
    lines.push(foldLine(`EXDATE;VALUE=DATE:${event.exdate.join(',')}`));
  } else if (event.exdate?.length) {
    // One line per run of values sharing a zone; without per-value zones that is a single line.
    const runs: { zone: string | undefined; values: string[] }[] = [];
    event.exdate.forEach((value, i) => {
      const zone = (event.exdateTzids ? event.exdateTzids[i] : event.exdateParams?.TZID) || undefined;
      const last = runs[runs.length - 1];
      if (last && last.zone === zone) last.values.push(value);
      else runs.push({ zone, values: [value] });
    });
    for (const { zone, values } of runs) {
      lines.push(foldLine(zone ? `EXDATE;TZID=${encodeTimeZone(decodeTimeZone(zone))}:${values.join(',')}` : `EXDATE:${values.join(',')}`));
    }
  }

  if (event.created) lines.push(foldLine(`CREATED:${event.created}`));
  if (event.lastModified) lines.push(foldLine(`LAST-MODIFIED:${event.lastModified}`));
  if (event.transp) lines.push(foldLine(`TRANSP:${event.transp}`));
  if (event.status) lines.push(foldLine(`STATUS:${event.status}`));
  if (event.categories && event.categories.length > 0) {
    lines.push(foldLine(`CATEGORIES:${event.categories.map(escapeText).join(',')}`));
  }

  // RFC 5545 orders a VEVENT's properties before its subcomponents.
  const retained = retainedEventContent(event);
  for (const line of retained.properties) lines.push(foldRetainedLine(line));

  if (event.valarms) {
    for (const alarm of event.valarms) {
      if (alarm.source && isRetainableComponent(alarm.source, TODO_FORBIDDEN_COMPONENTS, 'VALARM')) {
        const original = parseVAlarmBlock(alarm.source);
        if (original.action === alarm.action && original.trigger === alarm.trigger
          && original.description === alarm.description
          && JSON.stringify(original.triggerParams) === JSON.stringify(alarm.triggerParams)) {
          lines.push(...alarm.source.map(foldRetainedLine));
          continue;
        }
      }
      lines.push('BEGIN:VALARM');
      lines.push(foldLine(`ACTION:${alarm.action}`));
      const params = Object.entries(alarm.triggerParams ?? {}).map(([key, value]) => `;${key}=${value}`).join('');
      lines.push(foldLine(`TRIGGER${params}:${alarm.trigger}`));
      if (alarm.description) lines.push(foldLine(`DESCRIPTION:${escapeText(alarm.description)}`));
      lines.push('END:VALARM');
    }
  }

  for (const line of retained.components) lines.push(foldRetainedLine(line));

  lines.push('END:VEVENT');
  return lines.join('\r\n');
}

/**
 * Parse a VTODO block (content lines between BEGIN:VTODO and END:VTODO).
 * Also accepts a full VCALENDAR document — the first VTODO inside will be extracted.
 */
export function parseVTodo(ical: string): VTodo {
  // Find the wrapper on the first logical line: names are case-insensitive and
  // may be folded, and a missed wrapper would hide the VTODO as a nested block.
  const all = unfoldLines(ical.trimStart()).split(/\r?\n/);
  let lines: string[];
  if (/^BEGIN:VCALENDAR\s*$/i.test(all[0] ?? '')) {
    // Extract the first VTODO by whole logical lines after unfolding, so a
    // marker-like substring inside a value cannot end the component early.
    const start = all.findIndex((l) => /^BEGIN:VTODO\s*$/i.test(l));
    const end = start === -1 ? -1 : all.findIndex((l, i) => i > start && /^END:VTODO\s*$/i.test(l));
    if (end === -1) {
      throw new Error('VCALENDAR contains no VTODO component');
    }
    lines = all.slice(start, end + 1).filter((l) => l.length > 0);
  } else {
    lines = unfoldLines(ical).split(/\r?\n/).filter((l) => l.length > 0);
  }

  const todo: VTodo = { uid: '' };
  const unknownProperties: string[] = [];
  const unknownComponents: string[][] = [];

  // Lines inside a nested component (VALARM or any other) belong to that
  // component, not to the VTODO, so they are never read as task fields.
  // `depth` counts open nested blocks; an unclosed block hides the rest of
  // the VTODO. Each complete top-level block is kept whole if it is valid.
  let depth = 0;
  let block: string[] = [];
  for (const line of lines) {
    const marker = /^(BEGIN|END):/i.exec(line)?.[1]?.toUpperCase();
    if (depth > 0) {
      block.push(line);
      if (marker === 'BEGIN') depth++;
      else if (marker === 'END') depth--;
      if (depth === 0 && isRetainableComponent(block, TODO_FORBIDDEN_COMPONENTS)) unknownComponents.push(block);
      continue;
    }
    if (/^(BEGIN|END):VTODO\s*$/i.test(line)) continue;
    if (marker === 'BEGIN') {
      depth++;
      block = [line];
      continue;
    }

    const prop = parseProperty(line);
    switch (prop.name) {
      case 'UID':
        todo.uid = prop.value;
        break;
      case 'SUMMARY':
        todo.summary = unescapeText(prop.value);
        break;
      case 'DESCRIPTION':
        todo.description = unescapeText(prop.value);
        break;
      case 'DTSTART':
        todo.dtstart = prop.value;
        if (Object.keys(prop.params).length > 0) {
          todo.dtstartParams = prop.params;
        }
        break;
      case 'DUE':
        todo.due = prop.value;
        if (Object.keys(prop.params).length > 0) {
          todo.dueParams = prop.params;
        }
        break;
      case 'PRIORITY':
        todo.priority = parseInt(prop.value, 10);
        break;
      case 'STATUS':
        todo.status = prop.value;
        break;
      case 'COMPLETED':
        todo.completed = prop.value;
        break;
      case 'CREATED':
        todo.created = prop.value;
        break;
      case 'LAST-MODIFIED':
        todo.lastModified = prop.value;
        break;
      case 'PERCENT-COMPLETE':
        todo.percentComplete = parseInt(prop.value, 10);
        break;
      case 'LOCATION':
        todo.location = unescapeText(prop.value);
        break;
      case 'URL':
        todo.url = prop.value;
        break;
      case 'CATEGORIES':
        (todo.categories ??= []).push(...splitCommaValues(prop.value).map((c) => c.trim()).filter((c) => c.length > 0));
        break;
      default:
        if (isRetainableProperty(line, TODO_MODELLED_PROPERTIES)) unknownProperties.push(line);
    }
  }

  if (unknownProperties.length > 0) todo.unknownProperties = unknownProperties;
  if (unknownComponents.length > 0) todo.unknownComponents = unknownComponents;

  // Input validation
  if (!todo.uid) {
    todo.uid = crypto.randomUUID();
  }
  if (!todo.summary) {
    todo.summary = 'Untitled';
  }

  return todo;
}

// ── Retained VTODO and VEVENT content (WEBX-03, WEB-03) ──
// Unsupported lines are kept opaque across edits. The same checks run on
// parse and on generate, so raw arrays supplied by callers cannot inject
// framing, parent identity or modelled fields.

/** VTODO properties the model writes itself; never kept as raw lines on the VTODO. */
const TODO_MODELLED_PROPERTIES = new Set([
  'UID', 'SUMMARY', 'DESCRIPTION', 'DTSTART', 'DUE', 'PRIORITY', 'STATUS', 'COMPLETED',
  'CREATED', 'LAST-MODIFIED', 'PERCENT-COMPLETE', 'LOCATION', 'URL', 'CATEGORIES',
]);

/** Component types that may never appear inside a VTODO, at any depth. */
const TODO_FORBIDDEN_COMPONENTS = new Set(['VCALENDAR', 'VEVENT', 'VTODO', 'VJOURNAL', 'VFREEBUSY', 'VTIMEZONE']);

/** VEVENT properties the model writes itself; never kept as raw lines on the VEVENT. */
const EVENT_MODELLED_PROPERTIES = new Set([
  'UID', 'DTSTART', 'DTEND', 'DURATION', 'SUMMARY', 'DESCRIPTION', 'LOCATION', 'RRULE', 'EXDATE',
  'CREATED', 'LAST-MODIFIED', 'TRANSP', 'STATUS', 'CATEGORIES',
]);

/** Never kept inside a VEVENT. VALARM is modelled, so a raw one would be written twice. */
const EVENT_FORBIDDEN_COMPONENTS = new Set([...TODO_FORBIDDEN_COMPONENTS, 'VALARM']);

/** TAB is the only control character allowed; CR or LF could inject lines. */
const RETAINED_CONTROL_CHARS = /[\u0000-\u0008\u000a-\u001f\u007f]/;

/** Whether a raw logical line is a safe property line to keep. `modelled` is the
 *  parent's own property set, or null inside a subcomponent, where names like
 *  DESCRIPTION are the subcomponent's own. */
function isRetainableProperty(line: unknown, modelled: ReadonlySet<string> | null): line is string {
  if (typeof line !== 'string' || RETAINED_CONTROL_CHARS.test(line)) return false;
  const colonIdx = findPropertyColon(line);
  if (colonIdx === line.length) return false;
  const left = line.slice(0, colonIdx);
  if ((left.match(/"/g) ?? []).length % 2 !== 0) return false;
  const semiIdx = left.indexOf(';');
  const rawName = semiIdx === -1 ? left : left.slice(0, semiIdx);
  if (!/^[A-Za-z0-9-]+$/.test(rawName)) return false;
  const name = rawName.toUpperCase();
  if (name === 'BEGIN' || name === 'END') return false;
  return modelled === null || !modelled.has(name);
}

function isRetainableComponent(block: unknown, forbidden: ReadonlySet<string>, top?: string): block is string[] {
  return completeComponent(block, forbidden, top, 'retain');
}

/** One balanced block. Identity checks need the framing even when a description
 *  contains characters we would not copy into a retained property. */
function completeComponent(
  block: unknown, forbidden: ReadonlySet<string>, top: string | undefined, purpose: 'retain' | 'identify',
): block is string[] {
  if (!Array.isArray(block) || block.length < 2) return false;
  if (top !== undefined && (typeof block[0] !== 'string' || block[0].toUpperCase() !== `BEGIN:${top}`)) return false;
  const open: string[] = [];
  for (let i = 0; i < block.length; i++) {
    const line: unknown = block[i];
    if (typeof line !== 'string') return false;
    if (/^(BEGIN|END):/i.test(line)) {
      const match = /^(BEGIN|END):([A-Za-z0-9-]+)$/i.exec(line);
      if (!match) return false;
      const name = match[2]!.toUpperCase();
      if (match[1]!.toUpperCase() === 'BEGIN') {
        if ((forbidden.has(name) && !(i === 0 && name === top)) || (i > 0 && open.length === 0)) return false;
        open.push(name);
      } else {
        if (open.pop() !== name) return false;
        if (open.length === 0 && i !== block.length - 1) return false;
      }
    } else if (open.length === 0 || (purpose === 'retain' && !isRetainableProperty(line, null))) {
      return false;
    }
  }
  return open.length === 0;
}

type RetainedDateForm = { date: boolean; floating: boolean };

/** DATE vs DATE-TIME, and floating (no UTC designator, no TZID) for DATE-TIME. */
function retainedDateForm(value: string, params: Record<string, string> | undefined): RetainedDateForm {
  const date = (params?.['VALUE'] ?? '').toUpperCase() === 'DATE' || /^\d{8}$/.test(value);
  return { date, floating: !date && !/Z$/i.test(value) && !params?.['TZID'] };
}

/** RRULE UNTIL must have the DTSTART value type: DATE, floating local time, or UTC for UTC/TZID starts. */
function untilMatchesStart(rrule: string, start: RetainedDateForm): boolean {
  const until = rrule.split(';').find((part) => /^UNTIL=/i.test(part))?.slice(6);
  if (until === undefined) return true;
  if (start.date) return /^\d{8}$/.test(until);
  if (start.floating) return /^\d{8}T\d{6}$/.test(until);
  return /^\d{8}T\d{6}Z$/i.test(until);
}

/** RDATE/EXDATE values, judged like RECURRENCE-ID; a PERIOD is judged by its start. */
function recurrenceDatesMatchStart(value: string, params: Record<string, string>, start: RetainedDateForm): boolean {
  const period = (params['VALUE'] ?? '').toUpperCase() === 'PERIOD';
  return value.split(',').every((v) => {
    const form = retainedDateForm(period ? v.split('/')[0]! : v, params);
    return form.date === start.date && (form.date || form.floating === start.floating);
  });
}

/** RFC 5545 §3.8.4.4: same value type as DTSTART, floating if and only if DTSTART is.
 *  Kept verbatim: it names the original occurrence, never compared with DTSTART. */
export function recurrenceIdMatchesStart(value: string, params: Record<string, string>, start: RetainedDateForm): boolean {
  const id = retainedDateForm(value, params);
  return id.date === start.date && (id.date || id.floating === start.floating);
}

/**
 * Split retained property lines at a point in an event's recurrence set: each RDATE value goes
 * to `from` when `isFrom(value, params)` is true, otherwise it stays in `rest` (a PERIOD is
 * judged by its start). Other lines stay in `rest`. Lines keep their own name and parameters;
 * an RDATE line left without values is omitted. Inputs are never changed.
 */
export function partitionRetainedRDates(
  lines: readonly string[],
  isFrom: (value: string, params: Record<string, string>) => boolean,
): { rest: string[]; from: string[] } {
  const rest: string[] = [];
  const from: string[] = [];
  for (const line of lines) {
    const { name, params, value } = parseProperty(line);
    if (name !== 'RDATE') {
      rest.push(line);
      continue;
    }
    const head = line.slice(0, findPropertyColon(line));
    const period = (params['VALUE'] ?? '').toUpperCase() === 'PERIOD';
    const values = value.split(',');
    const later = values.filter((v) => isFrom(period ? v.split('/')[0]! : v, params));
    const earlier = values.filter((v) => !later.includes(v));
    if (earlier.length > 0) rest.push(`${head}:${earlier.join(',')}`);
    if (later.length > 0) from.push(`${head}:${later.join(',')}`);
  }
  return { rest, from };
}

/** Whether a retained VALARM still has the anchor its TRIGGER needs. Other components have no rule. */
function alarmAnchored(block: string[], hasAnchor: boolean, hasDue: boolean, durationWritten: boolean): boolean {
  if (!/^BEGIN:VALARM$/i.test(block[0]!)) return true;
  let depth = 0;
  for (const line of block) {
    if (/^BEGIN:/i.test(line)) { depth++; continue; }
    if (/^END:/i.test(line)) { depth--; continue; }
    if (depth !== 1) continue;
    const trigger = parseProperty(line);
    if (trigger.name !== 'TRIGGER') continue;
    if ((trigger.params['VALUE'] ?? '').toUpperCase() === 'DATE-TIME') return true;
    if ((trigger.params['RELATED'] ?? '').toUpperCase() === 'END') return hasDue || (hasAnchor && durationWritten);
    return hasAnchor;
  }
  return true;
}

/**
 * Retained lines to write for a VTODO: valid properties (source order), then
 * valid components (source order), minus temporal content whose anchor the
 * written DTSTART/DUE no longer supports. Inputs are never changed.
 *
 * RFC 5545 counts repeats and reminders from DTSTART, but other apps also write them on tasks that
 * only have DUE and count from that, as OpenTasks and the Bridge's vobject do. Without either date,
 * or with an UNTIL of the other form, OpenTasks fails on the task, so those lines are still left out.
 */
function retainedTodoLines(todo: VTodo): string[] {
  const start = todo.dtstart ? retainedDateForm(todo.dtstart, todo.dtstartParams) : undefined;
  const hasDue = !!todo.due;
  const anchor = start ?? (todo.due ? retainedDateForm(todo.due, todo.dueParams) : undefined);
  const properties = (todo.unknownProperties ?? []).filter((line) => {
    if (!isRetainableProperty(line, TODO_MODELLED_PROPERTIES)) return false;
    const { name, params, value } = parseProperty(line);
    switch (name) {
      case 'DURATION':
        // RFC 5545: DURATION needs DTSTART and excludes DUE; a DATE start allows days/weeks only.
        return !!start && !hasDue && (!start.date || !/T/i.test(value));
      case 'RRULE':
        return !!anchor && untilMatchesStart(value, anchor);
      case 'RDATE':
      case 'EXDATE':
        // RFC 5545 §3.8.5: every value keeps the anchor's value type and local-time form.
        return !!anchor && recurrenceDatesMatchStart(value, params, anchor);
      case 'RECURRENCE-ID':
        return !!anchor && recurrenceIdMatchesStart(value, params, anchor);
      default:
        return true;
    }
  });
  const durationWritten = properties.some((line) => parseProperty(line).name === 'DURATION');
  const components = (todo.unknownComponents ?? []).filter(
    (block) => isRetainableComponent(block, TODO_FORBIDDEN_COMPONENTS) && alarmAnchored(block, !!anchor, hasDue, durationWritten),
  );
  return [...properties, ...components.flat()];
}

/**
 * Retained content to write for a VEVENT, split because properties precede
 * subcomponents: valid properties and valid non-alarm components, each in
 * source order, minus recurrence lines whose form the written DTSTART no
 * longer supports. Inputs are never changed.
 */
function retainedEventContent(event: VEvent): { properties: string[]; components: string[] } {
  const start = retainedDateForm(event.dtstart, event.dtstartParams);
  const properties = (event.unknownProperties ?? []).filter((line) => {
    if (!isRetainableProperty(line, EVENT_MODELLED_PROPERTIES)) return false;
    const { name, params, value } = parseProperty(line);
    switch (name) {
      case 'RDATE':
        return recurrenceDatesMatchStart(value, params, start);
      case 'RECURRENCE-ID':
        return recurrenceIdMatchesStart(value, params, start);
      default:
        return true;
    }
  });
  const components = (event.unknownComponents ?? []).filter((block) =>
    isRetainableComponent(block, EVENT_FORBIDDEN_COMPONENTS),
  );
  return { properties, components: components.flat() };
}

/**
 * A VCALENDAR item's VEVENTs or VTODOs: `main` is the event itself (the first VEVENT without RECURRENCE-ID,
 * else the first component), as text for its parser. `overrides` are the other VEVENTs with
 * the same UID and a RECURRENCE-ID (changed occurrences of the series), `vtimezones` the item's
 * VTIMEZONE blocks; both as unfolded lines, only when valid to keep. Null when `ical` is not a
 * VCALENDAR or not well formed, so callers read it as before.
 */
export function splitCalendarItem(ical: string, type: 'VEVENT' | 'VTODO' = 'VEVENT'): { main: string; overrides: string[][]; vtimezones: string[][] } | null {
  const all = unfoldLines(ical.trimStart()).split(/\r?\n/).filter((l) => l.length > 0);
  if (!/^BEGIN:VCALENDAR\s*$/i.test(all[0] ?? '')) return null;
  const blocks: string[][] = [];
  let block: string[] = [];
  let depth = 0;
  for (const line of all.slice(1)) {
    const marker = /^(BEGIN|END):/i.exec(line)?.[1]?.toUpperCase();
    if (depth === 0) {
      if (/^END:VCALENDAR\s*$/i.test(line)) break;
      if (marker === 'BEGIN') {
        block = [line.trim()];
        depth = 1;
      }
      continue;
    }
    block.push(marker ? line.trim() : line);
    if (marker === 'BEGIN') depth++;
    else if (marker === 'END' && --depth === 0) blocks.push(block);
  }
  if (depth !== 0) return null;

  const named = (name: string) => blocks.filter((b) => b[0]!.toUpperCase() === `BEGIN:${name}`);
  const components = named(type);
  const main = components.find((b) => topLevelProperty(b, 'RECURRENCE-ID') === undefined) ?? components[0];
  if (!main) return null;
  const uid = topLevelProperty(main, 'UID')?.value;
  const overrides = uid
    ? components.filter((b) => b !== main
      && topLevelProperty(b, 'UID')?.value === uid
      && topLevelProperty(b, 'RECURRENCE-ID') !== undefined
      && isRetainableComponent(b, TODO_FORBIDDEN_COMPONENTS, type))
    : [];
  const vtimezones = named('VTIMEZONE').filter((b) => isRetainableComponent(b, TODO_FORBIDDEN_COMPONENTS, 'VTIMEZONE'));
  return { main: main.join('\r\n'), overrides, vtimezones };
}

/** A property of a component's own (not of its subcomponents), from unfolded block lines. */
export function topLevelProperty(block: readonly string[], name: string): { params: Record<string, string>; value: string } | undefined {
  let depth = 0;
  for (const line of block) {
    if (/^BEGIN:/i.test(line)) { depth++; continue; }
    if (/^END:/i.test(line)) { depth--; continue; }
    if (depth !== 1) continue;
    const prop = parseProperty(line);
    if (prop.name === name) return { params: prop.params, value: prop.value };
  }
  return undefined;
}

/** A kept top-level component (`top`: VEVENT, VTODO or VTIMEZONE), checked again and folded; null if invalid. */
export function generateRetainedComponent(block: readonly string[], top: 'VEVENT' | 'VTODO' | 'VTIMEZONE'): string | null {
  if (!isRetainableComponent(block, TODO_FORBIDDEN_COMPONENTS, top)) return null;
  return block.map(foldRetainedLine).join('\r\n');
}

/** Write only additional task occurrences that belong to the recurrence as serialized. */
export function generateRetainedTodoOverrides(writtenTodo: string, blocks: string[][]): string[] {
  const master = unfoldLines(writtenTodo).split('\r\n');
  const uid = topLevelProperty(master, 'UID')?.value;
  // Without DTSTART a task repeats from DUE, see retainedTodoLines.
  const start = topLevelProperty(master, 'DTSTART') ?? topLevelProperty(master, 'DUE');
  if (!uid || !start || !(topLevelProperty(master, 'RRULE') || topLevelProperty(master, 'RDATE'))) return [];
  const startForm = retainedDateForm(start.value, start.params);
  return blocks.flatMap((block) => {
    const written = generateRetainedComponent(block, 'VTODO');
    if (!written || topLevelProperty(block, 'UID')?.value !== uid) return [];
    const slot = topLevelProperty(block, 'RECURRENCE-ID');
    return slot && recurrenceIdMatchesStart(slot.value, slot.params, startForm) ? [written] : [];
  });
}

/** Fold a logical content line at code-point boundaries without validating its content:
 *  at most 75 UTF-8 octets per physical line, including the continuation space. */
export function foldRetainedLine(line: string): string {
  const parts: string[] = [];
  let current = '';
  let octets = 0;
  let limit = 75;
  for (const ch of line) {
    const cp = ch.codePointAt(0)!;
    const size = cp < 0x80 ? 1 : cp < 0x800 ? 2 : cp < 0x10000 ? 3 : 4;
    if (octets + size > limit) {
      parts.push(current);
      current = '';
      octets = 0;
      limit = 74;
    }
    current += ch;
    octets += size;
  }
  parts.push(current);
  return parts.join('\r\n ');
}

/**
 * Generate an iCalendar VTODO string from properties.
 */
export function generateVTodo(todo: VTodo): string {
  const lines: string[] = [];
  lines.push('BEGIN:VTODO');

  lines.push(foldLine(`UID:${todo.uid}`));

  if (todo.summary) lines.push(foldLine(`SUMMARY:${escapeText(todo.summary)}`));
  if (todo.description) lines.push(foldLine(`DESCRIPTION:${escapeText(todo.description)}`));

  if (todo.dtstart) {
    if (todo.dtstartParams && Object.keys(todo.dtstartParams).length > 0) {
      const paramStr = Object.entries(todo.dtstartParams)
        .map(([k, v]) => `${k}=${v}`)
        .join(';');
      lines.push(foldLine(`DTSTART;${paramStr}:${todo.dtstart}`));
    } else {
      lines.push(foldLine(`DTSTART:${todo.dtstart}`));
    }
  }

  if (todo.due) {
    if (todo.dueParams && Object.keys(todo.dueParams).length > 0) {
      const paramStr = Object.entries(todo.dueParams)
        .map(([k, v]) => `${k}=${v}`)
        .join(';');
      lines.push(foldLine(`DUE;${paramStr}:${todo.due}`));
    } else {
      lines.push(foldLine(`DUE:${todo.due}`));
    }
  }

  if (todo.priority !== undefined) lines.push(foldLine(`PRIORITY:${todo.priority}`));
  if (todo.status) lines.push(foldLine(`STATUS:${todo.status}`));
  if (todo.completed) lines.push(foldLine(`COMPLETED:${todo.completed}`));
  if (todo.created) lines.push(foldLine(`CREATED:${todo.created}`));
  if (todo.lastModified) lines.push(foldLine(`LAST-MODIFIED:${todo.lastModified}`));
  if (todo.percentComplete !== undefined) lines.push(foldLine(`PERCENT-COMPLETE:${todo.percentComplete}`));
  if (todo.location) lines.push(foldLine(`LOCATION:${escapeText(todo.location)}`));
  if (todo.url) lines.push(foldLine(`URL:${todo.url}`));
  if (todo.categories && todo.categories.length > 0) {
    lines.push(foldLine(`CATEGORIES:${todo.categories.map(escapeText).join(',')}`));
  }

  for (const line of retainedTodoLines(todo)) lines.push(foldRetainedLine(line));

  lines.push('END:VTODO');
  return lines.join('\r\n');
}

export function parseICalDateValue(value: string, tzid?: string): { date: Date; allDay: boolean } {
  const clean = value.replace(/[^0-9TZ]/g, '');
  const year = parseInt(clean.slice(0, 4), 10);
  const month = parseInt(clean.slice(4, 6), 10) - 1;
  const day = parseInt(clean.slice(6, 8), 10);

  if (clean.length <= 8) {
    return { date: new Date(year, month, day), allDay: true };
  }

  const hour = parseInt(clean.slice(9, 11), 10);
  const minute = parseInt(clean.slice(11, 13), 10);
  const second = parseInt(clean.slice(13, 15), 10);

  if (clean.endsWith('Z')) {
    return { date: new Date(Date.UTC(year, month, day, hour, minute, second)), allDay: false };
  }

  // If a TZID is specified, resolve the wall clock in that zone (host-independent).
  // DST gaps use the pre-gap offset and overlaps the first occurrence (RFC 5545 §3.3.5),
  // the same conversion recurrence expansion uses, so parsed EXDATEs match expanded
  // occurrences.
  if (tzid) {
    const instant = wallTimeToInstant(resolveTimeZone(tzid) ?? 'UTC', Date.UTC(year, month, day, hour, minute, second));
    if (instant !== null) return { date: new Date(instant), allDay: false };
    // Unknown labels use an explicit UTC approximation, never the host zone.
  }

  return { date: new Date(year, month, day, hour, minute, second), allDay: false };
}

// Match the occurrence the event reader will display, even if the file mixes zone labels.
function recurrenceSlot(block: string[], masterZone?: string): string | number {
  const { value, params } = topLevelProperty(block, 'RECURRENCE-ID')!;
  const slot = value.trim();
  if (/^\d{8}$/.test(slot)) return slot;
  const zone = slot.endsWith('Z') ? undefined : params['TZID'] ?? masterZone;
  if (zone && !resolveTimeZone(zone)) return JSON.stringify([decodeTimeZone(zone), slot]);
  return parseICalDateValue(slot, zone).date.getTime();
}

/**
 * What tells the events or tasks of one collection apart: the UID, and for a changed date stored
 * without its series also the date it replaces, because several of those share one UID.
 */
export function itemKey(item: { uid: string; unknownProperties?: readonly string[] }): string {
  const slot = item.unknownProperties?.map(parseProperty).find(({ name }) => name === 'RECURRENCE-ID');
  return slot ? `${item.uid}\n${slot.value}` : item.uid;
}

/** `itemKey` of one stored item's text, or null when it has no readable UID. */
export function storedItemKey(ical: string, type: 'VEVENT' | 'VTODO'): string | null {
  // A damaged stored copy must never prevent recovery from an intact import.
  const text = ical.trim();
  const wrapped = /^BEGIN:VCALENDAR\s*$/im.test(text);
  if (wrapped && !/\nEND:VCALENDAR$/i.test(text)) return null;
  const block = unfoldLines(splitCalendarItem(text, type)?.main ?? text).split(/\r?\n/);
  if (!completeComponent(block, TODO_FORBIDDEN_COMPONENTS, type, 'identify')) return null;
  const uid = topLevelProperty(block, 'UID')?.value;
  const slot = topLevelProperty(block, 'RECURRENCE-ID');
  return uid ? itemKey({ uid, unknownProperties: slot ? [`RECURRENCE-ID:${slot.value}`] : [] }) : null;
}

/** A file's VEVENTs or VTODOs as unfolded lines, grouped by UID. */
function componentsByUid(ical: string, type: 'VEVENT' | 'VTODO'): string[][][] {
  const begin = new RegExp(`^BEGIN:${type}\\s*$`, 'i');
  const end = new RegExp(`^END:${type}\\s*$`, 'i');
  const groups = new Map<string, string[][]>();
  let block: string[] | undefined;
  for (const line of unfoldLines(ical).split(/\r?\n/)) {
    if (begin.test(line)) block = [`BEGIN:${type}`];
    else if (block) {
      block.push(line);
      if (end.test(line)) {
        // Missing UIDs must not accidentally join otherwise unrelated items.
        const uid = topLevelProperty(block, 'UID')?.value;
        const key = uid ? `uid:${uid}` : `missing:${groups.size}`;
        const group = groups.get(key) ?? [];
        group.push(block);
        groups.set(key, group);
        block = undefined;
      }
    }
  }
  return [...groups.values()];
}

/**
 * Split a file into tasks, each as the text of one stored item: a series with its changed dates,
 * a changed date whose series is not in the file, or a single task, with the time zone
 * definitions it uses. `uid` is empty when the file gives none; `changes` are the changed dates
 * of the series, each also as an item of its own.
 */
export function splitTaskFile(ical: string): { uid: string; content: string; changes: string[] }[] {
  const definitions = splitCalendarItem(ical, 'VTODO')?.vtimezones ?? [];
  const item = (unit: string[][]): string => {
    const lines = unit.flat();
    const used = new Set(lines.map((line) => decodeTimeZone(parseProperty(line).params['TZID'] ?? '')));
    const zones = definitions.filter((block) => used.has(topLevelProperty(block, 'TZID')?.value ?? ''));
    return ['BEGIN:VCALENDAR', ...zones.flat(), ...lines, 'END:VCALENDAR'].join('\r\n');
  };
  return componentsByUid(ical, 'VTODO').flatMap((blocks) => {
    const masters = blocks.filter((block) => !topLevelProperty(block, 'RECURRENCE-ID'));
    const [series, ...others] = masters;
    const units = series
      ? [[series, ...blocks.filter((block) => !masters.includes(block))], ...others.map((block) => [block])]
      : blocks.map((block) => [block]);
    return units.map((unit) => ({
      uid: topLevelProperty(unit[0]!, 'UID')?.value ?? '',
      content: item(unit),
      changes: unit.slice(1).map((block) => item([block])),
    }));
  });
}

// Exports keep each master with its changes. A retained edit can outlive a rule
// change, so an off-rule date alone is not evidence that the file was reordered.
// Refuse it only if another copy actually generates that slot.
function ambiguousCopies(units: string[][][]): boolean {
  const unmatched = { day: new Set<number>(), timed: new Set<number>() };
  const copies = [];
  for (const [main, ...changes] of units) {
    const start = topLevelProperty(main!, 'DTSTART');
    const zone = start?.params['TZID'];
    const dates = changes.map(block => recurrenceSlot(block, zone));
    if (new Set(dates).size !== dates.length || dates.some(at => typeof at === 'number' && !Number.isFinite(at))) return true;
    if (!start || (zone && !resolveTimeZone(zone))) continue;
    const rule = topLevelProperty(main!, 'RRULE')?.value;
    const timeZone = start.value.endsWith('Z') ? 'UTC' : zone;
    const { date, allDay } = parseICalDateValue(start.value, zone);
    const until = rule?.split(';').find(part => /^UNTIL=/i.test(part))?.slice(6);
    if (!Number.isFinite(+date) || (until !== undefined && !Number.isFinite(+parseICalDateValue(until, timeZone).date))) return true;
    const added = new Set<number>([+date]);
    if (topLevelProperty(main!, 'RDATE')) {
      const properties = parseVEvent(main!.join('\r\n')).unknownProperties ?? [];
      partitionRetainedRDates(properties, (value, params) => {
        added.add(+parseICalDateValue(value, params['TZID'] ?? timeZone).date);
        return false;
      });
      if (added.has(NaN)) return true;
    }
    const slots = new Set<number>();
    for (const at of dates) {
      if (typeof at === 'number' && !allDay) slots.add(at);
      else if (typeof at === 'string' && allDay && /^\d{8}$/.test(at)) slots.add(+parseICalDateValue(at).date);
    }
    for (const at of added) slots.delete(at);
    const options = { timeZone, startWallClock: start.value };
    copies.push({ rule, date, options, added, slots, missing: allDay ? unmatched.day : unmatched.timed });
  }
  // Identical schedules can't distinguish copies. Avoid expanding the same long rule for each.
  const schedules = new Set(copies.map(({ rule, options, added }) => JSON.stringify([rule, options, [...added]])));
  if (schedules.size <= 1) return false;
  for (const { rule, date, options, slots, missing } of copies) {
    const possible = rule ? recurrenceSlots(rule, date, slots, options, 'possible') : new Set<number>();
    for (const at of slots) if (!possible.has(at)) missing.add(at);
  }
  return copies.some(({ rule, date, options, added, missing }) =>
    [...added].some(at => missing.has(at)) || (rule && recurrenceSlots(rule, date, missing, options, 'confirmed').size > 0));
}

/**
 * Parse a file into import units: one master and its overrides per UID, or separate orphan overrides.
 * Keep each repeated master with its own following overrides, as written by export.
 * `keepMissingUid` leaves the UID of an event without one empty instead of making one up.
 */
export function parseVCalendar(ical: string, options?: { keepMissingUid?: boolean }): VEvent[] {
  const events: VEvent[] = [];
  const definitions = importZoneDefinitions(splitCalendarItem(ical)?.vtimezones ?? []);
  for (const blocks of componentsByUid(ical, 'VEVENT')) {
    const starts = blocks.flatMap((block, index) => topLevelProperty(block, 'RECURRENCE-ID') ? [] : [index]);
    const only = blocks[starts[0]!];
    // Without a master each detached occurrence is an independent import unit.
    const units = starts.length === 0 ? blocks.map(block => [block])
      : starts.length === 1 ? [[only!, ...blocks.filter(block => block !== only)]]
        : starts.map((start, index) => blocks.slice(start, starts[index + 1]));
    let misordered = false;
    if (starts.length > 1 && starts.length < blocks.length) {
      try {
        misordered = starts[0]! > 0 || ambiguousCopies(units);
      } catch {
        // A malformed recurrence must not prevent unrelated UIDs from importing.
        misordered = true;
      }
    }
    for (const [main, ...rest] of units as [string[], ...string[][]][]) {
      try {
        if (misordered) throw new Error('Unclear which of several masters an override belongs to');
        const overrides = rest.map(block => block
          .filter(line => line.trim().length > 0)
          .map(line => /^(BEGIN|END):/i.test(line) ? line.trim() : line));
        for (const block of [main, ...overrides]) {
          // Masters are regenerated by the parser; only verbatim overrides need raw validation.
          if (block !== main && generateRetainedComponent(block, 'VEVENT') === null) throw new Error('Invalid event component');
          for (const line of block) mapTimeZoneParameters(line, zone => zone);
        }
        const event = parseVEvent(main.join('\r\n'));
        if (overrides.length) event.overrides = overrides;
        const sourceUid = topLevelProperty(main, 'UID')?.value;
        const normalized = normalizeImportTimeZones(event, definitions);
        // Normalization drops a RECURRENCE-ID incompatible with DTSTART. Such a
        // standalone date must never claim the master UID, even on repeat import.
        if (starts.length === 0 && itemKey(normalized) === normalized.uid) {
          if (sourceUid) normalized.detachedSource = itemKey(event);
          normalized.uid = options?.keepMissingUid ? '' : crypto.randomUUID();
        }
        if (!sourceUid && options?.keepMissingUid) normalized.uid = '';
        events.push(normalized);
      } catch {
        events.push({ uid: topLevelProperty(main, 'UID')?.value ?? '', dtstart: topLevelProperty(main, 'DTSTART')?.value ?? '', summary: topLevelProperty(main, 'SUMMARY')?.value, importError: 'This event has an invalid or undefined time zone, or invalid calendar data.' });
      }
    }
  }

  return events;
}

/**
 * Generate a complete VCALENDAR document from an array of VEvent objects.
 */
export function generateVCalendar(events: VEvent[]): string {
  const lines: string[] = [];
  lines.push('BEGIN:VCALENDAR');
  lines.push('VERSION:2.0');
  lines.push('PRODID:-//SilentSuite//EN');

  for (const event of events) {
    lines.push(generateVEvent(event));
  }

  lines.push('END:VCALENDAR');
  return lines.join('\r\n');
}

/** Rewrite only TZID parameters; every other parameter/value retains its spelling. */
export function mapTimeZoneParameters(line: string, map: (zone: string) => string): string {
  const colon = findPropertyColon(line);
  const left = line.slice(0, colon);
  const parts = splitParams(left);
  return parts.map((part, index) => {
    const eq = part.indexOf('=');
    if (index === 0 || eq < 0 || part.slice(0, eq).toUpperCase() !== 'TZID') return part;
    const zone = decodeTimeZone(part.slice(eq + 1));
    encodeTimeZone(zone); // Reject invalid identifiers before invoking the mapping.
    return `${part.slice(0, eq)}=${encodeTimeZone(map(zone))}`;
  }).join(';') + line.slice(colon);
}

/**
 * Whether `text` should replace `existing` as the definition of the recognised `zone`: it has summer
 * and standard time and `existing` does not, which puts events of half the year an hour off for
 * readers that trust the file over the name. Not for a zone without summer time today, such as
 * Europe/Moscow: there the definition with summer time is the outdated one.
 */
export function isFullerDefinition(text: string, existing: string, zone: string): boolean {
  const hasBoth = (definition: string) => /^BEGIN:STANDARD$/im.test(definition) && /^BEGIN:DAYLIGHT$/im.test(definition);
  if (!hasBoth(text) || hasBoth(existing)) return false;
  const year = new Date().getUTCFullYear();
  return zoneOffsetMs(zone, Date.UTC(year, 0, 1)) !== zoneOffsetMs(zone, Date.UTC(year, 6, 1));
}

// Index the file once. Repeated definitions otherwise travel with every imported event.
// Keep the first for custom zones: there is no known rule to rank competing definitions.
function importZoneDefinitions(blocks: string[][]) {
  const definitions = new Map<string, string[]>();
  for (const block of blocks) {
    if (!isRetainableComponent(block, TODO_FORBIDDEN_COMPONENTS, 'VTIMEZONE')) continue;
    const id = topLevelProperty(block, 'TZID')?.value;
    if (!id) continue;
    const existing = definitions.get(id);
    if (existing) {
      const zone = resolveTimeZone(id);
      if (!zone || !isFullerDefinition(block.join('\r\n'), existing.join('\r\n'), zone)) continue;
    }
    definitions.set(id, block);
  }
  return definitions;
}

/**
 * File admission only. Ordinary saves retain existing zone labels, even unknown ones. A zone with a
 * name of its own becomes the IANA zone with the same rules in the years the event can use.
 */
export function normalizeImportTimeZones(event: VEvent, definitions = importZoneDefinitions(event.vtimezones ?? [])): VEvent {
  if (event.importError) return event;
  const used = new Map<string, string[]>();
  const year = Number(event.dtstart.slice(0, 4));
  // Zones keep their present rules from next year on, so later dates need no look of their own.
  const limit = Math.max(year, new Date().getUTCFullYear()) + 1;
  let lastYear = event.rrule ? limit : year;
  for (const { name, value } of (event.unknownProperties ?? []).map(parseProperty)) {
    if (name !== 'RDATE') continue;
    for (const date of value.split(',')) lastYear = Math.min(limit, Math.max(lastYear, Number(date.slice(0, 4)) || year));
  }
  const rewrite = (line: string) => mapTimeZoneParameters(line, zone => {
    let target = zone;
    if (!isKnownTimeZone(zone)) {
      const own = definitions.get(zone);
      const resolved = resolveTimeZone(zone);
      if (!own) {
        if (!resolved) throw new Error('Time zone has no definition');
        target = resolved;
      } else if (!resolved && year > 1900) target = zoneWithSameRules(own, year, lastYear) ?? zone;
    }
    const definition = definitions.get(target);
    if (definition) used.set(target, definition);
    return target;
  });
  const normalized = parseVEvent(unfoldLines(generateVEvent(event)).split('\r\n').map(rewrite).join('\r\n'));
  const overrides = event.overrides?.map(block => block.map(rewrite));
  return {
    ...normalized,
    ...(overrides?.length ? { overrides } : {}),
    ...(definitions.size ? { vtimezones: [...used.values()] } : {}),
  };
}

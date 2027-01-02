import { expandEventRecurrence, isRepeating, occurrenceEnd, fromVEvent, parseICalDateValue } from './calendar-event.js'
import { topLevelProperty } from '../utils/ical-parser.js'
import type { CalendarEvent } from './calendar-event.js'
import type { DateRange } from './types.js'

/** Expanded event used for display — may be a recurring instance */
export interface DisplayEvent {
  id: string
  /** The master event id (for recurring instances, this differs from id) */
  masterId: string
  title: string
  description: string
  location: string
  startDate: Date
  endDate: Date
  allDay: boolean
  isRecurring: boolean
  /** The specific occurrence date for this instance */
  instanceDate: Date
  calendarId?: string
  categories?: string[]
  timezone?: string
  /** True for a floating start (no TZID, no Z): its stored wall clock is shown in the display zone. */
  floating?: true
}

export interface DisplayEventExpansion {
  events: DisplayEvent[]
  droppedCount: number
}

/**
 * A same-UID RECURRENCE-ID override of `event`'s series: the occurrence it replaces and, unless it
 * cancels that occurrence, the single event shown instead (the series' fields it does not set).
 * Null when it does not apply or cannot be read, so the series' own occurrence stays.
 */
function readOverride(event: CalendarEvent, block: string[]): { instance: Date; changed: CalendarEvent | null } | null {
  if (!isRepeating(event) || topLevelProperty(block, 'UID')?.value !== event.uid) return null
  const rid = topLevelProperty(block, 'RECURRENCE-ID')
  if (!rid) return null
  const instance = parseICalDateValue(rid.value, rid.params.TZID ?? event.timezone).date
  if (!Number.isFinite(instance.getTime())) return null
  if (topLevelProperty(block, 'STATUS')?.value.toUpperCase() === 'CANCELLED') return { instance, changed: null }
  try {
    const changed = fromVEvent(block.join('\r\n'))
    const descriptionSource = topLevelProperty(block, 'DESCRIPTION') ? changed : event
    if (!Number.isFinite(changed.startDate.getTime()) || !Number.isFinite(changed.endDate.getTime())) return null
    return {
      instance,
      changed: {
        ...changed, recurrenceRule: null, overrides: undefined, calendarId: event.calendarId,
        unknownProperties: changed.unknownProperties?.filter((line) => !/^RDATE[;:]/i.test(line)),
        title: topLevelProperty(block, 'SUMMARY') ? changed.title : event.title,
        description: descriptionSource.description,
        descriptionLine: descriptionSource.descriptionLine,
        location: topLevelProperty(block, 'LOCATION') ? changed.location : event.location,
        categories: topLevelProperty(block, 'CATEGORIES') ? changed.categories : event.categories,
        // A full copy of the date (it has its own title) without a reminder has none. One that
        // stores little more than another time rings like the series.
        alarms: changed.alarms.length || topLevelProperty(block, 'SUMMARY') ? changed.alarms : event.alarms,
        // Without its own end an override keeps the series' length, except a date-only one in a
        // timed series, which lasts its day (RFC 5545 §3.6.1).
        endDate: topLevelProperty(block, 'DTEND') || topLevelProperty(block, 'DURATION')
          ? changed.endDate
          : changed.allDay && !event.allDay
            ? new Date(changed.startDate.getFullYear(), changed.startDate.getMonth(), changed.startDate.getDate() + 1)
            : occurrenceEnd(event, changed.startDate, !changed.allDay),
      },
    }
  } catch {
    // Keep the master slot if an unreadable override cannot replace it.
    return null
  }
}

/**
 * The occurrence of `master` at `instance` as a same-UID override moved or changed it: the series
 * with the override's start, end, time form (all-day, zone or floating), title, description,
 * location, labels and reminders, as the grid shows it. Undefined when no readable override replaces that
 * occurrence.
 */
export function overriddenOccurrence(master: CalendarEvent, instance: Date): CalendarEvent | undefined {
  for (const block of master.overrides ?? []) {
    const override = readOverride(master, block)
    if (!override?.changed || override.instance.getTime() !== instance.getTime()) continue
    const { changed } = override
    const occurrence: CalendarEvent = {
      ...master,
      startDate: changed.startDate,
      endDate: changed.endDate,
      allDay: changed.allDay,
      title: changed.title,
      description: changed.description,
      descriptionLine: changed.descriptionLine,
      location: changed.location,
      categories: changed.categories,
      alarms: changed.alarms,
    }
    // The override's own DTSTART form wins: a moved occurrence can be timed in an all-day series.
    if (changed.timezone) occurrence.timezone = changed.timezone
    else delete occurrence.timezone
    if (changed.floating) occurrence.floating = true
    else delete occurrence.floating
    if (changed.startWallClock) occurrence.startWallClock = changed.startWallClock
    else delete occurrence.startWallClock
    return occurrence
  }
  return undefined
}

/** The changed dates of a series by the instant of the occurrence each one replaces. */
export function changedOccurrences(event: CalendarEvent): Map<number, CalendarEvent> {
  const result = new Map<number, CalendarEvent>()
  for (const block of event.overrides ?? []) {
    const override = readOverride(event, block)
    if (override?.changed) result.set(override.instance.getTime(), override.changed)
  }
  return result
}

/** A cancelled occurrence stored on its own (RECURRENCE-ID, no RRULE): it hides a slot and shows nothing itself. */
export function isDetachedCancellation(event: CalendarEvent): boolean {
  return event.status?.toUpperCase() === 'CANCELLED' && !event.recurrenceRule
    && event.unknownProperties?.some(line => /^RECURRENCE-ID[;:]/i.test(line)) === true
}

function expandEvents(
  events: CalendarEvent[],
  displayRange: DateRange,
  gridSemantics: boolean,
  fromDisplay?: (date: Date) => Date,
  overrideRange = displayRange,
): DisplayEventExpansion {
  const result: DisplayEvent[] = []
  let droppedCount = 0

  for (const event of events) {
    if (isDetachedCancellation(event)) continue
    // A floating event is shown at its wall clock in the display zone, so its range is that zone's.
    const floating = event.floating === true && !event.allDay
    const range = floating && fromDisplay
      ? { start: fromDisplay(displayRange.start), end: fromDisplay(displayRange.end) }
      : displayRange
    const replaced = new Set<number>()
    const replacements: DisplayEvent[] = []
    for (const block of event.overrides ?? []) {
      const override = readOverride(event, block)
      if (!override) continue
      replaced.add(override.instance.getTime())
      if (!override.changed) continue
      const display = expandEvents([override.changed], overrideRange, gridSemantics, fromDisplay)
      droppedCount += display.droppedCount
      replacements.push(...display.events.map(occurrence => ({
        ...occurrence, id: `${event.id}__${override.instance.getTime()}`, masterId: event.id,
        isRecurring: true, instanceDate: override.instance,
      })))
    }
    if (!isRepeating(event)) {
      const overlaps = gridSemantics
        // A zero-length event at the range start has no length inside the range but still shows.
        ? (event.endDate > range.start || event.startDate >= range.start) && event.startDate < range.end
        : (event.allDay ? event.endDate > range.start : event.endDate >= range.start)
          && event.startDate <= range.end
      if (overlaps) {
        result.push({
          id: event.id,
          masterId: event.id,
          title: event.title,
          description: event.description,
          location: event.location,
          startDate: event.startDate,
          endDate: event.endDate,
          allDay: event.allDay,
          isRecurring: false,
          instanceDate: event.startDate,
          calendarId: event.calendarId,
          categories: event.categories,
          timezone: event.timezone,
          ...(floating ? { floating: true as const } : {}),
        })
      }
    } else {
      const duration = event.endDate.getTime() - event.startDate.getTime()
      if (gridSemantics && (!Number.isFinite(duration) || duration < 0)) {
        droppedCount += 1
        continue
      }
      let recurrenceRange = range
      if (gridSemantics) {
        // All-day events and a day or week DURATION are nominal: across DST changes an occurrence can
        // be longer than the first one (a 23-hour spring start and a 25-hour fall occurrence differ by
        // two hours, and some zones shift by more). A day's margin covers any zone's shift.
        const lookbackMs = range.start.getTime() - duration - (event.allDay || event.duration ? 86_400_000 : 0)
        const lookbackDate = new Date(lookbackMs)
        if (!Number.isFinite(lookbackMs) || !Number.isFinite(lookbackDate.getTime())) {
          droppedCount += 1
          continue
        }
        recurrenceRange = {
          start: new Date(Math.max(event.startDate.getTime(), lookbackDate.getTime())),
          end: range.end,
        }
      }
      // Occurrences repeat in the event's own anchor zone (TZID, UTC or floating).
      let occurrences: Date[]
      try {
        occurrences = expandEventRecurrence(event, recurrenceRange)
      } catch (error) {
        // An invalid recurrence date must not hide the rest of the calendar.
        if (!(error instanceof RangeError)) throw error
        droppedCount += 1
        continue
      }

      for (const occDate of occurrences) {
        if (replaced.has(occDate.getTime())) continue
        // Each occurrence takes its own end: a day or week DURATION keeps its wall clock across DST.
        const occEnd = occurrenceEnd(event, occDate)
        if (gridSemantics && !(occDate < range.end && (occEnd > range.start || occDate >= range.start))) continue
        result.push({
          id: `${event.id}__${occDate.getTime()}`,
          masterId: event.id,
          title: event.title,
          description: event.description,
          location: event.location,
          startDate: occDate,
          endDate: occEnd,
          allDay: event.allDay,
          isRecurring: true,
          instanceDate: occDate,
          calendarId: event.calendarId,
          categories: event.categories,
          timezone: event.timezone,
          ...(floating ? { floating: true as const } : {}),
        })
      }
    }
    result.push(...replacements)
  }

  return { events: result, droppedCount }
}

/** Reminder scheduling needs to distinguish an unreadable series from a valid empty range. */
export function expandEventsForRangeWithStatus(
  events: CalendarEvent[], range: DateRange, overrideRange?: DateRange,
): DisplayEventExpansion {
  return expandEvents(events, range, false, undefined, overrideRange)
}

/** Preserve the established Agenda/list expansion contract. */
export function expandEventsForRange(events: CalendarEvent[], range: DateRange, overrideRange?: DateRange): DisplayEvent[] {
  return expandEventsForRangeWithStatus(events, range, overrideRange).events
}

/** Half-open grid range with duration lookback. The renderer supplies its floating-time conversion. */
export function expandGridEventsForRange(
  events: CalendarEvent[],
  range: DateRange,
  fromDisplay?: (date: Date) => Date,
): DisplayEventExpansion {
  return expandEvents(events, range, true, fromDisplay)
}

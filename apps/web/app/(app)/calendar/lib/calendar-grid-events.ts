import type { CalendarEventExternal } from '@schedule-x/calendar'
import { expandGridEventsForRange as expandGrid } from '@silentsuite/core'
import type { CalendarEvent, DateRange, DisplayEvent, DisplayEventExpansion } from '@silentsuite/core'
import { dateToPlainDate, isMultiDayTimedRange, toAllDayEndPlainDate, toTimedMonthEndPlainDate } from './all-day'

export { expandEventsForRange, overriddenOccurrence, isDetachedCancellation } from '@silentsuite/core'
export type { DisplayEvent, DisplayEventExpansion } from '@silentsuite/core'

/**
 * A floating time (RFC 5545 §3.3.5) is a wall clock without a zone. The app keeps it as that wall
 * clock in the browser's zone; shown in the calendar's display zone it keeps the same wall clock,
 * whatever zone the browser is in. Returns the instant of that wall clock in `timeZone`.
 */
export function floatingToDisplay(date: Date, timeZone: string): Date {
  try {
    const wall = Temporal.PlainDateTime.from({
      year: date.getFullYear(), month: date.getMonth() + 1, day: date.getDate(),
      hour: date.getHours(), minute: date.getMinutes(), second: date.getSeconds(),
      millisecond: date.getMilliseconds(),
    })
    return new Date(wall.toZonedDateTime(timeZone, { disambiguation: 'compatible' }).epochMilliseconds)
  } catch {
    return date
  }
}

/** The inverse of `floatingToDisplay`: the floating value whose wall clock `date` shows in `timeZone`. */
export function floatingFromDisplay(date: Date, timeZone: string): Date {
  try {
    const wall = Temporal.Instant.fromEpochMilliseconds(date.getTime()).toZonedDateTimeISO(timeZone)
    return new Date(wall.year, wall.month - 1, wall.day, wall.hour, wall.minute, wall.second, wall.millisecond)
  } catch {
    return date
  }
}

type CalendarGridView = 'week' | 'month'

/**
 * A timed event without DTEND or DURATION ends at its start (RFC 5545 §3.6.1); Android calendar
 * apps such as Fossify write those. The grid draws them this long so they can be seen and clicked;
 * the event itself keeps its zero length.
 */
export const ZERO_LENGTH_DISPLAY_MS = 30 * 60 * 1000

/**
 * Drawn end of a zero-length timed event: 30 minutes after its start, but no later than the end
 * of its local day, so a late-evening event stays a single chip on its own day.
 */
export function zeroLengthDisplayEnd(start: Date, timeZone: string): Date {
  const startMs = start.getTime()
  const end = startMs + ZERO_LENGTH_DISPLAY_MS
  try {
    const day = Temporal.Instant.fromEpochMilliseconds(startMs).toZonedDateTimeISO(timeZone).toPlainDate()
    const lastMs = startOfDay(day.add({ days: 1 }), timeZone).epochMilliseconds - 1
    return new Date(lastMs > startMs ? Math.min(end, lastMs) : end)
  } catch {
    return new Date(end)
  }
}

export interface VisibleDateRange {
  start: Temporal.PlainDate
  /** Inclusive final visible date. */
  end: Temporal.PlainDate
}

export interface ScheduleXProjection {
  events: CalendarEventExternal[]
  sourceByRenderId: Map<string, DisplayEvent>
  droppedCount: number
}

/** Grid-only half-open expansion with duration lookback and diagnostics. */
export function expandGridEventsForRange(
  events: CalendarEvent[],
  range: DateRange,
  displayZone?: string,
): DisplayEventExpansion {
  return expandGrid(events, range, displayZone ? date => floatingFromDisplay(date, displayZone) : undefined)
}

export function toScheduleXEvents(
  displayEvents: DisplayEvent[],
  calendarColors: Map<string, string>,
  userTz: string,
  currentView: CalendarGridView,
  toScheduleXDateTime: (date: Date, tz: string) => Temporal.ZonedDateTime,
): CalendarEventExternal[] {
  return displayEvents.map((e) => {
    const color = calendarColors.get(e.calendarId ?? 'default') ?? '#10b981'
    const calendarId = e.calendarId ?? 'default'
    const colorClass = `sx-cal-color-${calendarId.replace(/[^a-zA-Z0-9_-]/g, '_')}`
    // Month bar helpers read local date fields. Give them the display zone's civil dates.
    const timedMonth = currentView === 'month' && !e.allDay
    const monthStart = timedMonth ? floatingFromDisplay(e.startDate, userTz) : e.startDate
    const monthEnd = timedMonth ? floatingFromDisplay(e.endDate, userTz) : e.endDate
    const renderAsTimedMonthBar = timedMonth && isMultiDayTimedRange(monthStart, monthEnd)
    const allDayMonthEnd = e.allDay ? toAllDayEndPlainDate(e.startDate, e.endDate) : null
    const renderAsAllDayMonthBar =
      currentView === 'month'
      && e.allDay
      && allDayMonthEnd !== null
      && Temporal.PlainDate.compare(allDayMonthEnd, dateToPlainDate(e.startDate)) > 0
    const additionalClasses = [colorClass]
    if (renderAsTimedMonthBar || renderAsAllDayMonthBar) {
      additionalClasses.push('ss-month-multiday')
    }

    return {
      id: e.id,
      title: e.isRecurring ? `↻ ${e.title}` : e.title,
      start: e.allDay || renderAsTimedMonthBar
        ? dateToPlainDate(monthStart)
        : toScheduleXDateTime(e.startDate, userTz),
      end: e.allDay
        ? allDayMonthEnd!
        : renderAsTimedMonthBar
          ? toTimedMonthEndPlainDate(monthStart, monthEnd)
          : toScheduleXDateTime(e.endDate, userTz),
      description: e.description || undefined,
      location: e.location || undefined,
      calendarId,
      _options: {
        additionalClasses,
      },
      _color: color,
    }
  })
}

function startOfDay(date: Temporal.PlainDate, timeZone: string): Temporal.ZonedDateTime {
  return Temporal.ZonedDateTime.from({
    timeZone,
    year: date.year,
    month: date.month,
    day: date.day,
    hour: 0,
    minute: 0,
    second: 0,
  }, { disambiguation: 'compatible' })
}

export function visibleDateRangeToInstantRange(
  visibleDates: VisibleDateRange,
  timeZone: string,
): DateRange {
  const start = startOfDay(visibleDates.start, timeZone)
  const end = startOfDay(visibleDates.end.add({ days: 1 }), timeZone)
  if (Temporal.ZonedDateTime.compare(end, start) < 0) {
    throw new RangeError('Visible calendar range cannot run backwards')
  }
  return {
    start: new Date(start.epochMilliseconds),
    end: new Date(end.epochMilliseconds),
  }
}

export interface TimedHourBounds {
  startHour: number
  endHour: number
}

export function getRequiredTimedHourBounds(
  events: CalendarEventExternal[],
): TimedHourBounds | undefined {
  let startHour = 24
  let endHour = 0
  let found = false

  for (const event of events) {
    const start = event.start
    const end = event.end
    if (!(start instanceof Temporal.ZonedDateTime) || !(end instanceof Temporal.ZonedDateTime)) continue
    const roundedEnd = end.hour + (end.minute || end.second || end.millisecond || end.microsecond || end.nanosecond ? 1 : 0)
    startHour = Math.min(startHour, start.hour)
    endHour = Math.max(endHour, Math.min(24, roundedEnd))
    found = true
  }

  return found ? { startHour, endHour: Math.max(startHour + 1, endHour) } : undefined
}

export function isTimeGridGestureEligible(target: EventTarget | null): boolean {
  return target instanceof Element && !target.closest('.ss-timegrid-multiday-segment')
}

function laterZonedDateTime(
  first: Temporal.ZonedDateTime,
  second: Temporal.ZonedDateTime,
): Temporal.ZonedDateTime {
  return Temporal.ZonedDateTime.compare(first, second) >= 0 ? first : second
}

function earlierZonedDateTime(
  first: Temporal.ZonedDateTime,
  second: Temporal.ZonedDateTime,
): Temporal.ZonedDateTime {
  return Temporal.ZonedDateTime.compare(first, second) <= 0 ? first : second
}

function opaqueDigest(value: string): string {
  let h1 = 1779033703
  let h2 = 3144134277
  let h3 = 1013904242
  let h4 = 2773480762
  for (let index = 0; index < value.length; index++) {
    const code = value.charCodeAt(index)
    h1 = h2 ^ Math.imul(h1 ^ code, 597399067)
    h2 = h3 ^ Math.imul(h2 ^ code, 2869860233)
    h3 = h4 ^ Math.imul(h3 ^ code, 951274213)
    h4 = h1 ^ Math.imul(h4 ^ code, 2716044179)
  }
  h1 = Math.imul(h3 ^ (h1 >>> 18), 597399067)
  h2 = Math.imul(h4 ^ (h2 >>> 22), 2869860233)
  h3 = Math.imul(h1 ^ (h3 >>> 17), 951274213)
  h4 = Math.imul(h2 ^ (h4 >>> 19), 2716044179)
  return [h1, h2, h3, h4]
    .map((part) => (part >>> 0).toString(16).padStart(8, '0'))
    .join('')
}

interface RenderIdentity {
  id: string
  canonicalKey: string
}

function renderIdentityFor(source: DisplayEvent, segmentDate?: Temporal.PlainDate): RenderIdentity {
  const canonicalKey = JSON.stringify([
    source.isRecurring ? 'recurring' : 'single',
    source.calendarId ?? 'default',
    source.masterId,
    source.id,
    source.instanceDate.getTime(),
    source.endDate.getTime(),
    segmentDate?.toString() ?? null,
  ])
  return { id: `r${opaqueDigest(canonicalKey)}`, canonicalKey }
}

/** Build Schedule-X-only objects plus a direct map back to source display events. */
export function toScheduleXProjection(
  displayEvents: DisplayEvent[],
  calendarColors: Map<string, string>,
  userTz: string,
  currentView: CalendarGridView,
  visibleDates: VisibleDateRange,
  toScheduleXDateTime: (date: Date, tz: string) => Temporal.ZonedDateTime,
  initialDroppedCount = 0,
): ScheduleXProjection {
  const events: CalendarEventExternal[] = []
  const sourceByRenderId = new Map<string, DisplayEvent>()
  const canonicalByRenderId = new Map<string, string>()
  let droppedCount = initialDroppedCount

  const addProjectedEvent = (
    event: CalendarEventExternal,
    source: DisplayEvent,
    identity: RenderIdentity,
  ) => {
    if (canonicalByRenderId.has(identity.id)) {
      droppedCount += 1
      return
    }
    event.id = identity.id
    events.push(event)
    sourceByRenderId.set(identity.id, source)
    canonicalByRenderId.set(identity.id, identity.canonicalKey)
  }

  for (const original of displayEvents) {
    // Floating events are drawn at their wall clock in the display zone; edits map back through
    // the original, which keeps the stored value.
    const source = original.floating && !original.allDay
      ? {
        ...original,
        startDate: floatingToDisplay(original.startDate, userTz),
        endDate: floatingToDisplay(original.endDate, userTz),
      }
      : original
    try {
      const sourceStartMs = source.startDate.getTime()
      const sourceEndMs = source.endDate.getTime()
      if (!Number.isFinite(sourceStartMs) || !Number.isFinite(sourceEndMs) || sourceEndMs < sourceStartMs) {
        droppedCount += 1
        continue
      }
      // Zero length: all-day ends clamp to their start day; timed ones get a short display end.
      const displayEnd = sourceEndMs === sourceStartMs && !source.allDay
        ? zeroLengthDisplayEnd(source.startDate, userTz)
        : source.endDate
      const sourceStart = toScheduleXDateTime(source.startDate, userTz)
      const sourceEnd = toScheduleXDateTime(displayEnd, userTz)
      const isCrossDateTimed =
        currentView === 'week'
        && !source.allDay
        && !sourceStart.toPlainDate().equals(sourceEnd.toPlainDate())

      if (!isCrossDateTimed) {
        const event = toScheduleXEvents(
          [displayEnd === source.endDate ? source : { ...source, endDate: displayEnd }],
          calendarColors,
          userTz,
          currentView,
          toScheduleXDateTime,
        )[0]
        if (!event) {
          droppedCount += 1
          continue
        }
        addProjectedEvent(event, original, renderIdentityFor(original))
        continue
      }

      let date = visibleDates.start
      while (Temporal.PlainDate.compare(date, visibleDates.end) <= 0) {
        const dayStart = startOfDay(date, userTz)
        const nextDayStart = startOfDay(date.add({ days: 1 }), userTz)
        if (
          dayStart.toPlainDate().equals(date)
          && Temporal.ZonedDateTime.compare(nextDayStart, dayStart) > 0
        ) {
          const segmentStart = laterZonedDateTime(sourceStart, dayStart)
          const segmentEndExclusive = earlierZonedDateTime(sourceEnd, nextDayStart)
          if (Temporal.ZonedDateTime.compare(segmentEndExclusive, segmentStart) > 0) {
            // Schedule-X ends its week and day ranges at 23:59:00 on the last visible day and drops
            // timed events that end later, so a segment reaching midnight ends at 23:59. A later
            // end would hide the segment whenever its day is the last visible column.
            const reachesMidnight = Temporal.ZonedDateTime.compare(segmentEndExclusive, nextDayStart) === 0
            const scheduleEnd = reachesMidnight ? nextDayStart.subtract({ minutes: 1 }) : segmentEndExclusive
            // A start in the last minute needs a visible minute before that cutoff.
            const scheduleStart = Temporal.ZonedDateTime.compare(segmentStart, scheduleEnd) >= 0
              ? scheduleEnd.subtract({ minutes: 1 })
              : segmentStart
            const base = toScheduleXEvents(
              [source],
              calendarColors,
              userTz,
              'week',
              toScheduleXDateTime,
            )[0]!
            const event: CalendarEventExternal = {
              ...base,
              start: scheduleStart,
              end: scheduleEnd,
              _options: {
                ...base._options,
                additionalClasses: [
                  ...(base._options?.additionalClasses ?? []),
                  'ss-timegrid-multiday-segment',
                ],
                disableDND: true,
                disableResize: true,
              },
              _ssTimedSegment: true,
            }
            addProjectedEvent(event, original, renderIdentityFor(original, date))
          }
        }
        date = date.add({ days: 1 })
      }
    } catch {
      droppedCount += 1
    }
  }

  return { events, sourceByRenderId, droppedCount }
}
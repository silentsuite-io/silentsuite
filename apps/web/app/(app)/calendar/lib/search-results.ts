import { formatDate, formatLocale } from '@/app/lib/date'
import { localDate, type PublicHoliday } from '@/app/lib/public-holidays'
import { foldForSearch } from '@/app/lib/note-search-fold'
import { isRepeating, type CalendarEvent } from '@silentsuite/core'
import { expandEventsForRange, floatingFromDisplay, floatingToDisplay } from './calendar-grid-events'

const DAY_MS = 86_400_000

export interface SearchResult {
  event: CalendarEvent
  /** Start of the occurrence the result shows and opens. */
  startDate: Date
  /** The series occurrence to open; undefined for a one-off event. */
  instanceDate?: Date
}

function earliest<T extends { startDate: Date }>(items: T[]): T | undefined {
  return items.reduce<T | undefined>((min, item) => (!min || item.startDate < min.startDate ? item : min), undefined)
}

function latest<T extends { startDate: Date }>(items: T[]): T | undefined {
  return items.reduce<T | undefined>((max, item) => (!max || item.startDate > max.startDate ? item : max), undefined)
}

/**
 * The occurrence a search result shows for a repeating event: the first one from the start of
 * today, else the most recent one. Undefined when the series has no occurrence left to show.
 */
function searchOccurrence(event: CalendarEvent, now: Date) {
  const today = new Date(now)
  today.setHours(0, 0, 0, 0)
  // A year covers any series that repeats at least yearly; a longer look only runs when needed.
  for (const days of [366, 366 * 100]) {
    const next = earliest(expandEventsForRange([event], { start: today, end: new Date(today.getTime() + days * DAY_MS) }))
    if (next) return next
  }
  if (event.startDate >= today) return undefined
  return latest(expandEventsForRange([event], { start: event.startDate, end: new Date(today.getTime() - 1) }))
}

/** Search results in date order, each repeating event at its next (or latest) occurrence. */
export function toSearchResults(events: CalendarEvent[], now: Date = new Date(), displayZone?: string): SearchResult[] {
  return events
    .map((event): SearchResult => {
      const occurrence = isRepeating(event) ? searchOccurrence(event, now) : undefined
      const shown = occurrence ?? event
      const startDate = displayZone && shown.floating && !shown.allDay
        ? floatingToDisplay(shown.startDate, displayZone)
        : shown.startDate
      return { event, startDate, ...(occurrence && { instanceDate: occurrence.instanceDate }) }
    })
    .sort((a, b) => a.startDate.getTime() - b.startDate.getTime())
}

export function formatSearchResultDate(
  date: Date,
  dateFormat: import('@silentsuite/core').DateFormat,
  timeFormat: string,
  timeZone: string,
  allDay: boolean,
  locale: string,
): string {
  const dateLabel = formatDate(allDay ? date : floatingFromDisplay(date, timeZone), dateFormat, { dateStyle: 'medium' }, formatLocale(locale))
  if (allDay) return dateLabel

  const timeLabel = date.toLocaleTimeString(locale, {
    hour: 'numeric',
    minute: '2-digit',
    hour12: timeFormat !== '24h',
    timeZone,
  })
  return `${dateLabel}, ${timeLabel}`
}

export function matchingHolidays(holidayRows: PublicHoliday[], query: string) {
  if (!query || !holidayRows.length) return []
  const today = localDate(new Date())
  const byName = new Map<string, string>()
  for (const holiday of holidayRows) {
    if (holiday.date < today || byName.has(holiday.name)) continue
    if (foldForSearch(holiday.name).includes(query)) byName.set(holiday.name, holiday.date)
  }
  return [...byName.entries()]
    .map(([name, date]) => ({ name, date }))
    .sort((a, b) => a.date.localeCompare(b.date))
    .slice(0, 5)
}

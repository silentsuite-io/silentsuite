'use client'

import { useMemo } from 'react'
import { Clock, MapPin, Repeat2 } from 'lucide-react'
import { useLocale, useTranslations } from 'next-intl'
import { CalendarEmptyState } from '@/app/components/empty-state'
import { LabelChips } from '@/app/components/LabelEditor'
import { resolveTimeZone, type CalendarEvent, type DateRange } from '@silentsuite/core'
import type { CalendarList } from '@/app/stores/use-calendar-list-store'
import { usePreferencesStore } from '@/app/stores/use-preferences-store'
import { useAuthStore } from '@/app/stores/use-auth-store'
import { useUserTimezone } from '@/app/hooks/use-user-timezone'
import { shortTimezoneLabel } from '@/app/lib/tz'
import { formatLocale } from '@/app/lib/date'
import { dateToPlainDate } from '../lib/all-day'
import { expandEventsForRange, expandGridEventsForRange, floatingFromDisplay, floatingToDisplay, visibleDateRangeToInstantRange, type DisplayEvent } from '../lib/calendar-grid-events'
import { holidayGridEvents, isPublicHolidayCalendar, PUBLIC_HOLIDAY_CALENDAR_ID } from '@/app/lib/public-holidays'
import { usePublicHolidays } from '@/app/lib/use-public-holidays'

interface AgendaViewProps {
  events: CalendarEvent[]
  currentDate: Date
  calendars?: CalendarList[]
  /** A number gives the length of a named agenda in calendar days. */
  mode?: 'day' | 'upcoming' | number
  /** Named agendas list chosen calendars only, so the holiday layer stays out of them. */
  showHolidays?: boolean
  onEventClick?: (eventId: string, instanceDate?: Date) => void
}

function formatTime(date: Date, tz: string, hour12: boolean, locale: string): string {
  return date.toLocaleTimeString(locale, {
    hour: 'numeric',
    minute: '2-digit',
    hour12,
    timeZone: tz,
  })
}

function isSameDay(a: Date, b: Date): boolean {
  return (
    a.getFullYear() === b.getFullYear() &&
    a.getMonth() === b.getMonth() &&
    a.getDate() === b.getDate()
  )
}

function formatAgendaDate(
  date: Date,
  currentDate: Date,
  tz: string,
  allDay: boolean,
  locale: string,
  labels: { today: string; tomorrow: string },
): string {
  const eventDay = allDay ? date : floatingFromDisplay(date, tz)
  // The agenda range already uses currentDate as a local calendar date, including after navigation.
  if (isSameDay(eventDay, currentDate)) return labels.today

  const tomorrow = new Date(currentDate)
  tomorrow.setDate(currentDate.getDate() + 1)
  if (isSameDay(eventDay, tomorrow)) return labels.tomorrow

  return date.toLocaleDateString(formatLocale(locale), {
    weekday: 'short',
    month: 'short',
    day: 'numeric',
    // An all-day date is the browser's own local midnight, so read it in local time.
    timeZone: allDay ? undefined : tz,
  })
}

function compareEvents(a: DisplayEvent, b: DisplayEvent): number {
  if (!isSameDay(a.startDate, b.startDate)) return a.startDate.getTime() - b.startDate.getTime()
  if (a.allDay && !b.allDay) return -1
  if (!a.allDay && b.allDay) return 1
  return a.startDate.getTime() - b.startDate.getTime()
}

function getAgendaRange(currentDate: Date, mode: 'day' | 'upcoming'): DateRange {
  const start = new Date(currentDate.getFullYear(), currentDate.getMonth(), currentDate.getDate())
  const end = new Date(start)
  if (mode === 'upcoming') {
    // Wide enough to catch normal weekly/monthly recurrences while keeping expansion bounded.
    end.setDate(start.getDate() + 180)
  }
  end.setHours(23, 59, 59, 999)
  return { start, end }
}

function collectionFallback(calendarId: string, personal: string): string {
  return calendarId === 'default' ? personal : calendarId
}

export function AgendaView({ events, currentDate, calendars = [], mode = 'day', showHolidays = true, onEventClick }: AgendaViewProps) {
  const t = useTranslations('CalendarViewsAgenda')
  const navigation = useTranslations('Navigation')
  const customText = useTranslations('CustomCalendarViews')
  const locale = useLocale()
  const timeFormat = usePreferencesStore((s) => s.timeFormat)
  const holidayRows = usePublicHolidays()
  const canWrite = useAuthStore((s) => s.canWrite())
  const userTz = useUserTimezone()
  const use12h = timeFormat !== '24h'
  const calendarMeta = useMemo(() => {
    const map = new Map<string, { name: string; color: string }>()
    for (const calendar of calendars) {
      map.set(calendar.id, { name: calendar.name, color: calendar.color })
    }
    if (!map.has('default')) map.set('default', { name: t('personal'), color: '#10b981' })
    map.set(PUBLIC_HOLIDAY_CALENDAR_ID, { name: navigation('publicHolidays'), color: '#64748b' })
    return map
  }, [calendars, t, navigation])

  const agendaEvents = useMemo(() => {
    if (typeof mode === 'number') {
      const start = dateToPlainDate(currentDate)
      const dates = { start, end: start.add({ days: mode - 1 }) }
      // All-day dates are local calendar dates. Timed events use midnight in the display zone.
      const timed = expandGridEventsForRange(events.filter(event => !event.allDay),
        visibleDateRangeToInstantRange(dates, userTz), userTz).events
      const localStart = new Date(start.year, start.month - 1, start.day)
      const localEnd = new Date(start.year, start.month - 1, start.day + mode)
      const holidays = showHolidays
        ? holidayGridEvents(holidayRows, start.year, dates.end.year)
        : []
      const allDay = expandGridEventsForRange([...events.filter(event => event.allDay), ...holidays],
        { start: localStart, end: localEnd }).events
      // Sort all-day dates at midnight in the same zone as the timed rows' labels.
      const sortTime = (event: DisplayEvent) => event.allDay
        ? dateToPlainDate(event.startDate).toZonedDateTime(userTz).epochMilliseconds
        : event.startDate.getTime()
      return [...timed, ...allDay].map(event => event.floating
        ? { ...event, startDate: floatingToDisplay(event.startDate, userTz), endDate: floatingToDisplay(event.endDate, userTz) }
        : event).sort((a, b) => sortTime(a) - sortTime(b) || Number(b.allDay) - Number(a.allDay))
    }
    const range = getAgendaRange(currentDate, mode)
    // A floating event keeps its wall clock as browser-local fields, and the range's browser-local
    // day is the display-zone day it names, so it is expanded and compared before the projection
    // (as the grid converts its range for floating events). Projecting first would move a 00:15
    // event out of its own day when the display and browser zones differ.
    const holidays = showHolidays
      ? holidayGridEvents(holidayRows, range.start.getFullYear(), range.end.getFullYear())
      : []
    const expanded = expandEventsForRange([...events, ...holidays], range)
      .filter((event) => {
        const endComparison = event.allDay ? event.endDate > range.start : event.endDate >= range.start
        return endComparison && event.startDate <= range.end
      })
      // A floating event shows its stored wall clock in the display zone.
      .map((event) => event.floating
        ? { ...event, startDate: floatingToDisplay(event.startDate, userTz), endDate: floatingToDisplay(event.endDate, userTz) }
        : event)
      .sort(compareEvents)
    if (mode !== 'upcoming') return expanded
    // Holidays sit beside the next events, never instead of them: the six
    // shown user events stay six, and holidays up to the last one's day
    // join the list. With no user events, the next holidays show alone.
    const userEvents = expanded.filter((event) => !isPublicHolidayCalendar(event.calendarId)).slice(0, 6)
    // An appointment in progress may have started before the first visible day.
    const lastStart = userEvents.at(-1)?.startDate ?? range.end
    const horizon = lastStart < range.start ? range.start : lastStart
    const shownHolidays = expanded
      .filter((event) => isPublicHolidayCalendar(event.calendarId) && event.startDate <= horizon)
      .slice(0, userEvents.length ? undefined : 6)
    return [...userEvents, ...shownHolidays].sort(compareEvents)
  }, [events, currentDate, mode, userTz, holidayRows, showHolidays])

  // A holiday before an appointment must not push it out of the five phone slots.
  const sixthAppointment = mode === 'upcoming'
    ? agendaEvents.filter(event => !isPublicHolidayCalendar(event.calendarId))[5]
    : undefined

  if (agendaEvents.length === 0) {
    if (typeof mode === 'number') return <p className="p-4 text-center text-sm text-[rgb(var(--muted))]">{customText('empty')}</p>
    return <CalendarEmptyState canWrite={canWrite} />
  }

  return (
    <div className={`flex flex-col gap-2 px-4 py-3 ${canWrite ? 'max-md:pb-20' : ''}`}>
      {mode === 'upcoming' && (
        <p className="px-1 text-xs font-medium text-[rgb(var(--muted))]">
          {t('nextEvents')}
        </p>
      )}
      {agendaEvents.map((event) => {
        const calendarId = event.calendarId ?? 'default'
        const collection = calendarMeta.get(calendarId) ?? { name: collectionFallback(calendarId, t('personal')), color: '#10b981' }
        const eventTz = event.timezone ? resolveTimeZone(event.timezone) : undefined
        // A public holiday is read-only information, not an action: it
        // renders as plain content so keyboard and screen reader users are
        // not offered a button that does nothing.
        if (isPublicHolidayCalendar(calendarId)) {
          return (
            <p key={event.id} className="holiday-agenda-line flex min-w-0 items-center gap-2 rounded-md bg-[rgb(var(--surface))] px-2 py-1.5 text-xs text-[rgb(var(--muted))]">
              <span aria-hidden="true" className="h-1.5 w-1.5 shrink-0 rounded-full bg-[#64748b]" />
              <span className="sr-only">{navigation('publicHolidays')}</span>
              <span className="min-w-0 truncate" title={event.title}>{event.title}</span>
              {mode !== 'day' && <span className="ml-auto shrink-0">
                {formatAgendaDate(event.startDate, currentDate, userTz, true, locale, { today: t('today'), tomorrow: t('tomorrow') })}
              </span>}
            </p>
          )
        }
        const rowClassName = `w-full min-h-[48px] text-left rounded-xl border border-[rgb(var(--border))] bg-[rgb(var(--surface))] p-3.5 ${
          event === sixthAppointment ? 'max-[389px]:hidden' : ''
        }`
        const rowContent = (
          <>
            <div className="flex items-start gap-3">
              <div
                className="mt-0.5 h-2.5 w-2.5 shrink-0 rounded-full"
                style={{ backgroundColor: collection.color }}
                aria-hidden="true"
              />
              <div className="flex-1 min-w-0">
                <div className="flex items-start justify-between gap-2">
                  <p className="text-sm font-medium text-[rgb(var(--foreground))] break-words">
                    {event.title}
                  </p>
                  {typeof mode === 'number' && (
                    <span className="shrink-0 text-xs font-medium tabular-nums text-[rgb(var(--muted))]">
                      {event.startDate.toLocaleDateString(formatLocale(locale), {
                        weekday: 'short', month: 'short', day: 'numeric', timeZone: event.allDay ? undefined : userTz,
                      })}
                    </span>
                  )}
                  {mode === 'upcoming' && (
                    <span className="shrink-0 text-xs font-medium tabular-nums text-[rgb(var(--muted))]">
                      {formatAgendaDate(event.startDate, currentDate, userTz, event.allDay, locale, { today: t('today'), tomorrow: t('tomorrow') })}
                    </span>
                  )}
                </div>
                <div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-[rgb(var(--muted))]">
                  <span className="inline-flex min-w-0 items-center gap-1 rounded-full bg-[rgb(var(--background))] px-2 py-0.5 font-medium">
                    <span
                      className="h-1.5 w-1.5 shrink-0 rounded-full"
                      style={{ backgroundColor: collection.color }}
                      aria-hidden="true"
                    />
                    <span className="truncate">{collection.name}</span>
                  </span>
                  {event.isRecurring && (
                    <span className="inline-flex items-center gap-1">
                      <Repeat2 className="h-3 w-3" />
                      {t('repeats')}
                    </span>
                  )}
                </div>
                {!event.allDay && (
                  <div className="mt-1 flex items-center gap-1 text-xs text-[rgb(var(--muted))]">
                    <Clock className="h-3 w-3" />
                    <span>
                      {formatTime(event.startDate, userTz, use12h, locale)} – {formatTime(event.endDate, userTz, use12h, locale)}
                    </span>
                    {eventTz && eventTz !== userTz && (
                      // The row shows display-zone times; the badge gives the event's own time
                      // so its zone label matches what it labels (as EventDialog names both zones).
                      <span className="ml-1 rounded bg-[rgb(var(--surface-muted))] px-1 py-0.5 text-[10px] font-medium text-[rgb(var(--muted))]">
                        {formatTime(event.startDate, eventTz, use12h, locale)} – {formatTime(event.endDate, eventTz, use12h, locale)}{' '}
                        {shortTimezoneLabel(eventTz, event.startDate)}
                      </span>
                    )}
                    {event.timezone && !eventTz && (
                      <span className="ml-1 rounded bg-[rgb(var(--surface-muted))] px-1 py-0.5 text-[10px] font-medium text-[rgb(var(--muted))]">
                        {event.timezone}
                      </span>
                    )}
                  </div>
                )}
                {event.allDay && (
                  <span className="mt-1 inline-block text-xs text-[rgb(var(--muted))]">{t('allDay')}</span>
                )}
                {event.location && (
                  <div className="mt-1 flex items-center gap-1 text-xs text-[rgb(var(--muted))]">
                    <MapPin className="h-3 w-3" />
                    <span className="truncate">{event.location}</span>
                  </div>
                )}
                {event.description && (
                  <p className="mt-1 text-xs text-[rgb(var(--muted))] line-clamp-2">
                    {event.description}
                  </p>
                )}
                <LabelChips labels={event.categories} className="mt-1.5" />
              </div>
            </div>
          </>
        )
        return (
          <button
            key={event.id}
            type="button"
            onClick={() => onEventClick?.(event.masterId, event.instanceDate)}
            className={`${rowClassName} transition-colors motion-reduce:transition-none hover:border-[rgb(var(--primary))] focus:outline-none focus-visible:ring-2 focus-visible:ring-[rgb(var(--focus-ring))]`}
          >
            {rowContent}
          </button>
        )
      })}
    </div>
  )
}

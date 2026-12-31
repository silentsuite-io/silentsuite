'use client'

import { PageToast } from '@/app/components/Toast'
import { useEffect, useInsertionEffect, useLayoutEffect, useMemo, useState, useCallback, useRef } from 'react'
import { useNextCalendarApp, ScheduleXCalendar } from '@schedule-x/react'
import {
  createViewWeek,
  createViewMonthGrid,
  type CalendarEventExternal,
} from '@schedule-x/calendar'
import { createEventsServicePlugin } from '@schedule-x/events-service'
import { createCurrentTimePlugin } from '@schedule-x/current-time'
import { useTheme } from 'next-themes'
import { useLocale, useTranslations } from 'next-intl'
import { useCalendarStore, type CalendarView } from '@/app/stores/use-calendar-store'
import { isConnectedId } from '@/app/lib/connected-calendar-id'
import { useConnectedCalendars } from '@/app/stores/connected-calendars'
import { useHostedEvents } from '@/app/stores/hosted-events'
import { useShownCalendars } from '@/app/lib/birthday-calendar/shown'
import { isManagedBirthdayCalendar } from '@/app/lib/birthday-calendar/session'
import { useAuthStore } from '@/app/stores/use-auth-store'
import { usePreferencesStore } from '@/app/stores/use-preferences-store'
import { useTimeFormat } from '@/app/hooks/use-time-format'
import type { CalendarEvent, DateRange, FirstDayOfWeek, TimeFormat } from '@silentsuite/core'
import { isInvitedEvent } from '@silentsuite/core'
import { useUserTimezone } from '@/app/hooks/use-user-timezone'
import { instantFromWallClock } from '@/app/lib/tz'
import { bindMonthScroll } from '../lib/month-scroll'
import { addMonths, startOfWeek, endOfWeek } from '@/app/lib/date'
import { haptic } from '@/app/lib/haptics'
import { holidayGridEvents, isPublicHolidayCalendar, PUBLIC_HOLIDAY_CALENDAR_ID } from '@/app/lib/public-holidays'
import { usePublicHolidays } from '@/app/lib/use-public-holidays'
import {
  expandGridEventsForRange,
  floatingFromDisplay,
  getRequiredTimedHourBounds,
  isTimeGridGestureEligible,
  toScheduleXProjection,
  visibleDateRangeToInstantRange,
  ZERO_LENGTH_DISPLAY_MS,
  type DisplayEvent,
  type VisibleDateRange,
} from '../lib/calendar-grid-events'
import {
  syncCompactMoreEventsLabel,
  getMonthDensity,
  getMonthEventsPerDay,
  getMonthWeekCount,
  getScheduleXWeekLayout,
  toScheduleXDayBoundariesExternal,
  toScheduleXDayBoundariesInternal,
} from '../lib/calendar-day-boundaries'

import '@schedule-x/theme-default/dist/index.css'

// Temporal polyfill — patches globalThis.Temporal and registers types
import 'temporal-polyfill/global'

type CalendarGridDisplayView = CalendarView | 'threeDay' | 'sevenDay'

const VIEW_MAP: Record<CalendarGridDisplayView, string> = {
  threeDay: 'week',
  sevenDay: 'week',
  week: 'week',
  month: 'month-grid',
}

/**
 * Schedule-X locale. Schedule-X takes its weekday names, month-grid wording and event chip times
 * from the locale. With the 12-hour preference every language uses en-US, as before translation:
 * Schedule-X 4.3.1 has no hour-cycle option for chip times and rejects `-u-hc-` locale tags
 * (it accepts only `xx-YY`), and custom chip components leak in @schedule-x/react 4.1.0, which
 * never unmounts them. With 24-hour time the app language is used (English: en-GB).
 * dayHeaderRenderers keeps the weekday names in the app language.
 */
export function scheduleXLocaleFor(appLocale: string, timeFormat: TimeFormat): string {
  if (timeFormat !== '24h') return 'en-US'
  if (appLocale === 'de') return 'de-DE'
  if (appLocale === 'it') return 'it-IT'
  if (appLocale === 'ru') return 'ru-RU'
  return 'en-GB'
}

/**
 * Weekday headers in the app language, also when scheduleXLocaleFor had to pick en-US. These are
 * plain DOM renderers, so they avoid the leak of React chip components described above. The choice
 * must not depend on the time format: Schedule-X cannot add or remove a renderer once month cells
 * are mounted, and then shows weekday names twice or not at all.
 */
export function dayHeaderRenderers(appLocale: string) {
  if (appLocale === 'en') return undefined
  const weekday = new Intl.DateTimeFormat(appLocale, { weekday: 'short', timeZone: 'UTC' })
  const line = (className: string, text: string) => {
    const element = document.createElement('div')
    element.className = className
    element.textContent = text
    return element
  }
  return {
    weekGridDate: (wrapper: HTMLElement, { date }: { date: string }) => {
      const day = new Date(`${date}T00:00:00Z`)
      wrapper.style.display = 'contents'
      wrapper.replaceChildren(
        line('sx__week-grid__day-name', weekday.format(day)),
        line('sx__week-grid__date-number', String(day.getUTCDate())),
      )
    },
    monthGridDayName: (wrapper: HTMLElement, { day }: { day: number }) => {
      wrapper.style.display = 'contents'
      // 4 January 2026 is a Sunday (day 0).
      wrapper.replaceChildren(line('sx__month-grid-day__header-day-name', weekday.format(Date.UTC(2026, 0, 4 + day))))
    },
  }
}

function toScheduleXWeekday(date: Date): number {
  const day = date.getDay()
  return day === 0 ? 7 : day
}

function toPlainDate(date: Date): Temporal.PlainDate {
  return Temporal.PlainDate.from({
    year: date.getFullYear(),
    month: date.getMonth() + 1,
    day: date.getDate(),
  })
}

/** Convert a JS Date to a Temporal.ZonedDateTime in the given timezone.
 * Schedule-X v4 requires a real ZonedDateTime — it calls .withTimeZone() on the
 * stored value to convert into the calendar's configured timezone, so the input
 * zone here is effectively a label; what matters is the underlying instant.
 */
function toScheduleXDateTime(date: Date, tz: string): Temporal.ZonedDateTime {
  return Temporal.Instant.fromEpochMilliseconds(date.getTime()).toZonedDateTimeISO(tz)
}

/** Get the visible date range for the current view, honoring the first-day preference */
function getViewRange(currentDate: Date, view: CalendarGridDisplayView, firstDay: FirstDayOfWeek): DateRange {
  const d = new Date(currentDate)
  switch (view) {
    case 'threeDay':
    case 'sevenDay': {
      const start = new Date(d.getFullYear(), d.getMonth(), d.getDate())
      const end = new Date(start)
      end.setDate(start.getDate() + (view === 'threeDay' ? 2 : 6))
      end.setHours(23, 59, 59, 999)
      return { start, end }
    }
    case 'week': {
      const start = startOfWeek(d, firstDay)
      const end = new Date(start)
      end.setDate(start.getDate() + 6)
      end.setHours(23, 59, 59, 999)
      return { start, end }
    }
    case 'month': {
      const monthStart = new Date(d.getFullYear(), d.getMonth(), 1)
      const monthEnd = new Date(d.getFullYear(), d.getMonth() + 1, 0, 23, 59, 59, 999)
      // Extend to cover partial weeks at start/end of month
      const start = startOfWeek(monthStart, firstDay)
      const end = endOfWeek(monthEnd, firstDay)
      return { start, end }
    }
  }
}

function getVisibleDateRange(
  currentDate: Date,
  view: CalendarGridDisplayView,
  firstDay: FirstDayOfWeek,
): VisibleDateRange {
  const d = new Date(currentDate)
  if (view === 'threeDay' || view === 'sevenDay') {
    const start = toPlainDate(d)
    return { start, end: start.add({ days: view === 'threeDay' ? 2 : 6 }) }
  }
  if (view === 'week') {
    const start = toPlainDate(startOfWeek(d, firstDay))
    return { start, end: start.add({ days: 6 }) }
  }
  const monthStart = new Date(d.getFullYear(), d.getMonth(), 1)
  const monthEnd = new Date(d.getFullYear(), d.getMonth() + 1, 0)
  return {
    start: toPlainDate(startOfWeek(monthStart, firstDay)),
    end: toPlainDate(endOfWeek(monthEnd, firstDay)),
  }
}

/** Convert a Temporal.ZonedDateTime to a JS Date */
function zonedToDate(zdt: Temporal.ZonedDateTime): Date {
  return new Date(zdt.epochMilliseconds)
}

/** Convert a Temporal.PlainDate to a JS Date (midnight local) */
function plainDateToDate(pd: Temporal.PlainDate): Date {
  return new Date(pd.year, pd.month - 1, pd.day)
}

/** Snap a Date to the nearest 30-minute boundary of the wall clock in `timeZone` (the grid's zone,
 * which can sit on a :15 or :45 offset from the browser). */
function snapTo30Min(date: Date, timeZone: string): Date {
  const zoned = toScheduleXDateTime(date, timeZone)
    .with({ second: 0, millisecond: 0, microsecond: 0, nanosecond: 0 })
    .round({ smallestUnit: 'minute', roundingIncrement: 30, roundingMode: 'halfExpand' })
  return zonedToDate(zoned)
}

const DEFAULT_DAY_START_HOUR = 7
const DEFAULT_DAY_END_HOUR = 23

/** The event behind a grid item carries an invitation managed here. */
function isInvitedMaster(masterId: string): boolean {
  const master = useCalendarStore.getState().events.find((e) => e.id === masterId)
  return !!master && isInvitedEvent(master)
}

/** The event's start as the grid shows it: its wall clock in the grid's zone, in browser-local fields. */
function shownStartOf(event: DisplayEvent, timeZone: string): Date {
  return event.floating ? event.startDate : floatingFromDisplay(event.startDate, timeZone)
}

export interface SlotClickEvent {
  startDate: Date
  endDate: Date
  allDay: boolean
  position: { x: number; y: number }
}

export interface EventClickInfo {
  eventId: string
  /** The master event ID (for recurring instances) */
  masterEventId: string
  /** The instance date for this occurrence */
  instanceDate: Date
  position: { x: number; y: number }
  /** The times it was dragged or resized to. */
  dropped?: { startDate?: Date; endDate: Date }
}

interface CalendarGridProps {
  events: CalendarEvent[]
  displayView?: CalendarGridDisplayView
  onOpenWeek?: () => void
  onSlotClick?: (event: SlotClickEvent) => void
  onEventClick?: (info: EventClickInfo) => void
  /** Drag data type accepted from outside the grid (week view only), e.g. a task from the planning panel. */
  externalDragType?: string
  /** Called with the start of the 30-minute slot an external item was dropped on. */
  onExternalDrop?: (start: Date, dataTransfer: DataTransfer) => void
  /** Length the dropped item will have, for the drop preview. Defaults to one 30-minute slot. */
  externalDropMinutes?: number
}

export function CalendarGrid({ events, displayView, onOpenWeek, onSlotClick, onEventClick, externalDragType, onExternalDrop, externalDropMinutes = 30 }: CalendarGridProps) {
  const { resolvedTheme } = useTheme()
  const t = useTranslations('CalendarViewsGrid')
  const navigation = useTranslations('Navigation')
  const locale = useLocale()
  const canWrite = useAuthStore((s) => s.canWrite())
  const currentView = useCalendarStore((s) => s.currentView)
  const effectiveView = displayView ?? currentView
  const currentDate = useCalendarStore((s) => s.currentDate)
  const setSelectedEvent = useCalendarStore((s) => s.setSelectedEvent)
  const setCurrentView = useCalendarStore((s) => s.setCurrentView)
  const setCurrentDate = useCalendarStore((s) => s.setCurrentDate)
  const updateEvent = useCalendarStore((s) => s.updateEvent)

  const timeFormat = useTimeFormat()
  const use12h = timeFormat !== '24h'
  const userTz = useUserTimezone()
  const firstDayOfWeek = usePreferencesStore((s) => s.firstDayOfWeek)
  const holidayRows = usePublicHolidays()
  const dayStartHour = usePreferencesStore((s) => s.dayStartHour ?? DEFAULT_DAY_START_HOUR)
  const dayEndHour = usePreferencesStore((s) => s.dayEndHour ?? DEFAULT_DAY_END_HOUR)
  // Schedule-X WeekDay enum: MONDAY = 1 … SUNDAY = 7 (not 0-indexed).
  const sxFirstDayOfWeek = firstDayOfWeek === 'sunday' ? 7 : 1
  const currentDateTs = currentDate instanceof Date ? currentDate.getTime() : new Date(currentDate).getTime()
  const currentDateForSx = useMemo(
    () => (currentDate instanceof Date ? currentDate : new Date(currentDate)),
    [currentDateTs],
  )
  const effectiveSxFirstDayOfWeek = effectiveView === 'threeDay' || effectiveView === 'sevenDay'
    ? toScheduleXWeekday(currentDateForSx)
    : sxFirstDayOfWeek
  const effectiveWeekDays = effectiveView === 'threeDay' ? 3 : 7

  const rootRef = useRef<HTMLDivElement>(null)
  const monthTurn = useRef<-1 | 1 | null>(null)
  useEffect(() => {
    if (effectiveView !== 'month' || !rootRef.current) return
    return bindMonthScroll(rootRef.current, direction => {
      monthTurn.current = direction
      setCurrentDate(addMonths(useCalendarStore.getState().currentDate, direction))
    })
  }, [effectiveView, setCurrentDate])

  const [calendarPaneHeight, setCalendarPaneHeight] = useState(0)
  const [rootFontScale, setRootFontScale] = useState(1)
  const lastClickPos = useRef<{ x: number; y: number }>({ x: 0, y: 0 })

  // Ref to prevent feedback loops between store↔Schedule-X sync
  const isSyncingToSxRef = useRef(false)

  const calendars = useShownCalendars()
  const connectedCalendars = useConnectedCalendars(s => s.calendars)
  const hostedCalendars = useHostedEvents(s => s.calendars)
  const calendarColors = useMemo(() => {
    const map = new Map<string, string>()
    for (const cal of [...calendars, ...connectedCalendars, ...hostedCalendars]) map.set(cal.id, cal.color)
    map.set(PUBLIC_HOLIDAY_CALENDAR_ID, '#64748b')
    return map
  }, [calendars, connectedCalendars, hostedCalendars])

  const [eventsPlugin] = useState(() => createEventsServicePlugin())
  // Draws the "now" line in today's column, in the calendar's configured timezone.
  const [currentTimePlugin] = useState(() => createCurrentTimePlugin())
  // Schedule-X 4.3.1 does not tell plugins when we push a new timezone or day
  // boundaries through the config signals, so redraw the line ourselves.
  const refreshCurrentTimeLine = useCallback(() => {
    if (!currentTimePlugin.$app) return
    try {
      currentTimePlugin.onTimezoneChange()
    } catch {
      // The line is decorative; never let it break the grid.
    }
  }, [currentTimePlugin])

  // Keep the browser-local range only for existing pointer-coordinate math.
  const viewRange = useMemo(() => getViewRange(currentDate, effectiveView, firstDayOfWeek), [currentDate, effectiveView, firstDayOfWeek])
  const visibleDates = useMemo(
    () => getVisibleDateRange(currentDateForSx, effectiveView, firstDayOfWeek),
    [currentDateForSx, effectiveView, firstDayOfWeek],
  )
  const instantViewRange = useMemo(
    () => visibleDateRangeToInstantRange(visibleDates, userTz),
    [visibleDates, userTz],
  )
  const expansion = useMemo(
    () => expandGridEventsForRange(events, instantViewRange, userTz),
    [events, instantViewRange, userTz],
  )
  const displayEvents = useMemo(() => {
    if (!holidayRows.length) return expansion.events
    // Holidays follow the printed date. Across the date line, display-zone
    // instants can exclude an entire browser-local day at either edge.
    const holidays = holidayGridEvents(holidayRows, visibleDates.start.year, visibleDates.end.year)
    const range = {
      start: plainDateToDate(visibleDates.start),
      end: plainDateToDate(visibleDates.end.add({ days: 1 })),
    }
    return [...expansion.events, ...expandGridEventsForRange(holidays, range).events]
  }, [expansion.events, holidayRows, visibleDates])
  const projectionView = effectiveView === 'month' ? 'month' : 'week'
  const projection = useMemo(
    () => toScheduleXProjection(
      displayEvents,
      calendarColors,
      userTz,
      projectionView,
      visibleDates,
      toScheduleXDateTime,
      expansion.droppedCount,
    ),
    [displayEvents, calendarColors, userTz, projectionView, visibleDates, expansion.droppedCount],
  )
  const displayEventMapRef = useRef(projection.sourceByRenderId)
  displayEventMapRef.current = projection.sourceByRenderId
  const sxEvents = projection.events
  const requiredTimedBounds = useMemo(
    () => projectionView === 'week' ? getRequiredTimedHourBounds(sxEvents) : undefined,
    [projectionView, sxEvents],
  )
  const weekLayout = useMemo(
    () => getScheduleXWeekLayout(dayStartHour, dayEndHour, calendarPaneHeight, requiredTimedBounds),
    [dayStartHour, dayEndHour, calendarPaneHeight, requiredTimedBounds],
  )
  const displayDayStartHour = weekLayout.startHour
  const displayDayEndHour = weekLayout.endHour

  // Inject calendar color styles via useInsertionEffect (avoids dangerouslySetInnerHTML)
  useInsertionEffect(() => {
    const styleId = 'sx-calendar-colors'
    let style = document.getElementById(styleId) as HTMLStyleElement | null
    if (!style) {
      style = document.createElement('style')
      style.id = styleId
      document.head.appendChild(style)
    }
    style.textContent = Array.from(calendarColors.entries())
      .map(([id, color]) => {
        const cls = `sx-cal-color-${id.replace(/[^a-zA-Z0-9_-]/g, '_')}`
        const safeColor = /^#[0-9a-fA-F]{3,8}$/.test(color) ? color : '#10b981'
        // Calm tinted chip surface with a solid left accent bar keeps each calendar's color
        // identity while ensuring high-contrast foreground text across light, dark, and accent themes.
        return `.${cls} { background-color: color-mix(in srgb, ${safeColor} 14%, rgb(var(--surface))) !important; box-shadow: inset 3px 0 0 ${safeColor} !important; color: rgb(var(--foreground)) !important; }
.${cls} * { color: rgb(var(--foreground)) !important; }
.dark .${cls} { background-color: color-mix(in srgb, ${safeColor} 20%, rgb(var(--surface))) !important; box-shadow: inset 3px 0 0 ${safeColor} !important; color: rgb(var(--foreground)) !important; }
.dark .${cls} * { color: rgb(var(--foreground)) !important; }`
      })
      .join('\n')
    // Keep the shared style node in place across multiple CalendarGrid instances
    // (desktop hidden grid + mobile 3-day grid can be mounted together).
  }, [calendarColors])

  const selectedDate = useMemo(() => toPlainDate(currentDate), [currentDate])

  // Drag-to-move state
  const isDragMovingRef = useRef(false)
  const dragMoveStartRef = useRef<{
    eventId: string
    masterId: string
    originalStart: Date
    originalEnd: Date
    duration: number
    shownStart: Date
    /** The hour in the grid at which the event was grabbed. */
    grabHour: number
    startY: number
    startX: number
    startTime: number // Date.now() for hold detection
  } | null>(null)
  const [dragMovePreview, setDragMovePreview] = useState<{
    left: number
    top: number
    width: number
    height: number
    title: string
    timeLabel: string
    newStart: Date
    newEnd: Date
  } | null>(null)

  // Drag-to-select state
  const isDraggingRef = useRef(false)
  const dragStartRef = useRef<{
    x: number
    y: number
    time: number
    date: Date | null
    /** The pressed column's day (browser-local Y/M/D, as buildDateFromHour expects). */
    day: Date
    dayColRect: DOMRect | null
  } | null>(null)
  const selectionRef = useRef<HTMLDivElement>(null)
  const [dragSelection, setDragSelection] = useState<{
    left: number
    top: number
    width: number
    height: number
    startTime: Date | null
    endTime: Date | null
  } | null>(null)
  const dragEndTimeRef = useRef<Date | null>(null)

  // Phase 2A: Auto-scroll animation ref
  const scrollAnimRef = useRef<number | null>(null)

  // Phase 2B: Undo toast state
  const [undoToast, setUndoToast] = useState<{
    eventId: string
    originalStart: Date
    originalEnd: Date
  } | null>(null)
  const undoTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  // Phase 2C: Touch long-press timer
  const longPressTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  // Where the finger went down, so movement before the hold completes can cancel it (a scroll).
  const touchStartPointRef = useRef<{ x: number; y: number } | null>(null)

  // Phase 3: Drag-to-resize state
  const isDragResizingRef = useRef(false)
  const dragResizeStartRef = useRef<{
    eventId: string
    masterId: string
    originalStart: Date
    originalEnd: Date
    shownStart: Date
    startY: number
  } | null>(null)
  const [dragResizePreview, setDragResizePreview] = useState<{
    left: number
    top: number
    width: number
    height: number
    timeLabel: string
    newEnd: Date
  } | null>(null)

  // Schedule-X keeps the callbacks it was created with, so a slot click reads the latest handler
  // through a ref (the planning view changes what a click does while the grid stays mounted).
  const onSlotClickRef = useRef(onSlotClick)
  onSlotClickRef.current = onSlotClick
  const userTzRef = useRef(userTz)
  userTzRef.current = userTz

  const handleClickDateTime = useCallback(
    (dateTime: Temporal.ZonedDateTime, e?: UIEvent) => {
      // If we just finished a drag (select or move), skip the click handler
      if (isDraggingRef.current || isDragMovingRef.current) return

      const raw = zonedToDate(dateTime)
      const start = snapTo30Min(raw, userTzRef.current)
      const end = new Date(start)
      end.setHours(end.getHours() + 1) // 1 hour default

      const mouseEvent = e as MouseEvent | undefined
      const position = mouseEvent
        ? { x: mouseEvent.clientX, y: mouseEvent.clientY }
        : { x: window.innerWidth / 2, y: window.innerHeight / 3 }

      onSlotClickRef.current?.({ startDate: start, endDate: end, allDay: false, position })
    },
    [],
  )

  const handleClickDate = useCallback(
    (date: Temporal.PlainDate, _e?: UIEvent) => {
      // A phone month opens its own week without changing the desktop view.
      const jsDate = plainDateToDate(date)
      setCurrentDate(jsDate)
      if (onOpenWeek) onOpenWeek()
      else setCurrentView('week')
    },
    [setCurrentDate, setCurrentView, onOpenWeek],
  )

  // Create views once and never re-create
  const viewsRef = useRef<[ReturnType<typeof createViewWeek>, ...Array<ReturnType<typeof createViewWeek>>]>([createViewWeek(), createViewMonthGrid()])
  const views = viewsRef.current

  // Capture initial view so useNextCalendarApp config doesn't change on view switch
  const initialViewRef = useRef(VIEW_MAP[effectiveView])
  const initialDateRef = useRef(selectedDate)
  const scheduleXLocale = scheduleXLocaleFor(locale, timeFormat)
  const initialLocaleRef = useRef(scheduleXLocale)
  const initialUse12hRef = useRef(use12h)
  // Capture initial timezone for Schedule-X config (changes are pushed via signal below)
  const initialTimezoneRef = useRef(userTz)
  // Capture initial first-day-of-week for Schedule-X config (changes pushed via signal below)
  const initialFirstDayRef = useRef(effectiveSxFirstDayOfWeek)
  const initialDayBoundariesRef = useRef(toScheduleXDayBoundariesExternal(displayDayStartHour, displayDayEndHour))
  const initialWeekGridHeightRef = useRef(weekLayout.gridHeight)

  // Memoize the event click handler
  const handleEventClick = useCallback(
    (event: CalendarEventExternal) => {
      const sxId = String(event.id)
      const de = displayEventMapRef.current.get(sxId)
      if (de && isPublicHolidayCalendar(de.calendarId)) return
      if (de) {
        setSelectedEvent(de.masterId)
        onEventClick?.({
          eventId: de.id,
          masterEventId: de.masterId,
          instanceDate: de.instanceDate,
          position: { ...lastClickPos.current },
        })
      }
    },
    [setSelectedEvent, onEventClick],
  )

  /** A dragged or resized date of a series opens in the editor with its new times, which asks what they apply to. */
  const openOccurrence = useCallback(
    (eventId: string, masterId: string, dropped: EventClickInfo['dropped']) => {
      setSelectedEvent(masterId)
      const de = displayEvents.find((event) => event.id === eventId)
      if (de) onEventClick?.({ eventId, masterEventId: masterId, instanceDate: de.instanceDate, position: { ...lastClickPos.current }, dropped })
    },
    [displayEvents, setSelectedEvent, onEventClick],
  )

  // Month density follows the height each week row gets: six-week months
  // in a short pane show fewer chips instead of clipping. The phone month
  // grid keeps up to four like the current app; its rows grow and scroll.
  const monthWeekCount = getMonthWeekCount(currentDateForSx, sxFirstDayOfWeek)
  const monthEventsPerDay =
    displayView === 'month'
      ? 4
      : getMonthEventsPerDay(calendarPaneHeight, monthWeekCount, 4, rootFontScale)
  const monthDensity = getMonthDensity(calendarPaneHeight, monthWeekCount, rootFontScale)

  const calendar = useNextCalendarApp({
    views,
    events: [],
    selectedDate: initialDateRef.current,
    defaultView: initialViewRef.current,
    isDark: resolvedTheme === 'dark',
    locale: initialLocaleRef.current,
    // Derived from the firstDayOfWeek preference; live changes pushed via signal below.
    firstDayOfWeek: initialFirstDayRef.current,
    dayBoundaries: initialDayBoundariesRef.current,
    timezone: initialTimezoneRef.current,
    weekOptions: {
      gridHeight: initialWeekGridHeightRef.current,
      eventWidth: 95,
      // Concurrent (overlapping) events — e.g. from different collections — must
      // render in side-by-side columns instead of stacking on top of each other.
      // Schedule-X defaults eventOverlap to true, which paints each event at full
      // eventWidth and lets them visually hide one another. Setting it to false
      // makes Schedule-X divide the day column among concurrent events so both
      // are visible. See issue #330.
      eventOverlap: false,
      nDays: effectiveWeekDays,
      // Schedule-X's default axis format plus the 12/24-hour preference (changes pushed below).
      timeAxisFormatOptions: { hour: 'numeric', hour12: initialUse12hRef.current },
    },
    // Chips per day follow the week-row height; live changes are pushed
    // via signal below.
    monthGridOptions: { nEventsPerDay: monthEventsPerDay },
    plugins: [eventsPlugin, currentTimePlugin],
    callbacks: {
      onEventClick: handleEventClick,
      onClickDateTime: handleClickDateTime,
      onClickDate: handleClickDate,
      // Schedule-X only handles the count itself when a Day view is registered.
      onClickPlusEvents: handleClickDate,
    },
  })

  useLayoutEffect(() => {
    if (!calendar) return
    try {
      const localeSignal = (calendar as any).$app?.config?.locale
      if (localeSignal && localeSignal.value !== scheduleXLocale) {
        localeSignal.value = scheduleXLocale
      }
      const renderers = dayHeaderRenderers(locale)
      // Schedule-X reads these when it renders, which is after this layout effect.
      for (const name of ['weekGridDate', 'monthGridDayName'] as const) {
        (calendar as any)._setCustomComponentFn(name, renderers?.[name])
      }
    } catch {
      // Schedule-X private configuration is guarded for the pinned integration.
    }
  }, [calendar, locale, scheduleXLocale])

  // Push timezone changes to the Schedule-X config signal so the grid re-renders
  // when the user updates their preference in Settings without a full page reload.
  useEffect(() => {
    if (!calendar) return
    try {
      const app = (calendar as any).$app
      const tzSignal = app?.config?.timezone
      if (tzSignal && tzSignal.value !== userTz) {
        tzSignal.value = userTz
        refreshCurrentTimeLine()
      }
    } catch {
      // Schedule-X internals may not be ready
    }
  }, [calendar, userTz, refreshCurrentTimeLine])

  // Push first-day-of-week changes to the Schedule-X config signal. Week/month
  // use the user's preference; mobile 3-day mode anchors the first rendered
  // column to currentDate so Schedule-X's nDays=3 range matches getViewRange().
  useEffect(() => {
    if (!calendar) return
    try {
      const app = (calendar as any).$app
      const fdowSignal = app?.config?.firstDayOfWeek
      if (fdowSignal && fdowSignal.value !== effectiveSxFirstDayOfWeek) {
        fdowSignal.value = effectiveSxFirstDayOfWeek
      }
    } catch {
      // Schedule-X internals may not be ready
    }
  }, [calendar, effectiveSxFirstDayOfWeek])

  useLayoutEffect(() => {
    const root = rootRef.current
    if (!root) return

    const measure = () => {
      const viewContainer = root.querySelector('.sx__view-container') as HTMLElement | null
      const nextHeight = Math.round((viewContainer ?? root).clientHeight)
      if (nextHeight > 0) {
        // Exact heights: an 8px dead band could leave the chip count one
        // step too high while a sidebar animates or the pane crosses a
        // density threshold, which is exactly where chips spill.
        setCalendarPaneHeight((current) => (current !== nextHeight ? nextHeight : current))
      }
      const rootFontSize = Number.parseFloat(getComputedStyle(document.documentElement).fontSize)
      if (rootFontSize > 0) {
        const nextScale = rootFontSize / 16
        setRootFontScale((current) => (Math.abs(current - nextScale) > 0.01 ? nextScale : current))
      }
    }

    measure()
    const raf = requestAnimationFrame(measure)
    const observer = new ResizeObserver(measure)
    observer.observe(root)
    const viewContainer = root.querySelector('.sx__view-container') as HTMLElement | null
    if (viewContainer) observer.observe(viewContainer)

    return () => {
      cancelAnimationFrame(raf)
      observer.disconnect()
    }
  }, [calendar])

  // Push effective week options through Schedule-X. The grid height adapts to
  // the rendered pane instead of forcing oversized rows or exposing a blank band.
  useEffect(() => {
    if (!calendar) return
    try {
      const app = (calendar as any).$app
      const weekOptionsSignal = app?.config?.weekOptions
      const gridHeight = weekLayout.gridHeight
      if (
        weekOptionsSignal?.value &&
        (weekOptionsSignal.value.nDays !== effectiveWeekDays ||
          weekOptionsSignal.value.gridHeight !== gridHeight ||
          weekOptionsSignal.value.timeAxisFormatOptions?.hour12 !== use12h)
      ) {
        weekOptionsSignal.value = {
          ...weekOptionsSignal.value,
          nDays: effectiveWeekDays,
          gridHeight,
          timeAxisFormatOptions: { hour: 'numeric', hour12: use12h },
        }
      }
    } catch {
      // Schedule-X internals may not be ready
    }
  }, [calendar, effectiveWeekDays, weekLayout.gridHeight, use12h])

  // Push the month chips-per-day count through Schedule-X as the pane height
  // or the month's week count changes, so six-week months fit short panes
  // without scrolling and taller rows keep four chips.
  useEffect(() => {
    if (!calendar) return
    try {
      const monthGridOptionsSignal = (calendar as any).$app?.config?.monthGridOptions
      const nEventsPerDay = monthEventsPerDay
      if (monthGridOptionsSignal?.value && monthGridOptionsSignal.value.nEventsPerDay !== nEventsPerDay) {
        monthGridOptionsSignal.value = { ...monthGridOptionsSignal.value, nEventsPerDay }
      }
    } catch {
      // Schedule-X internals may not be ready
    }
  }, [calendar, monthEventsPerDay])

  // Push adaptive day boundaries into Schedule-X and our drag/select math.
  useEffect(() => {
    if (!calendar) return
    try {
      const app = (calendar as any).$app
      const boundariesSignal = app?.config?.dayBoundaries
      const next = toScheduleXDayBoundariesInternal(displayDayStartHour, displayDayEndHour)
      if (boundariesSignal) {
        boundariesSignal.value = next
        refreshCurrentTimeLine()
      }
    } catch {
      // Schedule-X internals may not be ready
    }
  }, [calendar, displayDayStartHour, displayDayEndHour, refreshCurrentTimeLine])

  // Sync view AND date changes from store → Schedule-X via internal API.
  // CalendarApp has NO public navigation methods. We access the private $app
  // singleton which exposes calendarState.setView(viewName, date) and
  // calendarState.setRange(date). Both operate on Preact signals internally.
  //
  // Use currentDateTs as dependency to ensure React detects Date changes
  // (Date objects compared by reference would miss updates).
  useEffect(() => {
    if (!calendar) return
    const sxViewName = VIEW_MAP[effectiveView]
    try {
      const app = (calendar as any).$app
      if (!app?.calendarState) return
      isSyncingToSxRef.current = true
      const date = currentDate instanceof Date ? currentDate : new Date(currentDate)
      const pd = toPlainDate(date)
      app.calendarState.setView(sxViewName, pd)
      // Move the visible range to the target date (setView only changes view type)
      app.calendarState.setRange(pd)
      // Sync the date picker highlight if present
      if (app.datePickerState?.selectedDate) {
        app.datePickerState.selectedDate.value = pd
      }
    } catch (e) {
      console.debug('[CalendarGrid] setView/setRange failed:', e)
    }
    // Clear sync flag after SX signals settle (next animation frame)
    const raf = requestAnimationFrame(() => {
      isSyncingToSxRef.current = false
      // Only now does scrollHeight reflect the incoming month's week count.
      const direction = monthTurn.current
      monthTurn.current = null
      if (!direction || effectiveView !== 'month') return
      const pane = rootRef.current?.querySelector<HTMLElement>('.sx__view-container')
      if (!pane) return
      pane.scrollTop = direction > 0 ? 0 : pane.scrollHeight
      if (!window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
        pane.animate?.([{ transform: `translateY(${direction * 24}px)` }, { transform: 'none' }], 180)
      }
    })
    return () => {
      cancelAnimationFrame(raf)
      isSyncingToSxRef.current = false
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [calendar, effectiveView, currentDateTs])

  // Reverse sync: Schedule-X → store.
  // Schedule-X maintains its own internal date state via Preact signals.
  // If it drifts (e.g. from internal interactions), we detect the mismatch
  // by polling $app.calendarState.range and update the Zustand store.
  useEffect(() => {
    if (!calendar) return

    let lastSeenStart = ''

    const checkSxRange = () => {
      // Don't read back while we're pushing a change TO Schedule-X
      if (isSyncingToSxRef.current) return

      try {
        const app = (calendar as any).$app
        if (!app?.calendarState) return

        // $app.calendarState.range is a Preact signal — read via .value
        const rangeSignal = app.calendarState.range
        const range = rangeSignal?.value ?? rangeSignal
        if (!range?.start) return

        const startStr = typeof range.start === 'string' ? range.start : String(range.start)
        if (startStr === lastSeenStart) return // No change in SX
        lastSeenStart = startStr

        // Parse the SX range start (YYYY-MM-DD)
        const parts = startStr.split('-').map(Number)
        if (parts.length < 3 || parts.some(isNaN)) return
        const [y, m, d] = parts
        const sxRangeStart = new Date(y!, m! - 1, d!)

        // Compare with the store's expected range for the current view
        const storeState = useCalendarStore.getState()
        const currentFirstDay = usePreferencesStore.getState().firstDayOfWeek
        const storeRange = getViewRange(storeState.currentDate, effectiveView, currentFirstDay)

        // Allow 1-day tolerance (month views may extend into adjacent months)
        const startDiff = Math.abs(sxRangeStart.getTime() - storeRange.start.getTime())
        if (startDiff < 86400000) return // Close enough — no drift

        // SX is showing a different range — update store to match.
        // Pick a representative date from the SX range for currentDate:
        // Mobile multi-day views → range start; week view → Wednesday; month view → middle.
        let newDate: Date
        if (effectiveView === 'threeDay' || effectiveView === 'sevenDay') {
          newDate = new Date(sxRangeStart)
        } else if (effectiveView === 'week') {
          newDate = new Date(sxRangeStart)
          newDate.setDate(newDate.getDate() + 3) // mid-week avoids boundary issues
        } else {
          const endStr = typeof range.end === 'string' ? range.end : String(range.end)
          const endParts = endStr.split('-').map(Number)
          if (endParts.length >= 3 && !endParts.some(isNaN)) {
            const sxRangeEnd = new Date(endParts[0]!, endParts[1]! - 1, endParts[2]!)
            newDate = new Date((sxRangeStart.getTime() + sxRangeEnd.getTime()) / 2)
          } else {
            newDate = new Date(sxRangeStart)
            newDate.setDate(newDate.getDate() + 15)
          }
        }

        // Push to store — set flag to avoid re-triggering store→SX effect
        isSyncingToSxRef.current = true
        setCurrentDate(newDate)
        requestAnimationFrame(() => {
          isSyncingToSxRef.current = false
        })
      } catch {
        // Silently ignore — SX internals may not be ready yet
      }
    }

    const interval = setInterval(checkSxRange, 1000)
    return () => clearInterval(interval)
  }, [calendar, setCurrentDate, effectiveView])

  // Sync events to schedule-x when they change
  useEffect(() => {
    if (!eventsPlugin) return
    try {
      eventsPlugin.set(sxEvents)
    } catch {
      // events service may not be ready yet
    }
  }, [sxEvents, eventsPlugin])

  // #331: Reveal the full title on short/clipped calendar events and mark event
  // chips by rendered height so CSS can hide low-priority metadata before it
  // gets half-clipped. Schedule-X lays out timed events with inline heights, so
  // this must be measured after render rather than inferred from duration.
  useEffect(() => {
    const root = rootRef.current
    if (!root) return

    const selector = '.sx__time-grid-event, .sx__month-grid-event, .sx__day-grid-event, .sx__date-grid-event.sx-cal-color-public-holidays'
    let raf = 0
    let resizeObserver: ResizeObserver | null = null

    const applyAll = () => {
      // Keep the month count short enough to fit beside the date.
      root.querySelectorAll('.sx__month-grid-day__events-more').forEach((el) => {
        syncCompactMoreEventsLabel(el)
      })

      root.querySelectorAll(selector).forEach((el) => {
        const text = (el.textContent || '').replace(/\s+/g, ' ').trim()
        // A holiday chip differs from a user event by color alone, which a
        // screen reader cannot see. Name the layer in its label and title.
        const source = displayEventMapRef.current.get((el as HTMLElement).dataset.eventId ?? '')
        const isHoliday = Boolean(source && isPublicHolidayCalendar(source.calendarId))
        const label = isHoliday && text ? `${text}, ${navigation('publicHolidays')}` : text
        if (label && el.getAttribute('title') !== label) {
          el.setAttribute('title', label)
        }
        // Only holiday chips get their aria-label touched, and the layer
        // name is appended to whatever Schedule-X already announced, never
        // replacing its date and time.
        if (isHoliday && text) {
          const existing = el.getAttribute('aria-label')
          const suffix = navigation('publicHolidays')
          if (!existing) {
            el.setAttribute('aria-label', label)
          } else if (!existing.includes(suffix)) {
            el.setAttribute('aria-label', `${existing}, ${suffix}`)
          }
        }

        if (el.classList.contains('sx__time-grid-event')) {
          const timedEvent = el as HTMLElement
          resizeObserver?.observe(timedEvent)
          const height = timedEvent.getBoundingClientRect().height
          const size = height < 34 ? 'tiny' : height < 58 ? 'small' : height < 92 ? 'medium' : 'large'
          if (timedEvent.dataset.ssEventSize !== size) {
            timedEvent.dataset.ssEventSize = size
          }
        }
      })
    }

    const schedule = () => {
      if (raf) return
      raf = requestAnimationFrame(() => {
        raf = 0
        applyAll()
      })
    }

    resizeObserver = new ResizeObserver(schedule)
    applyAll()
    const observer = new MutationObserver(schedule)
    observer.observe(root, { childList: true, subtree: true, characterData: true, attributes: true, attributeFilter: ['aria-label'] })
    return () => {
      if (raf) cancelAnimationFrame(raf)
      resizeObserver.disconnect()
      observer.disconnect()
    }
  }, [sxEvents, effectiveView, navigation])

  /** Find the time grid scrollable container and calculate time from Y */
  const getTimeFromY = useCallback(
    (clientY: number, gridEl: HTMLElement): number => {
      const rect = gridEl.getBoundingClientRect()
      const relativeY = clientY - rect.top + gridEl.scrollTop
      const totalHours = displayDayEndHour - displayDayStartHour
      const pixelsPerHour = gridEl.scrollHeight / totalHours
      return displayDayStartHour + relativeY / pixelsPerHour
    },
    [displayDayStartHour, displayDayEndHour],
  )

  /** Find which day column the X coordinate is within */
  const getDayColumnInfo = useCallback(
    (
      clientX: number,
      wrapperEl: HTMLElement,
    ): { date: Date; rect: DOMRect } | null => {
      const dayCols = wrapperEl.querySelectorAll('.sx__time-grid-day')
      for (let i = 0; i < dayCols.length; i++) {
        const col = dayCols[i] as HTMLElement
        const colRect = col.getBoundingClientRect()
        if (clientX >= colRect.left && clientX <= colRect.right) {
          // Determine the date for this column using viewRange start + index
          const colDate = new Date(viewRange.start)
          colDate.setDate(colDate.getDate() + i)
          return { date: colDate, rect: colRect }
        }
      }
      return null
    },
    [viewRange],
  )

  /** Build a Date from a day + fractional hour, interpreting the wall-clock in userTz.
   * `day` carries the user's clicked day as browser-local Y/M/D (constructed from
   * viewRange.start). We treat those Y/M/D as the wall-clock day in userTz so the
   * resulting instant aligns with the rendered grid regardless of browser TZ. */
  const buildDateFromHour = useCallback(
    (day: Date, hour: number): Date => {
      const h = Math.floor(hour)
      const m = Math.round((hour - h) * 60)
      return instantFromWallClock(
        day.getFullYear(),
        day.getMonth() + 1,
        day.getDate(),
        h,
        m,
        userTz,
      )
    },
    [userTz],
  )

  /** The start hour of the dragged event with the pointer at `clientY`: moved as far as the pointer, in half hours. */
  const getMovedStartHour = useCallback(
    (clientY: number, gridEl: HTMLElement, { shownStart, grabHour, duration }: NonNullable<typeof dragMoveStartRef.current>): number => {
      const moved = Math.round((getTimeFromY(clientY, gridEl) - grabHour) * 2) / 2
      const maxStartHour = displayDayEndHour - duration / (60 * 60 * 1000)
      return Math.max(displayDayStartHour, Math.min(shownStart.getHours() + shownStart.getMinutes() / 60 + moved, maxStartHour))
    },
    [getTimeFromY, displayDayStartHour, displayDayEndHour],
  )

  /** Shared helper: compute drag-move preview from cursor coordinates */
  const updateDragMovePosition = useCallback(
    (clientX: number, clientY: number, wrapper: HTMLElement, gridEl: HTMLElement) => {
      const dayInfo = getDayColumnInfo(clientX, wrapper)
      if (!dayInfo || !dragMoveStartRef.current) return

      const clampedHour = getMovedStartHour(clientY, gridEl, dragMoveStartRef.current)
      const clampedStart = buildDateFromHour(dayInfo.date, clampedHour)
      const clampedEnd = new Date(clampedStart.getTime() + dragMoveStartRef.current.duration)

      const totalHours = displayDayEndHour - displayDayStartHour
      const pixelsPerHour = gridEl.scrollHeight / totalHours
      const gridRect = gridEl.getBoundingClientRect()
      const wrapperRect = wrapper.getBoundingClientRect()

      const topY =
        (clampedHour - displayDayStartHour) * pixelsPerHour -
        gridEl.scrollTop +
        gridRect.top -
        wrapperRect.top
      // A zero-length event keeps its zero length; its preview is as tall as its drawn chip.
      const heightPx = ((dragMoveStartRef.current.duration || ZERO_LENGTH_DISPLAY_MS) / (60 * 60 * 1000)) * pixelsPerHour

      const timeLabel = `${clampedStart.toLocaleTimeString(locale, {
        hour: 'numeric',
        minute: '2-digit',
        hour12: use12h,
        timeZone: userTz,
      })} \u2013 ${clampedEnd.toLocaleTimeString(locale, {
        hour: 'numeric',
        minute: '2-digit',
        hour12: use12h,
        timeZone: userTz,
      })}`

      const de = displayEvents.find((event) => event.id === dragMoveStartRef.current?.eventId)

      setDragMovePreview({
        left: dayInfo.rect.left - wrapperRect.left,
        top: topY,
        width: dayInfo.rect.width,
        height: heightPx,
        title: de?.title || '',
        timeLabel,
        newStart: clampedStart,
        newEnd: clampedEnd,
      })
    },
    [getDayColumnInfo, getMovedStartHour, buildDateFromHour, use12h, locale, userTz, displayDayStartHour, displayDayEndHour, displayEvents],
  )

  /** Shared helper: complete drag-move drop */
  const completeDragMove = useCallback(
    (clientX: number, clientY: number, wrapper: HTMLElement) => {
      const wasMoving = isDragMovingRef.current
      const moveStart = dragMoveStartRef.current
      dragMoveStartRef.current = null
      isDragMovingRef.current = false
      setDragMovePreview(null)
      document.body.classList.remove('is-drag-moving')

      // Cancel auto-scroll
      if (scrollAnimRef.current) {
        cancelAnimationFrame(scrollAnimRef.current)
        scrollAnimRef.current = null
      }

      if (!canWrite || !wasMoving || !moveStart) return

      const gridEl = wrapper.querySelector(
        '.sx__week-grid, .sx__day-grid-wrapper, .sx__time-grid',
      ) as HTMLElement | null
      if (!gridEl) return

      const dayInfo = getDayColumnInfo(clientX, wrapper)
      if (!dayInfo) return

      const clampedHour = getMovedStartHour(clientY, gridEl, moveStart)
      const droppedStart = buildDateFromHour(dayInfo.date, clampedHour)
      // A floating event keeps the wall clock it was dropped at, as the grid shows it.
      const floating = displayEvents.find((event) => event.id === moveStart.eventId)?.floating
      const newStart = floating ? floatingFromDisplay(droppedStart, userTz) : droppedStart
      const newEnd = new Date(newStart.getTime() + moveStart.duration)

      if (newStart.getTime() !== moveStart.originalStart.getTime()) {
        if (moveStart.eventId.includes('__')) {
          openOccurrence(moveStart.eventId, moveStart.masterId, { startDate: newStart, endDate: newEnd })
        } else {
          void updateEvent(moveStart.masterId, { startDate: newStart, endDate: newEnd })
          // Phase 2B: Show undo toast
          if (undoTimerRef.current) clearTimeout(undoTimerRef.current)
          setUndoToast({
            eventId: moveStart.masterId,
            originalStart: moveStart.originalStart,
            originalEnd: moveStart.originalEnd,
          })
          undoTimerRef.current = setTimeout(() => setUndoToast(null), 5000)
        }
      }

      // Suppress the Schedule-X click handler
      isDragMovingRef.current = true
      setTimeout(() => {
        isDragMovingRef.current = false
      }, 100)
    },
    [canWrite, getDayColumnInfo, getMovedStartHour, buildDateFromHour, openOccurrence, updateEvent, displayEvents, userTz],
  )

  // Track mouse position for event click anchoring + drag-to-select start
  const handleMouseDown = useCallback(
    (e: React.MouseEvent) => {
      lastClickPos.current = { x: e.clientX, y: e.clientY }

      // Only enable drag in day/week views
      if (effectiveView === 'month') return

      const target = e.target as HTMLElement
      if (!isTimeGridGestureEligible(target)) return
      const wrapper = e.currentTarget as HTMLElement
      const gridEl = wrapper.querySelector(
        '.sx__week-grid, .sx__day-grid-wrapper, .sx__time-grid',
      ) as HTMLElement | null

      // Clicking on an event element → check resize vs move
      if (target.closest('.sx__time-grid-event')) {
        if (!gridEl) return

        // Only allow drag-to-move/resize when canWrite
        if (!canWrite) return

        const eventEl = target.closest('.sx__time-grid-event') as HTMLElement
        const eventRect = eventEl.getBoundingClientRect()
        const isNearBottom = e.clientY > eventRect.bottom - 6

        const event = displayEventMapRef.current.get(eventEl.dataset.eventId ?? '')
        if (!event) return
        // A generated birthday is read-only: no move or resize gesture starts. An invited event
        // changes only in its editor, which offers to tell the guests.
        if (isManagedBirthdayCalendar(event.calendarId) || isPublicHolidayCalendar(event.calendarId) || isConnectedId(event.calendarId) || isInvitedMaster(event.masterId)) return

        if (isNearBottom) {
          // Phase 3: Start potential resize
          dragResizeStartRef.current = {
            eventId: event.id,
            masterId: event.masterId,
            originalStart: event.startDate,
            originalEnd: event.endDate,
            shownStart: shownStartOf(event, userTz),
            startY: e.clientY,
          }
          isDragResizingRef.current = false
          e.preventDefault()
          return
        }

        // Start potential drag-to-move
        dragMoveStartRef.current = {
          eventId: event.id,
          masterId: event.masterId,
          originalStart: event.startDate,
          originalEnd: event.endDate,
          duration: event.endDate.getTime() - event.startDate.getTime(),
          shownStart: shownStartOf(event, userTz),
          grabHour: getTimeFromY(e.clientY, gridEl),
          startY: e.clientY,
          startX: e.clientX,
          startTime: Date.now(),
        }
        isDragMovingRef.current = false
        e.preventDefault() // Prevent text selection
        return
      }

      if (!gridEl) return

      // Only allow drag-to-select when canWrite
      if (!canWrite) return

      const dayInfo = getDayColumnInfo(e.clientX, wrapper)
      if (!dayInfo) return

      const hour = getTimeFromY(e.clientY, gridEl)
      const startDate = buildDateFromHour(dayInfo.date, hour)

      dragStartRef.current = {
        x: e.clientX,
        y: e.clientY,
        time: Date.now(),
        date: startDate,
        day: dayInfo.date,
        dayColRect: dayInfo.rect,
      }
      isDraggingRef.current = false
      dragEndTimeRef.current = null
    },
    [canWrite, effectiveView, getDayColumnInfo, getTimeFromY, buildDateFromHour, userTz],
  )

  const handleMouseMove = useCallback(
    (e: React.MouseEvent) => {
      // Phase 3: Resize cursor hint when hovering near bottom edge of events
      if (!dragMoveStartRef.current && !dragStartRef.current && !dragResizeStartRef.current) {
        const target = e.target as HTMLElement
        const eventEl = target.closest('.sx__time-grid-event') as HTMLElement | null
        if (eventEl) {
          if (!canWrite || !isTimeGridGestureEligible(target)) {
            eventEl.style.cursor = 'default'
          } else {
            const rect = eventEl.getBoundingClientRect()
            if (e.clientY > rect.bottom - 6) {
              eventEl.style.cursor = 'ns-resize'
            } else {
              eventEl.style.cursor = 'grab'
            }
          }
        }
      }

      // --- Phase 3: Drag-to-resize logic ---
      if (dragResizeStartRef.current) {
        const dy = Math.abs(e.clientY - dragResizeStartRef.current.startY)

        // Activation threshold: 5px
        if (!isDragResizingRef.current && dy < 5) return

        isDragResizingRef.current = true
        e.preventDefault()
        document.body.classList.add('is-drag-resizing')

        const wrapper = e.currentTarget as HTMLElement
        const gridEl = wrapper.querySelector(
          '.sx__week-grid, .sx__day-grid-wrapper, .sx__time-grid',
        ) as HTMLElement | null
        if (!gridEl) return

        const hour = getTimeFromY(e.clientY, gridEl)
        const snappedHour = Math.round(hour * 2) / 2 // snap to 30min

        // Compute original start hour for minimum enforcement (30 min minimum)
        const origStart = dragResizeStartRef.current.shownStart
        const origStartHour =
          origStart.getHours() + origStart.getMinutes() / 60
        const minEndHour = origStartHour + 0.5 // 30 min minimum
        const clampedEndHour = Math.max(minEndHour, Math.min(snappedHour, displayDayEndHour))

        const newEnd = buildDateFromHour(origStart, clampedEndHour)

        // Compute ghost overlay
        const totalHours = displayDayEndHour - displayDayStartHour
        const pixelsPerHour = gridEl.scrollHeight / totalHours
        const gridRect = gridEl.getBoundingClientRect()
        const wrapperRect = wrapper.getBoundingClientRect()

        // Find the day column for this event
        const dayInfo = getDayColumnInfo(
          // Use original event's column (don't allow horizontal movement during resize)
          wrapper.querySelectorAll('.sx__time-grid-day').length > 0
            ? (() => {
                const dayCols = wrapper.querySelectorAll('.sx__time-grid-day')
                for (let i = 0; i < dayCols.length; i++) {
                  const colDate = new Date(viewRange.start)
                  colDate.setDate(colDate.getDate() + i)
                  if (
                    colDate.getFullYear() === origStart.getFullYear() &&
                    colDate.getMonth() === origStart.getMonth() &&
                    colDate.getDate() === origStart.getDate()
                  ) {
                    return (dayCols[i] as HTMLElement).getBoundingClientRect().left + 1
                  }
                }
                return e.clientX
              })()
            : e.clientX,
          wrapper,
        )
        if (!dayInfo) return

        const topY =
          (origStartHour - displayDayStartHour) * pixelsPerHour -
          gridEl.scrollTop +
          gridRect.top -
          wrapperRect.top
        const heightPx = (clampedEndHour - origStartHour) * pixelsPerHour

        const timeLabel = `${buildDateFromHour(origStart, origStartHour).toLocaleTimeString(locale, {
          hour: 'numeric',
          minute: '2-digit',
          hour12: use12h,
          timeZone: userTz,
        })} \u2013 ${newEnd.toLocaleTimeString(locale, {
          hour: 'numeric',
          minute: '2-digit',
          hour12: use12h,
          timeZone: userTz,
        })}`

        setDragResizePreview({
          left: dayInfo.rect.left - wrapperRect.left,
          top: topY,
          width: dayInfo.rect.width,
          height: heightPx,
          timeLabel,
          newEnd,
        })

        // Phase 2A: Auto-scroll during resize
        const SCROLL_ZONE = 50
        const startAutoScroll = (direction: 'up' | 'down') => {
          const scroll = () => {
            if (!isDragResizingRef.current) return
            gridEl.scrollTop += direction === 'down' ? 4 : -4
            scrollAnimRef.current = requestAnimationFrame(scroll)
          }
          if (scrollAnimRef.current) cancelAnimationFrame(scrollAnimRef.current)
          scrollAnimRef.current = requestAnimationFrame(scroll)
        }

        if (e.clientY < gridRect.top + SCROLL_ZONE) {
          startAutoScroll('up')
        } else if (e.clientY > gridRect.bottom - SCROLL_ZONE) {
          startAutoScroll('down')
        } else if (scrollAnimRef.current) {
          cancelAnimationFrame(scrollAnimRef.current)
          scrollAnimRef.current = null
        }

        return
      }

      // --- Drag-to-move logic ---
      if (dragMoveStartRef.current) {
        const dx = e.clientX - dragMoveStartRef.current.startX
        const dy = e.clientY - dragMoveStartRef.current.startY
        const dist = Math.sqrt(dx * dx + dy * dy)
        const elapsed = Date.now() - dragMoveStartRef.current.startTime

        // Activation: 5px movement OR 300ms hold
        if (!isDragMovingRef.current && dist < 5 && elapsed < 300) return

        isDragMovingRef.current = true
        e.preventDefault()

        // Add body class for cursor
        document.body.classList.add('is-drag-moving')

        const wrapper = e.currentTarget as HTMLElement
        const gridEl = wrapper.querySelector(
          '.sx__week-grid, .sx__day-grid-wrapper, .sx__time-grid',
        ) as HTMLElement | null
        if (!gridEl) return

        // Use shared helper for position computation
        updateDragMovePosition(e.clientX, e.clientY, wrapper, gridEl)

        // Phase 2A: Auto-scroll when near edges
        const SCROLL_ZONE = 50
        const gridRect = gridEl.getBoundingClientRect()

        const startAutoScroll = (direction: 'up' | 'down') => {
          const scroll = () => {
            if (!isDragMovingRef.current) return
            gridEl.scrollTop += direction === 'down' ? 4 : -4
            scrollAnimRef.current = requestAnimationFrame(scroll)
          }
          if (scrollAnimRef.current) cancelAnimationFrame(scrollAnimRef.current)
          scrollAnimRef.current = requestAnimationFrame(scroll)
        }

        if (e.clientY < gridRect.top + SCROLL_ZONE) {
          startAutoScroll('up')
        } else if (e.clientY > gridRect.bottom - SCROLL_ZONE) {
          startAutoScroll('down')
        } else if (scrollAnimRef.current) {
          cancelAnimationFrame(scrollAnimRef.current)
          scrollAnimRef.current = null
        }

        return // Don't fall through to drag-to-select
      }

      if (!dragStartRef.current) return

      const dx = e.clientX - dragStartRef.current.x
      const dy = e.clientY - dragStartRef.current.y
      const dist = Math.sqrt(dx * dx + dy * dy)

      // Need at least 10px of movement to start drag
      if (dist < 10) return

      // Prevent text selection
      e.preventDefault()
      isDraggingRef.current = true

      const wrapper = e.currentTarget as HTMLElement
      const gridEl = wrapper.querySelector(
        '.sx__week-grid, .sx__day-grid-wrapper, .sx__time-grid',
      ) as HTMLElement | null
      if (!gridEl || !dragStartRef.current.date) return

      // Calculate raw hours
      const startHour = getTimeFromY(dragStartRef.current.y, gridEl)
      const endHour = getTimeFromY(e.clientY, gridEl)

      // Snap to 30-min boundaries
      const snapHour = (h: number) => Math.round(h * 2) / 2
      const snappedStart = snapHour(Math.min(startHour, endHour))
      const snappedEnd = snapHour(Math.max(startHour, endHour))

      // Convert snapped hours back to pixel positions
      const totalHours = displayDayEndHour - displayDayStartHour
      const pixelsPerHour = gridEl.scrollHeight / totalHours
      const gridRect = gridEl.getBoundingClientRect()
      const wrapperRect = wrapper.getBoundingClientRect()

      const snappedTopY = (snappedStart - displayDayStartHour) * pixelsPerHour - gridEl.scrollTop + gridRect.top - wrapperRect.top
      const snappedBottomY = (snappedEnd - displayDayStartHour) * pixelsPerHour - gridEl.scrollTop + gridRect.top - wrapperRect.top

      const colRect = dragStartRef.current.dayColRect
      if (!colRect) return

      // Build display times on the pressed column's day, not the browser-local
      // day of the start instant (they differ when the browser and calendar zones do).
      const dayDate = dragStartRef.current.day
      const startTime = buildDateFromHour(dayDate, snappedStart)
      const endTime = buildDateFromHour(dayDate, snappedEnd)
      // Keep the cursor's end, not the later of the two: mouse-up puts start and end
      // in order, so an upward drag keeps both endpoints.
      dragEndTimeRef.current = buildDateFromHour(dayDate, snapHour(endHour))

      setDragSelection({
        left: colRect.left - wrapperRect.left,
        top: snappedTopY,
        width: colRect.width,
        height: Math.max(snappedBottomY - snappedTopY, pixelsPerHour * 0.5),
        startTime,
        endTime,
      })
    },
    [getTimeFromY, buildDateFromHour, getDayColumnInfo, updateDragMovePosition, viewRange, use12h, locale, userTz, displayDayStartHour, displayDayEndHour],
  )

  const handleMouseUp = useCallback(
    (e: React.MouseEvent) => {
      // --- Phase 3: Drag-to-resize completion ---
      if (dragResizeStartRef.current) {
        const wasResizing = isDragResizingRef.current
        const resizeStart = dragResizeStartRef.current
        dragResizeStartRef.current = null
        isDragResizingRef.current = false
        setDragResizePreview(null)
        document.body.classList.remove('is-drag-resizing')

        // Cancel auto-scroll
        if (scrollAnimRef.current) {
          cancelAnimationFrame(scrollAnimRef.current)
          scrollAnimRef.current = null
        }

        if (!wasResizing) return

        const wrapper = e.currentTarget as HTMLElement
        const gridEl = wrapper.querySelector(
          '.sx__week-grid, .sx__day-grid-wrapper, .sx__time-grid',
        ) as HTMLElement | null
        if (!gridEl) return

        const hour = getTimeFromY(e.clientY, gridEl)
        const snappedHour = Math.round(hour * 2) / 2
        const origStart = resizeStart.shownStart
        const origStartHour = origStart.getHours() + origStart.getMinutes() / 60
        const minEndHour = origStartHour + 0.5
        const clampedEndHour = Math.max(minEndHour, Math.min(snappedHour, displayDayEndHour))
        const resizedEnd = buildDateFromHour(origStart, clampedEndHour)
        const floating = displayEvents.find((event) => event.id === resizeStart.eventId)?.floating
        const newEnd = floating ? floatingFromDisplay(resizedEnd, userTz) : resizedEnd

        if (newEnd.getTime() !== resizeStart.originalEnd.getTime()) {
          if (resizeStart.eventId.includes('__')) {
            openOccurrence(resizeStart.eventId, resizeStart.masterId, { endDate: newEnd })
          } else {
            void updateEvent(resizeStart.masterId, { endDate: newEnd })
            // Phase 2B: Show undo toast for resize
            if (undoTimerRef.current) clearTimeout(undoTimerRef.current)
            setUndoToast({
              eventId: resizeStart.masterId,
              originalStart: resizeStart.originalStart,
              originalEnd: resizeStart.originalEnd,
            })
            undoTimerRef.current = setTimeout(() => setUndoToast(null), 5000)
          }
        }

        // Suppress click handler
        isDragResizingRef.current = true
        setTimeout(() => {
          isDragResizingRef.current = false
        }, 100)

        return
      }

      // --- Drag-to-move completion (using shared helper) ---
      if (dragMoveStartRef.current) {
        if (!isDragMovingRef.current) {
          // Was a click, not a drag — let Schedule-X handle the event click
          dragMoveStartRef.current = null
          return
        }

        completeDragMove(e.clientX, e.clientY, e.currentTarget as HTMLElement)
        return
      }

      const dragStart = dragStartRef.current
      dragStartRef.current = null
      setDragSelection(null)

      if (!isDraggingRef.current || !dragStart?.date || !dragEndTimeRef.current) {
        isDraggingRef.current = false
        return
      }

      // Compute snapped start and end
      let start = snapTo30Min(dragStart.date, userTz)
      let end = snapTo30Min(dragEndTimeRef.current, userTz)

      // Ensure start is before end (user may drag upward)
      if (start > end) {
        const tmp = start
        start = end
        end = tmp
      }

      // If start === end, make it 1 hour
      if (start.getTime() === end.getTime()) {
        end = new Date(start)
        end.setHours(end.getHours() + 1)
      }

      const position = { x: e.clientX, y: e.clientY }
      onSlotClick?.({ startDate: start, endDate: end, allDay: false, position })

      // Keep isDraggingRef true briefly to suppress the Schedule-X click handler
      setTimeout(() => {
        isDraggingRef.current = false
      }, 100)
    },
    [onSlotClick, getTimeFromY, buildDateFromHour, openOccurrence, updateEvent, completeDragMove, displayDayEndHour, displayEvents, userTz],
  )

  // The grid owns successful drops. A release elsewhere must discard even a pending
  // press, or the next mouse movement can start a drag with no button held.
  useEffect(() => {
    function cancelGesture() {
      if (!dragMoveStartRef.current && !dragResizeStartRef.current && !dragStartRef.current) return
      dragMoveStartRef.current = null
      dragResizeStartRef.current = null
      dragStartRef.current = null
      dragEndTimeRef.current = null
      isDragMovingRef.current = false
      isDragResizingRef.current = false
      isDraggingRef.current = false
      setDragMovePreview(null)
      setDragResizePreview(null)
      setDragSelection(null)
      document.body.classList.remove('is-drag-moving', 'is-drag-resizing')
      if (scrollAnimRef.current) cancelAnimationFrame(scrollAnimRef.current)
      scrollAnimRef.current = null
    }
    function handleKeyDown(e: KeyboardEvent) {
      if (e.key === 'Escape') cancelGesture()
    }
    function releaseOutside(e: MouseEvent) {
      if (e.button === 0 && !e.composedPath().includes(rootRef.current!)) cancelGesture()
    }
    document.addEventListener('keydown', handleKeyDown)
    window.addEventListener('mouseup', releaseOutside, true)
    window.addEventListener('blur', cancelGesture)
    return () => {
      document.removeEventListener('keydown', handleKeyDown)
      window.removeEventListener('mouseup', releaseOutside, true)
      window.removeEventListener('blur', cancelGesture)
    }
  }, [])

  // Phase 2C: Touch handlers for mobile long-press drag
  const handleTouchStart = useCallback(
    (e: React.TouchEvent) => {
      if (!canWrite || effectiveView === 'month') return
      const touch = e.touches[0]
      const target = touch.target as HTMLElement
      const eventEl = target.closest<HTMLElement>('.sx__time-grid-event')
      if (!eventEl) return
      if (!isTimeGridGestureEligible(target)) return

      const wrapper = e.currentTarget as HTMLElement
      const gridEl = wrapper.querySelector(
        '.sx__week-grid, .sx__day-grid-wrapper, .sx__time-grid',
      ) as HTMLElement | null
      if (!gridEl) return

      const event = displayEventMapRef.current.get(eventEl.dataset.eventId ?? '')
      if (!event) return
      if (isManagedBirthdayCalendar(event.calendarId) || isPublicHolidayCalendar(event.calendarId) || isConnectedId(event.calendarId) || isInvitedMaster(event.masterId)) return

      const startX = touch.clientX
      const startY = touch.clientY
      touchStartPointRef.current = { x: startX, y: startY }

      // Start long-press timer
      if (longPressTimerRef.current) clearTimeout(longPressTimerRef.current)
      longPressTimerRef.current = setTimeout(() => {
        longPressTimerRef.current = null
        // Activate drag
        dragMoveStartRef.current = {
          eventId: event.id,
          masterId: event.masterId,
          originalStart: event.startDate,
          originalEnd: event.endDate,
          duration: event.endDate.getTime() - event.startDate.getTime(),
          shownStart: shownStartOf(event, userTz),
          grabHour: getTimeFromY(startY, gridEl),
          startY,
          startX,
          startTime: 0, // Already past threshold
        }
        isDragMovingRef.current = true
        document.body.classList.add('is-drag-moving')
        haptic('longPress')
      }, 500)
    },
    [canWrite, effectiveView, getTimeFromY, userTz],
  )

  const handleTouchMove = useCallback(
    (e: TouchEvent) => {
      if (longPressTimerRef.current && !isDragMovingRef.current) {
        // Cancel long-press if finger moves before 500ms
        const touch = e.touches[0]
        const origin = touchStartPointRef.current
        const dx = origin ? touch.clientX - origin.x : 0
        const dy = origin ? touch.clientY - origin.y : 0
        if (Math.sqrt(dx * dx + dy * dy) > 10) {
          clearTimeout(longPressTimerRef.current)
          longPressTimerRef.current = null
          touchStartPointRef.current = null
          return
        }
      }

      if (!isDragMovingRef.current || !dragMoveStartRef.current) return
      if (e.cancelable) e.preventDefault()

      const touch = e.touches[0]
      const wrapper = e.currentTarget as HTMLElement
      const gridEl = wrapper.querySelector(
        '.sx__week-grid, .sx__day-grid-wrapper, .sx__time-grid',
      ) as HTMLElement | null
      if (!gridEl) return

      // Shared position computation
      updateDragMovePosition(touch.clientX, touch.clientY, wrapper, gridEl)

      // Auto-scroll near edges
      const SCROLL_ZONE = 50
      const gridRect = gridEl.getBoundingClientRect()

      const startAutoScroll = (direction: 'up' | 'down') => {
        const scroll = () => {
          if (!isDragMovingRef.current) return
          gridEl.scrollTop += direction === 'down' ? 4 : -4
          scrollAnimRef.current = requestAnimationFrame(scroll)
        }
        if (scrollAnimRef.current) cancelAnimationFrame(scrollAnimRef.current)
        scrollAnimRef.current = requestAnimationFrame(scroll)
      }

      if (touch.clientY < gridRect.top + SCROLL_ZONE) {
        startAutoScroll('up')
      } else if (touch.clientY > gridRect.bottom - SCROLL_ZONE) {
        startAutoScroll('down')
      } else if (scrollAnimRef.current) {
        cancelAnimationFrame(scrollAnimRef.current)
        scrollAnimRef.current = null
      }
    },
    [updateDragMovePosition],
  )

  // React's passive touchmove listener cannot stop the calendar scrolling under
  // a dragged event. Leave native scrolling alone until the long press activates.
  useEffect(() => {
    const root = rootRef.current
    if (!root) return
    root.addEventListener('touchmove', handleTouchMove, { passive: false })
    return () => root.removeEventListener('touchmove', handleTouchMove)
  }, [handleTouchMove])

  const handleTouchEnd = useCallback(
    (e: React.TouchEvent) => {
      if (longPressTimerRef.current) {
        clearTimeout(longPressTimerRef.current)
        longPressTimerRef.current = null
      }
      touchStartPointRef.current = null

      if (!isDragMovingRef.current || !dragMoveStartRef.current) return

      const touch = e.changedTouches[0]
      // Complete the drop using shared helper
      completeDragMove(touch.clientX, touch.clientY, e.currentTarget as HTMLElement)
    },
    [completeDragMove],
  )

  // The browser cancels the touch when it takes the gesture over (a scroll, a system gesture):
  // drop any pending or active drag without moving the event.
  const handleTouchCancel = useCallback(() => {
    if (longPressTimerRef.current) {
      clearTimeout(longPressTimerRef.current)
      longPressTimerRef.current = null
    }
    touchStartPointRef.current = null
    if (!isDragMovingRef.current && !dragMoveStartRef.current) return
    dragMoveStartRef.current = null
    isDragMovingRef.current = false
    setDragMovePreview(null)
    document.body.classList.remove('is-drag-moving')
    if (scrollAnimRef.current) {
      cancelAnimationFrame(scrollAnimRef.current)
      scrollAnimRef.current = null
    }
  }, [])

  useEffect(() => {
    if (!canWrite) handleTouchCancel()
  }, [canWrite, handleTouchCancel])

  // External drop (planning view): the 30-minute slot under the pointer, in the user's timezone.
  const [externalDropPreview, setExternalDropPreview] = useState<{
    left: number
    top: number
    width: number
    height: number
    timeLabel: string
  } | null>(null)

  const acceptsExternalDrag = useCallback(
    (e: React.DragEvent) => !!externalDragType && !!onExternalDrop && effectiveView === 'week'
      && Array.from(e.dataTransfer.types).includes(externalDragType),
    [externalDragType, onExternalDrop, effectiveView],
  )

  const getExternalDropSlot = useCallback(
    (clientX: number, clientY: number, wrapper: HTMLElement) => {
      const gridEl = wrapper.querySelector('.sx__week-grid, .sx__day-grid-wrapper, .sx__time-grid') as HTMLElement | null
      const dayInfo = getDayColumnInfo(clientX, wrapper)
      if (!gridEl || !dayInfo) return null
      const gridRect = gridEl.getBoundingClientRect()
      if (clientY < gridRect.top || clientY > gridRect.bottom) return null
      const slotHour = Math.floor(getTimeFromY(clientY, gridEl) * 2) / 2
      const hour = Math.max(displayDayStartHour, Math.min(slotHour, displayDayEndHour - 0.5))
      const start = buildDateFromHour(dayInfo.date, hour)
      const formatTime = (date: Date) => date.toLocaleTimeString(locale, { hour: 'numeric', minute: '2-digit', hour12: use12h, timeZone: userTz })
      const pixelsPerHour = gridEl.scrollHeight / (displayDayEndHour - displayDayStartHour)
      const wrapperRect = wrapper.getBoundingClientRect()
      return {
        start,
        preview: {
          left: dayInfo.rect.left - wrapperRect.left,
          top: (hour - displayDayStartHour) * pixelsPerHour - gridEl.scrollTop + gridRect.top - wrapperRect.top,
          width: dayInfo.rect.width,
          // The preview shows the event's real length, kept inside the visible day.
          height: Math.min(externalDropMinutes / 60, displayDayEndHour - hour) * pixelsPerHour,
          timeLabel: `${formatTime(start)} \u2013 ${formatTime(new Date(start.getTime() + externalDropMinutes * 60_000))}`,
        },
      }
    },
    [getDayColumnInfo, getTimeFromY, buildDateFromHour, displayDayStartHour, displayDayEndHour, use12h, locale, userTz, externalDropMinutes],
  )

  const handleExternalDragOver = useCallback(
    (e: React.DragEvent<HTMLDivElement>) => {
      if (!acceptsExternalDrag(e)) return
      const slot = getExternalDropSlot(e.clientX, e.clientY, e.currentTarget)
      if (!slot) {
        setExternalDropPreview(null)
        return
      }
      e.preventDefault()
      e.dataTransfer.dropEffect = 'move'
      setExternalDropPreview(slot.preview)
    },
    [acceptsExternalDrag, getExternalDropSlot],
  )

  const handleExternalDragLeave = useCallback((e: React.DragEvent<HTMLDivElement>) => {
    if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setExternalDropPreview(null)
  }, [])

  const handleExternalDrop = useCallback(
    (e: React.DragEvent<HTMLDivElement>) => {
      setExternalDropPreview(null)
      if (!acceptsExternalDrag(e)) return
      const slot = getExternalDropSlot(e.clientX, e.clientY, e.currentTarget)
      if (!slot) return
      e.preventDefault()
      onExternalDrop?.(slot.start, e.dataTransfer)
    },
    [acceptsExternalDrag, getExternalDropSlot, onExternalDrop],
  )

  // Cleanup auto-scroll and timers on unmount
  useEffect(() => {
    return () => {
      if (scrollAnimRef.current) cancelAnimationFrame(scrollAnimRef.current)
      if (longPressTimerRef.current) clearTimeout(longPressTimerRef.current)
      if (undoTimerRef.current) clearTimeout(undoTimerRef.current)
    }
  }, [])

  return (
    <>
      <div
        ref={rootRef}
        className="sx-silentsuite-calendar relative flex-1 min-h-0"
        // Schedule-X writes both sizes on :root. The hidden desktop or mobile grid
        // can overwrite either one, so keep the axis and event scale local to this pane.
        style={{
          '--sx-week-grid-height': `${weekLayout.gridHeight}px`,
          '--sx-week-grid-hour-height': `${weekLayout.gridHeight / (displayDayEndHour - displayDayStartHour)}px`,
        } as React.CSSProperties}
        data-mobile-days={displayView && displayView !== 'month' ? effectiveWeekDays : undefined}
        data-month-density={monthDensity}
        onMouseDown={handleMouseDown}
        onMouseMove={handleMouseMove}
        onMouseUp={handleMouseUp}
        onTouchStart={handleTouchStart}
        onTouchEnd={handleTouchEnd}
        onTouchCancel={handleTouchCancel}
        onDragOver={handleExternalDragOver}
        onDragLeave={handleExternalDragLeave}
        onDrop={handleExternalDrop}
      >
        {/* Calendar color styles injected via useInsertionEffect above */}
        {/* The key renders the grid again when the language changes; the header renderers do not follow it by themselves. */}
        <ScheduleXCalendar key={locale} calendarApp={calendar} />
        {dragSelection && (
          <div
            ref={selectionRef}
            className="pointer-events-none absolute rounded-lg bg-[rgb(var(--primary))]/15 border-2 border-[rgb(var(--primary))]/50 z-20 flex flex-col justify-between py-1 px-2"
            style={{
              left: dragSelection.left,
              top: dragSelection.top,
              width: dragSelection.width,
              height: dragSelection.height,
            }}
          >
            {dragSelection.startTime && dragSelection.endTime && (
              <>
                <span className="text-[11px] font-medium text-[rgb(var(--primary-text))] leading-none">
                  {dragSelection.startTime.toLocaleTimeString(locale, {
                    hour: 'numeric',
                    minute: '2-digit',
                    hour12: use12h,
                    timeZone: userTz,
                  })}
                </span>
                <span className="text-[11px] font-medium text-[rgb(var(--primary-text))] leading-none self-end">
                  {dragSelection.endTime.toLocaleTimeString(locale, {
                    hour: 'numeric',
                    minute: '2-digit',
                    hour12: use12h,
                    timeZone: userTz,
                  })}
                </span>
              </>
            )}
          </div>
        )}
        {externalDropPreview && (
          <div
            data-testid="external-drop-preview"
            className="pointer-events-none absolute rounded-lg bg-emerald-500/20 border-2 border-emerald-500/60 z-20 px-2 py-0.5"
            style={{
              left: externalDropPreview.left,
              top: externalDropPreview.top,
              width: externalDropPreview.width,
              height: externalDropPreview.height,
            }}
          >
            <span className="text-[11px] font-semibold text-emerald-600 dark:text-emerald-400 leading-none">
              {externalDropPreview.timeLabel}
            </span>
          </div>
        )}
        {/* Drag-to-move ghost */}
        {dragMovePreview && (
          <div
            className="pointer-events-none absolute rounded-lg bg-emerald-500/20 border-2 border-emerald-500/60 z-20 flex flex-col justify-between py-1 px-2 shadow-lg"
            style={{
              left: dragMovePreview.left,
              top: dragMovePreview.top,
              width: dragMovePreview.width,
              height: dragMovePreview.height,
            }}
          >
            <span className="text-[11px] font-semibold text-emerald-600 dark:text-emerald-400 leading-none truncate">
              {dragMovePreview.title}
            </span>
            <span className="text-[10px] font-medium text-emerald-600/[var(--accent-soft-alpha)] dark:text-emerald-400/[var(--accent-soft-alpha)] leading-none">
              {dragMovePreview.timeLabel}
            </span>
          </div>
        )}
        {/* Phase 3: Drag-to-resize ghost */}
        {dragResizePreview && (
          <div
            className="pointer-events-none absolute rounded-lg bg-blue-500/20 border-2 border-blue-500/60 z-20 flex flex-col justify-end py-1 px-2 shadow-lg"
            style={{
              left: dragResizePreview.left,
              top: dragResizePreview.top,
              width: dragResizePreview.width,
              height: dragResizePreview.height,
            }}
          >
            <span className="text-[10px] font-medium text-blue-600/80 dark:text-blue-400/80 leading-none">
              {dragResizePreview.timeLabel}
            </span>
          </div>
        )}
      </div>
      {/* Phase 2B: Undo toast — OUTSIDE the calendar wrapper to avoid pointer-events-none during drag */}
      {undoToast && (
        <PageToast>
          <div className="pointer-events-auto self-center flex items-center gap-3 rounded-lg bg-[rgb(var(--foreground))] px-4 py-3 text-sm text-[rgb(var(--background))] shadow-xl animate-in slide-in-from-bottom-2">
            <span>{t('eventMoved')}</span>
            <button
              onClick={() => {
                void updateEvent(undoToast.eventId, {
                  startDate: undoToast.originalStart,
                  endDate: undoToast.originalEnd,
                })
                setUndoToast(null)
                if (undoTimerRef.current) clearTimeout(undoTimerRef.current)
              }}
              className="font-medium text-emerald-300 hover:text-emerald-200 dark:text-emerald-800 dark:hover:text-emerald-900 transition-colors"
            >
              {t('undo')}
            </button>
            <button
              onClick={() => {
                setUndoToast(null)
                if (undoTimerRef.current) clearTimeout(undoTimerRef.current)
              }}
              className="ml-1 text-[rgb(var(--background))]/60 hover:text-[rgb(var(--background))] transition-colors"
              aria-label={t('dismiss')}
            >
              &times;
            </button>
          </div>
        </PageToast>
      )}
    </>
  )
}

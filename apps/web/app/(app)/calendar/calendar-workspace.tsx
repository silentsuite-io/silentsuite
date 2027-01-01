'use client'

import { usePhoneLayout } from '@/app/hooks/use-match-media'
import { CreateButton } from '@/app/components/CreateButton'
import { useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react'
import { useLocale, useTranslations } from 'next-intl'
import { useShallow } from 'zustand/react/shallow'
import { ChevronDown, ChevronLeft, ChevronRight, PanelRightOpen, Search as SearchIcon, WifiOff, X } from 'lucide-react'
import { usePreferencesStore } from '@/app/stores/use-preferences-store'
import { useTimeFormat } from '@/app/hooks/use-time-format'
import { addMonths, formatDate, formatLocale, startOfWeek, getWeekNumber } from '@/app/lib/date'
import { useCalendarStore, type StoredCalendarEvent } from '@/app/stores/use-calendar-store'
import { useCalendarListStore } from '@/app/stores/use-calendar-list-store'
import { useShownCalendars, useShownEventsOf } from '@/app/lib/birthday-calendar/shown'
import { useCalendarViews } from '@/app/hooks/use-calendar-views'
import { useEtebaseStore } from '@/app/stores/use-etebase-store'
import { useSyncStore } from '@/app/stores/use-sync-store'
import { useDomainInitializing } from '@/app/hooks/use-domain-initializing'
import { useAuthStore } from '@/app/stores/use-auth-store'
import { PullToRefresh } from '@/app/components/PullToRefresh'
import { useCollectionMenu } from '@/app/components/collection-menu'
import { MobileCollectionSheet } from '@/app/components/MobileCollectionSheet'
import { CalendarViewSwitcher } from './components/CalendarViewSwitcher'
import { MonthYearPicker } from './components/MonthYearPicker'
import { CalendarGrid, type SlotClickEvent, type EventClickInfo } from './components/CalendarGrid'
import { AgendaView } from './components/AgendaView'
import { EventDialog } from './components/EventDialog'
import { InvitationFollowUpDialog } from './components/InvitationFollowUpDialog'
import { FloatingAddButton } from './components/FloatingAddButton'
import { useConnectedCalendars } from '@/app/stores/connected-calendars'
import { useHostedEvents } from '@/app/stores/hosted-events'
import { ConnectedCalendarStatus } from './components/ConnectedCalendarStatus'
import { HostedCalendarStatus } from './components/HostedCalendarStatus'
import { CalendarTimezoneNote } from './components/CalendarTimezoneNote'
import { useUserTimezone } from '@/app/hooks/use-user-timezone'
import { logCalendarPaintTiming } from '@/app/lib/sync-timing'
import { usePreferencesSyncStore } from '@/app/stores/use-preferences-sync-store'
import { usePlanningDisposition, usePlanningDuration, usePlanningEnabled } from '@/app/hooks/use-planning-enabled'
import { showErrorToast, showSuccessToast } from '@/app/stores/use-toast-store'
import { PLANNING_DURATION_MAX, PLANNING_DURATION_MIN } from '@/app/stores/use-experimental-store'
import { PlanningPanel, type PlanNote } from './components/PlanningPanel'
import type { ArmedPlaceOptions, PlaceOptions } from './components/PlaceTaskForm'
import { RightSidebarPortal } from '@/app/components/right-sidebar'
import { getAccountEpoch, isCurrentAccountEpoch } from '@/app/lib/account-epoch'
import { planTask, planTaskMessage, plannableCalendars, resultHidesTask, TASK_DRAG_TYPE } from './lib/plan-task'
import { floatingFromDisplay, floatingToDisplay } from './lib/calendar-grid-events'
import { LoadedPage } from '@/app/components/android-add-intent'
import { isAndroidBundle } from '@/app/lib/android-bundle'
import { useReminderTarget } from '@/app/lib/android-reminder-target'
import { foldForSearch } from '@/app/lib/note-search-fold'
import { useLinkedItemSelection } from '@/app/hooks/use-linked-item-selection'
import { formatSearchResultDate, matchingHolidays, toSearchResults } from './lib/search-results'
import { holidayYears } from '@/app/lib/public-holidays'
import { usePublicHolidays } from '@/app/lib/use-public-holidays'

const PLANNING_SIDEBAR_KEY = 'silentsuite-planning-sidebar-open-v1'

/** Whether the task sidebar was left open in this browser; closed when unknown. */
function readPlanningSidebarOpen(): boolean {
  try { return localStorage.getItem(PLANNING_SIDEBAR_KEY) === '1' } catch { return false }
}

/** Snap a Date to the nearest 30-minute boundary */
function snapTo30Min(date: Date): Date {
  const snapped = new Date(date)
  const minutes = snapped.getMinutes()
  const remainder = minutes % 30
  if (remainder < 15) {
    snapped.setMinutes(minutes - remainder, 0, 0)
  } else {
    snapped.setMinutes(minutes + (30 - remainder), 0, 0)
  }
  return snapped
}

type CalendarDateLabelView = 'week' | 'month' | 'threeDay' | 'sevenDay'
type MobileCalendarMode = 'agenda' | CalendarDateLabelView

function addDays(date: Date, days: number): Date {
  const next = new Date(date)
  next.setDate(next.getDate() + days)
  return next
}

function formatDateRange(
  date: Date,
  view: CalendarDateLabelView,
  dateFormat: import('@silentsuite/core').DateFormat,
  firstDay: import('@silentsuite/core').FirstDayOfWeek,
  appLocale: string,
): string {
  const opts: Intl.DateTimeFormatOptions = { month: 'long', year: 'numeric' }
  const locale = formatLocale(appLocale)

  if (view === 'month') {
    return formatDate(date, dateFormat, opts, locale)
  }

  // The ranges below are written in English order.
  if (appLocale !== 'en') {
    const start = view === 'week' ? startOfWeek(date, firstDay) : date
    return new Intl.DateTimeFormat(locale, { day: 'numeric', month: view === 'week' ? 'long' : 'short', year: 'numeric' })
      .formatRange(start, addDays(start, view === 'threeDay' ? 2 : 6))
  }

  if (view === 'threeDay' || view === 'sevenDay') {
    const rangeStart = new Date(date.getFullYear(), date.getMonth(), date.getDate())
    const rangeEnd = addDays(rangeStart, view === 'threeDay' ? 2 : 6)
    const startMonth = formatDate(rangeStart, 'system', { month: 'short' }, locale)
    const endMonth = formatDate(rangeEnd, 'system', { month: 'short' }, locale)

    if (rangeStart.getFullYear() !== rangeEnd.getFullYear()) {
      return `${startMonth} ${rangeStart.getDate()}, ${rangeStart.getFullYear()} – ${endMonth} ${rangeEnd.getDate()}, ${rangeEnd.getFullYear()}`
    }
    if (rangeStart.getMonth() !== rangeEnd.getMonth()) {
      return `${startMonth} ${rangeStart.getDate()} – ${endMonth} ${rangeEnd.getDate()}, ${rangeStart.getFullYear()}`
    }
    return `${startMonth} ${rangeStart.getDate()}–${rangeEnd.getDate()}, ${rangeStart.getFullYear()}`
  }

  // Week view: derive the week start/end from the first-day preference
  const weekStart = startOfWeek(date, firstDay)
  const weekEnd = new Date(weekStart)
  weekEnd.setDate(weekStart.getDate() + 6)

  const startMonth = formatDate(weekStart, 'system', { month: 'long' }, locale)
  const endMonth = formatDate(weekEnd, 'system', { month: 'long' }, locale)

  if (weekStart.getMonth() === weekEnd.getMonth()) {
    return `${startMonth} ${weekStart.getDate()}–${weekEnd.getDate()}, ${weekStart.getFullYear()}`
  }
  if (weekStart.getFullYear() === weekEnd.getFullYear()) {
    return `${startMonth} ${weekStart.getDate()} – ${endMonth} ${weekEnd.getDate()}, ${weekStart.getFullYear()}`
  }
  return `${startMonth} ${weekStart.getDate()}, ${weekStart.getFullYear()} – ${endMonth} ${weekEnd.getDate()}, ${weekEnd.getFullYear()}`
}

function CalendarSkeleton() {
  return (
    <div className="flex flex-1 flex-col gap-3">
      {/* Desktop: grid skeleton */}
      <div className="hidden md:flex md:flex-1 md:flex-col gap-2">
        <div className="flex gap-1">
          {[1, 2, 3, 4, 5, 6, 7].map((i) => (
            <div key={i} className="flex-1 h-8 rounded skeleton-shimmer" />
          ))}
        </div>
        <div className="flex-1 rounded-lg skeleton-shimmer" />
      </div>
      {/* Mobile: agenda skeleton */}
      <div className="flex flex-col gap-2 md:hidden">
        {[1, 2, 3].map((i) => (
          <div key={i} className="flex items-start gap-3 rounded-lg border border-[rgb(var(--border))]/50 p-3">
            <div className="mt-1 h-2 w-2 rounded-full skeleton-shimmer" />
            <div className="flex-1 space-y-2">
              <div className="h-4 rounded skeleton-shimmer" style={{ width: `${50 + i * 10}%` }} />
              <div className="h-3 w-24 rounded skeleton-shimmer" />
            </div>
          </div>
        ))}
      </div>
    </div>
  )
}

interface CreateDialogState {
  startDate: Date
  endDate: Date
  allDay: boolean
  duplicateOf?: StoredCalendarEvent
}

function CalendarPageBody() {
  const calendarText = useTranslations('CalendarWorkspace')
  const viewText = useTranslations('CalendarViewsSwitcher')
  const planningText = useTranslations('CalendarViewsPlanning')
  const locale = useLocale()
  const canWrite = useAuthStore((s) => s.canWrite())
  const nativeEvents = useCalendarStore((s) => s.events)
  const bridge = useConnectedCalendars()
  const hosted = useHostedEvents()
  const connected = useMemo(() => ({ events: [...bridge.events, ...hosted.events], calendars: [...bridge.calendars, ...hosted.calendars] }), [bridge, hosted])
  // Keep the connected replica events while hiding retired Birthdays calendars and
  // non-generated events from an active Birthdays calendar.
  const events = useShownEventsOf(useMemo(() => [...nativeEvents, ...connected.events], [nativeEvents, connected.events]))
  const applyingCalendar = useEtebaseStore((s) => s.applyingInitialCalendar)
  const isLoading = (useDomainInitializing('calendar') || applyingCalendar) && events.length === 0
  const currentView = useCalendarStore((s) => s.currentView)
  const currentDate = useCalendarStore((s) => s.currentDate)
  const navigateForward = useCalendarStore((s) => s.navigateForward)
  const navigateBackward = useCalendarStore((s) => s.navigateBackward)
  const navigateToday = useCalendarStore((s) => s.navigateToday)
  const setCurrentDate = useCalendarStore((s) => s.setCurrentDate)
  const selectedEventId = useCalendarStore((s) => s.selectedEventId)
  const openEventDeleted = useCalendarStore((s) => s.openEventDeleted)
  const setSelectedEvent = useCalendarStore((s) => s.setSelectedEvent)
  const shownNativeCalendars = useShownCalendars()
  const calendars = useMemo(() => [...shownNativeCalendars, ...connected.calendars], [shownNativeCalendars, connected.calendars])
  const dateFormat = usePreferencesStore((s) => s.dateFormat)
  const timeFormat = useTimeFormat()
  const firstDayOfWeek = usePreferencesStore((s) => s.firstDayOfWeek)
  const holidayRows = usePublicHolidays()
  const showCalendarControls = usePreferencesStore((s) => s.showCalendarControls) === true
  const highlightHolidays = usePreferencesStore(s => s.highlightHolidays === true)
  const years = holidayYears(holidayRows)
  const userTz = useUserTimezone()

  const [createDialog, setCreateDialog] = useState<CreateDialogState | null>(null)
  const [eventInstanceDate, setEventInstanceDate] = useState<Date | undefined>(undefined)
  const [eventDropped, setEventDropped] = useState<EventClickInfo['dropped']>(undefined)
  const [collectionSheetOpen, setCollectionSheetOpen] = useState(false)
  useCollectionMenu('calendar', () => setCollectionSheetOpen(true))
  const [mobileCalendarMode, setMobileCalendarMode] = useState<MobileCalendarMode>('agenda')
  const customText = useTranslations('CustomCalendarViews')
  const isOnline = useSyncStore((s) => s.isOnline)
  // No events and an unfinished load: the account may still have some.
  const notLoaded = useEtebaseStore((s) => s.domainLoadState.calendar !== 'loaded') && events.length === 0
  const { enabled, views } = useCalendarViews()
  const [selectedView, setSelectedView] = useState('')
  const custom = enabled ? views.find(view => view.name === selectedView) : undefined
  useEffect(() => {
    if (!custom) setSelectedView('')
  }, [custom])
  const hasCustomViews = enabled && views.length > 0
  const phone = usePhoneLayout()
  const compactLayout = phone || isAndroidBundle
  const useMobileMenu = compactLayout || hasCustomViews
  // The view buttons are opt-in on the phone: with the Settings switch off the
  // compact menu keeps the page calm, with it on the buttons replace the menu.
  const useMobileViewMenu = useMobileMenu && !showCalendarControls
  const mobileViews = [
    ['agenda', calendarText('agenda')], ['week', viewText('week')], ['month', viewText('month')],
    ['threeDay', calendarText('threeDays')], ['sevenDay', calendarText('sevenDays')],
  ] as const
  const firstContentPaintLoggedRef = useRef(false)

  // Experimental planning view (#286): tasks beside the desktop week grid.
  const planningEnabled = usePlanningEnabled()
  const planningDisposition = usePlanningDisposition()
  const planningDuration = usePlanningDuration()
  const defaultCalendarId = useCalendarListStore((s) => s.defaultCalendarId)
  const [planningOpen, setPlanningOpenState] = useState(false)
  // Read after mount so the server-rendered and first client render agree.
  useEffect(() => { setPlanningOpenState(readPlanningSidebarOpen()) }, [])
  const [planCalendarId, setPlanCalendarId] = useState<string | undefined>(undefined)
  const [armedTaskId, setArmedTaskId] = useState<string | null>(null)
  const [pendingTaskIds, setPendingTaskIds] = useState<ReadonlySet<string>>(new Set())
  // The last placement's outcome, shown in the sidebar until the next planning action.
  const [planNote, setPlanNote] = useState<PlanNote | null>(null)
  const showPlanning = planningEnabled && planningOpen && canWrite
  // A placement's result goes to the sidebar only while the sidebar is shown and nothing newer
  // happened there; otherwise (another placement, a new Place, closing it, leaving Calendar) it is a toast.
  const showPlanningRef = useRef(showPlanning)
  const planActionRef = useRef(0)
  useEffect(() => { showPlanningRef.current = showPlanning }, [showPlanning])
  useEffect(() => () => { showPlanningRef.current = false }, [])
  // Tasks land in a time slot, so placing works only in the week view; the sidebar stays open in month view.
  const canPlace = showPlanning && !custom && currentView === 'week'
  const setPlanningOpen = useCallback((open: boolean) => {
    setPlanningOpenState(open)
    setArmedTaskId(null)
    setPlanNote(null)
    planActionRef.current += 1
    try { localStorage.setItem(PLANNING_SIDEBAR_KEY, open ? '1' : '0') } catch { /* this browser only; not saving is harmless */ }
  }, [])
  const effectivePlanCalendarId = useMemo(() => {
    if (!showPlanning) return undefined
    const options = plannableCalendars()
    if (planCalendarId && options.some((c) => c.id === planCalendarId)) return planCalendarId
    return (options.find((c) => c.id === defaultCalendarId) ?? options[0])?.id
  }, [showPlanning, planCalendarId, defaultCalendarId, calendars]) // eslint-disable-line react-hooks/exhaustive-deps

  // The armed task's Place form may pick another calendar or length for its one event; a slot click
  // then uses them too. Drags keep the sidebar defaults, which the grid's drop preview shows. Null
  // while no form is shown.
  const armedOptionsRef = useRef<ArmedPlaceOptions | null>(null)
  const setArmedOptions = useCallback((options: ArmedPlaceOptions | null) => { armedOptionsRef.current = options }, [])

  const placeTask = useCallback(async (taskId: string, start: Date, options?: PlaceOptions): Promise<'done' | 'error' | undefined> => {
    const calendarId = options?.calendarId ?? effectivePlanCalendarId
    if (!calendarId) return undefined
    setArmedTaskId(null)
    setPlanNote(null)
    const action = ++planActionRef.current
    setPendingTaskIds((ids) => new Set(ids).add(taskId))
    const epoch = getAccountEpoch()
    try {
      const result = await planTask(taskId, start, calendarId, planningDisposition, options?.durationMinutes ?? planningDuration)
      // Results describe this account's data: never show them after a sign-out or account switch.
      if (!isCurrentAccountEpoch(epoch)) return undefined
      const message = planTaskMessage(result, planningText, formatLocale(locale))
      if (result.kind === 'error') showErrorToast(message)
      else if (showPlanningRef.current && planActionRef.current === action) setPlanNote({ taskId, message, hidesTask: resultHidesTask(result) })
      else showSuccessToast(`${result.title || planningText('untitled')}: ${message}`)
      return result.kind
    } finally {
      setPendingTaskIds((ids) => {
        const next = new Set(ids)
        next.delete(taskId)
        return next
      })
    }
  }, [effectivePlanCalendarId, planningDisposition, planningDuration, planningText, locale])
  const armTask = useCallback((taskId: string | null) => {
    if (taskId) {
      setPlanNote(null)
      planActionRef.current += 1
    }
    setArmedTaskId(taskId)
  }, [])

  /** The armed task's form options for a slot click; false when its length is invalid. */
  const armedPlaceOptions = useCallback((): PlaceOptions | undefined | false => {
    const options = armedOptionsRef.current
    if (!options) return undefined
    if (options.durationMinutes === null) {
      showErrorToast(planningText('placeForm.durationError', { min: PLANNING_DURATION_MIN, max: PLANNING_DURATION_MAX }))
      return false
    }
    return { calendarId: options.calendarId, durationMinutes: options.durationMinutes }
  }, [planningText])

  const handleTaskDrop = useCallback((start: Date, dataTransfer: DataTransfer) => {
    const taskId = dataTransfer.getData(TASK_DRAG_TYPE)
    if (taskId) void placeTask(taskId, start)
  }, [placeTask])

  const customLabel = custom && new Intl.DateTimeFormat(formatLocale(locale), { dateStyle: 'medium' })
    .formatRange(currentDate, addDays(currentDate, custom.days - 1))
  const dateLabel = useMemo(
    () => formatDateRange(currentDate, currentView, dateFormat, firstDayOfWeek, locale),
    [currentDate, currentView, dateFormat, firstDayOfWeek, locale],
  )
  const mobileDateLabel = useMemo(
    () => formatDateRange(
      currentDate,
      mobileCalendarMode === 'agenda' ? currentView : mobileCalendarMode,
      dateFormat,
      firstDayOfWeek,
      locale,
    ),
    [currentDate, currentView, dateFormat, firstDayOfWeek, locale, mobileCalendarMode],
  )

  const compactDateLabel = useMemo(() => {
    if (!useMobileMenu) return
    const view = mobileCalendarMode === 'agenda' ? currentView : mobileCalendarMode
    if (!custom && view === 'month') {
      return formatDate(currentDate, 'system', { month: 'short', year: 'numeric' }, locale)
    }
    const start = !custom && view === 'week' ? startOfWeek(currentDate, firstDayOfWeek) : currentDate
    const days = custom?.days ?? (view === 'threeDay' ? 3 : 7)
    // Format endpoints separately so Intl doesn't add both years across New Year.
    const end = addDays(start, days - 1)
    const formatter = new Intl.DateTimeFormat(formatLocale(locale), { month: 'short', day: 'numeric' })
    return start.getFullYear() === end.getFullYear()
      ? formatter.formatRange(start, end)
      : `${formatter.format(start)}–${formatter.format(end)}`
  }, [currentDate, currentView, custom, firstDayOfWeek, locale, mobileCalendarMode, useMobileMenu])

  const currentDateForNote = currentDate instanceof Date ? currentDate : new Date(currentDate)
  // A week can run into a year whose holidays are not published yet. A month counts by its own days only.
  const shownView = useMobileMenu && mobileCalendarMode !== 'agenda' ? mobileCalendarMode : currentView
  const lastShownDay = shownView === 'month' ? currentDateForNote
    : addDays(shownView === 'week' ? startOfWeek(currentDateForNote, firstDayOfWeek) : currentDateForNote, shownView === 'threeDay' ? 2 : 6)

  // The Place form starts on a day of the week on screen.
  const planWeekStart = useMemo(
    () => startOfWeek(currentDate instanceof Date ? currentDate : new Date(currentDate), firstDayOfWeek),
    [currentDate, firstDayOfWeek],
  )

  // Active calendar-week indicator (#292). Shown in week view; respects the
  // first-day-of-week preference (ISO-8601 for Monday-start). Updates as the
  // user navigates because it derives from currentDate.
  const weekNumber = useMemo(
    () => (currentView === 'week' ? getWeekNumber(currentDate, firstDayOfWeek) : null),
    [currentView, currentDate, firstDayOfWeek],
  )

  // Search covers all visible calendars, even when the agenda shows a subset.
  const visibleCalendarIds = useMemo(() => new Set(calendars.length === 0
    ? ['default']
    : calendars.filter(calendar => calendar.visible).map(calendar => calendar.id)), [calendars])
  const viewCalendarIds = useMemo(() => custom?.calendars.length
    ? new Set(custom.calendars.filter(id => visibleCalendarIds.has(id)))
    : visibleCalendarIds, [custom, visibleCalendarIds])

  const visibleEvents = useMemo(
    () => events.filter((event) => viewCalendarIds.has(event.calendarId ?? 'default')),
    [events, viewCalendarIds],
  )

  useEffect(() => {
    if (isLoading || firstContentPaintLoggedRef.current) return
    const requestFrame = typeof requestAnimationFrame === 'function'
      ? requestAnimationFrame
      : (callback: FrameRequestCallback) => window.setTimeout(() => callback(Date.now()), 0)
    const cancelFrame = typeof cancelAnimationFrame === 'function'
      ? cancelAnimationFrame
      : (handle: number) => window.clearTimeout(handle)
    let cancelled = false
    const frame = requestFrame(() => {
      if (cancelled || firstContentPaintLoggedRef.current) return
      firstContentPaintLoggedRef.current = true
      logCalendarPaintTiming({
        view: currentView,
        totalEventCount: events.length,
        visibleEventCount: visibleEvents.length,
        visibleCalendarCount: calendars.filter((calendar) => calendar.visible).length,
        hasEvents: visibleEvents.length > 0,
      })
    })
    return () => {
      cancelled = true
      cancelFrame(frame)
    }
  }, [calendars, currentView, events.length, isLoading, visibleEvents.length])

  // Search
  const searchQuery = useCalendarStore((s) => s.searchQuery)
  const setSearchQuery = useCalendarStore((s) => s.setSearchQuery)
  // Restore search on return, but keep it open independently of edits to the query.
  const [searchOpen, setSearchOpen] = useState(searchQuery !== '')
  const searchButton = useRef<HTMLButtonElement>(null)
  const showSearch = !compactLayout && searchOpen
  function closeSearch() {
    setSearchOpen(false)
    setSearchQuery('')
    requestAnimationFrame(() => searchButton.current?.focus())
  }

  // getFilteredEvents builds a new array for a non-empty query; shallow comparison keeps the
  // selected snapshot stable while its events are unchanged, so typing a search cannot loop.
  const nativeResults = useCalendarStore(useShallow((s) => s.getFilteredEvents()))
  const filteredEvents = useShownEventsOf(useMemo(() => {
    const query = foldForSearch(searchQuery.trim())
    return [...nativeResults, ...connected.events.filter(event => [event.title, event.location, event.description, ...(event.categories ?? [])]
      .some(text => text != null && foldForSearch(text).includes(query)))]
  }, [nativeResults, connected.events, searchQuery]))
  const calendarColors = useMemo(() => {
    const colors = new Map<string, string>()
    for (const calendar of calendars) colors.set(calendar.id, calendar.color)
    if (!colors.has('default')) colors.set('default', '#10b981')
    return colors
  }, [calendars])
  // Results render only for a query, and an empty query returns every event, so recurrences are
  // expanded only while there is something to search for.
  const searching = searchQuery.trim() !== ''
  const visibleSearchResults = useMemo(
    () => searching
      ? toSearchResults(filteredEvents.filter((event) => visibleCalendarIds.has(event.calendarId ?? 'default')), new Date(), userTz)
      : [],
    [searching, filteredEvents, visibleCalendarIds, userTz],
  )
  // Public holidays are searchable by name too. Each matching holiday shows
  // its next occurrence from today; choosing one only navigates to that
  // date, because a holiday has no editor and nothing stored to open.
  const holidaySearchResults = useMemo(
    () => matchingHolidays(holidayRows, foldForSearch(searchQuery.trim())),
    [holidayRows, searchQuery],
  )

  const handleSlotClick = useCallback((slot: SlotClickEvent) => {
    if (!canWrite) return
    if (canPlace && armedTaskId && !slot.allDay) {
      const options = armedPlaceOptions()
      if (options !== false) void placeTask(armedTaskId, slot.startDate, options)
      return
    }
    setCreateDialog({
      startDate: slot.startDate,
      endDate: slot.endDate,
      allDay: slot.allDay,
    })
  }, [canWrite, canPlace, armedTaskId, placeTask, armedPlaceOptions])

  const handleCreateDialogClose = useCallback(() => {
    setCreateDialog(null)
  }, [])

  const handleEventClick = useCallback((info: EventClickInfo) => {
    setEventInstanceDate(info.instanceDate)
    setEventDropped(info.dropped)
    // Close create dialog if open
    setCreateDialog(null)
  }, [])

  useReminderTarget('calendar', ({ id, instance }) => {
    setSelectedEvent(id)
    setEventInstanceDate(instance)
    setEventDropped(undefined)
  })

  const handleEventDetailClose = useCallback(() => {
    setSelectedEvent(null)
    setEventInstanceDate(undefined)
    setEventDropped(undefined)
  }, [setSelectedEvent])

  const selectedEvent = useMemo(
    () => (selectedEventId
      ? events.find((e) => e.id === selectedEventId) ?? (openEventDeleted?.id === selectedEventId ? openEventDeleted : undefined)
      : undefined),
    [selectedEventId, events, openEventDeleted],
  )

  const handleDuplicateEvent = useCallback(() => {
    if (!selectedEvent) return
    // Duplicate the occurrence that was opened: a series member copies its own date and time,
    // never the series rule or its guests.
    const shift = eventInstanceDate && selectedEvent.recurrenceRule
      ? eventInstanceDate.getTime() - selectedEvent.startDate.getTime() : 0
    const duplicateOf = shift ? {
      ...selectedEvent,
      startDate: eventInstanceDate!,
      endDate: new Date(selectedEvent.endDate.getTime() + shift),
    } : selectedEvent
    setSelectedEvent(null)
    setEventInstanceDate(undefined)
    setEventDropped(undefined)
    setCreateDialog({
      startDate: duplicateOf.startDate,
      endDate: duplicateOf.endDate,
      allDay: duplicateOf.allDay,
      duplicateOf,
    })
  }, [selectedEvent, eventInstanceDate, setSelectedEvent])


  /** The time a new event starts from: now, on the shown day in a one-day view. */
  function newEventNow(): Date {
    const now = new Date()
    if (custom?.days !== 1) return now
    const wall = floatingFromDisplay(now, userTz)
    wall.setFullYear(currentDate.getFullYear(), currentDate.getMonth(), currentDate.getDate())
    return floatingToDisplay(wall, userTz)
  }

  function navigate(direction: 1 | -1, mobile = false) {
    if (custom) {
      setCurrentDate(addDays(currentDate, direction * custom.days))
    } else if (!mobile || mobileCalendarMode === 'agenda') {
      if (direction === 1) navigateForward()
      else navigateBackward()
    } else if (mobileCalendarMode === 'month') {
      setCurrentDate(addMonths(currentDate, direction))
    } else {
      setCurrentDate(addDays(currentDate, direction * (mobileCalendarMode === 'threeDay' ? 3 : 7)))
    }
  }

  const searchFingerprint = useEtebaseStore(s => s.accountFingerprint)
  const navigation = useTranslations('Navigation')
  const searchableEvents = useMemo(() => events.filter(event => visibleCalendarIds.has(event.calendarId ?? 'default')), [events, visibleCalendarIds])
  const [linkedEvent, clearLinkedEvent] = useLinkedItemSelection('calendar', searchFingerprint, searchableEvents, isLoading,
    () => showErrorToast(navigation('searchMissing')))
  useEffect(() => {
    if (!linkedEvent) return
    const event = events.find(item => item.id === linkedEvent)
    if (event) {
      const result = toSearchResults([event], new Date(), userTz)[0]!
      setCurrentDate(event.allDay ? new Date(result.startDate) : floatingFromDisplay(result.startDate, userTz))
      setSelectedEvent(event.id)
      setEventInstanceDate(result.instanceDate)
    }
    clearLinkedEvent(null)
  }, [linkedEvent, events, userTz, setCurrentDate, setSelectedEvent, clearLinkedEvent])

  const searchResults = searching && !isLoading ? (
    <div className="absolute inset-x-0 top-full z-30 mt-1 max-h-[50vh] space-y-1 overflow-y-auto rounded-xl border border-[rgb(var(--border))] bg-[rgb(var(--background))] p-2 shadow-lg">
      {visibleSearchResults.map(({ event: e, startDate, instanceDate }) => {
        const calendarId = e.calendarId ?? 'default'
        const calendarName = calendars.find((calendar) => calendar.id === calendarId)?.name
        return (
          <button
            key={e.id}
            type="button"
            onClick={() => {
              useCalendarStore.getState().setCurrentDate(e.allDay ? new Date(startDate) : floatingFromDisplay(startDate, userTz))
              useCalendarStore.getState().setSelectedEvent(e.id)
              setEventInstanceDate(instanceDate)
            }}
            className="w-full text-left rounded-md px-3 py-2 hover:bg-[rgb(var(--surface))]"
          >
            <div className="flex items-center gap-2">
              <span
                aria-hidden="true"
                className="h-2.5 w-2.5 shrink-0 rounded-full"
                style={{ backgroundColor: calendarColors.get(calendarId) ?? '#10b981' }}
              />
              <span className="text-sm font-medium text-[rgb(var(--foreground))] truncate">{e.title || calendarText('untitled')}</span>
            </div>
            <div className="ml-4 text-xs text-[rgb(var(--muted))] truncate">
              {calendarName ? `${calendarName} · ` : ''}{formatSearchResultDate(startDate, dateFormat, timeFormat, userTz, e.allDay, locale)}
            </div>
          </button>
        )
      })}
      {holidaySearchResults.map(({ name, date }) => {
        const [y, m, d] = date.split('-').map(Number)
        const startDate = new Date(y, m - 1, d)
        return (
          <button
            key={`holiday:${date}:${name}`}
            type="button"
            onClick={() => {
              useCalendarStore.getState().setCurrentDate(startDate)
              closeSearch()
            }}
            className="w-full text-left rounded-md px-3 py-2 hover:bg-[rgb(var(--surface))]"
          >
            <div className="flex items-center gap-2">
              <span aria-hidden="true" className="h-2.5 w-2.5 shrink-0 rounded-full" style={{ backgroundColor: '#64748b' }} />
              <span className="text-sm font-medium text-[rgb(var(--foreground))] truncate">{name}</span>
            </div>
            <div className="ml-4 text-xs text-[rgb(var(--muted))] truncate">
              {navigation('publicHolidays')} · {formatSearchResultDate(startDate, dateFormat, timeFormat, userTz, true, locale)}
            </div>
          </button>
        )
      })}
      {visibleSearchResults.length === 0 && holidaySearchResults.length === 0 && (
        <div className="text-xs text-[rgb(var(--muted))]">{calendarText('noResults')}</div>
      )}
    </div>
  ) : null

  const mobileViewButtons = (
    <div className="flex flex-wrap items-center gap-1 rounded-xl bg-[rgb(var(--surface))] p-1" role="group" aria-label={calendarText('mobileView')}>
      {mobileViews.map(([view, label]) => (
        <button
          key={view}
          type="button"
          onClick={() => { setSelectedView(''); setMobileCalendarMode(view) }}
          aria-pressed={!custom && mobileCalendarMode === view}
          className={`max-md:min-h-[44px] grow whitespace-nowrap rounded-lg px-1 text-sm max-[380px]:px-0.5 max-[380px]:text-[0.625rem] font-medium transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[rgb(var(--focus-ring))] ${
            !custom && mobileCalendarMode === view
              ? 'bg-[rgb(var(--primary-strong))] text-white'
              : 'text-[rgb(var(--muted))] hover:text-[rgb(var(--foreground))] active:bg-[rgb(var(--surface))]'
          }`}
        >
          {label}
        </button>
      ))}
    </div>
  )

  return (
    <div data-highlight-holidays={highlightHolidays || undefined} className={`flex h-full flex-col ${compactLayout ? 'gap-1 md:gap-3' : 'gap-3'}`}>
      {/* New events, edits and deletions are queued offline. Moving to another calendar and splitting a series are not. */}
      {!isOnline && (
        <div className="flex items-center gap-2 rounded-lg border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-xs text-amber-800 dark:text-amber-400">
          <WifiOff className="h-3.5 w-3.5 shrink-0" />
          {calendarText(notLoaded ? 'offlineNotLoaded' : 'offline')}
        </div>
      )}

      {!custom && years && lastShownDay.getFullYear() > years.last && (
        <p className="text-xs text-[rgb(var(--muted))]">
          {navigation('publicHolidaysMissing', { years: String(Math.max(years.last + 1, currentDateForNote.getFullYear())) })}
        </p>
      )}

      {/* Desktop toolbar */}
      <div
        className="relative hidden flex-wrap items-center justify-between gap-2 md:flex"
        onKeyDown={event => {
          if (showSearch && event.key === 'Escape' && !event.nativeEvent.isComposing) {
            event.stopPropagation()
            closeSearch()
          }
        }}
      >
        {/* Keep the navigation in layout so opening search never moves the grid. */}
        <div className={`relative flex min-w-0 flex-wrap items-center gap-2 ${showSearch ? 'invisible' : ''}`}>
          <button
            onClick={navigateToday}
            className="no-min-size min-h-10 rounded-xl border border-[rgb(var(--border))] px-3.5 py-1.5 text-sm font-medium text-[rgb(var(--foreground))] transition-colors motion-reduce:transition-none hover:bg-[rgb(var(--surface))] focus:outline-none focus-visible:ring-2 focus-visible:ring-[rgb(var(--focus-ring))] focus-visible:ring-offset-2"
          >
            {calendarText('today')}
          </button>
          <button
            onClick={() => navigate(-1)}
            className="no-min-size grid h-10 w-10 place-items-center rounded-xl text-[rgb(var(--muted))] transition-colors motion-reduce:transition-none hover:bg-[rgb(var(--surface))] hover:text-[rgb(var(--foreground))] focus:outline-none focus-visible:ring-2 focus-visible:ring-[rgb(var(--focus-ring))] focus-visible:ring-offset-2"
            aria-label={calendarText('previous')}
          >
            <ChevronLeft className="h-5 w-5" />
          </button>
          <button
            onClick={() => navigate(1)}
            className="no-min-size grid h-10 w-10 place-items-center rounded-xl text-[rgb(var(--muted))] transition-colors motion-reduce:transition-none hover:bg-[rgb(var(--surface))] hover:text-[rgb(var(--foreground))] focus:outline-none focus-visible:ring-2 focus-visible:ring-[rgb(var(--focus-ring))] focus-visible:ring-offset-2"
            aria-label={calendarText('next')}
          >
            <ChevronRight className="h-5 w-5" />
          </button>
          <MonthYearPicker
            label={customLabel ?? dateLabel}
            currentDate={currentDate}
            locale={locale}
            disabled={!!custom}
            onSelectDate={setCurrentDate}
          />
          {!custom && weekNumber !== null && (
            <span
              className="rounded-md bg-[rgb(var(--surface))] px-2 py-0.5 text-xs font-medium text-[rgb(var(--muted))]"
              title={calendarText('calendarWeek')}
            >
              {calendarText('week', { number: weekNumber })}
            </span>
          )}
          <CalendarTimezoneNote displayTz={userTz} refDate={currentDateForNote} />
        </div>
        <div className={`flex flex-wrap items-center gap-2 ${showSearch ? 'invisible' : ''}`}>
          {!compactLayout && (
            <button
              ref={searchButton}
              type="button"
              aria-expanded={showSearch}
              aria-label={calendarText('search')}
              className="no-min-size grid h-10 w-10 place-items-center rounded-xl text-[rgb(var(--muted))] hover:bg-[rgb(var(--surface))] focus-visible:ring-2 focus-visible:ring-[rgb(var(--focus-ring))]"
              onClick={() => setSearchOpen(true)}
            >
              <SearchIcon size={18} aria-hidden />
            </button>
          )}
          <CalendarViewSwitcher customActive={!!custom} onSelect={() => setSelectedView('')}>
            {hasCustomViews && (
              <label
                title={custom?.name ?? customText('title')}
                className={`relative flex w-10 items-center justify-center focus-within:ring-2 focus-within:ring-inset focus-within:ring-[rgb(var(--focus-ring))] ${
                  custom ? 'bg-[rgb(var(--primary-strong))] text-white' : 'bg-[rgb(var(--surface))] text-[rgb(var(--muted))]'
                }`}
              >
                <ChevronDown size={16} aria-hidden="true" />
                <select
                  aria-label={customText('title')}
                  value={custom?.name ?? ''}
                  onChange={event => setSelectedView(event.target.value)}
                  className="absolute inset-0 h-full w-full cursor-pointer opacity-0"
                >
                  <option value="" disabled hidden>{customText('title')}</option>
                  {views.map(view => <option key={view.name} value={view.name}>{view.name}</option>)}
                </select>
              </label>
            )}
          </CalendarViewSwitcher>
          {/* Read-only accounts can't create events; the read-only banner explains why. */}
          {canWrite && (
            <CreateButton
              label={calendarText('newEvent')}
              onClick={() => {
                const start = snapTo30Min(newEventNow())
                const end = new Date(start)
                end.setHours(end.getHours() + 1)
                setCreateDialog({ startDate: start, endDate: end, allDay: false })
              }}
            />
          )}
        </div>
        {showSearch && (
          <div role="search" className="absolute inset-x-0 top-0 flex items-center gap-2">
            <SearchIcon aria-hidden className="absolute left-3 h-4 w-4 text-[rgb(var(--muted))]" />
            <input
              autoFocus={searchQuery === ''}
              type="text"
              value={searchQuery}
              onChange={event => setSearchQuery(event.target.value)}
              placeholder={calendarText('searchPlaceholder')}
              aria-label={calendarText('search')}
              className="h-10 min-w-0 flex-1 rounded-xl border border-[rgb(var(--border))] bg-[rgb(var(--surface))] pl-9 pr-3 text-sm focus:outline-none focus:ring-2 focus:ring-[rgb(var(--focus-ring))]"
            />
            <button type="button" aria-label={navigation('closeSearch')} onClick={closeSearch}
              className="no-min-size grid h-10 w-10 place-items-center rounded-xl hover:bg-[rgb(var(--surface))] focus-visible:ring-2 focus-visible:ring-[rgb(var(--focus-ring))]">
              <X size={18} aria-hidden />
            </button>
            {searchResults}
          </div>
        )}
      </div>

      {/* Mobile toolbar */}
      <div className={`flex md:hidden ${useMobileViewMenu ? 'shrink-0 flex-wrap items-center' : useMobileMenu ? 'shrink-0 flex-col gap-1' : 'flex-col gap-2'}`}>
        <div className={`flex items-center justify-between ${useMobileViewMenu ? 'max-w-full grow basis-[max-content]' : ''}`}>
          {useMobileMenu && (
            <h2 aria-live="polite" className="px-1 text-sm font-medium" title={customLabel ?? mobileDateLabel} aria-label={customLabel ?? mobileDateLabel}>
              {compactDateLabel}
            </h2>
          )}
          <div className="flex items-center gap-1">
            <button
              onClick={() => navigate(-1, true)}
              className="max-md:min-h-[44px] max-md:min-w-[44px] max-md:flex max-md:items-center max-md:justify-center rounded-md text-[rgb(var(--muted))] hover:text-[rgb(var(--foreground))] active:bg-[rgb(var(--surface))] transition-colors"
              aria-label={calendarText('previous')}
            >
              <ChevronLeft className="h-5 w-5" />
            </button>
            <button
              onClick={navigateToday}
              className={`max-md:min-h-[44px] max-md:min-w-[44px] max-md:flex max-md:items-center max-md:justify-center rounded-md ${useMobileMenu ? 'px-1' : 'px-3'} text-sm font-medium text-[rgb(var(--foreground))] hover:bg-[rgb(var(--surface))] active:bg-[rgb(var(--border))] transition-colors`}
            >
              {calendarText('today')}
            </button>
            <button
              onClick={() => navigate(1, true)}
              className="max-md:min-h-[44px] max-md:min-w-[44px] max-md:flex max-md:items-center max-md:justify-center rounded-md text-[rgb(var(--muted))] hover:text-[rgb(var(--foreground))] active:bg-[rgb(var(--surface))] transition-colors"
              aria-label={calendarText('next')}
            >
              <ChevronRight className="h-5 w-5" />
            </button>
          </div>
        </div>
        <div className={useMobileViewMenu ? 'max-w-full grow basis-[max-content]' : useMobileMenu ? 'min-w-0' : 'flex items-center gap-2 px-1'}>
          {useMobileViewMenu ? (
            <div className="relative">
              {/* Size the row for the selected label, not the longest option in the menu. */}
              <span aria-hidden="true" className="invisible block h-11 min-w-28 truncate border pl-3 pr-8 text-base font-medium">
                {custom?.name ?? mobileViews.find(([view]) => view === mobileCalendarMode)?.[1]}
              </span>
              <select
                aria-label={calendarText('mobileView')}
                onPointerDown={event => { event.currentTarget.dataset.touch = String(event.pointerType === 'touch') }}
                onBlur={event => { delete event.currentTarget.dataset.touch }}
                onKeyDown={event => { delete event.currentTarget.dataset.touch }}
                value={custom ? `custom:${custom.name}` : mobileCalendarMode}
                onChange={event => {
                  const value = event.target.value
                  const builtIn = mobileViews.find(([view]) => view === value)
                  if (builtIn) {
                    setSelectedView('')
                    setMobileCalendarMode(builtIn[0])
                  } else {
                    setSelectedView(value.slice('custom:'.length))
                  }
                }}
                className="absolute inset-0 min-h-11 w-full appearance-none rounded-lg border border-[rgb(var(--border))] bg-[rgb(var(--surface))] pl-3 pr-8 text-sm font-medium text-[rgb(var(--foreground))]"
              >
                {mobileViews.map(([view, label]) => <option key={view} value={view}>{label}</option>)}
                {hasCustomViews && (
                  <optgroup label={customText('title')}>
                    {views.map(view => <option key={view.name} value={`custom:${view.name}`}>{view.name}</option>)}
                  </optgroup>
                )}
              </select>
              <ChevronDown aria-hidden="true" className="pointer-events-none absolute right-2 top-1/2 h-4 w-4 -translate-y-1/2 text-[rgb(var(--muted))]" />
            </div>
          ) : useMobileMenu ? (
            mobileViewButtons
          ) : (
            <h2 aria-live="polite" className="text-base font-semibold text-[rgb(var(--foreground))]">{customLabel ?? mobileDateLabel}</h2>
          )}
          {!useMobileMenu && !custom && mobileCalendarMode === 'agenda' && weekNumber !== null && (
            <span
              className="rounded-md bg-[rgb(var(--surface))] px-2 py-0.5 text-xs font-medium text-[rgb(var(--muted))]"
              title={calendarText('calendarWeek')}
            >
              {calendarText('week', { number: weekNumber })}
            </span>
          )}
        </div>
        <CalendarTimezoneNote displayTz={userTz} refDate={currentDateForNote} compact={useMobileMenu} className={useMobileViewMenu ? 'basis-full px-1 py-1' : useMobileMenu ? 'px-1 py-1' : 'px-1'} />
        {!useMobileMenu && mobileViewButtons}
        {showCalendarControls && hasCustomViews && (
          <div className="flex items-center gap-2 px-1">
            <label htmlFor="calendar-custom-view" className="text-sm font-medium text-[rgb(var(--foreground))]">
              {customText('title')}
            </label>
            <select
              id="calendar-custom-view"
              value={custom?.name ?? ''}
              onChange={event => setSelectedView(event.target.value)}
              className="min-h-11 min-w-0 max-w-full flex-1 rounded-xl border border-[rgb(var(--border))] bg-[rgb(var(--surface))] px-3 py-2 text-sm text-[rgb(var(--foreground))] focus:outline-none focus:ring-2 focus:ring-[rgb(var(--focus-ring))]"
            >
              <option value="">{customText('title')}</option>
              {views.map(view => <option key={view.name} value={view.name}>{view.name}</option>)}
            </select>
          </div>
        )}
      </div>

      <ConnectedCalendarStatus />
      <HostedCalendarStatus />

      {/* Content */}
      {isLoading ? (
        <CalendarSkeleton />
      ) : (
        <>
          {/* Desktop: schedule-x grid */}
          {!custom && <div className="hidden md:flex md:flex-1 md:min-h-0">
            <CalendarGrid
              events={visibleEvents}
              onSlotClick={handleSlotClick}
              onEventClick={handleEventClick}
              externalDragType={canPlace ? TASK_DRAG_TYPE : undefined}
              onExternalDrop={canPlace ? handleTaskDrop : undefined}
              externalDropMinutes={planningDuration}
            />
            {planningEnabled && canWrite && (
              <RightSidebarPortal>
                {showPlanning ? (
                  <PlanningPanel
                    calendarId={effectivePlanCalendarId}
                    onCalendarChange={setPlanCalendarId}
                    armedTaskId={armedTaskId}
                    onArm={armTask}
                    pendingTaskIds={pendingTaskIds}
                    note={planNote}
                    onNoteDone={() => setPlanNote(null)}
                    canPlace={canPlace}
                    onClose={() => setPlanningOpen(false)}
                    duration={planningDuration}
                    weekStart={planWeekStart}
                    onPlace={placeTask}
                    onArmedOptionsChange={setArmedOptions}
                  />
                ) : (
                  <div className="flex w-14 shrink-0 flex-col items-center border-l border-[rgb(var(--border))] bg-[rgb(var(--surface))] py-3">
                    <button
                      type="button"
                      onClick={() => setPlanningOpen(true)}
                      aria-expanded={false}
                      aria-label={calendarText('showTasksSidebar')}
                      title={calendarText('showTasks')}
                      className="no-min-size flex flex-col items-center gap-2 rounded-md px-2 py-2 text-[rgb(var(--muted))] transition-colors hover:bg-[rgb(var(--background))] hover:text-[rgb(var(--foreground))] focus:outline-none focus-visible:ring-2 focus-visible:ring-emerald-500"
                    >
                      <PanelRightOpen className="h-5 w-5" aria-hidden="true" />
                      <span className="text-xs font-medium [writing-mode:vertical-rl]">{calendarText('tasks')}</span>
                    </button>
                  </div>
                )}
              </RightSidebarPortal>
            )}
          </div>}

          {/* Named agendas are shared by both layouts. */}
          <div className={`flex flex-col flex-1 min-h-0 ${custom ? 'md:overflow-y-auto' : 'md:hidden'}`}>
            {custom || mobileCalendarMode === 'agenda' ? (
              <PullToRefresh>
                {custom?.calendars.length && viewCalendarIds.size === 0 ? (
                  <p className="p-4 text-center text-sm text-[rgb(var(--muted))]">{customText('unavailable')}</p>
                ) : (
                  <AgendaView
                    events={visibleEvents}
                    currentDate={currentDate}
                    calendars={calendars}
                    mode={custom?.days ?? 'upcoming'}
                    showHolidays={!custom}
                    onEventClick={(id, instanceDate) => {
                      setSelectedEvent(id)
                      setEventInstanceDate(instanceDate)
                    }}
                  />
                )}
              </PullToRefresh>
            ) : (
              <div className={`mobile-calendar-grid-scroll flex flex-1 ${compactLayout ? '-mx-2 min-h-0' : '-mx-3 min-h-[240px]'} overflow-x-auto overflow-y-hidden ${!canWrite && !compactLayout ? 'pb-1' : ''}`}>
                <CalendarGrid
                  key={mobileCalendarMode}
                  displayView={mobileCalendarMode}
                  onOpenWeek={() => setMobileCalendarMode('week')}
                  events={visibleEvents}
                  onSlotClick={handleSlotClick}
                  onEventClick={handleEventClick}
                />
              </div>
            )}
          </div>
        </>
      )}

      {/* Create event dialog (GNOME-style centered modal) */}
      {createDialog && (
        <EventDialog
          mode="create"
          startDate={createDialog.startDate}
          endDate={createDialog.endDate}
          allDay={createDialog.allDay}
          duplicateOf={createDialog.duplicateOf}
          onClose={handleCreateDialogClose}
        />
      )}

      {/* Edit event dialog (GNOME-style centered modal) */}
      {selectedEvent && (
        <EventDialog
          key={selectedEvent.id}
          mode="edit"
          event={selectedEvent}
          instanceDate={eventInstanceDate}
          startDate={eventDropped?.startDate}
          endDate={eventDropped?.endDate}
          onDuplicate={handleDuplicateEvent}
          onClose={handleEventDetailClose}
        />
      )}

      {/* Cancellations for a deleted event's guests, after its editor closed */}
      <InvitationFollowUpDialog />

      {/* Mobile floating add button */}
      <FloatingAddButton now={newEventNow} />

      {/* Mobile collection management sheet */}
      <MobileCollectionSheet
        type="calendar"
        open={collectionSheetOpen}
        onClose={() => setCollectionSheetOpen(false)}
      />
    </div>
  )
}

export default function CalendarPage() {
  const preferenceStatus = usePreferencesSyncStore((state) => state.status)
  const accountKey = useAuthStore((state) => state.user?.email ?? 'no-account')
  const preferencesTerminal = preferenceStatus === 'ready' || preferenceStatus === 'unavailable' || preferenceStatus === 'failed'

  // The Android shell only supplies this path after this account's calendar
  // is applied. Remote display preferences can arrive after the offline agenda.
  const loadedPage = useContext(LoadedPage)
  if (!preferencesTerminal && !(isAndroidBundle && loadedPage === '/calendar/')) {
    return <div className="flex h-full flex-col"><CalendarSkeleton /></div>
  }

  return <CalendarPageBody key={accountKey} />
}

import { create } from 'zustand'
import { isHolidayCountry, validRegion, type HolidayCountry } from '@/app/lib/public-holidays'
import { persist } from 'zustand/middleware'
import {
  DEFAULT_SYNCED_PREFERENCES,
  SYSTEM_TIMEZONE,
  createSyncedPreferences,
  getSyncedPreferenceTimestamps,
  getSyncedPreferenceValues,
  mergeSyncedPreferences,
  type DayBoundaryHour,
  type DefaultReminder,
  type FirstDayOfWeek,
  type SyncedPreferencesV1,
  type SyncedPreferenceTimestamps,
  type SyncedPreferenceValues,
  type TimeFormat,
} from '@silentsuite/core'

function zeroTimestamps(): SyncedPreferenceTimestamps {
  return {
    timeFormat: 0,
    firstDayOfWeek: 0,
    defaultReminder: 0,
    defaultTimezone: 0,
    dateFormat: 0,
    feedbackPromptFirstSeenAt: 0,
    feedbackPromptLastShownAt: 0,
    feedbackPromptOff: 0,
    dayStartHour: 0,
    dayEndHour: 0,
    lastSeenReleaseNotes: 0,
    nowFreeNoticeSeen: 0,
    tasksCompletedExpanded: 0,
    tasksCancelledExpanded: 0,
  }
}

function normalizeValues(values: Partial<SyncedPreferenceValues>): SyncedPreferenceValues {
  return getSyncedPreferenceValues(createSyncedPreferences(values, zeroTimestamps(), 0))
}

interface PersistedPreferencesState extends Partial<SyncedPreferenceValues> {
  holidayCountry?: unknown
  holidayRegion?: unknown
  showCalendarControls?: unknown
  highlightHolidays?: unknown
  syncedPreferenceUpdatedAt?: Partial<SyncedPreferenceTimestamps>
}

function migrateStoredPreferences(persisted: unknown): unknown {
  if (!persisted || typeof persisted !== 'object') return persisted
  const state = { ...persisted } as PersistedPreferencesState
  if (!isHolidayCountry(state.holidayCountry)) state.holidayCountry = null
  if (typeof state.showCalendarControls !== 'boolean') state.showCalendarControls = false
  if (typeof state.highlightHolidays !== 'boolean') state.highlightHolidays = false

  // Before version 3 a browser stored its own zone here even when nobody had chosen one.
  if (!state.syncedPreferenceUpdatedAt?.defaultTimezone) state.defaultTimezone = SYSTEM_TIMEZONE

  const dayStartWasOldDefault = state.dayStartHour === 0
  const dayEndWasOldDefault = state.dayEndHour === 24
  const dayBoundsWereNeverChanged =
    (state.syncedPreferenceUpdatedAt?.dayStartHour ?? 0) === 0
    && (state.syncedPreferenceUpdatedAt?.dayEndHour ?? 0) === 0

  if (dayStartWasOldDefault && dayEndWasOldDefault && dayBoundsWereNeverChanged) {
    return {
      ...state,
      dayStartHour: DEFAULT_SYNCED_PREFERENCES.dayStartHour,
      dayEndHour: DEFAULT_SYNCED_PREFERENCES.dayEndHour,
    }
  }

  return state
}

type FeedbackPromptKey = 'feedbackPromptFirstSeenAt' | 'feedbackPromptLastShownAt' | 'feedbackPromptOff'

interface PreferencesState {
  timeFormat: TimeFormat
  firstDayOfWeek: FirstDayOfWeek
  defaultReminder: DefaultReminder
  notificationSound: boolean
  notificationSnoozeMinutes: 5 | 10 | 60
  hapticFeedback: boolean | null
  /** Local to this device, never synced: the country whose public holidays the calendar shows, or none. */
  holidayCountry: HolidayCountry | null
  holidayRegion: string | null
  /** Local to this device, never synced: show phone view buttons and highlight holidays independently. */
  showCalendarControls: boolean
  highlightHolidays: boolean
  defaultTimezone: string // SYSTEM_TIMEZONE or an IANA timezone, e.g. 'Europe/Amsterdam'
  dateFormat: import('@silentsuite/core').DateFormat
  feedbackPromptFirstSeenAt: number
  feedbackPromptLastShownAt: number
  feedbackPromptOff: boolean
  dayStartHour: DayBoundaryHour
  dayEndHour: DayBoundaryHour
  lastSeenReleaseNotes: string
  markReleaseNotesSeen: (version: string) => void
  nowFreeNoticeSeen: boolean
  markNowFreeNoticeSeen: () => void
  tasksCompletedExpanded: boolean
  tasksCancelledExpanded: boolean
  syncedPreferenceUpdatedAt: SyncedPreferenceTimestamps
  setTimeFormat: (format: TimeFormat) => void
  setDateFormat: (format: import('@silentsuite/core').DateFormat) => void
  setDayBounds: (start: DayBoundaryHour, end: DayBoundaryHour) => void
  setFirstDayOfWeek: (day: FirstDayOfWeek) => void
  setDefaultReminder: (value: DefaultReminder) => void
  setNotificationSound: (enabled: boolean) => void
  setNotificationSnoozeMinutes: (minutes: 5 | 10 | 60) => void
  setHapticFeedback: (enabled: boolean) => void
  setHolidayCountry: (country: HolidayCountry | null, region?: string) => void
  setShowCalendarControls: (show: boolean) => void
  setHighlightHolidays: (show: boolean) => void
  setDefaultTimezone: (tz: string) => void
  updateFeedbackPrompt: (values: Partial<Pick<SyncedPreferenceValues, FeedbackPromptKey>>) => void
  setTaskSectionExpanded: (section: 'completed' | 'cancelled', expanded: boolean) => void
  toSyncedPreferences: () => SyncedPreferencesV1
  applySyncedPreferences: (preferences: SyncedPreferencesV1) => boolean
  resetSyncedPreferences: () => void
}

export const usePreferencesStore = create<PreferencesState>()(
  persist(
    (set, get) => ({
      ...DEFAULT_SYNCED_PREFERENCES,
      notificationSound: true,
      notificationSnoozeMinutes: 5,
      hapticFeedback: null,
      holidayCountry: null,
      holidayRegion: null,
      showCalendarControls: false,
      highlightHolidays: false,
      syncedPreferenceUpdatedAt: zeroTimestamps(),
      markReleaseNotesSeen: (version) => set((state) => ({
        lastSeenReleaseNotes: version,
        syncedPreferenceUpdatedAt: {
          ...state.syncedPreferenceUpdatedAt,
          lastSeenReleaseNotes: Math.max(Date.now(), (state.syncedPreferenceUpdatedAt.lastSeenReleaseNotes ?? 0) + 1),
        },
      })),
      markNowFreeNoticeSeen: () => set((state) => ({
        nowFreeNoticeSeen: true,
        syncedPreferenceUpdatedAt: { ...state.syncedPreferenceUpdatedAt, nowFreeNoticeSeen: Date.now() },
      })),
      setDateFormat: (dateFormat) => set((state) => ({
        dateFormat,
        syncedPreferenceUpdatedAt: { ...state.syncedPreferenceUpdatedAt, dateFormat: Date.now() },
      })),
      setTimeFormat: (timeFormat) => set((state) => ({
        timeFormat,
        syncedPreferenceUpdatedAt: { ...state.syncedPreferenceUpdatedAt, timeFormat: Date.now() },
      })),
      setDayBounds: (start, end) => set((state) => {
        const { dayStartHour, dayEndHour } = normalizeValues({ dayStartHour: start, dayEndHour: end })
        const now = Date.now()
        return {
          dayStartHour,
          dayEndHour,
          syncedPreferenceUpdatedAt: {
            ...state.syncedPreferenceUpdatedAt,
            dayStartHour: now,
            dayEndHour: now,
          },
        }
      }),
      setFirstDayOfWeek: (firstDayOfWeek) => set((state) => ({
        firstDayOfWeek,
        syncedPreferenceUpdatedAt: { ...state.syncedPreferenceUpdatedAt, firstDayOfWeek: Date.now() },
      })),
      setDefaultReminder: (value) => set((state) => {
        const { defaultReminder } = normalizeValues({ defaultReminder: value })
        return {
          defaultReminder,
          syncedPreferenceUpdatedAt: { ...state.syncedPreferenceUpdatedAt, defaultReminder: Date.now() },
        }
      }),
      setNotificationSound: (notificationSound) => set({ notificationSound }),
      setNotificationSnoozeMinutes: (minutes) => set({
        notificationSnoozeMinutes: minutes === 10 || minutes === 60 ? minutes : 5,
      }),
      setHapticFeedback: (hapticFeedback) => set({ hapticFeedback }),
      setHolidayCountry: (country, region) => set({
        holidayCountry: isHolidayCountry(country) ? country : null,
        holidayRegion: isHolidayCountry(country) && validRegion(country, region) ? region : null,
      }),
      setShowCalendarControls: (showCalendarControls) => set({ showCalendarControls: showCalendarControls === true }),
      setHighlightHolidays: (highlightHolidays) => set({ highlightHolidays: highlightHolidays === true }),
      setDefaultTimezone: (value) => set((state) => ({
        defaultTimezone: value.trim() ? value : SYSTEM_TIMEZONE,
        syncedPreferenceUpdatedAt: { ...state.syncedPreferenceUpdatedAt, defaultTimezone: Date.now() },
      })),
      updateFeedbackPrompt: (values) => set((state) => {
        const timestamps = { ...state.syncedPreferenceUpdatedAt }
        for (const key of Object.keys(values) as FeedbackPromptKey[]) {
          // Strictly newer than the stored write, so a later change always wins the merge.
          timestamps[key] = Math.max(Date.now(), (timestamps[key] ?? 0) + 1)
        }
        return { ...values, syncedPreferenceUpdatedAt: timestamps }
      }),
      setTaskSectionExpanded: (section, expanded) => set((state) => {
        const key = section === 'completed' ? 'tasksCompletedExpanded' : 'tasksCancelledExpanded'
        return {
          [key]: expanded,
          syncedPreferenceUpdatedAt: {
            ...state.syncedPreferenceUpdatedAt,
            [key]: Math.max(Date.now(), (state.syncedPreferenceUpdatedAt[key] ?? 0) + 1),
          },
        }
      }),
      toSyncedPreferences: () => {
        const state = get()
        return createSyncedPreferences(
          {
            timeFormat: state.timeFormat,
            firstDayOfWeek: state.firstDayOfWeek,
            defaultReminder: state.defaultReminder,
            defaultTimezone: state.defaultTimezone,
            dateFormat: (state as any).dateFormat,
            feedbackPromptFirstSeenAt: state.feedbackPromptFirstSeenAt,
            feedbackPromptLastShownAt: state.feedbackPromptLastShownAt,
            feedbackPromptOff: state.feedbackPromptOff,
            dayStartHour: state.dayStartHour,
            dayEndHour: state.dayEndHour,
            lastSeenReleaseNotes: state.lastSeenReleaseNotes,
            nowFreeNoticeSeen: state.nowFreeNoticeSeen,
            tasksCompletedExpanded: state.tasksCompletedExpanded,
            tasksCancelledExpanded: state.tasksCancelledExpanded,
          },
          state.syncedPreferenceUpdatedAt,
          0,
        )
      },
      applySyncedPreferences: (preferences) => {
        const state = get()
        const merged = mergeSyncedPreferences([state.toSyncedPreferences(), preferences])
        const values = getSyncedPreferenceValues(merged)
        const timestamps = getSyncedPreferenceTimestamps(merged)
        const changed = values.timeFormat !== state.timeFormat
          || values.firstDayOfWeek !== state.firstDayOfWeek
          || values.defaultReminder !== state.defaultReminder
          || values.defaultTimezone !== state.defaultTimezone
          || values.dateFormat !== (state as any).dateFormat
          || values.feedbackPromptFirstSeenAt !== state.feedbackPromptFirstSeenAt
          || values.feedbackPromptLastShownAt !== state.feedbackPromptLastShownAt
          || values.feedbackPromptOff !== state.feedbackPromptOff
          || values.dayStartHour !== state.dayStartHour
          || values.dayEndHour !== state.dayEndHour
          || values.lastSeenReleaseNotes !== state.lastSeenReleaseNotes
          || values.nowFreeNoticeSeen !== state.nowFreeNoticeSeen
          || values.tasksCompletedExpanded !== state.tasksCompletedExpanded
          || values.tasksCancelledExpanded !== state.tasksCancelledExpanded
          || timestamps.timeFormat !== state.syncedPreferenceUpdatedAt.timeFormat
          || timestamps.firstDayOfWeek !== state.syncedPreferenceUpdatedAt.firstDayOfWeek
          || timestamps.defaultReminder !== state.syncedPreferenceUpdatedAt.defaultReminder
          || timestamps.defaultTimezone !== state.syncedPreferenceUpdatedAt.defaultTimezone
          || timestamps.dateFormat !== state.syncedPreferenceUpdatedAt.dateFormat
          || timestamps.feedbackPromptFirstSeenAt !== state.syncedPreferenceUpdatedAt.feedbackPromptFirstSeenAt
          || timestamps.feedbackPromptLastShownAt !== state.syncedPreferenceUpdatedAt.feedbackPromptLastShownAt
          || timestamps.feedbackPromptOff !== state.syncedPreferenceUpdatedAt.feedbackPromptOff
          || timestamps.dayStartHour !== state.syncedPreferenceUpdatedAt.dayStartHour
          || timestamps.dayEndHour !== state.syncedPreferenceUpdatedAt.dayEndHour
          || timestamps.lastSeenReleaseNotes !== state.syncedPreferenceUpdatedAt.lastSeenReleaseNotes
          || timestamps.nowFreeNoticeSeen !== state.syncedPreferenceUpdatedAt.nowFreeNoticeSeen
          || timestamps.tasksCompletedExpanded !== state.syncedPreferenceUpdatedAt.tasksCompletedExpanded
          || timestamps.tasksCancelledExpanded !== state.syncedPreferenceUpdatedAt.tasksCancelledExpanded

        if (changed) {
          set({ ...values, syncedPreferenceUpdatedAt: timestamps })
        }
        return changed
      },
      resetSyncedPreferences: () => set({ ...DEFAULT_SYNCED_PREFERENCES, syncedPreferenceUpdatedAt: zeroTimestamps() }),
    }),
    {
      name: 'silentsuite-preferences',
      version: 3,
      migrate: migrateStoredPreferences,
    },
  ),
)

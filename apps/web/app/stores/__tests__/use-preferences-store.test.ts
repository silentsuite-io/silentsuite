import { beforeEach, describe, expect, it } from 'vitest'
import { createSyncedPreferences, serializePreferences } from '@silentsuite/core'
import { usePreferencesStore } from '../use-preferences-store'

function resetPreferencesStore() {
  usePreferencesStore.getState().resetSyncedPreferences()
  usePreferencesStore.setState({ notificationSound: true, notificationSnoozeMinutes: 5, showCalendarControls: false, holidayCountry: null, holidayRegion: null })
}

describe('usePreferencesStore synced preferences', () => {
  beforeEach(() => {
    localStorage.clear()
    resetPreferencesStore()
  })

  it('defaults the visible calendar day to 07:00-23:00', () => {
    expect(usePreferencesStore.getState()).toMatchObject({
      dayStartHour: 7,
      dayEndHour: 23,
    })
  })

  it('migrates unchanged old full-day local defaults to 07:00-23:00', async () => {
    localStorage.setItem('silentsuite-preferences', JSON.stringify({
      state: {
        timeFormat: '12h',
        firstDayOfWeek: 'monday',
        defaultReminder: '15',
        defaultTimezone: 'UTC',
        dateFormat: 'system',
        dayStartHour: 0,
        dayEndHour: 24,
        syncedPreferenceUpdatedAt: {
          timeFormat: 0,
          firstDayOfWeek: 0,
          defaultReminder: 0,
          defaultTimezone: 0,
          dateFormat: 0,
          dayStartHour: 0,
          dayEndHour: 0,
        },
      },
      version: 1,
    }))

    await usePreferencesStore.persist.rehydrate()

    expect(usePreferencesStore.getState()).toMatchObject({
      dayStartHour: 7,
      dayEndHour: 23,
    })
  })

  it('keeps Calendar controls off by default, local to this device and persisted', async () => {
    expect(usePreferencesStore.getInitialState()).toMatchObject({ showCalendarControls: false, highlightHolidays: false })
    localStorage.setItem('silentsuite-preferences', JSON.stringify({ version: 3, state: { holidayCountry: 'DE', holidayRegion: 'BE' } }))
    await usePreferencesStore.persist.rehydrate()
    expect(usePreferencesStore.getState()).toMatchObject({
      holidayCountry: 'DE', holidayRegion: 'BE', showCalendarControls: false, highlightHolidays: false,
    })
    usePreferencesStore.getState().setShowCalendarControls(true)
    expect(usePreferencesStore.getState().showCalendarControls).toBe(true)
    const serialized = serializePreferences(usePreferencesStore.getState().toSyncedPreferences())
    expect(serialized).not.toContain('showCalendarControls')

    const stored = localStorage.getItem('silentsuite-preferences')
    expect(stored).toContain('"showCalendarControls":true')
    usePreferencesStore.setState({ showCalendarControls: false })
    localStorage.setItem('silentsuite-preferences', stored!)
    await usePreferencesStore.persist.rehydrate()
    expect(usePreferencesStore.getState().showCalendarControls).toBe(true)
  })

  it('keeps the existing 5 minute snooze by default and accepts only offered durations', () => {
    expect(usePreferencesStore.getState().notificationSnoozeMinutes).toBe(5)
    usePreferencesStore.getState().setNotificationSnoozeMinutes(10)
    expect(usePreferencesStore.getState().notificationSnoozeMinutes).toBe(10)
    usePreferencesStore.getState().setNotificationSnoozeMinutes(60)
    expect(usePreferencesStore.getState().notificationSnoozeMinutes).toBe(60)
    usePreferencesStore.getState().setNotificationSnoozeMinutes(999 as never)
    expect(usePreferencesStore.getState().notificationSnoozeMinutes).toBe(5)
    const serialized = serializePreferences(usePreferencesStore.getState().toSyncedPreferences())
    expect(serialized).not.toContain('notificationSnoozeMinutes')
  })

  it('does not include notificationSound in remote preferences', () => {
    usePreferencesStore.setState({ notificationSound: false })
    usePreferencesStore.getState().setTimeFormat('24h')

    const serialized = serializePreferences(usePreferencesStore.getState().toSyncedPreferences())

    expect(serialized).toContain('timeFormat')
    expect(serialized).not.toContain('notificationSound')
  })

  it('applies remote synced fields without changing notificationSound', () => {
    usePreferencesStore.setState({ notificationSound: false })
    const remote = createSyncedPreferences(
      {
        timeFormat: '24h',
        firstDayOfWeek: 'sunday',
        defaultReminder: '60',
        defaultTimezone: 'Europe/Amsterdam',
      },
      {
        timeFormat: 10,
        firstDayOfWeek: 10,
        defaultReminder: 10,
        defaultTimezone: 10,
      },
      10,
    )

    expect(usePreferencesStore.getState().applySyncedPreferences(remote)).toBe(true)
    expect(usePreferencesStore.getState()).toMatchObject({
      timeFormat: '24h',
      firstDayOfWeek: 'sunday',
      defaultReminder: '60',
      defaultTimezone: 'Europe/Amsterdam',
      notificationSound: false,
    })
  })

  it('merges remote fields by per-field timestamp', () => {
    usePreferencesStore.setState({
      timeFormat: '24h',
      firstDayOfWeek: 'monday',
      defaultReminder: '15',
      defaultTimezone: 'UTC',
      syncedPreferenceUpdatedAt: {
        timeFormat: 100,
        firstDayOfWeek: 1,
        defaultReminder: 1,
        defaultTimezone: 1,
      },
    })
    const remote = createSyncedPreferences(
      {
        timeFormat: '12h',
        firstDayOfWeek: 'sunday',
        defaultReminder: '30',
        defaultTimezone: 'Europe/Amsterdam',
      },
      {
        timeFormat: 50,
        firstDayOfWeek: 50,
        defaultReminder: 50,
        defaultTimezone: 50,
      },
      50,
    )

    usePreferencesStore.getState().applySyncedPreferences(remote)

    expect(usePreferencesStore.getState()).toMatchObject({
      timeFormat: '24h',
      firstDayOfWeek: 'sunday',
      defaultReminder: '30',
      defaultTimezone: 'Europe/Amsterdam',
    })
  })

  it('follows the device time zone until one is chosen, also after another device synced its own', () => {
    expect(usePreferencesStore.getState().defaultTimezone).toBe('system')
    const unchosen = createSyncedPreferences({ defaultTimezone: 'UTC' }, { defaultTimezone: 0 }, 50)
    usePreferencesStore.getState().applySyncedPreferences(unchosen)
    expect(usePreferencesStore.getState().defaultTimezone).toBe('system')

    usePreferencesStore.getState().setDefaultTimezone('UTC')
    usePreferencesStore.getState().applySyncedPreferences(unchosen)
    expect(usePreferencesStore.getState().defaultTimezone).toBe('UTC')

    usePreferencesStore.getState().setDefaultTimezone('system')
    const chosenBefore = createSyncedPreferences({ defaultTimezone: 'UTC' }, { defaultTimezone: 10 }, 10)
    usePreferencesStore.getState().applySyncedPreferences(chosenBefore)
    expect(usePreferencesStore.getState().defaultTimezone).toBe('system')
  })

  it.each([
    ['one the browser filled in', 0, 'system'],
    ['a chosen one', 10, 'UTC'],
  ])('upgrades a stored time zone: %s', async (_, updatedAt, expected) => {
    localStorage.setItem('silentsuite-preferences', JSON.stringify({
      state: { defaultTimezone: 'UTC', syncedPreferenceUpdatedAt: { defaultTimezone: updatedAt } },
      version: 2,
    }))
    await usePreferencesStore.persist.rehydrate()
    expect(usePreferencesStore.getState().defaultTimezone).toBe(expected)
  })
})

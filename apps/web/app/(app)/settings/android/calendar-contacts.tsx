'use client'

import { CalendarDisplaySettings } from '../calendar/display-settings'
import { useMemo, useState } from 'react'
import { useLocale, useTranslations } from 'next-intl'
import { SYSTEM_TIMEZONE, type DateFormat, type DayBoundaryHour, type DefaultReminder, type FirstDayOfWeek, type TimeFormat } from '@silentsuite/core'
import { PremiumPrompt } from '@/app/components/premium-prompt'
import { useContactsMapMode } from '@/app/hooks/use-contacts-map-mode'
import { timezoneOptions } from '@/app/lib/tz'
import { useAuthStore } from '@/app/stores/use-auth-store'
import { useEtebaseStore } from '@/app/stores/use-etebase-store'
import { useExperimentalStore, type ContactsMapMode } from '@/app/stores/use-experimental-store'
import { usePreferencesStore } from '@/app/stores/use-preferences-store'
import { useTimeFormat } from '@/app/hooks/use-time-format'
import { usePreferencesSyncStore } from '@/app/stores/use-preferences-sync-store'
import { ChoiceRow, Group, NoticeRow, Row, SwitchRow } from './rows'

const hours = Array.from({ length: 25 }, (_, hour) => hour as DayBoundaryHour)
const hourLabels = (format: TimeFormat) => Object.fromEntries(hours.map(hour => [hour, format === '24h'
  ? `${String(hour).padStart(2, '0')}:00` : `${hour % 12 || 12}:00 ${hour % 24 < 12 ? 'AM' : 'PM'}`])) as Record<DayBoundaryHour, string>
const timeFormats: readonly TimeFormat[] = ['12h', '24h']
const timeLabels: Record<TimeFormat, string> = { '12h': '7:00 PM', '24h': '19:00' }
const weekStarts: readonly FirstDayOfWeek[] = ['monday', 'sunday']
const reminders: readonly DefaultReminder[] = ['none', '5', '15', '30', '60', '1440']
const dateFormats: readonly DateFormat[] = ['system', 'DD/MM/YYYY', 'MM/DD/YYYY', 'DD.MM.YYYY', 'YYYY/MM/DD', 'YYYY-MM-DD']

export function CalendarSettings() {
  const t = useTranslations('AndroidSettings')
  const reminder = useTranslations('CalendarEditorReminders')
  const locale = useLocale()
  const preferences = usePreferencesStore()
  const timeFormat = useTimeFormat()
  const { dayStartHour, dayEndHour } = preferences
  // 1 June 2026 is a Monday.
  const weekday = (day: number) => new Intl.DateTimeFormat(locale, { weekday: 'long', timeZone: 'UTC' }).format(Date.UTC(2026, 5, day))
  const reminderLabels: Record<DefaultReminder, string> = {
    none: reminder('none'), 5: reminder('minutesBefore', { count: 5 }), 15: reminder('minutesBefore', { count: 15 }),
    30: reminder('minutesBefore', { count: 30 }), 60: reminder('hourBefore'), 1440: reminder('dayBefore'),
  }
  return (
    <Group>
      <ChoiceRow label={t('firstDay')} value={preferences.firstDayOfWeek} options={weekStarts} labels={{ monday: weekday(1), sunday: weekday(7) }} onChange={preferences.setFirstDayOfWeek} />
      <ChoiceRow label={t('dayStart')} value={dayStartHour} options={hours.filter(hour => hour < dayEndHour)} labels={hourLabels(timeFormat)} onChange={hour => preferences.setDayBounds(hour, dayEndHour)} />
      <ChoiceRow label={t('dayEnd')} value={dayEndHour} options={hours.filter(hour => hour > dayStartHour)} labels={hourLabels(timeFormat)} onChange={hour => preferences.setDayBounds(dayStartHour, hour)} />
      <ChoiceRow label={t('defaultReminder')} value={preferences.defaultReminder} options={reminders} labels={reminderLabels} onChange={preferences.setDefaultReminder} />
      <CalendarDisplaySettings />
    </Group>
  )
}

export function DateTimeSettings() {
  const t = useTranslations('AndroidSettings')
  const status = useTranslations('SystemSync.status')
  const navigation = useTranslations('Navigation')
  const preferences = usePreferencesStore()
  const timeFormat = useTimeFormat()
  const { defaultTimezone } = preferences
  const pushNow = usePreferencesSyncStore(s => s.pushNow)
  const [sync, setSync] = useState<'idle' | 'syncing' | 'synced' | 'failed'>('idle')
  const zones = useMemo(() => [SYSTEM_TIMEZONE, ...timezoneOptions(defaultTimezone).filter(zone => zone !== SYSTEM_TIMEZONE)], [defaultTimezone])
  const systemLabel = t('followSystem')
  const zoneLabels = useMemo(() => Object.fromEntries(zones.map(zone => [zone, zone === SYSTEM_TIMEZONE ? systemLabel : zone.replace(/_/g, ' ')])), [zones, systemLabel])
  const dateLabels = Object.fromEntries(dateFormats.map(format => [format, format === 'system' ? t('followSystem') : format])) as Record<DateFormat, string>

  const syncPreferences = async () => {
    setSync('syncing')
    setSync(await pushNow().catch(() => false) ? 'synced' : 'failed')
  }

  return (
    <div className="space-y-4">
      <Group>
        <ChoiceRow label={t('timeFormat')} value={timeFormat} options={timeFormats} labels={timeLabels} onChange={preferences.setTimeFormat} />
        <ChoiceRow label={t('dateFormat')} value={preferences.dateFormat} options={dateFormats} labels={dateLabels} onChange={preferences.setDateFormat} />
        <ChoiceRow label={t('timeZone')} value={defaultTimezone} options={zones} labels={zoneLabels} onChange={preferences.setDefaultTimezone} />
      </Group>
      <Group>
        <Row label={t('syncPreferences')} disabled={sync === 'syncing'} onClick={() => void syncPreferences()}
          value={sync !== 'idle' && <span role="status">{sync === 'failed' ? navigation('syncFailed') : status(sync === 'synced' ? 'SYNCED' : 'SYNCING')}</span>} />
      </Group>
    </div>
  )
}

export function ContactsMapRows() {
  const t = useTranslations('Experiments')
  const free = useAuthStore(s => s.hostedPlan === 'free')
  const mode = useContactsMapMode()
  const fingerprint = useEtebaseStore(s => s.accountFingerprint)
  const hydrated = useExperimentalStore(s => s.hydrated)
  const [failed, setFailed] = useState(false)
  if (free) return <Group><NoticeRow><PremiumPrompt>{t('mapPremium')}</PremiumPrompt></NoticeRow></Group>
  const save = (next: ContactsMapMode) => {
    if (!fingerprint || !hydrated) return
    try {
      useExperimentalStore.getState().setContactsMapMode(fingerprint, next)
      setFailed(false)
    } catch {
      setFailed(true)
    }
  }
  return (
    <Group>
      <SwitchRow label={t('mapTitle')} checked={mode !== 'off'} disabled={!fingerprint || !hydrated} onChange={enabled => save(enabled ? 'countries' : 'off')} />
      {mode !== 'off' && <SwitchRow label={t('showCities')} checked={mode === 'cities'} disabled={!fingerprint || !hydrated} onChange={enabled => save(enabled ? 'cities' : 'countries')} />}
      {failed && <div role="alert"><NoticeRow>{t('iosFilesFailed')}</NoticeRow></div>}
    </Group>
  )
}

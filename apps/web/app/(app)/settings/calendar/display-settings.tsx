'use client'

import { useTranslations } from 'next-intl'
import { usePreferencesStore } from '@/app/stores/use-preferences-store'
import { useHolidaySelection } from '@/app/lib/use-public-holidays'
import { SwitchRow } from '../android/rows'

export function CalendarDisplaySettings() {
  const t = useTranslations('Navigation')
  const { selected } = useHolidaySelection()
  const showButtons = usePreferencesStore(s => s.showCalendarControls)
  const setButtons = usePreferencesStore(s => s.setShowCalendarControls)
  const highlight = usePreferencesStore(s => s.highlightHolidays)
  const setHighlight = usePreferencesStore(s => s.setHighlightHolidays)

  return (
    <>
      <SwitchRow label={t('calendarViewButtons')} checked={showButtons} onChange={setButtons} />
      {selected && <SwitchRow label={t('highlightHolidays')} checked={highlight} onChange={setHighlight} />}
    </>
  )
}

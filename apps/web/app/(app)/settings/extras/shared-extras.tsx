'use client'

import { useEtebaseStore } from '@/app/stores/use-etebase-store'
import { isDesktopBundle } from '@/app/lib/desktop-bundle'
import { ConnectedCalendarsSetting } from '@/app/lib/hosted-caldav/settings'
import { CalendarViewsSetting } from '../experimental/calendar-views-setting'
import { PlanningSetting } from './planning-setting'

export function SharedExtras({ children }: { children?: React.ReactNode }) {
  const fingerprint = useEtebaseStore((state) => state.accountFingerprint)
  // Discard drafts and connection details when the active account changes.
  return (
    <div key={fingerprint ?? 'no-account'} className="space-y-4">
      {children}
      <PlanningSetting />
      {/* Import opens in the browser in desktop builds. Keep local management here. */}
      {isDesktopBundle && <ConnectedCalendarsSetting />}
      <CalendarViewsSetting />
    </div>
  )
}

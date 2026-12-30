'use client'

import { usePhoneLayout } from '@/app/hooks/use-match-media'
import { connectedCalendarsHref } from '@/app/lib/hosted-caldav/link'
import { SearchAllSetting } from '@/app/components/android-search'
import { SecurityKeysExperiment } from '../security/security-keys-section'
import { IOSFileSetting } from './ios-file-setting'
import { AppLockSetting } from './app-lock-setting'
import { IOSRemindersSetting } from '@/app/providers/ios-reminders'
import { useEffect } from 'react'
import { useRouter } from 'next/navigation'
import { useTranslations } from 'next-intl'
import { isIOSStore } from '@/app/lib/ios-store'
import { isAndroidBundle } from '@/app/lib/android-bundle'
import { BrowserExperiments } from '@/app/(app)/settings/experimental/browser-experiments'
import { AndroidSettingsControls } from '../android/settings-controls'
import { useEtebaseStore } from '@/app/stores/use-etebase-store'
import { AppearanceSetting } from './appearance-setting'
import { PublicHolidaysSetting } from './public-holidays-setting'
import { CalendarViewsSetting } from './calendar-views-setting'
import { PrivateLinksSetting } from './private-links-setting'
import { NoteImportSetting } from '@/app/components/import/NoteImportSetting'
import { GoogleImportSetting } from './google-import-setting'
import { ReferralSetting } from './referral-setting'
import { EventInvitationsSetting } from './event-invitations-setting'
import { CloudBackupSetting } from './cloud-backup-setting'
import { PluginsSetting } from './plugins-setting'

export default function ExperimentalSettingsPage() {
  const fingerprint = useEtebaseStore((state) => state.accountFingerprint)
  return <ExperimentalSettings key={fingerprint ?? 'no-account'} />
}

function ExperimentalSettings() {
  const phone = usePhoneLayout()
  const t = useTranslations('SettingsNavigation')
  const router = useRouter()
  useEffect(() => {
    if (isIOSStore) return
    const followLink = () => {
      const hash = window.location.hash
      if (hash === '#caldav-connections' || hash === '#connected-calendars') {
        router.replace(connectedCalendarsHref())
      }
      if (hash === '#enable-planning') router.replace(isAndroidBundle ? '/settings/android/#extras' : '/settings/extras#enable-planning')
      if (isAndroidBundle && hash === '#offline-copy') router.replace('/settings/android/#system-sync')
      if (isAndroidBundle) return
      if (hash === '#appearance-title' || hash === '#increase-contrast' || hash === '#accent-colour-title') router.replace('/settings/appearance' + hash)
      if (hash === '#external-calendar-sharing') router.replace('/settings/external-sharing?mode=dav')
    }
    followLink()
    window.addEventListener('hashchange', followLink)
    return () => window.removeEventListener('hashchange', followLink)
  }, [router])
  return (
    <section className="space-y-4">
      {!isAndroidBundle && <div>
        <h2 className="text-base font-semibold text-[rgb(var(--foreground))]">{t('experimental')}</h2>
        <p className="mt-1 text-sm text-[rgb(var(--muted))]">{t('experimentalDescription')}</p>
      </div>}
      {isAndroidBundle ? <AndroidSettingsControls topic="experimental" /> : <BrowserExperiments />}
      {(phone || isAndroidBundle) && <SearchAllSetting />}
      {isIOSStore && <AppLockSetting />}
      {isIOSStore && <IOSRemindersSetting />}
      {isIOSStore && <IOSFileSetting />}
      <SecurityKeysExperiment />
      {isIOSStore && <CalendarViewsSetting />}
      <PublicHolidaysSetting />
      <EventInvitationsSetting />
      <CloudBackupSetting />
      <PluginsSetting />
      <PrivateLinksSetting />
      {!isAndroidBundle && (
        <>
          {isIOSStore && <AppearanceSetting />}
          <NoteImportSetting />
          {!isIOSStore && <GoogleImportSetting />}
          {/* Subscription, where the invitation card is, is not part of the iOS or Android app. */}
          {!isIOSStore && <ReferralSetting />}
        </>
      )}
    </section>
  )
}

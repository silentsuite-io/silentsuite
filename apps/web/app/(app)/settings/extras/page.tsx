'use client'

import { useTranslations } from 'next-intl'
import { isDesktopBundle } from '@/app/lib/desktop-bundle'
import { BirthdaysSetting } from '../account/birthdays-setting'
import { ContactsMapSetting } from '../account/contacts-map-setting'
import { SharedExtras } from './shared-extras'

export default function ExtrasPage() {
  const t = useTranslations('SettingsNavigation')
  return (
    <section className="space-y-4">
      <h2 className="text-base font-semibold">{t('extras')}</h2>
      <SharedExtras>
        {!isDesktopBundle && <>
          <ContactsMapSetting />
          <section className="rounded-lg border border-[rgb(var(--border))] p-4">
            <BirthdaysSetting />
          </section>
        </>}
      </SharedExtras>
    </section>
  )
}

'use client'

import { useState } from 'react'
import { useTranslations } from 'next-intl'
import { useIOSFiles } from '@/app/hooks/use-ios-files'
import { useEtebaseStore } from '@/app/stores/use-etebase-store'
import { useAuthStore } from '@/app/stores/use-auth-store'
import CalendarImport from '@/app/components/import/CalendarImport'
import ContactImport from '@/app/components/import/ContactImport'

export function IOSFileSetting() {
  const { account, enabled, toggle } = useIOSFiles()
  const t = useTranslations('Experiments')
  const [failed, setFailed] = useState(false)
  const writable = useAuthStore(s => s.canWrite())
  const loaded = useEtebaseStore(s => s.domainLoadState)
  return (
    <div className="space-y-3 rounded-lg border border-[rgb(var(--border))] bg-[rgb(var(--surface))] p-4">
      <label className="flex items-center justify-between gap-4 font-medium">
        {t('iosFiles')}
        <input type="checkbox" role="switch" checked={enabled} disabled={!account}
          aria-describedby="ios-files-description" className="h-5 w-5 shrink-0 accent-emerald-600"
          onChange={() => {
            try { toggle(); setFailed(false) } catch { setFailed(true) }
          }} />
      </label>
      <p id="ios-files-description" className="text-sm text-[rgb(var(--muted))]">{t('iosFilesDescription')}</p>
      {failed && <p role="alert">{t('iosFilesFailed')}</p>}
      {enabled && writable && loaded.calendar === 'loaded' && (
        <CalendarImport heading={t('iosCalendarFile')} onImportComplete={() => {}} />
      )}
      {enabled && writable && loaded.contacts === 'loaded' && (
        <ContactImport heading={t('iosContactFile')} onImportComplete={() => {}} />
      )}
    </div>
  )
}
